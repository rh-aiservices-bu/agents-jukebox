# Spike S24 — Telegram as a channel: identity linking, modes, approvals and the service credential

Status: recorded 2026-12-08 (M28 item 28.5) — all five questions are
answered by design and a 19-check local prototype (19/19 passed). The
live Telegram rows are OWED: no bot token can be created from this
container and the feature is not built, so they are owner-run (runbook
in [Findings](#live-runbook-owed)).

Related: [issue #390](https://github.com/rh-aiservices-bu/agents-jukebox/issues/390)
(M28 item 28.5), [S18](S18-session-channel.md) (dial-out channel),
[S20](S20-delegated-identity.md) (delegated identity),
[S23](S23-cold-start-latency.md) (record style), ADR-011 (ownership and
sharing), ADR-012 (credential relay), ADR-016 (session layer), ADR-017
(delegated identity).

## Question

How does a Telegram account become one more client of the session API
without weakening invariants 3 (credentials never persisted by the
console), 4 (nothing unauthenticated), 8 (authorization in the backend)
and 9 (no conversation content in logs, audits or the database outside
the session event tables), and without giving a messaging service more
authority than the person it represents? Five questions:

1. **Identity.** How is a Telegram account bound to a Jukebox user with
   proof of both identities — a one-time code minted in the console,
   never a token in a URL — and where is the link stored? Direct messages
   with the agent's owner only; no groups, no channels, no shared agents
   in the first version.
2. **Modes.** Which events are posted in notifications-only mode (the
   default) versus full-conversation mode, and what exactly must never be
   sent in notifications-only mode? The owner's 2026-12-03 data-handling
   decision is recorded: Telegram bot chats are not end-to-end encrypted
   and their content is stored by the messaging service, so full
   conversation is an explicit administrator choice.
3. **Approvals.** How is a permission request presented and decided over
   Telegram, and what stops another Telegram user from pressing the
   button? An approval must not be weaker than in the chat: only the
   owner can approve, and an approval cannot be replayed.
4. **Service credential.** How does a non-interactive service obtain a
   user-scoped credential to the session API? Today no bearer-delegable
   `/sessions*` route exists (`apps/backend/src/auth/plugin.ts:42-50`) and
   the delegated token exchange needs the user's live login token with a
   900 s life ([S20](S20-delegated-identity.md) § 4). Design the smallest
   safe surface among a new bearer scope, a per-link token, and a
   service-scoped console-internal route, with the threats (leaked bot
   token, leaked service secret, forwarded message, replayed approval)
   and their mitigations.
5. **Administration.** What can an administrator switch off (modes, the
   whole channel), and where does the bot token live — an existing-Secret
   file mount, never a database row, log line, chart value or sandbox
   spec, following ADR-012's pattern for non-LLM credentials?

Settled scope, not re-opened here: Telegram (not Slack; Signal has no
official bot interface), direct messages only, **outbound long polling
only** (nothing exposed to the Internet), notifications-only as the
default mode, and the data-handling decision above (all owner decisions,
2026-12-03, `docs/project/plans/phase-5.md` § Decisions).

## Assumption it gates

Item 28.5 is buildable as a thin client: if a linked Telegram account can
reach its owner's agent through the session API with backend-enforced
authorization, without a user password/token reaching the bot, the
channel feature follows. If the only workable design gives the bot a
long-lived token that acts as the user everywhere, the feature is dropped
or reduced to a console-only notification inbox. If both identities
cannot be proven with a one-time code, the feature is dropped.

## Method

Local, from the spike worktree (no cluster, no product code):

- Read the auth gate, the session routes, the permission store, the
  term-ticket pattern, the migrations and the chart; every repo claim
  cites `path:line`.
- Read the Telegram Bot API reference and the "How do bots work" page
  (fetched 2026-12-08) for the platform facts the design leans on:
  long polling and its webhook exclusivity, the `callback_data` bound,
  the `callback_query.from` field, the deep-link `start` constraints,
  bot-initiated chats and the bulk-send rate limit. Quotes are recorded
  with the fetches.
- Prototype under `/tmp` only (deleted afterwards, listed under
  Cleanup): (a) the one-time link code with the term-ticket pattern —
  `sha256` at rest, expiry, one atomic consume — including N concurrent
  claims and a second-step console confirmation over SQLite 3.51.2;
  (b) the approval nonce — hash at rest, TTL, single use under
  concurrent presses, and refusal when the presser is not the linked
  account; (c) the notifications-mode event filter over a synthetic
  `session_events`-shaped table, proving content columns are never
  selected. The prototype reproduces the SQL primitive the backend uses
  (`DELETE … RETURNING`); it is not a product test and is not committed.
- No token, bot, cluster object or deployment is created. The live rows
  are OWED and written as an owner runbook (Findings).

## Success criteria

- A verdict per question, each claim carrying `path:line` evidence for
  the repository and a quoted source for the Telegram platform; anything
  unrun is written as OWED with the reason.
- Q1: the exact routes (method, path, auth, rate limit), the exact tables
  (hashed code, TTL, purge, single use), the two identity proofs, and
  the alternative that was rejected.
- Q2: an explicit allow/deny list of event fields per mode, and the
  server-side enforcement point (not a client-side filter).
- Q3: the exact presentation, nonce format/TTL/single-use, every
  identity check, and what happens on a replay or a press by a second
  Telegram account.
- Q4: one chosen surface, compared against the other two; the four
  threats with mitigations and residual risks.
- Q5: exact chart values, Secret names/keys and mounts; what the admin
  can switch off; where the bot token is and is not mounted.
- The prototype output is recorded; scratch files are deleted; no token
  or secret appears in the record.

## Findings

**Date:** 2026-12-08 · **Tree:** spike worktree
`spike/390-telegram-s24`, cut from `origin/dev` `4a20e7edd` · **Run
scope:** local only — no cluster object, no bot token, no deployment.
Telegram facts come from the primary documentation fetched that day
(`https://core.telegram.org/bots/api`, `/bots`, `/bots/features`,
`/bots/faq`) and one unaauthenticated reachability probe of
`api.telegram.org`; the fetch output is quoted below. Repository claims
carry `path:line`.

**The design in one paragraph.** A user mints a short one-time code in
the console; the bot consumes it when the user sends it in a direct
message, which creates a *pending claim* carrying the Telegram account
id; the user confirms that exact account in the console, which is the
second identity proof and the anti-forwarding control. Telegram never
receives a Jukebox credential and the bot never holds one: it
authenticates to a narrow, reviewed console route surface with one
platform service secret, and the backend resolves the acting user from
the link row on every request (owner-only, never admin). Notifications
are a server-side projection that contains ids and a fixed event
vocabulary only; full conversation is a later, explicit mode.

### Q1 — Identity linking and storage

The flow, in order:

```text
console (cookie)                  bot (service credential)             Telegram user
POST /api/channels/telegram/link-codes
  -> {code, expiresAt}; sha256(code) stored, TTL 600 s
                                   getUpdates /start <code>  <---------  sends the code
                                   POST .../service/link-claims
                                     (telegramUserId, code)
                                     atomic consume; pending claim
  GET /api/channels/telegram
    -> pending claim (username, id, times)
  POST .../claims/:id/confirm  (the code's user only)
    -> channel_links row active
```

- **Proof of the Jukebox identity** is the console session that mints
  the code and again the console session that confirms the claim. The
  account gate is the existing cookie path
  (`apps/backend/src/auth/plugin.ts:27-36,331-345`); the mint and confirm
  routes take `req.user.sub` from it, never from the body.
- **Proof of the Telegram identity** is the bot's authenticated
  `getUpdates` stream: the update carries the sending account's numeric
  id, and the bot forwards it with its service credential. A matching
  e-mail or username is never used (the spec forbids it).
- **The code is a message, never a URL.** Telegram's deep-link
  mechanism exists and carries a `start` parameter of `A-Z, a-z, 0-9, _
  and -`, up to 64 characters
  (`https://core.telegram.org/bots/features` § Deep Linking, fetched
  2026-12-08), but this design does not use it: a `t.me/<bot>?start=…`
  URL puts the code into browser and Telegram history. The console shows
  the code and the user types or pastes it into the direct chat. The bot
  token itself is in the Telegram API URL path by Telegram's design; it
  is never logged (Q5).
- **The code is 50 bits and single-use.** Prototype A mints a 10-character
  Crockford base32 code (`32^10` = 50 bits), stores `sha256(code)` only,
  and consumes it with one `DELETE … RETURNING` — the term-ticket pattern
  (`apps/backend/src/auth/tickets.ts:33,45-58`,
  `apps/backend/src/db/stores/term-ticket-store.ts:30-35`,
  `apps/backend/src/db/migrations/016-term-tickets.sql:16-24`). Under 40
  concurrent claims of one code exactly one won; a second claim, an
  expired code and a claim after the console confirmation were all
  refused (A1, A4, A6, A7). 50 bits is only enough because online
  attempts are capped (5 per Telegram account per 10 minutes, global
  10 per minute) and the TTL is 600 s; the table is purged on every mint.
- **A forwarded code cannot bind silently.** If an attacker sends a
  leaked code first, the console user sees a pending claim for an
  account they do not recognise and denies it; the confirmation is bound
  to the claim's id and to `req.user.sub` (A2: a different console user's
  confirm changed no row). A second claim of the same code is refused
  (A1).
- **Storage.** A new migration (next free number; at spike time the
  migrations ended at
  `apps/backend/src/db/migrations/043-agent-credential-env-var-unique.sql`
  and 044 was expected to be metering — since then #505 took
  `044-agent-runtime-host-start.sql` and #388 took `045-agent-usage.sql`, so
  the Telegram tables are `046`) adds four
  additive, `IF NOT EXISTS` tables in the migration style of
  `023-session-permission-requests.sql`:
  - `channel_link_codes(id uuid pk, provider, user_sub → users(sub)
    ON DELETE CASCADE, code_hash unique, created_at, expires_at)` —
    hash only; purge `expires_at <= now()` on mint; cap one live code
    per user (a second mint replaces it).
  - `channel_link_claims(id uuid pk, provider, user_sub, external_user_id,
    external_username, state pending|confirmed|denied, created_at,
    expires_at)` — one *pending* claim per `(provider, external_user_id)`
    (partial unique index); TTL 900 s; purge on claim and on console
    read; cap 3 pending claims per user.
  - `channel_links(id uuid pk, provider, user_sub, external_user_id,
    external_username, feed_cursor bigint default 0, created_at,
    revoked_at)` — partial unique indexes on
    `(provider, external_user_id)` and `(provider, user_sub)` where
    `revoked_at IS NULL`, so one Telegram account per Jukebox user and
    one Jukebox user per Telegram account in the first version (A5).
    `ON DELETE CASCADE` on `users(sub)` means deleting the user removes
    the link.
  - `channel_notifications(id bigserial pk, agent_id → agents ON DELETE
    CASCADE, session_id → sessions ON DELETE CASCADE, kind
    permission_requested|turn_finished, request_id, options text[],
    expires_at, created_at)` — Q2's projection; ids, type and the fixed
    option vocabulary only, never content.
- **Rejected alternatives.** (a) Matching an e-mail address — not proof.
  (b) A deep link that carries the code — puts the code in a URL.
  (c) A one-step bind without console confirmation — a forwarded code
  would bind the attacker (the exact DAM note in
  `docs/architecture/target-architecture.md:557-560`). (d) Telegram's
  Login Widget — needs a public web login surface and a bot-token HMAC
  check for a flow that the DM code already covers.
- **Exact routes (v1).** Console/cookie:
  `POST /api/channels/telegram/link-codes` (mint; rate 5/10 min; audit
  `channel.link_code`), `GET /api/channels/telegram` (state + claims),
  `POST /api/channels/telegram/claims/:id/confirm` (audit
  `channel.link_confirm`), `POST /api/channels/telegram/claims/:id/deny`
  (audit `channel.link_deny`), `DELETE /api/channels/telegram/link`
  (audit `channel.unlink`). Service:
  `POST /api/channels/telegram/service/link-claims` (audit
  `channel.link_claim`), `GET /api/channels/telegram/service/link-status`,
  `GET /api/channels/telegram/service/feed` (Q2). A claim owned by
  someone else answers the family's one `404 claim_not_found`, never
  "exists but not yours" (ADR-011: `apps/backend/src/agents/access.ts:76-77`).
  Every new unsafe route needs its `ROUTE_EVENTS` row in
  `apps/backend/src/__tests__/audit-coverage.test.ts:36-70`; the new
  events are added to `apps/backend/src/audit.ts:40-85` and carry ids and
  booleans only (`:89-91`).

### Q2 — Modes: what is posted, and what never is

| Event / field | Notifications-only (default) | Full conversation (explicit) |
| --- | --- | --- |
| `permission` state `requested` | one message: agent name + "waiting for approval" + console URL button; offered option names are in the feed but not rendered as buttons | same message plus the harness `description` and three inline buttons (Q3) |
| `lifecycle` state `turn_ended` | one message: agent name + "has finished" + console URL | same |
| `message` payload (role, text, thinking) | **never** | final assistant text only; thinking never |
| `tool` payload (name, input, output) | **never** | **never** |
| `file` payload (path, name, bytes) | **never** | **never** (the console link is the way to files) |
| `usage` payload | **never** | **never** |
| session title, first-task text | **never** | not posted; the agent name is the identifier |
| ids (agent, session, request), timestamps, fixed option names | allowed | allowed |

- **Never sent in notifications-only**, explicitly: message text (user
  or assistant), thinking, tool names/input/output, file names/paths/
  content, session titles, first-task text, permission descriptions,
  usage numbers, and any exception text that could embed content.
- **The filter is server-side, not in the bot.** A new projection table
  `channel_notifications` is written in the same transaction as the
  event append, through the existing effect hook
  (`apps/backend/src/sessions/channel.ts:1024-1030` builds the permission
  effect; `apps/backend/src/sessions/index.ts:93-99` binds it;
  `apps/backend/src/db/stores/session-event-store.ts:266-290` runs
  `afterInsert` before the COMMIT). The projection carries ids, the
  event kind, the offered option names and the request expiry only, so
  content cannot leak through a forgotten `SELECT *`: the columns do not
  exist. The feed selects the projection joined to
  `session_permission_requests` (`023-session-permission-requests.sql:23-39`)
  and drops a permission notification whose row is no longer
  `requested`, so a console-decided ask is never sent as pending.
- **Prototype C** built the `session_events`-shaped rows with
  `SECRET-PROJECT-PHOENIX` (message), `SECRET-TOOL-INPUT` (tool) and
  `SECRET-DESCRIPTION` (permission) for Alice's agent and `BOB-SECRET`
  for Bob's; the notifications query returned only Alice's seq 3
  (`permission requested`) and seq 4 (`turn_ended`), and its serialized
  envelope contained `SECRET` nowhere and only the keys
  `agentId, kind, options, requestId, sessionId` (C1-C3).
- **Delivery shape.** `GET /api/channels/telegram/service/feed?limit=`
  returns `{chats: [{telegramUserId, cursor, items: [...]}]}`; each item
  is `{kind, notificationId, agentId, agentName, sessionId, requestId?,
  options?, expiresAt?, consoleUrl}`. `consoleUrl` is
  `${AUTH_PUBLIC_URL}/agents/<agentId>?tab=chat&session=<sessionId>` —
  the SPA's own deep link (`apps/frontend/src/lib/agentTabs.ts:6,19`,
  `apps/frontend/src/chat/Chat.tsx:243`). The backend advances
  `channel_links.feed_cursor` past everything it considered, including
  filtered-out rows; delivery is at-most-once on a crash, which is
  acceptable for a notification whose truth is the console.
- **The bot sends** `sendMessage` with `disable_web_page_preview: true`
  and one URL button labelled "Open console"; no callback buttons in
  notifications-only. Bulk sends stay under Telegram's documented
  ~30 users/second ceiling (`https://core.telegram.org/bots/faq`,
  fetched 2026-12-08: "The API will not allow bulk notifications to more
  than ~30 users per second – if you go over that, you'll start getting
  429 errors"); a 429 honours `retry_after`.
- **Data handling.** The owner's 2026-12-03 decision is recorded in the
  issue and in `docs/project/plans/phase-5.md` § Decisions: Telegram bot
  chats are not end-to-end encrypted and their content is stored by the
  messaging service; full conversation is therefore an explicit
  administrator choice, and notifications-only sends no conversation
  content at all.

### Q3 — Approvals over Telegram

- **Notifications-only carries no approval buttons.** The message says
  "waiting for your approval" and links to the console, where the ask is
  read and decided with the existing route
  (`apps/backend/src/sessions/routes.ts:535-595`). This is deliberate:
  rendering the ask is content, and a button without the ask is a blind
  approval.
- **Full mode** presents the `description` and three inline buttons for
  the options the harness actually offered (`PERMISSION_OPTIONS` in
  `packages/shared/src/sessions.ts:39-46`; the stored row's `options` is
  the immutable set the decision is checked against,
  `apps/backend/src/db/stores/session-permission-store.ts:118-141`). The
  button's `callback_data` is an opaque nonce, 43 base64url characters —
  inside Telegram's documented `1-64 bytes` bound
  (`https://core.telegram.org/bots/api` § InlineKeyboardButton,
  fetched 2026-12-08; prototype B1 measured 43).
- **The nonce is the backend's, not the bot's.** The feed mints one
  nonce per offered option when a permission notification is read:
  `sha256(nonce)` is stored in `channel_approval_nonces(nonce_hash pk,
  link_id → channel_links ON DELETE CASCADE, agent_id, session_id,
  request_id, option, expires_at)`, with `expires_at` equal to the
  request's expiry (`sessions.permissionTimeoutSeconds`, chart default
  300 s — `infra/helm/agents-jukebox/values.yaml:365-366`) and the table
  purged on every mint. The bot never mints, signs or stores one.
- **A press is four checks, in this order:**
  1. Telegram's `callback_query.from` is the pressing account — the
     documented `from | User | Sender` field
     (`https://core.telegram.org/bots/api` § CallbackQuery, fetched
     2026-12-08). The bot passes that id, never the chat owner's.
  2. The backend resolves `telegramUserId` to an active
     `channel_links` row; no link means no decision (`403`).
  3. The nonce's `link_id` must equal that link, and the linked user
     must **own** the agent — the channel principal is owner-only and
     never an admin (`decideAgentAccess` with `requireOwner: true`,
     `apps/backend/src/agents/access.ts:357-385`; a shared principal gets
     `403 agent_owner_required` at `:379-381`).
  4. The nonce is consumed with one `DELETE … RETURNING` (prototype
     B2: 20 concurrent presses, exactly one winner; B3: the replay found
     no row) and the decision itself is the existing one-shot
     `UPDATE … WHERE state = 'requested'`
     (`apps/backend/src/db/stores/session-permission-store.ts:137-141`),
     so even a *fresh, unconsumed* nonce for an already-decided request
     answers `409 already_decided` (B6, B7;
     `apps/backend/src/sessions/permissions.ts:230`). One decision, one
     `permission_decision` command, one `session.permission` audit line.
- **What stops another Telegram user:** Telegram delivers the press to
  the bot with the presser's own id (check 1). A forwarded message, a
  copied screenshot or a copied `callback_data` does not change the
  presser id; a different linked account fails check 3, and an
  unlinked account fails check 2. The bot answers the callback
  with `answerCallbackQuery` (a toast: "this approval belongs to
  another account") and never reveals the ask; `answerCallbackQuery` is
  the documented way to close a press. Checks 2-4 are backend checks; the bot is
  never the authorization authority (invariant 8).
- **What stops a replay:** the nonce's single use (check 4) plus the
  request row's conditional update. A replayed HTTP call with the same
  nonce fails at the consume; a replayed Telegram update carrying the
  same callback fails the same way; a stale press after the sweeper
  expired the request finds the sweeper's `expired` state and answers
  `409 permission_already_decided` (`apps/backend/src/db/stores/session-permission-store.ts:118-141`,
  `apps/backend/src/db/migrations/023-session-permission-requests.sql:23-39`,
  `apps/backend/src/sessions/permissions.ts:230`). After a
  successful decision the bot calls `editMessageReplyMarkup` to remove
  the buttons for everyone in the chat.
- **Full-mode inbound duplication** is bounded by a receipt table
  `channel_receipts(link_id, update_id, primary key)` — the bot sends
  the Telegram `update_id` with each message and a second insert is a
  no-op (prototype B9). This matters because a restarted poller can be
  re-delivered updates (Telegram keeps them up to 24 h; see Q5's
  polling note).

### Q4 — The non-interactive service credential (the open question)

Today a service cannot act for an absent user:

- the cookie JWT is the only ambient credential
  (`apps/backend/src/auth/session.ts:4,15-29`) and it is a browser
  artifact;
- the delegated bearer path accepts only the five
  `BEARER_API_ROUTES` (`apps/backend/src/auth/plugin.ts:42-50`), and no
  `/sessions*` route is on it (`apps/backend/src/sessions/routes.ts:216,238,276,317,362,429,473,535`);
- the token exchange that mints such a bearer token needs the user's
  live login token as its subject and yields a 900 s token
  ([S20](S20-delegated-identity.md) § 4), which is unusable when the
  user is asleep and useless for a client that must act at 03:00.

The three candidate surfaces:

| Surface | Why it is wrong / right |
| --- | --- |
| Add `/sessions*` to `BEARER_API_ROUTES` | Does not solve the non-interactive case (no user token to exchange) and widens every allow-listed client to conversation content for the token's life. Rejected. |
| A per-link token minted at confirmation and stored (hashed) in `channel_links`, held by the bot | Real but larger: token issuance, rotation, revocation, a second secret store in the bot, and the bot filesystem then holds N user credentials; a leaked bot token plus bot storage is no smaller a blast radius than the service secret. Rejected for v1. |
| **A service-scoped console-internal route: one platform service secret authenticates the bot; the backend resolves the acting user from the link row on every request** | **Chosen.** No user credential exists to leak, steal or rotate; revocation is deleting the link row; the route surface is a reviewed allow-list; the backend stays the only authorizer. |

**The chosen surface, concretely.**

- **Auth scheme.** `Authorization: Jukebox-Channel <token>`. The token
  is a 32+ byte random value from an existing Secret, read from a file
  path (`CHANNEL_SERVICE_TOKEN_PATH`), never a chart value or DB row.
  The gate hashes both sides and compares with `timingSafeEqual`, like a
  password check, so length cannot leak. A request with this scheme
  reaches only the service routes — as shipped, the routes whose own
  registration carries `config: { channelService: true }` (the design
  first described here as an exact-match `CHANNEL_SERVICE_ROUTES` table
  beside `BEARER_API_ROUTES` in
  `apps/backend/src/auth/plugin.ts:42-50`; the table was replaced by the
  matched-route flag at acceptance, and no such table exists in the
  tree). Any other route answers `403 route_not_delegable`.
  [Implementation note 2026-12-08 (acceptance gate-1): shipped as the
  matched route's own `config.channelService` flag instead of the
  path-text triple, and the gate refuses HEAD 405 by that flag — see
  ADR-019's 2026-12-08 amendment.] The
  branch returns before the cookie and Origin code, exactly as the
  bearer branch does (`:289-322`), because the bot has no ambient
  credential; the Origin rule stays for cookie routes (`:361-370`).
- **Principal.** `request.user = {sub: 'service:telegram-channel',
  username: 'telegram-channel', groups: [], via: 'telegram-channel'}`;
  `isAdmin` answers false for any `via` principal
  (`apps/backend/src/auth/session.ts:37-41`), so the service can never
  be an administrator. The child logger binds `actor` and `via` so every
  line names the channel.
- **Authorization.** Handlers never call `loadAgentForUser` (it would
  read the service's `sub`). They resolve the linked user and then call
  the same pure decision table with an explicit principal:
  `decideAgentAccess(agentWithShares, {sub: linkedSub, groups:
  user.groups, admin: false}, {requireOwner: true})`
  (`apps/backend/src/agents/access.ts:357-385`). Consequences: no
  admin, no shared agent, no access to another user's agent; a stranger
  gets the family's `404 agent_not_found`; the owners' own rule (only
  the owner) is one function shared with every other route family.
- **Audit.** Each unsafe channel action writes one existing-family
  event with the service actor and the linked user's id in the fields:
  `session.message` (`textBytes`, `woke`), `session.permission`
  (`requestId`, `option`), plus the new `channel.*` link events. The
  message text, the permission description and the Telegram update
  never enter a line (invariant 9; `apps/backend/src/audit.ts:89-91`).
  The route↔event contract test
  (`apps/backend/src/__tests__/audit-coverage.test.ts:36-70`) is
  extended with every new unsafe route.
- **Rate limits.** The bot is one principal, so the plugin's per-sub
  bucket is one global bucket per route: feed 60/min, link-claim 10/min,
  messages 20/min, approvals 30/min; the bot additionally throttles per
  chat and honours Telegram's `retry_after`.
- **Exact service routes.** v1: `POST .../service/link-claims`,
  `GET .../service/link-status`, `GET .../service/feed`. Full mode
  (follow-up issue): `POST .../service/messages`,
  `GET .../service/events?telegramUserId=&sessionId=&after=`,
  `POST .../service/approvals`. The content routes refuse with
  `403 channel_mode_notifications` unless the administrator chose
  `full`.
- **Where the code lives.** The gate gains a channel branch in
  `apps/backend/src/auth/plugin.ts`; the routes in a new
  `apps/backend/src/channels/telegram/` module wired by the enumeration
  app; the link/auth stores in `apps/backend/src/db/stores/`; the
  notification projection effect where the permission effect already
  rides (`apps/backend/src/sessions/channel.ts:1024-1030`).

**Threats and mitigations.**

| Threat | What it buys the attacker | Mitigation / residual |
| --- | --- | --- |
| **Leaked bot token** | Read `getUpdates` (link codes, full-mode messages) and send as the bot. | The token exists only in the bot pod's Secret mount (Q5), is never logged (its URL path is redacted), and is rotated at BotFather + Secret + restart. It never implies console access: the service secret is a different key. Link codes still need the console confirmation, so a token thief cannot silently bind an account; in notifications-only the feed is metadata. Residual: full-mode content is visible to a token thief (inherent to a bot token), and the owner must revoke via BotFather. |
| **Leaked service secret** | Call the channel routes as any linked user: metadata feed; in full mode, read/send content and decide approvals. | 32+ random bytes, file only, constant-time compare, rotated by changing the Secret and restarting both pods; the routes are a narrow reviewed allow-list, owner-only, never admin, mode-gated, rate-limited; every unsafe action is audited with `via: telegram-channel`. Residual: until rotation, full-mode impersonation of linked users is possible; a service secret alone cannot receive Telegram updates, so the attacker must know a Telegram id. |
| **Forwarded message / forwarded code** | Bind a victim's agent to the attacker, or let a stranger approve. | Code: single-use at claim + console confirmation of the exact account (A1/A2) + 600 s TTL. Approval: presser id from `callback_query.from` + nonce bound to the link + owner-only agent check + single-use nonce (Q3). Residual: a user who confirms a claim they did not initiate defeats the control; the console must show the account clearly and the deny path must be obvious. |
| **Replayed approval** | A second decision, or a grant after expiry. | Nonce `DELETE … RETURNING` (B2/B3) and the request row's `WHERE state='requested'` (B6/B7); the sweeper expires unanswered asks (`023`); the bot removes the keyboard. No path exists to decide twice. |
| **Replayed inbound message** (full mode) | A duplicated user message reaching the agent. | `(link_id, update_id)` receipt table (B9); the bot's poller is a singleton (Q5) so split updates cannot happen. |
| **Leaked link code** (minted, unused) | Claim the pending link first. | TTL 600 s, 50 bits, capped attempts; the victim sees the unexpected claim and denies; the code is consumed by the first claim. |
| **Telegram account takeover** | Act as the linked user through the bot. | Unlink in the console is immediate (delete/revoke row); notifications-only exposes metadata only; full mode is the owner's recorded risk. |
| **In-cluster sniffing of bot→console HTTP** | Steal the service secret. | The console Service is ClusterIP (`infra/helm/agents-jukebox/templates/console-service.yaml:4-15`); the token is a bearer secret over the cluster network, the same trust level as the console's own DB traffic. A future mTLS/service-mesh change covers this; recorded as residual. |
| **Public Route exposure of the channel routes** | Use a leaked service token from the Internet. | The Route has no path filter (`infra/helm/agents-jukebox/templates/route.yaml:33-41`), so the routes are reachable where the console is; the service token is the gate (32+ bytes, constant-time, rate-limited). Optional hardening for the feature issue: refuse `Jukebox-Channel` requests that carry the router's forwarding headers, since the bot calls the ClusterIP directly; verify the header behaviour live before relying on it. |

### Q5 — Administration and secret custody

- **What the administrator switches off.** Chart
  `channels.telegram.enabled` (default `false`) removes the bot
  Deployment and the console env, so the channel routes are not
  registered (404). `channels.telegram.mode` is `notifications`
  (default) or `full`; `full` is the explicit content choice, and the
  content routes check it server-side (`403 channel_mode_notifications`
  otherwise). A user unlinks their own account; an administrator can
  also remove the Secret, rotate it, or scale the deployment away.
  Runtime (DB-backed) administration is a follow-up if wanted; the
  chart is the administrator setting, like `sessions.retentionDays`
  (`infra/helm/agents-jukebox/values.yaml:365-382`).
- **Chart shape** (all names non-secret):

```yaml
channels:
  telegram:
    enabled: false
    mode: notifications        # notifications | full
    existingSecret: agents-jukebox-telegram
    botTokenKey: bot-token
    serviceTokenKey: service-token
    botUsername: ""            # non-secret, shown in the console
    pollTimeoutSeconds: 25     # getUpdates long-poll, 1..50
    feedIntervalSeconds: 3
    notificationsRetentionDays: 7
    resources: {}
```

- **Two pods, two projections of one Secret.**
  `agents-jukebox-telegram` (existing, owner-created) holds
  `bot-token` and `service-token`. The **console** Deployment gets a
  projected volume with `items: [{key: service-token}]` only, mounted
  read-only, and env `TELEGRAM_CHANNEL_MODE`,
  `TELEGRAM_CHANNEL_SERVICE_TOKEN_PATH`,
  `TELEGRAM_BOT_USERNAME` — the bot token is never in the console pod.
  The **bot** Deployment mounts both keys and gets
  `TELEGRAM_BOT_TOKEN_PATH`, `TELEGRAM_SERVICE_TOKEN_PATH`,
  `JUKEBOX_CONSOLE_URL=http://<fullname>-console:<port>`. This is the
  existing-secret-by-name pattern of the OIDC client secret and the
  session secret (`infra/helm/agents-jukebox/values.yaml:44-53,96-116`,
  `infra/helm/agents-jukebox/templates/console-deployment.yaml:464-490,537-560`)
  and the `existingSecret` refusal to template a password
  (`templates/postgresql.yaml:1-3`).
- **The bot Deployment** is the `maas-proxy` precedent
  (`infra/helm/agents-jukebox/templates/maas-proxy-deployment.yaml:1-30`):
  the same console image, a second entry point
  (`node apps/backend/dist/channel-telegram.js`), no Service and no
  Route (it only dials out), `automountServiceAccountToken: false`,
  the restricted-v2 security context with a read-only root filesystem,
  no database URL/Secret, no gateway credentials, no session secret.
  `replicas: 1` and `strategy: Recreate` are hard-coded: Telegram's
  `getUpdates` and webhooks are mutually exclusive
  (`https://core.telegram.org/bots/api` § Getting updates: "There are
  two mutually exclusive ways of receiving updates for your bot - the
  getUpdates method on one hand and webhooks on the other"), and two
  pollers on one token must not race; the second-poller error is OWED
  (runbook row L7).
- **The bot process** is a plain `fetch` long-poll loop (no new
  dependency): `getUpdates` with `timeout=25`, `allowed_updates`
  `["message","callback_query"]`, offset advanced per the documented
  note ("In order to avoid getting duplicate updates, recalculate offset
  after each server response"); on startup it calls `getUpdates` with
  `offset=-1` and starts from the newest update, deliberately dropping
  pre-restart messages (a lost code is re-minted). Telegram keeps
  undelivered updates at most 24 h (`§ Getting updates`). The bot must
  never log the request URL (it contains the bot token) or a message
  body: update ids, chat ids, sizes and error codes only.
- **Egress.** No NetworkPolicy selects the console pods today — the
  chart's only policy is PostgreSQL ingress
  (`infra/helm/agents-jukebox/templates/postgresql-networkpolicy.yaml:23-40`),
  so the bot's HTTPS to `api.telegram.org:443` and HTTP to the console
  Service work as the console's own outbound calls do. If an environment
  adds default-deny egress, it needs those two rules. The probe:
  `api.telegram.org` answered from this container with HTTP 401 and
  `{"ok":false,"error_code":401,"description":"Unauthorized"}` for a
  deliberately invalid token (2026-12-08) — the host resolves, TLS works
  and the error shape is as documented.
- **The token is never** in the database (no column needs it: the
  console never calls Telegram), in a log line (URL redaction + the
  scrubber's existing tests), in a chart value (`existingSecret` is a
  name), or in any sandbox create spec (no sandbox ever mounts it;
  invariant 6's channel rules apply to sandboxes and this Secret is not
  one of them).
- **Telegram itself** receives a notification's text, the agent name and
  the console URL. That is the recorded data-handling decision; in
  notifications-only no conversation content is in that text.

### Client sizing for the first implementation

**First implementation = notifications-only** (the default mode), with
the link flow, the feed and the console UI. Reasons: no bot token is
available to this spike, full mode sends conversation content into a
third-party cloud (an explicit owner choice that deserves its own
live-tested issue), and notifications-only needs no content route, no
approval nonce, and no inbound-message idempotency. It is one migration,
one auth branch, eight routes and one small binary.

**Follow-up issue = full conversation**: migration 047 for
`channel_approval_nonces` and `channel_receipts`; the three content
routes; the bot's message/event loop and inline keyboards; the mode
gate's live proof; a second security review for content egress; per-chat
throttling. The design above is its blueprint; it is not built here.

### Live runbook (OWED)

The feature is not built and no bot token exists in this container, so
every row is OWED. When the notifications-only feature issue is built,
the owner runs these rows on `aj-dev` and records the evidence on that
issue; one sandbox at a time, and the egress preflight is not needed
because no sandbox is involved (the bot is a console-side workload).

1. **L1 — create the bot and the Secret.** In @BotFather: `/newbot`,
   choose a username, receive the token. Create the Secret in the
   release namespace with `bot-token` and a random `service-token`
   (`openssl rand -base64 48`), never echoing either into a shell
   history or the repo.
2. **L2 — deploy with the channel off, then on.** Owner-run Helm with
   `channels.telegram.enabled=false` first (the default object set must
   be byte-identical, CONTRIBUTING § Quality gate), then
   `enabled=true, mode=notifications, existingSecret=…,
   botUsername=…`. Confirm: one bot pod (1/1, restarts 0), no Service,
   no Route, no database env; console pod has only the service-token
   file.
3. **L3 — `getMe`.** Inside the bot pod, read the token from the file
   and call `getMe`; record only `ok: true` and `username`. A wrong
   token must answer HTTP 401 (the probe above already showed the body
   shape).
4. **L4 — link happy path.** Sign in as a normal user; mint a code;
   send it to the bot in a direct message; see the pending claim;
   confirm; receive a first notification for a real event; check the
   message text carries only the agent name, the fixed phrase and the
   console URL. Screenshot with ids redacted.
5. **L5 — link negatives.** A second Telegram account sends the same
   code (refused, no claim); an expired code (refused); the console
   user denies a claim (no link); unlink (the next feed has no chat).
6. **L6 — notifications content check.** Trigger a permission request
   and a turn end; on the wire and in the phone, store the exact message
   text and assert no message/tool/file/title/description substring
   from the session appears. Decide the request in the console; assert
   no further "pending" notification for it.
7. **L7 — polling singleton.** Start a second poller on the same token
   against a test bot; record the API's answer (expected conflict /
   `409`), then stop it. This is the one platform behaviour the docs do
   not state explicitly.
8. **L8 — switch-off.** Set `enabled=false`; the bot pod and the
   channel routes are gone (404); the console UI hides the section.
9. **L9 (full mode, follow-up issue only).** Message in → answer out;
   approve from the linked account; press from a second account
   (refused); press a decided/expired nonce (refused); replay the same
   update id (one message).

No destructive cluster command is part of this spike; the runbook's
switch-off is a chart value the owner applies.

## Cleanup

- Scratch files, all under `/tmp`, deleted after the run:
  `s24_proto.py`, `s24_proto.out`, `s24_proto.db` (+ `-wal`/`-shm`),
  `tg-api.html`, `tg-api.txt`, `tg-features.html`, `tg-features.txt`,
  `tg-bots.html`, `tg-faq.html`, `tg-faq.txt`, `tgprobe.txt`,
  `issue390.json`, `s24-msg1.txt`.
- No cluster object, namespace, pod, Secret or Helm release was created,
  changed or deleted. No product code, test or dependency was added; the
  only repository changes are this record and one lessons entry.

## Verdict

| Question | Answer | Evidence | Consumer |
| --- | --- | --- | --- |
| Q1 identity | **go** — one-time code shown in the console, sent as a DM (never in a URL), consumed by one atomic `DELETE … RETURNING`, exact Telegram account confirmed in the console; four tables, hash-only, bounded | prototype A1-A7; `016`/`023` migrations; routes above | feature issue, ADR-011 |
| Q2 modes | **go** — notifications-only sends only `permission_requested` and `turn_finished` with ids, agent name and a console URL; content is excluded by a server-side projection whose columns cannot hold it | prototype C1-C3; effect hook `channel.ts:1024-1030` | feature issue, invariant 9 |
| Q3 approvals | **go with scope** — notifications-only has no buttons (console link); full mode uses backend-minted, link-bound, single-use nonces with the presser's own Telegram id; replay is impossible | prototype B1-B9; `023`, `session-permission-store.ts:137-141` | full-mode follow-up |
| Q4 service credential | **go** — no user credential is issued: a service-scoped console-internal route with a Secret-file service token, exact-match allow-list, owner-only backend authorization, never admin | `plugin.ts:42-50,252-322`; `access.ts:357-385` | feature issue, ADR-017 |
| Q5 administration | **go** — `enabled`/`mode` chart switches; bot token in one existing Secret, projected into the bot pod only, never DB/log/chart value/sandbox spec; bot is a singleton dial-out workload with no DB or ServiceAccount token | chart citations above | feature issue, ADR-012 |

**Overall: adopt with changes** — build the **notifications-only**
channel first (link flow + projection feed + console link, no content
route); keep full conversation as a separately reviewed follow-up issue
using this record's nonce/approval design. The live rows are OWED to
the owner (runbook above) because no bot token can exist in this
container and the feature is not built.
