import { env } from "cloudflare:workers";

const encoder = new TextEncoder();

export async function signedRequest(
  body: string,
  options: { id?: string; timestamp?: number; secret?: string; host?: string } = {},
): Promise<Request> {
  const id = options.id ?? `op_${crypto.randomUUID()}`;
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const secret = options.secret ?? env.SOURCE_FUMI_SECRET!;
  const key = await crypto.subtle.importKey(
    "raw",
    Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(`${id}.${timestamp}.${body}`)),
  );
  return new Request(`https://${options.host ?? "tayori.takuk.me"}/in/fumi`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${btoa(String.fromCharCode(...signature))}`,
    },
    body,
  });
}

export const notification = (messageId = "mail_test-0001") =>
  JSON.stringify({ schemaVersion: 1, kind: "notification", operationId: "op", messageId });

/** Its SHA-256 is `SOURCE_MATRIX_PUSHKEY_SHA256` in vitest.config.ts. */
export const PUSHKEY = "synthetic-pushkey";
export const MATRIX_URL = "https://tayori.takuk.me/in/matrix/_matrix/push/v1/notify";
export const EVENT_ID = `$${"aB3_-".repeat(9).slice(0, 43)}`;
export const ROOM_ID = "!synthetic000000000:matrix.example";

/** What Tuwunel 2.1.1 sends for a pusher with `format: "event_id_only"`. */
export function matrixPush(fields: object, pushkey: unknown = PUSHKEY): Request {
  const devices = [{ app_id: "tayori", pushkey, data: { format: "event_id_only" } }];
  return new Request(MATRIX_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ notification: { counts: { unread: 3 }, devices, ...fields } }),
  });
}

let lastLease = Math.floor(Date.now() / 1000) - 3600;
/** Strictly increasing lease times, since the Relay keeps state across tests. */
export function nextLease(): number {
  lastLease += 1;
  return lastLease;
}
