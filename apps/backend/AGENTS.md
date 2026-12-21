# Backend — agents-jukebox

## Context

- Node 26 + TypeScript (ESM, `module: NodeNext`) + Fastify 5.
- `src/app.ts` exports `createApp()` (the injection point for all routes);
  `src/index.ts` is the only file that calls `.listen()`.
- **Gotcha:** NodeNext ESM requires the `.js` extension on relative
  imports (`import { createApp } from './app.js'`).
- Port: `PORT` env, default 3000; listens on `0.0.0.0`; logs teed to
  `logs/backend.log`.
- Production serves the built SPA: `registerStatic` (`src/static.ts`) mounts `@fastify/static` on
  `STATIC_DIR` (default `apps/frontend/dist`, resolved from the module) with an SPA fallback for GET/HEAD
  outside `/api`, `/term`, `/assets`; hashed `assets/*` are `immutable`, everything else `no-cache`; an
  absent dir disables it. Unknown routes return `{ error: { code: 'route_not_found', … } }`. Health is
  `GET /api/health`. **Dev gotcha:** the same default resolves under tsx, so `pnpm dev` on :3000 serves
  a stale built SPA whenever `apps/frontend/dist` exists — use :5173 for UI work, or point `STATIC_DIR`
  at a missing path when exercising the API alone.
- `src/gateway/` is the only **SDK runtime connection** (client
  construction, RPCs; ADR-008 item 3). The `SdkError` class may be
  imported wherever a facade error is classified
  (`admin/shared-registry-routes.ts`: `not_found` → 400) — that import
  opens no connection. Everything else imports SDK types only.
- Tests use `fastify.inject` (in-memory, no sockets) — never start a
  server in a test (the one exception is `term.test.ts`, which
  legitimately needs a real HTTP+WS server to exercise the upgrade
  handshake). Store tests run against a real PostgreSQL when
  `TEST_DATABASE_URL` is set and skip otherwise (Phase 3, M7) — use
  `src/__tests__/helpers/test-database.ts` (`describeWithDatabase`,
  `createTestSchema`). Any route behind the auth gate needs a session:
  `src/__tests__/helpers/auth.ts` exports `testAuthDeps()` (an
  `AuthDeps` wired to a fake in-process IdP, `src/__tests__/helpers/fake-idp.ts`)
  to pass as `createApp({ auth: await testAuthDeps() })`, and
  `withSession(app)` wraps `app.inject` with a signed session cookie +
  matching Origin header — `withSession(app)({ method, url, ... })` in
  place of `app.inject({ ... })`.
- Module layout (`docs/architecture/overview.md`
  § Backend modules): `gateway/`, `db/` (pool, `migrations/*.sql`,
  stores), `auth/`, `agents/`, `reconciler/` (the desired-state loop,
  ADR-018), `sessions/`, `policy/`, `credentials/`, `term/`,
  `admin/`, `kube/` (the single Kubernetes REST seam, #185), plus `ops/`
  (the dev-install operator CLI, below). The Phase 0–2 modules
  (repositories, git fetch flow, sandbox routes, legacy terminal) are retired as of
  #83; `launch/templates.ts` itself went in #80 (ADR-014 amended: there is no gateway workload
  template anymore — every agent sandbox is created inline,
  `agents/runtime.ts`).
- Patterns to lift from `rh-aiservices-bu/sardeenz`
  (`apps/backend/src/`): `db/migrate.ts` (advisory lock, numbered SQL),
  `plugins/auth.ts` (`authenticate` / `requireRole` decorators, public
  route prefixes), `routes/auth.ts` (OAuth state in the DB). Adapt role
  resolution to the Keycloak groups claim, not Kubernetes RBAC.
- Credentials: a relay route holds a secret value for one request only;
  its body is never logged (invariant 3, ADR-012). Add a log-scrubber
  test whenever a route receives a secret.
- Composed-policy inputs are validated before they are stored: any route
  or store that writes a host destined for `policy/network.ts` must pass
  it through `normalizeAgentHost` and refuse what the composer refuses
  (IP literals, `*.` wildcards). The composer throws loudly on those, and
  one bad row breaks the agent's effective-policy report, its config PUT
  and every recreate until someone revokes it (#111: 400
  `network_request_unsupported_host`, plus a store-side filter). The
  #193 revoke is incident response, not a substitute for validating
  before storing: a bad row must never land.
- A decision API that carries a gateway `review_token` keeps it inside
  `gateway/` and the route: never in a response, never in a log line
  (`logging.ts` redact paths are belt-and-braces), and never in a
  caller-supplied requestId — salt the deterministic id with it instead
  (#111).
- Error bodies: one structured shape, `{ error: { code, message } }`.

## Database

- Layout under `src/db/`: `connection.ts` (env loader + `Pool` factory +
  `verifyConnection`), `migrate.ts` (advisory-locked runner),
  `migrations/NNN-name.sql` (numbered SQL files), `stores/` (one module per
  aggregate; first stores `user-store.ts` and `oauth-state-store.ts`
  arrived with #74; `agent-store.ts` (agents + shares) with #77).
- Env (loaded by `loadDatabaseConfig`, never `loadConfig`):

  | Var | Required | Default |
  |---|---|---|
  | `DATABASE_URL` | exactly one of this or `DATABASE_URL_PATH` | — |
  | `DATABASE_URL_PATH` | exactly one of this or `DATABASE_URL` | — |
  | `DATABASE_PASSWORD_PATH` | optional; overrides the URL's password | — |
  | `DATABASE_POOL_MAX` | optional | 10 |
  | `DATABASE_CONNECT_TIMEOUT_MS` | optional | 10000 |
  | `DATABASE_STATEMENT_TIMEOUT_MS` | optional (#181) | 10000 |
  | `DATABASE_IDLE_TX_TIMEOUT_MS` | optional (#181) | 5000 |
  | `DATABASE_QUERY_TIMEOUT_MS` | optional (#181) | 30000 |

  The pool's statement/query timers are authoritative (#372):
  `loadDatabaseConfig` drops a `DATABASE_URL`'s
  `statement_timeout`/`query_timeout` query parameters, so pg cannot
  override the environment values. The reconciler's lease TTL is priced
  from these values and the connect timeout (`reconciler/lease.ts`), so
  raising one lengthens the crash-recovery window.

- Startup order (`src/index.ts`): `loadConfig` → `loadAuthConfig` →
  `loadDatabaseConfig` → `createPool` → `verifyConnection` →
  `runMigrations(createMigrationPool(dbConfig))` → `createGatewayClient`
  → `createApp` → `listen` → register the `SIGTERM`/`SIGINT` handlers
  (`createShutdownHandler`, `src/shutdown.ts` — only AFTER the listener
  is up: a signal during boot falls through to the default terminate).
  `loadAuthConfig` runs right after `loadConfig` and before any
  DB/gateway I/O, so a misconfigured `AUTH_*` block fails fast, and
  migrations run on `createMigrationPool`'s dedicated pool (exempt from
  the workload `statement_timeout`, #181). A single
  top-level `.catch` wraps
  the whole sequence and prints `ERR: <message>` (never the connection
  string) before `process.exit(1)` — the message differs by failing step:
  a missing/invalid env var reports its own `required environment variable
  … is missing or empty` (or similar) message, a DB connectivity failure
  from `verifyConnection` reports `database unreachable at <host>:<port>/<db>:
  <code>: <message>`, and a migration failure reports `runMigrations`'s own
  message (e.g. `migrations directory not found: …`).
- Migration rules: next free 3-digit number (`NNN-name.sql`, lowercase
  kebab-case name); never edit an already-applied file — add a new one;
  transaction-safe SQL only (no `CREATE INDEX CONCURRENTLY`, no own
  `BEGIN`/`COMMIT` — the runner wraps each file); idempotent where cheap
  (`CREATE TABLE IF NOT EXISTS`, etc.).
- The `build` script copies `src/db/migrations` → `dist/db/migrations` (the
  Dockerfile ships whatever lands in `dist/`) — `tsc` alone does not copy
  `.sql` files.
- Store convention: one module per aggregate, `src/db/stores/<aggregate>-store.ts`;
  every function takes a `Queryable` (a `Pool` or a transaction `PoolClient`)
  as its first argument — no module-level pool singleton; a
  `<Aggregate>Row` interface mirrors the table's snake_case columns and is
  mapped to the camelCase domain type; parameterised `$n` queries only
  (never interpolate values into SQL); no ORM.

## Auth and `/term`

- Flow, session and gate are described in
  `docs/architecture/overview.md` § Console authentication; the code is
  `src/auth/` (`config.ts` loads the `AUTH_*` block, separate from the
  gateway's `OIDC_*` service credential).
- The gate is one global `onRequest` hook in `auth/plugin.ts`, fail-closed.
  A new `/api/*` route is protected by default; never add it to
  `PUBLIC_API_ROUTES` (exactly `/api/health`, `/api/ready` + four
  `/api/auth/*` routes).
  Admin-only routes add `preHandler: app.requireAdmin`. Never gate on the
  raw `request.url` alone: compare the raw, percent-decoded and matched
  route paths (encoded `/%61pi/…` and absolute-form targets bypassed a
  raw-url check in #74 review).
- An async hook, `authenticate`/`requireAdmin` or an async handler that
  sends must `return reply…send(…)`; after awaiting `authenticate` or
  `requireAdmin`, `if (reply.sent) return reply;`. A bare `send()` lets
  Fastify run the handler whenever an `onSend` hook waits (#632). Never
  return the reply from a path that did not send or hijack: the request
  then hangs. `reply-return-guard.test.ts` fails on a bare send.
- Every route module is covered by the route-enumeration test
  (`auth-gate.test.ts` over `app.authRouteTable`); wire a new module into
  that app.
- Agent routes (`src/agents/`): every by-id route calls
  `loadAgentForUser(req, id, { requireOwner })` first and sends its
  404 `agent_not_found` / 403 `agent_owner_required` unchanged (ADR-011
  amendment, #78); never call a by-id store function from a route
  without it. Each agent route gets the six-principal matrix in
  `src/__tests__/agent-routes.test.ts` (memory store:
  `src/__tests__/helpers/agents.ts`). Agent create/delete go through
  `agents/volumes.ts` (#79) for the per-agent PVC; its Kubernetes REST
  seam is `KubeRequest` (`node:https`, no `@kubernetes/client-node`).
  Create goes through `store.createAgentWithinLimit` (row-locked count,
  `AGENT_MAX_PER_USER` / `agents/limits.ts`, #139) unless the caller is
  admin or the cap is 0; never count-then-insert outside that
  transaction. `POST /api/agents/:id/term/ticket` (#81) is one of these
  by-id routes too (`requireOwner: false`): it calls
  `loadAgentForUser` like every other, then mints the agent ticket only
  once that resolves and the agent is `running`.
- Never log a token, cookie, code or secret: log `OidcError.code` and claim
  names only (invariant 3).
- The raw `http.Server 'upgrade'` listener in `term/term.ts` runs outside
  Fastify (no gate, no error handler). Rules for it and for any future
  websocket route:
  1. attach `socket.on('error', …)` (log the code, destroy) as the first
     statement, before any write;
  2. guard every parse (`new URL`, `decodeURIComponent`) and destroy on
     failure;
  3. authenticate before `handleUpgrade` (Origin, then ticket, then the
     agent ticket's binding; the path must match its agent id) and
     reject with a raw HTTP 401/403 via `rejectUpgrade`, which destroys
     instead of writing when the socket is no longer writable; for an
     agent ticket, re-run the access decision against the current agent
     row before attaching (#81 — closes the #74 TOCTOU gap for this
     path), closing 4409 after the handshake if it is no longer
     `running`. Bound that re-check (#152) with `AGENT_LOOKUP_TIMEOUT_MS`
     (5 s): the first of lookup settlement, deadline or socket `'close'`
     owns the socket. On the deadline answer a raw 503
     `agent_lookup_timeout`; ignore any later result and absorb a late
     rejection. Retire the timer and the lookup-only `'close'` listener
     on every path, but never remove the step-1 `'error'` listener. The
     deadline does not cancel the query;
  4. destroy sockets for paths the listener does not own (Node stops doing
     it once any upgrade listener exists);
  5. attach an `'error'` listener on every accepted `ws`;
  6. test with real sockets: malformed target, missing/expired/reused
     ticket, wrong Origin, `resetAndDestroy()` mid-handshake, a hanging
     authorization lookup (deadline, late result, reset racing the
     rejection).
- Tickets are shared now: `auth/tickets.ts` over the `term_tickets` table
  (#101, migration `016`) stores only `sha256(ticket)` and the upgrade
  consumes a row with one atomic `DELETE … RETURNING` — 30 s TTL, single
  use across replicas, expired rows purged on every issue, no entry cap.
  The consume is bounded at 2 s (`TICKET_LOOKUP_TIMEOUT_MS`): a
  rejection, a timeout or a socket close answers the same raw 401 and a
  late rejection is absorbed. One replica is still required — for #179's
  in-process locks, the revocation registry and the socket caps.
  `TermTicketBinding` has the single variant `kind: 'agent'` (#81, #83):
  the agent id plus a snapshot of the minting principal (`sub`, groups,
  admin flag) for the upgrade's re-authorization.

## Lifecycle and reconciler

- The lifecycle is declarative (#372, ADR-018): start/stop/recreate write
  `agents.desired_state` through `agent-runtime-store.ts` (`setDesiredState`;
  `ensureRunning` is #375's idempotent wake; `requestRecreate` bumps the
  generation in one transaction) and answer 200 with the durable projection
  (`projectionOf`/`lifecycleStates`). They never call the gateway, never take
  the per-agent lock and never wait; the intent write calls the loop's
  `notify()`. The routes audit the one committed intent
  (`agent.start`/`agent.stop`/`agent.recreate`); a message's wake rides its
  one `session.message` line as `woke: true`.
- `reconciler/` owns every gateway step under a PostgreSQL lease:
  `claimDueAgents` (`FOR UPDATE SKIP LOCKED`), `steps.ts`'s pure
  desired-vs-observed table, `finishClaim` (holder-checked; it re-reads the
  intent marker `intent_version` so a stale finish cannot undo a same-state
  intent), and the observation intervals/backoff in `loop.ts`. `lease.ts`
  derives the TTL at boot from `ReconcileStepBounds`; **a new configurable
  deadline on the step path must be added there**, or the lease no longer
  covers a supported step. `last_error` is a fixed code word only, never
  gateway text (invariant 3); observation failures burn no attempt.
- The upgrade seed writes a baseline `agent_runtime` row for every legacy
  agent on each tick until `reconciler_state.seed_completed_at`; it starts
  and stops nothing. #373's composition (`chat_composed`) is recorded by the
  create/recreate step and never reset by an intent; session-host supervision
  reads that record, never the live catalog.
- #374's idle sweep (`reconciler/idle.ts`, `db/stores/idle-store.ts`) runs
  after the seed and before the claim: 30 s cadence, no lease, one cached
  catalog read, the session/terminal evidence rules from ADR-018 (only a
  bare `working`/`blocked` status word ages, past the two-sweep stale-word
  grace; a live `turn_started` never ages, and turns end at the source —
  `turn_ended` on a recoverable prompt failure or, at host boot, reason
  `host_restart` for the open turns in the unacknowledged journal), and the
  guarded system form of `setDesiredState` (the `agents` row lock
  re-checks the volatile conditions). A committed stop writes exactly one
  `agent.stop` line with `reason: 'idle'` via `auditSystem`; observations,
  retries and failed guarded writes emit nothing.
- DELETE stays synchronous and locked: after `runtime.remove` succeeds it
  clears the agent's `agent_runtime` row (restoring it in a `finally` on a
  later failure). Configuration writes keep `agents/agent-lock.ts`; do not
  add lifecycle work to that lock or a gateway call to a lifecycle route.

## Sessions

- Tables and stores: `sessions` (`018`), `session_events` (`019`; the payload
  is the only place conversation content lives), `session_outbox` (`020`;
  delivered only on `command_ack`), `agent_channel_keys` (`021`; SHA-256
  only) and `session_permission_requests` (`023`). Bind them once in
  `src/sessions/index.ts` (`bindSessionStores`, `bindSessionApiStores`,
  `bindSessionPermissionStore`); a route never opens a pool.
- The channel (`sessions/channel.ts`) owns `/agent-channel/<agentId>` on the
  ONE raw upgrade table (`upgrade.ts`, installed once by `registerRoutes`).
  Hash the bearer and compare it with the key row before the handshake; one
  live channel per agent (4414), a `hello` naming another agent closes 4413,
  an event for a session this agent does not have (deleted, or another
  agent's) answers a per-session `revoked` frame and is never stored, acked
  or published (#362), frame and token-bucket caps close 4411/4412.
  `channel-credential.ts` mints the
  `aj-channel-<agentId>` provider (hash-only row, reused on start, rotated on
  recreate, released by the agent DELETE and the orphan sweep).
- Resume on connect (#376): after the resume acks the channel selects the
  most recently active session (`lastEventAt ?? createdAt`, `lastSeq` then
  `id`), sends ONE synthesized `session_load` when the catalog's
  `sessionResume` is true or `session_new` with `continuesFrom` when not, and
  holds the outbox drain for that command's ack (`RESUME_GATE_TIMEOUT_MS`,
  30 s, fail-open). The host ignores either command while it still holds the
  session; a load it cannot do falls back to a new session and its `started`
  event carries `continuesFrom`. Only that event replaces the stored
  `harness_session_id` (`replaceHarnessSession`); ordinary `started`/`resumed`
  bindings stay first-wins. A recoverable prompt failure ends the turn in the
  host (`lifecycle` `turn_ended`), so a failed turn cannot keep the idle
  sweep from stopping the agent.
- Endpoint exclusivity is load-bearing (S18): the console host is a
  `platform` network rule for the session-host binary only, emitted after the
  ceiling and blocklist; every other rule source naming it is refused
  (`400 console_host_reserved`) or dropped at compose. Never put the host in
  a user rule, an approved rule or the MaaS profile.
- The API and stream (`routes.ts`, `stream.ts`, `service.ts`, `bus.ts`,
  `permissions.ts`): eight routes under `/api/agents/:id` through
  `loadAgentForUser`, admin metadata-only with `title: ''` in the list,
  one `session_not_found` body; SSE with `Last-Event-ID`/`after`, `seq`
  de-duplication and a 15 s heartbeat; caps
  `SESSION_MAX_STREAMS_PER_AGENT`/`_USER`; revocation and the `preClose`
  drain close every stream. Permission decisions are owner/shared only
  (D-F), one conditional update; the sweeper owns `expired`. The session
  DELETE is the family's one owner-only route (`requireOwner: true`, then
  `role === 'admin'` ⇒ `admin_metadata_only`): the agent-scoped row delete,
  `204`, the schema's cascade for events/outbox/permission rows, a
  per-session stream revocation (`closeSession`, the existing `revoked`
  frame), a per-session `revoked` channel frame so the host drops that
  session's unacknowledged journal events (no replay loop; other sessions
  stay live) and exactly one `session.delete` audit line with ids only; no
  age recheck (the owner may delete at any time). A host event for a session
  whose row is gone answers the same `revoked` frame (`session_not_found`),
  and a message whose append races the delete answers `404
  session_not_found`.
- Retention (`retention.ts`): hourly in bounded batches (20 × 500 ids), one
  replica at a time under the `'ajrt'` advisory lock (the pool needs ≥ 2
  clients; boot fails loud when retention is enabled with
  `DATABASE_POOL_MAX < 2`), `0` = keep everything. It deletes a session's
  content in one transaction per session via `deleteSessionContent` (event
  rows in bounded chunks, then outbox + permission rows) and keeps the row
  and `next_seq` while clearing the title; the cutoff is re-checked inside
  that transaction, so a message accepted after the candidate selection
  keeps the content. One session's failure is counted, its id excluded for
  the rest of the tick (so it cannot hide later rows) and retried next
  tick — never an aborted tick. The log line carries
  `{deleted,failed,batches}` only, plus a code-and-counts warn for
  failures. The first user message titles an untitled session inside the
  message transaction (never overwrites a supplied title), and the message
  append re-checks `state = 'active'` under the row lock. The production
  append wrappers also default `requireContent`: a late host event on a
  content-deleted session is refused (`SessionContentDeletedError`) and
  the channel drops the frame (ids/code only) without closing; the
  permission store's own transactions call `appendSessionEventTo` directly
  and stay tolerant.
- Hard rule (invariant 9): no message text, tool input/output or file content
  in a log line, an audit line or a non-session column — ids, types, sizes,
  `seq` and the actor only. Each unsafe route audits exactly once
  (`session.create|message|cancel|delete|permission`;
  `audit-coverage.test.ts`).

## Ops CLI, term bootstrap, harness wiring

- `src/ops/` (`cli.ts profiles|status|orphans|credential-profiles|settings [--check]`) is a
  one-shot operator CLI run inside the console pod by `infra/dev-install`.
  It never starts the HTTP server or runs migrations, and it prints ids
  and counts only: never a profile body, config value or env value; errors
  are message-only, exit 2 (ADR-014). `orphans [--delete]` (#176) and
  `credential-profiles` (#191) are the exceptions that also open a
  short-lived database pool. `orphans` lists leaked relay
  providers/profiles against `agent_credentials` and `shared_providers`,
  dry-run by default, exit 1 on candidates — see `deployment.md` §
  Operator runbook. `credential-profiles` re-composes every `aj-*`
  credential platform profile from the stored rows, the catalog template
  and the compiled `HARNESS_BINARIES` (the post-upgrade repair; content
  compare, live-RV update, import only when missing), prints ids/counts,
  exits 1 when any profile failed, takes no stdin/flags, and never
  touches a committed `m8-*`/`github-https` profile — see `deployment.md`
  § Re-converging relayed credential profiles. The `templates` command
  went with the gateway workload template (#80).
- `src/term/bootstrap.ts` builds the tmux bootstrap from fixed literals:
  sandbox/session names travel as separate argv elements, and the per-CLI
  shims (`HARNESS_CLI_SHIM`) read config through double-quoted env
  expansions at run time, never by pasting a value into the script. The
  wrapper's CLI call is the harness row's *effective argv* (#198): a
  DB-authored `defaultCommand` reaches the `bash -lc` script only word by
  word, after the read-path re-assertion (each word `/^[a-z]+$/`, ≤ 16
  words, each ≤ 64 characters, `argv[0]` not a login-shell word, a bash
  reserved word or a shadowing/blocking builtin), and the script builder
  re-asserts the same bounds before joining — never passed as a shell
  string (ADR-004 as amended).
- Adding a harness, or wiring one to a new inference endpoint:
  1. its inference env: derived template env in
     `src/launch/inference-env.ts`, or a shim in `term/bootstrap.ts` when
     the CLI needs flags;
  2. its derived keys are reserved (`derivedKeysFor`): a shared env that
     sets one fails loud, naming the key only; keep it that way and test
     the collision;
  3. a committed profile under `infra/openshell/profiles/` whose
     credential env var is the one the CLI reads natively and whose
     `binaries` list the real egress executable (ADR-012 as amended);
  4. its rows in `src/__tests__/profiles-consistency.test.ts`
     (`EXPECTED_CREDENTIAL_ENV`, `EXPECTED_PROFILE_ID`).
  The session host selects its adapter from `JUKEBOX_HARNESS`; a new chat
  harness adds a factory case, not a host edit.

## Commands

- `pnpm -C apps/backend dev` / `build` / `test` / `typecheck` (gate
  commands: `CONTRIBUTING.md` § Quality gate).
