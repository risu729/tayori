import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { relayStub } from "../src/relay.ts";
import { parseGadget } from "../src/muse/device.ts";
import { response } from "../src/muse/frames.ts";
import { handshake } from "../src/muse/noise.ts";
import { sendGadget } from "../src/muse/session.ts";
import { LIMITS } from "../src/config.ts";
import {
  EVENT_ID,
  matrixPush,
  nextLease,
  notification,
  PUSHKEY,
  ROOM_ID,
  signedRequest,
} from "./helpers.ts";
import fixture from "./muse-peer.json" with { type: "json" };

const relay = () => relayStub(env);
const device = parseGadget(env.TARGET_MUSE)!;
const decode = (text: string) => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));
const base64url = (text: string) =>
  text.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const fire = (id = "001") => relay().fire("to-muse", `desk-20261221-${id}`);
const route = async () => (await relay().getRoutes()).find((item) => item.source === "to-muse")!;

beforeEach(async () => {
  await runInDurableObject(relay(), async (_, state) => {
    state.storage.kv.delete("muse:tokens");
    state.storage.kv.delete("muse:chat");
    for (const table of ["fires", "deliveries"])
      state.storage.sql.exec(`DELETE FROM ${table} WHERE source IN ('to-muse', 'fumi', 'matrix')`);
    state.storage.sql.exec("DELETE FROM target_status WHERE target='muse'");
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

// Repeat the Linux SDK's synthetic exchange from muse-peer.py. Only key
// generation and UUIDs are deterministic. All Web Crypto operations are real.
function deterministicKeys() {
  let calls = 0;
  vi.spyOn(crypto, "randomUUID").mockReturnValue(
    fixture.registrationId as ReturnType<typeof crypto.randomUUID>,
  );
  vi.spyOn(crypto.subtle, "generateKey").mockImplementation(async () => {
    const i = calls++ % 2;
    const raw = fixture.clientPublic[i]!;
    const publicKey = await crypto.subtle.importKey("raw", decode(raw), "X25519", true, []);
    const d = base64url(btoa(String.fromCharCode(i === 0 ? 1 : 4).repeat(32)));
    const privateKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "X25519", x: base64url(raw), d },
      "X25519",
      false,
      ["deriveBits"],
    );
    return { publicKey, privateKey };
  });
}

type Mode =
  | "accept"
  | "reject"
  | "busy"
  | "cut-busy"
  | "read-only"
  | "all-read-only"
  | "read-only-then-cut"
  | "disconnect"
  | "no-ack"
  | "bad-tag"
  | "refuse"
  | "unpaired"
  | "removed"
  | "wrongChat"
  | "mainChat"
  | "noThread"
  | "unavailable";
function mockMuse(mode: Mode = "accept") {
  deterministicKeys();
  const calls: { url: string; redirect: string; auth: string | null; body: unknown }[] = [];
  const sent: Uint8Array[] = [];
  let refresh = 0;
  let connections = 0;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    calls.push({
      url: request.url,
      redirect: request.redirect,
      auth: request.headers.get("Authorization"),
      body: request.body ? await request.json() : null,
    });
    if (request.url === "https://api.muse.ai/device_token/refresh") {
      refresh++;
      return Response.json({
        payload: {
          access_token: `access-${refresh}`,
          refresh_token: `hatch_refresh:next-${refresh}`,
        },
      });
    }
    if (request.url === "https://api.muse.ai/fetch_vms")
      return Response.json({
        vm_list: [
          { vm_id: "wrong", default: true, vm_auth_token: "wrong-vm" },
          { vm_id: device.vmId, vm_url: "wss://never-follow.invalid", vm_auth_token: "vm-only" },
        ],
      });
    if (request.url === "https://api.muse.ai/vm/wake") return new Response(null, { status: 200 });
    if (request.url !== "https://hatch.metaaivm.com/v1/noise?vm_id=synthetic-vm")
      throw new Error("Unexpected outbound host or path");
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    connections++;
    server.binaryType = "arraybuffer";
    let index = 0;
    server.addEventListener("message", ({ data }) => {
      if (!(data instanceof ArrayBuffer)) return;
      sent.push(new Uint8Array(data));
      index++;
      if (index === 1) server.send(decode(fixture.hello));
      if (index === 4) {
        if (mode === "refuse") server.send(decode(fixture.refused));
        else if (mode === "unpaired") server.send(decode(fixture.unpaired));
        else for (const frame of fixture.registered) server.send(decode(frame));
      }
      if (index === 5) {
        if (mode === "disconnect") server.close();
        else if (mode === "no-ack") server.send(decode(fixture.missingId));
        else if (mode === "reject") server.send(decode(fixture.rejected));
        else if (mode === "cut-busy") {
          server.send(decode(fixture.busy[0]!));
          server.close();
        } else if (mode === "all-read-only" || (mode.startsWith("read-only") && connections === 1))
          server.send(decode(fixture.readOnly));
        else if (mode === "read-only-then-cut") server.close();
        else if (mode === "read-only") server.send(decode(fixture.acceptedNew));
        else if (mode === "bad-tag") server.send(new Uint8Array(24));
        else if (
          mode === "removed" ||
          mode === "wrongChat" ||
          mode === "mainChat" ||
          mode === "noThread" ||
          mode === "unavailable"
        )
          server.send(decode(fixture[mode]));
        else
          for (const frame of mode === "busy" ? fixture.busy : fixture.accepted)
            server.send(decode(frame));
      }
    });
    return new Response(null, { status: 101, webSocket: client });
  });
  return { calls, sent, spy };
}

describe("Muse Gadget", () => {
  it("exports a fresh X25519 public key in the Workers runtime", async () => {
    const sent: Uint8Array[] = [];
    const start = () =>
      handshake({
        async send(packet) {
          sent.push(packet);
        },
        async read() {
          throw new Error("synthetic disconnect");
        },
      });
    await expect(start()).rejects.toThrow("synthetic disconnect");
    await expect(start()).rejects.toThrow("synthetic disconnect");
    expect(sent[0]).toHaveLength(32);
    expect(sent[1]).toHaveLength(32);
    expect(sent[1]).not.toEqual(sent[0]);
  });

  it("requires device credentials and a fixed side chat, never a supplied endpoint", () => {
    expect(device).not.toBeNull();
    for (const value of [
      undefined,
      "{}",
      "broken",
      JSON.stringify({ ...device, sessionId: "" }),
      JSON.stringify({ ...device, vmId: "x&y=1" }),
      JSON.stringify({ ...device, sdkToken: "bad" }),
      JSON.stringify({ ...device, refreshToken: "bad\nheader" }),
      JSON.stringify({ ...device, nodeId: "other" }),
      JSON.stringify({ ...device, url: "https://elsewhere.invalid" }),
    ])
      expect(parseGadget(value)).toBeNull();
    expect(() => response(new Uint8Array())).toThrow();
  });

  it("completes the SDK handshake, targets the paired VM and side chat, then deduplicates", async () => {
    const { calls, sent } = mockMuse();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const cryptoSpy = vi.spyOn(crypto.subtle, "encrypt");
    const fired = await fire();
    const status = await route();
    expect(fired, JSON.stringify(status)).toEqual({ status: "forwarded" });
    expect(await fire()).toMatchObject({ status: "already_forwarded" });
    expect(calls).toHaveLength(3);
    expect(calls.every((r) => r.redirect === "manual")).toBe(true);
    expect(calls.map((r) => r.auth)).toEqual([
      "Bearer hatch_refresh:synthetic-refresh",
      "Bearer access-1",
      "Bearer vm-only",
    ]);
    expect(calls[0]!.body).toEqual({ device_id: device.nodeId, sdk_token: device.sdkToken });
    expect(sent).toHaveLength(5);
    expect(sent[0]).toEqual(decode(fixture.clientPublic[0]!));
    expect(sent[1]).toEqual(decode(fixture.finish));
    const plaintext = cryptoSpy.mock.calls
      .map((call) => new TextDecoder().decode(call[2]))
      .join("\n");
    expect(plaintext).toContain('"commands_v2":{}');
    expect(plaintext).toContain("/chat/stream");
    expect(plaintext).toContain(`"session_id":"${device.sessionId}"`);
    expect(plaintext).toContain("desk-20261221-001");
    expect(plaintext).not.toContain("system.run");
    expect(status.targets[0]).toMatchObject({ lastStatus: "200", lastReason: "forwarded" });
    expect(status.fire!.leftHour).toBe(5);
    const audit = JSON.stringify([log.mock.calls, status]);
    for (const value of [
      device.sessionId,
      device.refreshToken,
      device.nodeId,
      device.vmId,
      device.sdkToken,
      "access-1",
      "next-1",
      "vm-only",
      "/chat/stream",
      "Tayori wake",
    ])
      expect(audit).not.toContain(value);
  });

  it.each([
    "no-ack",
    "disconnect",
    "bad-tag",
    "wrongChat",
    "mainChat",
    "noThread",
    "unavailable",
  ] as const)("preserves unknown after sending (%s)", async (mode) => {
    const { sent } = mockMuse(mode);
    expect(await fire()).toEqual({ error: "unknown" });
    expect(await fire()).toEqual({ error: "unknown" });
    expect(sent).toHaveLength(5);
    expect((await route()).fire!.leftHour).toBe(5);
  });

  describe("fumi notifications", () => {
    const notify = async (id: string) =>
      exports.default.fetch(await signedRequest(notification("mail_test-0001"), { id }));
    beforeEach(async () => {
      expect((await relay().setActive("fumi", "muse", nextLease())).ok).toBe(true);
    });

    it("sends the message ID to the side chat once, and never logs it", async () => {
      const { sent } = mockMuse();
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const cryptoSpy = vi.spyOn(crypto.subtle, "encrypt");
      expect((await notify("op_muse")).status).toBe(200);
      expect((await notify("op_muse")).status).toBe(200);
      expect(sent).toHaveLength(5);
      const plaintext = cryptoSpy.mock.calls
        .map((call) => new TextDecoder().decode(call[2]))
        .join("\n");
      expect(plaintext).toContain("fumi notification mail_test-0001.");
      expect(plaintext).toContain(`"session_id":"${device.sessionId}"`);
      expect(plaintext).not.toContain("op_muse");
      expect(JSON.stringify(log.mock.calls)).not.toContain("mail_test-0001");
      expect((await route()).fire!.leftHour).toBe(6);
    });

    it.each(["reject", "no-ack"] as const)("answers 503 and sends again after %s", async (mode) => {
      expect(mockMuse(mode).sent).toHaveLength(0);
      expect((await notify("op_again")).status).toBe(503);
      vi.restoreAllMocks();
      const { sent } = mockMuse();
      expect((await notify("op_again")).status).toBe(200);
      expect(sent).toHaveLength(5);
    });

    it("fails closed when a webhook without a message ID is routed to Muse", async () => {
      const { spy } = mockMuse();
      expect(await relay().deliver("fumi", "op_no-id", new Uint8Array(), null)).toBe("retry");
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe("Matrix notifications", () => {
    const push = (eventId = EVENT_ID, roomId = ROOM_ID) =>
      exports.default.fetch(matrixPush({ event_id: eventId, room_id: roomId }));

    it("sends the event and room IDs to the side chat once, and never logs them", async () => {
      const { sent } = mockMuse();
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const cryptoSpy = vi.spyOn(crypto.subtle, "encrypt");
      for (let attempt = 0; attempt < 2; attempt++) {
        // oxlint-disable-next-line no-await-in-loop -- The second one repeats the first.
        const answer = await push();
        expect(answer.status).toBe(200);
        // oxlint-disable-next-line no-await-in-loop -- As above.
        expect(await answer.json()).toEqual({ rejected: [] });
      }
      expect(sent).toHaveLength(5);
      const plaintext = cryptoSpy.mock.calls
        .map((call) => new TextDecoder().decode(call[2]))
        .join("\n");
      expect(plaintext).toContain(`Matrix event ${EVENT_ID} in room ${ROOM_ID}:`);
      expect(plaintext).not.toContain(PUSHKEY);
      const logged = JSON.stringify(log.mock.calls);
      for (const value of [EVENT_ID, ROOM_ID, PUSHKEY]) expect(logged).not.toContain(value);
      expect((await route()).fire!.leftHour).toBe(6);
    });

    it("sends again after a failure, without rejecting the pushkey", async () => {
      mockMuse("reject");
      const failed = await push();
      expect(failed.status).toBe(503);
      expect(await failed.json()).not.toHaveProperty("rejected");
      vi.restoreAllMocks();
      const { sent } = mockMuse();
      expect((await push()).status).toBe(200);
      expect(sent).toHaveLength(5);
    });

    it("delivers every event of a burst, one after another", async () => {
      const { sent } = mockMuse();
      // Tuwunel sends up to four at once.
      const ids = ["a", "b", "c", "d"].map((letter) => `$${letter.repeat(43)}`);
      const responses = await Promise.all(ids.map((id) => push(id)));
      expect(responses.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
      expect(sent).toHaveLength(20);
    });

    it("answers 503 when Muse stays busy for the whole wait", async () => {
      const { spy } = mockMuse();
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => (now += LIMITS.museWaitMs));
      const busy = async (value: boolean) =>
        runInDurableObject(relay(), (instance) => {
          (instance as unknown as { museSending: boolean }).museSending = value;
        });
      await busy(true);
      try {
        expect((await push()).status).toBe(503);
      } finally {
        await busy(false);
      }
      expect(spy).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(
        JSON.stringify({ event: "ingress", source: "matrix", outcome: "muse_busy" }),
      );
    });
  });

  it.each(["refuse", "reject", "cut-busy"] as const)(
    "returns the slot on an explicit rejection (%s)",
    async (mode) => {
      const { sent } = mockMuse(mode);
      expect(await fire()).toEqual({ error: "unavailable" });
      expect(sent).toHaveLength(mode === "refuse" ? 4 : 5);
      expect((await route()).fire!.leftHour).toBe(6);
    },
  );

  it("keeps Muse's error code but not its message from a refusal", async () => {
    mockMuse("busy");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await fire()).toEqual({ error: "unavailable" });
    const { targets, fire: left } = await route();
    expect(targets[0]).toMatchObject({
      lastStatus: "409",
      lastReason: "muse_chat_rejected:session_busy",
    });
    expect(left!.leftHour).toBe(6);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
  });

  it("moves to a new side chat when Muse has made the old one read-only", async () => {
    const { sent } = mockMuse("read-only");
    const cryptoSpy = vi.spyOn(crypto.subtle, "encrypt");
    const chats = () =>
      cryptoSpy.mock.calls
        .map((call) => new TextDecoder().decode(call[2]))
        .flatMap((text) => /"session_id":"([^"]+)"/.exec(text)?.[1] ?? []);
    expect(await fire()).toEqual({ status: "forwarded" });
    expect(sent).toHaveLength(10);
    // The mocked randomUUID gives the new chat this ID.
    expect(chats()).toEqual([device.sessionId, fixture.registrationId]);
    expect((await route()).fire!.leftHour).toBe(5);

    // The next message goes straight to the new chat.
    expect(await fire("002")).toEqual({ status: "forwarded" });
    expect(sent).toHaveLength(15);
    expect(chats().at(2)).toBe(fixture.registrationId);
  });

  it("keeps the new side chat when its first receipt is lost", async () => {
    mockMuse("read-only-then-cut");
    expect(await fire()).toEqual({ error: "unknown" });
    await runInDurableObject(relay(), async (_, state) => {
      expect(state.storage.kv.get("muse:chat")).toEqual({
        replaces: device.sessionId,
        sessionId: fixture.registrationId,
      });
    });
  });

  it("ignores a replacement chat that belongs to an earlier secret", async () => {
    await runInDurableObject(relay(), async (_, state) => {
      state.storage.kv.put("muse:chat", { replaces: "earlier", sessionId: fixture.registrationId });
    });
    mockMuse();
    // The accepted receipt names the secret's own chat.
    expect(await fire()).toEqual({ status: "forwarded" });
  });

  it("keeps the old side chat when Muse refuses the new one too", async () => {
    const { sent } = mockMuse("all-read-only");
    expect(await fire()).toEqual({ error: "unavailable" });
    expect(sent).toHaveLength(10);
    const { targets, fire: left } = await route();
    expect(targets[0]!.lastReason).toBe("muse_chat_rejected:read_only_session");
    expect(left!.leftHour).toBe(6);
    await runInDurableObject(relay(), async (_, state) => {
      expect(state.storage.kv.get("muse:chat")).toBeUndefined();
    });
  });

  it("reuses the encrypted pair and rotates only on a rejected cached token", async () => {
    const { calls, spy } = mockMuse();
    expect(await fire()).toEqual({ status: "forwarded" });
    const stored = await runInDurableObject(relay(), async (_, state) => {
      const record = state.storage.kv.get<{ sealed: Uint8Array }>("muse:tokens")!;
      return JSON.stringify(record) + new TextDecoder().decode(record.sealed);
    });
    for (const sensitive of [device.refreshToken, device.sdkToken, "access-1", "next-1"])
      expect(stored).not.toContain(sensitive);
    expect(await fire("002")).toEqual({ status: "forwarded" });
    expect(calls.map((r) => r.auth)).toEqual([
      "Bearer hatch_refresh:synthetic-refresh",
      "Bearer access-1",
      "Bearer vm-only",
      "Bearer access-1",
      "Bearer vm-only",
    ]);
    spy.mockImplementationOnce(async () => new Response(null, { status: 401 }));
    expect(await fire("003")).toEqual({ status: "forwarded" });
    expect(calls.slice(-3).map((r) => r.auth)).toEqual([
      "Bearer hatch_refresh:next-1",
      "Bearer access-2",
      "Bearer vm-only",
    ]);
  });

  it("refuses to switch VMs or follow lease and upgrade redirects", async () => {
    const { calls, sent, spy } = mockMuse();
    expect(await fire()).toEqual({ status: "forwarded" });
    spy.mockImplementationOnce(async () =>
      Response.json({
        vm_list: [
          {
            vm_id: "other",
            default: true,
            vm_auth_token: "wrong",
            vm_url: "wss://synthetic-vm.example.invalid",
          },
        ],
      }),
    );
    expect(await fire("002")).toEqual({ error: "unavailable" });
    expect((await route()).targets[0]?.lastReason).toBe("muse_vm_not_leased");
    const base = spy.getMockImplementation()!;
    spy
      .mockImplementationOnce(base)
      .mockImplementationOnce(async () => Response.redirect("https://never-follow.invalid"));
    expect(await fire("002")).toEqual({ error: "unavailable" });
    expect((await route()).targets[0]?.lastReason).toBe("muse_upgrade");
    expect(calls).toHaveLength(4);
    expect(sent).toHaveLength(5);
  });

  it("rotates after three hours without replaying the bootstrap token", async () => {
    const { calls } = mockMuse();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    expect(await fire()).toEqual({ status: "forwarded" });
    clock.mockReturnValue(now + 3 * 3600_000);
    expect(await fire("002")).toEqual({ status: "forwarded" });
    expect(calls[3]?.auth).toBe("Bearer hatch_refresh:next-1");
  });

  it("uses a fresh pairing after revocation and ignores any previous tokens", async () => {
    const { calls, spy } = mockMuse();
    spy.mockImplementationOnce(async () => new Response(null, { status: 401 }));
    expect(await fire()).toEqual({ error: "unavailable" });
    const replacement = { ...device, nodeId: "gadget-000123", refreshToken: "synthetic-other" };
    const outcome = await runInDurableObject(relay(), async (_, state) =>
      sendGadget(replacement, state.storage, "synthetic text", 5000),
    );
    expect(outcome.state).toBe("forwarded");
    expect(calls[0]?.auth).toBe("Bearer hatch_refresh:synthetic-other");
    expect(calls[0]?.body).toMatchObject({ device_id: replacement.nodeId });
  });

  it("wakes the pinned VM once and waits for it to become reachable", async () => {
    const { calls, sent, spy } = mockMuse();
    const base = spy.getMockImplementation()!;
    const wait = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
    spy
      .mockImplementationOnce(base)
      .mockImplementationOnce(base)
      .mockImplementationOnce(async () => new Response(null, { status: 503 }))
      .mockImplementationOnce(base)
      .mockImplementationOnce(base)
      .mockImplementationOnce(async () => new Response(null, { status: 503 }));
    expect(await fire()).toEqual({ status: "forwarded" });
    expect(calls[2]).toMatchObject({
      auth: "Bearer access-1",
      url: "https://api.muse.ai/vm/wake",
      body: { vm_id: device.vmId },
    });
    expect(calls[3]?.url).toBe("https://api.muse.ai/fetch_vms");
    expect(calls[4]?.url).toBe("https://api.muse.ai/fetch_vms");
    expect(wait.mock.calls.map(([delay]) => delay)).toEqual([1000, 2000]);
    expect(sent).toHaveLength(5);
  });

  it.each([429, 503, 403])("holds further VM wakes across fires after HTTP %d", async (status) => {
    const { spy, sent } = mockMuse();
    const base = spy.getMockImplementation()!;
    const offline = async () => new Response(null, { status: 503 });
    spy
      .mockImplementationOnce(base)
      .mockImplementationOnce(base)
      .mockImplementationOnce(offline)
      .mockImplementationOnce(
        async () => new Response(null, { status, headers: { "Retry-After": "180" } }),
      )
      .mockImplementationOnce(base)
      .mockImplementationOnce(offline);
    const now = Date.now();
    expect(await fire()).toEqual({ error: "unavailable" });
    const wakeAt = await runInDurableObject(
      relay(),
      async (_, state) => state.storage.kv.get<{ wakeAt: number }>("muse:tokens")!.wakeAt,
    );
    expect(wakeAt).toBeGreaterThanOrEqual(now + (status === 403 ? 600_000 : 180_000));
    expect(await fire("002")).toEqual({ error: "unavailable" });
    expect((await route()).targets[0]?.lastReason).toBe("muse_wake_backoff");
    expect(spy).toHaveBeenCalledTimes(6);
    expect(sent).toHaveLength(0);
  });

  it.each(["unpaired", "removed", "revoked"] as const)(
    "stops using a revoked pairing (%s)",
    async (mode) => {
      const { spy, sent } = mockMuse(mode === "revoked" ? "accept" : mode);
      if (mode === "revoked")
        spy.mockImplementationOnce(async () => new Response(null, { status: 401 }));
      expect(await fire()).toEqual({ error: mode === "removed" ? "unknown" : "unavailable" });
      expect(sent).toHaveLength(mode === "revoked" ? 0 : mode === "removed" ? 5 : 4);
      const previous = spy.mock.calls.length;
      expect(await fire("002")).toEqual({ error: "unavailable" });
      expect((await route()).targets[0]?.lastReason).toBe("muse_pair_again");
      expect(spy).toHaveBeenCalledTimes(previous);
      const saved = await runInDurableObject(relay(), async (_, state) =>
        state.storage.kv.get("muse:tokens"),
      );
      expect(saved).toMatchObject({ unpaired: true });
      expect(saved).not.toHaveProperty("sealed");
    },
  );

  it("backs off on refresh failure without exposing response details or spending quota", async () => {
    const { spy } = mockMuse();
    spy.mockImplementationOnce(async () => new Response("private", { status: 503 }));
    expect(await fire()).toEqual({ error: "unavailable" });
    expect((await route()).targets[0]).toMatchObject({
      lastStatus: "503",
      lastReason: "muse_refresh",
    });
    expect(await fire("002")).toEqual({ error: "unavailable" });
    expect((await route()).targets[0]?.lastReason).toBe("muse_refresh_backoff");
    expect(spy).toHaveBeenCalledTimes(1);
    expect((await route()).fire!.leftHour).toBe(6);
  });

  it("protects the pairing from a simultaneous registration with a different ID", async () => {
    const { spy } = mockMuse();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    spy.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return new Response(null, { status: 401 });
    });
    const first = fire();
    await started.promise;
    try {
      expect(await fire("002")).toEqual({ error: "unavailable" });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
    }
    expect(await first).toEqual({ error: "unavailable" });
    expect((await route()).fire!.leftHour).toBe(6);
  });
});
