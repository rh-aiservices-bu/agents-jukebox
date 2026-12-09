# ADR-015 — Audit trail: one structured line per committed mutation, the actor on the request

Status: decided (2026-11-26, M17) · implements #194 · builds on ADR-011
(users/ownership/sharing/admin) and ADR-012 (credential relay) · amended
2026-11-27 (#263)

## Context

The console could not answer "who deleted or changed X". The gateway is
reached through ONE service principal (#145), so the gateway-side history
(#93) can never name the console user behind an operation, and the database
recorded a principal in six columns: `quotas.updated_by`,
`global_network_policy.updated_by`, `agent_approved_rules.approved_by`,
`agent_policy_overrides.created_by` (migration `011`) and
`shared_providers.created_by` / `shared_volumes.created_by` (migration
`012`). Those creates carried a durable WHO record, but their deletes did not
(a hard delete leaves no row); every other write — agent CRUD, lifecycle,
credentials, shares, the harness catalog — left no durable WHO record at
all. The
deployment already ships pino records into the platform log pipeline
(shipped, indexed and retained outside the product), so the missing piece
is the event vocabulary and the actor, not a new store.

## Options

1. **A DB audit table.** Queryable in-product, but adds retention,
   tamper-protection and query surfaces nobody asked for, plus a write in
   every handler and a schema going forward. Rejected (the 2026-11-06 user
   decision stands).
2. **Structured pino lines with a per-request actor binding** (chosen).
   The platform log pipeline is the store; one child logger per
   session-bearing request carries the actor; a small `auditWrite` emitter
   guarantees the line shape; a coverage test keeps the vocabulary total.
3. **Gateway history only.** Cannot answer "who in the console" — the
   gateway sees one service principal (#145). Rejected.

## Decision

- **One line per audited route, after its commit.** Every audited route
  writes its `audit` line after the commit, on its success path or on its
  committed-then-error path (502 or 500; see the Amendments below). A
  post-commit failure that pre-empts the line is a bug (#275), not a
  sanctioned exception.
  `apps/backend/src/audit.ts`
  owns the vocabulary: `AUDIT_EVENTS` — 25 dotted event names, one per unsafe
  `/api` route minus the two exemptions. `auditWrite(req, event, fields)` emits
  `{ audit: true, event, …target fields }` at `info` with `msg: 'audit'`.
  Fields are names, keys, ids, counts, booleans and outcomes only:
  `AuditValue` makes an object literal a compile error, so a request body
  or a whole entity cannot reach a line (invariant 3). Reserved keys
  (`audit`, `event`) are written last so a malformed field can never forge
  them.
- **After the commit.** A refusal that committed nothing emits nothing;
  its answer and its existing warn/error lines stand. A committed revoke
  whose live apply failed still audits (`network.revoke`): the stored row is
  deleted before the compose/apply, so the revocation is durable even when
  sandbox still holds the rule — the first committed mutation that audits
  a non-2xx answer. The two agent routes that commit and then answer 502
  are covered by the Amendment below (2026-11-27, #263), which supersedes
  the single-exception count above.
- **The actor is the request's child logger.** After `authenticate`
  succeeds, the auth gate rebinds BOTH `request.log` and `reply.log` to one
  child carrying `{ actor: sub, actorName: username, admin }`. Every
  handler line — and Fastify's own completion/error lines, which use
  `reply.log` — then names the acting user. `email` is deliberately not
  bound: identity, not PII; no IP/user-agent/free-text additions. Public
  routes carry no actor. The binding sits after authentication but **before**
  the unsafe-method `Origin`/`Sec-Fetch-Site` check, so an `origin_mismatch`
  403's completion line is attributed to the authenticated caller —
  deliberate and security-positive (an attempted cross-origin write is
  attributed; the check and its 403 body are unchanged).
- **Two exemptions.** `POST /api/auth/logout` (session teardown, no
  target, a public route with no actor binding) and
  `POST /api/agents/:id/term/ticket` (not a write: a bounded 30/min/user
  single-use ticket whose attach re-authorizes at the upgrade).
- **`harnesses.updated_by` (migration `017`)** is the durable column
  provenance the other admin singletons already carry: stamped from the
  session on `POST`/`PUT /api/admin/harnesses`, exposed as `updatedBy` on
  the admin list, omitted from the any-session read, `NULL` for
  boot-seeded rows. A deleted row has no column — its `harness.delete`
  audit line is the record.
- **The coverage test is the enforcement.**
  `__tests__/audit-coverage.test.ts` asserts (over the full enumeration
  app) that every unsafe `/api` route maps to exactly one event or an
  exemption, that no table row names an unregistered route, and that the
  mapping and `AUDIT_EVENTS` match in both directions. A new unsafe route
  cannot ship silent.

## Consequences

- There is no in-product query, retention policy or per-event severity —
  deliberate. Reading the trail means the log pipeline; an in-product
  consumer is the trigger to revisit (option 1).
- The audit line is the only durable WHO record for a hard-deleted row
  (harness key, kept volume, shared provider, approved rule, credential).
- The `audit` line shape and event names are a log consumer contract: a
  rename is a breaking change for anything reading them.
- Audit lines are emitted at `info`, so a deployment whose `LOG_LEVEL` is
  above `info` (`warn`/`error`/`fatal`) silently disables the trail —
  operators must keep `LOG_LEVEL` at `info` or lower for audit coverage.
- The actor is an identity exception, not a PII expansion: `sub` and
  username only, no email, no new request metadata.

## Amendment (2026-11-27, #263 — committed-then-502 paths audit)

The two agent routes that commit and then answer 502 audit after the
commit, before the error answer — the same rule as a committed revoke
whose live apply failed:

- `PUT /api/agents/:id/config` (apply failed): `agent.config` with
  `{ agentId, allowedHosts, outcome: 'live-apply-failed' }` — the host
  count of the committed row, never the array — after `replaceConfig` and
  its compensating `bumpConfigVersion`, immediately before the 502. A
  compose failure, a 400/404/409 or a lock-wait expiry happens before the
  commit and emits nothing.
- `POST /api/agents/:id/recreate` (create failed): `agent.recreate` with
  `{ agentId, generation, outcome: 'create-failed' }`, emitted only when
  the generation bump committed. `AgentRuntime.recreate` takes an optional
  `onCommitted(generation)` callback invoked after the `bumped ===
  undefined` check and before `createSandbox`; the route holds the
  generation locally and the non-`AgentNotFoundError` catch emits iff it
  is set. A delete timeout, a lock-wait expiry (`agent_busy`), an
  ownership conflict or a vanished row throws before the bump and emits
  nothing.

Both failure lines carry `outcome`; the success lines do not change. Names,
ids, counts and outcomes only — no hosts array, no env (invariant 3). The
event vocabulary (25) and the coverage test's 25 + 2 totals are unchanged:
the same two events on the same two routes, a second response status each.

## Amendment (2026-11-30, #113 — transport exemption, third class)

The console reverse-proxies a harness web UI at `/apps/:agentId/*`
(ADR-012 amendment 2026-11-30). Its unsafe methods
(`POST|PUT|PATCH|DELETE /apps/:agentId/*`) are a **transport pass-through**,
deliberately not audited:

- The console forwards a body it never parses to agent-controlled code;
  there is no console state and no console-meaningful target it could name
  without interpreting that body. The path, query and body are caller- and
  agent-controlled free text — logging them would violate invariant 3 and
  flood the trail.
- The trail is the gateway's own per-endpoint `SERVICE_ENDPOINT_CREATED` and
  per-request `INFO request{request_id}` lines (S12:236-242).

The exemption is one class with four rows; the event vocabulary (25) is
unchanged. The coverage contract widens from "unsafe `/api` routes" to
"**every** unsafe route registered on the console app instance"
(`__tests__/audit-coverage.test.ts`; the maas proxy is a separate Fastify
instance and is not part of that table): 25 mapped + 2 route exemptions +
4 transport rows = 31 unsafe routes.

## Amendment (2026-12-06, #275 — committed-then-500 paths audit)

The two remaining agent routes that could commit and then fail before their
line now audit after the commit, whatever the answer:

- `PUT /api/agents/:id/config`: the applied branch's re-read and stamp and
  the final response read run inside one guard; a throw emits `agent.config`
  with the committed host count and rethrows (today's 500). The pending
  `config_version` bump keeps its log-and-continue and cannot lose the line.
- `PUT /api/agents/:id/shared-providers`: the line is written immediately
  after the committed replace, before the `config_version` bump, so a failed
  bump still audits before the unchanged 500.

The rule is therefore "one line after the commit, whatever the HTTP status".
The two credential routes follow it the same way (#443): `POST
/api/agents/:id/credentials` and `DELETE /api/agents/:id/credentials/:credId`
emit `credential.create` / `credential.delete` after their committed row
write and before the `config_version` bump, so a failed bump still audits
before the unchanged 500.
Names, ids, counts and outcomes only (invariant 3); the vocabulary and the
coverage totals do not move.

## Amendment (2026-12-06, #372 — lifecycle intents)

The lifecycle routes audit the **committed intent**, once, after the intent
write and before the answer:

- `agent.start` / `agent.stop`: `{ agentId, status }` — the durable projected
  status (`starting` / `stopping`, or the converged word).
- `agent.recreate`: `{ agentId, generation, status }` — the bumped generation
  the route committed atomically with `desired_state = 'running'`.

The reconciler emits **no** audit lines: its retries and its observations are
not commits, and a line per retry would turn the trail into an attempt log.
The route writes nothing when the intent write finds no row (404) or when a
cap/PVC refusal happens before the write.

The `outcome: 'create-failed'` variant of `agent.recreate` (amendment
2026-11-27) is **retired**: the create leg runs in the reconciler now, after
the route has answered, so there is no committed-then-502 route path left to
label — a failed step is visible as the projected `error` after the attempt
bound, with its code in the server log (`last_error`), never in the body.

The event vocabulary and the coverage bijection are unchanged (the same three
events on the same three routes; a success line each). Names, ids, counts and
outcomes only — never gateway text (invariant 3).

## Amendment (2026-12-06, #375 — the message wake rides the message line)

`POST /api/agents/:id/sessions/:sid/messages` can commit two facts in one
request — the user event + queued prompt, and (for a wakeable agent under the
running cap) the `desired_state = 'running'` intent — and it still writes
**one** line: `session.message` `{ agentId, sessionId, textBytes }`, plus
`woke: true` when this message committed the wake intent.

- A message to a `running` or `starting` agent (no wake) has no `woke`.
- A cap-refused message (the event + undelivered prompt commit, no wake) has
  no `woke`.
- A failed wake path — a failed PVC heal or a failed intent write (the
  message is still durable and queued, `202 starting`) — has no `woke`: the
  intent was never committed.

There is deliberately **no** second `agent.start` line: that event stays the
start route's alone, and its route↔event bijection is unchanged (the same
events on the same routes). The actor is the sender, bound on the request by
the auth gate; the wake's `LifecycleActor` names the same principal and the
store persists nothing from it. Names, ids, counts, booleans and outcomes
only — never the message text (invariant 3).

## Amendment (2026-12-06, #374 — the system actor)

A request-less, platform-initiated mutation writes one line shaped like every
audit line, with the actor written explicitly: `auditSystem(log, event,
fields)` emits `{ ...fields, actor: 'system', audit: true, event }`. `actor`
is written last and is the only value; an event field named `actor` cannot
shadow it. The actor literal is **`system`** (the #374 Spec's open question
is closed here); the event's own fields carry the reason.

The first and only emitter in this item is the idle stop's `agent.stop`
`{ agentId, status, reason: 'idle' }`, written after the guarded intent
commits, once per commit — the reconciler's observations, retries and failed
guarded writes emit nothing (the #372 amendment stands for everything else).
`agent.stop` therefore has the route's line and this documented non-route
line, like `session.permission`; the route↔event coverage bijection is
unchanged. Names, ids, codes and outcomes only (invariant 3); no conversation
content (invariant 9).

## Amendment (2026-12-06, M33)

No new audited route. The offering surface's rows are unchanged
(`agent.provision` on create; `credential.create`/`.delete` when the setup
page saves or removes a credential). Skill installation and first-task
delivery write **no audit line**: they are channel traffic and session
events, and ADR-017 § 6–§ 7 keeps their content out of every log and
row outside the session tables (invariant 9). The coverage test's totals
do not move.

## Amendment 2026-12-08 (#390) — the Telegram channel's five events

Five audited events join the vocabulary: `channel.link_code` `{agentId}`,
`channel.link_claim` `{claimId, agentId, userSub, telegramUserId}`,
`channel.link_confirm` `{agentId, claimId, telegramUserId}`,
`channel.link_deny` `{agentId, claimId}` and `channel.unlink`
`{agentId, linkId}` (only when the DELETE removed a row; a refused unlink
emits nothing). The service claim's line carries the gate's service actor
binding (`actor: 'service:telegram-channel'`, `admin: false`, `via:
'telegram-channel'`). The code, the bot/service tokens, the Telegram
username and every message never enter a line (invariants 3 and 9). The
coverage test's totals move to 43 mapped + 6 exempt = 49 unsafe routes.
