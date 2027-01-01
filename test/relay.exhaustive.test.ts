import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { LIMITS, ROUTES, SOURCES, TARGETS } from "../src/config.ts";
import { classifyResponse, relayStub } from "../src/relay.ts";
import { current, DAY, HOUR, LOCK, walk, WEEK } from "./relay-walk.ts";
import type { Ending, Event, World } from "./relay-walk.ts";

// The Relay's deduplication, limits and choice of target in every order of calls, answers,
// crashes, waits and set_active calls that a few ids can meet (docs/design.md#verification).

vi.mock("../src/muse/session.ts", () => ({ sendGadget: () => current!.gadget() }));

const ENDINGS: Ending[] = [
  "ok",
  "ok-body-fails",
  "ok-save-fails",
  "refused",
  "refused-save-fails",
  "rejected",
  "error",
  "timeout",
  "lost",
];
const FIRE_ANSWERS = ["already_forwarded", "forwarded", "rate_limited", "unavailable", "unknown"];
const fired = FIRE_ANSWERS.map((answer) => `fire:${answer}`);
const handoffs = (count: number) =>
  Array.from({ length: count }, (_, index) => `claude-20261128-00${index + 1}`);

/** A call for each id sent before and for one new id: which new one makes no difference. */
function calls(world: World, source: string, ids: readonly string[]): Event[] {
  const unused = ids.findIndex(
    (id) => !world.sends.some((send) => send.source === source && send.id === id),
  );
  return ids
    .slice(0, unused < 0 ? ids.length : unused + 1)
    .map((id) => ({ do: "call", source, id }));
}

/** Every end of each send in flight, and a crash that cuts all of them off. */
const ends = (world: World): Event[] => [
  ...world.pending.flatMap((_, send) => ENDINGS.map((how): Event => ({ do: "end", send, how }))),
  ...(world.pending.length > 0 ? [{ do: "crash" } as const] : []),
];

/**
 * Up to `count` waits, each to a time where a record or a slot changes its meaning. None
 * passes during a send: its timeout ends it inside the lock, as tested below.
 */
const waits = (world: World, count: number, lengths: readonly number[]): Event[] =>
  world.pending.length > 0 || world.waits === count
    ? []
    : lengths.map((ms) => ({ do: "wait", ms }));

const activations = (source: string, leases: readonly number[]): Event[] =>
  ROUTES[source]!.targets.flatMap((target) =>
    leases.map((lease): Event => ({ do: "activate", source, target, lease })),
  );

const restore: (() => void)[] = [];
afterEach(() => {
  for (const undo of restore.splice(0)) undo();
});

/** Lowers the limits of `mcp` sources, so that a few ids reach them. */
function limits(changes: Record<string, { perHour: number; perDay: number }>) {
  for (const [source, limit] of Object.entries(changes)) {
    const config = SOURCES[source]!;
    if (config.kind !== "mcp") throw new Error(`${source} is not an mcp source`);
    const before = config.limit;
    config.limit = limit;
    restore.push(() => {
      config.limit = before;
    });
  }
  return changes;
}

vi.setConfig({ testTimeout: 60_000 });

it.each([
  // One send an hour: a slot comes back after an hour, then the daily limit holds.
  {
    limit: { perHour: 1, perDay: 2 },
    waited: 3,
    lengths: [HOUR - 1, HOUR, DAY - 1, DAY],
    least: 4000,
  },
  // Two sends in flight, with a third id that must wait for a slot.
  {
    limit: { perHour: 2, perDay: 2 },
    waited: 1,
    lengths: [LOCK - 1, LOCK, WEEK, WEEK + 1],
    least: 1000,
  },
])("fires each handoff at most once within $limit", async ({ limit, waited, lengths, least }) => {
  const { states, answers, failures } = await walk({
    active: { "to-grok": null },
    limits: limits({ "to-grok": limit }),
    events: (world) => [
      ...(world.leases["to-grok"] ? [] : activations("to-grok", [1])),
      ...calls(world, "to-grok", handoffs(3)),
      ...ends(world),
      ...waits(world, waited, lengths),
    ],
  });
  expect(failures).toEqual([]);
  expect(answers).toEqual([...fired, "set_active:set"]);
  expect(states).toBeGreaterThan(least);
});

it("sends one Muse wake at a time without holding back another route", async () => {
  const { states, answers, failures } = await walk({
    active: { "to-muse": "muse", "to-claude": "claude" },
    limits: limits({
      "to-muse": { perHour: 2, perDay: 2 },
      "to-claude": { perHour: 1, perDay: 1 },
    }),
    events: (world) => [
      ...calls(world, "to-muse", handoffs(3)),
      ...calls(world, "to-claude", handoffs(2)),
      ...ends(world),
      ...waits(world, 1, [LOCK - 1, LOCK, WEEK + 1]),
    ],
  });
  expect(failures).toEqual([]);
  expect(answers).toEqual(fired);
  expect(states).toBeGreaterThan(1000);
});

it("shares one Muse exchange between Matrix events and handoff wakes", async () => {
  const { states, answers, failures } = await walk({
    active: { matrix: "muse", "to-muse": "muse" },
    limits: limits({ "to-muse": { perHour: 1, perDay: 1 } }),
    events: (world) => [
      ...calls(world, "matrix", ["$1", "$2"]),
      ...calls(world, "to-muse", handoffs(1)),
      ...ends(world),
      ...waits(world, 1, [LOCK - 1, LOCK, WEEK, WEEK + 1]),
    ],
  });
  expect(failures).toEqual([]);
  expect(answers).toEqual([
    "deliver:busy",
    "deliver:forwarded",
    "deliver:retry",
    ...fired.filter((answer) => answer !== "fire:rate_limited"),
  ]);
  expect(states).toBeGreaterThan(200);
});

it("shares one Muse exchange between fumi's notifications and handoff wakes", async () => {
  const { states, answers, failures } = await walk({
    active: { fumi: null, "to-muse": "muse" },
    limits: limits({ "to-muse": { perHour: 1, perDay: 1 } }),
    events: (world) => [
      ...(world.leases["fumi"]
        ? calls(world, "fumi", ["op_1", "op_2"])
        : [{ do: "activate", source: "fumi", target: "muse", lease: 1 } as const]),
      ...calls(world, "to-muse", handoffs(1)),
      ...ends(world),
      ...waits(world, 1, [LOCK - 1, LOCK, WEEK, WEEK + 1]),
    ],
  });
  expect(failures).toEqual([]);
  expect(answers).toEqual([
    "deliver:busy",
    "deliver:forwarded",
    "deliver:retry",
    ...fired.filter((answer) => answer !== "fire:rate_limited"),
    "set_active:set",
  ]);
  expect(states).toBeGreaterThan(200);
});

it("forwards each webhook until it is answered, to the target of the newest lease", async () => {
  // `fire` stores a handoff under this same id, for its own source.
  const [handoff] = handoffs(1) as [string];
  const { states, answers, failures } = await walk({
    active: { fumi: null, "to-claude": "claude" },
    limits: limits({ "to-claude": { perHour: 1, perDay: 1 } }),
    events: (world) => [
      ...activations("fumi", [1, 2]),
      ...calls(world, "fumi", [`mcp_${handoff}`]),
      ...calls(world, "to-claude", [handoff]),
      ...ends(world),
      ...waits(world, 2, [LOCK - 1, LOCK, WEEK, WEEK + 1]),
    ],
  });
  expect(failures).toEqual([]);
  expect(answers).toEqual([
    "deliver:forwarded",
    "deliver:retry",
    ...fired.filter((answer) => answer !== "fire:rate_limited"),
    "set_active:set",
    "set_active:stale_lease",
  ]);
  expect(states).toBeGreaterThan(4000);
});

it("keeps the target of the newest lease in every order of set_active calls", async () => {
  const { states, failures } = await walk({
    active: { "to-grok": null },
    limits: {},
    events: () => activations("to-grok", [1, 2, 3]),
  });
  expect(failures).toEqual([]);
  expect(states).toBe(7);
});

it("uses a stored target only while the route lists it", async () => {
  await runInDurableObject(relayStub(env), async (relay, state) => {
    for (const stored of [null, ...Object.keys(TARGETS)]) {
      state.storage.sql.exec(`DELETE FROM routes`);
      if (stored)
        for (const source of Object.keys(ROUTES))
          state.storage.sql.exec(`INSERT INTO routes VALUES (?, ?, 1, 1)`, source, stored);
      // oxlint-disable-next-line no-await-in-loop -- Each round replaces the stored target.
      for (const { source, active } of await relay.getRoutes()) {
        const { targets } = ROUTES[source]!;
        const only = targets.length === 1 ? targets[0]! : null;
        const expected = stored === null ? only : targets.includes(stored) ? stored : null;
        expect(active, `${source} with ${stored}`).toBe(expected);
      }
    }
  });
});

it("ends every send inside its lock", () => {
  for (const [name, target] of Object.entries(TARGETS))
    expect(target.timeoutMs ?? LIMITS.forwardTimeoutMs, name).toBeLessThan(LOCK);
});

it("classifies every status a target can answer", () => {
  for (let status = 200; status < 600; status++) {
    const unavailable = status === 429 || (status >= 300 && status < 400) || status >= 500;
    const webhook =
      status < 300
        ? { state: "forwarded", status }
        : {
            state: "cleared",
            status,
            reason: unavailable ? "target_unavailable" : "target_rejected",
          };
    expect(classifyResponse(status), String(status)).toEqual(webhook);
    const unclear = status === 408 || status >= 500;
    expect(classifyResponse(status, true), `${status} once`).toEqual(
      unclear ? { state: "unknown", reason: `http_${status}` } : webhook,
    );
  }
});
