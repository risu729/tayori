# Urgent handoffs and notifications to Muse

Muse receives three kinds of wakes in the same dedicated side chat: urgent techo
handoffs through `to-muse`, fumi's mail and SMS notifications while `muse` is
the active target of the `fumi` route, and new messages in chats bridged to
Matrix through `matrix`.

## Handoffs

An authenticated sender first writes an urgent handoff addressed to Muse in
techo and waits for the push. It calls `fire("to-muse", handoffId)` once when
the writer asks for that wake. The same call shape works for all MCP receivers.
There is no public HTTP inlet for this source. The Worker does not read the
repository or forward handoff contents.

## fumi notifications

fumi POSTs a signed notification to `/in/fumi`, or calls
[`FumiNotification`](design.md#notifications-over-a-service-binding), as for any
other target of that route. The Relay sends Muse a fixed text with only the
notification's `messageId`, such as `mail_…` or `sms_…`. Muse reads the message
through fumi's own MCP tools, handles only that one, and does nothing when its
state in fumi is already `kept` or `done`. That check also
absorbs a resend after an ambiguous exchange. The `to-muse` limits do not count
these.

## Matrix notifications

The owner's Matrix server reports each new message and each invite to
[`/in/matrix`](design.md#matrix-notifications). The Relay sends Muse a fixed
text with only the event ID and the room ID. Muse reads the message with
matrix-mcp through the MCP Portal. The text gives no approval to reply or to
mark the message as read. The `to-muse` limits do not count these either, and
there is no other limit, so a busy chat wakes Muse once per message.

## One-time setup

Use a dedicated gadget on the owner's own account. Read the
[SDK token terms](https://gadgets.muse.ai/sdk-terms) before requesting a token.
The integration relies on an unsupported service. Keep scheduled checks running.

1. Follow the
   [pinned Linux SDK setup](https://github.com/meta/muse-gadget-sdk/blob/dfff3ea5e2b97b493b0b6495cb290dd2221662ed/linux/README.md)
   with the owner's phone, an already connected Bluetooth host and a fresh
   private SDK state directory. Use the SDK's standalone `musegadget pair` with
   the SDK token in its protected token file. Select the correct Muse account
   and VM. Keep the SDK service stopped throughout. A second writer can rotate
   the device credentials out from under Tayori.

2. On that host, run [the helper](../tools/muse_secret.py) with the same SDK and
   state directory, and store its value as the `TARGET_MUSE` secret of the
   GitHub `production` environment, which every deploy
   [copies to the Worker](design.md#worker-secrets). The helper refuses terminal
   and regular file output. Keep shell tracing off. With `gh` signed in as the
   owner, run the following in Bash from the repository root.

   ```bash
   set -o pipefail
   value="$(python3 tools/muse_secret.py | jq --exit-status --raw-output .text)" &&
     printf '%s' "$value" | gh secret set TARGET_MUSE --repo risu729/tayori --env production &&
     gh workflow run ci.yml --repo risu729/tayori --ref main
   ```

   The last command deploys `main`, which updates production.

3. `TARGET_MUSE` is a single secret with exactly `nodeId`, `vmId`, `sessionId`,
   `sdkToken` and `refreshToken`. The helper verifies the device access token
   with the SDK and pins the selected lease. It generates a new UUID for a
   dedicated side chat, which the Relay replaces when Muse makes it read-only
   ([delivery](#delivery)). Never share the pairing with another running gadget.
   Securely retire the temporary pairing files after verification. A new
   pairing replaces this secret and starts a new chat.

### Pairing from WSL

The production gadget was paired this way on 2026-12-23 at 21:22 UTC, with
Ubuntu 26.04 in WSL (kernel 6.18), BlueZ 5.85,
[usbipd-win](https://github.com/dorssel/usbipd-win) 5.3.0 and a Pixel 9a. Native
Windows advertising was tried first and the Muse app listed no device.

- Share the internal Bluetooth adapter with `usbipd bind`, keep a WSL command
  running, turn Bluetooth off in Windows, then run `usbipd attach --wsl`. The
  attach failed with `Device busy` while Windows Bluetooth was on.
- Install BlueZ and the adapter's firmware package in WSL. Set
  `ExchangeMTU = 256` under `[GATT]` in `/etc/bluetooth/main.conf` and start
  `bluetoothd` with `--noplugin=battery`, as the SDK installer does. Do not run
  the installer itself: it also starts the command service.
- Set `ControllerMode = le` and `Privacy = device` under `[General]` when the
  phone is already paired with the PC, for example for Phone Link. With the
  adapter's own address the phone connected and dropped at once. A static
  address set outside BlueZ also failed: `bluetoothd` kept listening on the
  public address
  ([kernel lookup](https://github.com/gregkh/linux/blob/v6.18/net/bluetooth/l2cap_core.c#L7215)).
- Afterwards detach the adapter, turn Windows Bluetooth on, run
  `usbipd unbind` and stop the `usbipd` service. Its firewall rule accepts the
  local subnet on every network profile.

The gadget registers no commands. On 2026-12-23 it was missing from the Devices
list on muse.ai, while the
[SDK token page](https://gadgets.muse.ai/settings/sdk-tokens) counted it. Revoke
the token there to disconnect it.

## Delivery

The [adapter](../src/muse) ports the text path of the [Linux SDK](../NOTICE.md)
to Workers. The relay allows one Muse send at a time. It uses the same initial
limits as `to-grok` (six per rolling hour and 30 per day) for `to-muse`, and a
20 second budget for the whole exchange. A second concurrent handoff wake gets
`unavailable` without spending a slot, and a concurrent notification waits up to
12 seconds for its turn, then gets 503, which its sender retries. Each kind of
wake can hold back the others. Other routes continue.

- Refresh device credentials through `api.muse.ai` on first use, after three
  hours, or once when the API rejects a cached access token. Journal the
  attempt before sending, back off for five minutes after a failed refresh,
  and save the new pair before using it. The Relay stores a single AES-GCM
  ciphertext with a fresh nonce in its SQLite-backed key-value store. The key
  comes from the bootstrap refresh token using HKDF, scoped to the gadget.
  A new pairing ignores the old ciphertext. A refresh 401 or an explicit
  unpair event drops it and blocks further use of that pairing, including
  after a restart. If the state is lost after rotation, pair again.
- Get a short-lived bearer only for the pinned VM. Never follow an API
  redirect or dial an address from the lease. Use TLS to the SDK gateway
  `hatch.metaaivm.com` and the SDK's Noise XX protocol. A gateway 502, 503 or
  504 permits one wake. Wait one, two and four seconds between connection
  attempts with fresh leases, only before sending. Space VM wakes at least
  30 seconds apart. Persist the SDK's longer holds for throttled or refused
  requests, including `Retry-After` up to an hour.
- Register with an empty command set. There is no device command executor, file
  access, subscription or reply forwarding. Send one fixed instruction with the
  validated ID to the dedicated text chat. The receiver checks the pending
  queue, the message's state in fumi or the message in Matrix, and applies its
  existing rules. An ID
  grants no approval. A Portal client can still guess IDs and consume the wake
  budget.
- Require a 2xx chat response with a message ID, the exact session ID and
  `is_thread: true`. A failure before sending or an explicit rejection releases
  the slot. For a rejection, the log and `get_routes` show the status and Muse's
  error code or a few fixed words found in the reply, such as
  `muse_chat_rejected:session_busy`, never the reply itself. A lost or ambiguous
  receipt after sending (including a 5xx) is `unknown` and keeps the slot and
  deduplication record. Never retry the handoff. A scheduled check can still
  pick it up. A notification is sent again on its sender's next attempt instead.
- When Muse refuses with `read_only_session`, start a new side chat: connect
  again within the same budget, send the text with a new session ID, which
  [creates the chat](https://github.com/meta/muse-gadget-sdk/blob/dfff3ea5e2b97b493b0b6495cb290dd2221662ed/linux/README.md),
  and keep that ID in the Relay's store unless Muse refuses it too. A new
  `TARGET_MUSE` replaces it. The production side chat accepted messages until
  2026-12-24 09:18 UTC and answered 409 `read_only_session` from 15:43 UTC. The
  SDK documents neither the code nor what makes a side chat read-only.
- The Muse API can refuse to wake a suspended VM, as it did once with 401
  (`muse_wake`) on 2026-12-24 at 15:51 UTC. The SDK treats 401, 403 and 404 as
  "opening the Muse app wakes it" and waits 10 minutes, as this adapter does. A
  fumi notification then waits for fumi's next attempts or Muse's scheduled
  mail check, and a Matrix notification for the server's next attempts.

## Verification

1. `get_routes()` should show `to-muse` active on `muse` with
   `configured: true`. This verifies the secret shape only.
2. Use a harmless urgent handoff with a unique completion marker. Check
   `forwarded`, last status, and the one-slot change. Inspect the dedicated
   side chat for the ID to distinguish delivery from a scheduled check.
3. Confirm a matching acknowledgement from Muse in techo. The chat receipt
   alone says nothing about completion. Keep credentials, chat text and
   private identifiers out of issue reports.
4. To disable, delete `TARGET_MUSE` in GitHub and then on the Worker
   ([how](design.md#worker-secrets)), unpair the gadget in the Muse app and
   revoke its dedicated SDK token. Other routes are independent. Replace a lost
   pairing with a new one. Do not replay old wake IDs.

## Offline checks

With `PYTHONPATH` pointing to the pinned SDK's `linux/src` and its Python
dependencies installed, run the following from the repository root.

```sh
python3 -m unittest discover -s test -p muse_secret_test.py
python3 test/muse-peer.py
mise run fix
mise run ci
```

The [synthetic exchange](../test/muse-peer.py) uses the SDK's responder.
The [Workers tests](../test/muse.test.ts) consume the checked-in fixture,
so CI needs neither Bluetooth nor a live account.
