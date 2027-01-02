// oxlint-disable no-await-in-loop -- Each event depends on the state the previous one left.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { Relay, relayStub, type Outcome } from "../src/relay.ts";

// Walks the real Relay through every order of a fixed set of events: each event is applied
// to each reached state until no new state appears. The Relay runs its own code on its own
// SQLite tables; only the clock, the outgoing send and the process (a crash) are replaced.
//
// What is checked is what a sender and a receiver see, kept in `World.sends` and `World.leases`
// beside the Relay, never read from its tables. docs/design.md is the source of each rule.

// The times in docs/design.md, written out so that a changed constant fails the walk.
export const LOCK = 60 * 1000;
export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;
export const WEEK = 7 * DAY;
const START = Date.UTC(2026, 10, 28);
/** The unix time the walks' leases count from. */
const LEASE = START / 1000 - 1000;

/** How a send ends. The Relay cannot tell `lost` from a failure before the send. */
export type Ending =
  /** The receiver answered 200; `body` fails after it, `save` cannot be recorded. */
  | "ok"
  | "ok-body-fails"
  | "ok-save-fails"
  /** The receiver answered 429, so by the design it did not run. */
  | "refused"
  | "refused-save-fails"
  /** The receiver answered 401, which clears the record too. */
  | "rejected"
  /** A 500, after which the receiver may have run: only a notification is sent again. */
  | "error"
  /** The Relay's own timeout, or a connection lost after the request left. */
  | "timeout"
  | "lost";

export type Event =
  | { do: "call"; source: string; id: string }
  | { do: "end"; send: number; how: Ending }
  /** The Durable Object restarts: calls in flight never return, and memory is empty. */
  | { do: "crash" }
  | { do: "wait"; ms: number }
  | { do: "activate"; source: string; target: string; lease: number };

/** One request that left the Relay, as its receiver sees it. */
interface Send {
  source: string;
  id: string;
  target: string;
  at: number;
  /** `maybe`: no answer, one the Relay could not record, or a 500 to a `fire`. A refused
   * send is dropped. */
  ran: "in-flight" | "yes" | "maybe";
  /** Until when the Relay must hold back the next send, when it could not record this one. */
  lockedUntil: number;
}

interface Pending {
  send: Send;
  settle: (how: Ending) => void;
  answer: Promise<string>;
}

type Row = Record<string, SqlStorageValue>;
const TABLES = ["deliveries", "routes", "fires", "source_status", "target_status"] as const;

/** A state with nothing in flight, from which the events after it are replayed. */
interface Snapshot {
  now: number;
  waits: number;
  sends: Send[];
  leases: Record<string, { target: string; lease: number }>;
  rows: Row[][];
}

export interface Setup {
  /** `source` to the target it starts with, or null for a route nobody set yet. */
  active: Record<string, string | null>;
  /** The send limit of each `mcp` source in the walk, which its configuration must have too. */
  limits: Record<string, { perHour: number; perDay: number }>;
  events: (world: World) => Event[];
}

export class World {
  now = START;
  waits = 0;
  sends: Send[] = [];
  /** The newest lease accepted for each source, by the rule in docs/design.md. */
  leases: Record<string, { target: string; lease: number }> = {};
  pending: Pending[] = [];
  readonly answers = new Set<string>();
  private relay: Relay;
  private saveFails = false;
  /** The settle function of the send the Relay just started, if it started one. */
  private started: Pending["settle"] | undefined;
  private startedAt: string | undefined;
  /** True until a call first awaits. A send after that means its checks may be stale. */
  private calling = false;
  private late = false;
  private firstAt = "";
  private readonly state: DurableObjectState;
  private readonly setup: Setup;

  constructor(state: DurableObjectState, setup: Setup) {
    this.state = state;
    this.setup = setup;
    this.relay = this.boot();
  }

  private boot(): Relay {
    const relay = new Relay(this.state, env);
    const target = relay as unknown as { record: (...args: unknown[]) => void };
    const record = target.record.bind(relay);
    target.record = (...args) => {
      if (this.saveFails) throw new Error("synthetic storage failure");
      record(...args);
    };
    return relay;
  }

  /** The outgoing request of an HTTP target, in place of `fetch`. */
  fetch(input: RequestInfo | URL): Promise<Response> {
    if (!this.calling) {
      this.late = true;
      return Promise.resolve(new Response(null, { status: 500 }));
    }
    const { promise, resolve, reject } = Promise.withResolvers<Response>();
    this.startedAt = new Request(input).url;
    this.started = (how) => {
      if (how === "timeout") reject(new DOMException("synthetic", "TimeoutError"));
      else if (how === "lost") reject(new TypeError("Network connection lost."));
      else if (how === "ok-body-fails")
        resolve({
          status: 200,
          body: { cancel: () => Promise.reject(new TypeError("Network connection lost.")) },
        } as unknown as Response);
      else {
        const refusal = how === "rejected" ? 401 : how === "error" ? 500 : 429;
        const status = how.startsWith("ok") ? 200 : refusal;
        resolve(new Response(null, { status }));
      }
    };
    return promise;
  }

  /** The Muse exchange, in place of `sendGadget`, which classifies its own endings. */
  gadget(): Promise<Outcome> {
    if (!this.calling) {
      this.late = true;
      return Promise.resolve({ state: "cleared", status: 500, reason: "late" });
    }
    const { promise, resolve } = Promise.withResolvers<Outcome>();
    this.startedAt = "muse";
    this.started = (how) => {
      if (how === "timeout" || how === "lost" || how === "error")
        resolve({ state: "unknown", reason: how });
      else if (how.startsWith("ok")) resolve({ state: "forwarded", status: 200 });
      else resolve({ state: "cleared", status: 400, reason: "muse_chat_rejected" });
    };
    return promise;
  }

  /** Whether the Relay holds back Muse sends: its only state in memory between calls. */
  get busy(): boolean {
    return (this.relay as unknown as { museSending: boolean }).museSending;
  }

  activeOf(source: string): string | null {
    return this.leases[source]?.target ?? this.setup.active[source] ?? null;
  }

  async apply(event: Event): Promise<string[]> {
    switch (event.do) {
      case "wait":
        this.now += event.ms;
        this.waits += 1;
        this.sends = this.sends.filter((send) => send.at >= this.now - WEEK);
        return [];
      case "crash":
        for (const { send } of this.pending) {
          send.ran = "maybe";
          send.lockedUntil = send.at + LOCK;
        }
        this.pending = [];
        this.relay = this.boot();
        return [];
      case "activate":
        return this.activate(event);
      case "end":
        return this.end(event.send, event.how);
      case "call":
        return this.call(event.source, event.id);
    }
  }

  private async activate(event: Event & { do: "activate" }): Promise<string[]> {
    const { source, target, lease } = event;
    const before = this.leases[source];
    const result = await this.relay.setActive(source, target, LEASE + lease);
    // The newest lease wins in any order of calls; at the same lease the first target stays.
    const wins =
      !before || lease > before.lease || (lease === before.lease && target === before.target);
    if (wins) this.leases[source] = { target, lease };
    this.answers.add(`set_active:${result.ok ? "set" : result.reason}`);
    return result.ok === wins ? [] : [`set_active answered ${JSON.stringify(result)}`];
  }

  private async call(source: string, id: string): Promise<string[]> {
    const limit = this.setup.limits[source];
    const earlier = this.sends.filter((send) => send.source === source && send.id === id);
    const target = this.activeOf(source);
    this.started = undefined;
    this.startedAt = undefined;
    this.late = false;
    this.calling = true;
    const answer = limit
      ? this.relay.fire(source, id).then((result) => {
          if ("firstAt" in result) this.firstAt = result.firstAt;
          return "status" in result ? result.status : result.error;
        })
      : this.relay.forward(source, id, new Uint8Array(), "mail_synthetic");
    this.calling = false;
    const broken: string[] = [];

    if (this.started) {
      const send: Send = {
        source,
        id,
        target: target ?? "none",
        at: this.now,
        ran: "in-flight",
        lockedUntil: 0,
      };
      if (earlier.some((other) => other.ran === "in-flight"))
        broken.push("two sends of one id at once");
      if (earlier.some((other) => other.ran === "yes"))
        broken.push("sent again after the receiver answered 200");
      if (earlier.some((other) => other.lockedUntil > this.now))
        broken.push("sent inside the lock");
      if (limit && earlier.length > 0)
        broken.push("fired again although the first send may have arrived");
      if (limit && this.used(source, HOUR) >= limit.perHour) broken.push("over the hourly limit");
      if (limit && this.used(source, DAY) >= limit.perDay) broken.push("over the daily limit");
      if (target === null || this.startedAt !== ADDRESSES[target])
        broken.push(`sent to ${this.startedAt} while ${target} is active`);
      if (target === "muse" && this.pending.some((other) => other.send.target === "muse"))
        broken.push("two Muse exchanges at once");
      // A notification's resend replaces the send that may not have arrived.
      if (!limit) this.sends = this.sends.filter((other) => !earlier.includes(other));
      this.sends.push(send);
      this.pending.push({ send, settle: this.started, answer });
      return broken;
    }

    const text = await answer;
    if (this.late) return ["sent after an await, when another call may have changed the record"];
    this.answers.add(`${limit ? "fire" : "deliver"}:${text}`);
    const inFlight = earlier.some((send) => send.ran === "in-flight");
    const locked = earlier.some((send) => send.lockedUntil > this.now);
    const ran = earlier.some((send) => send.ran === "yes");
    // Why the Relay may refuse to send, from what the sender and receiver saw.
    let expected: string;
    if (ran) expected = limit ? "already_forwarded" : "forwarded";
    else if (inFlight || locked) expected = limit ? "unavailable" : "retry";
    else if (limit && earlier.length > 0) expected = "unknown";
    else if (target === null) expected = limit ? "unavailable" : "retry";
    else if (target === "muse" && this.pending.some((other) => other.send.target === "muse"))
      expected = limit ? "unavailable" : "busy";
    else if (
      limit &&
      (this.used(source, HOUR) >= limit.perHour || this.used(source, DAY) >= limit.perDay)
    )
      expected = "rate_limited";
    else expected = "a send";
    if (text === "already_forwarded" && this.firstAt !== new Date(earlier[0]!.at).toISOString())
      broken.push(`reported ${this.firstAt} as the first send`);
    if (text !== expected) broken.push(`answered ${text} without a send, expected ${expected}`);
    return broken;
  }

  /** Sends that hold a slot: every one in the window but those the receiver refused. */
  private used(source: string, window: number): number {
    return this.sends.filter((send) => send.source === source && send.at > this.now - window)
      .length;
  }

  private async end(index: number, how: Ending): Promise<string[]> {
    const [{ send, settle, answer }] = this.pending.splice(index, 1) as [Pending];
    this.saveFails = how.endsWith("save-fails");
    settle(how);
    const text = await answer;
    this.answers.add(`${this.setup.limits[send.source] ? "fire" : "deliver"}:${text}`);
    const unclear =
      how === "timeout" || how === "lost" || (how === "error" && send.source in this.setup.limits);
    const ran = how.startsWith("ok") ? "yes" : unclear ? "maybe" : "no";
    if (this.saveFails) {
      send.ran = "maybe";
      send.lockedUntil = send.at + LOCK;
    } else if (ran === "no") this.sends = this.sends.filter((other) => other !== send);
    else send.ran = ran;
    this.saveFails = false;
    const expected = this.setup.limits[send.source]
      ? { yes: "forwarded", maybe: "unknown", no: "unavailable" }[ran]
      : ran === "yes"
        ? "forwarded"
        : "retry";
    return text === expected ? [] : [`answered ${text} after ${how}, expected ${expected}`];
  }

  /** What `get_routes` reports in every state. */
  async reported(): Promise<string[]> {
    const broken: string[] = [];
    for (const route of await this.relay.getRoutes()) {
      const limit = this.setup.limits[route.source];
      if (!(route.source in this.setup.active)) continue;
      if (route.active !== this.activeOf(route.source))
        broken.push(`get_routes reports ${route.active} active`);
      if (!limit) continue;
      const left = [
        limit.perHour - this.used(route.source, HOUR),
        limit.perDay - this.used(route.source, DAY),
      ];
      if (route.fire!.leftHour !== left[0] || route.fire!.leftDay !== left[1])
        broken.push(`get_routes reports ${route.fire!.leftHour}/${route.fire!.leftDay} left`);
    }
    return broken;
  }

  /** The state without absolute times, so that equal states reached at other times merge. */
  key(): string {
    const age = (at: number) => Math.min(this.now - at, WEEK + 1);
    const rows = (table: string) =>
      this.state.storage.sql.exec<Row>(`SELECT * FROM ${table}`).toArray();
    return JSON.stringify([
      this.waits,
      this.busy,
      // Which of two sends started first makes no difference to what may follow.
      this.sends
        .map((send) =>
          [
            send.source,
            send.id,
            send.ran,
            Math.max(send.lockedUntil - this.now, 0),
            age(send.at),
          ].join(" "),
        )
        .toSorted(),
      this.leases,
      rows("deliveries").map((row) => [
        row["source"],
        row["webhook_id"],
        row["state"],
        Math.max(Number(row["lock_until"]) - this.now, 0),
        age(Number(row["updated_at"])),
      ]),
      rows("routes").map((row) => [row["route"], row["active"], row["lease_unix"]]),
      rows("fires").map((row) => [row["source"], row["webhook_id"], age(Number(row["at"]))]),
    ]);
  }

  save(): Snapshot {
    return {
      now: this.now,
      waits: this.waits,
      sends: structuredClone(this.sends),
      leases: structuredClone(this.leases),
      rows: TABLES.map((table) =>
        this.state.storage.sql.exec<Row>(`SELECT * FROM ${table}`).toArray(),
      ),
    };
  }

  /** Puts back a state with nothing in flight, and with a Relay that remembers nothing. */
  restore(snapshot: Snapshot): void {
    this.now = snapshot.now;
    this.waits = snapshot.waits;
    this.sends = structuredClone(snapshot.sends);
    this.leases = structuredClone(snapshot.leases);
    this.pending = [];
    for (const [index, table] of TABLES.entries()) {
      this.state.storage.sql.exec(`DELETE FROM ${table}`);
      for (const row of snapshot.rows[index]!) {
        const names = Object.keys(row);
        this.state.storage.sql.exec(
          `INSERT INTO ${table}(${names.join()}) VALUES (${names.map(() => "?").join()})`,
          ...Object.values(row),
        );
      }
    }
    this.relay = this.boot();
  }
}

/** Each target's synthetic address in vitest.config.ts. */
const GROK = "example.invalid/automations/webhook";
const ADDRESSES: Record<string, string> = {
  "grok-a-inbox": `https://grok-a.${GROK}/synthetic-a`,
  "grok-b-inbox": `https://grok-b.${GROK}/synthetic-b`,
  "grok-a-desk": `https://grok-a.${GROK}/synthetic-a-desk`,
  "grok-b-desk": `https://grok-b.${GROK}/synthetic-b-desk`,
  claude: "https://api.anthropic.com/v1/claude_code/routines/trig_synthetic0/fire",
  muse: "muse",
};

/** More states than this means that a walk's events no longer bound it. */
const MAX_STATES = 60_000;

export interface Walk {
  states: number;
  answers: string[];
  /** Each broken rule with the shortest order of events that breaks it. */
  failures: string[];
}

/** The world the mocked `sendGadget` belongs to; set while a walk runs. */
export let current: World | undefined;

export async function walk(setup: Setup): Promise<Walk> {
  return runInDurableObject(relayStub(env), async (_instance, state) => {
    const world = new World(state, setup);
    current = world;
    // Plain replacements: a `vi.spyOn` keeps every call, which fills the isolate's memory.
    const real = { now: Date.now, log: console.log, timeout: AbortSignal.timeout, fetch };
    Date.now = () => world.now;
    console.log = () => undefined;
    AbortSignal.timeout = () => new AbortController().signal;
    globalThis.fetch = (input) => world.fetch(input as string);
    try {
      return await explore(world, setup);
    } finally {
      Date.now = real.now;
      console.log = real.log;
      AbortSignal.timeout = real.timeout;
      globalThis.fetch = real.fetch;
      current = undefined;
    }
  });
}

/** An event in a failure's path, such as `call to-grok claude-20261128-001`. */
const text = (event: Event) => Object.values(event).join(" ");

async function explore(world: World, setup: Setup): Promise<Walk> {
  const empty: Snapshot = {
    now: START,
    waits: 0,
    sends: [],
    leases: {},
    rows: TABLES.map(() => []),
  };
  world.restore(empty);
  const failures = new Map<string, string>();
  const seen = new Set([world.key()]);
  // Breadth first, so the first path to a broken rule is a shortest one.
  let queue: { from: Snapshot; tail: Event[]; path: Event[] }[] = [
    { from: empty, tail: [], path: [] },
  ];
  while (queue.length > 0) {
    const next: typeof queue = [];
    for (const [index, { from, tail, path }] of queue.entries()) {
      // The runtime resets an object whose writes wait too long for the event loop.
      if (index % 100 === 0) await scheduler.wait(0);
      const rebuild = async () => {
        world.restore(from);
        for (const event of tail) await world.apply(event);
      };
      await rebuild();
      for (const event of setup.events(world)) {
        await rebuild();
        const broken = [...(await world.apply(event)), ...(await world.reported())];
        const now = [...path, event];
        for (const rule of broken)
          if (!failures.has(rule)) failures.set(rule, now.map(text).join(", "));
        const key = world.key();
        if (broken.length > 0 || seen.has(key)) continue;
        seen.add(key);
        next.push(
          world.pending.length === 0 && !world.busy
            ? { from: world.save(), tail: [], path: now }
            : { from, tail: [...tail, event], path: now },
        );
      }
    }
    queue = next;
    if (seen.size > MAX_STATES) throw new Error(`more than ${MAX_STATES} states`);
  }
  return {
    states: seen.size,
    answers: [...world.answers].toSorted(),
    failures: [...failures].map(([rule, path]) => `${rule}: ${path}`),
  };
}
