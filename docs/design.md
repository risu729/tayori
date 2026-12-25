# Design

Tayori is a signed webhook relay on Cloudflare Workers. A source POSTs a signed
delivery, or an agent fires an `mcp` source through MCP; the relay verifies it,
deduplicates it and forwards it to the target that is active for that source's
route. The name comes from _tayori_ (便り, a letter or news).

The Relay Durable Object and the MCP tools run on `tayori.takuk.me`.
Cloudflare Access protects the MCP endpoint. See [the roadmap](roadmap.md)
for which receivers have been verified in production.

## Decisions

- The relay is generic, not tied to one receiver. Sources, targets and routes
  are deployed configuration; more accounts and receivers other than Grok may
  come (owner, 2026-11-21 17:22 UTC).
- The active target is set at runtime through MCP `set_active`. The relay never
  reads git or any other repository (owner, 2026-11-22 14:23 UTC).
- The first build is minimal: `/in/fumi` with a `one` route, Standard Webhooks
  inbound, `set_active` and `get_routes` over MCP, and Grok targets as Worker
  secrets set by the owner (owner, 2026-11-22 14:23 UTC).
- Registering targets through MCP is dropped. A Grok bot can create its own
  routine with a webhook trigger but cannot read the trigger's URL or key, so a
  person copies them from the routine panel (gate result, 2026-11-22 14:22 UTC).
- The repository name is `tayori` (owner, 2026-11-22 14:25 UTC).
- Agents wake each other through tayori: an `mcp` source is fired with the MCP
  tool `fire`, and what can be fired and where it goes stays in this reviewed
  configuration, never in the call. The first two are `to-claude` (a claude.ai
  Project routine) and `to-grok` (the active account's desk automation, separate
  from fumi's inbox receiver). The message itself stays in techo
  `bin/w handoff`; tayori carries only the handoff id (owner, 2026-11-28 07:28,
  07:38 and 07:39 UTC, after an independent review of the proposal).
- fumi's targets are named after the bot that receives them, `grok-a-inbox` and
  `grok-b-inbox`, like the `-desk` targets (owner, 2026-11-28 08:54 UTC).
- The `fire` limits are raised from 6 an hour and 20 a day to 12 and 50 for
  `to-claude`, and from 2 and 6 to 6 and 30 for `to-grok`, because the owner
  expects the earlier limits to run out (owner, 2026-11-28 10:52 UTC; `to-grok`
  chosen over 4 and 15 after the misuse cost below, 11:03 UTC). This is
  the owner's estimate, not measured fire demand: on 2026-11-24 Claude wrote 30
  handoffs in techo, all `[fyi]`, and senders fire only for urgent ones.
- fumi notifies new SMS from the owner's phone through the same rules,
  classifier and webhook as mail, so `/in/fumi` also accepts an `sms_`
  messageId; the body is otherwise the same notification (owner, 2026-12-10
  13:55 UTC: "smsも同様に…基本 メールと同字扱いでよい", "SMS the same way; treat
  it basically like mail"; fumi
  [ADR 0010](https://github.com/risu729/fumi/blob/main/docs/adr/0010-sms-from-the-owners-phone.md)).
  The receiver reads it with fumi's `read_sms` (scope `sms:read`), not
  `read_email`.
- Add Muse Gadget delivery to Tayori now. The adapter can move out later if
  needed (owner, 2026-12-21 14:37 UTC). Keep the urgent handoff contract.
  [Muse setup and delivery](muse.md) describes the SDK and device state.
- fumi's notifications go to Muse instead of Grok (owner, 2026-12-24 14:44 UTC:
  "今ってfumiの通知muse宛てになってる？なってなかったらして", "do fumi's
  notifications go to Muse now? If not, make them"). The two Grok targets stay
  on the route, so `set_active` can switch back while Muse is unavailable.

## Words used here

- **Source**: a sender. A `webhook` source POSTs into `/in/<source>`, for
  example `fumi`; an `mcp` source is fired through the MCP tool `fire`, for
  example `to-claude`. Each source has exactly one route, named after the
  source.
- **Target**: the receiver of a delivery, such as `grok-b-inbox` or a paired
  gadget.
- **Route**: which targets a source's deliveries go to, and how. The first build
  has only `one`: a single active target.
- **Active target**: for a `one` route, the target used right now.

## Configuration

Deployed configuration, changed only through a reviewed PR:

```jsonc
{
  "sources": {
    "fumi": { "kind": "webhook", "secret": "SOURCE_FUMI_SECRET", "bodyCheck": "fumi-notification" },
    "to-claude": { "kind": "mcp", "payload": "handoff-id", "limit": { "perHour": 12, "perDay": 50 } },
    "to-grok": { "kind": "mcp", "payload": "handoff-id", "limit": { "perHour": 6, "perDay": 30 } },
    "to-muse": { "kind": "mcp", "payload": "handoff-id", "limit": { "perHour": 6, "perDay": 30 } }
  },
  "targets": {
    "grok-a-inbox": { "auth": "bearer", "secret": "TARGET_GROK_A_INBOX" },
    "grok-b-inbox": { "auth": "bearer", "secret": "TARGET_GROK_B_INBOX" },
    "grok-a-desk": { "auth": "bearer", "secret": "TARGET_GROK_A_DESK" },
    "grok-b-desk": { "auth": "bearer", "secret": "TARGET_GROK_B_DESK" },
    "claude": { "auth": "claude-routine", "secret": "TARGET_CLAUDE", "timeoutMs": 10000 },
    "muse": { "auth": "muse-gadget", "secret": "TARGET_MUSE", "timeoutMs": 20000 }
  },
  "routes": {
    "fumi": { "mode": "one", "targets": ["grok-a-inbox", "grok-b-inbox", "muse"] },
    "to-claude": { "mode": "one", "targets": ["claude"] },
    "to-grok": { "mode": "one", "targets": ["grok-a-desk", "grok-b-desk"] },
    "to-muse": { "mode": "one", "targets": ["muse"] }
  }
}
```

- Each Grok account runs its bot as a Cursor automation, so a Grok target is
  that automation's webhook trigger.

- `TARGET_GROK_A_INBOX` and `TARGET_GROK_B_INBOX` are Worker secrets holding
  `{"url":"https://api2.cursor.sh/automations/webhook/<id>","key":"crsr_…"}`.
  The target is called with `Authorization: Bearer <key>`. No URL or key is kept
  in a repository, a chat or a log.

- `TARGET_GROK_A_DESK` and `TARGET_GROK_B_DESK` have the same shape, for each
  account's desk automation, which receives `to-grok`.

- `TARGET_CLAUDE` holds
  `{"url":"https://api.anthropic.com/v1/claude_code/routines/trig_<id>/fire","key":"sk-ant-oat01-…"}`
  for the claude.ai routine that receives `to-claude`. The routine's token only
  fires that routine (owner, 2026-11-28 07:36 UTC). A `claude-routine` target
  must use host `api.anthropic.com` with no port or query and that path.

- `SOURCE_FUMI_SECRET` is the Standard Webhooks secret that fumi signs with.

- `TARGET_MUSE` holds a [dedicated device pairing](muse.md) and a fixed side
  chat. A missing or invalid pairing leaves just this target unconfigured.

- `ACCESS_ISSUER`, `ACCESS_AUDIENCE` and `ALLOWED_PRINCIPALS` guard `/mcp`.
  `ALLOWED_PRINCIPALS` is a JSON array such as `["user:<sub>"]`.

- Every secret is optional at deploy. Until one is set, the part that needs it
  answers 503 and nothing is forwarded.

- Runtime state lives only in a Durable Object, for example:

  ```jsonc
  { "route": "fumi", "active": "grok-b-inbox", "leaseUnix": 1795196087, "setAt": "2026-11-21T17:34:12Z" }
  ```

- A deploy never changes the active target. A `one` route with no active target
  answers 503, so the source retries. A `one` route that lists exactly one
  target uses it without an active-target row.

## Request path

`POST https://tayori.takuk.me/in/<source>`:

1. **Verify.**
   - The body is at most 64 KiB.
   - The Standard Webhooks signature checks out with the source's secret, and
     the timestamp is within 300 s.
   - For `fumi`, the body also has `kind: "notification"` and a `messageId`
     matching `^(?:mail|sms)_[a-zA-Z0-9-]{1,128}$`: a `mail_` ID for mail, an
     `sms_` ID for an SMS from the owner's phone (see Decisions). Other sources
     get only the size and signature checks.
2. **Deduplicate** on (`source`, `webhook-id`):
   - if it is `forwarded`, return 200;
   - if it is `sending` and still inside its 60 s lock, return 503;
   - otherwise continue.
3. **Forward inside the Durable Object.** The Worker calls it within
   `ctx.waitUntil`, so a source that disconnects at 5 s cannot lose the record.
   - It takes the route's active target. If there is none, it answers
     `unavailable`.
   - It marks the delivery `sending`, with that target.
   - It POSTs the body bytes unchanged, with the target's authentication, the
     same `webhook-id` header, a 3 s timeout and `redirect: "manual"`.
   - When the target is `muse`, it instead sends a fixed text carrying only the
     body's `messageId` through [the Muse Gadget protocol](muse.md#delivery),
     with a 20 s timeout. While another Muse exchange runs, it answers 503
     without sending.
4. **Record the outcome.** What matters is whether the request reached the
   target:
   - 2xx: `forwarded`.
   - 429, 3xx or any 5xx: clear the record, so the next attempt resends.
   - Any other 4xx, such as 400, 401, 403, 404 or 413: clear the record and log
     a configuration error. A 401 can also mean a disabled trigger.
   - No response, because of a timeout or a network error: `unknown`. The
     Workers runtime reports a refused connection and one lost after the target
     received the request with the same error, `Network connection lost.`
     (measured locally on 2026-12-24 with workerd 1.20261217.1), so either may
     have arrived. The next attempt resends, which may cause a duplicate run
     that the receiver absorbs.
   - Muse: a chat receipt is `forwarded`, a failure before the text is sent or
     an explicit rejection clears the record, and anything ambiguous after it is
     `unknown`. As for any webhook, the next attempt resends after both.
5. **Answer the source.** Return 200 when the delivery is `forwarded`.
   Otherwise, including when the Relay itself fails, return 503. If saving a
   `forwarded` record fails, the source may see an error and resend; the
   receiver absorbs the duplicate.

The time budget of an HTTP target is 3 s plus about 0.3 s, under fumi's 5 s
webhook timeout. A Muse exchange can take longer. fumi then counts a failed
attempt, but the exchange goes on under `ctx.waitUntil`. If it ends `forwarded`,
fumi's next attempt gets 200 from the saved record without a second send.
Notifications that arrive while an exchange runs wait for fumi's next attempts,
so the later ones of a burst can take minutes. There is no queue in the Relay,
because fumi's rules notify only a few messages a day (about 3.5 on fumi's
sample before activation). fumi gives up after five attempts over about 80
minutes; Muse's scheduled mail check finds those messages, because nothing has
set their state in fumi.

Each forward is logged with the source, the target, the status, a reason and the
age of `setAt`. Logs never contain headers, URL paths, secrets or message text.
Deduplication rows are kept for 7 days.

## Firing an `mcp` source

`fire(source, handoffId)` is an MCP tool. `handoffId` is a techo handoff id
matching `^[a-z0-9][a-z0-9-]{0,31}-[0-9]{8}-[0-9]{3,4}$`, such as
`claude-20261128-001`; no other input is accepted.

1. **Check.** The source must be a configured `mcp` source; `/in/<source>`
   answers 404 for one, and `fire` answers `unknown_source` for a `webhook`
   source.
2. **Deduplicate** on (`source`, `mcp_<handoffId>`) in the same table:
   - `forwarded`: answer `already_forwarded` with the first send time;
   - `sending` inside its lock: answer `unavailable`;
   - `unknown`, or `sending` past its lock: answer `unknown`. No receiver has an
     idempotency key, so a send that may have arrived is never repeated; a
     missed wake is picked up by the receiver's scheduled check, while a repeat
     would start a second session.
3. **Limit.** Sends in the rolling hour and day are counted in a `fires` table.
   Over either limit, answer `rate_limited`. The slot and the `sending` row are
   written in one synchronous block before the send, so concurrent fires cannot
   both pass; a `cleared` outcome gives the slot back.
4. **Send** inside the Durable Object, under `ctx.waitUntil` in the MCP handler,
   with a body the Relay builds:
   - `bearer`: `{"source":"to-grok","handoffId":"claude-20261128-001"}` with the
     `webhook-id` header `mcp_<handoffId>`;
   - `claude-routine`: `{}` with `anthropic-version: 2023-06-01` and
     `anthropic-beta: experimental-cc-routine-2026-04-01`, and no `webhook-id`.
     A Project routine answers a body with `text` with 403 "this project is
     paused" (anthropics/claude-code
     [#102874](https://github.com/anthropics/claude-code/issues/102874) and
     [#112401](https://github.com/anthropics/claude-code/issues/112401)), while
     `{}` opened a new Project thread (2026-11-28 06:29 UTC). The receiver reads
     its handoffs from techo.
   - `muse-gadget` sends a fixed text wake carrying the handoff ID through
     [the Muse Gadget protocol](muse.md#delivery). Only a chat receipt with
     a message ID confirming the dedicated side chat counts as forwarded.
   - The timeout is the target's `timeoutMs` (10 s for `claude`, 20 s for
     `muse`), else 3 s.
5. **Answer.** `forwarded`, or `unknown` for a send without a response or a
   failed call into the Relay (it may have sent already), or `unavailable` for
   any cleared outcome. HTTP responses are classified as for `/in/`, except that
   a 5xx or 408 is `unknown`: a 524, for example, can follow a request that the
   receiver acted on, and a send that may have arrived is never repeated (owner,
   2026-12-24 09:29 UTC). A Muse exchange that fails before the chat message is
   sent is `cleared`; an ambiguous one after that is `unknown`.

Each fire is logged with the principal, user agent, source, handoff id and
outcome, never headers, URL paths, keys or message text.

What an injected Portal client can do with `fire`: wake one of the configured
receivers up to its limit (about 0.73 % of Grok's weekly limit per `to-grok`
wake, or about 22 % a day at the daily limit, so sustained misuse uses up the
weekly limit that every Grok bot on the account shares in about four and a half
days, up to 50 Claude Project sessions a day for `to-claude` and up to 30
Muse messages a day for `to-muse`), use up a limit so
real wakes get `rate_limited`, or fire a predictable future handoff id first, so
the real `fire` gets `already_forwarded` with an early `firstAt`. It cannot
choose a URL, credential, body or unlisted route. In each case the wake is lost
or delayed, not misdirected, and the receivers' scheduled checks still read the
handoff.

## Choosing the active target

`set_active(source, target, leaseUnix)` is an MCP tool.

- **Who calls it.** For `to-grok`, only a Grok scheduled run on the active
  account calls it, passing its own desk target and the unix time of its lease.
  Webhook-started runs and inactive accounts never call it. For `fumi`, no
  scheduled run calls it: it stays on `muse` until the owner asks for a switch,
  and the call then passes the current unix time.
- **What the relay accepts.** It refuses a `leaseUnix` older than the stored
  one, so two accounts cannot flip the route back and forth, and a target that
  the route does not list. At an equal `leaseUnix` it refuses a different
  target. It also refuses a `leaseUnix` more than 5 minutes in the future, since
  the lease time is when the lease was recorded and a future one would block the
  real holder until then.
- **Staleness.** Nothing switches automatically. Every forward logs the age of
  `setAt`, and a daily agent check compares the active target of `to-grok` with
  the owner's own record of the active account, and that of `fumi` with `muse`.
  The agent may read git; the relay does not.
- **A switch during a delivery.** A forward that ends `unknown` is resent to the
  new target, so both receivers may handle the same mail or SMS. The receiver's
  "already handled" check reads fumi, not anything local to one receiver.

## MCP endpoint

The Worker serves one hostname, `tayori.takuk.me` (owner, 2026-11-22
15:09 UTC: one host with a path bypass, as for Suguri's WebSub callback, instead
of a separate MCP host):

- An Access app covers the whole host, so **`/mcp`** is owner-only. The Worker
  also checks the Access JWT itself, as fumi does: issuer, audience,
  `type: "app"`, RS256 and the principal allowlist.
- A more specific Access app bypasses **`/in/*`**, which is checked by signature
  instead. No other Access app may cover it.

Every other host or path returns 404. `workers.dev` and preview URLs are off.

`/mcp` supports only MCP 2026-07-28, as the
[handbook](https://github.com/risu729/handbook/blob/main/development/mcp-version.md)
asks. A request in an older version gets HTTP 400 with the error code `-32022`.
The version a client uses with the Portal does not matter here, because the
[Portal chooses the version for each side separately](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/#transport).

| Tool                                    | What it does                           | Returns                                                   |
| --------------------------------------- | -------------------------------------- | --------------------------------------------------------- |
| `set_active(source, target, leaseUnix)` | Sets the active target of a `one` route | `{source, active, leaseUnix, setAt}` or a refusal reason |
| `get_routes()`                          | Lists each route and target            | Active target, `setAt` and age, each target's host and last delivery status, and for `mcp` sources the sends left this hour and day and the last `rate_limited`; never a URL path or key |
| `fire(source, handoffId)`               | Wakes an `mcp` source's receiver once per handoff id | `{status: "forwarded"}`, `{status: "already_forwarded", firstAt}`, or an error code: `invalid_arguments`, `unknown_source`, `rate_limited`, `unavailable`, `unknown` |

All Portal clients share one owner principal. An injected `set_active` call can
only choose another target that the route already lists; that shows in the log
and in the daily check. Each call is logged with `X-Forwarded-User-Agent`, for
audit only.

## Verification

[`test/relay.exhaustive.test.ts`](../test/relay.exhaustive.test.ts) runs the
Relay's own code on its own SQLite tables through every order of a fixed set of
events, until no new state appears: calls for up to three ids, each way a send
can end, a restart, waits to each side of the 60 s lock, the hour, the day and
the 7 days, and `set_active` calls with older, equal and newer leases. After
each event it checks what the sender and the receiver see:

- A handoff id is sent at most once in 7 days unless the target refused it. A
  webhook is not sent again for 7 days after a 200, unless saving that record
  failed.
- No id has two sends at once, and Muse has one exchange at a time.
- A call is refused only for a reason this page gives, and never sends over a
  limit. The sends left that `get_routes` reports are exact.
- Every send goes to the target of the newest lease.

It assumes that a send ends inside its 60 s lock, which a separate test checks
for every target's timeout. It does not cover signatures, bodies and headers,
the Muse exchange itself, a target without a secret, or an `mcp` receiver that
acts on a request it answered with a 3xx or a 4xx other than 408; the example
tests cover all but the last.

When you change the Relay's states, add the new event or ending to the walk, and
break the new rule in the code once to see the walk fail.

## Deployment

Every main commit whose checks pass deploys through the shared deploy action
with the versions strategy and `deploy-triggers: true`, so CI also applies the
`workers.dev` and preview URL settings. risu729/infra manages the hostname
`tayori.takuk.me`; do not declare it in `cloudflare.config.ts`. The
`production` Environment's `CLOUDFLARE_API_TOKEN` has Individual Workers Editor
on `tayori` and Workers Routes Write on `takuk.me`; its metadata lives in infra.

The Worker was created once through the Cloudflare API as a placeholder that
returns 404, with the `Relay` SQLite class migration, so the token could be
scoped to it (owner approval, 2026-11-22 15:16 UTC). The domain was not attached
by hand. The first Deploy Worker run (2026-11-23 02:33 UTC) stopped because
`cf workers versions create` in CI refuses to replace a Worker last updated
through the script API. A temporary `Bootstrap` workflow replaced it once with
`cf deploy --force`
([run 45101831603](https://github.com/risu729/tayori/actions/runs/45101831603),
02:45 UTC), which also attached the Custom Domain; the normal job then deployed
(run 45102502321) and the workflow was removed. Setting Worker secrets through
the API keeps the `cf_cli` source, so later deploys are unaffected.

### Worker secrets

The secrets of the GitHub `production` environment are the source of truth for
`SOURCE_FUMI_SECRET` and every `TARGET_*` secret (owner, 2026-12-25 03:16 UTC).
Each deploy writes them to the Worker and so replaces a value changed there. To
change one,
[set it in GitHub](https://github.com/risu729/tayori/settings/environments) and
run the
[CI workflow](https://github.com/risu729/tayori/actions/workflows/ci.yml) on
`main`.

- A name that is not set in GitHub is left out of the upload, which keeps the
  Worker's current value. Cloudflare never returns a value, so an existing one
  moves to GitHub only when the owner enters it again or replaces it.
- Deleting a secret in GitHub therefore does not remove it from the Worker.
  Delete it in GitHub first, then on the Worker through the API.
- `ACCESS_ISSUER`, `ACCESS_AUDIENCE` and `ALLOWED_PRINCIPALS` are not part of
  this. They are still set only on the Worker.

Do not set secrets in the Cloudflare dashboard. Secrets added there on
2026-11-28 (09:22 and 09:24 UTC) made `dash` the Worker's
last deployment source, and the next strict deploy
([run 46138427543](https://github.com/risu729/tayori/actions/runs/46138427543))
stopped on the `RELAY` binding's `script_name`, which the API never returns.
With a `dash` source, `cf deploy --force` also stopped, because it read the
Worker's routes and Custom Domains, which the CI token could not. A settings
PATCH through the API that restated the `Relay` export (11:30 UTC, owner
approval) made the source `api`, a temporary `Redeploy` workflow then deployed
the checked main commit once with `cf deploy --force`
([run 46140673163](https://github.com/risu729/tayori/actions/runs/46140673163)),
which keeps the secrets, and the workflow was removed.

## Later, when a real need exists

- `mode: "all"`, deduplicating on (`source`, `webhook-id`, `target`).
- Failover to the next target after repeated 429 or 401, never on timeouts. It
  stays off for Grok.
- `standard-webhooks` and `none` target authentication.
