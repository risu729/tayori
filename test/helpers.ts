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
