import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIMITS } from "../src/config.ts";
import { FumiNotification, handleIngress, handleMatrixPush } from "../src/ingress.ts";
import { relayStub, type Outcome } from "../src/relay.ts";
import {
  EVENT_ID,
  matrixPush,
  nextLease,
  notification,
  ROOM_ID,
  signedRequest,
} from "./helpers.ts";

// Notifications that arrive while Muse takes another message wait for their turn in the
// order of arrival (docs/design.md#matrix-notifications).

const muse = vi.hoisted(() => ({
  texts: [] as string[],
  exchange: (_text: string): Promise<Outcome> => Promise.reject(new Error("not set")),
}));
vi.mock("../src/muse/session.ts", () => ({
  sendGadget: (_device: unknown, _storage: unknown, text: string) => {
    muse.texts.push(text);
    return muse.exchange(text);
  },
}));

const relay = () => relayStub(env);
const SENT: Outcome = { state: "forwarded", status: 200 };
const send = (id: string, source = "matrix") =>
  relay().forwardInTurn(source, id, new Uint8Array(), id);
const range = (count: number) => Array.from({ length: count }, (_, index) => `$${index}`);
const limits = LIMITS as { museWaitMs: number };
const { museWaitMs } = LIMITS;

beforeEach(async () => {
  muse.texts = [];
  muse.exchange = async () => {
    await scheduler.wait(20);
    return SENT;
  };
  expect((await relay().setActive("fumi", "muse", nextLease())).ok).toBe(true);
  await runInDurableObject(relay(), (_, state) => {
    state.storage.sql.exec("DELETE FROM deliveries");
    state.storage.sql.exec("DELETE FROM fires");
  });
});
afterEach(() => {
  limits.museWaitMs = museWaitMs;
  vi.restoreAllMocks();
});

describe("turns with Muse", () => {
  it("serves a long batch in order, four at a time as Tuwunel sends it", async () => {
    const ids = range(16);
    const rest = ids.values();
    // Each of the four sends the next event as soon as its last one is answered.
    const answers = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const results: string[] = [];
        // oxlint-disable-next-line no-await-in-loop -- As above.
        for (const id of rest) results.push(await send(id));
        return results;
      }),
    );
    expect(answers.flat()).toEqual(ids.map(() => "forwarded"));
    expect(muse.texts).toEqual(ids);
  });

  it("gives fumi's notifications the same turns", async () => {
    await Promise.all([send("$1"), send("op_1", "fumi"), send("$2"), send("op_2", "fumi")]);
    expect(muse.texts).toEqual(["$1", "op_1", "$2", "op_2"]);
  });

  it("sends a waiting duplicate once and passes its turn on", async () => {
    const answers = await Promise.all(["$1", "$1", "$2", "$2", "$2", "$3"].map((id) => send(id)));
    // The second `$1` arrives inside the lock of the first; the others find `$2` forwarded.
    expect(answers).toEqual([
      "forwarded",
      "retry",
      ...Array.from({ length: 4 }, () => "forwarded"),
    ]);
    expect(muse.texts).toEqual(["$1", "$2", "$3"]);
  });

  it("passes the turn on after a failed exchange", async () => {
    muse.exchange = async (text) => {
      await scheduler.wait(20);
      return text === "$1" ? { state: "unknown", reason: "timeout" } : SENT;
    };
    expect(await Promise.all([send("$1"), send("$2")])).toEqual(["retry", "forwarded"]);
  });

  it("takes its turn after a handoff wake, which never waits", async () => {
    const answers = await Promise.all([
      relay().fire("to-muse", "desk-20270101-001"),
      send("$1"),
      relay().fire("to-muse", "desk-20270101-002"),
    ]);
    expect(answers).toEqual([{ status: "forwarded" }, "forwarded", { error: "unavailable" }]);
  });

  it("gives up after the wait, and never sends that one later", async () => {
    limits.museWaitMs = 30;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    muse.exchange = async () => {
      await scheduler.wait(150);
      return SENT;
    };
    const first = send("$1");
    expect(await Promise.all([send("$2"), send("$3")])).toEqual(["retry", "retry"]);
    expect(JSON.stringify(log.mock.calls)).toContain("muse_busy");
    expect(await first).toBe("forwarded");
    expect(muse.texts).toEqual(["$1"]);
    expect(await send("$2")).toBe("forwarded");
  });
});

it("finishes a delivery whose source has disconnected", async () => {
  const requests = [
    ["fumi", handleIngress, await signedRequest(notification())],
    ["matrix", handleMatrixPush, matrixPush({ event_id: EVENT_ID, room_id: ROOM_ID })],
  ] as const;
  for (const [source, handle, request] of requests) {
    const ctx = createExecutionContext();
    const waitUntil = vi.spyOn(ctx, "waitUntil");
    // oxlint-disable-next-line no-await-in-loop -- One source after the other.
    expect((await handle(request, env, ctx, source)).status).toBe(200);
    expect(waitUntil, source).toHaveBeenCalledOnce();
    // oxlint-disable-next-line no-await-in-loop -- As above.
    await waitOnExecutionContext(ctx);
  }
  const ctx = createExecutionContext();
  const waitUntil = vi.spyOn(ctx, "waitUntil");
  const entrypoint = new FumiNotification(ctx, env);
  expect(await entrypoint.notify("op_disconnected", notification())).toBe(true);
  expect(waitUntil).toHaveBeenCalledOnce();
  await waitOnExecutionContext(ctx);
});
