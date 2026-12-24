// Adapted from Meta's Muse Gadget SDK, linux/src/musegadget/link_client.py.
// Copyright (c) Meta Platforms, Inc. and affiliates. Apache-2.0 (see NOTICE.md).
// Connect for one registered, outbound-only text message, then close.
import { connect, forgetPairing, MuseError, type Gadget } from "./device.ts";
import { chat, CONTROL, registration, response } from "./frames.ts";
import { handshake, join, type Bytes, type Connection } from "./noise.ts";
import type { Outcome } from "../relay.ts";

const MAX_BODY = 64 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

function socketStream(ws: WebSocket, signal: AbortSignal): Connection {
  ws.binaryType = "arraybuffer";
  const reader = new ReadableStream<Bytes>(
    {
      start(controller) {
        let ended = false;
        const fail = () => {
          if (!ended) controller.error(new MuseError("muse_disconnected"));
          ended = true;
        };
        ws.addEventListener("message", ({ data }) => {
          if (ended) return;
          if (
            !(data instanceof ArrayBuffer) ||
            data.byteLength > 128 * 1024 ||
            !controller.desiredSize ||
            controller.desiredSize < 0
          ) {
            fail();
            return;
          }
          controller.enqueue(new Uint8Array(data));
        });
        ws.addEventListener("error", fail);
        ws.addEventListener("close", () => {
          if (!ended) controller.close();
          ended = true;
        });
        signal.addEventListener("abort", fail, { once: true });
      },
    },
    { highWaterMark: 16 },
  ).getReader();
  ws.accept();
  return {
    async send(data) {
      signal.throwIfAborted();
      if (ws.readyState !== WebSocket.OPEN) throw new MuseError("muse_closed");
      ws.send(data);
    },
    async read() {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) throw new MuseError("muse_closed");
      return value;
    },
  };
}

function json(body: Bytes): Record<string, unknown> {
  const data: unknown = JSON.parse(decoder.decode(body));
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new MuseError("muse_invalid_json");
  return data as Record<string, unknown>;
}

function acknowledged(body: Bytes, sessionId: string) {
  const ack = json(body);
  if (ack["error"] || ack["ok"] === false) return false;
  const result = "result" in ack ? ack["result"] : ack;
  if (!result || typeof result !== "object") return false;
  const { message_id, reply_to_message_id, session_id, is_thread, error, ok } = result as Record<
    string,
    unknown
  >;
  // Match the SDK's dedicated side chat check (MuseTurn with owns_chat).
  if (error || ok === false || session_id !== sessionId || is_thread !== true) return false;
  const ids = [message_id, reply_to_message_id].filter(
    (id) => typeof id === "string" && id.length > 0,
  );
  return ids.length > 0 && ids.every((id) => typeof id === "string" && id.length <= 512);
}

// Muse documents no error codes. Keep only a short identifier or these fixed words
// from a refusal, because logs never carry reply text.
const REFUSAL =
  /busy|running|in.progress|active|pending|queued|archived|closed|deleted|duplicate|conflict|approval|limit/gi;

const READ_ONLY = "muse_chat_rejected:read_only_session";

function refusal(body: Bytes) {
  let code: unknown;
  let text = "";
  try {
    text = decoder.decode(body);
    const { error, code: top } = json(body);
    const nested = error && typeof error === "object" ? (error as { code?: unknown }).code : error;
    code = nested ?? top;
  } catch {
    // An empty or non-JSON body still leaves the status.
  }
  if (typeof code === "string" && /^[a-z][a-z_]{0,47}$/i.test(code)) return code.toLowerCase();
  const words = text.toLowerCase().match(REFUSAL) ?? [];
  return [...new Set(words)].slice(0, 4).join("+") || null;
}

/** A control message may straddle frames, or share one with other events. */
class Control {
  private pending: Bytes = new Uint8Array();
  private opened = false;
  registered = false;
  private readonly id: string;
  constructor(id: string) {
    this.id = id;
  }

  accept(packet: ReturnType<typeof response>) {
    if (packet.status !== null) {
      if (this.opened || packet.status < 200 || packet.status >= 300)
        throw new MuseError("muse_control", packet.status);
      this.opened = true;
    }
    if (!this.opened) throw new MuseError("muse_control_closed");
    this.pending = join(this.pending, packet.body);
    while (this.pending.length >= 4) {
      const length = new DataView(this.pending.buffer, this.pending.byteOffset).getUint32(0, true);
      if (!length || length > MAX_BODY) throw new MuseError("muse_control_size");
      if (this.pending.length < length + 4) break;
      const message = json(this.pending.subarray(4, length + 4));
      this.pending = this.pending.subarray(length + 4);
      if (message["event"] === "link.unpaired" || message["event"] === "node.unpaired")
        throw new MuseError("muse_unpaired");
      if (message["id"] === this.id && message["method"] == null) {
        if (message["error"] || message["ok"] === false)
          throw new MuseError("muse_registration_rejected");
        this.registered = true;
      }
    }
    // An unpair event can arrive in the final chunk of the control stream.
    if (packet.end) throw new MuseError("muse_control_closed");
  }
}

async function exchange(
  device: Gadget,
  storage: DurableObjectStorage,
  message: string,
  signal: AbortSignal,
): Promise<Outcome> {
  let socket: WebSocket | undefined;
  let sent = false;
  let rejected: number | null = null;
  let body: Bytes = new Uint8Array();
  const refused = (status: number): Outcome => {
    const detail = refusal(body);
    const reason = detail ? `muse_chat_rejected:${detail}` : "muse_chat_rejected";
    return { state: "cleared", status, reason };
  };
  try {
    socket = await connect(device, storage, signal);
    const channel = await handshake(socketStream(socket, signal));
    const id = crypto.randomUUID();
    const control = new Control(id);
    const [request, params] = registration(device.nodeId, id);
    await channel.send(request);
    await channel.send(params);
    let status: number | null = null;
    // The read and write order is part of the SDK's encrypted protocol.
    for (let count = 0; count < 64; count++) {
      // oxlint-disable-next-line no-await-in-loop -- Noise advances one receive counter per frame.
      const packet = response(await channel.read());
      if (packet.stream === CONTROL) {
        control.accept(packet);
        if (control.registered && !sent) {
          const data = chat(device.nodeId, device.sessionId, message);
          sent = true;
          // oxlint-disable-next-line no-await-in-loop -- Only the registration acknowledgement permits the send.
          await channel.send(data);
        }
        continue;
      }
      if (!sent) throw new MuseError("muse_unexpected_reply");
      if (packet.status !== null) {
        if (status !== null) throw new MuseError("muse_duplicate_status");
        status = packet.status;
        if (status >= 500 || status === 408) throw new MuseError("muse_chat_uncertain", status);
        if (status < 200 || status >= 300) rejected = status;
      }
      if (status === null || body.length + packet.body.length > MAX_BODY)
        throw new MuseError("muse_invalid_reply");
      body = join(body, packet.body);
      if (packet.end) {
        if (rejected !== null) return refused(rejected);
        if (!acknowledged(body, device.sessionId)) throw new MuseError("muse_missing_ack");
        return { state: "forwarded", status };
      }
    }
    throw new MuseError("muse_frame_limit");
  } catch (error) {
    if (
      error instanceof MuseError &&
      (error.reason === "muse_unpaired" ||
        (error.reason === "muse_refresh" && error.status === 401))
    ) {
      await forgetPairing(storage);
    }
    const reason = signal.aborted
      ? "timeout"
      : error instanceof MuseError
        ? error.reason
        : "muse_protocol";
    // The refusal stands when the rest of its body never arrives.
    if (rejected !== null) return refused(rejected);
    if (sent) return { state: "unknown", reason };
    return { state: "cleared", reason, status: error instanceof MuseError ? error.status : null };
  } finally {
    if (socket?.readyState === WebSocket.OPEN) socket.close(1000);
  }
}

// The side chat that replaced the secret's one. A new secret ignores it.
const CHAT_KEY = "muse:chat";
interface Replacement {
  replaces: string;
  sessionId: string;
}

/** Sends one text to the dedicated side chat. When Muse has made that chat read-only,
 * starts a new one, as any unknown session ID does, and sends the refused text there. */
export async function sendGadget(
  device: Gadget,
  storage: DurableObjectStorage,
  message: string,
  timeoutMs: number,
): Promise<Outcome> {
  const signal = AbortSignal.timeout(timeoutMs);
  const saved = storage.kv.get<Replacement>(CHAT_KEY);
  const sessionId = saved?.replaces === device.sessionId ? saved.sessionId : device.sessionId;
  const outcome = await exchange({ ...device, sessionId }, storage, message, signal);
  if (outcome.state !== "cleared" || outcome.reason !== READ_ONLY) return outcome;
  const next = crypto.randomUUID();
  const retried = await exchange({ ...device, sessionId: next }, storage, message, signal);
  // Keep the new chat unless Muse certainly has no message in it.
  if (retried.state !== "cleared") {
    try {
      storage.kv.put<Replacement>(CHAT_KEY, { replaces: device.sessionId, sessionId: next });
    } catch {
      // The message still arrived. The next one starts another chat.
    }
  }
  return retried;
}
