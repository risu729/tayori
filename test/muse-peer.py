"""Regenerate muse-peer.json offline with the pinned Linux SDK (see NOTICE.md)."""
import base64
import json
from pathlib import Path
from unittest.mock import patch

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from musegadget.link_client import encode_message
from musegadget.noise import (
    ApplicationResponse,
    BodyChunk,
    NoiseXXInitiator,
    NoiseXXResponder,
    ServiceFrame,
    encode_noise_frames,
)
from musegadget.noise import noise_xx
from musegadget.noise.transport import encode_response_envelope


def b64(data):
    return base64.b64encode(data).decode("ascii")


def synthetic_key(octet):
    key = X25519PrivateKey.from_private_bytes(bytes([octet]) * 32)
    raw = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    return noise_xx._X25519KeyPair(key, raw)


def exchange():
    client = NoiseXXInitiator()
    server = NoiseXXResponder()
    client.initialize()
    server.initialize()
    keys = [synthetic_key(n) for n in range(1, 5)]
    with patch.object(noise_xx, "_generate_x25519_key_pair", side_effect=keys):
        hello = server.read_message1_and_write_message2(client.write_message1())
        client.read_message2(hello)
        finish = client.write_message3()
        server.read_message3(finish)
    send, _ = server.split()
    return hello, finish, send


def packets(*frames):
    _, _, send = exchange()
    result = []
    for frame in frames:
        chunks = encode_noise_frames(encode_response_envelope(frame), chunk_id=7)
        result.extend(b64(send.encrypt_with_ad(b"", chunk)) for chunk in chunks)
    return result


hello, finish, _ = exchange()
registration_id = "00000000-0000-4000-8000-000000000001"
registered = encode_message({"id": registration_id, "ok": True})
start = (
    ServiceFrame.response(1, ApplicationResponse(200, body=registered[:2])),
    ServiceFrame.body_chunk(1, BodyChunk(registered[2:])),
)
accepted = (
    ServiceFrame.response(2, ApplicationResponse(200, body=b'{"result":')),
    ServiceFrame.body_chunk(2, BodyChunk(b'{"message_id":"synthetic"}}', True)),
)
fixture = {
    "registrationId": registration_id,
    "clientPublic": [b64(synthetic_key(n).public_key_bytes) for n in (1, 4)],
    "hello": b64(hello),
    "finish": b64(finish),
    "registered": packets(*start),
    "accepted": packets(*start, *accepted)[2:],
    "missingId": packets(*start, ServiceFrame.response(
        2, ApplicationResponse(200, body=b'{}', end_body=True)
    ))[-1],
    "rejected": packets(*start, ServiceFrame.response(
        2, ApplicationResponse(429, end_body=True)
    ))[-1],
    "refused": packets(ServiceFrame.response(
        1, ApplicationResponse(403, end_body=True)
    ))[0],
}
Path(__file__).with_name("muse-peer.json").write_text(
    json.dumps(fixture, indent=2) + "\n", encoding="utf-8"
)
