# Roadmap

The work order and the only tracker of future work. Check an item only with
linked evidence.

## Phase 1: first build

- [x] Create the repository with the owner's standard settings and tooling
      ([#1](https://github.com/risu729/tayori/pull/1)).
- [x] Add the default-branch ruleset matching the sibling repositories
      (`branches`, created 2026-11-22, identical to fumi's).
- [x] Implement the request path, the Durable Object and the MCP tools in
      [the design](design.md), with tests
      ([#2](https://github.com/risu729/tayori/pull/2)).
- [x] Issue a deploy token through
      [risu729/infra](https://github.com/risu729/infra)
      ([infra#155](https://github.com/risu729/infra/pull/155)) and add the
      deploy job ([#3](https://github.com/risu729/tayori/pull/3),
      [#4](https://github.com/risu729/tayori/pull/4)).
- [x] Attach the Custom Domain through the first deploy (2026-11-23, read back
      through the API).
- [x] Check that Access covers `/mcp` but not `/in/*` (2026-12-09 17:00 UTC: the
      owner-only app "Tayori" and the bypass app "Tayori signed ingress" for
      `/in/*` read back through the API; fumi's signed POST to `/in/fumi`
      reached the Worker on 2026-12-10).
- [x] Register `tayori.takuk.me/mcp` in the owner Portal (two infra PRs and a
      one-time dashboard authentication;
      [infra#159](https://github.com/risu729/infra/pull/159),
      [infra#161](https://github.com/risu729/infra/pull/161), dashboard
      authentication 2026-11-23 14:24 UTC; `get_routes` answers through the
      Portal).
- [ ] The owner sets `TARGET_GROK_A_INBOX` and `TARGET_GROK_B_INBOX`; the bots'
      rules add the `set_active` call. B and the `set_active` call are done (B
      active since 2026-12-08 22:29 UTC); A is not set yet, so tayori answers
      503 while A is active.
- [x] Point fumi's routing destination at `https://tayori.takuk.me/in/fumi` and
      run an end-to-end check with a real test mail (live since 2026-12-10 05:31
      UTC; a real sign-on notice received 05:34:03 UTC was forwarded to
      `grok-b-inbox` with HTTP 200 at 05:34:17 UTC; see
      [fumi#305](https://github.com/risu729/fumi/pull/305)).
- [ ] Notify SMS: accept `sms_` IDs from fumi (this change), fumi sends them,
      the inbox bots' techo rules read them with `read_sms`, and one real SMS is
      forwarded end to end.
- [x] Take fumi's notifications without a signature over a Service Binding
      ([#199](https://github.com/risu729/tayori/pull/199)). fumi has called it
      since 2027-01-02 06:22 UTC
      ([fumi#921](https://github.com/risu729/fumi/pull/921)), and the first real
      mail was forwarded at 07:04 UTC; `/in/fumi` and `SOURCE_FUMI_SECRET` are
      removed (this change).

## Phase 2: agents wake each other

- [ ] Add `mcp` sources, the `claude-routine` target and the MCP tool `fire`
      ([the design](design.md#firing-an-mcp-source)).
- [ ] The owner regenerates the Claude routine token and sets `TARGET_CLAUDE`,
      and creates each account's desk webhook automation and sets
      `TARGET_GROK_A_DESK` and `TARGET_GROK_B_DESK`.
- [ ] Grok's scheduled run adds `set_active("to-grok", …)`; techo rules say when
      to fire (urgent handoffs only) and that a sender never retries `unknown`.
- [ ] End-to-end check in both directions with a test handoff.
- [x] Add the fixed `to-muse` MCP route with a
      [Muse Gadget sender](../src/muse/session.ts) and
      [SDK interoperability tests](../test/muse.test.ts).
- [ ] Pair a dedicated gadget, set `TARGET_MUSE` and verify a real urgent
      handoff in the [side chat and receiver queue](muse.md#verification).
- [x] Send fumi's notifications to Muse
      ([fumi notifications](muse.md#fumi-notifications)): techo's rules tell
      Muse how to handle one and no longer let Grok's scheduled `set_active`
      change `fumi`. The route switched on 2026-12-24 at 15:36 UTC. Muse
      refused every message until the relay could replace a read-only side chat.
      The first notification arrived at 16:26 UTC, and Muse set its state in
      fumi 47 seconds later.
- [ ] Send a Matrix server's notifications to Muse
      ([Matrix notifications](design.md#matrix-notifications)): `/in/matrix`
      (this change), the pusher from infra, a rule for Muse in techo, and one
      real Slack message forwarded end to end.
