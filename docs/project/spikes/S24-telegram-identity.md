# Spike S24 — Telegram as a channel: identity linking, modes, approvals and the service credential

Status: pre-run (2026-12-08, M28 item 28.5) — the questions and success
criteria below were committed before the first probe ran. Live Telegram
rows are OWED: no bot token can be created from this container, so they
are owner-run (runbook in Findings).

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
