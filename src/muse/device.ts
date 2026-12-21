// Adapted from Meta's Muse Gadget SDK, linux/src/musegadget/{muse_api,service}.py.
// Copyright (c) Meta Platforms, Inc. and affiliates. Apache-2.0 (see NOTICE.md).
// A single paired device, pinned VM and side chat. No login or browser session.
import * as v from "valibot";
import { utf8, join, type Bytes } from "./noise.ts";

export const API_HOST = "api.muse.ai";
const API = `https://${API_HOST}`;
const TOKEN_AGE = 3 * 60 * 60 * 1000;
const RETRY_AFTER = 5 * 60 * 1000;
const CACHE = "muse:tokens";
const bearer = v.pipe(v.string(), v.regex(/^[!-~]{1,4096}$/));
const pairing = v.strictObject({
  nodeId: v.pipe(v.string(), v.regex(/^gadget-[0-9a-f]{6}$/)),
  vmId: v.pipe(v.string(), v.regex(/^[A-Za-z0-9-]{1,64}$/)),
  sessionId: v.pipe(v.string(), v.uuid()),
  sdkToken: v.pipe(v.string(), v.regex(/^mgst_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/)),
  refreshToken: v.pipe(bearer, v.regex(/^(?:hatch_refresh:)?[^:]+$/)),
});
export type Gadget = v.InferOutput<typeof pairing>;

export function parseGadget(secret: unknown): Gadget | null {
  if (typeof secret !== "string" || secret.length > 5120) return null;
  try {
    return v.parse(pairing, JSON.parse(secret));
  } catch {
    return null;
  }
}

export class MuseError extends Error {
  readonly reason: string;
  readonly status: number | null;
  readonly retryMs: number | null;
  constructor(reason: string, status: number | null = null, retryMs: number | null = null) {
    super(reason);
    this.reason = reason;
    this.status = status;
    this.retryMs = retryMs;
  }
}

function retryDelay(headers: Headers) {
  const value = headers.get("Retry-After")?.trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const retry = Date.parse(value);
  const server = Date.parse(headers.get("Date") ?? "");
  return Number.isFinite(retry)
    ? Math.max(0, retry - (Number.isFinite(server) ? server : Date.now()))
    : null;
}

async function readJson(res: Response): Promise<unknown> {
  if (!res.body) throw new MuseError("muse_empty_response");
  const chunks: Bytes[] = [];
  let length = 0;
  for await (const value of res.body) {
    length += value.byteLength;
    if (length > 128 * 1024 || chunks.length >= 512) {
      throw new MuseError("muse_response_too_large");
    }
    chunks.push(value);
  }
  return JSON.parse(new TextDecoder().decode(join(...chunks)));
}

async function api(
  path: "/device_token/refresh" | "/fetch_vms" | "/vm/wake",
  token: string,
  signal: AbortSignal,
  body?: Record<string, string>,
) {
  const res = await fetch(API + path, {
    method: body ? "POST" : "GET",
    signal,
    redirect: "manual",
    headers: {
      Authorization: `Bearer ${token}`,
      "X-API-Version": "1.0.0",
      ...(body && { "Content-Type": "application/json" }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (!res.ok || path === "/vm/wake") {
    await res.body?.cancel();
    if (!res.ok)
      throw new MuseError(
        path === "/device_token/refresh"
          ? "muse_refresh"
          : path === "/vm/wake"
            ? "muse_wake"
            : "muse_vm",
        res.status,
        retryDelay(res.headers),
      );
    return null;
  }
  return readJson(res);
}

const pair = v.object({ access_token: bearer, refresh_token: pairing.entries.refreshToken });
const tokens = v.object({ ...pair.entries, savedAt: v.number() });
interface Stored {
  generation: string;
  retryAt: number;
  sealed?: Bytes;
  unpaired?: boolean;
  wakeAt?: number;
  wakeBackoff?: number;
}

// The single sender holds the pairing for the entire exchange. Forget its
// rotated tokens and leave a tombstone so a restart cannot reuse the secret.
export async function forgetPairing(storage: DurableObjectStorage) {
  const current = storage.kv.get<Stored>(CACHE);
  if (current) {
    storage.kv.put(CACHE, { generation: current.generation, retryAt: 0, unpaired: true });
    await storage.sync();
  }
}

// The Worker secret bootstraps the first rotation. Keep its successors only as
// authenticated ciphertext. A fresh pairing changes the key and generation.
async function vault(device: Gadget) {
  const seed = utf8.encode(device.refreshToken);
  const key = await crypto.subtle.importKey("raw", seed, "HKDF", false, ["deriveKey"]);
  const salt = utf8.encode(device.nodeId);
  const encryptionKey = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: utf8.encode("tayori/muse/tokens/v1") },
    key,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const tag = await crypto.subtle.digest("SHA-256", join(salt, seed));
  return {
    generation: btoa(String.fromCharCode(...new Uint8Array(tag))),
    async open(value: Bytes) {
      const raw = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: value.subarray(0, 12) },
        encryptionKey,
        value.subarray(12),
      );
      return v.parse(tokens, JSON.parse(new TextDecoder().decode(raw)));
    },
    async seal(value: v.InferOutput<typeof tokens>) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const raw = utf8.encode(JSON.stringify(value));
      return join(
        iv,
        new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, encryptionKey, raw)),
      );
    },
  };
}

async function access(
  device: Gadget,
  storage: DurableObjectStorage,
  signal: AbortSignal,
  force = false,
) {
  const box = await vault(device);
  const saved = storage.kv.get<Stored>(CACHE);
  const current: Stored =
    saved?.generation === box.generation ? saved : { generation: box.generation, retryAt: 0 };
  if (current.unpaired) throw new MuseError("muse_pair_again");
  if (current.retryAt > Date.now()) throw new MuseError("muse_refresh_backoff");
  const previous = current.sealed ? await box.open(current.sealed) : null;
  if (!force && previous && Date.now() - previous.savedAt < TOKEN_AGE)
    return { token: previous.access_token, cached: true };

  // Journal before the request. A lost response can leave us one rotation behind.
  storage.kv.put(CACHE, { ...current, retryAt: Date.now() + RETRY_AFTER });
  await storage.sync();
  const refresh = previous?.refresh_token ?? device.refreshToken;
  const result = await api(
    "/device_token/refresh",
    `hatch_refresh:${refresh.replace(/^hatch_refresh:/, "")}`,
    signal,
    { device_id: device.nodeId, sdk_token: device.sdkToken },
  );
  const data = v.parse(v.union([v.object({ payload: pair }), pair]), result);
  const next = "payload" in data ? data.payload : data;
  const sealed = await box.seal({ ...next, savedAt: Date.now() });
  storage.kv.put(CACHE, { ...current, retryAt: 0, sealed });
  await storage.sync();
  return { token: next.access_token, cached: false };
}

const vmList = v.object({
  vm_list: v.array(
    v.object({
      vm_id: v.optional(v.unknown()),
      vm_url: v.optional(v.unknown()),
      vm_ws_url: v.optional(v.unknown()),
      vm_auth_token: v.optional(v.unknown()),
    }),
  ),
  error_title: v.optional(v.unknown()),
  backend_error_code: v.optional(v.unknown()),
});

async function lookupVm(device: Gadget, token: string, signal: AbortSignal) {
  const data = v.parse(vmList, await api("/fetch_vms", token, signal));
  if (data.error_title || data.backend_error_code) throw new MuseError("muse_vm_error");
  // Use only the paired VM. Never follow a URL from a lease response.
  const vm = data.vm_list.find((entry) => {
    const url = entry.vm_ws_url || entry.vm_url;
    const id =
      entry.vm_id || (typeof url === "string" && /^wss:\/\/([a-zA-Z0-9-]+)\./.exec(url)?.[1]);
    return id === device.vmId;
  });
  if (!vm) throw new MuseError("muse_vm_not_leased");
  return v.parse(bearer, vm.vm_auth_token);
}

async function upgrade(device: Gadget, vmToken: string, signal: AbortSignal) {
  const url = `https://hatch.metaaivm.com/v1/noise?vm_id=${encodeURIComponent(device.vmId)}`;
  const res = await fetch(url, {
    headers: { Upgrade: "websocket", Authorization: `Bearer ${vmToken}` },
    redirect: "manual",
    signal,
  });
  if (res.status === 101 && res.webSocket) return res.webSocket;
  await res.body?.cancel();
  throw new MuseError("muse_upgrade", res.status);
}

function resuming(error: unknown) {
  return (
    error instanceof MuseError &&
    error.reason === "muse_upgrade" &&
    [502, 503, 504].includes(error.status ?? 0)
  );
}

// Follow the SDK's minimum wake interval and server holds across calls and
// restarts. The normal fire quota returns its slot for a pre-send failure.
async function wake(
  device: Gadget,
  storage: DurableObjectStorage,
  token: string,
  signal: AbortSignal,
) {
  const current = storage.kv.get<Stored>(CACHE);
  const floor = 30_000;
  if (!current || (current.wakeAt ?? 0) > Date.now()) throw new MuseError("muse_wake_backoff");
  const hold = async (ms: number, backoff = 0) => {
    storage.kv.put(CACHE, { ...current, wakeAt: Date.now() + ms, wakeBackoff: backoff });
    await storage.sync();
  };
  await hold(floor, current.wakeBackoff);
  try {
    await api("/vm/wake", token, signal, { vm_id: device.vmId });
    await hold(floor);
  } catch (error) {
    if (error instanceof MuseError) {
      if ([401, 403, 404].includes(error.status ?? 0)) await hold(600_000);
      if (error.status === 429 || (error.status === 503 && error.retryMs !== null)) {
        const wait = Math.min(
          3_600_000,
          Math.max(floor, error.retryMs ?? 2 * (current.wakeBackoff || floor)),
        );
        await hold(wait, wait);
      }
    }
    throw error;
  }
}

async function reconnect(
  device: Gadget,
  token: string,
  signal: AbortSignal,
  delay = 1000,
): Promise<WebSocket> {
  await scheduler.wait(delay, { signal });
  const lease = await lookupVm(device, token, signal);
  try {
    return await upgrade(device, lease, signal);
  } catch (error) {
    if (delay >= 4000 || !resuming(error)) throw error;
    return reconnect(device, token, signal, delay * 2);
  }
}

/** One sender per pairing. Never repeat a chat send, even if a response is lost. */
export async function connect(device: Gadget, storage: DurableObjectStorage, signal: AbortSignal) {
  const credentials = await access(device, storage, signal);
  let { token } = credentials;
  let vmToken;
  try {
    vmToken = await lookupVm(device, token, signal);
  } catch (error) {
    if (!credentials.cached || !(error instanceof MuseError) || error.status !== 401) throw error;
    ({ token } = await access(device, storage, signal, true));
    vmToken = await lookupVm(device, token, signal);
  }
  try {
    return await upgrade(device, vmToken, signal);
  } catch (error) {
    if (!resuming(error)) throw error;
    await wake(device, storage, token, signal);
    return reconnect(device, token, signal);
  }
}
