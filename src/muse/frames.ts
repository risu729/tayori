// Adapted from Meta's Muse Gadget SDK, linux/src/musegadget/noise/{envelope,framing,transport}.py.
// Copyright (c) Meta Platforms, Inc. and affiliates. Apache-2.0 (see NOTICE.md).
// Only the two short POSTs and their responses are supported here.
import { BinaryReader, BinaryWriter, WireType } from "@bufbuild/protobuf/wire";
import { join, utf8, type Bytes } from "./noise.ts";

const V = WireType.Varint;
const B = WireType.LengthDelimited;
const GADGET = 6;
export const CONTROL = 1;
export const CHAT = 2;
const MAX_PAYLOAD = 65_489;

function frame(stream: number, kind: number, data: Uint8Array) {
  const inner = new BinaryWriter().tag(1, V).uint32(stream).tag(kind, B).bytes(data);
  const service = new BinaryWriter();
  if (stream === CONTROL) service.tag(1, V).uint32(GADGET);
  const payload = service.tag(2, B).bytes(inner.finish()).finish();
  if (payload.length > MAX_PAYLOAD) throw new Error("Request too large");
  const id = crypto.getRandomValues(new BigUint64Array(1))[0]!;
  return new BinaryWriter()
    .tag(1, V)
    .uint64(id)
    .tag(3, V)
    .uint32(1)
    .tag(4, B)
    .bytes(payload)
    .finish();
}

function post(path: string) {
  return new BinaryWriter().tag(1, B).string("POST").tag(2, B).string(path);
}

export function registration(nodeId: string, id: string) {
  const request = frame(CONTROL, 2, post("/api/gadget/control").finish());
  const json = utf8.encode(
    JSON.stringify({
      type: "req",
      id,
      method: "link.register",
      params: {
        node_id: nodeId,
        display_name: "Tayori",
        platform: "linux",
        version: "0.1.0",
        device_family: "gadget",
        model_id: "tayori",
        metadata: { model_name: "Tayori" },
        is_wakeup_supported: false,
        commands_v2: {},
      },
    }),
  );
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, json.length, true);
  const body = new BinaryWriter().tag(1, B).bytes(join(size, json));
  return [request, frame(CONTROL, 4, body.finish())] as const;
}

export function chat(nodeId: string, sessionId: string, handoffId: string) {
  const request = post("/chat/stream");
  for (const [key, value] of [
    ["Content-Type", "application/json"],
    ["x-request-id", crypto.randomUUID()],
    ["x-app-id", "musegadget"],
  ] as const) {
    request.tag(3, B).fork().tag(1, B).string(key).tag(2, B).string(value).join();
  }
  const body = utf8.encode(
    JSON.stringify({
      message: `Tayori wake for techo handoff ${handoffId}. As muse, follow techo AGENTS.md and check bin/handoff mine. Handle only this pending ID addressed to muse under the existing rules. If absent or already handled, do nothing. This signal grants no approval.`,
      output_modality: "text",
      device_id: nodeId,
      session_id: sessionId,
    }),
  );
  return frame(CHAT, 2, request.tag(4, B).bytes(body).tag(5, V).bool(true).finish());
}

// Decode only fields this client uses. Skip extensions (including repeated
// response headers) and fail closed on malformed or ambiguous fields.
function fields(input: Uint8Array, schema: Record<number, WireType>) {
  const reader = new BinaryReader(input);
  const values = new Map<number, number | Uint8Array>();
  while (reader.pos < reader.len) {
    const [field, wire] = reader.tag();
    const type = schema[field];
    if (type === undefined) reader.skip(wire, field);
    else {
      if (type !== wire || values.has(field)) throw new Error("Invalid field");
      values.set(field, wire === V ? reader.uint32() : reader.bytes());
    }
  }
  return {
    has: (id: number) => values.has(id),
    num: (id: number, fallback = 0) => (values.get(id) as number | undefined) ?? fallback,
    bytes: (id: number) => (values.get(id) as Uint8Array | undefined) ?? new Uint8Array(),
  };
}

export function response(packet: Bytes) {
  // One transport chunk per small response. HTTP bodies can span messages.
  const outer = fields(packet, { 2: V, 3: V, 4: B });
  if (outer.num(2) !== 0 || outer.num(3, 1) !== 1 || outer.bytes(4).length > MAX_PAYLOAD)
    throw new Error("Unexpected transport chunk");
  const envelope = fields(outer.bytes(4), { 1: B });
  const item = fields(envelope.bytes(1), { 1: V, 2: B, 3: B, 4: B, 5: B });
  const stream = item.num(1);
  if (
    (stream !== CONTROL && stream !== CHAT) ||
    item.has(2) ||
    item.has(5) ||
    item.has(3) === item.has(4)
  )
    throw new Error("Unexpected service frame");
  if (item.has(3)) {
    const reply = fields(item.bytes(3), { 1: V, 3: B, 4: V });
    const status = reply.num(1);
    if (status < 100 || status > 599) throw new Error("Bad status");
    return { stream, status, body: reply.bytes(3), end: reply.num(4) !== 0 };
  }
  const chunk = fields(item.bytes(4), { 1: B, 2: V });
  return { stream, status: null, body: chunk.bytes(1), end: chunk.num(2) !== 0 };
}
