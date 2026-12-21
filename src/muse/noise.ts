// Adapted from Meta's Muse Gadget SDK, linux/src/musegadget/noise/noise_xx.py.
// Copyright (c) Meta Platforms, Inc. and affiliates. Apache-2.0 (see NOTICE.md).
// This Workers port uses Web Crypto and only implements the sending gadget's role.

export type Bytes = Uint8Array<ArrayBuffer>;
export const utf8 = new TextEncoder();
const empty = new Uint8Array();

export function join(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function digest(...parts: Bytes[]) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", join(...parts)));
}

async function split(salt: Bytes, input: Bytes) {
  const material = await crypto.subtle.importKey("raw", input, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info: empty },
    material,
    512,
  );
  return [new Uint8Array(bits, 0, 32), new Uint8Array(bits, 32)] as const;
}

async function keyPair() {
  const keys = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
  if (!("privateKey" in keys)) throw new Error("Missing key pair");
  const raw = await crypto.subtle.exportKey("raw", keys.publicKey);
  if (!(raw instanceof ArrayBuffer)) throw new Error("Missing public key");
  return { privateKey: keys.privateKey, publicBytes: new Uint8Array(raw) };
}

async function exchange(key: CryptoKey, bytes: Bytes) {
  const peer = await crypto.subtle.importKey("raw", bytes, "X25519", false, []);
  const algorithm = { name: "X25519", public: peer };
  const shared = new Uint8Array(await crypto.subtle.deriveBits(algorithm, key, 256));
  if (shared.every((b) => b === 0)) throw new Error("Invalid peer key");
  return shared;
}

// Single-use connection. Any authentication or transport error tears it down.
// Noise uses a big-endian counter for AES-GCM. Each direction has its own key.
async function cipher(raw: Bytes) {
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  let counter = 0;
  return async (op: "encrypt" | "decrypt", data: Bytes, ad = empty) => {
    if (counter >= Number.MAX_SAFE_INTEGER) throw new Error("Counter exhausted");
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, BigInt(counter++));
    return new Uint8Array(
      await crypto.subtle[op]({ name: "AES-GCM", iv, additionalData: ad }, key, data),
    );
  };
}

export interface Connection {
  send(data: Bytes): Promise<void>;
  read(): Promise<Bytes>;
}

/** The SDK authenticates the WebSocket upgrade with the leased VM bearer.
 * All three XX handshake payloads are empty on the gadget side. */
export async function handshake(socket: Connection): Promise<Connection> {
  const initial = new Uint8Array(32);
  initial.set(utf8.encode("Noise_XX_25519_AESGCM_SHA256"));
  const ephemeral = await keyPair();
  await socket.send(ephemeral.publicBytes);
  const message = await socket.read();
  if (message.length < 96 || message.length > 4096) throw new Error("Bad handshake");

  // Empty prologue, first message (e and empty payload), then e, ee, s, es.
  const remote = message.subarray(0, 32);
  const sealedKey = message.subarray(32, 80);
  const payload = message.subarray(80);
  const prologue = await digest(initial);
  const firstKey = await digest(prologue, ephemeral.publicBytes);
  const firstMessage = await digest(firstKey);
  let hash = await digest(firstMessage, remote);
  const [ck1, k1] = await split(initial, await exchange(ephemeral.privateKey, remote));
  const peer = await (await cipher(k1))("decrypt", sealedKey, hash);
  hash = await digest(hash, sealedKey);
  const [ck2, k2] = await split(ck1, await exchange(ephemeral.privateKey, peer));
  const middle = await cipher(k2);
  await middle("decrypt", payload, hash);
  hash = await digest(hash, payload);

  // s, se, empty payload. The static key is fresh for every call, as in the SDK.
  const local = await keyPair();
  const sealed = await middle("encrypt", local.publicBytes, hash);
  const [ck3, k3] = await split(ck2, await exchange(local.privateKey, remote));
  const end = await (await cipher(k3))("encrypt", empty, await digest(hash, sealed));
  await socket.send(join(sealed, end));
  const [out, incoming] = await split(ck3, empty);
  const encrypt = await cipher(out);
  const decrypt = await cipher(incoming);
  return {
    async send(data) {
      await socket.send(await encrypt("encrypt", data));
    },
    async read() {
      return decrypt("decrypt", await socket.read());
    },
  };
}
