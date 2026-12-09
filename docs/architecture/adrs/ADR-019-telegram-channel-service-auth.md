# ADR-019 — The Telegram notifications channel: a service-scoped credential, owner-only links and a content-free feed

Status: decided (2026-12-08, M28 28.5) · implements #390 · builds on
ADR-011 (ownership), ADR-012 (credential relay), ADR-015 (audit),
ADR-016 (session layer), ADR-017 (delegated identity) · evidence: spike S24
([S24-telegram-identity.md](../../project/spikes/S24-telegram-identity.md),
verdict "adopt with changes") · amends ADR-011 (a third principal) and
ADR-015 (the event vocabulary).

## Context

- A messaging client must act at 03:00 with no user present; today the only
  ambient credential is the browser cookie (`auth/session.ts`) and the
  delegated bearer path reaches five agent routes, no `/sessions*`
  (`plugin.ts:42-50`). A 900 s token exchange needs the user's live login
  token (S20 § 4).
- Invariants 3 (no persisted credentials), 4 (nothing unauthenticated),
  8 (backend authorization) and 9 (no conversation content outside
  `session_events`) hold for any messaging channel.
- The owner's 2026-12-03 data-handling decision: Telegram bot chats are not
  end-to-end encrypted and are stored by the service, so full conversation
  is an explicit administrator choice; v1 is notifications-only.

## Options

1. Add `/sessions*` to `BEARER_API_ROUTES` — rejected: it needs a user
   token that does not exist when the user is asleep, and it widens every
   delegated client to conversation content.
2. A per-link token minted at confirmation, stored hashed, held by the bot —
   rejected: issuance/rotation/revocation and N user credentials on the bot
   filesystem; a leaked bot token plus its storage is no smaller than the
   service secret.
3. **A service-scoped console-internal route surface with one platform
   service secret; the backend resolves the acting user from the link row
   on every request — chosen.** No user credential exists to leak; unlink
   revokes; the surface is a reviewed allow-list; the backend stays the only
   authorizer.

## Decision

1. **Scheme and gate.** `Authorization: Jukebox-Channel <token>`; the token
   is 32+ random bytes (≥43 base64 characters) from an existing Secret,
   read from `TELEGRAM_CHANNEL_SERVICE_TOKEN_PATH`, never a chart value, DB
   row or log line. Both sides are `sha256`-hashed and compared with
   `timingSafeEqual` (no length oracle). The scheme is recognized only when
   configured; a wrong/absent token is 401. The allow-list is the MATCHED
   route's own registration flag (`config.channelService: true` on the three
   service routes), never request path text: find-my-way decodes
   percent-escapes before matching, so an encoded alias can only be judged
   by the route it actually dispatches. A request on any route without the
   flag (a 404 included) is 403 `route_not_delegable`. The flag is also a
   positive requirement: a session-cookie request (owner, stranger or
   administrator) on a flagged route answers 403 `route_not_delegable`
   after the session is verified (an anonymous request stays 401), so only
   the service principal reaches the three handlers. Fastify's auto HEAD
   sibling for the two GET routes carries the same flag, so the gate
   refuses HEAD with 405 `method_not_allowed` and a HEAD can never run the
   feed read (which advances the per-link cursor). The channel branch runs
   before the cookie path and the Origin rule; it never upserts a user and
   never marks a request `delegatedUnsafe`.
2. **Principal.** `{sub: 'service:telegram-channel', username:
   'telegram-channel', groups: [], via: 'telegram-channel'}`; `isAdmin`
   answers false for any `via` principal (`auth/session.ts:37-41`); the
   child logger binds the actor and `via`.
3. **Authorization.** The cookie routes use
   `loadAgentForUser(…, {requireOwner: true })`; a shared user gets 403
   `agent_owner_required`, a stranger 404 `agent_not_found`, and an
   administrator who is not the owner is then refused 403
   `admin_metadata_only` — link actions are identity management, the
   owner's only (the same split as the session family's owner-only DELETE).
   The service claim peeks the
   code's agent, resolves the linked `user_sub` (and groups), and calls the
   same `decideAgentAccess(…, {requireOwner: true })` with `admin: false`
   BEFORE consuming the code; the feed's join re-asserts
   `agents.owner_sub = channel_links.user_sub`. A stranger gets 404
   `agent_not_found`; a shared user gets 403 `agent_owner_required`.
4. **Link.** One-time 50-bit Crockford code, `sha256` at rest, 600 s,
   single use by one `DELETE … RETURNING`, minted by the agent's owner; the
   user sends it as a DM (never a URL); the bot claims it (900 s pending
   claim, 3 per agent, one per account); the console shows the exact
   Telegram account and the owner confirms or denies it — the second
   identity proof and the anti-forwarding control. Confirm binds
   `(telegram_user_id, user_sub, agent_id)`; unlink is an immediate DELETE.
   The bot caps code-shaped DMs at 5 per Telegram account per rolling
   10 minutes in memory (the fixed throttled reply, before any console
   call); the window is pod-local because the bot is the chart's singleton,
   and the service route's own 10/min bucket is the cross-restart bound.
5. **Notifications.** A content-free projection (`channel_notifications`:
   agent/session/request ids + `permission_requested|turn_finished`),
   written in the session event's transaction (`afterInsert`, new-row
   branch only) for agents with an active link; the feed joins the
   permission row and drops a non-`requested` ask, advancing the per-link
   cursor past everything it considered (at-most-once). The bot posts fixed
   phrases + the agent name + a console URL; no conversation content is
   ever selected, so a forgotten `SELECT *` has nothing to leak. The table
   is bounded by a purge on every feed read and by the console's hourly
   retention sweep — the latter runs with the channel switched off, the bot
   gone and session content retention set to "keep everything", so leftover
   rows cannot grow while links can no longer be removed.
6. **Secrets and administration.** Chart `channels.telegram.enabled`
   (default false) and `mode` (only `notifications`); one existing Secret
   with `bot-token` and `service-token`; the console projects only the
   service key, the bot both; the bot is a singleton (`replicas: 1`,
   `strategy: Recreate`) dial-out Deployment of the console image with no
   DB, Service, Route or ServiceAccount token.
7. **Audit.** `channel.link_code`, `channel.link_claim`,
   `channel.link_confirm`, `channel.link_deny`, `channel.unlink` — ids and
   booleans only; the service line carries the service actor and the linked
   `userSub`; codes, tokens, usernames and content never enter a line.

## Threats and residual risks

| Threat | Mitigation | Residual |
|---|---|---|
| Leaked bot token | Read updates and send as the bot; cannot bind without the console confirmation; rotate at BotFather + Secret + restart | Full-mode content would be visible — out of scope |
| Leaked service secret | Metadata feed plus link claims as linked users; rotate by Secret + restart; narrow allow-list, owner-only, never admin, rate-limited | In-cluster HTTP is not mTLS — the same trust as the console→DB traffic |
| Forwarded code | Single use + the console confirmation of the exact account + 600 s | A user who confirms an unknown account defeats it (the UI shows the exact id) |
| Code guessing / claim-bucket exhaustion | 50-bit single-use code + 600 s TTL; the bot refuses a sixth code DM from one account per rolling 10 min locally (fixed throttled reply, no console call); the service route's 10/min bucket | The bot's window is in-memory and pod-local (the singleton); a restart forgets it early — the route bucket is the cross-restart bound |
| Telegram account takeover | Unlink is immediate; notifications expose metadata only | The attacker can read metadata until the owner unlinks |
| Public Route exposure | The 32-byte token is the gate | The optional forwarded-header refusal is unverified and deferred |
| At-most-once delivery | The cursor advances in the read transaction; the console is truth | A crash after the advance loses one notification |
| Send bursts | Sequential sends, a 50 ms gap between chats, one `retry_after` retry | No per-chat rate limit in v1 beyond those |

## Consequences

Negative: one service credential for the whole channel (not per user); the
service secret's rotation needs both pods restarted; no mTLS; no runtime
admin switch (chart only); the feed reads every active link per poll (fine
at this scale).

Positive: no user credential at rest or on the bot, a reviewed route
surface, immediate revocation by link delete, and a projection whose
columns cannot hold content.

## Follow-up

"Telegram full-conversation mode" (a follow-up issue to be filed when this
lands): migration 047 (`channel_approval_nonces`, `channel_receipts`), the
three content routes, the mode gate (`403 channel_mode_notifications`), the
bot's message/event loop and keyboards, the L9 live rows, and a second
security review for content egress.

## Amendment 2026-12-08 (acceptance gate-1) — route identity, not path text

The first implementation keyed the service allow-list on an exact
`"METHOD <route pattern>"` table *and* on the raw and percent-decoded paths
being identical. find-my-way decodes unreserved percent-escapes before
matching, so `…/%66eed` (or `link%2Dstatus`) dispatched the service handler
while the path-text check saw a non-matching spelling; Fastify's automatic
HEAD sibling for the two GET routes also ran the GET handler for a cookie
principal because the method key (`HEAD …`) was not in the table — on the
feed that advanced the poller cursor with no response body.

The gate now keys only on the matched route's own
`config.channelService: true` flag (`auth/plugin.ts` reads
`request.routeOptions.config`), the same flag both deny directions (service
credential on an unflagged route, cookie/bearer on a flagged one), and it
refuses HEAD with 405 `method_not_allowed` whenever the matched route
carries the flag — Fastify's auto HEAD sibling inherits it, so a HEAD can
never run the feed read. Tests: the owner/stranger/admin cookie matrix on
all three routes for the plain path and a per-segment percent-encoded
alias; HEAD refused 405 with the feed cursor proven unadvanced; the service
credential admitted through the same aliases; anonymous 401.

## References

- Spike S24: [S24-telegram-identity.md](../../project/spikes/S24-telegram-identity.md)
- S20 § 4 (delegated identity), S18 (session channel)
- ADR-011 (ownership and sharing), ADR-012 (credential relay), ADR-015
  (audit), ADR-016 (session layer), ADR-017 (delegated identity)
- Code: `apps/backend/src/channels/telegram/`,
  `apps/backend/src/telegram-bot/`, `apps/backend/src/auth/plugin.ts`,
  `apps/backend/src/db/migrations/046-agent-telegram-channel.sql`
