import { WorkerEntrypoint } from "cloudflare:workers";
import { LIMITS, SOURCES, lookup } from "./config.ts";
import { fumiNotification, matrixNotification } from "./muse/messages.ts";
import { WEBHOOK_ID, decodeSigningSecret, verifyStandardWebhook } from "./standard-webhooks.ts";
import { HttpError } from "./access.ts";
import { relayStub } from "./relay.ts";

async function readLimited(request: Request, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const declared = request.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= max)) throw new HttpError(413, "body_too_large");
  if (!request.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size > max) throw new HttpError(413, "body_too_large");
    chunks.push(chunk);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function jsonObject(body: Uint8Array): Record<string, unknown> | null {
  try {
    return record(
      JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body)),
    );
  } catch {
    return null;
  }
}

/** The mail or SMS that a fumi notification names, or null for any other body. */
function fumiMessageId(body: Uint8Array): string | null {
  const { kind, messageId } = jsonObject(body) ?? {};
  return kind === "notification" &&
    typeof messageId === "string" &&
    /^(?:mail|sms)_[a-zA-Z0-9-]{1,128}$/.test(messageId)
    ? messageId
    : null;
}

/** Hands a verified delivery to the Relay, under waitUntil, so a source that disconnects
 * cannot cut the Relay off between sending and recording the outcome. */
async function deliver(
  env: Env,
  ctx: ExecutionContext,
  source: string,
  webhookId: string,
  body: Uint8Array<ArrayBuffer>,
  museText: string | null,
): Promise<boolean> {
  const delivery = relayStub(env)
    .forwardInTurn(source, webhookId, body, museText)
    .catch(() => {
      console.log(JSON.stringify({ event: "ingress", source, outcome: "relay_error" }));
      return "retry" as const;
    });
  ctx.waitUntil(delivery);
  return (await delivery) === "forwarded";
}

const unavailable = () => Response.json({ error: { code: "unavailable" } }, { status: 503 });

/** `POST /in/<source>`: verify, then deduplicate and forward inside the Relay. */
export async function handleIngress(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  source: string,
): Promise<Response> {
  const config = lookup(SOURCES, source);
  // An `mcp` source is fired only through MCP, and a Matrix server has its own path.
  if (!config || config.kind !== "webhook") throw new HttpError(404, "not_found");
  if (request.method !== "POST") throw new HttpError(405, "method_not_allowed");
  const body = await readLimited(request, LIMITS.maxBodyBytes);
  const secret = decodeSigningSecret(env[config.secret]);
  if (!secret) {
    console.log(JSON.stringify({ event: "ingress", source, outcome: "source_not_configured" }));
    throw new HttpError(503, "unavailable");
  }
  const webhookId = await verifyStandardWebhook(secret, request.headers, body, Date.now());
  if (!webhookId) throw new HttpError(401, "invalid_signature");
  const messageId = config.bodyCheck === "fumi-notification" ? fumiMessageId(body) : null;
  if (config.bodyCheck && !messageId) throw new HttpError(400, "invalid_body");
  const museText = messageId ? fumiNotification(messageId) : null;
  return (await deliver(env, ctx, source, webhookId, body, museText))
    ? Response.json({ status: "forwarded" })
    : unavailable();
}

/** fumi's notifications over a Service Binding: `/in/fumi` without the signature, which only
 * the Internet needs. Any Worker of the account can call it (docs/design.md). */
export class FumiNotification extends WorkerEntrypoint<Env> {
  /** `body` is the JSON text that `/in/fumi` takes, and `webhookId` its `webhook-id`. True
   * once the delivery is forwarded; after false, the caller repeats the same call. */
  async notify(webhookId: unknown, body: unknown): Promise<boolean> {
    const source = "fumi";
    const bytes = new TextEncoder().encode(typeof body === "string" ? body : "");
    const messageId = bytes.length <= LIMITS.maxBodyBytes ? fumiMessageId(bytes) : null;
    if (!messageId || typeof webhookId !== "string" || !WEBHOOK_ID.test(webhookId)) {
      console.log(JSON.stringify({ event: "ingress", source, outcome: "invalid_notification" }));
      return false;
    }
    return deliver(this.env, this.ctx, source, webhookId, bytes, fumiNotification(messageId));
  }
}

/** Whether `pushkey` has the configured SHA-256. */
async function isPushkey(pushkey: string, expected: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pushkey));
  return crypto.subtle.timingSafeEqual(digest, expected);
}

// The IDs that Tuwunel generates. An event ID is a base64 SHA-256 from room version 3 on. A
// room ID is one from version 12 on, and before that 18 random characters and the server.
const EVENT_ID = /^\$[A-Za-z0-9_+/-]{43}$/;
const ROOM_ID = /^!(?:[A-Za-z0-9_-]{43}|[A-Za-z0-9]{18}:[A-Za-z0-9.-]{1,230}(?::[0-9]{1,5})?)$/;

/** `POST /in/<source>/_matrix/push/v1/notify`: a Matrix server's call to a push gateway
 * (https://spec.matrix.org/latest/push-gateway-api/). The server signs nothing and adds no
 * header, so the pushkey, which only it and the pusher's creator know, authenticates it. */
export async function handleMatrixPush(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  source: string,
): Promise<Response> {
  const config = lookup(SOURCES, source);
  if (!config || config.kind !== "matrix-push") throw new HttpError(404, "not_found");
  if (request.method !== "POST") throw new HttpError(405, "method_not_allowed");
  const body = await readLimited(request, LIMITS.maxBodyBytes);
  const notification = record(jsonObject(body)?.["notification"]);
  const devices = notification?.["devices"];
  const pushkey =
    Array.isArray(devices) && devices.length === 1 ? record(devices[0])?.["pushkey"] : null;
  if (
    !notification ||
    typeof pushkey !== "string" ||
    !(await isPushkey(pushkey, Uint8Array.fromHex(env[config.pushkeyHash])))
  )
    throw new HttpError(401, "invalid_pushkey");
  // Never list the pushkey in `rejected`: the server then deletes the pusher.
  const accepted = () => Response.json({ rejected: [] });
  const { event_id: eventId, room_id: roomId } = notification;
  // Only the unread count changed, for example because the owner read a message.
  if (eventId === undefined && roomId === undefined) return accepted();
  if (
    typeof eventId !== "string" ||
    typeof roomId !== "string" ||
    !EVENT_ID.test(eventId) ||
    !ROOM_ID.test(roomId)
  ) {
    // A refusal would not help: the server repeats it and holds back every later event.
    console.log(JSON.stringify({ event: "ingress", source, outcome: "unsupported_ids" }));
    return accepted();
  }
  // The body holds the pushkey, so the Relay does not get it.
  const text = matrixNotification(eventId, roomId);
  return (await deliver(env, ctx, source, eventId, new Uint8Array(), text))
    ? accepted()
    : unavailable();
}
