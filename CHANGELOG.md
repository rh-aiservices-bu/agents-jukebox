# Changelog — agents-jukebox

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Update `[Unreleased]` before every commit (see `CONTRIBUTING.md`).

## [Unreleased]

## [0.10.1] — 2026-12-21

### Added

- fix(backend): per-agent session event byte cap (`SESSION_EVENT_LIMIT_BYTES` 50 MiB, chart `sessions.eventLimitBytes`) — reaching it refuses new turns with `409 session_limit_reached`; existing history stays readable, deleting a session frees its share, other agents unaffected; holds with two replicas via advisory lock (#607). Migration 048 is inert; operator sizes `postgresql.persistence.size` as `2Gi + agents*max(limit, count*avgBytes) + headroom`.
- perf(backend): one content-free start-timing line per agent start/wake at
  completion (`agentId`, `harness`, `trigger`, `outcome`, phase deltas in ms)
  plus `scripts/start-latency.mjs` (p50/p90 per harness) and
  [`docs/development/start-latency.md`](docs/development/start-latency.md)
  (#585). Migration 047 adds three nullable telemetry columns to
  `agent_runtime`; no route and no UI change.
- perf(frontend): the open agent page follows a starting/connecting agent at
  250 ms and stops the fast follow once it is running/connected — one shared
  `useTransitionRefresh` hook used by the classic `AgentPage` and the
  console-next `Workspace`; the 500 ms list poll (#361) is unchanged (#586).
  The status-push design is issue #589.
- perf(frontend): opening an agent page (or its Chat tab) no longer starts a
  stopped agent — both consoles wake on intent only (composer focus/first
  keystroke, choosing/creating a session, the explicit Start), never for a
  metadata-only administrator; the typed draft survives the wake and
  "Starting the agent…" is shown (#587). The from-offering provision already
  starts a startable agent at the backend (pinned by tests).
- docs(deployment): the pre-pull section now names the six LIVE catalog pins
  (read from the `harnesses` table, not the compiled seed) with the DB
  re-read command, and the owner-run overlay/verify/rollback sequence
  (capture + `--reset-values` + `--force-conflicts`) (#588). The chart
  default stays `prepull.enabled: false`; the live enable and its measurement
  are OWED on the owner-run deploy.
- docs(rows): the 2026-12-15 live rows from the replacement dev cluster —
  the #595 start-latency re-row (line placement PASS, phase split present
  only when the running observation precedes the connect, 1/6 ocbox and
  0/5 hmbox wakes, tracked as #603), all six harnesses chat end-to-end
  (clears the hmbox OWED row), and the fresh-cluster bootstrap facts
  (platform profiles versus provider instances, quoted credential values,
  the console's strict body parsing) in
  [`lessons.md`](docs/project/lessons.md) and
  [`status.md`](docs/project/status.md).
- feat(auth): a deployment can require membership of a Keycloak group to use
  the console (#627). `console.auth.allowedGroups` (`AUTH_ALLOWED_GROUPS`,
  dev-install `CONSOLE_ALLOWED_GROUPS`) lists full group paths;
  administrators are always allowed. Off by default — existing installs are
  unchanged; the stable example sets `/agents-jukebox-users`. A refused
  sign-in creates no user row and lands on a page that says to ask an
  administrator, with a "log in with another account" action; a session or
  delegated token outside the groups answers `403 group_required`; an open
  console page shows the refusal page at the next call, and console-next's
  sign-in popup reports it.

### Security

- feat(apps): the `/apps` proxy is disabled by default (#606). Chart value
  `console.apps.enabled` (env `APPS_ENABLED`) controls it; when off every
  `/apps/*` request—including WebSocket upgrades—answers `404 app_not_found`
  without touching the catalog or gateway, the agent list/detail responses
  omit `appPath`, and no \"Open app\" button appears. No shipped harness
  declares an exposed port, so existing installs see no change. ADR-012 is
  amended: a separate host is required before the default ever flips.
  The `/apps` relay also now respects backpressure for ping/pong frames.
- fix(deps): clear the Dependabot alerts on runtime dependencies (#628).
  `ws` 8.22.0 → 8.23.3 in the backend and the session host (automatic pong
  replies are now capped at 60 pending, so a peer that floods pings while
  not reading is cut off instead of exhausting memory, though the `/apps`
  relay forwards pings and pongs itself and is not covered, see #606; 8.23.2
  also fixes two further remote DoS advisories), `fastify` 5.12.5 → 5.12.10 (header-schema
  validation fixes, plus 5.12.9's fix for an authentication bypass through
  an early client disconnect during an async hook), `react-router` 7.18.4 →
  7.18.8 in both consoles (the two advisories only affect server rendering
  and Framework mode, which neither single-page console uses), and the
  indirect `fast-uri` 3.1.9 / 4.2.4, `semver` 7.8.6 and Vitest's own `vite`
  7.3.8. The session host reaches the sandboxes only with the next
  session-host image and pin. The remaining development-only alerts are
  recorded in #617: `vitest`, `@vitest/mocker` and `tinypool` need Vitest 4,
  `markdown-it` and `smol-toml` need markdownlint-cli2 0.24, and `katex`
  waits on an upstream package.
- feat(shared-providers): an administrator can restrict who may attach a shared provider — `everyone` or a list of users and groups (exact full-path group compare, same as agent shares); a `github-https` provider defaults to restricted to its creator; the backend enforces the rule on direct attaches and provisioning from an offering; already-attached agents keep their provider until they re-attach (#608). Migration 049 stores `{kind, users, groups}` in `shared_providers.access_rule` (default `everyone`, so existing rows keep working after the upgrade); the admin `POST` now accepts `accessRule` and a new `PATCH /api/admin/shared-providers/:providerName` changes it; both are audited as `shared-provider.create/update` (provider + kind only, never user lists). Documented in `api.md`.

- fix(auth): every refusal of the auth gate, `authenticate`, `requireAdmin`,
  the delegated-bearer and channel branches and the `/apps` handlers now
  returns the reply, so a refused request can never reach its handler if a
  response hook ever waits (#632; not exploitable before, a source guard
  test now fails on the unsafe form). A refused sign-in also clears an older
  session cookie, and a session cookie without groups answers 401 instead
  of 500.
- fix(auth): the console session cookie and the OAuth state cookie use the
  `__Host-` prefix (`__Host-aj_session`, `__Host-aj_oauth_state`) with
  `Path=/`, `Secure` and no `Domain` when the console is on https, so a
  sibling application on the same parent domain cannot plant them (#634).
  On plain http the plain names are kept (browsers reject `__Host-` without
  `Secure`). The `/apps` reverse proxy never forwards any of these cookies
  to an agent app and an app response cannot set them. Everyone must sign in
  again after the upgrade. Browser proof is OWED until the dev cluster is
  reachable.

- change(auth): an administrator never reads agent content (#581) — a
  non-owner administrator keeps every operating surface (start/stop/
  recreate, keep-running, config, credentials, policy, network decisions)
  and session metadata, while the two remaining content doors now refuse
  them like the session API already did: `POST …/term/ticket`, the
  `/term/:agentId` upgrade and `/apps/:agentId/*` (HTTP and websocket)
  answer `403 admin_metadata_only`; `GET …/save-points` joins them (its tags
  and file counts are content, narrowing the #381 metadata ruling). One predicate,
  `contentDeniedFor(role)`, spells the rule; the connection caps are
  unchanged — their admin-flag exemption now serves only an administrator
  who owns the agent (a non-owner admin is refused before the caps). The classic console and
  console-next stop offering Chat/Terminal/Open app to a non-owner admin
  (backend remains the gate). ADR-011 amendment 2026-12-09 records it;
  supersedes the #81 (#term) and #113 (`/apps`) admin clauses. Browser proof
  is OWED until the dev cluster is reachable.

### Fixed

- fix(backend): the chat start-timing line now carries the start→running
  split whenever the reconciler observes running at the connected tick —
  the reconciler's finish returns the `running_since` it wrote (`RETURNING`,
  no extra statement) instead of reading the pre-finish claim snapshot, so
  `startToRunningMs` stops disappearing when the observation and the hello
  share a tick (#603).

## [0.10.0] — 2026-12-09

### Added

- build(images): ocbox `1.19.3-50` and hmbox `0.19.0-53` rebuilt on session
  host `0.1.0-33` (#522) — the first host carrying #566's ended-turn
  permission guard (a permission decided after its turn ended no longer emits
  `status working`). The catalog rows pin the new digests. Smoke on the
  deployed console: ocbox terminal + chat PASS (2.79 s); hmbox terminal PASS;
  hmbox chat is blocked on this deployment by `LAUNCH_PROVIDER_HMBOX=''`
  (the M27 workaround — no `OPENAI_API_KEY` for a plain agent), OWED until
  the platform provider is re-enabled.

- feat(console-next): the second frontend (#522, M36/S25) — a React 19 +
  Vite workspace served beside the console at `/next/` (no PatternFly; the
  ADR-013 exemption is scoped to the workspace), two data themes with a
  mechanical token lint and contrast check, the persistent sidebar with the
  *By agent* / *Recent* grouping, chat on the live session API, a xterm 6
  terminal with its own palette, Files on `uploads/` and `outputs/`, a
  sandboxed HTML preview, the bundled examples gallery and the agent
  settings surface. The PatternFly-free client logic moved to
  `packages/client-logic` (both frontends import it; the classic chat and
  terminal UI are frozen at parity). The harness base image ships
  `/etc/tmux.conf` with `xterm*:RGB` for true colour; the chart gains the
  off-by-default `consoleNext.*` block (one static Deployment, one Service,
  one same-host `/next` Route) and
  `.github/workflows/console-next-image.yml` builds and verifies the static
  image. No backend or session-host change.
- feat(ompbox): ompbox is chat-declared (#387, M28 28.1d) — omp is its own
  ACP server, and the `ompbox-session` wrapper execs `omp --allow-home
  --model "aiand/$JUKEBOX_LLM_MODEL" acp` because a bare `omp acp` selects no
  model and answers `end_turn` with no frames. The image carries the shared
  digest-pinned session host (now `0.1.0-33`) and the entry-16 main wrapper,
  and the session host selects a new `OmpAdapter` for `ompbox` (the OpenCode
  dialect, no ACP `authenticate` — the only method is `agent`, "Use existing
  local credentials" — and no initial mode: `default` is "Standard ACP
  headless mode"). The catalog row declares
  `['/usr/local/bin/ompbox-session']` with `sessionResume: true`; the MaaS
  proxy now serves publisher-form model ids, so omp's discovered `aiand`
  catalog resolves the deployment model and turns complete (wire record
  the M28 387 wire capture (scratch), live rows on the 18.12.2-48 image). The egress
  allowlist is unchanged (`HARNESS_BINARIES.ompbox` lists `/usr/local/bin/omp`).
- fix(session-host): a present-but-null `rawOutput.error` is not a tool
  failure, and a harness may declare an initial ACP mode (#386) — qwen
  always carries `error` (`null` on success), which made successful shell
  tools render "Failed"; `QwenAdapter` now asks for `default` (Ask
  Permissions) via `session/set_mode` on new/warm/loaded sessions so the
  console receives approval requests instead of qwen's classifier
  auto-approving. Other harnesses are wire-identical.
- feat(qcbox): qcbox is chat-declared (#386, M28 28.1c) — Qwen Code 0.29.6
  is its own ACP server (`sessionCommand: ['qwen','--acp']`,
  `sessionResume: true`), the image carries session host `0.1.0-31`, and the
  catalog row pins `qcbox:0.29.6-46`. Wire record: the M28 386 capture (scratch);
  live rows on the deployed image.
- feat(ccbox): ccbox is chat-declared (#385, M28 28.1b) — the image carries
  the pinned Claude Code ACP adapter (`@zed-industries/claude-code-acp@0.16.2`
  at `/usr/local/lib/node_modules/@zed-industries`, npm registry SRI as
  provenance), the shared digest-pinned session host and the entry-16 main
  wrapper, and the session host selects a new `ClaudeCodeAdapter` for
  `ccbox` (no ACP `authenticate`: the adapter offers only `claude-login`).
  `CLAUDE_CODE_EXECUTABLE=/usr/local/bin/claude` pins the adapter's Agent SDK
  child to the image CLI: the SDK's bundled `cli.js` yields `system init` and
  then no turn under the MaaS proxy, while the CLI answers in seconds. The
  catalog row declares `['/usr/local/bin/claude-code-acp']` with
  `sessionResume: true`; the wire record is the M28 385 capture (scratch). The egress
  binaries are unchanged: the TLS client is the CLI, already listed.
- feat(qcbox): the qcbox image carries Qwen Code 0.29.6 (ACP-capable) and
  the shared digest-pinned session host plus the entry-16 main wrapper
  (#386, M28 28.1c). qwen is the ACP server itself (`qwen --acp`, checked at
  build time from the help text; no ACP session runs at build), so there is
  no separate adapter package to pin; the image copies the #352 host and
  verifies its published SHA-256. The session host selects a new
  `QwenAdapter` for `qcbox` (the OpenCode dialect unchanged, no ACP
  `authenticate` — the only method needs the `OPENAI_API_KEY` env pair the
  sandbox already carries — and the standard permission mapping stays). The
  catalog chat row and the live rows follow the image build. The egress
  allowlist is unchanged: `HARNESS_BINARIES.qcbox` already lists node
  (`/usr/bin/node-24`, `/usr/local/bin/node`) and
  `/usr/local/lib/node_modules/@qwen-code/**`, the whole TLS-client set the
  wire record needs.

- feat(credentials): short-lived GitHub App installation tokens (#389, M29 28.4)
  — a singleton token service in the platform namespace mints ≤1 h
  installation tokens from an App key mounted in one Kubernetes Secret,
  delivers them into one OpenShell provider (`createProvider`/`updateProvider`
  with per-credential expiry) and renews before expiry; no key or token in a
  sandbox, a log or the database; the sandbox holds only the provider
  placeholder; removing the connection ends access at the token's own expiry
  (≤1 h). Owner-gated live rows OWED.

- feat(cxbox): cxbox is chat-declared (#384, M28 28.1a) — the catalog row
  carries the pinned adapter image `0.163.0-44`, `interfaces: ['terminal',
  'chat']`, the `cxbox-session` wrapper as the session command and
  `sessionResume: true`. The wire record (permission `approved`/`allow_once`,
  `end_turn`/`cancelled`, `session/load` → modes/configOptions) is
  the M28 384 wire capture (scratch); live rows follow the deployed image.
- feat(cxbox): the session host supports a per-harness ACP `authenticate`
  step (#384, M28 28.1a) — after `initialize` and before any `session/new`
  the host sends the method the adapter declares and fails the open like an
  initialize failure when it is refused; the new cxbox adapter declares
  `codex-api-key` when the sandbox carries a `CODEX_API_KEY`. The cxbox
  image's `cxbox-session` wrapper writes the references-only
  `$HOME/.codex/config.toml` on first start (the same `model_provider=maas`
  wiring as the `codex()` term shim; `env_key = "CODEX_API_KEY"` names the
  variable, never a value), never overwrites an existing config, and fails
  loud (exit 78) when the model or base URL name is empty. The catalog chat
  row is unchanged: it still follows the live wire record.

- feat(cxbox): the cxbox image carries the pinned Codex ACP adapter (#384,
  M28 28.1a) — `@zed-industries/codex-acp@0.16.0` and its
  `codex-acp-linux-x64@0.16.0` platform package are installed globally at
  `/usr/local/lib/node_modules/@zed-industries` (the npm registry SRI is the
  provenance; the exact pins and the image digest are the control), and the
  image now also carries the shared digest-pinned session host and the
  entry-16 main wrapper like ocbox and hmbox. The cxbox egress binaries list
  gains `/usr/local/lib/node_modules/@zed-industries/**` — the adapter's
  Rust binary is the process that opens the TLS connection (the node shim
  only execs it, so node stays out) — in `HARNESS_BINARIES` and
  `profiles/cxbox-codex.yaml` together. The catalog chat declaration is
  unchanged: it follows the live ACP wire record, which still stops at the
  permission option ids.

- feat(chart): an opt-in pre-pull of the harness catalog pins (#509, M37) —
  `prepull.enabled=true` with `prepull.images` renders one DaemonSet
  `<release>-prepull` that caches every listed digest-pinned ref on every node
  (`imagePullPolicy: IfNotPresent`, one no-op initContainer per pin, and a
  hold container on the first pin; no volumes, no host namespaces, no
  privileges, no ServiceAccount token, all taints tolerated), so a pin change
  or a fresh node no longer pays the pull inside a user's start. Off by
  default, so the default render is unchanged; the six shipped pins and the
  owner-run steps are in `docs/architecture/deployment.md` § Pre-pulling the
  catalog pins, and the render fails on an empty list or an unpinned ref.

- feat(usage): admin usage metering (#388, M28 28.3; migration 045) — one
  `agent_usage_daily` rollup is fed by two counts-only feeds: a stored
  `usage` session event upserts it inside the event's own transaction
  (exactly-once on replay; attribution snapshotted from the agent and kept
  after deletion), and the MaaS translating proxy sniffs its already-relayed
  2xx responses (messages JSON/SSE, the responses translator's captured
  usage) into a bounded day/model aggregate flushed every 15 s and on
  shutdown to a new internal `POST /internal/usage/maas` (bearer file
  secret, idempotent on the batch id). New `GET /api/usage` (the caller's
  rows) and `GET /api/admin/usage` (administrator: user/agent/harness/
  model/day over at most 366 days) plus an Administration *Usage* panel
  with a client-side CSV export. Counts only — no prompt, answer, tool or
  file content; proxy counts are unattributed (D1); budgets/limits are out
  of scope. The internal ingest is a named ADR-015 audit exemption.

- feat(console): a connecting chat state between `running` and channel-ready
  (#508, M37) — the agent reads now carry the reconciler's resettable
  `channelState` (the five-word allow-list, `null` = an absence just began,
  projected on the list and the detail beside `errorCode`; no new endpoint,
  no client poll). The Chat tab derives starting / connecting / ready from
  `status` plus `channelState` and shows a `role="status"` skeleton in place
  of its start control until the channel is connected, so the S23 cold-start
  grace (~20 s) is visible instead of an offer to start.

- feat(channels): a Telegram notifications channel for an agent's owner
  (#390, M28 28.5; migration 046, ADR-019) — the owner mints a one-time
  code on the agent page and sends it to the bot in a direct message; the
  bot claims it with a service credential, the console shows the exact
  Telegram account and the owner confirms or denies, binding
  (telegram_user_id, user_sub, agent_id). Only `permission_requested` and
  `turn_finished` are posted — ids, the agent name and a console URL, never
  conversation content: the console writes a content-free projection in the
  same transaction as the event and the bot reads it from a reviewed
  service route (`Authorization: Jukebox-Channel`, a route-level allow-list
  flag matched by route identity — percent-encoded aliases included, HEAD
  refused — never admin). Off by default
  (`channels.telegram.enabled`, `mode: notifications` only); the bot is a
  second entrypoint of the console image, a singleton with no Service, no
  DB and no ServiceAccount token; both tokens live in one existing Secret.

- feat(scale): the console runs with more than one replica (#271, M28 28.2;
  migrations 042 and 043) — the last per-pod facts are shared: session events
  travel `LISTEN`/`NOTIFY` on `jukebox_session_events` (the ids and the pod
  id only; each other pod loads the row, a skipped seq is filled from the
  backlog, and every heartbeat compares the store's highest seq — a lost
  notice never skips an event); a command accepted on one pod announces
  `drain:<agentId>` so the pod holding the channel runs its ordered outbox
  walk (a 30 s outbox poll is the lost-notice safety net); the one one-way
  frame safe for every host generation (`revoked`) is written to
  `channel_frames` and drained in id order by the holding pod (one-hour TTL);
  a revocation announces `access:<agentId>`, every pod re-decides its own
  sockets and streams, and a 30 s poll over the locally attached agents
  bounds a lost notice; and the configuration/delete/credential/approval locks
  are PostgreSQL session advisory locks instead of per-process chains. #444's
  cross-replica backstop lands as `UNIQUE (agent_id, env_var)` on
  `agent_credentials` (the duplicate maps to the same typed 400). Remaining
  per-pod facts, documented in `deployment.md` § Console topology: the socket
  cap totals double with two replicas, a file transfer must start on the pod
  holding the channel, and the boot-time session-tier clear runs per pod. The
  chart's `replicaCount` still defaults to `1`.

- feat(offerings): a shared-provider registration carries logical binding
  names (#454, migration 041) — `shared_provider_bindings` maps each
  `bindingRef` to a registered provider instance (one name per registration
  is the minimum, several are allowed and a name is unique across the
  registry); provisioning and both setup resolvers resolve the logical name
  first and keep `provider_name` as the fallback only for a registration
  with no binding names (pre-041 rows), which are never backfilled. The admin POST accepts `bindingRefs` (409 `binding_ref_taken`
  on a duplicate) and every list response carries them; `api.md` and the
  ADR-017 §5 amendment record the mapping. The Telegram spike is S24 in the
  phase plan (S23 is the cold-start spike, #496).

- feat(credentials): link a relayed credential to an offering connection
  (#455, migration 040) — `agent_credentials.connection_id` records the
  declared user connection a credential satisfies, one credential per
  connection by a partial unique index, and the credential POST/list carry
  `connectionId`; the setup computation prefers the link and keeps the
  name-equals-connection-id convention for pre-040 rows, which are never
  backfilled. The setup page sends the link when it opens the credential
  form for a connection.

### Changed

- feat(session-host): the host warms one ACP session at the channel hello
  and the console's first session adopts it (#506, M37) — S23 measured
  7.033 s from the session row to `lifecycle started` on ocbox (harness
  spawn + ACP `initialize` + `session/new`), so the host now opens one empty
  ACP session when its hello goes out and the first `session_new` binds the
  ordinary `started` event to it instead of paying a second round trip.
  The session host is re-pinned to `0.1.0-30` and the harness images are
  rebuilt so the warm code reaches ocbox and hmbox. One
  attempt per host incarnation (a reconnect never retries), one synchronous
  claim (a second concurrent open gets its own session), and a failed
  warm-up is a code-only `acp_warm_failed` log: the console sees nothing and
  its open retries the normal path, so a broken harness start never blocks
  the channel. `install_skills` discards an unclaimed warm-up so a
  first-generation skills agent still starts its harness after its files
  land. No console, protocol, migration or chart change: an old console and
  an old image see today's behaviour exactly.

- feat(reconciler): a chat agent's session host starts with its sandbox
  instead of after a 20 s wait (#505, M37; migration 044) — the create spec
  of a chat-composed sandbox now carries the harness image's canonical main
  process (`/usr/local/bin/jukebox-session-host-main`, contract entry 16 in
  ocbox and hmbox), so a start or wake opens the channel within about a
  second of the container instead of spending the reconciler's grace plus
  an exec (S23 measured ≈20.5 s of the cold path). The console records what
  it composed in the new durable `agent_runtime.host_start` fact: an
  image-started fresh composition spends a 5 s settle and then one
  idempotent ensure as the fallback, while a dropped channel and every
  pre-#505 sandbox keep the 20 s grace unchanged. An image without the
  wrapper holds the sandbox and takes the existing exec path, so nothing
  breaks before the catalog pins move; sandboxes created before this change
  pick the image start up on their next recreate.
- change(reconciler): the transitional re-observation runs at 1 s instead of
  the tick-bounded 2 s/3 s pair (#507, M37) — the tick cadence and the
  pending interval are both 1 s (the pending interval is a deps seam now,
  like the other loop constants), so a sandbox's `running` is observed within
  ~1 s of ready instead of S23's measured 0–3 s. The claim still gates on
  `next_attempt_at` and the wake signal still coalesces, so the shorter
  cadence adds claim queries only; each due row is observed once, leases stay
  per agent, and no gateway watch is added (SDK 0.1.11 has none).

### Fixed

- fix(console-next): the terminal palette repaints and the preview says when
  external content is blocked (#522) — the live rows showed two defects in
  the second frontend. Switching **Terminal colours** updated the select and
  the surrounding surface while the xterm canvas stayed dark: a palette
  write repaints only new cells, so the engine now drops the WebGL texture
  atlas and refreshes the viewport in place (the emulator, scrollback and
  socket are still never recreated). The HTML preview never showed the
  "external content is blocked" notice: the sandbox shell filled the frame
  with `document.write`, which drops the window listeners registered before
  it, so its CSP listener never fired. The notice is now decided from the
  document source (an absolute `http(s)` reference cannot load under the
  frame's `default-src 'none'`), and the dead shell listener is gone.
- fix(session-host): a permission decided after its turn ended no longer
  claims a running turn (#522 live finding) — a harness can end its turn
  while a console permission request is still open (hermes does after its own
  wait). The decision then answered nobody, but the host still emitted
  `status working`, leaving both frontends showing a turn that would never
  end. The `working` status (decision and auto-timeout backstop) is now
  emitted only while the host holds an open turn.
- fix(reconciler): the idle sweep stops a past-due agent again (#510) — the
  guarded stop compared the raw microsecond `agent_status.last_activity_at`
  and `agent_runtime.running_since` columns against the sweep's
  millisecond-precision evidence, so a row whose value *was* the stamp read
  as "moved" on every sweep and the stop rolled back silently (`stopped 0`
  for hours, past-due agents holding their CPU requests). Both sides are now
  compared at the sweep's precision; a DB test reproduces a sub-millisecond
  evidence row and fails on the 0.9.0 code.
- fix(memory): a save-point push reaches the owner's git remote (#514) — the
  composed sandbox policy carried only the harness's egress binaries, while a
  `git push https://…` connects as git's separate HTTPS helper
  (`/usr/libexec/git-core/git-remote-http`, verified live in the supervisor's
  OCSF log). One rule is now composed for the remote's own host/port with the
  push executables (source `memory-remote`), at create/recreate and live on
  `PUT /memory-remote` so a running agent needs no recreate. Admission is
  still the administrator's ceiling (a blocked host composes no rule and the
  report says `blockedByAdmin`); nothing outside the named host/port widens.
- fix(offerings): a same-key retry never reports ready without its `hosts`
  entry or starts past an unresolved host/attach failure, and a lost attempt
  holder is never recorded as a `start_failed`/`hosts` failure on the
  takeover winner (#458) — the resumed-start decision now uses the resolved
  partial state, holder rejection is rethrown from the host/start steps, the
  holder is re-checked before clearing a recorded failure, and both setup
  surfaces have a sentinel test proving no credential value or placeholder
  is emitted.

## [0.9.0] — 2026-12-08

The M27 Everyone release. A person who is not a developer creates the
data-analysis agent from its offering file, drops a file into its chat and
gets a report with a chart back, never opening a terminal: the sixth harness
(Hermes, `hmbox`), Files over the agent's authenticated session channel, the
My agents home, git-backed save points with an archive and a remote definition,
exact-username sharing with display names, and the first non-coding offering.

**Gate (0.9.0 re-run, 2026-12-08, an independent verifier).** The M27 live
gate re-ran on the release tree (`dev` `91f3273d3`, console
`dev-91f3273@sha256:438fb015…`): rows 0, 1, 2, 3, 4, 7, 8, 10 **PASS**;
row 5 wake PASS, the idle→sleeping leg OWED (`idleStopMinutes: 120`);
row 6 OWED — a save-point push answers `502 {"code":"network"}` because the
bundled policy opens `curl`/`hermes` only for the remote host and denies
`git` (#514); every other save-point sub-check passes; row 9 PASS for four
of five harnesses (ompbox OWED on the namespace PVC quota, 34/34). M33's
old-way-agent row PASS (the console accepts a skills-free host with zero
install frames).

**Known limits in this release:** the save-point git push above (#514);
multi-replica is not supported (one console replica); the M29 live items
(#400 stable deploy, #402 the GitHub App, #405 the second-instance bring-up)
are OWED.

### Added

- feat(chat): redesign the chat surface — a fill-height two-pane layout,
  a compact session rail (a drawer below 60rem) with a per-row kebab and
  confirmation, role-aware message rows (agent full-width, user right bubble),
  a capped transcript measure and a pinned composer, inline tool rows, and a
  Files drawer; the transcript also folds harness reasoning (`kind:
  'thinking'`) into the same compact, collapsed row shape. The session host
  maps ACP `agent_thought_chunk` to an additive `kind: 'thinking'` message;
  older consoles render it as ordinary agent text. The chat now fills the
  remaining viewport instead of a fixed `70vh` pane.

- feat(m27): publish the first non-coding example offering, a data-analysis
  assistant on Hermes (`#382`, M27) — `examples/offerings/data-analysis/`
  (chat-only, no network opening, one organization model binding
  `org-model-default`) with two commit-pinned skills (CSV/XLSX profiling and
  a self-contained HTML report with a matplotlib chart); the hmbox image
  gains a pinned pandas/matplotlib/openpyxl venv
  (`/usr/local/bin/data-python`); the document is validated and provisioned
  through `POST /api/agents/from-offering` in tests.

- feat(m27): add save points, the memory remote and memory archives
  (`#381`, M27) — hmbox's `$HERMES_HOME` is one git repository that the
  session host commits after each changing turn; the console lists, reverts
  (history kept), tags and pushes it to a plain git remote, and exports or
  imports the directory as a validated tar (regular files/directories only,
  size cap both ways). Six owner-only/read-matrix routes, the
  `agent_memory_remote` row and four audit events; a push credential is
  relayed once and never stored.

- feat(m27): share an agent by exact Keycloak username and show names
  for owners and share principals (`#135`, M27) — an owner/admin
  `GET /api/agents/:id/user-lookup?username=` (exact, case-sensitive,
  10/min, no listing; zero or multiple matches answer one 404
  `user_not_found`), `ownerName` on agent summaries and `principalName`
  on user shares resolved in one batch per response for principals the
  caller can already read (never a group, never a per-UUID endpoint), and
  a Sharing tab that accepts a username or a sub and explains the
  never-signed-in case.

- feat(m27): add the Hermes harness (`hmbox`, #378, M27) — a new
  repository-built image (`images/hmbox`) with `hermes-agent[acp]==0.19.0`
  in a Python 3.12 venv and the session host, a templated
  `$HERMES_HOME/config.yaml` under `/sandbox/home/.hermes` that references
  `${OPENAI_BASE_URL}`/`${OPENAI_MODEL}`/`${OPENAI_API_KEY}` (no credential
  value on disk), the `hmbox` catalog/provider/presence/terminal tables,
  and a session-host ACP adapter that offers only allow once, allow for this
  session and deny, never a permanent allow. The messaging gateway and cron
  scheduler are not started.

- feat(m27): upload and download files through the session channel
  (#379, M27) — the chat gains a Files panel: a file dropped there is streamed
  over the agent's authenticated session channel (never the gRPC exec stream)
  into the agent home's `uploads/` in 128 KiB chunks, staged beside the target,
  SHA-256 verified and renamed atomically, and the agent is told about it with
  one fixed notification message; an agent's products in `outputs/` download
  as `Content-Disposition: attachment` with a generic content type, so an
  agent-authored HTML file is never rendered on the console origin. Path
  confinement is enforced in the session host (`realpath`, symlinks followed,
  anything outside the agent home refused) and validated again in the console;
  one transfer at a time per agent, downloads keep four unacked chunks
  (backpressure) and the console never holds a whole file. The new
  `SESSION_FILES_MAX_BYTES` (100 MiB), `SESSION_FILES_MAX_PER_REQUEST` (20) and
  `SESSION_FILES_RATE_PER_MINUTE` (60) deployment settings bound a transfer
  with `413`/`429`, and every committed upload writes one `file.upload` audit
  line carrying sizes and counts only — never the file name.

- feat(m27): the Agents home and the Record Store create action (#380, M27) —
  the Agents page is now a home for people who are not developers: cards
  grouped as *Mine* / *Shared with me* (admins also see *Other users'
  agents*) show the offering's recorded name and role (harness and
  description fallbacks for rows created before the labels), a
  presence-first status (Working / Needs you / Done / Error / Idle, or the
  pod phase when no live presence is fresh) and last activity, and their
  primary *Open* leads to the agent's primary interface — the chat or
  terminal page, or the server-computed proxied app path for a running
  web-declared agent. A secondary actions menu offers Start/Stop, Share,
  Configure (`?tab=` deep links; Sharing falls back to Terminal for a
  caller who cannot manage the agent) and Delete. Administrators keep
  today's dense card view as an *All agents* option and default to it (the
  owner filter lives there; switching to Home clears it). When the new
  non-secret `console.recordStoreUrl` (`RECORD_STORE_URL`, validated as an
  absolute https URL — http on loopback only — with no credentials, query
  or fragment, and served publicly by `GET /api/auth/info` only when set)
  the header and empty state offer a primary *New agent* link to the Record
  Store in a new tab, with *Create manually* and *Create from file* beside
  it; unset, exactly today's manual create stays. The offering labels are
  recorded at provisioning in migration `037`
  (`offering_name`/`offering_role`, a pair CHECK that rejects half-filled
  labels and labels without an offering; pre-037 rows legitimately carry
  none and are never backfilled). The list route now carries
  `primaryInterface` and, only for a web primary, the `appPath`.

- feat(offerings): a ceiling-refused network opening is actionable on the
  setup page (#456) — the `network-opening` entry names the host, explains
  that the gateway turns the agent's first attempt into a network request,
  and offers *Open network requests* to the agent's Configuration tab. The
  console still cannot create a gateway draft chunk (the SDK has no create
  RPC; `ApproveDraftChunkRequest` carries no rule payload), and a host the
  administrator's policy blocks needs an administrator — approval never
  overrides the ceiling.

- docs(spike): S23 cold-start latency measured on `aj-dev` (#496, M35) —
  warm/wake timelines for ocbox and hmbox (start → running 7.1–13.9 s, the
  reconciler's 20 s channel grace 61–75 % of running → channel, host boot
  0.26–0.50 s, ACP initialise 7.0 s, first answer 3.3 s), per-candidate
  adopt/reject/needs-upstream verdicts, a wake → chat-ready budget (p50 8 s,
  worst 12 s with the adopted changes) and follow-ups #505–#510. Cold-image
  rows are OWED (no uncached pin; no eviction path).

- feat(orchestra): the seats' model-profile contract and the implementer's
  model rule (#404, M29 29.6) — the pilot and `worker/strong` run the
  standard launch profile, `worker/omp-1…3` the free one; the loop starts
  every session with `--config <seat overlay>` and the profiles stay
  outside the repository (which is profile-agnostic and gated against
  model ids). An implementer never edits its model configuration to
  recover from a model error: it stops and reports. The read-only provider
  configuration is recorded as OWED (sandbox-image policy, owner/infra).

- feat(orchestra): distributed mode for the milestone skills and rules
  (#403, M29 29.5) — `implement-milestone` gains the pilot's distributed
  mode (tracking-issue state, labels, per-wave number reservations,
  review-and-merge over GitHub) and `implement` gains the orchestrated
  implementer mode. New `scripts/orchestra/worker-loop.sh` (the seat's next
  issue + one fresh `omp -p` session per issue, the pilot's change-polling
  wake, and the development namespace's cluster-lock Lease),
  `docs/development/coding-orchestra.md`, and `.omp/RULES.md` § The coding
  orchestra (implementers push/PR without asking; the pilot merges into
  `milestone/*` and deploys to the development namespace). The tool guard
  gains the pilot-seat exception (dev namespace only, gate-prefixed
  agents only, evaluated per simple command, with `oc` treated like
  `kubectl`, and revoked by a `--context`/`--kubeconfig` redirection).

- feat(volumes): agent home volumes on single-attach storage (#401, M29
  29.3) — the claim's access mode is a setting (`agentVolumes.accessMode` /
  `AGENT_VOLUME_ACCESS_MODE`, default `ReadWriteOnce`) and the class's
  binding mode is too (`agentVolumes.bindingMode` /
  `AGENT_VOLUME_BINDING_MODE`; the console's namespaced Role cannot read
  StorageClass). With `WaitForFirstConsumer` the create no longer waits for
  `Bound` before the sandbox exists: it answers with the claim Pending and
  the first start waits after the sandbox is created, recording the named
  `volume_provision_failed` state on a timeout and leaving the sandbox for a
  Recreate (the pinned gateway deletes by name only), so a pod that cannot
  schedule for the volume is never a silent pending.
  The create leg also waits (bounded by `agentRuntime.deleteTimeoutMs`) while
  the gateway reports the previous sandbox's workload Pod still holds the
  volume, so a single-attach claim is never mounted by two pods. The
  reconciler's lease envelope prices both new waits. dev-install gains
  `AGENT_VOLUME_STORAGE_CLASS`/`AGENT_VOLUME_ACCESS_MODE`/
  `AGENT_VOLUME_BINDING_MODE`, makes `STORAGE_CLASS_RWX` optional, keeps the
  development instance's shared pairing by default and points the stable
  example at single-attach storage; `docs/architecture/deployment.md` §
  Storage classes describes both class types and that shared volumes still
  need shared storage. **Live rows OWED** (owner-run deploy): create, stop,
  start, recreate and delete on the dev cluster's default
  `WaitForFirstConsumer` class, and an agent created before this change
  still starting.

- spike(s22): record the 0.1.11 short-lived-credential surface (#399, M29) —
  the CLI lists `github-app-installation` refresh and `provider update`, and
  the pinned SDK exposes `configureProviderRefresh`/`getProviderRefreshStatus`
  (enum value 7), so the console can configure and monitor refresh without a
  CLI step; a live read-only probe with the console's service credential
  listed nine static providers and no refresh metadata, and the renewal rows
  are owner-gated on a throwaway GitHub App key.

- feat(dev-install): a second, independent instance on one cluster (#400,
  M29 29.2) — `CLIENT_ID_SUFFIX` scopes the console/console-web/gateway
  OIDC clients (and their audience mapper) to the instance, so a stable
  instance shares the realm, the controller and the cluster without
  reconciling the development instance's clients; `params.stable.env.example`
  documents the second params file, `stable-commands.sh` prints the
  owner-run install steps (no `controller`, digest-pinned image required)
  and `check-stable.sh` runs the recipe's verify against it;
  `docs/architecture/deployment.md` § Two instances on one cluster records
  what is shared and what each instance owns.

### Fixed

- fix(ci): the backend database integration suites run serially (#487) —
  they share one CI postgres; the migration advisory lock and the
  schema-wide `information_schema` counts raced under parallel test files,
  failing unrelated tests at random. The integration files now run in a
  second vitest invocation with `--no-file-parallelism`; unit files keep
  their parallel run. (Dev also scopes the counts and tolerates a concurrent
  lock — `115a86a0a` — so the two together remove the flake.)

- fix(sessions): close the claimed-stop/wake interleavings (#462, M26) — a
  durable `agent_runtime.stop_intent` token is written under the agents row
  lock before `stopSandbox` and read as `stopping` by the message accept's
  locked projection, so a wake that lands after the stop's pre-dispatch check
  can no longer flush a prompt into the host being cut; the token is cleared
  by its claim's finish (or by the next claim after a crash) and a failed
  observation on a stop claim drains the queued prompt instead of stranding
  its 202 (migration `036`; ADR-018 amendment).

- fix(frontend): a Retry or message response that settles after its session
  was deleted no longer restores the wake banner in another conversation
  (#461, M26).

- fix(dev-install): a failed latest Helm revision is never reported as
  `unchanged` (#323, M29 29.8) — `helm_converge` reads `helm status -o json`,
  compares the **deployed** revision's values (`--revision <n>`) and its
  chart, and falls through to the converge when the latest revision is not
  deployed; a new shell case drives the failed-then-retried history.

- fix(session): file transfers no longer report a flushed frame as failed
  (#488) — the channel registry and the session host resolved a `ws` write
  callback with `err === undefined`, but Node reports success as `null`; on a
  healthy channel every `file_list`/`file_put_begin`/`file_chunk` send
  therefore resolved false. The routes answered `502 file_transfer_failed`
  while the host had in fact received the frame, and the host's answer then
  hit the console's file branch with no pending request and closed the whole
  channel with `4410 unexpected_frame` — taking the chat, the terminal
  session tier and every file route down while the agent still reported
  running. Both predicates now accept `null` as success; a genuinely refused
  send keeps its pending answer for a one-second grace (the frame may have
  flushed), a stale host file frame is consumed and logged as
  `file_frame_stale` (type only) instead of closing the channel, and the
  close line names the offending frame type.

- fix(images): rebuild `ocbox` and `hmbox` on the current CentOS Stream 10
  base (#488) — the 2026-12-01 base digest was garbage collected when the
  `stream10` tag moved on 2026-12-08 (an authenticated manifest fetch
  answers 404) and every harness-images build failed at the base job. The
  base is re-pinned to `fa5985a9…` (amd64 member `c6855b54…`), the session
  host to `0.1.0-28` (the #488 null-success predicate), and the catalog plus
  the data-analysis offering to `ocbox 1.19.3-37@sha256:9340b337…` and
  `hmbox 0.19.0-38@sha256:de70c3c2…`.

- fix(offerings): record the intended agent id before the agent insert
  (#457) — `POST /api/agents/from-offering` writes the fenced
  `intended_agent_id` first and creates the row with that id, so a process
  exit between the two writes leaves no orphan and the same idempotency key
  resumes on the same agent instead of answering `409 agent_name_taken` for
  its own row.

## [0.8.1] — 2026-12-07

Offering skills, the first task and the setup page, delivered through the
session layer: a sandbox installs an agent's recorded offering skills over
its authenticated channel before the first prompt runs, the provisioning
first task opens a chat exactly once, and the console's setup page closes
each remaining gap.

### Added

- feat(m33): deliver the first task after the skills and add the setup page
  (#369, M33) — the `firstTask` of a provisioning request is now stored once
  in `first_tasks` (`033-first-tasks.sql`; the text never enters the agents
  row, a log or an audit line) and delivered after the same confirmation gate
  as the offering skills: one transaction creates the session, appends the
  owner's user `message` event, enqueues `session_new` and then its `prompt`
  and flips the delivered marker, so a reconnect or a concurrent confirmation
  never delivers it twice and a failed transaction leaves it for the next
  confirmation. Delivery waits for the agent's full setup status (skills
  confirmed AND no missing entry) and is attempted at the channel
  confirmation, a successful manual start and the credential save; a manual
  start of an incomplete setup is refused with a typed 409 `setup_incomplete`
  listing the missing kinds/names. The SPA gains `/agents/:id/setup`: it
  lists every required connection by state (a satisfied one — attached
  organization or saved credential — renders read-only Ready; refreshing
  itself while a skill installation is pending) and the remaining issues by
  kind, adds a user connection's credential through
  the existing `POST /api/agents/:id/credentials` form with the connection id
  as its prefilled read-only name (the value is never echoed), and offers
  "Start and open chat" (cap-aware, and enabled to retry a typed start
  failure; a refused start shows the server's copy) or "Finish later" for a
  stopped agent (the agent page carries a "Complete setup" action while the
  status reports missing entries). The first task is delivered only from the
  channel's executable welcome, or by a readiness retry when the setup
  becomes ready while a live executable host is connected (the retry also
  dispatches the two committed commands on that socket in order) — a start
  that never becomes ready or is cap-refused leaves it undelivered with no
  marker;
  the pending page refreshes a bounded number of times with a stable ready
  view, and a credential named after a declared connection id (which may end
  in `-`) is accepted. The delivered row records its originating session
  (`first_tasks.session_id`, migration `033`); the retention sweep and the
  owner's immediate session delete clear the archived text only for THAT
  session's content (migration `032`; the row and its delivered marker stay,
  `content_deleted` records the wipe) and both take the session row first so
  a concurrent erasure cannot deadlock; a visit from a link survives the
  OAuth round trip (the remembered internal path is restored at `/`).
- feat(m33): a reference offering client, a console create-from-file action
  and a provisioning guide (#370, M33) — `scripts/offering-client/create.mjs`
  sends an offering document (YAML or JSON, capped locally at the console's
  default 256 KiB) with a name and an idempotency key, prints the agent id,
  its offering identity and the setup list, reads the setup status with
  `--status`, and exits non-zero with the server's error code; it takes the
  delegated token from an environment variable or a file and never prints,
  writes or logs it. The clients page gains "Create from file": pick a YAML or
  JSON offering, see a JSON-only summary (id, name, version, harness, image
  registry, interfaces, required connections, network openings; YAML shows the
  name and size and leaves the detail to the server), name the agent,
  optionally give a first task and create it. The idempotency key is minted
  for one exact submission (document, name, first task) and reused only by an
  identical retry; editing any hashed field rotates it, a 422 lists every
  refused rule name, and success opens the new agent. `docs/architecture/provisioning-guide.md`
  documents both request forms, the rules and their error codes, the
  idempotency key, the setup status and auto-start, the delegated identity
  (the S20 exchange; the owner is the token's `sub`; never an administrator)
  and what a client must never do.
- feat(m33): deliver offering skills before the harness starts (#368, M33) —
  an agent that records `skill_revisions` now has every pinned skill
  directory installed before its first prompt is released. The console
  fetches ONE pinned-commit tarball per skill (`codeload.github.com`, the
  owner's Q4 decision) and extracts only the directory with a ustar parser
  over `node:zlib` that honours pax extended-header paths, refuses
  links/unknown entry types and unsafe paths, requires a root `SKILL.md`
  (modes normalized to 0644; content never logged), enforces the operator
  bounds per skill (5 MB / 200 files / depth 8) and per offering (20 skills
  / 25 MB) as typed errors, and caches by repository, revision and
  directory. A live channel is not executable until every skill confirms:
  the session service queues prompts and `session_new` in the outbox, and
  the host's per-chunk install ACKs (`<uuid>:<sequence>`) never reach the
  UUID-only outbox. The session host assembles each
  `install_skills` delivery atomically under the adapter's skill directory
  (`$HOME/.config/opencode/skills/<id>/`), read-only and separate from
  agent-written skills, and answers `skill_installed`; the console's
  effective per-skill bounds ride the first frame and the host enforces them
  under a compiled 64 MB / 1000 files / depth-32 ceiling, naming the bound it
  refused. Each skill is published as `<skillDir>/<id>` — a symlink swapped
  by one rename(2) into a versioned read-only directory, so a pin change
  converges on the volume that survives recreate while the discovery path is
  present at every instant; staging is checked on real paths, the skill
  directory must resolve inside the agent home, every managed path is
  `lstat`ed (a foreign symlink is refused, nothing is chmod'd through a
  link), a version leaf is replaced only when it carries the installer's own
  marker matching its leaf's own 40-hex name (an ordinary file, unmarked
  directory or marker naming another revision is refused untouched and never
  cleaned via a path rebuilt from the pin), the real-root check precedes a
  same-revision no-op, and only a parseable 40-hex marker revision is
  trusted. The session
  channel protocol is version 2 for a skills agent, and a version-1 host is
  refused at hello with `skill_install_unsupported`. A start reports
  `starting`, never `running`, until the `agent_skill_installs` row for the
  current generation exists; its clear is a conditional UPDATE that can never
  remove a typed skill failure (only the channel's confirmation does), the
  same-key provision retry reports the pending skills in the setup instead of
  ready (each distinct setup entry appears once), and the frame guards
  require string ids/revisions. A
  confirmation is recorded per (agent, generation, skill) in
  `032-agent-skill-installs.sql`, so a reconnect at the same generation does
  not reinstall. The new
  `install_skills` command and `skill_installed` result ride the existing
  session channel in frames under the 256 KiB cap. Any fetch or install
  failure — or an adapter/host without skill support — fails the start with
  `skill_install_failed` / `skill_install_unsupported`, records it on the
  setup status and releases no prompt, with no fallback to another revision.
  New chart settings `offerings.skills.{maxBytesPerSkill,maxFilesPerSkill,
  maxDepthPerSkill,maxSkills,maxBytesTotal}` render
  `OFFERING_SKILL_{MAX_BYTES,MAX_FILES,MAX_DEPTH}` and
  `OFFERING_SKILLS_{MAX,MAX_BYTES}`.
- feat(m25): provision agents from offering documents (#367, M25) — `POST
  /api/agents/from-offering` creates an agent from a Record Store v0.2
  offering (the document itself, or a reference to an approved repository at
  a full commit), validates it against the deployment (enabled harness,
  approved digest-pinned image, supported interface, policy baseline,
  resolvable required bindings and task inputs with defaults applied),
  records the release and the connection declarations on the agent, attaches
  the offering's shared providers through the same #342 attach guard as the
  shared-providers PUT, writes its allowed hosts under the admin ceiling
  (a refused host is never granted) and starts the agent when no required
  connection is missing. Requests are idempotent per owner and key: the
  request hash excludes the key, a replay returns the recorded agent with
  200, a different body under the same key is 409 `idempotency_conflict`,
  and a crash after the ledger insert resumes on the same agent (re-applying
  its hosts and starting it when its setup is complete); a concurrent
  duplicate of the same key never creates a second agent or rolls back the
  winner's — it returns the winner's agent or 409
  `provisioning_in_progress`; a pending row carries a heartbeat and a retry
  may take over a crashed winner once the lease (3x the poll window) expired,
  with a per-step heartbeat during long binds and a `holder` fencing token so
  a stalled attempt can never publish or delete over the takeover, while a
  fresh pending stays in-progress and cross-key name reuse answers
  `agent_name_taken`; a post-commit provider attach or runtime start failure
  keeps the agent published with names-only `provider`/`binding` or `start`
  setup entries and the same key resumes that step (including a `hosts`
  entry for a failed host write; its resumed write starts the agent and keeps
  the re-derived `network-opening` marker), every mutating step re-verifies
  the attempt holder, a rollback is claimed by a holder CAS that keeps the
  row/hash before any delete (a lost lease never removes a takeover's agent;
  a different body on the same key still conflicts during cleanup), adoption
  uses the row's recorded intended agent id rather than a name lookup, and a
  running-cap or credential-auto-start failure keeps `created` with a `start`
  setup entry; the winner publishes the agent id together with
  `created` only after every durable step and the start attempt (a duplicate
  never sees a half-provisioned agent, and a completed replay is a pure
  read); the ledger's `pending|created|failed` state
  makes a deleted agent's key answer `provisioning_agent_deleted` and lets
  one retry take over a failed pre-create attempt. The auto-start runs the
  start route's `checkRunningCap` (cap → that route's 409, agent created and
  stopped) and records a runtime start failure as a `start` setup entry;
  offering hosts the admin ceiling refused are recorded on the agent and
  reported as `network-opening` setup entries — never composed, never
  silently dropped. Migration
  `027-provision-requests.sql` adds the ledger and the
  `agents.offering_connections` column; `GET /api/agents/:id/setup` reports
  the missing setup entries by id, name and binding ref only. Both routes
  join the delegated-bearer allow-list; `agent.provision` is the new audit
  event (names, ids and outcome only).

- feat(offerings): resolve and validate offering documents (#365, M25) — the
  console validates a Record Store v0.2 offering definition itself, whether
  the caller supplies the document or a reference to one in an approved
  repository at a full 40-character commit. The vendored schemas
  (`agent`, `catalog` and the two provisioning schemas) are loaded and
  compiled at boot and paired with the contract's cross-field rules, so a
  branch or tag pin, an escaping path, an unknown `apiVersion`, an example
  catalogue, duplicate ids, a broken task-input schema (including a `pattern`
  outside a backtracking-free, alternation-free, choice-point-bounded subset,
  refused before it is compiled or run; an unknown YAML tag is refused
  silently, without its text reaching a log or a response; embedded schemas
  compile on a per-document validator so the shared cache cannot grow),
  a dropped organization `bindingRef` or a policy baseline outside the
  contract is refused with named rules rather than trusted. A reference is
  fetched only from the approved source list (`offerings.sources`), only over
  HTTPS to a fixed raw host, with a size cap, an inactivity timeout and a
  wall-clock deadline, no redirects, at most four concurrent fetches and a
  repository+commit+path cache bounded by entries and total bytes; a private
  source's token is read from a mounted-Secret PATH (0400) and scrubbed from
  logs. Refusals carry the shared
  offering error codes (`source_not_approved`, `offering_not_found`,
  `offering_invalid`, `offering_unsupported`, `offering_source_unavailable`)
  and never an upstream response body. The trusted discovery location is
  platform configuration (`offerings.discovery`); M25 reads no catalogue and
  adds no console egress restriction. No route yet: the module is the surface
  #366/#367 call.

- feat(offerings): record release provenance and pin the runtime (#366, M25) —
  an agent created from an offering records that release on its row (migration
  `025-agent-offering.sql`: identity, version, verified or unverified source,
  the digest-pinned image, CPU/memory and volume size, the interface, the
  declared policy baseline and the skill revisions) and every start and
  recreate creates its sandbox with the RECORDED image and resources, so a
  harness catalog row that later moved on never substitutes another release.
  The offered image must stay a registry-qualified digest pin on
  `offerings.approvedRegistries` (default the shipped registry), and the
  offering's policy baseline is a checked declaration, never a replacement:
  it must keep every mandatory grant of the platform composer, add no
  read-write path, keep `landlock.compatibility: hard_requirement` and carry
  no network policies, or the create is refused `offering_unsupported`. A
  `web` offering's exposed service and port come from its recorded interface
  (proxy and app link included). Agents created the old way carry seven NULLs
  and compose byte-identically to before.

- feat(auth): delegated bearer authentication (#364, M25) — a trusted
  client (the realm's `record-store-artie` test client; #370's reference
  client is the first real one) may call a fixed, reviewed route list
  (`GET /api/agents`, `GET /api/agents/:id`, `POST /api/agents/:id/start`)
  with a Keycloak access token on a signed-in user's behalf. The token must
  verify against the realm JWKS with the configured issuer, carry EXACTLY
  the `agents-jukebox-api` audience (the fallback login token's extra
  `account` audience is refused), name an allowed `azp`, and be unexpired;
  the subject is `sub` (a body naming an `owner`/`ownerSub` is refused 400
  `owner_not_allowed`), the `users` row is upserted, every audit line
  carries the calling client as `via`, and a delegated caller is never an
  administrator even with the admin group. Off-list routes answer 403
  `route_not_delegable`; cookie callers are unchanged and the bearer path
  is off unless `AUTH_DELEGATED_AUDIENCE` and `AUTH_DELEGATED_CLIENTS` are
  both set. The realm template and `install.sh realm` gain the two
  delegated clients and the audience client scope (reconciled per resource
  before the clients), with the chart values and docs updated.

- docs(m25): ADR-017 and the M25 documentation (#417, M25) — the decision
  record for provisioning from offerings and delegated identity
  (`docs/architecture/adrs/ADR-017-offerings-and-delegated-identity.md`):
  the bearer path and its reviewed route allow-list, why a bearer caller
  is never an administrator, offering sources and console-side validation,
  the release recorded on the agent, the strict policy-baseline rule, the
  idempotency ledger and the binding mapping. ADR-010 gains the recorded
  release amendment and ADR-011 the delegated bearer amendment, both
  pointing at ADR-017; the API's delegated-route table, the AGENTS.md ADR
  index and invariant 4 (the bearer credential) follow, and
  `docs/development/m25-gate.md` is the M25 live-gate runbook (realm step,
  egress preflight, the five rows and five negatives, cleanup).
- feat(sessions): continue an agent's conversation after a stop (#376, M26) —
  on a fresh session channel the console asks the session host to load the
  agent's most recently active session with its stored harness session id
  when the harness catalog declares `sessionResume`; the queued prompts wait
  for the load. When the catalog declines it, the adapter cannot load, or the
  harness no longer knows the session, the host starts a new harness session,
  stores its id, and emits `lifecycle: started` with `continuesFrom`; the chat
  renders that as a divider (“The agent was restarted here and may not
  remember the conversation above”) with the earlier conversation still
  displayed. A reconnect of a live host reloads nothing, and stored history is
  never replayed as prompts.

- docs(m26): the declarative lifecycle as shipped (#377, M26) — the
  architecture overview now describes the desired-state reconciler and its
  PostgreSQL lease, the upgrade seed, the supervised session host, the idle
  sweep and its `actor: 'system'` audit line, and the connect-time session
  resume with its restart marker; the API reference documents the durable
  status projection, `errorCode`, the wake 202 and its cap 409, the
  keep-running switch and the idle fields, and the `continuesFrom` resume
  contract; the deployment guide gains the reconciler/lease derivation, the
  idle periods, the hold and keep-running cap, the resume gate bound, and
  the session-host → ocbox → catalog → console image chain the live gate
  needs; `lessons.md` records the M26 code-verified facts and the live gate
  still owed; `agent-profile.md` and `apps/backend/AGENTS.md` carry the new
  module and hard triggers.

### Changed

- feat(lifecycle): declarative desired state and a PostgreSQL-leased
  reconciler (#372, M26) — start/stop/recreate now write the agent's desired
  state (`agents.desired_state`) and answer `200` with the durable projection
  (`starting`/`stopping`/`error` from desired vs observed); one console loop
  claims due `agent_runtime` rows with `FOR UPDATE SKIP LOCKED` + a time
  lease derived at boot above the full supported step envelope — both delete
  legs, the create chain with its bump-once retries, the chat-provider
  rotation, the paginated profile read, the awaited ConfigMap read and the
  database statement/query/pool deadlines — so a failed heartbeat cannot let
  a second replica claim a step still inside its own deadlines (a heartbeat
  extends the lease only for pathological scheduling), observes the sandbox
  and runs one existing gateway step toward the intent, retrying with an
  8-attempt bound (an exponential 2 s → 128 s across attempts 1–7, then
  hourly) and a code-only `last_error`. The upgrade
  seed sweeps the gateway on every tick until its durable completion marker
  is set, inserting a runtime row for every legacy agent that still lacks
  one — so an upgrade neither starts nor stops anything, even when the first
  sweep fails. Delete stays synchronous and clears/restores the runtime row
  inside its locked span; configuration writes keep the per-agent lock. The
  gateway request-id recipes are unchanged (ADR-009), and the lifecycle
  routes audit their one committed intent while the reconciler emits nothing
  (ADR-018, ADR-015 amendment). The database statement/query timers are the
  pool's EFFECTIVE deadlines (a URL's `statement_timeout`/`query_timeout`
  parameters are dropped so pg cannot override them), the awaited ConfigMap
  read is a wall-clock bound rather than socket inactivity, and the running
  cap counts an observed `running`/`starting` sandbox even when the display
  projects `error` (#373's `session_channel_unavailable`), so a display
  error never releases a physical slot.
- feat(lifecycle): supervised session-host start (#373, M26) — the session
  host now starts from the reconciler instead of the create path: the
  create/recreate step records the composition it actually composed in the
  durable `agent_runtime.chat_composed` marker (true for a chat-composed
  sandbox, false for a terminal-only or unknown one) beside the resettable
  supervision phase, and supervision decides from that record, never from
  the live catalog row — an admin enabling Chat later applies to the next
  create/recreate, and a terminal-only sandbox is never executed even when
  the catalog now says chat. A replacement is marked fail-closed before its
  gateway create and records what it composed in the same statement as its
  runtime status, so a record that did not commit can only under-claim chat.
  Every absence on a chat-composed sandbox — a fresh create/recreate, a
  lifecycle intent, a dropped channel — first spends one 20 s grace (the
  host's own ≤15 s reconnect backoff), then gets one bounded 5 s
  `has-session || new-session` exec, rechecked every 10 s. Lifecycle
  intents reset the phase only, never the composition, so a Start on an
  existing chat sandbox whose host is gone resumes supervision instead
  of projecting `running` with no host. A connected channel is proof and
  executes nothing: the pre-exec check is re-sampled after the lease
  renewal, so a hello landing during that await skips the exec and its
  attempt charge, a Start that commits during that renewal is requeued for
  its fresh grace instead of exec'ing, and a healthy sandbox is never
  touched. Ensures share the lifecycle 8-attempt budget: at the bound the
  server-side `last_error = session_channel_unavailable` makes the agent
  project `error` and surfaces as the `errorCode` on the agent read wire
  (codes only), where the UI shows the "try Recreate" remedy, while
  observation-only rechecks let a late-connecting host heal. A row without a
  recorded chat composition (a restore, a refused create, or a seeded
  legacy row whose catalog declaration is missing, disabled or
  terminal-only) is never executed — fail-closed until the next accepted
  create/recreate records one. The upgrade seed derives a legacy row's
  composition once from its harness catalog declaration (the sandbox was
  built under that row); a later catalog edit applies only to the next
  create/recreate. A slow cold pull burns no attempt because
  the loop's observation is the only readiness signal — the old 30 s poll
  and its stranded host are gone.
  Migration 028 adds the `chat_composed` marker and the per-row
  `intent_version` counter, so a stale finish can no longer undo a
  same-state Start's budget/phase/due reset.

- feat(chat): wake a stopped agent from a message or by opening its chat
  (#375, M26) — a message to an agent whose durable projection is `off`,
  `error` or `stopping` is stored with its `prompt` outbox row, the running
  intent is written through an idempotent wake (one intent per burst), and the
  route answers `202 { sessionId, seq, agentStatus: 'starting',
  wakeTimeoutMs }`; delivery rides the existing outbox flush when the channel
  connects. The agent-owner running cap is checked first: over it the message
  is kept and queued (undelivered), the answer is `409 running_limit_reached`,
  and nothing is woken. Opening the Chat tab on a stopped agent calls the
  existing start route once, without a new endpoint. The chat shows the waking
  state until the first agent event, the projected error, or the deploy-time
  wait (`SESSION_WAKE_TIMEOUT_S`, new chart key, default 300 s), with a Retry
  that starts the agent rather than re-sending the queued message. Cancel
  keeps `agent_not_running`; the message route no longer returns it, and no
  `setup_incomplete` check ships in this milestone. Migration 030 adds the
  per-session outbox acceptance sequence (`accept_seq`) the 202 ack's
  delivery order rides.

- feat(lifecycle): idle stop (#374, M26) — agents now sleep when idle and
  wake on a message. Every 30 s the reconciler sweeps the running agents and
  stops one whose class period elapsed with no evidence of work: chat agents
  (chat-declared harness with the channel wired) after 30 minutes, terminal
  agents after 120 minutes — both administrator settings in Quotas, on by
  default after upgrade, `0` disables a class, and a per-agent offering
  default can only shorten the period. Web-only agents never stop. The stop
  is a guarded system intent (re-checked under the agents row lock against
  the keep-running switch, a queued or just-delivered prompt, a pending
  permission, the activity stamp and the terminal attachment registry),
  writes exactly one `agent.stop` audit line with
  `reason: 'idle'` and `actor: 'system'`, and leaves the agent volume and
  session history untouched. A live turn (a `turn_started` with no
  `turn_ended` in the current run) blocks regardless of age, so a long turn
  is never stopped; turns end at the source — a recoverable prompt failure
  or a harness exit emits `turn_ended`, and a host boot emits `turn_ended`
  reason `host_restart` for every turn another incarnation left open. A
  turn-ownership record survives the event ACK that trims a persisted
  `turn_started`, so an ACKed turn cannot keep an agent awake; the end is
  stamped with the starting incarnation's id, so a delayed boot replay can
  never close a newer live turn, and the host defers live frames behind the
  boot replay so the store's seq order is the host's emission order.
  Only a bare `working`/`blocked` session word with no live marker ages,
  past the two-sweep stale-word grace; an errored turn is idle from its
  error stamp. The API projects `stopReason: 'idle'`,
  `idleStopAt` and `keepRunningUntil`: the UI renders "Sleeping — wakes on a
  message" and a "Sleeps at …" warning, and the owner can pause the stop with
  a keep-running switch clamped to an administrator cap (`0` forbids it).
  The ocbox image ships `aj-hold` (the agent-side hold file, 24 h cap; the
  image pin and deploy ride #377). Migration 029 adds the nullable/durable
  columns and the three admin defaults.

### Fixed

- fix(session-host): the first message of a new session waits for the
  session to load instead of failing with `session_not_loaded` (#450) — the
  host runs `session_new`, `session_load` and a prompt on one per-session
  chain, so a prompt sent back to back with its session's creation (as the
  chat's first turn does) executes after the load; `cancel` and the
  permission decisions stay immediate. A slow-harness test proves the
  ordering, and the same chain keeps the first task's `session_new` →
  `prompt` pair ordered on the host.

- fix(sessions): an accepted message is never lost to the old channel or to a
  replay (#374, M26) — the accept's flush is the locked projection's
  decision, the same one that chose the wake: only `running`/`starting`
  deliver the committed prompt to the live channel, while an
  `off`/`error`/`stopping` (claimed or dispatched stop) leaves it
  undelivered for the wake's new host hello replay, so a prompt can no longer
  be sent into a sandbox being torn down (whose ACK would have retired the
  outbox row). The session host now journals each command as `started`
  before it runs and `completed` after it returned and before its
  `command_ack`: a host killed before execution has its replay executed
  (at-least-once, in the console's `accept_seq` order), a completed command
  whose ACK was lost is only re-acked, and an id already running in the
  process is never started twice. A pre-fix journal record is read as
  `started`, so an interrupted command is re-executed rather than presumed
  run; the console's per-`seq` event dedupe is unchanged. Delivery no longer
  depends on a future hello: a wake that supersedes a stop no reconciler ever
  claimed keeps the running sandbox and its socket, so the accept asks the
  live channel for the same ordered outbox drain a hello runs (idempotent,
  never a closing socket, and replay-pending sockets keep the existing
  nudge); a wake that finds a live reconciler lease on the row leaves the
  prompt to the claim or the replacement. The reconciler re-reads the intent
  before dispatching a stop and aborts it when a wake flipped the row back to
  running, keeping the sandbox and draining the prompts the `stopping`
  projection held back. The session-host image must be rebuilt for the live
  gate (the host ships inside the ocbox image).

## [0.8.0] — 2026-12-07

The M25 offerings and M26 declarative-lifecycle releases. A portal user can
provision an agent from an offering document with delegated identity, and an
agent is now a declarative object: intent-only creates, desired state
reconciled by a leased leader, a self-idle stop with keep-running and the
agent hold, wake on message, and a session that resumes after a stop. The
M26 live gate rows remain owed by the deployment owner; #462 lists the last
two narrow stop/wake interleavings.

## [0.7.0] — 2026-12-06

The Phase 5 session layer and chat interface: the in-sandbox session host
with its dial-out channel, journal/replay and permission holds (M23), and
the agent page's streamed chat with inline approvals, session list and
history, and the session presence tier that follows the harness instead of
the screen (M24).

### Added

- feat(chat): session list, history switcher and content retention (#362,
  M24) — the Chat view gains a session sidebar listing the agent's sessions
  newest-first with an "Untitled session" fallback, an "Ended" label and the
  last activity, plus a New session control; the selected session's id rides
  the URL (`?session=<id>`, ids only), so selecting another switches the
  conversation and a reload keeps it, while a link without the parameter
  opens the newest session (an id that is not the agent's falls back to the
  newest and rewrites the parameter; a valid id just outside the bounded
  newest list is verified by id and kept).
  An untitled session takes its title from its first accepted user message
  (whitespace-collapsed, first 200 code points) in the same transaction, and
  the sidebar refreshes once after that send so the title appears without a
  reload. `sessions.retentionDays` (`SESSION_RETENTION_DAYS`, default 90,
  `0` = keep everything) expires a session's conversation content hourly in
  bounded batches: its events, queued commands and permission rows are
  deleted in one transaction while the row and sequence counter stay and the
  title is cleared; the delete re-checks the cutoff inside its transaction
  (a message accepted after the candidate selection keeps the session fresh)
  and excludes a failed id for the rest of the tick. The session lists as
  ended with an empty history. One replica sweeps at a time; the log line
  carries counts only. The list route blanks `title` for a non-owner
  administrator (`title: ''`) and no admin content view exists (D1: admins
  stay metadata-only). The agent's owner can delete a session
  (`DELETE /api/agents/:id/sessions/:sid`, `204`): the row and its cascaded
  content go, one `session.delete` audit line carries ids only, and open
  streams for it get the `revoked` frame. The live stream re-checks the
  session after it registers and releases its admission slot without a false
  `revoked` frame if that read fails. The channel also sends the host a
  per-session `revoked` frame, so it drops that session's unacknowledged
  events and never replays them; a late event for a session whose row is
  gone or whose content retention already deleted answers the same frame
  (reason `session_not_found` / `session_deleted`) instead of closing the
  channel, keeping the agent's other sessions live. A cancel re-checks the
  session under its row lock with the outbox insert, so an expiry or owner
  delete that wins the race answers `409 session_ended` / `404
  session_not_found` and queues nothing. A session id is matched in its
  stored form, so an upper-case spelling of a live session's id revokes that
  same session with the canonical id in the host frame and the audit line.
  Only the owner sees the Delete control, and a delete that completes after
  another session was selected leaves the new selection's link alone. The
  sidebar merges a stale list snapshot newest-first, so a new session's row
  cannot vanish, two creates cannot flip order, and a deleted row cannot
  come back.

- chore(images): ocbox carries the #438 session host (#357/#438, M24) — the
  session host built from the final tree is pinned
  (`images/ocbox/session-host.pin`,
  `session-host:0.1.0-10@sha256:2198c7556292f12359e6d86c6431161778fa28d2d924694a18781b446cb867aa`)
  and the default catalog row pins the rebuilt image
  (`ocbox:1.19.3-15@sha256:0a7c6a0900d7e72a7bd8c3f60d32f9558728cea70f47798fe694b81f9a15f719`);
  no behaviour beyond #438's streaming.
- feat(presence): the session presence tier and the AgentPage Chat tab (#361,
  M24) — migration 024 adds `agent_status.session_state`/`session_kind`; the
  session channel writes it from stored `status` events (`blocked` +
  `permission_requested` → kind `permission`), clears it on an
  identity-checked close (a replaced socket never clears its successor) and
  the console clears every row before `listen`; the resolver ranks it above
  the OSC and manifest tiers and never ages it, so a long turn or a long
  hold is not reported idle. The agent page gains a Chat tab (`Chat` from
  #359) only for a harness whose enabled catalog row passes
  `isChatDeclared`; it comes first and is the default tab for such an agent
  (Terminal for every other), renders #359's view while the agent runs and a
  status-matched start prompt otherwise, carries the decided note that chat
  and terminal are separate processes sharing files but not the
  conversation, and mounts the stream only while selected. The agent store
  polls every 500 ms (was five seconds) so a status change is visible within
  a second, and the session tier clears again if a write lands after its
  channel has gone. The temporary `/agents/:id/chat` route is removed.
  The OSC and manifest tiers keep their writers and stamps; the PG cases run in CI.

- feat(chat): inline approvals in the conversation (#360, M24) —
  `chat/ApprovalPrompt.tsx` renders a harness permission request with one
  button per offered option (`allow_once`/`allow_session`/`deny`, no
  fourth option or remember control), sends the choice once and waits for
  the stream's `decided` event instead of rendering optimistically (a 409
  shows the already-answered copy, a timeout renders as expired). Pending
  network rules render in the same list
  through the Configuration tab's own polled path (now
  `lib/useNetworkRequests.ts`, shared with `NetworkRequestsList`): the
  server-computed blocked/unsupported/unapprovable states gate Approve
  exactly as on the tab, an admin-only ceiling is reflected from the
  session flag; a pending API-origin proposal carries the Administration
  advisory wording (upstream ai-openshell/openshell#6212); after a decision
  one shared note distinguishes the two approvals — an advisor proposal is
  approved and recorded but does not take effect (the proposed host stays
  denied), while a denial draft on a ceiling-blocked host keeps the
  Configuration tab's "rule is live now, the next apply closes it again"
  advisory; and the empty-state copy never renders beside a pending
  approval. `lib/sessionApi.ts` gains
  `decidePermission`; the chat list takes the agent and session ids it
  needs. A 409 `permission_already_decided` reconnects the event stream
  from the last seq so the winner's `decided` event arrives, and a decided
  request names the deciding user's username (subject fallback on
  pre-existing events). Vitest only — live and both-theme rows belong to
  the #363 gate.
- feat(chat): the chat view streams a session and sends messages (#359, M24) —
  `lib/sessionApi.ts` wraps the six session routes through `apiJson` with one
  error mapper; `chat/useSessionStream.ts` follows the event stream from a
  `seq` cursor (dedupe, `?after=` reconnect, 1 s→15 s backoff, five attempts,
  manual reconnect) behind an injectable `EventSource` factory; the view folds
  the seven shared event kinds into messages, in-place tool activity and an
  approval placeholder (#360), renders agent Markdown through
  `react-markdown`+`remark-gfm`+`rehype-sanitize` with raw HTML dropped and
  safe links, and covers empty, connecting, waking and error states with a
  keyboard- and screen-reader-usable composer. No message text enters browser
  storage or the URL. Mounted only behind the temporary `/agents/:id/chat`
  route until #361; Vitest only — browser rows are the verifier's.
- docs(sessions): the M23 session layer is documented (#358, M23) — the
  architecture overview now carries the in-sandbox session host (ACP
  ownership, dial-out channel, journal and replay), the `sessions/` module
  and its stores, the 29-event audit table and the `/agent-channel/`
  authentication and endpoint-exclusivity rules; `api.md` documents the
  seven routes with their authorization matrix and the catalog
  `interfaces`/`sessionCommand`/`sessionResume` fields; `deployment.md`
  the three new values; `agent-profile.md` and `apps/backend/AGENTS.md`
  the new workspace, hard triggers and session test matrix; `AGENTS.md`
  gains invariant 9 (owner wording, D8) and an ADR-016 index row; the
  harness-image contract's shifted references are corrected. Live facts
  are the gate's; the permission rows and the console-restart row are
  unit-tested, not live.
- feat(sessions): hold, decide and expire permission requests (#356, M23) —
  one `POST /api/agents/:id/sessions/:sid/permissions/:requestId` route
  (`{ decision }` of `allow_once`/`allow_session`/`deny`) decides a pending
  harness approval for the owner or a shared principal; an administrator
  who is not the owner answers `403 admin_metadata_only` (D-F). The first
  decision wins through ONE conditional update (one `200`, one `409`), and
  exactly one `decided` event, one `permission_decision` command and one
  `session.permission` audit line (ids + option only) are committed per
  accepted decision. Unanswered requests expire to `deny` after
  `sessions.permissionTimeoutSeconds` (default 300, new chart key →
  `SESSION_PERMISSION_TIMEOUT_S`): the sweeper appends `expired`, queues the
  deny and audits `option: 'expired'`, while the sandbox's own backstop
  denies at the setting + 30 s. The OpenCode adapter now maps `always` to
  the host-owned `allow_session` scope (never a permanent grant), only
  offers it when a one-shot option exists, synthesizes `deny` as a cancel
  when the harness has no reject path, and the host no longer duplicates a
  console decision with a second `decided` event.
- feat(images): ocbox at terminal parity plus the session host (#357, M23) —
  the in-repo ocbox image installs OpenCode 1.19.3 with the npm SRI and the
  version guard, creates the four state dirs, and copies
  `/usr/local/bin/jukebox-session-host` plus its published SHA-256 from
  the digest-pinned #352 OCI image; the build verifies the checksum and
  the contract's `session_host` entry. The catalog pin moves to the
  in-repo digest; the chat row stays behind the M23 gate.
- feat(sessions): the session API and the SSE event stream (#355, M23) —
  six authenticated routes under `/api/agents/:id` (list/create sessions,
  stored events, the live stream, messages and cancel) with the agent
  access matrix (owner/shared read and write; administrators see session
  metadata only) and one `404 session_not_found` body for unknown, foreign
  and malformed session ids. A message appends the user event and its
  `prompt` command in one transaction, publishes the event before the
  `202` and sets `delivered_at` only on the host's `command_ack`, so a
  channel-down prompt is replayed exactly once. The stream is server-sent
  events with `Last-Event-ID`/`?after=` resume, `seq` de-duplication, a
  15 s keep-alive and a final `event: revoked` frame on share removal or
  shutdown; open streams are bounded by
  `consoleLimits.sessionMaxStreamsPerAgent` (default 3) and
  `consoleLimits.sessionMaxStreamsPerUser` (default 8, admins exempt from
  the per-user bound only). Three new audit events (`session.create`,
  `session.message`, `session.cancel`) carry ids and the text's byte
  length only, never conversation content.
- feat(sessions): the session host in the sandbox (#352, M23) — a new
  `apps/session-host` workspace that owns the harness over ACP (stdio
  JSON-RPC), maps OpenCode notifications to the shared seven-kind event
  model, journals unacked events and executed command ids in
  `$HOME/.jukebox/session-host/`, and dials out to the console channel with
  hello/ack/command_ack, a 20 s ping and 1 s→15 s reconnect backoff. It holds
  no credential (the supervisor substitutes it in the handshake), splits
  oversized agent text at the payload bound (D-A), suppresses `session/load`
  replay, owns `allow_session` scope and the permission backstop, and logs
  ids/types/sizes/codes only. CI publishes a digest-pinned OCI image with
  `/jukebox-session-host` and its SHA-256 for the ocbox image to copy.
- feat(sessions): session composition and the harness chat catalog fields
  (#354, M23) — a catalog row can declare `interfaces` (`chat`, `terminal`,
  `web`), its `sessionCommand` argv (≤ 8 tokens, 64 bytes each, 256 total)
  and `sessionResume` (migration `022`; ocbox seeded as `chat`). A
  chat-declared harness composes the `aj-channel-<agentId>` provider, four
  non-secret env values (`JUKEBOX_CHANNEL_URL`, `JUKEBOX_AGENT_ID`,
  `JUKEBOX_SESSION_COMMAND` as a JSON argv, `JUKEBOX_PERMISSION_TIMEOUT_S`
  from `SESSION_PERMISSION_TIMEOUT_S`, default 300) and exactly one
  platform rule for the console host, restricted to the session-host binary
  (the channel provider's own `/agent-channel/**` path scope belongs to
  #353). Every
  other source naming that host is refused at write time
  (`console_host_reserved` on agent config hosts, shared-provider attach and
  approval) and dropped at compose time; a chat agent's start runs an
  idempotent `tmux -L jukebox-session-host has-session || new-session`.
  The admin catalog UI shows the declaration and edits it, with a
  server-mirrored chat↔command cross-field rule.
- feat(sessions): the session channel endpoint and per-agent credential
  (#353, M23) — `/agent-channel/<agentId>` joins the one raw upgrade
  dispatcher; the session host's bearer is verified as `sha256` against
  `agent_channel_keys` (migration `021`) before the handshake, then hello
  protocol 1, one live channel per agent (4414), a foreign agent `hello`
  (4413; a session this agent does not have answers a per-session `revoked`
  frame, #362), 256 KiB frame and token-bucket caps (4411/4412), resume acks
  and the at-least-once outbox flush. The `aj-channel-<agentId>` provider
  authorizes only the console host and port with `/agent-channel/**` for
  `SESSION_CHANNEL_BINARIES`, is minted on create, reused on start and
  rotated on recreate; only the hash is stored. The agent DELETE releases
  it and the orphan sweep recognises it. No session API or UI yet.
- feat(sessions): the shared session contract and its schema (#351, M23) —
  `packages/shared/src/sessions.ts` defines the seven event kinds, the
  channel frames (`hello`/`event`/`ack`/`command`/`command_ack`), the five
  commands, the 240 KiB payload / 256 KiB frame / 32 KiB message caps,
  protocol 1, the channel constants and the console-host-only predicate.
  Migrations `018`–`020` add `sessions` (with `last_event_at` and
  `content_deleted_at` for retention), `session_events` (payload is the only
  conversation content; unique `(session_id, host_event_id)`) and
  `session_outbox` (delivered only on `command_ack`); the three stores make
  the append gap-free under concurrency and idempotent on a replay.
- feat(images): the ompbox browser variant (#415, M32) — a
  harness-agnostic layer built FROM the plain ompbox digest of the same
  workflow run and published as the second tag
  `quay.io/rh-aiservices-bu/agents-jukebox-images/ompbox:<plain tag>-browser`.
  It installs Chromium (EPEL 10), the DejaVu Sans font (BaseOS) and
  Playwright 1.65.2 under `/usr/local/lib/jukebox-browser` — the sandbox
  filesystem policy grants `/usr`, not `/opt` — and launches the packaged
  Chromium with an explicit `executablePath` because Playwright does not
  read `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`. The workflow builds the
  plain ompbox image in its own job so the variant can extend that run's
  pushed digest, and the new `browser` contract stage proves Chromium,
  Playwright, the env and a real headless screenshot before the push;
  the plain image stays browser-free (`browser_absent`). No catalog
  default changes: an administrator opts in by pinning the ompbox row.
- feat(images): ompbox pre-bakes Oh My Pi's tree-sitter grammars
  (#117, M32). The build runs `images/ompbox/prebake-grammars.mjs`
  against the installed natives addon: it fetches the
  `stencil-hq/wasm-grammars` release named by `GRAMMARS_RELEASE`
  (default `v1`), requires every manifest entry to match the addon's
  own `{file,size,sha256,release}` pin, verifies each decompressed
  `.wasm` and writes it atomically into `<PI_NATIVES_DIR>/grammars`.
  `/etc/codebox/omp-grammars.txt` records the 39 files (84,091,954
  bytes); the natives tree stays root-owned `a+rX,go-w`, and omp needs
  no network access for a grammar at run time. Contract entry 10
  (`check_grammars`, ompbox only) verifies the list, the file hashes
  and the addon's `installed` view offline. The ompbox catalog pin moves
  to the run-5 digest (run 47378143726, whose contract passed including
  `PASS grammars`); no other harness image changes.
- feat(images): the four coding harness images — ccbox (Claude Code
  2.1.303), qcbox (Qwen Code 0.25.3), cxbox (Codex CLI 0.163.0) and
  ompbox (Oh My Pi 18.12.2) — each one directory on the harness base
  (#397), with a required `HARNESS_VERSION` and a build-time `--version`
  guard. Integrity: Claude Code's versioned `manifest.json` SHA-256 and
  size, the npm registry SRI for Qwen and Codex, and omp's
  `SHA256SUMS.txt`; the ompbox build pre-extracts the natives addon into
  `/usr/local/lib/omp/natives` and makes it read-only for the sandbox
  uid. The image contract's filesystem credential marker is now
  assignment-shaped (`_authToken` followed by `=` or `:`), because the
  released Claude Code and Oh My Pi binaries legitimately contain the
  bare npm config key. The catalog pins switch to the built digests in
  the same item (#398, M32).
- feat(images): a written harness image contract, a CentOS Stream 10 base
  image built from a digest-pinned `BASE_IMAGE`, the stage-aware
  `images/contract-check.sh` and the harness-images workflow that
  publishes `quay.io/rh-aiservices-bu/agents-jukebox-images/<key>` with
  the `tag@sha256:<digest>` pin in the job summary (#397, M32). No catalog
  pin changes: the five harnesses keep their current images until
  #398/#357.
- docs: spike S20 finds standard token exchange works on the dev Keycloak
  (RHBK 26.4.18, no preview feature): a confidential client exchanges a
  user's access token for one whose only audience is `agents-jukebox-api`,
  with the same `sub`, full-path `groups` and a 900 s lifetime, and the
  console's `jose` verification accepts it. The realm change (a
  `record-store-artie` client, an `agents-jukebox-api` audience and an
  optional audience scope) is recorded as a diff, and the fallback (an
  audience mapper on the login client) as the degraded option (#347, M22).
- docs(spikes): S19 records OpenCode's ACP wire — a dependency-free
  client drove `opencode acp` 1.19.3 in the pinned ocbox image through
  initialize, session/new, tool turns, permissions (allow once, always,
  reject), mid-turn cancel, usage and same-pod `session/load`; a
  trivial skill is discovered from `.opencode/skills`. The session host
  must implement `fs/write_text_file` (withheld capability is ignored),
  own permission scope and timeout (`always` is in-process and per
  tool), keep the ACP pipe open (stdin EOF exits the harness and kills
  the turn), and build with the Node 26 SEA tool (`--build-sea` plus an
  esbuild CJS bundle, 152,862,304-byte executable). Resume works after a
  same-pod restart and after Stop/Start on the surviving home volume
  (new pod, same SQLite store); `lessons.md` and
  `docs/project/spikes/S19-acp-session-host.md` carry the facts (#346,
  M22).
- docs: ADR-016 decides the session layer — a TypeScript session host in
  the sandbox (`apps/session-host`), dial-out over a WebSocket with a
  per-agent OpenShell provider credential, the seven-kind event model, SSE
  plus POST for the browser, Node 26 SEA packaging, image-entrypoint
  start-up, checksum distribution and versioned hello. It complements
  ADR-004, which is unchanged apart from an amendment note. Evidence: S18
  and S19 (#349, M22).
- docs: spike S18 records that a sandbox can hold an authenticated
  WebSocket to the console's edge-TLS Route through the supervisor proxy, that
  a provider substitutes the per-agent bearer credential in the upgrade
  handshake (`protocol: websocket`, host+path scoped), and that substitution
  is endpoint-scoped rather than binary-scoped — the channel host and path
  must therefore be unreachable by every other rule. Verdict: dial-out; exec
  stays for control frames only (latency 58 ms/frame). (#345, M22).
- docs: ADR-017 moves into M25 as a new item 25.9 (#417), written with
  the code for offerings and delegated identity; item 25.8 (#371), in
  M33, now adds skill delivery and first-task semantics to it. The M25
  gate is confirmed by the owner (`docs/project/plans/phase-5.md`).
- docs: desk research ahead of the Phase 5 live spikes
  (`docs/project/spikes/phase-5-desk-research.md`) — what the
  documentation establishes for S22, S18, S19 and S20, and what only the
  live runs can tell. Nothing was run; these are not spike findings. The
  headline: OpenShell documents a `github-app-installation` credential
  refresh strategy, which may reduce item 28.4 (#389) to configuration.
- docs: a readiness review of the Phase 5 issues for the coding orchestra
  (`docs/project/plans/phase-5-orchestra-readiness.md`, M29) — a desk
  review of the 69 planned issues against one-issue-per-fresh-session
  work: twelve findings for items 29.4 to 29.7 (#402 to #405), the waves
  per milestone, the open questions sorted by who can answer them, and
  draft loop prompts for the pilot and the implementers, and the seven
  decisions the owner took on them the same day (an ompbox pilot, what
  the pilot may do alone, three milestone re-cuts). `phase-5.md`,
  `overall-plan.md` and `AGENTS.md` follow: milestones M32 (*Harness
  images*: #397, #398, #117) and M33 (*Offerings on sessions*: #368 to
  #371) are added, #274 moves to M31, and M25 keeps #364 to #367. The
  owner's answers to the specs' open questions are recorded too, with a
  new item 32.1 (#415), a browser variant of the coding images.
- docs: the target architecture, or north star
  (`docs/architecture/target-architecture.md`), and the Phase 5 plan,
  M22–M31 (`docs/project/plans/phase-5.md`) — the move from a terminal
  console to an agent session platform: a session layer with a chat
  interface, provisioning from an offering document with delegated
  identity, a declarative lifecycle, harness images built in this
  repository, and a team of coding agents running on Jukebox itself. The
  plan was revised with the owner on 2026-12-03, records his decisions,
  and is mirrored to GitHub as milestones M22 to M31 with one issue per
  item (#345 to #391, #397 to #405, #408 to #412, and the earlier issues #117, #135,
  #271, #274, #275, #323, #342 and #343, scheduled into the phase). Indexed from
  `AGENTS.md`, `docs/README.md` and `docs/project/overall-plan.md`.
- feat(dev-install): converge the gateway-global policy-advisor settings
  (#112, M21). A new `settings` step (after `console`, before `profiles`)
  runs an ids-only `ops settings` command inside the console pod: it reads
  `agent_policy_proposals_enabled` and `proposal_approval_mode` through the
  gateway facade, writes only missing/drifted values globally (`true` /
  `manual`; no sandbox scope, no chart key, no UI/API toggle, no other
  approval mode), reads back, and exits 1 on residual drift; `settings
  --check` is the read-only mode. A second run prints `unchanged` with an
  equal settings revision (the ADR-014 twice test). The Administration
  advisor card now states the 0.1.11 truth: proposals are drafted and
  held for manual approval, and the in-sandbox guide is not installed on
  this gateway (#335, upstream #3698).

### Changed

- chore(harness): the repository is profile-agnostic — `.omp/config.yml`
  no longer sets `modelRoles` or a fallback policy, and the agent
  profile's *Models* section, the `implement-milestone` skill and
  `AGENTS.md` name role aliases only; which model serves a role belongs
  to the launch profile, outside the repository. The implementer's
  default role moves from `slow` to `task`, so the writer, reviewer and
  judgment tiers are three aliases. New under `scripts/harness/`: a
  dependency-free guard test (`profile-agnostic.test.sh`) and two
  preflight scripts (`check-models.sh`, `probe-agent.sh`). The Phase 5
  plan and the orchestra readiness review record the decision of
  2026-12-06 (item 29.6: profiles are mounted read-only, not committed);
  the gateway facts that left the profile are in `lessons.md`; stale
  milestone and count references in the agent profile now point at
  `status.md`; the block `turbo` appended to `AGENTS.md` is switched off
  (`"agentGuidance": false`).

- docs(status): record M23 merged into `dev` (PR #435), the permission-ask
  fix (PR #436), and the M24 plan awaiting approval.

- feat(harness-catalog): pin ccbox, qcbox, cxbox and ompbox to the images
  built in this repository (#398, M32). The four catalog refs (the final
  Node-pinned rebuild, run 47372660738):
  - ccbox `quay.io/rh-aiservices-bu/agents-jukebox-images/ccbox:2.1.303-4@sha256:7c7eb7c3fc950e474348053238a2e8a2fa63fdc9ef56cd88cc380da3340ef40b`
  - qcbox `quay.io/rh-aiservices-bu/agents-jukebox-images/qcbox:0.25.3-4@sha256:25b10dcb7441b0abd7bc6c9401099d9ea6abf4434296063efaff0187789fc912`
  - cxbox `quay.io/rh-aiservices-bu/agents-jukebox-images/cxbox:0.163.0-4@sha256:1b337d4092078b70ca5ede01ab3146e1770fd400beaab80495c1260ee18c8061`
  - ompbox `quay.io/rh-aiservices-bu/agents-jukebox-images/ompbox:18.12.2-4@sha256:8528a01e8af2aee0336633f3924a41f72dc54f49e382168564547a06a102cfff`
  ocbox keeps `quay.io/guimou/ocbox:1.19.3-1@sha256:da104761057380af557dd4c36b8bac52045b07486e8adf012d1cfe1a01583e95`
  until #357. The invariant-5 test asserts the shared
  `HARNESS_IMAGE_PATTERN` (registry-agnostic) instead of a
  `quay.io/guimou` regex, the admin test derives the expected tag from
  the pin, and the fixture-only registry strings and the four profile
  descriptions are updated.
- docs(preflight): the sandbox-egress preflight policy now lists both
  `/bin/bash` and `/usr/bin/bash` (#398, M32). On the 0.1.11 image the
  exec shell resolves to `/usr/bin/bash`; a policy naming only
  `/bin/bash` denied the allowed host (verified 2026-12-04:
  `example.com:443` `Permission denied` with `policy.local` connected;
  with both paths `CONNECTED` + `POLICY_LOCAL`, no panic). `lessons.md`
  records the fact and the Node minor incompatibility.
- chore(toolchain): move the console and its toolchain from Node 22 to
  Node 26 in one change — both `Dockerfile` stages pin `node:26-slim` by
  manifest-list digest, `.nvmrc` and the root `engines` range name 26.14.0,
  `@types/node` moves to ^26.6.11 with the lockfile, and the README,
  CONTRIBUTING and backend AGENTS notes follow. Dependabot ignores major
  bumps of the base image and of the types; CI's Node 26 jobs are the
  evidence for typecheck, lint and dedupe (#408, M22).
- docs(status): `status.md` now reflects the Phase 5 re-cut — `dev` at
  `cb0e50f7`, the merges since #395 (#406 the only code), a section on
  where the plan stands (M22 to M33, M32 and M33 added, items 32.1 #415
  and 25.9 #417 still without a spec comment, what can start with no
  spike), and the open owner points.
- docs(advisor): record that OpenShell 0.1.11's in-sandbox policy-advisor
  guide files are not installed in any mode (#335, M21; upstream
  ai-openshell/openshell#3698). The advisor API and manual denial drafts
  work (`policy.local` 200; pending L4 `UNSPECIFIED` chunks held by
  `manual`), so #112 ships the enablement and the manual-only guarantee
  without a guide-presence row; ADR-012 § Amendment 2026-12-03, the
  deployment known-limit note and `lessons.md` carry the split.

### Fixed

- fix(session-host): stream assistant text as it arrives (#438, M24) — the
  adapter coalesces ACP message chunks per console session and flushes at most
  every 250 ms, holding back the trailing code point so every started message
  ends with exactly one non-empty `final: true` slice; a tool call, a permission
  ask, a message-id change and the turn end flush immediately, a failed prompt
  or harness exit finalizes the held tail before its status/ended event, and a
  chunk that arrives after the turn ended is dropped instead of reopening the
  run; the 240 KiB payload bound still splits before the cap. The chat view now
  shows a tool-free answer streaming in; no console, backend, shared or
  frontend change.

- fix(shared-providers): a provider whose env var collides with an agent's
  platform env is refused at attachment (#342, M30) — `PUT
  /api/agents/:id/shared-providers` answers `400
  shared_provider_env_var_conflict`, naming the provider, the variable and
  the non-secret source (the agent harness's committed platform or
  harness-consumed key or an extra key the live configured platform
  provider instance injects, the session channel's reserved variable, an
  existing relayed credential, or another candidate in the same set),
  before the budget guard and the write, so nothing is stored. Each
  candidate is judged on the union of its recorded `envVar` and every key
  its live instance injects — its stored credential names
  (`listProviders` projects the gateway's credential key names; values are
  redacted by the gateway and never read) plus its current profile's
  declared keys, name → type → profile — never a substitution, so a
  drifted profile cannot drop the recorded key and a second live key
  cannot slip past; an
  unresolvable instance contributes the recorded key, an empty replace
  performs no gateway read (pure detach, no 502 on an outage), and a
  failed live read fails closed (`502
  shared_provider_env_check_unavailable`). The registry records the
  selected variable; a multi-credential profile is legal because both
  guards read the stored names. The
  validate→replace→audit→bump span now holds the per-agent lock (a lock
  wait answers `409 agent_busy`), so two replace-sets cannot interleave
  their DELETE-then-INSERT transactions and leave two colliding providers;
  the credential create serializes against it too. Registration stays a
  warning: the admin list, the registration response and the modal carry
  `platformEnvConflicts`, the harnesses whose committed
  `HARNESS_PLATFORM_ENV`/`HARNESS_CONSUMED_ENV` tables contain the
  variable, and the modal shows it inline. The credential create guard
  gains the attached shared providers as a live-aware source (registry
  row key ∪ live instance keys, read in its second pass; a failed read
  fails closed). A pre-existing
  colliding attachment keeps the runtime's actionable `502
  credential_env_var_conflict`; no schema, runtime-composition or chart
  change.

- fix(audit): credential create and delete emit their audit line before the
  `config_version` bump (#443, M30) — both routes commit their row write and
  then bump; the line now follows the commit and precedes the bump, so a
  failed bump keeps today's 500 without losing the line for a committed
  write (the #275 shape). Answers, event names/fields and the coverage
  totals are unchanged.

- fix(audit): the two committed-then-500 paths keep their audit line (#275,
  M30) — the config PUT's applied re-read/stamp and its final response read
  now emit the committed host count exactly once when either throws (the
  pending `config_version` bump keeps its log-and-continue and cannot lose
  the line), and the shared-providers PUT's line is written immediately
  after the committed replace, before its bump. Both answers are unchanged
  (the route error handler's 500), and the event vocabulary and coverage
  totals do not move.

- fix(ocbox): the harness asks for tool permission (#356, M23) — the derived
  `OPENCODE_CONFIG_CONTENT` now carries `permission: { edit: 'ask', bash:
  'ask' }`; without it OpenCode auto-approves every tool call, so no
  `permission` event ever reached the console and the approval UI had nothing
  to show. `webfetch` stays auto-approved (the S19-proven minimum); the filter
  is the harness's per-create env, so the terminal TUI asks too and an
  existing agent picks it up on recreate.

- fix(sessions): three defects found by the M23 gate (#352/#353/#357, M23) —
  the ocbox image installs `libatomic` (the Node SEA session host failed to
  exec without it, and the build now fails on any unresolved library); the
  host sends the supervisor's `openshell:resolve:env:` placeholder as the
  WebSocket handshake bearer (the egress proxy substitutes the real secret;
  without the header the console answered 401 and the host reconnected
  forever); and the resume ack's empty `hostEventId` is accepted (the host
  rejected it as `channel_invalid_frame`, so the outbox never flushed after a
  reconnect). Images: ocbox `1.19.3-13`, session-host `0.1.0-8`.

- fix(dev-install): with `MAAS_PROXY_ENABLED=true`, `install.sh profiles`
  now also points the cxbox Codex profile (`m8-cxbox-codex-maas`) at the
  proxy host with `/maas/v1/**`, matching the console's existing cxbox
  credential path and the codex shim's preference for
  `JUKEBOX_ANTHROPIC_BASE_URL` (#424). The other three inference profiles
  keep MaaS `/v1/**`; with the proxy off both profiles stay on MaaS. No
  image, catalog pin or chart-value change.
- fix(credentials): match the Node tarball path in the qcbox profile
  (#398, M32). The official Node tarball runs qwen's egress as
  `/usr/local/bin/node`, but the profile only named the
  `/usr/bin/node-24` symlink, so the supervisor denied the MaaS call
  (`connect EACCES 198.18.0.4:443`). `HARNESS_BINARIES.qcbox` and
  `qcbox-qwen.yaml` now list both paths; the drift test pins the equality
  and the egress preflight passes.
- fix(images): pin Node 24.18.0 in the harness base (#398, M32). Stream's
  floating `nodejs24` resolved to 24.22.3, which segfaults qwen 0.25.3's
  TUI native module (`qwen --auth-type openai`, status 139); the owner's
  image on Node 24.18.0 runs the same qwen version. The base now installs
  the checksum-verified official `node-v24.18.0-linux-x64.tar.xz` under
  `/usr/local` and keeps `/usr/bin/node-24`, `/usr/bin/node`,
  `/usr/bin/npm` and `/usr/bin/npx` symlinks; the contract asserts both
  node symlinks resolve to `/usr/local/bin/node` and `node --version` is
  exactly v24.18.0. The final rebuild (run 47372660738, commit E included)
  republished all four; the catalog refs above are its digests. The live
  rows ran on the run-3 images, whose only difference from run 4 is the
  embedded contract-check script (no runtime path); the qcbox MaaS row was
  re-proven after the live profile update.
- fix(credentials): refuse a relayed credential whose env var the ccbox
  harness consumes for its own auth path (#394, M21).
  `POST /api/agents/:id/credentials` answers the same typed
  `400 credential_env_var_conflict` for `ANTHROPIC_API_KEY` on ccbox —
  Claude Code presents it as `x-api-key`, overriding the platform
  provider's bearer `ANTHROPIC_AUTH_TOKEN` and failing the turn — with a
  message naming the harness behaviour, before any row, secret registration
  or provider write. The new `HARNESS_CONSUMED_ENV` table is harness
  behaviour, not a profile declaration, so it is not YAML-pinned; the check
  keeps the #334 ordering, the fail-closed profile read and the
  empty-`LAUNCH_PROVIDER_<HARNESS>` skip. A row created before this guard
  is not auto-detected: its turn fails with the model provider's `403`, and
  the remedy is delete + recreate with a non-consumed name. No new error
  code, no frontend change; shared providers remain #342.
- docs(advisor): record that approving an **API proposal** merges an inert
  rule (no `binaries`/`any_binary`; upstream
  ai-openshell/openshell#6212) while denial drafts take effect (#393, M21).
  The `deployment.md` known-limit note and the Administration copy say so.
- fix(credentials): reject a relayed credential whose env var the agent
  harness's platform provider already supplies (#334, M21).
  `POST /api/agents/:id/credentials` answers a typed
  `400 credential_env_var_conflict` naming the variable and the conflicting
  platform provider before any row, secret registration or provider write;
  the env-key authority is the committed `HARNESS_PLATFORM_ENV` table pinned
  to `infra/openshell/profiles/*.yaml` by the consistency test, with the
  matching live profile unioned in. A profile-read failure fails closed
  (`502 credential_env_check_unavailable`), and an empty
  `LAUNCH_PROVIDER_<HARNESS>` disables the check. A collision that still
  reaches sandbox create (a pre-existing row, or a provider lagging a
  committed profile rename) answers `502 credential_env_var_conflict` on
  start/recreate with a fixed delete-and-recreate remedy instead of the
  opaque `agent_runtime_failed`; the SPA's lifecycle and credential error
  maps show the backend copy and the credential form no longer suggests
  `ANTHROPIC_AUTH_TOKEN`. Shared providers are #342.
- fix(credentials): refuse a relayed credential whose env var is already
  taken on the agent (#343, M30). `POST /api/agents/:id/credentials` now
  composes one set of taken env-var names — the harness's platform/consumed
  variables, the session channel's reserved variable for a chat-declared
  harness, and every relayed credential's variable — and answers the typed
  `400 credential_env_var_conflict` for a second credential that reuses a
  name, naming the variable and the existing credential (never a value),
  before any row, secret registration or provider write. The #334
  platform-provider check keeps its copy, fail-closed profile read and
  empty-`LAUNCH_PROVIDER_<HARNESS>` skip; the set is live rows only, so
  deleting the first credential frees the name. No new route, no schema or
  frontend change.

## [0.6.0] — 2026-12-02

The Phase 4 release: identity/session security with PostgreSQL-backed `/term`
tickets (M16), administration depth and the structured audit trail (M17),
console UX correctness (M18), OpenShell 0.1.11 with harness depth — the MaaS
translating proxy, exposed web-UI services, the cxbox/ccbox fixes (M19-a,
M19-b) — hardening (M19-c) and the release gate (M20). Live-verified on the
dev cluster except where an entry says otherwise; the policy advisor's
in-sandbox guide files (#335) and the ompbox grammar pre-bake (#117) remain
tracked.

### Added

- feat: `POST /maas/v1/responses` on the opt-in translating proxy agent
  (#125, M19-b) — the stateless **Responses ↔ chat-completions** translator
  codex 0.172 needs since it dropped `wire_api="chat"`. One Responses
  request is translated into one `/v1/chat/completions` request against the
  same fixed upstream (roles, tool calls/outputs, function and freeform
  tools, `tool_choice`, the sampling caps and a JSON-schema `text.format`;
  reasoning/web-search/namespace/state options are dropped and counted, a
  malformed body answers 400 locally, `stream:false` and
  `previous_response_id` are local 400s), and the chat SSE stream is
  reassembled as Responses SSE: item-added/text deltas, one
  `output_item.done` per message/tool call with `output_index` and
  monotonic `sequence_number`, and **exactly one** terminal event
  (`completed`/`incomplete`/`failed`) even when the upstream closes with no
  finish reason — the missing terminal was the #125 hang; an empty turn the
  upstream explicitly terminated (`[DONE]`/`finish_reason`) completes with
  one empty message item. Stream caps (4 MiB text, 128 tool calls, 1 MiB
  arguments) and a 60 s upstream-idle bound (under the Route's 300 s) fail
  the turn with the proxy's own `response.failed`; non-2xx upstreams are
  relayed verbatim (id headers only when the value is a plain id); client
  aborts never write after destroy. cxbox's shim now prefers
  `JUKEBOX_ANTHROPIC_BASE_URL` for codex's `base_url` and its
  relayed-credential path follows it to `/maas/v1/**` when the proxy is
  enabled, exactly like ccbox (#302). No new dependency, no chart value, no
  state. Live: a cxbox tool-call turn (`uname -s` → `Linux`) completes
  through the proxy on the 0.1.11 dev cluster (2026-12-02, one streamed
  `POST /maas/v1/responses` 200 with one tool call).
- feat: web-UI harnesses are exposed through the console's own reverse
  proxy (#113, M19-b) — a catalog row's `exposedPort` + `serviceName` makes
  the agent page offer **Open app** at `/apps/<agentId>/` (new tab,
  `noopener noreferrer`), served under the Keycloak session by a new
  `/apps/:agentId/*` surface (HTTP + websockets) that authorizes per request
  through the agent matrix (strangers get the indistinguishable 404),
  checks the cached status sweep before resolving an endpoint
  (`409 agent_not_running`, no dial), proxies only an endpoint whose
  `sandboxId` is the agent-labelled sandbox's, and never forwards the
  session cookie (every app `Set-Cookie` is forced into the agent prefix).
  The exposure itself rides the create (the request's top-level
  `serviceExposures`, numeric proto STRIP) and is re-adopted on start; the
  endpoint is never deleted by the console. No new dependency, no DB
  migration, no chart value. The
  app shares the console origin — an accepted known limitation recorded in
  the ADR-012 amendment — and the transport is the third ADR-015 audit
  exemption (coverage test widened to every unsafe console route, 31 rows).

- security: the console now sends `Content-Security-Policy` (console-scoped:
  `script-src 'self'`; `'unsafe-inline'` only for styles, which xterm's
  runtime `<style>` injection and the inline style attributes require;
  same-origin `connect-src` for `/api` and the `/term` websocket),
  `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff` and
  `X-Frame-Options: DENY` on every reply — API, SPA document, `/assets` and
  the unified 404 — through one app-wide Fastify `onSend` hook
  (`apps/backend/src/security-headers.ts`, no new dependency, no nonce, no
  report endpoint), and the console Route sets
  `haproxy.router.openshift.io/hsts_header: max-age=31536000` at the edge
  (no `includeSubDomains`/`preload`: cluster-assigned host, irreversible
  preload). The CSP is console-scoped so #113's proxied harness UI can be
  scoped per path instead of widening this one. Live: the SPA and terminal
  render with zero CSP violations in both themes (2026-12-01; #266, M19-c).
- feat: ccbox presence gains `done`/`error` through two explicitly
  heuristic manifest rules (#229, M19-b) — `heuristic_turn_done` (bottom
  5 lines: claude's `<spinner> <verb> for <time> · done <time>` status
  line) and `heuristic_turn_error` (bottom 15: the `● API Error: <code>`
  block), because claude 2.1.303 emits no OSC 7501 state frames and would
  otherwise never reach a completed-turn word (the done toast and the
  `Done, unseen` marker stay dead for claude agents). The manifest-state
  vocabulary and cross-pane severity widen to `done`/`error` (`blocked >
  working > error > done > idle > unknown`), both rules sit below every
  working/blocked rule, a heuristic word is not sticky (it refreshes while
  the line is on screen and ages at the volatile window), and the pack
  records the repo-local herdr deviation (version `2026.11.30.1`, notes).
  Live: rows B/C pass on a real ccbox turn — presence `idle → working →
  done`, the `Done` pill, and `done → idle` after `/clear` (2026-12-01).
- feat: the opt-in MaaS Anthropic translating proxy (#230, M19-b) — a
  second Deployment of the console image (`apps/backend/dist/maas-proxy.js`,
  no Dockerfile change) that serves exactly `GET /health` and
  `POST /maas/v1/messages`: it hoists every inline `role:"system"` message
  entry into the top-level `system` field vLLM's Anthropic-compatible route
  accepts (#227) and forwards the original bytes unchanged when nothing is
  hoisted (a byte-identical no-op). The supervisor-substituted bearer is
  inspected only for the `Bearer` scheme prefix (any other scheme answers
  a local 401), then forwarded verbatim — never decoded, logged, stored or
  cached. Concurrent requests are bounded by `maasProxy.maxInflight`
  (default 32): above it the proxy answers 429 `retry-after: 1` before
  reading the body and never calls the upstream, and a request still
  uploading after `maasProxy.requestTimeoutMs` (default 120000) is closed
  and its slot freed, so a stalled upload cannot hold a slot forever. A
  non-POST carrying an unregistered `content-type` answers 405
  `allow: POST` (415 for POST) instead of a 500. Malformed
  bodies answer 400 locally with no upstream call, and an upstream 3xx is
  refused with the proxy's own 502. `maasProxy.enabled=false` by default,
  so the rendered object set is unchanged; the optional
  `JUKEBOX_ANTHROPIC_BASE_URL` shared-env key (computed from
  `maasProxy.host`) drives ccbox's `ANTHROPIC_BASE_URL` only and requires
  the `JUKEBOX_LLM_*` pair. Live: a real ccbox turn through the proxy
  completes (`TURN-OK`, 2026-12-01) and the cxbox tool-call turn passes
  (2026-12-02); the proxy's broader live matrix was not run as a set.
- infrastructure: the `maasProxy` chart surface and dev-install wiring
  (#230, M19-b) — `maasProxy.*` values (Deployment/Service/edge Route
  `<release>-maas-proxy` with the 63-char name bound, the Route's
  `spec.host` from `maasProxy.host`, the console securityContext plus
  `readOnlyRootFilesystem: true`, `maxInflight`/`MAAS_PROXY_MAX_INFLIGHT`,
  `requestTimeoutMs`/`MAAS_PROXY_REQUEST_TIMEOUT_MS`,
  and render guards: a hand-set `JUKEBOX_ANTHROPIC_BASE_URL` or a missing
  `sharedEnv.data.JUKEBOX_LLM_BASE_URL` fail loud), the
  `MAAS_PROXY_ENABLED`/`MAAS_PROXY_HOST` params, `step_console` waiting for
  the proxy Deployment and an `Admitted` Route when enabled, the ccbox
  profile rewrite to `<proxy-host>` + `/maas/v1/**` when enabled, and the
  docs (`overview.md` § Inference wiring, `deployment.md` § MaaS Anthropic
  proxy, `providers.md` § 4, ADR-006/ADR-012 dated amendments).
  `lessons.md` records the live facts from the proxy turns (2026-12-01/02).
- docs: the `v0.1.11-pre.2` scratch probe result (#295) — the prerelease
  fails **identically** to 0.1.10 on the 5.14 kernel (same
  `rustix …/auxv.rs:269` panic, `EIO` on an allowed host and on
  `policy.local`, no `/etc/openshell`, no draft chunk); its broker and
  identity code is byte-identical to 0.1.10, so it is not the fix.
  Upstream #6069 carries the confirmation.
- docs: the #295 egress preflight and known-limit note — `AGENTS.md`
  § Verification now requires the egress preflight before any live row
  that claims network works, and `deployment.md` gains § Sandbox egress:
  on OpenShell 0.1.10 with a node kernel < 6.4 no sandbox can open an
  outbound TCP connection (rustix auxv panic → `EIO` on an allowed host
  and on `policy.local`), with the probe commands and the root-cause
  chain (upstream c944adf5 / #5251 calling `clock_ticks_per_second`;
  `v0.1.11-pre.2` ships the same code). Filed upstream as
  ai-openshell/openshell#6069.
- docs: the #283 reality-check spike (`spikes/S17-policy-advisor-0.1.10.md`)
  — the policy-advisor surface cannot be enabled on this cluster on
  OpenShell 0.1.10: no chart key exists (the setting is the only switch),
  the guide is installed only on a false→true settings transition and then
  into the separate, read-only-rootfs supervisor pod (upstream #3698,
  closed `not_planned`), and every mediated sandbox `connect()` panics the
  0.1.10 network broker on the node's 5.14 kernel and fails `EIO`, so
  `policy.local`, allowed egress and draft chunks are all unreachable
  (RFC-0012 regression vs 0.1.5; upstream #5231/#5179 open). `lessons.md`
  gains the dated 0.1.10 facts; #249 and #112 stay blocked (#283).
- docs: the M19-a wrap-up sync — `status.md` rewritten for the
  branch-complete milestone (the six merged issue rows, the checkpoint-1
  live evidence, #283 blocking #249/#112, #282, the next steps and the
  debt); `lessons.md` gains the 0.1.10 advisor-absent fact (#283), the
  device-login/gateway-restart fact, the admin-group mapper fact (#282),
  the admission-default qualifiers and corrected `gateway/client.ts`
  line citations; `api.md`'s 0.1.5 probe verdicts are marked not
  re-verified on 0.1.10; `deployment.md` marks the sandbox runtime image
  as the chart's built-in default, not an observation; ADR-007 (console
  client mode), ADR-008 (SDK scoping) and ADR-009 (defaults) carry
  dated corrections; `overview.md`, `apps/backend/AGENTS.md` and
  `agent-profile.md` gain the `kube/` module and the accurate
  SDK-import rule; the boundary-reviewer agent and the CLI runbook
  (`providers.md`) are corrected (M19-a wrap-up sync).
- infrastructure: `infra/dev-install` can make the console OIDC client
  confidential (`CONSOLE_CLIENT_CONFIDENTIAL=true`, opt-in, default
  `false`), so the backend's `client_secret_basic` reserved-character path
  can be exercised against a real Keycloak instead of only in unit tests
  (the flag-on live rows then passed: byte-equal secret, SPA login with
  admin, idempotent re-run). The
  `realm` step flips `agents-jukebox-console` to `publicClient: false` at
  reconcile time (the tracked realm template keeps the public default),
  then reads the secret Keycloak generated for it (`GET
  /clients/{id}/client-secret`) and creates or patches Secret
  `agents-jukebox-console-client`/`client-secret` — only when the value
  differs, rotated once with `POST` if the read is empty, by pipe and
  never printed or stored outside the Secret — so a re-run changes
  nothing and a Credentials-tab *Regenerate* is picked up by
  `install.sh realm`; the `console` step then renders the conditional
  `console.auth.clientSecret` block and `verify` asserts the confidential
  state secret-free. `params.env.example`, `infra/dev-install/README.md`,
  `infra/dev-install/providers.md` and the deployment/Keycloak
  configuration docs document the flag, the `realm`-before-`console`
  order, the recovery path and the CLI client-auth consequence; flag-off
  installs render exactly as before (#255, M19-a).
- docs: the two ratified ADR amendments are written — ADR-012 records that
  the console never enables or pre-flights gateway credential admission
  (#212: create-legs-only `502 credential_rule_l4_only` on both gateway
  message clauses, fixed copy, gateway text log-only, no escape hatch or
  probe, the operator remedy in `deployment.md`) and ADR-013 records the
  single theme source (`useTheme()` in `App`, `ThemeContext`'s
  non-throwing `'light'` default, `readTerminalTheme()` at flip time,
  in-place `term.options.theme`); `status.md` marks both ratified.
- docs: `status.md` rewritten for M18 — the milestone's nine issue rows,
  its gate and browser/live evidence, the M18 live rows added to the #268
  release gate, the residuals and the owner actions; `overview.md` now
  states the delivered terminal theming (#260), the banner/reconnect split
  (#159), the agent page's store-truth probe (#187) and the clean
  sharing-draft rule (#137); `overall-plan.md`'s M18 row and Phase 4
  naming match the milestone split, and `lessons.md` gains the Helm 4
  lint and gateway L4-only credential facts (M18 wrap-up sync).
- docs: `status.md` and `overall-plan.md` now match the 2026-11-27 project
  audit — M18, M19-a/b/c and M20 with their issue sets, #249 (M19-a) and
  #112/#113 shipping in 0.6.0, the M16/M17 live rows as the #268 release
  gate, the #269 back-merge and the #270 checklist, the #271 multi-replica
  tracker, and the closed #188/#160; PR #33's S10 spike landed as PR #272
  (#267 item 1).
- administration: the harness catalog can add (re-create a missing key) and
  delete rows from the UI; the create modal offers only the fixed five keys
  with no catalog row, and the delete confirmation surfaces the
  `harness_in_use` refusal plus the boot-seed semantics (#199, M17).
- audit trail: every unsafe `/api` route emits exactly one structured
  `audit` line on its success path, after its mutation commits — 25 events,
  two exemptions (`/api/auth/logout`, `/term` ticket mint; the two agent
  routes that commit and then answer 502 before their success path
  emitted nothing at M17 — #263 adds their failure lines in M18), the
  acting user bound on the request's child logger by the
  auth gate (`actor`, `actorName`, `admin`);
  `harnesses.updated_by` (migration `017`) exposed as `updatedBy` on the
  admin list and shown on the catalog card; a route↔event coverage test
  keeps the vocabulary total (#194, M17).
- docs: spike S10 — Omnigent gap analysis
  (`docs/project/spikes/S10-omnigent-gap-analysis.md`), a desk spike recorded
  on 2026-10-12 with the build-vs-adopt verdict (pursue, don't adopt). It had
  sat on PR #33 since then; only the spike document is landed, and
  `overall-plan.md` now links to it.
- chart: optional private CA for an external PostgreSQL (#107, M16). Set
  `postgresql.caSecret.name` (and `.key`, default `ca.crt`) to an existing
  Secret holding the CA that signs the database server certificate; the
  console mounts exactly that key read-only at
  `/etc/agents-jukebox-postgresql-ca` and exports
  `NODE_EXTRA_CA_CERTS=/etc/agents-jukebox-postgresql-ca/<key>`, so
  `sslmode=verify-full` works against a private-CA database. Off when unset;
  the in-cluster, TLS-less path is unchanged. `NODE_EXTRA_CA_CERTS` is
  process-global — the CA also anchors the console's Keycloak HTTPS (token,
  JWKS); the gateway connection pins its own CA — and a rotated CA needs a
  documented console rollout restart (`docs/architecture/deployment.md` §
  PostgreSQL). Dev-install reads `POSTGRESQL_CA_SECRET` /
  `POSTGRESQL_CA_SECRET_KEY` from the params file because
  `helm upgrade --install --reset-values` erases a manual `--set`; a name or
  key the YAML 1.1 values loader would read as a boolean (`on`, `no`, `y`, …)
  is refused, and the generated values file double-quotes both scalars.
- credentials: relayed credential platform profiles are no longer frozen at
  creation (#191, M15). An admin `profileTemplate` PUT for a harness
  re-generates and pushes every existing credential profile of that harness
  in the same request (content compare; `updatePlatformProfile` with the live
  `resourceVersion`; import only when the live profile is missing; the PUT
  still answers the stored catalog row and never a report), a new
  `ops/cli.js credential-profiles` command converges `HARNESS_BINARIES` drift
  after a console upgrade (ids/counts only, exit 1 on failures, no
  stdin/flags, never wired into startup), and `GET
  /api/agents/:id/credentials` gains a derived `needsReEntry` boolean (also
  `AgentCredential` in `packages/shared`) rendered as a "Profile out of date"
  label: `true` means the live profile no longer matches the current
  composition (drifted or missing) and the user must replace the credential to
  re-enter its value. No stored column, no migration; a failed refresh is an
  id-only log line plus the marker, never `restartRequired` alone.
- agents: kept volumes (`DELETE /api/agents/:id?deleteData=false`) are now
  bounded, visible and reclaimable (#143, M15). A keep-data delete is
  refused with `409 kept_volume_limit_reached` when the agent OWNER
  already keeps `maxKeptVolumesPerUser` volumes (default 5, `0` = no
  bound; admins exempt for their own agents) — checked inside the delete's
  lock BEFORE anything is destroyed, so a refusal leaves the sandbox, the
  credentials, the PVC and the agent row untouched. An accepted delete
  records the kept PVC in a new `agent_kept_volumes` ledger (migration
  `014`, no foreign keys — the row outlives the agent) after the orphan
  PATCH and before the row delete; a ledger failure is a 500 with the
  agent row intact and a retried delete converges. The bound is the third
  column on the `quotas` singleton (`AGENT_MAX_KEPT_VOLUMES_PER_USER` /
  `agentLimits.maxKeptVolumesPerUser` are its boot seed/fallback), so an
  administrator adjusts it at runtime in Administration → Quotas. New
  routes: `GET /api/kept-volumes` (the caller's own rows),
  `DELETE /api/kept-volumes/:pvcName` (owner or admin, one PVC by name —
  the console Role still has no PVC `list`; unknown/not-yours/malformed
  are one byte-identical 404) and `GET /api/admin/kept-volumes`
  (`requireAdmin`, `?limit=` + `truncated`). The Agents page gains a
  *Kept volumes* panel with a confirm-and-purge modal (a 404 means
  already purged), Administration gains the cross-owner list, the Quotas
  form a third field, and the delete modal's stale "volumes arrive in 8.3"
  copy is replaced by what keeping the data actually does (including a
  purged-out-of-band stale row and the concurrency residual, both
  documented in ADR-010's 2026-11-24 amendment and the operator runbook).
- agents: an administrator can now filter the Agents page and
  `GET /api/agents` by owner with `?owner=<sub>` — an exact Keycloak user
  sub that applies to both the list and the `total`/`truncated` envelope
  (`total` is that owner's untruncated count); a non-admin's `owner` param
  is ignored exactly as if it were absent (never a 400), an unknown sub
  answers an empty 200 envelope, and a malformed admin value is 400
  `invalid_owner` before any store read. The page gains the matching
  admin-only control (trimmed exact sub, its own filtered empty state, a
  filter-scoped truncation notice) and clears the filter on unmount. An
  operator runbook in `docs/architecture/deployment.md` covers offboarding
  a departed user end to end: inventory by `sub`, stop → delete with data
  (which releases each relayed credential's provider and profile), the
  group-share cleanup, the 8 h stateless-session window and its rotation
  hard stop, and the no-owner-transfer decision (#195, M15).
- policy: an administrator save of the global network policy now pushes
  the recomposed ceiling to every running agent before the PUT answers —
  blocklisting a host during an incident takes effect on running agents
  without a recreate. The push reuses the one composition expression under
  each agent's per-agent lock (a 2 s wait, so an incident save does not
  queue behind a lifecycle holder), starts at most
  `AGENT_NETWORK_POLICY_PUSH_MAX_AGENTS` (100) pushes within
  `AGENT_NETWORK_POLICY_PUSH_BUDGET_MS` (45 s), and reports every candidate
  in the 200 body (`applied` / `failed` / `busy` / `gone` / `not_running` /
  `skipped`, with `restartRequired` set only on a failure). Non-running
  agents and a failed or unavailable push never cost the save: the row
  stands, the unattempted tail is named, and the Administration card
  renders the partial/unavailable report (the ceiling applies at those
  agents' next create, recreate or configuration save) (#192, M14).
- approvals: the Configuration tab can now show and revoke an agent's
  approved network rules. `GET /api/agents/:id/approved-rules` returns every
  stored chunk-scoped approval with who approved it and when (owner, admin
  and shared readers — the config-read matrix), and
  `DELETE /api/agents/:id/approved-rules/:host/:port` (owner or admin)
  deletes every stored row for one exact endpoint, recomposes the agent's
  policy and live-applies it when the sandbox is running — the incident
  response for a mistaken or prompt-injected approval, which was permanent
  before. A host another source still declares (an allowed host, the
  harness baseline, a shared provider, a relayed credential) keeps that
  source's own rule; a failure after the delete answers the fixed 502 and
  marks the change pending, and an idempotent retry converges. The tab
  groups the chunk rows by host:port, shows every approver and the other
  declaring sources, and gates Revoke on owner/admin (#193, M14).

### Changed

- infrastructure: the pinned OpenShell stack moved from 0.1.10 to
  **0.1.11** (#295) — chart
  `oci://quay.io/ai-openshell/charts/openshell:0.1.11` (tgz sha256
  `d1a1694e…d4a6`, identical on two pulls) and `@ai-openshell/sdk@^0.1.11`
  (its `client.d.ts` is byte-identical to 0.1.10's; the proto only gains
  fields). 0.1.11 carries upstream #6076, which resolves clock ticks
  without the rustix auxv path, so **sandbox egress works again on the
  cluster's 5.14 kernel** — probed PASS in a scratch namespace before the
  upgrade (`CONNECTED`, `POLICY_LOCAL`, a real `transparent_tcp_policy_denied`
  denial, the supervisor's `NET:OPEN ALLOWED`, zero auxv panics). The
  chart keeps 0.1.10's name/ref/values shape, still defaults
  `enable_gateway_service_routing: false` (the dev-install override
  stays) and adds an `agentSandbox.preflight` that requires the Agent
  Sandbox CRD (served here); offline renders declare it with
  `--api-versions agents.x-k8s.io/v1beta1`.

- security: the console's PVC write boundary is now admission, not RBAC
  (#256, M19-c) — the chart ships a cluster-scoped
  `ValidatingAdmissionPolicy` + `ValidatingAdmissionPolicyBinding`
  `<release>-<namespace>-console-pvc-guard` (`failurePolicy: Fail`, action
  `Deny`, unconditional: no value, no toggle) that matches only this
  release's console ServiceAccount in the release namespace, so every PVC
  `CREATE`/`UPDATE`/`DELETE` by that account is refused unless the claim is
  named `agent-*` and carries the `agents-jukebox.io/agent` label (on DELETE
  the existing object is checked, so the orphan relabel and the kept-volume
  purge are unaffected). The database's `data-<release>-postgresql-0` and
  the gateway's claims are out of a compromised console's reach;
  `console-role.yaml` keeps its verbs (`create` cannot be name-scoped in
  RBAC) and `get` stays namespace-wide as the documented residual. New
  offline test `infra/dev-install/lib/chart-console-pvc-guard.test.sh`;
  requires Kubernetes ≥ 1.30 (`admissionregistration.k8s.io/v1` GA), and
  `helm rollback`/`uninstall` remove both objects.
- infrastructure: `infra/dev-install` raises the OpenShell gateway's
  per-caller mutation admission ceiling to `10_000`
  (`[openshell.gateway] mutation_admission_limit_per_caller`, written as
  the nested map the 0.1.10 chart requires — a dotted scalar top-level
  key fails the render; the gateway's upstream-documented default stays
  `1000`) in both
  gateway values branches. The console calls the gateway as ONE service
  principal, so every user's create/start/stop spends the same bucket;
  the higher value buys headroom for one dev cluster and does not fix
  the never-expire unresolved-admission leak (#80). A new offline
  `infra/dev-install/lib/gateway-admission-limit.test.sh` pins the key
  in both branches, and `lessons.md`, a dated ADR-009 amendment and
  `deployment.md` § Gateway admission limit record the per-caller/
  per-replica semantics, the out-of-range clamp and the operator
  read-back (#145, M19-a).
- agents: the runtime's create-path and status-map warnings now go through
  an optional injected `warn` sink (default `console.warn`); `index.ts`
  repoints it at `app.log.warn` once the app exists, so production warnings
  reach the structured log stream and its credential scrubber instead of the
  bare process console. The `agent_busy` copy also stops promising "try
  again shortly" on both sides: an admitted but unresolved operation never
  expires (ADR-009), so the backend body and the SPA's lifecycle and
  approved-rule copy say a retry will not help until the operation resolves
  (#148, M19-a). The in-memory agent store also frees `sandbox_name` when a
  row is deleted (the unique index's cascade mirror), so a re-seeded fixture
  id can be re-created instead of failing with `AgentSandboxNameTakenError`.
- gateway facade: `GatewayClient.stopSandbox` / `startSandbox` now require
  the caller's at-most-once `requestId` instead of deriving one from
  workspace + sandbox name. The `deterministicStopRequestId` /
  `deterministicStartRequestId` helpers and their `??` fallbacks are
  deleted, so a caller that omits the id is a compile error rather than a
  silently replayed no-op stop/start inside the gateway's 24 h replay
  window; the agent runtime's per-transition `agentRequestId` is unchanged
  and both production call sites already passed it. Wire contract
  untouched (#144, M19-a).
- infrastructure: the pinned OpenShell stack moved from 0.1.5 to 0.1.10
  (#265, M19-a). The gateway chart is now `openshell-0.1.10` at
  `oci://quay.io/ai-openshell/charts/openshell`, with the images moving
  to `quay.io/ai-openshell`, pinned by the chart tgz's
  sha256 `a9adf388…5625`; `helm pull` now writes
  `openshell-0.1.10.tgz`, so one `GATEWAY_CHART_NAME` constant drives both
  `_gateway_chart_tgz` and its CI test. The backend moved to the public
  `@ai-openshell/sdk@^0.1.10` (it exports `.` and `./raw`), which removes
  the GitHub Packages token story entirely: `.npmrc` is deleted, the
  Dockerfile and both CI jobs no longer write an auth file or mount the
  `npm_token` build secret, Dependabot loses its npm registry block, and
  the console-image post-push check keeps only the `_authToken` scan. The
  facade change is the import specifiers plus two new `SandboxPhase` map
  entries (`suspending`/`suspended`), and the runtime projects a sandbox
  suspended out of band as `stopping`/`off` instead of `error` (start on
  it calls `StartSandbox`, discarding the frozen state). `lessons.md`
  gains a dated 0.1.10 section — the 0.1.6→0.1.10 contract audit, whose
  probe-required rows
  #249/#112/#144/#145 consume — and the current-state docs move with it:
  deployment (version table, step 3, SDK provenance and pinned runbook
  URLs), overview, the Keycloak OIDC recipe, the dev-install README and
  `providers.md` (the `--gateway-insecure` recipe is replaced by the
  `openshell-client-tls` trust anchor), ADR-008, a dated ADR-013
  amendment and the agent profile. The pulled 0.1.10 chart lints and
  renders with both `_write_gateway_values` outputs and with the escaped
  OIDC `--set` form (offline render gate). The dev cluster now runs
  gateway 0.1.10 (chart rev 3), and the SDK-0.1.10 console image passed
  the four-leg live check (login, create/start, `/term`, stop) plus
  invariants 1/2/6 at checkpoint 1 (2026-11-28).
- backend/platform: the control-char predicate, the two hand-rolled Kubernetes
  REST clients and the six route error handlers are deduplicated — one shared
  `hasControlChar` (`packages/shared`), one `apps/backend/src/kube/request.ts`
  (4 MiB response cap, pod-lifetime CA cache, per-request SA-token re-read,
  unchanged 10 s timeout) and one `routeErrorHandlerFor(label, invalidBody)`
  in `agents/access.ts` (the admin factory delegates; the agents' 429 branch
  stays in its wrapper). Wire contracts, log labels and the strict C1 presence
  predicate are unchanged (#185, M19-a).
- terminal: the xterm pane now follows the console's light/dark theme. Its
  palette is an `ITheme` resolved from PatternFly 6 tokens for the applied
  `pf-v6-theme-dark` class (no colour literals — ADR-013), and a toggle
  rewrites `term.options.theme` in place, so the emulator, its scrollback and
  the socket are never recreated; the M17 "Terminal colors are dark-only
  today" note is gone (#260, M18).
- administration, frontend: the remaining admin/quota UI lows are cleared
  (#189, M17). A failed quota save keeps the typed draft (the section no
  longer reloads) and carries a fixed sentence instead of the backend's
  validator text, Save is disabled while its PUT is in flight, the quota
  card title is a heading with each input `aria-describedby`-linked to its
  helper, and the policy/quota/kept-volume block sits in a gutter `Stack`;
  harness 400s are routed to the field their `invalid_*` code names by a new
  `mapHarnessFormError` in `lib/adminApi.ts` (the `harness_exists` /
  `harness_in_use` / unknown codes keep a fixed form sentence), with the
  volume-size helper saying it applies to new agents only and the
  `defaultCommand` helper naming the next fresh terminal session. The Agents
  header shows "X of Y agents · N of M running" from `GET /api/quotas`,
  refetched on a 30 s timer (skipped while the tab is hidden) and after a
  lifecycle status transition, Create is `aria-disabled` with a cap tooltip
  at the agent limit (`0` = no cap stays enabled), the terminal pane's
  inline sizes became PF utilities and one page-local modifier class, and
  the terminal states that its palette is dark-only (the PF-token xterm
  theme is deferred to M18). No backend change; `running_limit_reached`
  keeps its deliberate server copy.
- harness catalog: invariant 5 now states what the code enforces — one
  catalog entry per harness key, always a full digest pin, the registry an
  administrator's choice (two keys may share an image, a private mirror is
  legitimate), the five `quay.io/guimou/<box>` seeds as shipped defaults,
  and a catalog image change security-sensitive and audited (#197, M17).
  No enforcement changed; the code already admitted any registry.
- term: the harness catalog's `defaultCommand` now reaches the terminal
  bootstrap (#198, M17) — a non-empty catalog value is the pane's argv;
  empty, missing, or a value whose first word is a shell reserved word or a
  builtin that would shadow, replace or block the harness falls back to the
  compiled `HARNESS_CLI` word; the value takes effect on the next fresh tmux
  session, and the presence manifest counter now compares against the same
  `argv[0]`.
- chart: the in-cluster PostgreSQL now ships a default-on ingress
  NetworkPolicy (#100, M16). `agents-jukebox-postgresql` admits 5432/TCP
  only from this release's console pod (same namespace, `podSelector` on
  `app.kubernetes.io/component: console` + `name`/`instance`); it adds no
  egress rule and selects only the PostgreSQL pods, so the OpenShell sandbox
  policies are untouched. Defence in depth independent of the gateway: a
  sandbox supervisor (allow-all egress at the Kubernetes level), a debug pod
  and an operator's `psql` pod are now denied. `oc port-forward` remains the
  operator route (kubelet-injected, not evaluated as pod ingress; live row
  R7a on the deploy cluster's OVN-Kubernetes — a blocking CNI takes the same
  value + re-install); for pods/jobs set
  `postgresql.networkPolicy.enabled=false` — dev-install
  `POSTGRESQL_NETWORK_POLICY_ENABLED=false` in the params file — and
  re-install (a manual `--set` is erased by `--reset-values`). Off
  automatically with `postgresql.enabled=false` (external database).
- security, auth: the #74 review lows are closed (#105, M16). `oauth_states` is
  hard-capped at 1000 rows with an insert-and-trim (two statements; the
  soonest-to-expire rows are dropped first, the 003 index covers the sort) — no
  migration, and the expiry sweep stays; a repeated callback query parameter now
  answers the unified 400 `invalid_callback` body instead of Fastify's default;
  the terminal-ticket mint validates its ignored body with a route schema
  (body-less and `{}` stay 200; an extra key, array or JSON string is 400
  `invalid_body`, Fastify's Ajv `removeAdditional` default disabled app-wide so
  `additionalProperties: false` rejects rather than strips).
- terminal: the `/term` bootstrap threads an `AbortSignal` through
  `gateway.execStream` and stops the remaining tmux-ensure calls when the client
  leaves (debug only; a completed single-step bootstrap keeps the existing
  attach-then-cancel path), and a failed session emits one error record instead
  of two (the in-band error frame and 1011 close are unchanged).
- auth, docs: logout keeps Keycloak's confirmation page — `id_token_hint` would
  need a server-side ID token, which ADR-011's stateless session rules out — and
  the Basic-client reserved-character row is tracked in #255; the route wiring is
  one exported `registerRoutes` called after the rate-limit registration (the
  enumeration sentinel keeps its explicit list: a new route module adds its
  URLs as part of its issue).
- auth, chart, docs: `/term` upgrade tickets are PostgreSQL-backed now
  (#101, M16). A `term_tickets` table (migration `016`) holds only
  `sha256(ticket)` — never the ticket (invariant 4) — and the upgrade consumes
  a row with one atomic `DELETE … RETURNING`, so a ticket minted on one console
  replica is consumable on another and stays single-use under concurrency. The
  30 s TTL is unchanged; expired rows are purged on every mint (the actual
  bound — the TTL alone bounds nothing) plus the login sweep, with no entry cap
  — `consoleLimits.ticketMaxEntries` and `TICKET_MAX_ENTRIES` are removed (no
  replacement, no new env var or chart key). The consume is bounded at 2 s on
  the raw upgrade socket and fails closed with the same raw 401
  `unauthenticated` on a rejection or timeout (never a hang); a store outage
  answers the mint's 503 `auth_unavailable`, never a 500, and the ticket never
  appears in a log line. `replicaCount: 1` is unchanged: the remaining per-pod
  facts are #179's in-process locks, the revocation registry and the socket
  caps (`docs/architecture/deployment.md` § Console topology). `016` is
  additive and the console runs migrations at boot, so there is no separate
  upgrade step; a rollback leaves an inert table.
- release: the four version surfaces (`apps/frontend`, `apps/backend` and
  `packages/shared` `package.json`, plus the chart's `version` and
  `appVersion`) are back at **0.5.0**, the released version. The 0.5.0 bump
  had landed on `main` only, so every image built from `dev` reported
  `Version 0.4.0` in the footer — observed on the deployed M15 milestone
  image. The 0.6.0 cut now starts from `0.5.0`, not `0.4.0`.
- config: the config PUT's composition and live-apply (the one composition
  expression, the running-guard, the drift loop) moved into
  `agents/recompose.ts` so the new approved-rule revoke recomposes through
  the identical inputs and the compose-before-persist ordering stays in the
  PUT; behaviour is unchanged and the existing PUT suites pass as-is
  (#193, M14).
- chart, backend, docs: the 8.3 volume-review follow-ups (#140) — the
  chart now fails the render when `route.timeoutSeconds` cannot outlast
  `agentVolumes.bindTimeoutMs` (no new value; defaults unchanged, and a
  `route.enabled=false` render is unaffected), so a bind-timeout raise
  must raise the Route with it; the Bound wait treats an unparseable or
  `null` 200 body as transient (an all-transient wait still ends in the
  existing `bind_timeout`, naming the cause; `Lost` and definite statuses
  still abort); the `#139` ResourceQuota refuses a zero or fractional
  storage mantissa; `.markdownlint-cli2.jsonc` limits the Markdown sweep
  to tracked files; ADR-010's Decision points at the #79 mount-path
  amendment; the Keycloak OIDC recipe captures the release's values with
  `helm get values` and upgrades with `--reset-values -f` instead of
  recommending `--reuse-values`; and the quota docs and the 0.4.0 `#139`
  entry record that a `deleteData=false` volume no longer holds a cap
  slot while it still consumes `storageQuota.*` (#143).

### Fixed

- fix: the approved-rule approve path accepts the gateway's correlated L4
  draft shape (#249, M19-c) — an endpoint with `protocol ''` (a plain
  host:port rule) may carry `enforcement: UNSPECIFIED` and the request
  approves, so a real denial draft records a row and the gateway merges
  the rule live. The exception is correlated per endpoint (both fields
  from the same endpoint); everything else still answers the unchanged 400
  `network_request_unapproved_field` for every caller, admins included —
  `AUDIT` anywhere, `UNSPECIFIED` with a non-empty `protocol`, non-empty
  `allowedIps`, a non-empty `protocol`, `tls`/`access` presets, L7 `rules`,
  and any other populated field. No frontend or wire-shape change
  (`protocol` stays off the wire; the accepted endpoint carries
  `enforcement: 'UNSPECIFIED'` for information, so `unapprovableFields` no
  longer lists it). Live 0.1.11 probe: the approved host connects, an
  unrelated out-of-policy host stays denied at connect time, and a fresh
  denial still drafts a chunk
  (`.omp/reports/live-probe-249-l4-unspecified.md`; ADR-012 § Amendment
  2026-12-02).

- docs: the #295 egress verdict — `v0.1.11`, the first release carrying
  upstream #6076, **restores sandbox egress on this cluster's 5.14
  kernel**. A scratch-namespace probe on 2026-12-01 (chart 0.1.11, node
  kernel 5.14.0-570.154.1, CLI 0.1.11 over mTLS + OIDC) got `CONNECTED`
  to an allowed host, `POLICY_LOCAL` on the gateway's policy endpoint, a
  real `transparent_tcp_policy_denied` denial for a host outside the
  policy, the supervisor's `NET:OPEN [INFO] ALLOWED … engine:opa`, and
  zero `auxv` panics. `deployment.md` and `lessons.md` state the fix;
  `aj-dev` moved to 0.1.11 on 2026-12-01 and the network rows (#227, #302,
  #229 B/C) then ran and passed.

- fix: a harness catalog `serviceName` longer than 19 characters is
  rejected at PUT/POST instead of failing the agent's first start (#322,
  M19-b) — the OpenShell 0.1.10 gateway caps a sandbox routing service name
  at 19 (`[invalid_config] service must be at most 19 characters for sandbox
  service routing`), so the shared bound and its RFC 1123 pattern tighten
  from 63 to 19 and the console message follows; a legacy row in the old
  20–63 range declares no exposure (the agent just offers no app) rather
  than a start that answers a constant `502`. Boundary tests pin 19
  accepted / 20 rejected, frontend validation follows the shared constant.
- fix: the exposed-app proxy resolves the service address from
  `applicationUrl`, else `url`, else `gatewayUrl` (#321, M19-b) — on
  gateway 0.1.10 with gateway service routing and no public application
  address, `applicationUrl` is empty by design and the routed host is in
  `url`/`gatewayUrl`, so the console used to answer `503 app_unavailable`
  for every exposure even though the gateway served it. A candidate whose
  hostname is the configured gateway address (the `domain: false` shape) is
  never dialled; the unit test pins the 0.1.10 response shape. All ten
  #113 live rows (plus two probes) pass on the deployed image (2026-12-01).
- dev-install: the gateway release now enables gateway-mediated service
  routing (#320) — the `openshell-0.1.10` chart disables it for Kubernetes
  by default, and with it off an exposed service has an empty
  `applicationUrl`, so #113's `/apps/:agentId/*` proxy answered `503
  app_unavailable` without dialing (the gateway: "No public URL is
  configured for this service"). Both gateway-values branches carry the
  key, the shell test pins it as a bool, and `deployment.md` states the
  default and the symptom; the gateway server certificate already covers
  `*.openshell.localhost`, so no SAN or DNS change is needed.
- fix: M7 hardening leftovers (#99, M19-c) — explicit `dotfiles: 'ignore'`
  on `@fastify/static`; a `.dockerignore` that also prunes secret-bearing
  files at any depth (`.env`, `.env.*`, `*.pem`, `*.key`) plus `docs/`,
  `infra/` and `.github/` from the build context; both Dockerfile stages
  pinned to the `node:22-slim` digest with an `--ignore-scripts` pnpm
  install; the CI `postgres:16` service pinned by digest; `STATIC_DIR`
  folded into `BackendConfig` and `path.resolve`-safe; the gateway
  client-secret file read through the shared trimming reader (a trailing
  newline can no longer become `invalid_client`); the chart rejects
  `postgresql.username` / `postgresql.database` values that pg's URL
  parser cannot round-trip (defaults unchanged); operator docs stop
  echoing typed secrets under `set -x`; invariant 6 now states its
  sandbox-create-spec scope explicitly (the console DB Secret mount and
  the PostgreSQL password env remain ADR-013 platform wiring). Tests cover
  the dotfile, traversal-status, config-resolution, migration-rollback and
  secret-trim paths.
- agents: `getAgentWithShares` reads the agent row and its shares in one
  aggregated statement (#134) — a found agent costs one round-trip instead of
  two. The `AgentWithShares` shape, the share ordering, `grantedBy` and the
  ISO-8601 `createdAt` strings are unchanged, an agent without shares still
  reads `shares: []`, and an unknown id still answers the same 404 after that
  one statement (a malformed id keeps its pre-SQL short-circuit). Not a timing
  claim beyond the removed round-trip.
- admin: the shared-provider registration modal's available-provider
  listing no longer re-reads the gateway's platform profiles on every
  request (#208) — the profile listing is cached for 30 s, so an
  Administration page reload inside the window costs no gateway
  round-trip, concurrent loads share one read and a failed read is never
  cached (the next load retries). The registration itself keeps its live
  read, so a profile imported a moment ago stays registrable immediately,
  and a successful registration drops the cached listing. No wire change.
- agents: the three owner mutations are owner-scoped in the write itself
  (#133, M19-c) — `PATCH /api/agents/:id` (`updateAgent`), `DELETE
  /api/agents/:id` (`deleteAgent`) and `PUT /api/agents/:id/shares`
  (`replaceShares`' `owned` CTE) carry the loaded row's `owner_sub` in the
  same statement that writes, and the store's owner argument is required, so
  a row whose ownership changed after the authorization read can no longer
  be renamed, deleted or re-shared. A zero-row write answers the existing
  `404 agent_not_found` (the share list's `AgentNotFoundError`); this also
  tightens one sub-case — an empty share list on a row the caller no longer
  owns moves from `200 []` to `404` — a defense-in-depth tightening,
  unreachable today (a non-owner is refused before the store) and
  disclosure-reducing; the 403 owner-load path, the `#179` in-lock
  re-checks, the audit lines and the status/body matrix are unchanged, and
  no transaction or lock is added.
  Real-PostgreSQL cases flip `owner_sub` out of band between the load and
  each write. Defense in depth for the #78 review's low finding — no
  ownership-transfer feature is introduced.
- chart: `infra/helm/agents-jukebox/values.schema.json` now type-checks the
  opt-in `maasProxy` block (#230) — `enabled` boolean; `host` a bare DNS
  hostname or `""`; `port` `1..65535`; `timeoutSeconds` an integer
  `1..86400` (a non-integer would render the Route annotation as `0s`);
  `bodyLimitBytes` `1024..67108864`, `upstreamTimeoutMs` and
  `requestTimeoutMs` `1000..600000`, `maxInflight` `1..256` (the proxy's
  own fail-loud boot ranges); and `resources` an object. A typo now fails
  `helm template`/`helm upgrade` naming the key and the bound/kind before
  anything is applied, and the dev-install render test
  (`infra/dev-install/lib/chart-values-schema.test.sh`) covers a valid
  block plus the body-limit floor, a non-integer timeout, `port=0` and a
  non-hostname host (#308, M19-c).
- kept volumes: `GET /api/kept-volumes` is bounded like the other lists
  (#251, M19-c) — `?limit=` goes through the shared list parser (default
  and clamp `AGENTS_LIST_MAX` = 500; anything that is not a positive
  integer → 400 `invalid_limit`), the response carries `truncated: true`
  exactly when more of the caller's rows exist than fit in one list, and
  the owner page renders that notice instead of silently cutting the
  ledger. The store read bounds the query (`LIMIT limit + 1`) so a ledger
  at the 10 000 `maxKeptVolumesPerUser` ceiling can no longer return every
  row in one response; the admin list, ordering and authorization are
  unchanged.
- backend: every shared-registry listing is bounded — the provider and
  volume lists behind `GET /api/admin/shared-providers`,
  `GET /api/admin/shared-volumes`, the any-session `GET /api/shared-volumes`
  and `GET /api/agents/:id/shared-providers` cap at
  `SHARED_REGISTRY_LIST_MAX` = 100 rows (a hard cap, no pagination, so the
  wire shape is unchanged); the orphan sweep's provider-name exclusion set
  stays deliberately unbounded (#209, M19-c).
- fix: relayed ccbox credentials follow the deployment's MaaS Anthropic
  base (#302, M19-b) — the credential relay now composes each endpoint's
  path from the shared env's `JUKEBOX_ANTHROPIC_BASE_URL` (read once at
  console boot): `/maas/v1/**` when the opt-in translating proxy is
  enabled, `/v1/**` otherwise, so a ccbox credential created through the
  console is no longer denied at connect time by the proxy's path scope.
  The other four harnesses stay byte-identical, a catalog profile
  template's own `endpoints[].path` still wins, and
  `ops/cli.js credential-profiles` composes the same value (and fails
  rather than converging with the wrong path). The console snapshots the
  ConfigMap at boot and fails its start when the ConfigMap is absent or
  unreadable, instead of silently composing `/v1/**`; a hand-edited key
  keeps that snapshot until the next start. An existing ccbox
  credential shows `needsReEntry` until it is re-entered or converged.
  Live: a console-created relayed credential completes a turn through the
  proxy (`RELAY-OK`, 2026-12-01).
- fix: cxbox runs codex with its inner sandbox disabled (#119, M19-b) —
  the codex shim passes `-c sandbox_mode=danger-full-access`, because
  codex's bubblewrap sandbox cannot start inside an OpenShell sandbox
  and logged a startup warning; the OpenShell filesystem/network policy
  is the boundary (AGENTS.md invariants 1/2), so the inner sandbox only
  duplicated it. Approval prompts (`approval_policy`) are unchanged. The
  issue's `CODEX_MANAGED_PACKAGE_ROOT` lead is closed: the npm launcher
  overwrites that variable with its own package root. Live: a cxbox start
  shows no bubblewrap warning (2026-12-01).
- dev-install: `install.sh verify` detects a stale
  `agents-jukebox-console-client` Secret — with
  `CONSOLE_CLIENT_CONFIDENTIAL=true` it now compares the Secret
  byte-for-byte (through pipes, value never printed) with the web client's
  current Keycloak secret, so a Secret left behind by an earlier install
  fails the step naming `install.sh realm console` (the step that owns the
  value) instead of silently pairing `agents-jukebox-console-web` with the
  wrong secret and 401ing `invalid_client`; an unreadable Keycloak secret is
  reported separately as a read failure, and verify still never rotates
  (#300, M19-c).
- chart: `infra/helm/agents-jukebox/values.schema.json` validates
  `agentLimits.maxPerUser` and `agentLimits.maxKeptVolumesPerUser` at render
  (integer `0..10000`; `0` = no limit/bound), so an out-of-range or
  non-integer value now fails `helm template`/`helm upgrade` naming the key
  and the range before anything is applied instead of rendering cleanly and
  then crash-looping the console at boot; the dev-install render test
  (`infra/dev-install/lib/chart-values-schema.test.sh`) covers both keys
  (#253, M19-c).
- infrastructure: the confidential-console secret sync now fails closed
  after the 2026-11-29 conformance review — the public-client guard reads
  only jq's verdict through a pipe, so the just-flipped client
  representation (which can carry `.secret`) never lands whole in a shell
  variable; a failed `oc rollout restart` after a changed Secret is fatal
  instead of being swallowed by step_realm's errexit-suppressed tree and
  reporting `reconciled`; a failed byte-compare read can no longer fake
  `unchanged` on a fresh namespace, and `secret_apply` refuses an empty
  manifest so a last-moment read failure cannot patch the Secret to an
  empty value (#255, M19-a).
- infrastructure: `install.sh realm` no longer pushes a chosen secret into
  Keycloak for the confidential console client — RHBK answers `PUT
  /clients/{id}/client-secret` with 404 and ignores a `secret` field in
  `PUT /clients/{id}`, so the first flag-on dev-install died after the
  reconcile had already flipped `agents-jukebox-console` confidential,
  leaving the console without the value it had not rendered yet (SPA
  login 401). The step now reverses the sync: it reads the secret
  Keycloak generated (`GET /clients/{id}/client-secret`) and creates or
  patches Secret `agents-jukebox-console-client` only when the value
  differs, rotating once with `POST` if the read is empty and restarting
  the console when the mounted value changed; a still-public client
  fails with a named cause instead of a bare 404. The shell test covers
  equal/no-write, create, drift, one-POST rotation and the public-client
  failure; the dev-install README, `params.env.example` and the
  deployment/Keycloak docs describe the read-back, and `lessons.md`
  records the verified endpoint behavior (#255, M19-a).
- dev: `turbo.json`'s `dev` task now passes the exported `DATABASE_*`,
  `AUTH_*` and `OPENSHELL_*` variables plus `PORT`, `LOG_LEVEL` and
  `VITE_*` through turbo's `passThroughEnv` (dry-run verified with turbo
  2.11.7), so strict mode no longer drops the documented local-recipe
  variables (#103); the host-run confirmation is still pending (owner
  row). CI gains a chart `helm lint` leg
  (`infra/dev-install/lib/chart-lint.test.sh`) and Dependabot now covers
  the pnpm workspace, GitHub Actions and the Dockerfile base image (#267,
  M18).
- term: a recovered automatic attach clears the terminal's "Connection
  lost — reconnecting" banner on the first output frame of the current
  socket generation, so the pane stops claiming a retry after it has
  reattached; the retry budget still resets only on the 15 s stability
  window (#159, M18).
- agents: the agent page now reconciles its loaded detail with the polling
  store instead of only painting the live status over it, so a deleted agent
  (or one whose share was revoked) no longer keeps rendering a usable page
  whose every action 404s (#187, M18). Once the list has loaded clean, an id
  missing from it — including beyond the #183 cap — earns exactly one detail
  re-read, and a stored `name`/`role` drift refreshes the detail too; a `404`
  lands on "Agent not found", a `200` on the missing-id path writes
  nothing (the name/role drift path applies the fresh detail), and a
  transient list error or a failed probe never blanks a page. Keyed on
  derived primitives, so one request per store transition, not per poll.
- audit trail: the config PUT's failed live apply and the recreate's failed
  create after the generation bump now emit their `agent.config` /
  `agent.recreate` `audit` line — with `outcome: 'live-apply-failed'` /
  `'create-failed'`, after the commit and before the 502 — while a refused
  mutation still emits nothing (#263, M18).
- presence: the presence collector no longer re-reads the catalog
  `defaultCommand` on every manifest sweep, so an unusable stored value falls
  back with exactly one warning per `/term` bootstrap instead of one per sweep
  per running agent, and the never-matching `harness_panes` pane-command
  annotation is removed (#262, M18).
- administration: the harness catalog's `harness_in_use` delete refusal now
  names the only possible remedies — delete the referencing agents or disable
  the harness. An agent's harness is fixed at create time, so "move them" was
  advice the API cannot follow (#199, M17).
- administration: the empty harness catalog no longer blames the database
  migration. A missing row means it was deleted after startup (or the boot
  seed did not run); a console restart re-creates missing keys from the
  compiled defaults, and the new Add harness action re-creates one on demand
  (#199, M17).
- admin: the global network policy form no longer loses or silently commits
  work (#186, M17). The allowlist draft survives an open/allowlist toggle (the
  PUT still carries `allowedHosts: []` in open mode), Save is disabled until
  the draft differs from the loaded policy — with a Reset and an "Unsaved
  changes" marker — so a no-op save can no longer freeze a deployment default
  into a database row, the first save over that default (`source: 'env'`) asks
  for confirmation first (Helm `networkPolicy.globalAllow` /
  `AGENT_NETWORK_GLOBAL_ALLOW` stops applying from then on), adding a host past
  `GLOBAL_NETWORK_HOSTS_MAX` (512) is refused in the chip input with fixed copy
  instead of surfacing as a raw 400, the section's `invalid_allowed_hosts` /
  `invalid_blocked_hosts` / `invalid_mode` / `invalid_body` 400s read as fixed
  sentences rather than the server's validator text, a refused save keeps the
  draft, and the card title is a heading.
- security: Keycloak group claims are compared as **full paths** end to end
  (#196, M16; ADR-011 amendment 2026-11-25), closing nested-group spoofing — a
  delegated manager of `/teamX` could mint `/teamX/agents-jukebox-admins` (or
  `…/devs`) and inherit the admin role or a group share while the mapper
  reduced every membership to its leaf name. The dev-install realm template
  sets the console client's groups mapper `full.path` (and the companion
  `full.group.path`) to `"true"`, the chart default becomes
  `/agents-jukebox-admins`, and `loadAuthConfig` refuses to start on an
  `AUTH_ADMIN_GROUP` without a leading `/`; migration `015` rewrites
  `agent_shares` group principals `name` → `/name` (the PK collision
  `devs`+`/devs` keeps `/devs`), drops a stored `/` and adds
  `CHECK (principal_type <> 'group' OR principal LIKE '/%')`; pathless or
  malformed group shares are now `400 invalid_shares` and the sharing UI says
  so. A share that genuinely meant a nested group is not recoverable and must
  be re-shared; existing sessions keep short names until re-login, which the
  cutover makes immediate by rotating the session secret (`deployment.md` §
  Full-path group claims cutover: realm step first, then the console).
- tests: the Administration quotas case (`renders the singleton values in all
  three inputs`) awaited only the section heading and then read the three
  inputs synchronously, so it raced the quotas fetch and failed ~15 % of
  full-suite runs (`Unable to find a label with the text of: Maximum agents
  per user`, #207). It now awaits each input the way its sibling case already
  did — the flake is gone rather than retried (five consecutive local runs
  green).
- credentials: a credential `DELETE` on an agent whose sandbox still exists now
  completes (204) instead of the fixed 502 `credential_delete_failed` — the
  teardown **detaches** the provider from the agent's sandbox
  (`DetachSandboxProvider`, OpenShell 0.1.5) before deleting provider →
  profile → row, so rotation (delete + create) works on a started agent. The
  detach is persisted but not installed into a running sandbox: the credential
  stops applying at the sandbox's next create/recreate, never live in place. A
  missing sandbox (`NOT_FOUND`) and an unattached provider (`detached: false`)
  are successes; a gateway refusal or a deadline abort keeps the shipped 502
  with the row kept and one `step: 'detach'` error log; the retry converges
  once the sandbox is gone — an abort clears on the next attempt, a refusal
  after the agent (and its sandbox) is deleted.
  Only the credential `DELETE` detaches: the agent `DELETE`, the create
  compensation and the orphan sweep are unchanged (#248, M15).
- agents: the agent `DELETE`'s credential teardown is now bounded by the
  request's single remaining Route budget — derived from the lock wait, the
  two sandbox-delete legs and the volume step (`agents/delete-budget.ts`,
  125 s at the chart defaults, inside the 130 s `route.timeoutSeconds`) —
  and starts a credential row's provider+profile release only while that
  budget funds both of its gateway calls plus the volume step's reserve. A
  step the budget cannot fund makes neither call and answers the fixed 502
  `credential_teardown_failed` with the agent row, the volume and the
  credential rows kept, so a retry converges; the orphan sweep now releases
  through the same shared helper (#236, M14).
- approvals: the pending network-request approve path now serializes per
  agent inside one console process, so two concurrent approvals of
  distinct chunks can no longer both pass the `MAX_RULES` guard and both
  record — the race that pushed the composed policy past its 512-rule
  budget and 502'd the effective-policy report, the config PUT live
  apply and every recreate; the second approval answers the shipped
  `409 network_request_rule_budget_exceeded`, and a bounded lock wait
  answers `409 agent_busy` (the refused approval never runs later). The
  lock uses its own `network-approval:` key space, so an approval never
  queues behind a lifecycle operation; the residual is the two-pod
  RollingUpdate window (#175, M14).
- config: the applied-config marker is now a compare-and-set —
  `markConfigApplied` stamps only the `configVersion` the sandbox was
  actually composed from (or that a config PUT actually wrote), so a config
  write landing during a create or a running-sandbox PUT leaves
  `restartRequired` true instead of silently clearing it; a refused stamp
  writes nothing and never bumps the version (#169, M14).
- agents: deleting an agent now releases its credential providers and
  profiles in the gateway (provider → profile per row, before the volume
  and the row, for both `deleteData` values); a failed release answers a
  fixed 502 `credential_teardown_failed` and keeps the row, the volume
  and the credential rows, so a retry converges. A credential create now
  joins the per-agent lock, so it cannot interleave an agent delete's
  provider-name read and teardown — the race that could orphan a
  provider holding the user's secret (the credential delete's own race
  against a concurrent create is closed by the `(#235, M14)` entry
  below). The `ops/cli.js orphans [--delete]` sweep (dry run by default,
  names only, registered shared providers excluded) releases the leaks
  earlier deletes left (#176, M13).
- credentials: a credential `DELETE` now joins the agent's per-agent
  lifecycle/config lock, so it cannot land between a concurrent
  credential POST's row insert and its provider create — the race that
  left a gateway provider holding the relayed secret with no
  `agent_credentials` row while the create answered `201` for a row
  already gone. Its row read moved inside the lock; a delete queued past
  the lock bound answers `409 agent_busy`, writes nothing and is
  cancelled rather than deferred, so a retry starts fresh, and its wait
  plus the two teardown RPCs stays inside `route.timeoutSeconds`
  (#235, M14).
- ui: four agent-console lows and an offline test baseline (#137, M18). A
  *clean* sharing draft now follows the server's share list when it changes
  elsewhere (renames still keep an unsaved draft), so Save can no longer
  offer to overwrite another writer's change; deleting the last agent moves
  focus to the empty state's Create agent button instead of `<body>`; the
  delete confirmation focuses Cancel rather than PatternFly's Close button;
  and `renderWithProviders` answers `/api/health` itself (new
  `{ health: 'failed' }` option) while delegating every other path to the
  `fetch` mock installed before render — else a `route_not_found` 404 — so a
  stub-less test's provider stack stays offline, and tests using
  `renderWithProviders` print no ECONNREFUSED lines.
- start/recreate: a credentialed shared-provider host that the gateway
  refuses because the rule is L4-only now answers `502 credential_rule_l4_only`
  with a fixed remedy sentence (previously a bare `502 agent_runtime_failed`
  that the console rendered as "Unexpected error"); the Start and Restart
  toasts show the copy, and `deployment.md` documents the gateway-side
  prerequisite (#212, M18).
- dev-install: the opt-in confidential console mode no longer makes the
  shared `agents-jukebox-console` client confidential — on the live RHBK
  that refused the operator CLI's device grant with 401
  `unauthorized_client` (#285). The realm template now declares a
  dedicated confidential `agents-jukebox-console-web` client (standard
  flow, no service account, no device grant, groups mapper), the console
  renders `console.auth.clientId: agents-jukebox-console-web` when
  `CONSOLE_CLIENT_CONFIDENTIAL=true`, and `realm` reads that client's
  Keycloak-generated secret into the unchanged Secret
  `agents-jukebox-console-client`/`client-secret`.
  `agents-jukebox-console` stays public with its device-grant attribute
  and the reconcile heals a realm an earlier flag-on run left
  confidential; `verify` asserts the web client confidential, the Secret
  key present and the public client still public, secret-free. Flag-off
  values are byte-identical to before and mount no Secret. `README.md`,
  `params.env.example`, `providers.md`, `keycloak-configuration.md`,
  `deployment.md`, `lessons.md`, ADR-007 and the operator resume skill
  document the two-client model (the CLI needs no client secret in
  either state).

### Upgrade notes

- Full-path Keycloak groups (#196) move three surfaces in lock-step and
  they are **not** atomic: run `install.sh realm` (the only writer of the
  console client's groups mapper), rotate the session-signing Secret, then
  run `install.sh console`. Rotating the secret invalidates every session
  (everyone signs in again) — it is what makes the cutover immediate for
  cookies minted with the old short-name `groups`; without it the stale
  window is bounded by `console.auth.sessionHours` (default 8 h) and those
  users lose admin/group-share access meanwhile. `install.sh all` cannot
  perform the rotation, so run `realm` and `console` separately at a
  cutover. Migration `015` rewrites stored group shares `name` → `/name`
  (the least-privilege reading — a share that meant a nested group must be
  re-shared) and adds a CHECK that makes a pre-#196 pod's short-name share
  write fail closed; the rollback is the realm flip back **as a pair** with
  the image/chart value, then the documented two-step SQL (drop the
  constraint, strip the leading `/`). Commands, the consistency matrix, a
  pre-check and the revert: `docs/architecture/deployment.md` § Full-path
  group claims cutover.
- A default-on PostgreSQL ingress NetworkPolicy (#100) blocks 5432 from
  every pod except the console — an operator's `psql` pod, a job in the
  namespace, a sidecar-style integration. `oc port-forward` keeps working
  (kubelet-injected traffic is not pod ingress; live row R7a on
  OVN-Kubernetes — if a CNI blocks it, the same value + re-install).
  Set `postgresql.networkPolicy.enabled=false` (dev-install:
  `POSTGRESQL_NETWORK_POLICY_ENABLED=false` in the params file) and
  re-install to opt out; the value must live in the values/params file,
  because `helm upgrade --reset-values` discards a manual `--set`.

## [0.5.0] — 2026-11-23

**M13 — Agent reliability.** The delete path never lies: a delete whose
sandbox removal is uncertain says so, a delete releases the credential
providers and profiles it relayed, and the sandbox-removal admission gets
the delete's own 45 s bound instead of the generic 15 s RPC deadline (the
chart's Route timeout rises to 130 s to cover it). A user whose share is
revoked while attached is told their access was removed, ccbox presence
classifies a working turn from Claude's real title glyphs, and Claude's
persistent `/sandbox/home` is proven live. All six M13 rows were verified
on the deployed milestone build; the 0.5.0 image adds the delete-admission
and Route-timeout fix above. ccbox model turns themselves stay blocked by
the upstream MaaS defect (#227); the done/error presence heuristic waits
on it (#229).

### Changed

- presence: ccbox's manifest pack now classifies claude 2.1.303's real
  working title spinner — `osc_title_working` accepts `✻`/`✶`
  (U+273B/U+2736) beside the braille/dial class, so a live ccbox turn
  reports `working` from the pane title instead of only from the
  bottom-line rule. claude emits no OSC 7501, so the manifest tier stays
  ccbox's only presence source and `done`/`error` (the done toast, the
  `Done, unseen` marker) remain unavailable for claude agents until #229;
  the pack records the herdr-port deviation in `notes` and bumps to
  `2026.11.21.1` (#216, M13).

### Fixed

- agents: deleting an agent now releases its credential providers and
  profiles in the gateway (provider → profile per row, before the volume
  and the row, for both `deleteData` values); a failed release answers a
  fixed 502 `credential_teardown_failed` and keeps the row, the volume
  and the credential rows, so a retry converges. A credential create now
  joins the per-agent lock, so it cannot interleave an agent delete's
  provider-name read and teardown — the race that could orphan a
  provider holding the user's secret; the credential delete's own race
  against a concurrent create is NOT closed and is #235. The
  `ops/cli.js orphans [--delete]` sweep (dry run by default, names only,
  registered shared providers excluded) releases the leaks earlier
  deletes left and is the remediation for #235 too (#176, M13).
- terminal: a live `4403` close (access revoked while attached) now
  shows an access-removed notice — warning variant, naming both causes
  (unshared from you or deleted, the frame carries no reason) — with no
  Reconnect, instead of the generic agent-404 copy; a fresh mint would
  answer that 404 and replace the honest notice. The mint-time 404 keeps
  the generic copy, and the agents list empty state now explains that an
  unshared or deleted agent leaves the list (#225, M13).
- lifecycle: a `DELETE` whose sandbox-removal admission hits the
  mutating-RPC deadline now answers `409 lifecycle_outcome_unknown`
  ("the agent was not deleted … reload the agent before retrying")
  instead of `409 agent_busy`; a start (or recreate's create leg)
  colliding with a not-yet-reaped workload Pod from a previous sandbox
  answers `409 agent_busy` instead of a bare 502; a lifecycle operation
  that enters the runtime or the lock — a start/stop/delete attempt
  (success or failure) or a failed recreate — best-effort stamps the
  agent row's `updatedAt` (pre-runtime refusals do not; a rename and
  recreate's generation bump move the column too, so it is not an
  activity signal); the delete sequence now loads the agent's credential
  provider names before removing the sandbox (#224, M13).
- lifecycle: a DELETE's sandbox-removal **admission** is now bounded by
  `agentRuntime.deleteTimeoutMs` (45 s) like the `waitDeleted` leg,
  instead of the 15 s generic gateway RPC deadline — on the 2026-11-23
  live cluster a merely slow controller admission was classified 409
  `lifecycle_outcome_unknown` on the first call and needed a retry, and
  the admission now gets the same bound as the wait. The chart's
  `route.timeoutSeconds` default rises 90 s → 130 s to cover the
  admission + wait + volume + lock legs. The #176 credential-teardown
  overflow (2 × 15 s per credential, up to ~600 s at the cap) is
  documented and still open in #236 (#236, M13 follow-up).
- docs: record the M13 live verification on the deployed build
  (`milestone-m13-reliability-e648248@sha256:95a15c35…`, 2026-11-23,
  namespace `aj-dev`): #153's Claude cwd/file row passes through `/term`
  (`/proc/<pid>/cwd` and a relative `!` file in `/sandbox/home`); #216's
  presence projects `idle → working → idle` and the badge renders in both
  themes; #225's revocation notice renders in both themes with no
  Reconnect; #176's credentialed delete returns the gateway providers and
  profiles to baseline and `orphans` finds nothing; #224's
  `lifecycle_outcome_unknown` and leftover-Pod `agent_busy` both fired
  live; #122's five timed deletes show no router 504 — each first call is
  the honest 15 s admission 409 `lifecycle_outcome_unknown` and each retry
  a 204 in ~0.1 s, with the row, sandbox and PVC gone (#122, #153, #176,
  #216, #224, #225, M13).
- docs: correct the MaaS inference facts after a from-scratch 0.4.0
  re-probe (2026-11-21, cluster 98hl9 / namespace `aj-dev`).
  `/v1/messages` streams terminate (`message_stop` present, 200 in
  0.60 s), ocbox answers end to end, and #124's stream hang plus #160's
  403 do not reproduce; the remaining ccbox blocker is vLLM rejecting
  Claude Code 2.1.303's inline `system` role with a 400 (#227).
- dev-install: `install.sh check` and every cluster-facing step now
  fail loud with a single clear message when `KUBECONFIG` is unset and
  `oc` is not already logged in to the target cluster — previously the
  check step answered with misleading per-item failures (missing
  cluster-admin, missing storage classes) against whatever default
  session `oc` picked up (#95, M11).

## [0.4.0] — 2026-11-12

First release of the Phase 3 portal. Agents are persistent records — a
PostgreSQL row, a private volume, a harness sandbox — created, configured,
shared and observed from the console, with per-agent network and
credential policies enforced by the gateway behind admin ceilings.
Keycloak OIDC login, agent presence and activity stamps in the UI, and
the M10.5 hardening bounds (abuse limits, real readiness probe, graceful
shutdown) complete the phase. The docs in this release describe this
shape as current (#96).

### Added

- Abuse bounds (#184, M10.5): a per-agent credential cap —
  `CREDENTIAL_MAX_PER_AGENT` (default 20, 0 = off) enforced by a counted
  insert (`insertAgentCredentialWithinLimit`, the `createAgentWithinLimit`
  exemplar: BEGIN → the agent row locked `FOR NO KEY UPDATE` → count →
  insert → COMMIT) at the same row-before-gateway position, answering
  `409 credential_limit_reached`; terminal websocket connection caps —
  `TERM_MAX_SOCKETS_PER_AGENT` (3, admins included) and
  `TERM_MAX_SOCKETS_PER_USER` (8, admins exempt from the per-user bound
  only, ADR-011) answered as a raw pre-handshake `503
  terminal_limit_reached`, a closed socket freeing its slot; the in-memory
  ticket map bounded at `TICKET_MAX_ENTRIES` (10000) with evict-oldest (no
  refuse-new path, `TicketStore` unchanged); and sub-keyed per-route rate
  limits (`@fastify/rate-limit`, 60 s buckets: start/stop/recreate 10/min,
  ticket mint 30/min, credential POST deliberately not limited) answering
  `429 rate_limited` in the unified error shape with a `Retry-After`
  header. Chart: the nil-safe `consoleLimits.*` env blocks. Admins are
  NOT exempt from the rate limits (D3).
- Agent list scalability (#183, M10.5): `GET /api/agents` returns the
  envelope `{ agents, total, truncated }` behind a hard cap
  (`AGENTS_LIST_MAX`, 500) with an optional clamped `?limit=N`
  (invalid → 400 `invalid_limit`; no offset — a second page is never
  fetchable); the runtime's `statusMap()` becomes a single-flight 3 s-TTL
  cache (one gateway sweep per window for the list, the running cap,
  `GET /api/quotas` and the presence collector) invalidated by every
  lifecycle mutation and serving the last-known map on a warm refresh
  failure; the pending-network-request sweep is bounded to 4 concurrent
  draft reads and evicts entries for agents absent from the list or
  deleted (the DELETE route now invalidates the agent's count entry).
- Activity stamps on agent cards (#204, M12 12.5): the state's age
  (`just now` / `Nm` / `Nh`, muted beside the presence chip from
  #201's `lastActivityAt`, null on missing/invalid stamps, future
  stamps clamp to `just now`) and a quiet long-turn pulse — PF's
  token-driven `m-thinking` modifier on the Working chip after 5 min,
  reduced-motion-safe by construction
  (`lib/stateAge.ts`).

- Real readiness probe (#182, M10.5): unauthenticated `GET /api/ready`
  racing a `SELECT 1` on the pool against a self-bound timeout
  (`READY_DB_TIMEOUT_MS`, default 2000, fail-loud at ≥ 5000 to stay
  under the probe's 5 s timeoutSeconds; 200
  `{status:'ready',checks:{db:'ok'}}` / 503 `not_ready` with a constant
  body — driver detail goes to the server log, never the anonymous
  route), the chart's readiness probe moved to it with
  `timeoutSeconds: 5`; liveness `/api/health` stays constant and
  DB-free.

- Graceful shutdown (#180, M10.5): SIGTERM/SIGINT stop the listener (new
  requests get 503), close live terminal sockets with RFC 6455 `1001`
  (the frontend auto-reconnects to the replacement pod), stop the presence
  collector and drain in-flight work within `SHUTDOWN_GRACE_MS` (default
  30 s, accepted 1000–120000, fail-loud) before the Fastify `onClose` hooks
  (pool `end`, `wss.close`); clean drain exits 0, an overrun force-exits 1.
  Chart: `preStop` 5 s endpoint drain + `terminationGracePeriodSeconds: 45`
  (`shutdown.graceMs`). `POST /api/agents/:id/start` and `/recreate`
  self-heal a missing agent PVC (a create cut between the row commit and
  provisioning) with the create path's size derivation — per-harness
  catalog `volume_size`, `AGENT_VOLUME_SIZE` fallback; shared claims are
  never re-provisioned.

- Agent presence UI (#203, M12 12.4): `AgentPresenceLabel` beside the
  card's pod-phase label (Working / Needs you / Done / Error / Idle,
  absent/null = neutral "—", stale = grey without the color accent, a
  `done` report newer than the principal's last view carries the
  "Done, unseen" marker, blocked carries its kind), a Terminal-tab
  presence banner on the agent page (blocked → warning with kind +
  harness msg, error → danger), blocked/done toasts with a 60 s
  per-agent-per-state rate limit, and per-principal client-side
  last-viewed tracking (`lib/presenceSeen.ts`).

- Agent presence foundation (#201, M12 12.2): OSC 7501 tap + collector,
  `agent_status` migration 013, `AgentSummary.presence`,
  `PRESENCE_POLL_MS`/`presence.pollMs` (0 = off).
- Screen-manifest presence fallback (#202, M12 12.3): when the OSC 7501
  tier is stale or absent, one bounded exec per agent per tick captures
  every live pane's title + bottom 25 lines and classifies them against
  Herdr-derived per-harness rule packs (`agents/presence/manifests/`,
  Apache-2.0 attribution in-pack); severity-max across panes, writes
  only `idle|working|blocked`, logs rule ids/counts — never screen
  text. tmux's pane-title fallback to the pod name (`<workspace>--<sb>`)
  is presented to the packs as "no title" (herdr's title rules abstain
  on an absent title),
  so a titleless shell pane cannot out-vote an unclassified harness
  pane; the manifest tier ages read-time at the volatile window and is
  cleared at session end; truncated captures parse their complete
  sections; capture lines are sliced at 1 KiB before evaluation.
- Terminal presentation (#205, M12 12.6): the Herdr font stack in xterm.js
  — self-hosted `JetBrains Mono` (primary, DECIDED 2026-11-06), `Geist Mono`
  and `Symbols Nerd Font` woff2 files with their OFL licences under
  `apps/frontend/src/assets/fonts/`. xterm 6.0.0 measures cell metrics at
  `open()` only, so the client loads both metric faces via
  `document.fonts.load` and then toggles the `fontFamily` option to force a
  real re-measure (plus a re-fit so the bridge gets corrected geometry);
  before the faces land the pane keeps fallback metrics — and the pane's
  OSC 0/2 title in the Agent page's Terminal tab header (shown while the
  agent is running, control characters stripped, length-capped, PF
  `Truncate maxCharsDisplayed` so a long title cannot widen the tab,
  accessible tab name stays "Terminal"). No ligatures: the
  `@xterm/addon-ligatures` addon cannot read bundled woff2 (plan review
  H5/r2 F4) and stays out.
- M12 planning (Agent presence): spike S16
  (`docs/project/spikes/S16-agent-presence.md`) and plan
  (`.omp/plans/`, gitignored) — OSC 7501 in-band agent status behind a
  tmux pipe-pane tap, Herdr-pattern screen-manifest fallback, presence
  UI, activity stamps and ghostty-grade terminal fonts (items 12.1–12.6).
  S16 run 2026-11-06 (ompbox leg): tmux `pipe-pane` taps OSC 7501
  byte-for-byte on the image's 3.7c; omp emits probe-free
  (idle/working/blocked kind+msg/done/clear; never `error`; `done`
  survives exit); pane-title state glyphs; transport verdict = 5 s
  file-offset poll; findings in the spike doc + `lessons.md`.
- Shared provider and shared volume registries with user attachment
  (#92, 10.3; ADR-010 + ADR-012 amendments 2026-11-06): migration `012`
  adds `shared_providers`, `shared_volumes` and the
  `agent_shared_providers` reference table. The registry key IS the
  handle everywhere: a volume's `pvc_name` is the create body's
  `sharedVolumeName`, `agents.shared_volume_name` and the
  `/sandbox/shared/<pvc_name>` mount suffix (DNS-1123 subdomain: dots
  legal, underscores not); a provider's `provider_name` is the gateway
  provider instance name (its `type` selects the platform profile the
  declared hosts and `envVar` are validated against); `display_name`
  is presentation only. Registration is metadata over something that
  already exists: a provider must name a live gateway provider instance
  whose `type` resolves to a platform profile (every declared host one
  of that profile's endpoint hosts on port 443, `envVar` one of its
  credential envVars — the console never creates a provider and never
  touches a value), a volume must be an existing PVC passing the four
  attachability checks — the `openshell.ai/sandbox-attachable: 'true'`
  label, the `openshell.ai/sandbox-attachable-workspace` label equal to
  the console's workspace, `ReadWriteMany` access, and no
  `agents-jukebox.io/agent` label (binding deliberately unchecked; a
  failed PVC lookup answers 500 fail-closed). Admin routes
  (`requireAdmin`): `GET`/`POST /api/admin/shared-providers` (+ `/available`
  live-instance picker over resolved profiles; 400
  `invalid_shared_provider`, 409 `shared_provider_unknown` /
  `shared_provider_exists`), `DELETE /api/admin/shared-providers/:providerName`
  (409 `shared_provider_in_use` — the `ON DELETE RESTRICT` FK),
  `GET`/`POST /api/admin/shared-volumes` (400 `shared_volume_pvc_missing`
  / `shared_volume_not_attachable`) and `DELETE
  /api/admin/shared-volumes/:pvcName` (409 `shared_volume_in_use`).
  User surface: `GET /api/shared-volumes` (any session, the create
  modal's picker), `GET`/`PUT /api/agents/:id/shared-providers` (read
  shared-visible, write owner/admin; the replace-set is bounded at 50
  names, validated registered + harness-compatible and rule-budget
  checked, written in one transaction, then
  `config_version` ALWAYS bumps → `restartRequired`). Composition: the
  create/recreate path mounts the shared volume and grants it in the
  filesystem policy, attaches the provider names to the spec, and
  admits the declared hosts into the effective network policy as source
  `shared-provider` (treated like `agent`, ceiling- and blocklist-
  filtered; provenance in the effective-policy and admin reports). An
  agent delete never deletes or relabels a registered shared PVC.
  Frontend: the Administration page's Shared providers / Shared volumes
  sections with registration modals (instance picker over live gateway
  providers; server PVC-check messages surfaced), the create modal's
  shared-volume select, and the Configuration tab's attach chips. Docs:
  `api.md`, `overview.md`, ADR-010 + ADR-012 amendments.
- Admin advanced policy panel with a per-agent override, the approval
  audit join and the #112 console deliverables (#93, 10.4; ADR-012
  amendment): migration `011` adds `agent_policy_overrides` (one row per
  agent: the raw policy YAML, `created_by` = the saving admin's Keycloak
  sub) and the additive `agent_approved_rules.origin` column (default
  `denial`). `GET /api/admin/agents/:id/policy` (`requireAdmin` +
  `loadAgentForUser`; a non-admin is 403 before any agent lookup) reports
  the composed fs/landlock + `network_policies` in one proto-camelCase
  dialect, per-host origins (the composer maps an advisor-origin approved
  chunk to the new `advisor` source), the #91 ceiling-provenance block
  (the `admin` origin label), the stored override, the audit trail (the
  gateway draft history joined on chunk id with the console rows — the
  console table is authoritative for WHO, the RPC corroborates when/what;
  the proto entry has no approver field) and the approved chunks' prover
  `validationResult` verbatim (bounded at 4096, never swallowed); a
  gateway failure degrades the history/chunks sections to `[]` with one
  warn and still 200s. `PUT /api/admin/agents/:id/policy-override` stores
  the raw YAML validated by the pure `policy/override.ts` (proto shape +
  S2 constraints: absolute paths, no `..`, no duplicates, <= 256 paths,
  `read_write` never `/`, `hard_requirement` pinned); a
  `network_policies` section is refused 400 — the override replaces
  filesystem/landlock/process only (OQ1) and applies at the NEXT recreate
  (S2 §6: filesystem policy is startup-only); the PUT makes no gateway
  call. `gateway/client.ts` gains the workspace-scoped raw
  `getDraftHistory` (no requestId — the proto request has none, so no
  bump-once). #112 (a): the review list renders each chunk's
  `rationale` as its justification; (b): the Administration page's policy
  advisor indicator (manual approval, gateway-wide, the 0.1.5 surface
  note); (c): origin labels across the panel and the composer. Frontend:
  the admin-only Policy tab on the agent page (`AgentPolicyPanel` —
  read-only YAML, editor + confirmed Apply, prover alerts, audit list,
  origin labels, ceiling block). Docs: `api.md` (both routes + the roles
  note), `overview.md`, ADR-012 audit-trail amendment.
- Global network policy in the database with an admin API and UI (#91,
  10.2; ADR-012 amendment 2026-11-04): migration `010` adds the
  `global_network_policy` singleton (`mode` `allowlist`/`open`,
  `allowed_hosts`, `blocked_hosts`, `updated_by` = the saving admin's
  Keycloak sub, `updated_at`). No seed row — the deployment default
  (`AGENT_NETWORK_GLOBAL_ALLOW`, the chart's `networkPolicy.globalAllow`)
  stays the fallback until the first admin save, so precedence is saved row
  > env > compiled-in `["*"]` and an upgrade never silently opens a
  restricted deployment. `GET`/`PUT /api/admin/network-policy` (both
  `requireAdmin`) read the effective state (`source: 'database' | 'env'`,
  `updatedBy`/`updatedAt` null on the fallback) and replace the whole
  document — entries trimmed/lowercased/deduped, a bare `*` refused (mode
  `open` is its representation), `allowlist` needing ≥ 1 host, `open`
  needing an empty allowlist. The blocklist is part of the ceiling with
  deny precedence: a host in it (or under a blocked `*.domain`) is never a
  rule, whatever the mode or an allowlist match says, and a host in both
  lists is blocked. `policy/network-ceiling.ts` is a 15 s TTL provider over
  the row that all four ceiling consumers read — the effective-policy
  report, the PUT-config live apply, create/recreate and the
  pending-review projection — so an admin edit needs no redeploy and the
  projection no longer disagrees after one (plan-review M1); the admin
  write invalidates it, a failed refresh serves the last-known ceiling plus
  one warn, a cold failure fails closed into the callers' sanitized 5xx,
  and it never falls open to `["*"]`. `EffectivePolicy.network` gains
  `globalBlock` and `globalAllowSource`, the effective-policy route
  decorating the source after composing. S11's apply semantics are
  unchanged (the ceiling composes at the next create, recreate or
  configuration save; nothing is pushed into a running sandbox). Frontend:
  the Administration page's Global network policy card — an
  allow-everything switch, allowed/blocked host chips with add/remove,
  Save with a success toast, the provenance line and the apply hint. Docs:
  `api.md` (both routes + the report fields), `overview.md`,
  `deployment.md` (precedence and TTL), ADR-012 amendment; the chart value
  is documented as the seed/fallback.
- DB-backed quotas and per-harness resources (#94, 10.5): migration `009`
  adds the `quotas` singleton — `max_agents_per_user` (superseding the
  deploy-time `AGENT_MAX_PER_USER`, which stays the seed/fallback applied at
  boot while the row has never been admin-edited, `updated_by IS NULL`) and
  `max_running_agents_per_user` (no env counterpart, starts at 0 = no cap).
  `POST /api/agents` reads the count cap from the singleton (the row-locked
  `createAgentWithinLimit` unchanged, admins exempt); `POST
  /api/agents/:id/start` — and `/recreate`, which deletes and re-creates
  the sandbox and is charged like a start — enforces the running cap
  against the AGENT OWNER's live projection (`running`/`starting` occupy
  a slot; a shared user's or another admin's start consumes the owner's
  slots, the exemption covers only an admin's own agents; a redundant start
  of an already-running agent is allowed through) with the new distinct 409
  `running_limit_reached` — `quota_exceeded` stays PVC-ResourceQuota-only
  and `agent_limit_reached` stays the count cap; a failed quotas read or
  status sweep fails the request (5xx, fail-closed). Admin surface:
  `GET /api/quotas` (any session,
  the caller's own owned/running usage from one store read + one
  `statusMap()` sweep) and `PUT /api/admin/quotas` (`requireAdmin`, integer
  bounds 0..10000, stamps `updated_by`/`updated_at`; an admin edit survives
  restarts and a later env change never clobbers it). Per-harness resources:
  the #90 catalog row's `volume_size` now reaches the PVC manifest
  (`provision` gains the override, falls back to the global
  `AGENT_VOLUME_SIZE`, re-validates the pattern) — CPU/memory were already
  catalog-driven by #90. Frontend: an Administration Quotas section (two
  numeric inputs, Save PUTs only the changed fields, success/failure toasts,
  load-failure alert) and a non-admin "N of M agents" header count on the
  Agents page (admins exempt; `0` = no cap renders the count only);
  `running_limit_reached` maps to the server's fixed copy in the lifecycle
  toast.

- Harness catalog in the database with admin CRUD (#90, 10.1): migration
  `008` adds `harnesses` — one row per harness key (the fixed five), the
  invariant-5 `name:tag@sha256:<digest>` image pin, `cpu`/`memory` limits,
  `enabled`, and the nullable `display_name`/`tag`/`digest`/
  `default_command`/`volume_size`/`profile_template` plus the #113 pair
  `exposed_port`/`service_name` (unconsumed here). Rows are seeded at boot
  from `DEFAULT_HARNESS_CATALOG` (`ON CONFLICT DO NOTHING`, so an admin edit
  survives a restart). `GET /api/harnesses` (any session) lists the enabled
  rows for the create modal; `GET`/`POST`/`PUT`/`DELETE
  /api/admin/harnesses` (the `requireAdmin` decorator's first production
  use) curate them — the write path validates the pin format, the bounds
  (display name ≤ 63, bare-lowercase `default_command` words, `cpu`
  cores/millicores, `memory`/`volume_size` sizes, port 1..65535) and the
  `profile_template` allow-list, so no credential value and no
  request-driven field (`id`/`envVars`/`host`) can be stored (invariant 3);
  `DELETE` answers `409 harness_in_use` while agents reference the row. The
  agent create path resolves image/resources from the row with the compiled
  defaults as fallback (existing agents on a disabled harness still start),
  and `POST /api/agents` refuses a disabled row (`400 harness_disabled`) and
  a key outside the fixed five (`400 invalid_harness`) — the server-side
  half of invariant 8. The credential relay (9.4) uses a non-NULL
  `profile_template` as its provider profile's base while the request's env
  var and hosts still drive the credential entry and endpoints. Frontend:
  the Administration page lists the catalog as cards with an edit modal, and
  the create modal fetches the enabled set (loading/error/empty states)
  instead of the static `HARNESS_NAMES` list.
- Composer hardening (#171, 10.4 follow-up): an `agent_approved_rules`
  row the #86 network composer cannot represent (an IP literal, a `*.`
  wildcard, or a port outside 1–65535) is now dropped with a
  caller-supplied report instead of throwing — the effective-policy
  report, the PUT live apply and every recreate keep working with a warn
  naming the agent and host (log-only; no wire field) where a directly
  inserted bad row used to brick all three with a sanitized 502.
  The baseline/agent fail-loud throws and the composer's own `MAX_RULES`
  (512) throw are unchanged, and the approve route now refuses with 409
  `network_request_rule_budget_exceeded` any approval whose ceiling-blind
  projection (baseline ∪ typed ∪ stored ∪ candidate) would cross the
  budget — every caller, admins included, before the gateway call and
  without recording.
- Pending network-rule review API (#111, 9.8): `GET
  /api/agents/:id/network-requests` and `POST
  /api/agents/:id/network-requests/:chunkId/{approve,reject}` surface the
  gateway's pending draft chunks to owner/admin/shared callers — the
  admin ceiling is the non-admin refusal, keyed on the CALLER's admin
  flag (an admin who owns the agent keeps the bypass); endpoint hosts are
  normalized with `normalizeAgentHost` before the ceiling check and the
  record, a host the #86 composer refuses (an IP literal, a `*.` wildcard
  — `unsupportedHosts` on the list wire) is refused 400
  `network_request_unsupported_host` for every caller, admins included,
  and the store filters unrepresentable endpoints instead of aborting the
  insert. The gateway service client drives the drafts via
  workspace-scoped raw RPCs with a deterministic chunk-decision
  `requestId` (mixed with the chunk's `reviewToken`, so a re-decide after
  a recreate is new intent, not a replay) and the bump-once retry; stale
  tokens and a chunk decided meanwhile answer 409
  `network_request_stale`. The review token is backend-only — never
  serialized to a response, never logged (redact paths + a sentinel
  test). Approved endpoints are recorded in `agent_approved_rules`
  (migration `007`, `approved-rules-store.ts`) after the gateway
  confirms — a failed record is absorbed, success never turns into an
  error — and the composer feeds the stored rows at the three
  composition sites (create spec, effective-policy report, PUT live
  apply). The decision response carries `decided` (the decided chunk's
  ceiling projection). The agent list carries `pendingNetworkRequests`
  (badge count, 15 s TTL cache with `Promise.allSettled`; `not_found`
  counts 0, a failing read omits the agent and warns once per sweep). An
  approval is a host change: the gateway merges the rule live,
  `agent_config` is not written and `restartRequired` is unaffected.
- Pending network-request review UI (#111, 9.8): the Configuration tab's
  `NetworkRequestsList` — one `Stack` sibling visible to every role
  (shared users decide too; the backend still refuses a non-admin's
  blocked-host Approve, invariant 8) — renders host:port labels, the
  drafting binary, the origin label, hit count/last seen (an em dash,
  never the current time, when the gateway never flushed a denial
  counter) and the prover text verbatim (never collapsed), the red
  blocked-by-policy label with a disabled Approve + sibling-ref Tooltip
  for non-admins, the red unsupported-host label whose Approve is
  disabled for every caller (the composer cannot represent it — an IP
  literal, a wildcard) and the `applyNote` info alert. `admin` rides the
  session (`AuthContext.isAdmin`) through `AgentPage` → `AgentConfigTab`,
  never the projected `agent.role` (an admin who owns the agent is
  projected `owner`). Approve POSTs immediately and adopts the computed
  decision response without a refetch — a request-sequence guard drops
  any poll that resolves after a decision, every row's buttons disable
  while one is in flight, and an approval whose `decided.blockedByPolicy`
  is true says the rule stays off the sandbox until the ceiling admits
  the host. Reject opens the bounded-reason `TextArea` modal (500-char
  ceiling) and surfaces its own failure inside the modal; a stale or
  decided-elsewhere (404) answer shows the reload copy and refetches,
  and an unmapped error falls back to the server's fixed message. The
  list refetches on mount and on a 15 s interval; the agent card carries
  the `pendingNetworkRequests` badge.
- Configuration tab (#89): allowed-website chips (harness baseline
  read-only from the effective-policy route, administrator-blocked
  entries disabled with a tooltip and blocked accessible name), env
  key/value rows with inline validation (reserved names rejected), the
  credential reference list with add/replace(delete+create)/remove and a
  write-only value that is never rendered, and the "Restart to apply"
  banner (Restart = recreate, owner/admin) driven by `restartRequired`.
- Credential relay (#87): `POST`/`GET`/`DELETE /api/agents/:id/credentials`
  relay an API key once to an OpenShell provider — the backend generates a
  harness-adapted provider profile (binaries from the shared
  `HARNESS_BINARIES` table, endpoints from the request's exact hosts, the
  request's env var as the placeholder name), imports it platform-scoped,
  creates the workspace-scoped provider with the value, and stores only the
  reference row in `agent_credentials` — the value is never a column, a log
  line (pino log scrubber), a pod spec or a response field; hostnames are
  exact (no wildcards), the five native CLI credential names are accepted,
  and writes bump `config_version` so `restartRequired` marks the next
  recreate, which attaches the provider by name.
- Agent env (`agent_config.env`) is merged into the sandbox environment at
  create/recreate (#88): shared env first, agent env wins except #85's
  reserved names (compose-time drop for pre-rule rows, key names only in
  logs), derived inference env and forced `HOME` last; a successful create
  marks the config applied via `markConfigApplied` — on `already_exists` the
  marker is left untouched so `restartRequired` stays true.
- Network allowlist composition into the OpenShell policy (#86, 9.3): a
  pure composer (`apps/backend/src/policy/network.ts`) merges the harness
  baseline (#71), the agent's allowed hosts (#85) and the approved-rule
  chunks (#111 feeds `approvedRules`; `[]` until then) under the admin
  ceiling (`AGENT_NETWORK_GLOBAL_ALLOW` / `networkPolicy.globalAllow`,
  default `["*"]` = open), and the result rides the inline create spec's
  `network_policies` (always emitted, `{}` when zero rules) and live
  applies on a running sandbox via the curated `sandbox.setPolicy`
  wrapper (`GatewayClient.updateNetworkPolicy`, full policy — S11 Q2:
  additions and removals apply live). `GET /api/agents/:id/effective-policy`
  (owner/admin/shared, matrix identical to GET-by-id) reports the composed
  policy with per-host provenance (`sources`/`allowed`/`blockedByAdmin`);
  hosts outside the ceiling are provenance-only, never rules (fail-closed).
  The PUT config path composes before persisting (a wildcard host is
  rejected `400 invalid_host`, nothing written) and live-applies to a
  running sandbox — success marks the config applied only when nothing is
  left pending (an `env` change is create-time only and keeps
  `restartRequired` true), a failure always bumps `configVersion`, and a
  PUT whose status projection degrades bumps when the request's hosts
  changed — so `restartRequired` stays honest. When the hosts changed
  and the sandbox is not running (a stopped sandbox is resumed by
  `start()` without recomposing; `projectAgentStatus` maps `stopped` to
  `off`), the route bumps `configVersion` too — the honest pending
  signal; the update leg is gated by row existence (a fresh no-row
  insert is already version 1 over applied 0), while a v0 row created by
  `markConfigApplied` still bumps.
  Composed rules reject wildcard hosts (S11 Q1 probes 4/5 — a wildcard
  never matches through the supervisor DNS-mapping path on 0.1.5);
  ceiling wildcards match subdomains only, apex excluded. Provisional
  ceiling until M10 10.2 (#90). Helm: `networkPolicy.globalAllow` +
  nil-safe `AGENT_NETWORK_GLOBAL_ALLOW` env.
- Spike S11 network-policy verdicts on 0.1.5 (#84): network rules apply
  live (filesystem/Landlock stay startup-only); the gateway service
  client drives the full pending-rule draft lifecycle (approve → live
  rule, stale tokens `FAILED_PRECONDITION`); in-cluster service names
  are DNS-ineligible from a sandbox; the advisor's in-sandbox surface is
  not shipped on 0.1.5; prover 0.1.5 needs homogeneous network rule sets
  (`docs/project/spikes/S11-network-policy.md`).
- Agent configuration storage and API (#85): migration `006` adds
  `agent_config` (allowed hosts, non-secret env, config/applied versions)
  and `agent_credentials` (reference rows only — never a credential value);
  `GET`/`PUT /api/agents/:id/config` (shared may read, owner/admin write)
  with strict validation — hostname/`*.domain` patterns, `^[A-Z_][A-Z0-9_]*$`
  env names, reserved names rejected, size limits, and a schema-level guard
  that rejects secret-shaped values; the response carries
  `configVersion`/`appliedGeneration`/`restartRequired`. Host policy
  changes apply live (S11 Q2, 2026-11-02); the store bumps
  `configVersion`/`restartRequired` only for an `env` change
  (credentials/approved rules are NOT live and still bump via
  `bumpAgentConfigVersion` — #85 amendment). The #86 route below is the
  exception: it additionally bumps when the hosts changed and the
  sandbox is not running.
- Agent definitions reference role aliases instead of pinned models:
  `.omp/agents/*` frontmatter now names `slow`, `plan` or `smol` roles
  (implementer, boundary-reviewer and acceptance: `slow`; reviewer and
  verifier: `plan`; blueprint-implementer: `smol`), resolved through the
  active config or `--config` routing profile. Switching profiles re-points
  every agent without editing agent definitions.
- `EnMaaS-free` and `EnMaaS-standard` model-routing overlays: a
  provider-independent picker-free pool with explicit agent overrides and
  free-only recovery, plus a restorable original mixed free/paid lineup.
  Normal defaults and authentication stores remain unchanged.
- Project-scoped omp model roles and issue-agent defaults for the approved
  cost-aware gateway trial; a pre-tool safety hook blocks destructive shell
  operations, agent-run Helm deploys, and direct edits to protected files.
- Agent runtime lifecycle (#80): `POST /api/agents/:id/{start,stop,recreate}`,
  all three `requireOwner: false` (owner, shared or admin may trigger
  them). `agents/runtime.ts` is the only path that creates an agent's
  gateway sandbox, from the inline create spec (`composeAgentCreateRequest`
  — image/resources from the harness catalog, merged shared+derived env
  with `HOME=/sandbox/home` forced last, the 8.3 filesystem policy,
  providers by reference; `workloadTemplate` is never set). `status`
  (`off`/`starting`/`running`/`stopping`/`error`) is now projected live
  from the gateway on every read (`projectAgentStatus`), never stored.
  `recreate` bumps `generation`, deletes the sandbox, then creates a
  fresh one — never the reverse order. Agent requestIds add a
  per-transition discriminator on top of (workspace, agent id,
  generation) so a repeated stop/start is not silently replayed stale
  from the gateway's 24 h success cache (ADR-009 amended); a bump-once
  retry and a stale-replay guard cover a poisoned or stale-replayed
  create. `DELETE /api/agents/:id` now removes the sandbox first (new
  `502 agent_runtime_failed` / `504 agent_runtime_timeout`, row and
  volume left untouched on either). New generated column `sandbox_name`
  (`agent-<13 hex>`, ≤ 19 chars — the gateway's own routable-name cap)
  and chart value `agentRuntime.deleteTimeoutMs` /
  `AGENT_SANDBOX_DELETE_TIMEOUT_MS` (default 45000 ms).
- Per-agent terminal (#81): `POST /api/agents/:id/term/ticket`
  (`requireOwner: false`) mints a single-use, 30 s ticket bound to the
  agent id and the caller's principal snapshot; opens
  `/term/:agentId?ticket=…`, which re-authorizes against the agent's
  current row at upgrade (closing the #74 TOCTOU gap for this path) and
  closes `4409` if the agent is no longer `running`. The harness
  bootstraps in the agent's `HOME` (omp is started with `--allow-home`,
  otherwise it moves itself to `/tmp`), in a tmux session named from the
  agent's stored `sandboxName` and shared by every authorized principal
  (ADR-004 amended). Frontend: the Open action on an agent card/page
  navigates to `/agents/:id` (enabled only while `running`) instead of
  staying permanently disabled; the Terminal tab there hosts the live
  terminal, with a status-matched empty state otherwise; `Terminal.tsx`
  gained an exponential-backoff reconnect state machine (1 s base,
  doubling, capped at 15 s, 5 attempts; its reset rule is corrected
  by #152, see Fixed).
- Agents UI (#82): agent list as cards with 5 s polling, empty/loading/error
  states and status-transition toasts; create, edit and delete modals (the
  delete data switch maps to `deleteData`). Agent page `/agents/:id` with a
  Terminal tab (empty until 8.5) and a Sharing tab for owner/admin (user
  `sub` or group). Start/Stop/Open were disabled pending #80, which wires
  them up (see above). Any mid-session 401 from the agent API now returns
  to the login page (`auth:unauthorized`, #106 item 1).
- Private volume per agent (#79): the backend creates one RWX PVC
  `agent-<id>` through the Kubernetes API on `POST /api/agents` (waits
  for `Bound`, rolls back the PVC and the agent row on failure), mounted
  at `/sandbox/home` by `composeAgentDriverConfig` (OpenShell 0.1.5
  rejects a mount at `/sandbox` itself — ADR-010 amended), with a
  per-agent filesystem policy from `composeAgentPolicy`. `DELETE
  /api/agents/:id` now acts on `deleteData`: `true` deletes the PVC,
  `false` labels it `agents-jukebox.io/orphaned=true` for a cluster
  admin to reclaim later. New errors `502 volume_provision_failed` /
  `volume_delete_failed`. Chart: Role grants `get/create/delete/patch`
  (no `list`) on `persistentvolumeclaims` for the console ServiceAccount,
  `agentVolumes.*` values, a new Route `haproxy.router.openshift.io/timeout`
  annotation (`route.timeoutSeconds`, default 90s) sized to the worst
  case of create + Bound wait + one GET + rollback, dev-install requires
  the RWX storage class to bind Immediately.
- Per-user agent cap and namespace storage quota (#139): `POST
  /api/agents` now answers `409 agent_limit_reached` once a non-admin
  caller owns `agentLimits.maxPerUser`/`AGENT_MAX_PER_USER` agents
  (default 5, 0 = no cap, admins exempt), enforced by a row-locked
  count-then-create inside the same database transaction
  (`createAgentWithinLimit`). An optional, chart-owned namespace
  `ResourceQuota` (`storageQuota.*`, on by default in dev-install)
  backstops the cap across all users and the infra PVCs sharing the
  namespace; a create a quota rejects now answers `507
  storage_quota_exceeded` instead of the generic `502
  volume_provision_failed`. Runtime adjustment of the cap by a portal
  admin is tracked separately as #141. A `deleteData=false` delete keeps
  the PVC but drops the agent row — and with it the cap slot: a kept
  volume is **not** counted toward `agentLimits.maxPerUser` and still
  consumes `storageQuota.*` until a cluster admin reclaims it (#143).
- Agent API (#78): `GET`/`POST /api/agents`, `GET`/`PATCH`/`DELETE
  /api/agents/:id`, `PUT /api/agents/:id/shares` behind the session
  gate. Every by-id route goes through `loadAgentForUser` (owner, admin,
  shared): strangers and malformed ids get 404, and shared principals
  get 403 on rename/description, delete and shares. `status` is `off`
  until 8.4; `deleteData` is required and acted on by 8.3;
  `storageMode: shared` answers `shared_volume_not_registered` until the
  registry (#92). Store: `listAllAgents`, `AgentNotFoundError`. Routes
  in `docs/architecture/api.md`; ADR-011 amended.
- Migration `004-agents.sql` (`agents`, `agent_shares`), `agent-store`
  (create/get/update/delete, single-query visibility for owner ∪ user
  share ∪ group share, atomic `replaceShares`), shared types `Agent`,
  `AgentShare`, `StorageMode`, `PrincipalType`, `AgentStatus`,
  `AGENT_ID_PATTERN` (#77).
- Spike records S13, S14 and S15 (`docs/project/spikes/`), the M6
  spikes S-A (harness images under the launch path), S-B (Stop/Start
  continuity) and S-C (first MaaS call per harness), copied from the
  gitignored plans with their verdicts; code comments and S8 now point
  at them, and the dev-install scripts cite ADR-014 instead of a
  gitignored blueprint.
- M6 decision records: ADR-014, the dev environment is code — platform
  profiles and templates change only through `infra/dev-install` and the
  backend ops CLI, the Keycloak realm is reconciled per resource (never
  `partialImport`), secrets move by pipe only, and the ops CLI prints ids
  and counts only. ADR-004 amended: the #70 CLI shims are compile-time
  literal shell functions that read the inference env at run time and
  fall back to the bare CLI. ADR-012 amended: a credential env var is
  named what the CLI reads natively, profile `binaries` list the real
  egress executable (`/usr/bin/node-24` for qwen), and a rename needs
  the provider deleted and re-created after the profile update.
  ADR-013 amended: the console image is built by CI only (#115), the
  registry token is a BuildKit secret, and `console.image.tag` has no
  default.
- MaaS inference wiring per harness (#70): two optional shared-env keys
  (`JUKEBOX_LLM_BASE_URL`, `JUKEBOX_LLM_MODEL`, `MAAS_MODEL` in
  dev-install) drive a backend-derived per-harness template env
  (`apps/backend/src/launch/inference-env.ts`) and fixed CLI shims in
  the term bootstrap's wrapper script for qwen, codex and omp
  (`apps/backend/src/term/bootstrap.ts`). The six provider profiles are
  committed under `infra/openshell/profiles/` (no secret values).
  Verified live with gemma4: ompbox, ocbox and qcbox answer and run
  tool calls (qcbox after its provider was recreated with
  `OPENAI_API_KEY`); cxbox answers but its tool-call turn hangs (#125); ccbox is
  wired but deferred to #124 (MaaS's `/v1/messages` stream never
  terminates, `docs/project/lessons.md`).
- Dev-environment install recipe (#118): `infra/dev-install/install.sh`
  converges a namespace through `check`/`namespace`/`controller`/
  `gateway`/`realm`/`oidc-secret`/`oidc-enable`/`console-secrets`/
  `console`/`profiles`/`templates`/`verify`, reconciling the Keycloak
  realm per resource (never `partialImport`) and the six provider
  profiles/templates through a new backend ops CLI
  (`apps/backend/src/ops/`), run inside the console pod. No secret
  value is ever an argument, printed, or written under the repo.
  `shellcheck -x` on the recipe scripts joins the quality gate, and CI
  runs the recipe's unit tests (`infra/dev-install/lib/*.test.sh`).
- Console image CI (#115): `console-image.yml` builds and pushes
  `quay.io/rh-aiservices-bu/agents-jukebox` on `vX.Y.Z` tags and on branch
  dispatch (`<branch-slug>-<shortsha>`), registry token as BuildKit
  secret only, digest in the job summary.
- Per-harness network baselines (#71): `packages/shared` exports
  `HARNESS_NETWORK_BASELINE`, `HARNESS_NETWORK_BASELINE_COMMON` and a
  `harnessNetworkBaseline()` helper, derived from ccbox's
  `firewall-domains*.txt` (provenance commit recorded in
  `network-baselines.ts`), with a documented refresh script. Data only —
  M9 (9.3) composes it into the effective policy.
- PostgreSQL store (#73): `pg` pool, `DATABASE_*` env, advisory-locked
  numbered migrations at startup (fails loud), `postgresql.*` chart values
  (StatefulSet + PVC + Service, existing-Secret password, `externalUrlSecret`
  alternative), CI Postgres service container.
- Keycloak login on the console (#74): OIDC Authorization Code + PKCE
  flow (`src/auth/`), an HttpOnly signed session cookie (`@fastify/jwt`,
  8h default, `AUTH_SESSION_HOURS`), `GET /api/auth/{info,login,callback,me}`
  and `POST /api/auth/logout`, a single global gate rejecting every
  `/api/*` route except health and the four public auth routes plus an
  Origin/CSRF check on unsafe methods, admin role from the
  `AUTH_ADMIN_GROUP` groups claim, and short-lived single-use tickets
  (`POST /api/term/ticket`, 30 s, in memory) authenticating `/term`
  websocket upgrades before the handshake. Migrations `002-users.sql`
  (upserted at login) and `003-oauth-states.sql` (login state + PKCE
  verifier, consumed once). The backend refuses to start without a
  complete `AUTH_*` block.
  `console.auth.*` chart values (existing-Secret session/client secret
  references only), `docs/architecture/keycloak-configuration.md` and
  `deployment.md` updated for the console client's redirect/post-logout
  URIs and web origin.
- sardeenz-pattern UI shell (#75): `App.tsx` gates on connection and auth
  state, then renders the masthead (theme toggle, notification badge,
  user menu) and sidebar nav over `react-router` 7 (declarative mode),
  with `ProtectedRoute` guarding `/agents` and the admin-only
  `/administration`, a `Login` page driving `/api/auth/login` and
  surfacing every `auth_error` notice, a full-page `AccessDenied` for a
  403 session and a section one for a role mismatch, and `NotFound` for
  unmatched paths. Ported `ConnectionContext` (backoff health polling),
  `AuthContext` (session/expiry tracking against `/api/auth/*`) and
  `NotificationContext` (deduped notifications and toasts,
  `NotificationDrawer`, `AlertToastGroup`) from sardeenz onto React 19 +
  `fetch`. Theme preference is the SPA's only `localStorage` key
  (`agents-jukebox-theme`); the session stays solely in the HttpOnly
  cookie.

### Changed

- Docs sweep (#96, M11): the current prose now describes the shipped
  system — the `[M6]`–`[M10]` milestone markers stripped from
  `docs/architecture/overview.md` (including its header paragraph and
  the S12-settled service-exposure wording, now "once #113 wires it"), the
  backend AGENTS.md module layout stated as implemented instead of
  target, invariant 6's template-era clause replaced with the inline
  create spec, and CONTRIBUTING § Quality gate no longer claiming a
  CI docs gate (the pre-commit hook plus the local markdownlint run
  are the backstop). ADR-010/ADR-012 status lines carry the #183 /
  #177 amendments and the 2026-11-12 post-probe verdict; ADR-011 and
  ADR-013 gained their live-verified dates.
- Bounded console→gateway RPCs and PostgreSQL queries (#181, M10.5):
  every gateway facade call now carries a per-call deadline
  (`GATEWAY_RPC_TIMEOUT_MS` 15000 for reads/lists and the
  start/stop/delete admission legs, `GATEWAY_RPC_CREATE_TIMEOUT_MS`
  30000 for create/import/update; the two interactive exec streams stay
  unbounded by design) — a deadline abort on a mutating RPC classifies
  as 409 `agent_busy` (outcome uncertain, no automatic second attempt),
  and `listSandboxes`/`updateNetworkPolicy` moved to deadline-bounded
  raw RPCs with per-page loop defenses. The PostgreSQL pool sets
  `statement_timeout`/`idle_in_transaction_session_timeout`
  (server-side) and `query_timeout` (client-side) from
  `DATABASE_STATEMENT_TIMEOUT_MS` (10000) /
  `DATABASE_IDLE_TX_TIMEOUT_MS` (5000) / `DATABASE_QUERY_TIMEOUT_MS`
  (30000). Migrations run on a dedicated pool exempted from the workload
  `statement_timeout` (startup `options` GUC, no client query timer) so
  the advisory-lock wait and migration DDL stay unbounded. All knobs
  env/Helm-tunable (`agentGateway.*`, `console.database.*TimeoutMs`),
  fail-loud on invalid values.

- M8 wrap-up triage (2026-10-30): #150 and #143 moved to the M9
  milestone; #121 and #152 subitem 3 confirmed obsolete (closure
  pending user instruction); #119/#133/#134/#135 stay on the backlog
  per the 2026-10-27 decisions; #153 stays open (qwen and codex proven,
  Claude blocked by #160). PR #161 merged: the #156 operator runbook is
  now on `milestone/m8-agents`.
- CI's Test job installs tmux for the term-bootstrap tmux test (#154).
- Docs only (#153, open): `lessons.md` and phase-3 row 8.5 record the
  first-run harness-cwd probe on console rev 32 — qwen passed, codex
  cwd-only (file unproved), claude exited 1 (cwd and file unproved) —
  plus the bounded #119 Codex package observation, the #122 normal-detach
  ERROR baseline and the sandbox CR surviving Stop.
- Record corrected Codex cwd/file proof; Claude remains blocked (#153).
- Documentation (#156): operator CLI runbook in
  `docs/architecture/deployment.md` for read-only discovery and the
  manually approved single-name delete of foreign-name-conflicting and
  pre-agent legacy gateway sandboxes, with a storage check of each
  sandbox's `Sandbox` resource; deleting `repos-pvc` now also requires
  every gateway sandbox's stored volumes to be readable and clear, not
  only running pods, and the chart's `NOTES.txt` points to that
  procedure instead of printing a pod-only recipe;
  `docs/architecture/api.md` links the agent-delete 409
  `sandbox_name_conflict` error to the runbook.
- Legacy sandbox routes are admin-only (#80, ADR-011 amended):
  `/api/sandboxes*` (list, get, logs, stop, start, delete) and `POST
  /api/term/ticket` now require `AUTH_ADMIN_GROUP` membership (403
  `forbidden` otherwise) — before #80 these operated on any sandbox
  name with only a session check, harmless while no agent sandbox
  existed, but an authorization gap (invariant 8) once #80 creates them.
  No frontend code calls these routes.
- The legacy name-based terminal (`POST /api/term/ticket` +
  `/term/<name>`) stays admin-only until 8.7 (#83) retires it; the
  per-agent terminal (#81, above) is the one regular users reach now.
  `Terminal.tsx`'s props are now a discriminated union (`agentId` +
  `label` for the agent path, `sandboxName` for the legacy path — the
  `wsUrl` prop is gone, the component builds the URL itself from the
  target).
- ADR-010 amended (#79): the agent volume mounts at `/sandbox/home`,
  not `/sandbox` itself — OpenShell 0.1.5 rejects a caller mount at the
  workspace root; the inline create spec (8.4) sets
  `environment.HOME=/sandbox/home` instead.
- CI runs on PRs into `milestone/**` branches too (`ci.yml`); until now
  only PRs into `dev` and `main` were gated, and milestone PRs relied on
  the local gate or a manual `workflow_dispatch`.
- Root `AGENTS.md` (M6 wrap-up): invariant 5 pins harness images as
  `<box>:<tag>@sha256:<digest>`, invariant 6 covers the derived inference
  env and its template baking until M8, the index lists
  `infra/dev-install/README.md`, and the instructions name the live-check
  method (Keycloak login, API launch, `/term` over a WebSocket; one
  sandbox at a time, no deletes in unattended runs).
- The `m8-ccbox-claude-maas` and `m8-qcbox-qwen-maas` provider profiles'
  credential env var renamed to `ANTHROPIC_AUTH_TOKEN` and
  `OPENAI_API_KEY` (#70), matching what Claude Code and qwen read
  natively. This **requires re-creating those two providers** on any
  install that already has them (`infra/dev-install/providers.md` §4b);
  the qcbox profile also now allows `/usr/bin/node-24` (qwen is a node
  script, so that is the executable that actually opens the egress
  connection).
- Helm chart `console.image.tag` is now required (#118): no default —
  rendering or upgrading without it fails loudly instead of resolving
  to the stale, nonexistent `"0.3.3"` placeholder. Added an optional
  `console.image.digest` pin (renders `repo:tag@digest`), and the repos
  PVC now carries `helm.sh/resource-policy: keep` so it survives a
  `helm uninstall`.
- Launch starts the harness in the terminal's tmux session (#69). The
  term bootstrap starts a worker sandbox's harness CLI (via a fixed
  per-harness wrapper script, cwd'd into the repo) instead of a bare
  login shell; on harness exit the pane drops to a login shell, with no
  auto-restart. The attach target becomes `=<name>:`, fixing terminal
  attach for a repo name containing `.`. Non-worker sandbox names are
  unaffected.
- Harness images usable by the arbitrary sandbox uid (#68, M6 6.1).
  `guimou/ccbox#86` pre-creates each harness's exact state dirs under
  `/sandbox` at 0777 (manifest `/etc/codebox/sandbox-state-dirs`,
  matching `HARNESS_STATE_DIRS`, now ocbox's full four-dir XDG set and
  ompbox's whole `~/.omp`), relocates `claude` and omp natives under
  `/usr/local` (Landlock needs `/home` ungranted), and restores
  sandbox-only env via `/etc/profile.d` (`CLAUDE_CONFIG_DIR`,
  `PI_NATIVES_DIR`, the autoupdater opt-outs) behind the
  `OPENSHELL_SANDBOX` guard. `DEFAULT_HARNESS_TEMPLATES` and
  `DEFAULT_CLONE_TEMPLATE` (`config.ts`) now pin all five images by
  `tag@sha256` digest (invariant 5, regex-tested): ccbox 2.1.303-1,
  ocbox 1.19.3-1, qcbox 0.25.3-1, cxbox 0.163.0-1, ompbox 18.12.2-1.
  `deployment.md` documents the re-seed one-liner for bumping a pin on
  an already-deployed console. omp's tree-sitter grammar downloads now
  soft-fail against the read-only natives dir (tracked follow-up, #117).
- OpenShell upgraded to 0.1.5 (#109): `@nvidia/openshell-sdk` `^0.1.5`;
  `deployment.md` step 3 installs chart 0.1.5 with the gateway's
  `fsGroup`/`runAsUser` nulled so `restricted-v2` assigns the namespace
  uid; deployment, Keycloak, overview and lessons docs pinned to 0.1.5.
  No console code change: the console sets no template pod labels or
  annotations, which 0.1.5 now rejects unless allowlisted.
- **Project redirection to the agent portal (Phase 3).** The product is
  an organizational portal where users log in, create, share and work
  with persistent agents, not a stateless `<harness>-<repo>` launcher.
  New decisions ADR-010 (agent entity + private volume), ADR-011 (users,
  ownership, sharing, admin group), ADR-012 (credential relay, curated
  exposure), ADR-013 (single image, PostgreSQL, sardeenz UI pattern);
  ADR-002/003/005/008 superseded, ADR-006/009 amended. Plan in
  `docs/project/plans/phase-3.md` (M6–M11), roadmap and status
  rewritten, verified platform facts collected in
  `docs/project/lessons.md`, invariants 2–4 reworded and invariant 8
  added in `AGENTS.md`. No code changes in this entry.
- **Single console image (#72, ADR-013).** The backend serves the built SPA with
  `@fastify/static` (SPA fallback outside `/api`, `/term`, `/assets`; hashed assets
  `immutable`, `index.html` `no-cache`; `STATIC_DIR` override); unknown routes return
  `{ error: { code: 'route_not_found' } }`; health moved from `/health` to `/api/health`.
  One repo-root `Dockerfile` (pnpm + turbo, registry token as a build secret mount) builds
  `quay.io/rh-aiservices-bu/agents-jukebox:<version>`. Chart: one Deployment/Service
  (`<release>-console`) and the Route pointing at it; values `backend.*` renamed
  `console.*` (a stale `backend:`/`frontend:` overlay fails the render); `NOTES.txt`
  moved under `templates/` so Helm renders it.
- **Deployment docs for the single release (#76).** `deployment.md` =
  fresh-namespace runbook (one namespace = gateway + console, install
  order as copy-paste steps, console topology, gateway service
  credential, login symptoms, gotchas with the clone-era ones dropped,
  walk-through + record + teardown); `keycloak-configuration.md` =
  backend code flow (redirect/post-logout URIs per origin incl. local
  dev, public or confidential client, groups mapper *Add to ID token*,
  `agents-jukebox-admins`, Keycloak logout confirmation), ADR links
  fixed; CONTRIBUTING local login (`AUTH_PUBLIC_URL=http://localhost:5173`,
  redirect URI, session secret outside the repo, #103 workaround); chart
  description/comments and NOTES repos-PVC text refreshed (#99 items 17,
  20–23).

### Removed

- The repo-centric code (#83, M8 item 8.7): `GET /api/repos`,
  `POST /api/repos/clone` and its status route, the orphan-clone sweeper,
  `/api/sandboxes*`, `POST /api/term/ticket` and the `/term/<name>`
  upgrade (all 404 now; the ticket binding has the single `kind: 'agent'`
  variant); the `repos-pvc` template, the console's repos mount, the
  `GIT_PROVIDER_NAME`/`REPOS_ROOT` env and the `reposPvc`,
  `console.repos` and `console.openshell.gitProviderName` values; the
  dev-install `seed-repos` step; the frontend `TerminalPage`
  (`/terminal/:name`), `SandboxPanel`/`SandboxDetail`, `sandboxStore`
  and `workers.ts`; and the shared `REPOS_MOUNT_PATH`, `RepoSummary`,
  `*_LABEL_KEY` and worker/clone naming exports. The console no longer
  reaches legacy Phase 0-2 sandboxes; remove them with the `openshell`
  CLI.
- Sandbox templates (#80, ADR-014 amended): `seedHarnessTemplates` and
  the six console-owned templates (five harnesses + `repos-clone`) are
  gone — every agent sandbox is now created inline. `POST
  /api/sandboxes/launch` and `GET /api/sandboxes/:name/status`
  (`launch/launch.ts`) are deleted (404). The ops CLI drops its
  `templates` subcommand (`<profiles|status>` only) and the dev-install
  `templates` install step is removed (`ALL_STEPS`/`VALID_STEPS`/
  `verify` no longer mention it). Note: the clone flow
  (`repos/clone.ts`) still references the removed `repos-clone`
  template and is broken on a fresh install until 8.7 removes it; not
  reachable from the current UI.
- The `command` launch body field (#69, ADR-009 as amended): a body
  carrying a `command` key at all (including `null` or `[]`) now gets
  400 `invalid_command`. `deterministicLaunchRequestId` drops to 4
  hashed fields (workspace, sandboxName, harness, repo) — every launch
  requestId changed once at this deploy.
- nginx frontend image (`apps/frontend/Dockerfile`, `apps/frontend/nginx.conf.template`),
  `apps/backend/Dockerfile`, the `frontend-*` chart templates and `frontend.*` values.
- `components/ConsoleShell.tsx` (#75): replaced by the sardeenz-pattern
  shell built into `App.tsx`/`AppBrand.tsx`. `SandboxPanel`/`SandboxDetail`
  are no longer mounted by `App.tsx` (kept with their tests; M8 item 8.6
  re-hosts them inside the agent page).

### Fixed

- Per-agent lifecycle/config operations (#179) serialize behind a
  per-agent lock: DELETE, start/stop/recreate and the config PUT can no
  longer interleave on one agent — a delete racing a start can no longer
  orphan a sandbox, and overlapping config PUTs can no longer leave the
  sandbox older than the database. New env `AGENT_LOCK_WAIT_TIMEOUT_MS`
  (chart value `agentRuntime.lockWaitMs`, default 30000, range
  1000-80000); a contended operation answers `409 agent_busy` once its
  wait for the lock exceeds the bound — and the 409'd operation is
  CANCELLED, not deferred: its queued work never runs after the 409, so
  the client-visible refusal is authoritative and a retry starts fresh.
  A config PUT also re-reads the config row immediately before stamping
  it applied (the #171 re-check-before-write pattern), so a concurrent
  credential bump landing mid-apply is never stamped applied with no
  pending signal, and start/stop answer their 202 bodies from a
  post-lock re-read of the row.
- Credential `hosts` are now checked against the administrator's network
  ceiling at both boundaries (#177): `POST /api/agents/:id/credentials`
  answers `400 credential_host_refused` (or `502
  credential_ceiling_unavailable` when the ceiling cannot be read) before
  any row or provider exists, and recreate attaches a stored credential
  provider only when every one of its hosts is inside the ceiling
  (all-or-nothing per row, warn on skip); the effective-policy and admin
  reports list credential hosts as source `credential`, provenance-only
  (never a composed rule). A blocklisted host is refused even under an
  open `['*']` ceiling (#91 deny precedence).
- Network-request approval now refuses what the console cannot represent
  (#178, M10.5): `getDraftPolicy` projects each proposed endpoint's review
  fields (`allowedIps` verbatim/64-bounded on the wire,
  `enforcement`/`tls`/`access` as proto enum names with an
  `unknown_<code>` fail-closed fallback, L7 `rules` as a count) and the
  approve route answers `400 network_request_unapproved_field` for EVERY
  caller, admins included, before the decision RPC, nothing recorded (no
  gateway field filter exists; `agent_approved_rules` has no delete path;
  S11 Q1 probes 9/10). The refusal is an ALLOWLIST of the composer's
  emitted shape (round 1): any populated proto field outside
  `{host, port(s), protocol '', tls UNSPECIFIED, enforcement ENFORCE,
  access UNSPECIFIED, no rules, no allowedIps, advisorProposed}` refuses
  — credential bindings, the uninspected-credential escape hatch, SigV4
  signing, L7 deny rules and path/query controls included — so a new
  gateway field fails closed instead of riding a live merge unshown; the
  wire's `allowedIps` list is capped at 64 entries with an `…` marker.
  The review list carries the fields
  (`unapprovableFields` + per-endpoint values, omitted when at the
  composer default) and disables Approve with a naming badge; the approval
  copy now states the live merge (S11 Q4) instead of the stale
  ceiling-re-applies claim.

- Agent creates on a registered shared volume whose PVC no longer exists
  (#214) now answer `400 shared_volume_pvc_missing` in milliseconds instead
  of a start-time gateway 502: the create path re-checks the registered
  claim's existence (the same lookup the registration route performs) after
  the registry-row check, fail-closed — a failed PVC lookup answers `500`
  and no agent row is ever committed against storage of unknown existence.
  Attachability stays the registration route's check, binding stays
  deliberately unchecked (the admin's promise), and the gateway's
  start-time admission owns both at start.
- The presence tap file is now named with the literal pane id (#215):
  the wrapper's `pipe-pane` cat command was single-quoted, so
  `$TMUX_PANE` in the path was expanded by the tmux server's pipe child —
  which on the gateway exec path has no `TMUX_PANE` — leaving
  `/tmp/jukebox-presence-<sb>-.tap` where the presence collector reads
  `…-<sb>-%0.tap`: no presence updates from a fresh session without a
  manual pipe install. The cat command is double-quoted instead, so the
  wrapper shell (where the `-t` target proves `TMUX_PANE` is set)
  resolves the pane id at install time and the pipe child cats a fixed
  literal path. Sessions started before the upgrade keep the old tap
  until their next Stop/Start.

- PF utility classes were inert on agent cards: the frontend never
  imported `patternfly-addons.css`, so `pf-v6-u-*` helpers (the sr-only
  state-age prefix, `text-color-disabled`) rendered unstyled (#204). The
  addons stylesheet is now imported after `patternfly.css` (correct
  cascade order) — also enabling previously dead utilities elsewhere
  (`font-family-monospace` on the policy panel, `ml-sm`/`pt-md` on the
  agent page); and the harness chip lost with the #203 card rework is
  restored. The 12.5 `last_activity_at` stamp is now written by BOTH
  presence-tier writers, each CASE-guarded on its own state word, so a
  manifest-tier verdict reports its own entry time instead of leaking
  the reported tier's stamp (or an always-fresh report time). The
  manifest sweep is also precedence-aware (#204 round 3): a non-volatile
  reported `done`/`error` is projected indefinitely by the resolver, so
  the collector skips the sweep for one — a manifest verdict can never
  win precedence there, and sweeping anyway would move the shared stamp
  and re-flip the card's "Done, unseen" marker with a reset age.

- Live terminal sockets are cut when their authorization is revoked
  (#150). Every socket that completes its `/term/:agentId` upgrade is
  registered in memory under `(agentId, sub)` with its ticket's principal
  snapshot and re-checked once against a fresh agent row at registration;
  `PUT /api/agents/:id/shares` and `DELETE /api/agents/:id` then re-decide
  that agent's sockets with the connect-time `decideAgentAccess` table and
  close every socket the fresh row no longer authorizes with the new
  shared close code `4403` `TERM_CLOSE_REVOKED` before the response — the
  bound is the revoking request itself, not the next manual reconnect.
  The re-check covers the DB-derived entitlements (owner, user shares,
  group share rows; a deleted agent closes every socket of the agent) and
  not session-derived ones: a `groups` membership change still takes
  effect at the next login, and an admin whose ticket snapshot carries the
  flag keeps the bypass for as long as that socket stays open (the
  snapshot is never refreshed; a reconnect re-mints from the session
  token), so an admin socket on an agent it does not own
  is not closed by a shares replacement. Only an OPEN socket may write:
  frames a peer sends after the `4403` close frame are dropped before the
  PTY. A re-check whose store read fails closes nothing and logs one warn
  record (fail-open; the socket then survives until the next
  shares-changing request or its own close — there is no timer). The
  browser shows the existing not-shared
  message with no automatic retry for `4403`. The registry is in memory
  per pod, like the ticket store (one replica until #101). Documented in
  `overview.md` § Terminal frame protocol (Live revocation), `api.md` and
  the ADR-011 closing amendment (D12).
- A normal terminal detach no longer logs an error (#122). When the
  bridge itself ends a running terminal session (a `detach` frame, the
  idle close, or the client closing or dropping the socket, also after a
  websocket error), the resulting `canceled` is logged at debug, with
  the code and without the error object or stack. Every other rejected
  `done` the bridge observes on a running terminal session is still
  logged at error level with the error, also when it arrives after the
  socket closed, and so is a `canceled` the bridge did not ask for (a
  gateway-side cancel or deadline). A dedicated regression case preserves
  that error record on its own, for a failure only `done` reports
  before the client leaves, while the output pump has not read it yet
  and so cannot report it. The websocket error itself stays at
  error level; frames, close codes and the tmux session are unchanged.
  At `b2efde5` (2026-10-29), host checks passed 46 terminal cases and an
  isolated backend/WebSocket/Pino smoke with a fake gateway and IdP.
  This is not deployed or PostgreSQL-CI proof: the last live measurement
  (2026-10-27, before this change) logged 19 of 19 normal detaches at
  error level with a stack.
- Terminal reconnect and upgrade bounds (#152): an attach that redraws
  and then drops no longer refills the automatic reconnect budget. The
  attempt counter now resets only after a socket has stayed open for
  15 s, and output, resizes and keystrokes do not count, so a flapping
  bridge reaches the give-up banner after five retries. A manual
  Reconnect still starts a fresh budget. The `/term/:agentId` upgrade now
  waits at most 5 s for its fresh-row authorization read, then answers a
  raw `503 agent_lookup_timeout` and closes the socket; a late result is
  ignored and the ticket stays consumed. This bounds the socket only, not
  the database work: the lookup is not cancelled, the pool sets no query
  or statement timeout, and a lookup still waiting for a pool client is
  bounded only by the pool's connection-acquire timeout. The legacy-page
  item of #152 is obsolete: #83 removed that page and its mint route.
- A window or pane opened later in an agent terminal (`C-b c`, `C-b %`)
  now gets the harness CLI shim (#154): the bootstrap sets the per-agent
  tmux server's `default-command` to define the same compile-time-literal
  function before the login shell. Before, a hand-started omp there
  lacked `--allow-home`/`--model` and moved to `/tmp`, off the agent
  volume. Sessions started before the upgrade get it at their next
  Stop/Start.
- Terminal attach for a repo name containing `.` (#69): the attach
  target was `-t <name>`, which tmux 3.7c parses as a pane reference for
  a dotted name and fails; it is now `-t '=<name>:'` (exact match,
  session only). Such a repo still cannot be launched: the gateway
  rejects `.` in sandbox names (#121).
- `/term` upgrade listener no longer crashes the console (#102, fixed by
  #74): request-target parsing is guarded, every upgrade socket gets an
  `'error'` listener before any write, a rejected socket is destroyed
  instead of written when the peer is gone, and a bad frame or a reset
  during the exec bootstrap no longer crashes or leaks the exec.
- Vite dev proxy key is `/term/` (trailing slash) instead of `/term`:
  Vite matches proxy keys by prefix, so the bare key also sent the SPA
  route `/terminal/<name>` to the backend in `pnpm dev` (#75).
- Dev-install trial findings (#118), from a fresh-namespace run on a live
  cluster: the SCC uid-range jsonpath never matched on oc 4.22.18
  (escaped-dot form), `grep -q` on the gateway log died under
  `set -o pipefail` on SIGPIPE from a still-writing `oc logs` even when
  the match was found, `_ensure_console_secret` (and three similar
  lookups) died under `set -e` the moment the looked-up resource
  legitimately didn't exist yet, `controller` never reported `unchanged`
  and re-wrote the live controller's managedFields on every run (now
  gated on a read-only `oc diff --server-side`), and the Keycloak test
  user was created without a name, forcing Keycloak's "Update Account
  Information" prompt at first login. A re-verify on the fix branch
  found four more: the test user's name still tripped Keycloak's
  person-name validator on a stray `(`/`)`, the new `oc diff
  --server-side` gate died instead of skipping on a fresh cluster
  where `agent-sandbox-system` doesn't exist yet, `helm pull`'s own
  "Pulled:"/"Digest:" stdout (helm 4) corrupted the captured gateway
  chart path and broke `gateway` with "invalid chart URL format", and
  `check` didn't require `diff`, which `oc diff` now needs.

### Upgrade notes

- Upgrading a release that still rendered `repos-pvc` (#83): the `repos-pvc` template
  is gone, but the live claim carries `helm.sh/resource-policy: keep`, so
  it stays in the namespace, untracked and still counted by
  `storageQuota`. Delete it by hand once no legacy sandbox mounts it (see
  `docs/architecture/deployment.md`, "Upgrading a release that rendered
  `repos-pvc`"). Verified live: the upgrade kept the claim's UID, and a
  `helm rollback` re-adopted the same claim.
  Old overlays still carrying `reposPvc`, `console.repos` or
  `gitProviderName` are ignored. The `github-clone` provider on an
  existing gateway is harmless and may be deleted.

### Known issues

- The single-release deploy, the Keycloak login round-trip and admin
  detection ran on the dev cluster during M6. Still pending: the #118
  install on a new cluster (which replaces the #76 fresh-namespace
  walk-through) and the remaining checks in `docs/project/status.md`
  § Verify on cluster / host.
- `pnpm dev` does not pass `DATABASE_URL` to the backend under turbo strict
  env mode (#103); start the backend outside the root dev task.
- `/term` tickets live in memory per pod: the console must run one
  replica (#101).
- Sessions are stateless JWTs with no server-side revocation; logout
  without `id_token_hint` shows Keycloak's logout confirmation page;
  `/api/auth/login` is not rate-limited (#105).
- The SPA does not yet react to a mid-session 401 (only the expiry timer
  returns to login) and responses carry no CSP header (#106).
- A PostgreSQL server with a private CA cannot be verified: the chart has
  no CA bundle mount (#107).
- ccbox cannot get an answer from MaaS: `/v1/messages` never ends its
  stream and Claude Code hangs (#124).
- cxbox tool-call turns hang on MaaS `/v1/responses` (#125); codex's
  bubblewrap sandbox cannot run under OpenShell and it copies ~430 MB
  per start (#119).
- omp's tree-sitter grammar downloads fail against the read-only natives
  dir (#117).
- Launch returns 500 for a repo name with `.` or `_` (#121); a sandbox
  delete through the Route can return 504 although it completes (#122).
- Harness state and the tmux session do not survive Stop/Start (agent
  volume, M8 8.3).
- M7 hardening and doc lows from the #72/#73 reviews and the drift checks
  (#99): items 1–29, partly fixed (14 and 17–23 fixed, by #74–#76 and
  later doc fixes; the rest open).
- PostgreSQL has no NetworkPolicy restricting ingress to the console pod
  (#100).

## [0.3.3] — 2026-10-22

### Added

- Sandbox resume (#64): a stopped sandbox's Kubernetes CR persists
  (`SandboxSuspended`) and the gateway exposes a `startSandbox` RPC —
  the console now surfaces it end to end: a `startSandbox` facade
  member (the #61/#62 bump-once pattern on a poisoned requestId), a
  `POST /api/sandboxes/:name/start` route (202), and a Start button on
  `stopped` rows (confirmation modal, Start renders only on stopped
  rows). ADR-009 §4 (D7) AMENDED: `stopped` is resumable; delete
  remains the fresh-sandbox/recovery path.

### Changed

- Version 0.3.3 across all four surfaces (Chart.yaml
  `version`/`appVersion`, the three workspace package.json versions,
  both image tags): the live 0.3.2 backend image predates the resume
  feature (#66 merged after the 0.3.2 build), so the tag is not
  reused — the Start button ships in a fresh 0.3.3 backend build.

## [0.3.2] — 2026-10-21

### Fixed

- Stop button on previously-stopped pairs: the facade's `stopSandbox`
  now retries once with a fresh non-deterministic requestId on the
  gateway's `no longer replayable` rejection (the launch twin of the
  #60 fix, #61 covered the launch surface) — clicking Stop no longer
  fails silently.
- Deployments never rescheduled on a rebuilt image: both Deployments
  now carry a per-upgrade `agents-jukebox.io/deploy-rollout`
  annotation (`randAlphaNum`) and `imagePullPolicy: Always` — the quay
  tags are mutable (a rebuild + push at the same tag changes the
  digest under an unchanged image string), so `IfNotPresent` + an
  unchanged template never triggered a rollout. Every `helm upgrade`
  now reschedules the pods with the new digest.

### Changed

- Version 0.3.2 across all four surfaces (Chart.yaml
  `version`/`appVersion`, the three workspace package.json versions,
  both image tags): the quay `backend:0.3.1` tag predates the stop
  fix, so the tag is not reused — the fix ships in a fresh 0.3.2
  backend build.

## [0.3.1] — 2026-10-21

### Fixed

- Launch-form Selects (UI findings from the wave-3 launch-flow
  validation): the Harness and Editor toggles were `variant="plain"`
  Buttons rendering as floating bare text — both are now PatternFly
  `MenuToggle` components (controlled `isOpen`/`onOpenChange`,
  `isExpanded`, `aria-haspopup=listbox`; the editor stays disabled
  while the command field is empty), and the Harness menu's five
  options now carry their names as children (they rendered empty
  rows). Verified in a real browser against the dev server + live
  gateway.

### Changed

- Version 0.3.1 across all four surfaces (Chart.yaml
  `version`/`appVersion`, the three workspace package.json versions,
  both image tags): the quay `frontend:0.3.0` tag predates the Select
  fix, so the tag is not reused — the fix ships in a fresh 0.3.1
  frontend build.

## [0.3.0] — 2026-10-21

### Added

- M5 wave 2 (issue #52) — OIDC enable on the dev gateway: the `openshell`
  release flipped to OIDC auth mode against the realm `agents-jukebox`
  (the S1 §7 `--set-string` command with the three explicit-empty role
  keys), the backend 0.3.0 image carrying the #51 bearer credential
  deployed BEFORE the enable, and every leg verified live — console
  end-to-end through the new bearer credential (repos/sandboxes/launch/
  poll/stop all 200/202, zero status-16 rejections after the in-run
  audience fix), the Route browser path (SPA 200), `/healthz` 200, and
  the authenticated CLI `whoami` (device grant, `Provider: oidc`); the
  revert leg recorded, not executed; the run-notes checklist fully
  ticked.
- M5 wave 3 (release prep, issue #53) — version 0.3.0 across all four
  surfaces: Chart.yaml `version`/`appVersion` 0.1.0 → 0.3.0, the three
  workspace package.json versions 0.0.0 → 0.3.0 (the footer reads the
  frontend's at build time via the `__APP_VERSION__` Vite define), and
  both image tags → 0.3.0 (`backend.image.tag` was still 0.2.4 in the
  chart — the wave-2 0.3.0 image deployed via `--set`, the repo bump
  never landed); CHANGELOG `[Unreleased]` → `[0.3.0]` restructured into
  Added/Fixed/Changed blocks (Keep-a-Changelog convention).
- M5 wave 1 (issues #48/#49/#50/#51/#13/#14) — console UI shell,
  sharedEnv default, OpenShift Route, backend OIDC credential plumbing,
  Keycloak configuration guide, cluster prerequisites deployment
  document (entries below).

- M4 wave 3 (issue #44) — git-worktree guidance on the launch form: one
  plain-text line inside the #43 second-worker warning Alert ("Multiple
  workers on this repo — use git worktrees to avoid conflicts."; no link —
  the frontend has no anchor usage) — the conflict-avoidance mechanism
  ADR-003 names; the same `workersOnRepo` condition drives warning and
  guidance; `SandboxPanel.tsx`, the launch POST body and `lib/workers.ts`
  unchanged.
- M4 wave 2 (issue #43) — second-worker warning per repo in the launch form:
  `workersOnRepo` in the new `apps/frontend/src/lib/workers.ts` (exact
  `agents-jukebox.io/launch` label-value match `<harness>-<repo>` across all
  five harnesses, no prefix/suffix parsing; clone rows excluded by label
  absence; running = provisioning/starting/ready, terminal phases never
  warn) plus the HARNESSES mirror rehomed from `App.tsx` (frontend keeps no
  `@agents-jukebox/shared` dependency); `App.tsx` renders the advisory
  inline warning Alert above Launch and calls the store's `refresh()`
  immediately before the launch POST; backend unchanged (ADR-009 stateless
  launch; ADR-003 warn-not-block).
- M4 wave 1 (issue #45) — sandbox naming conventions documented and
  single-sourced: `workerSandboxName`/`cloneSandboxName` helpers plus
  `WORKER_LABEL_KEY`/`CLONE_LABEL_KEY`/`NAME_PATTERN`/`NAME_MAX_LENGTH` move
  to `packages/shared` (launch label value = the full sandbox name, clone
  label value = the bare repo name); both launch composition sites, the
  clone composition and the panel-route name-pattern import re-point;
  `docs/architecture/overview.md` gains the "Sandbox naming conventions"
  section (shape table, exact key=value labelSelector contract, requestId
  cross-refs to ADR-008/ADR-009).
- M3 wave 1 (issue #38) — per-harness provider attachments by reference:
  the launch route composes the per-harness inference provider INSTANCE
  name from `config.providers` into the create overlay's `providers`
  array when the body omits it (body `providers` remains a
  full-replacement override; explicit `[]` = no-provider); config gains
  the per-harness table `DEFAULT_PROVIDERS` (five ratified D6 ids:
  m8-ccbox-claude-maas / m8-ocbox-opencode-maas / m8-qcbox-qwen-maas /
  m8-cxbox-codex-maas / m8-ompbox-omp-maas) with `LAUNCH_PROVIDER_<HARNESS>`
  per-harness env override (`` '' `` = opt-out, pattern-gated fail-loud
  at load) plus the M3-c env-source keys `SHARED_ENV_CONFIGMAP` (default
  `agents-jukebox-shared-env`) / `SHARED_ENV_NAMESPACE` (optional);
  `PROVIDER_PATTERN` moved to config.ts as the single source of truth.
- M3 (Credentials + editor links) wave 1 (issue #39) — shared env
  ConfigMap (ADR-006 channel 1): `shared-env.ts` in-cluster ConfigMap
  read (SA token, 404→empty, 403 fail-loud, credential-looking keys
  warn+include, reserved Object.prototype keys and non-string values
  skipped), `seedHarnessTemplates` re-creates SIX templates (five
  harness + `config.cloneTemplate`) with `spec.workload.environment`
  baked in, `DEFAULT_CLONE_TEMPLATE` (ccbox D8 image), the chart's
  FIRST SA/Role/RoleBinding + the ConfigMap template,
  `SHARED_ENV_CONFIGMAP`/`SHARED_ENV_NAMESPACE` wiring; secrets never
  ride this channel (invariant 6).
- M3 wave 1 (issue #41) — frontend container image: new
  `apps/frontend/Dockerfile` (node:22-slim builder with the pnpm
  workspace install — `--filter @agents-jukebox/frontend...` links the
  workspace tsconfig devDep; token-less, no frontend dep resolves under
  `@nvidia` — and `nginxinc/nginx-unprivileged:1.30.6` runtime) serving
  the vite SPA at `/usr/share/nginx/html` with `try_files $uri
  /index.html` (the `/terminal/:name` SPA fallback), and
  `apps/frontend/nginx.conf.template` (baked at
  `/etc/nginx/templates/default.conf.template`, envsubst-rendered at
  container start) reverse-proxying `/api/` (http;
  `proxy_read_timeout 130s` — `DELETE /api/sandboxes/:name` blocks up to
  the backend's 120 s drain) and `/term/` (websocket:
  `proxy_http_version 1.1` + `Upgrade`/`Connection` headers +
  `proxy_read_timeout 3600s` — the term bridge idles clients itself at
  `TERM_IDLE_CLOSE_MS` 55000) to `${BACKEND_SERVICE_URL}` (the image's
  `ENV` default `http://localhost:3000` for bare runs; the frontend
  Deployment's env overrides it in-cluster with the release's backend
  Service, in-namespace DNS). Chart: `frontend.image.repository`
  → `quay.io/rh-aiservices-bu/agents-jukebox-frontend` (tag `0.1.0`
  unchanged) + the `BACKEND_SERVICE_URL` env on the frontend Deployment;
  `replicaCount: 1` re-renders the previously scaled-to-0 Deployment at
  the next `helm upgrade`.
- M3 wave 1 (issue #31) — clone-registry eviction + orphan-sandbox
  sweeper: the clone status route evicts its registry entry when a poll
  observes `not_found` (the documented terminal → `deleted` → 404 poll
  sequence is preserved — eviction lands one observation after the
  terminal one, and the terminal arm's fire-and-forget cleanup delete is
  unchanged); new `repos/sweeper.ts` (`sweepOnce` + `startCloneSweeper`)
  deletes clone-labeled (`agents-jukebox.io/clone`) sandboxes in a
  terminal phase older than `CLONE_ORPHAN_AGE_MS` (default `600000`) on a
  `CLONE_SWEEP_INTERVAL_MS` tick (default `60000`), each delete riding
  `deleteAndWait` with the listed sandbox id as `expectedSandboxId`
  (at-most-once + the delete-vs-recreate guard — a second, additive
  cleanup channel to the pull-driven path, ADR-008 decision 1); new
  raw-RPC facade member `listCloneSweepCandidates` (server-side label
  selector, `pageSize: 0` + `nextPageToken` pagination, numeric-enum
  phase mapping, `metadata.createdTime` → ms projection); two
  `positiveIntEnv` config knobs `cloneSweepIntervalMs` /
  `cloneOrphanAgeMs` (fail-loud, env-overridable, chart untouched per the
  `TERM_*` precedent).
- M3 (Credentials + editor links) wave 2 (issue #40) — launch-form
  editor Select (`vscode | cursor`, optional, empty default): the
  choice appends `--editor <value>` as a non-first suffix into the
  launch body's `command` tokens (frontend-local; the backend command
  validation already admits non-first `-` entries); the Select is
  disabled while the command field is empty.
- M2 (Launch + terminal) wave 3 (issue #28) — sandbox lifecycle
  console: new `apps/frontend/src/lib/sandboxStore.ts`, a plain
  `useSyncExternalStore` module (no state library) that polls
  `GET /api/sandboxes` every 5 s while any component is subscribed and
  drives Stop/Delete through the #28 proxies; a stop `404` without a
  structured `error.code === 'sandbox_not_found'` latches
  `stopUnavailable` (the D7 fallback — a removed stop route) and skips
  the refresh, while a genuine `sandbox_not_found` still refreshes to
  drop the stale row. The summary/detail/log types are documented
  structural mirrors of the backend facade (the frontend package has no
  backend dependency). New `components/SandboxPanel.tsx` renders every
  sandbox as a `DataList` row (no router, no state library): the colored
  phase chip is a `Label` (PF6 `Badge` has no color prop), clone/launch
  labels render as grey chips — NO filter (D6; the orphan sweeper is
  #31's follow-up), `exit {code}` on error rows and `restarts {n}` when
  non-zero, and Stop/Delete gated by confirmation modals (open → no
  request; confirm → request). D7a presentation: `stopped` is terminal —
  the stopped row's delete confirmation offers "no resume — delete to
  clear" and NO start/resume control exists; Stop is disabled for
  terminal/deleting phases (and when `stopUnavailable`), Delete only for
  `deleting` (terminal rows keep a working Delete — the recovery path).
  New `components/SandboxDetail.tsx` is the per-sandbox drill-down:
  Status (the detail fetch, a `DescriptionList` of phase/exit/restarts/
  template/service URLs/optional restart+process-start timestamps),
  Logs (fetched once on first tab entry, `bufferTotal` shown), and
  Terminal (mounts #27's `Terminal` with the same wsUrl the
  `/terminal/:name` host route computes); `Tabs` uses `mountOnEnter` so
  the terminal websocket opens on first tab visit only. `App.tsx` hosts
  the console shell — the `/terminal/<name>` host route stays
  byte-for-byte, and the stub `PageSection` becomes a minimal launch
  form (harness `Select` over the five fixed harnesses, repo
  `TextInput` populated from `GET /api/repos`, optional whitespace-split
  command, `POST /api/sandboxes/launch` on submit; on `202` the panel
  highlights the new sandbox's row until the next interaction) plus the
  panel itself. Tests: `sandboxStore.test.tsx` (subscribe/interrupt
  polling, stop/remove call order, both 404 arms, phase colors) and
  `SandboxPanel.test.tsx` (badge colors, D7a copy + no-start,
  confirm-gated actions, the disable matrix, exit-code and D6 chip
  rendering). No new dependencies; `vite.config.ts`, `main.tsx` and
  `Terminal.tsx` are untouched.
- M2 (Launch + terminal) wave 3 (issue #28, review round 1) — gate +
  conformance fixes: re-added `execStream` to the `GatewayClient` mocks in
  `clone.test.ts`/`launch.test.ts` (the wave-3 mock-completeness edit had
  dropped it — TS2741), added the required `message` field to the
  `sandboxes.test.ts` log fixture, and completed the pre-existing
  `templates.test.ts` mock with the five #28 members. `App.tsx` computes
  the `/terminal/<name>` host route before any hook (9 rules-of-hooks
  violations on the early-return branch); the panel's launch highlight
  derives from a `highlightedName` state (a conforming reset effect;
  cleared on the next row interaction); log lines key off the
  field-only `eventTime-target-message` composite (no stable id; biome's
  noArrayIndexKey rejects any index inside the key); the Stop confirmation
  now states the truth — a stop stops the sandbox's main process, the
  session is NOT preserved; the store surfaces a non-204 DELETE as its
  error text. Round 2 also added `role="application"` to the xterm
  container (`Terminal.tsx`, the #27 a11y residual) and enabled RTL
  `afterEach(cleanup)` in `src/test/setup.ts` (duplicate host-route text
  without it).
- M2 (Launch + terminal) wave 3 (issue #28) — sandbox lifecycle
  proxies: new `apps/backend/src/sandboxes/index.ts` with five REST
  routes over the GatewayClient — `GET /api/sandboxes` (bare summary
  array), `GET /api/sandboxes/:name` (full detail), `GET
  /api/sandboxes/:name/logs` (`?lines=` integer 0-100000, absent =
  gateway default), `DELETE /api/sandboxes/:name` (idempotent 204),
  `POST /api/sandboxes/:name/stop` (202 accepted; the phase moves
  stopping → stopped, the panel polls). All five adopt the clone
  route's `{ error: { code, message } }` shape (D5); `GET /api/repos`
  keeps its bare shape until #32. `:name` (1-63, `[a-z0-9._-]`) and
  `lines` are validated before any gateway call; non-SDK errors map to
  a fixed 500 message with the full detail in the server log only.
  The facade's three pre-declared optional members are filled and
  tightened to required — `stop` → `stopSandbox` and `getLogs` →
  `getSandboxLogs` (renamed; zero consumers) plus `listSandboxes` —
  alongside new `getSandbox`/`deleteSandbox`. `stopSandbox` uses the
  raw `stopSandbox` RPC (its `StopSandboxRequest` carries the required
  at-most-once `requestId`) with a new exported
  `deterministicStopRequestId` — UUIDv5 over `<workspace>\n<name>`,
  same pattern as `deterministicCloneRequestId` but a separate helper
  (a stop has no clone url; a sentinel would corrupt the payload
  domain). `getSandboxLogs` uses the raw RPC via fromConnect with
  `eventTime` (wire `Timestamp`) converted to ISO 8601; `deleteSandbox`
  is the curated delete + wait sans the clone's id guard (the panel has
  no registry). `SandboxDetail`/`LogLine` structural types added; the
  four constants `DELETE_TIMEOUT_MS`, `NAME_PATTERN`,
  `NAME_MAX_LENGTH`, `TERMINAL_PHASES` are exported from
  `apps/backend/src/repos/clone.ts` for reuse.
- M2 (Launch + terminal) wave 2 (issue #26) — per-sandbox filesystem
  policy on every launch: new `apps/backend/src/policy.ts` with the
  structural `LaunchPolicy` shape and a pure `composePolicy` composer
  (S2 candidate.yaml translated to the proto's camelCase, plus the backend
  deltas — `.config` read-only, per-harness state dirs, and `/dev/pts`
  read-write for tmux per the 2026-10-13 S3 re-run root-cause; state
  dirs deduped against the rw baseline) with
  fail-loud invariants. The launch route composes the policy inside its
  create try (a composition throw maps to the sanitized 500 `internal`
  arm) and `LaunchCreateRequest.spec` gains `policy`; `composePolicy` is
  unit-covered in `apps/backend/src/__tests__/policy.test.ts`.
- M2 (Launch + terminal) wave 1 (issue #25) — shared harness table: new
  `Harness` type, `HARNESS_NAMES` (the five fixed harnesses in order) and
  `HARNESS_STATE_DIRS` (per-harness state dirs each worker needs in
  `read_write`, S2/S8-quoted paths; the cxbox dir is marked `[INFERENCE]`)
  in `@agents-jukebox/shared`. `packages/shared` gains a `vitest` test home
  (`vitest.config.ts` + `harness-state-dirs.test.ts`, workspace-existing
  `vitest` devDep only — no new third-party dependency).
- M2 (Launch + terminal) wave 1 (issue #25) — backend image + in-cluster
  deployment: multi-stage `apps/backend/Dockerfile` (build context = repo
  root; the GitHub-Packages `NPM_TOKEN` is a `--build-arg` consumed and
  scrubbed in a single RUN layer; `pnpm deploy --prod` prunes dev tooling;
  non-root `node` user) and root `.dockerignore`. The Helm backend
  deployment now renders the full M2 env (gateway URL, workspace,
  `GIT_PROVIDER_NAME` by name, `REPOS_ROOT=/sandbox/repos`, mTLS PEM file
  PATHS — never secret material via env, invariant 6), mounts the
  `openshell-client-tls` secret (existing-secret reference, name + key
  paths only) and the shared repos PVC at `/sandbox/repos`, and sets pod
  `fsGroup 1000790000` for cross-pod ownership on the shared CephFS PVC.
- M2 (Launch + terminal) wave 1 (issue #25) — sandbox launch: `POST
  /api/sandboxes/launch` and `GET /api/sandboxes/:name/status`. A launch
  composes a raw `createSandbox` against the per-harness workload template
  with the S6 overlay `{providers, command, tty, restartPolicy}` (the
  gateway hard-rejects template+inline composition of anything else); `tty`
  is fixed `true` (ADR-004), `restartPolicy` is the raw-path numeric enum
  `NEVER`, and a deterministic UUIDv5 `requestId` (sha256 over
  `workspace/sandboxName/harness/repo/JSON.stringify(command)`) gives
  at-most-once admission. Launch is stateless (no in-memory registry) —
  the `agents-jukebox.io/launch` label is the discovery surface. A failed
  create best-effort deletes the same-named sandbox (no id guard — create
  never returns one). The status route is read-only: a launched worker is
  not one-shot and stays `ready` until #28 stops/deletes it.
- M2 (Launch + terminal) wave 1 (issue #25) — five sandbox workload
  templates: `DEFAULT_HARNESS_TEMPLATES` (the D8 table — image, 2 CPU,
  4Gi memory per harness; `LAUNCH_TEMPLATE_<HARNESS>` env overrides the
  template name only) and `seedHarnessTemplates` (operator-invoked
  delete+re-create per template in `HARNESS_NAMES` order; the maintenance
  path — there is no template Update RPC). Each template carries the
  `repos-clone` driver config (S4-verified repos-PVC mount).
- M2 (Launch + terminal) wave 1 (issue #25) — the gateway client gains the
  full M2 surface: required `createLaunch` / `createTemplate` /
  `deleteTemplate` / `listTemplates` and the pre-declared (declare-only,
  filled by #27/#28) `listSandboxes` / `execInteractive` / `stop` /
  `getLogs` members. `REPOS_PVC_CLAIM` config key (default `repos-pvc`)
  carries the claim name to the template seeding.
- M2 (Launch + terminal) wave 1 (issue #25, review round 1) — test + chart
  hardening: launch tests now use light-my-request's `res.body` (the
  non-existent `res.text()` was a TS2339 + runtime TypeError), cover the
  `loadConfig` env overrides (per-harness `LAUNCH_TEMPLATE_*`, unknown-key
  ignore, `REPOS_PVC_CLAIM` default + override) and the route-level
  two-identical-POSTs `requestId` determinism; the Helm backend deployment
  single-sources the repos claim from `reposPvc.name` (dead
  `backend.repos.claimName` value removed) and the in-cluster runbook
  documents the `GIT_PROVIDER_NAME` / `gitProviderName` override (live
  fixture `github-clone`).
- M2 (Launch + terminal) wave 2 (issue #27) — terminal bridge: `ws://<backend>/term/<sandboxName>`
  maps the gRPC `ExecSandboxInteractive` stream to the browser. Idempotent
  tmux bootstrap (`tmux -L jukebox-<name> ls` first; the `setsid`
  new-session recipe only on the not-running exit, `-f /dev/null` config —
  the Step-0 root cause: tmux PTY allocation needs `/dev/pts` in the
  per-sandbox policy, which is #26's job); attach via `attach-session`.
  Frame protocol: browser → `input`/`resize`/`detach`/`session`; bridge →
  `output` (base64)/`exit`/`closed`/`error`. Close codes: `4400` invalid
  frame / stdin watermark, `4404` unknown or shape-invalid name, `1011`
  exec failure (after the in-band error frame), `1009` oversized frame (ws
  `maxPayload`), `1000` exit/idle/detach. The bridge catches
  `session.cancel()`'s control-object rejection (the SDK rejects the output
  queue uncaught — Step-0 observation) so planned closes emit no in-band
  error. The facade gains the two terminal members `execInteractive` /
  `execStream` (two-phase `fromConnect`: control-object errors rethrown
  through the same mapping).
  Three config bounds: `TERM_MAX_FRAME_BYTES` (65536),
  `TERM_STDIN_WATERMARK_BYTES` (4 MiB → exit 74 `stdin-overflow`),
  `TERM_IDLE_CLOSE_MS` (55000 → in-band `closed` + cancel). The frontend
  gains the xterm host route `/terminal/:name` (`Terminal.tsx`:
  fit-propagated resize, keystroke relay, exit/closed/error banner +
  Reconnect) and the vite dev proxy for `/term` (ws). New exact pins:
  `@xterm/xterm` 6.0.0 + `@xterm/addon-fit` 0.11.0 (frontend), `ws`
  8.22.0 + `@types/ws` 8.18.2 (backend). Integration + gate fixes
  (`d7ac0bad`): the term-mock harness attaches frame/close listeners
  before the handshake completes (the bridge can close during the
  handshake race), the policy dedupe baseline, biome format/types.
  `/dev/pts` for tmux rides #26's `composePolicy` (term.ts documents the
  dependency, never adds the field).

- AGENTS.md bootstrap (issue #24): the clone command is composed as a
  `sh -c` script — `git clone` into the repos tree, then the S7-verified
  never-clobber `wire()` loop symlinks `AGENTS.md` (plus optional
  `CLAUDE.md`/`QWEN.md`) to the central `/sandbox/repos/.config/` seed
  (`|| true`: an absent optional file is a no-op, not a failure). The URL
  and destination ride as quoted positional parameters — never interpolated
  into the script text — and the command carries no `--` token (S7 gotcha
  #1).
- Clone flow API (issue #23): `POST /api/repos/clone` and
  `GET /api/repos/clone/:name/status` launch one-shot clone sandboxes on
  the `repos-clone` template with a deterministic UUIDv5 `requestId`
  (at-most-once admission). New structural gateway client in
  `src/gateway/client.ts` — the single runtime `@nvidia/openshell-sdk`
  import point (raw `createSandbox` for the `requestId`; curated
  get/delete/waitDeleted). The git provider is referenced by NAME only
  (`GIT_PROVIDER_NAME` — ADR-006, invariant 3). The `repos-clone`
  template is a one-time cluster fixture (procedure in
  `docs/project/status.md`); `apps/backend/AGENTS.md` SDK rule updated.
- Repo list API (issue #22): new `@agents-jukebox/shared` workspace package
  (`REPOS_MOUNT_PATH`, `RepoSummary`), backend `listRepos` scan helper
  (directory + `.git` dir/file worktree + bare detection, `defaultBranch`
  via the `HEAD` file only, metadata-only) and `GET /api/repos` (bare array
  sorted by name, `REPOS_ROOT` env default `/sandbox/repos`, 503 on a
  missing root, no cache — the scan is the source at request time).
- Shared repos PVC wiring (issue #21): Helm PVC template + `reposPvc` values
  (admission-labeled, ODF CephFS RWX 10Gi, applied into the gateway's sandbox
  namespace), backend `composeReposMount` driver-config helper
  (`REPOS_MOUNT_PATH`, S4-verified mount shape), and the central
  `.config/AGENTS.md` seed source (`infra/repos/.config/`).
- M1 integration housekeeping (issue #23 follow-ups): `pnpm-lock.yaml`
  restored with the `packages/shared` workspace links, and the
  repos-tree env unified on `REPOS_ROOT` — the clone flow's
  `REPOS_TREE_DIR` folded into #22's `REPOS_ROOT` (same
  `/sandbox/repos` default), `apps/backend/AGENTS.md` SDK import rule
  made precise (runtime imports in `src/gateway/` only; tests may
  import the SDK error classes). `driver-config.ts` re-exports the
  shared `REPOS_MOUNT_PATH` constant (single definition source).
- Founding documentation: architecture overview, ADR-001…ADR-006, overall
  plan (Phases 0–2), spike records S1–S8, project status, CONTRIBUTING
  workflow (dev/main branch model, milestone branches, release tagging),
  agent project profile (`docs/development/agent-profile.md`), spike S9
  (Kata runtime class under OpenShell, optional per-create hardening;
  ADR-001 addendum).
- ADR-007: OIDC source = Keycloak (platform-side RHBK) — OpenShift OAuth
  cannot serve the gateway's OIDC mode (opaque tokens, no JWKS discovery);
  console client = public PKCE + audience mapper, gateway client =
  `client_credentials`; ratified as part of the M0 wrap-up.
- GitHub repo `rh-aiservices-bu/agents-jukebox` (private); `dev` default
  integration branch; branch protection on `main`/`dev`.
- `.gitignore` for agent reports/plans/worktrees, logs and node artifacts.
- M0 wrap-up sync: status page rewritten (M0 complete; per-spike M1
  handoff bullets), Phase 0 closed in `overall-plan.md` (M1 next),
  `architecture/overview.md` pinned to the verified environment
  (Agent Sandbox v1.0.6, OpenShell 0.1.3, OpenShift 4.21.35, ODF
  CephFS RWX) with the dev-gateway auth state noted, pnpm lockfile
  committed after the host-side install.
- M0 skeleton: pnpm workspace (Node 22, pnpm 9 via `pnpm/action-setup` in CI, Corepack on host shells), `apps/frontend` (React 19 + PatternFly 6 + Vite) and `apps/backend` (Fastify) stubs, `packages/tsconfig`, Biome lint gate, Vitest, `.github/workflows/ci.yml` (quality + test), Helm chart at `infra/helm/agents-jukebox`, per-area `AGENTS.md`.
- Spike S8 (issue #8) findings: per-harness OpenShell provider profiles
  verified **go** end-to-end on the same OpenShift 4.21.35 cluster
  (OpenShell 0.1.3 k8s driver, gateway `k8s-s5`) — the placeholder/
  substitution model confirmed live: the sandbox env holds an opaque
  placeholder (`openshell:resolve:env:v15…`), the proxy substitutes the
  real credential only at profile-authorized endpoints, `provider list`
  exposes key names only. Per-harness discovery: the real CLI binaries
  and API hosts per ccbox image were read read-only via the quay.io
  registry API (no container engine on the host; ccbox=claude under
  `/home/coder/.local`, ocbox=opencode, qcbox=qwen, cxbox=codex,
  ompbox=omp; per-image hosts from each image's `firewall-domains-*.txt`
  layers). One complete profile `m8-ccbox-claude-maas` (binaries curl +
  claude paths; endpoint MaaS host:443 `/v1/**` — RHOAI MaaS
  OpenAI-compatible gateway) linted, imported, provider created on the
  gateway from the real credential file (value never printed), sandbox
  from `quay.io/guimou/ccbox:latest` with `--provider`; effective policy
  `_provider_m8_claude_maas` verified. E2E: in-sandbox `GET /v1/models`
  with placeholder-only env → upstream-authenticated HTTP 200 ×3;
  negative tests deny closed (non-authorized host → connection denied;
  wrong path → 403 `policy_denied`; non-authorized binary (node) →
  denied; junk placeholder → 401 upstream); key never in env/files
  inside the sandbox. Adaptation table for the remaining four harnesses
  recorded (one profile per harness — never shared blindly). Gotchas:
  ccbox claude binary not exec-readable by the sandbox uid (0700 coder
  vs the SCC range, no sudo) → curl carried the attribution proof;
  upstream MaaS catalog empty (chat 404 — auth fine, no deployments
  published); `--credential KEY` bare form expands through the shell
  (use exported env); `profile import` is create-only.
  `docs/project/spikes/S8-provider-profiles.md` filled, ADR-005 S8
  consequence updated, status page updated.
- Spike S6 (issue #5) findings: template-vs-inline create composition
  **settled** on the same OpenShift 4.21.35 cluster (OpenShell 0.1.3 k8s
  driver, S4's `spike-s4-repos` PVC, S2 policy) — the SDK surface answers
  the spec question **yes**: one `CreateSandboxRequest` carries template
  reference + policy + provider attachments together (`SandboxFromTemplateSpec`,
  `createFromTemplate` builds a single createSandbox RPC); but no
  driver-config field exists on either curated interface — the driver
  config lives on `SandboxWorkloadTemplateSpec.driver_config` (template
  path) or via the `rawSpec` shallow override (inline path, escape hatch
  for proto-only fields e.g. Kata S9 runtime class). Equivalence verified
  live: template-created vs inline sandbox (same image, cpu/mem, S4 PVC
  driver config, S2 policy) → identical pod spec, resources, PVC mount,
  effective policy, live enforcement — only the provenance annotation
  (`created_from_workload_template`) differs; template+inline composition
  is impossible by design (CLI `--template` arg conflicts + server
  `invalid_argument` governance validation, `sandbox.rs:787-812`). No
  template Update RPC (exactly Create/Get/List/Delete) — template changes
  are delete + re-create. Per-create attachments verified on both paths:
  `--policy` composes with `--template` and with `--driver-config-json`
  (S2 create-time-only rule stands); provider attachment by reference
  verified end-to-end with credential audit (pod env carries only
  placeholder; the raw credential value is absent from the create
  request, pod spec, and sandbox env — invariant #3 holds);
  `request_id` (at-most-once UUID) available for durable admission from
  M2. Settled composition: backend composes `createFromTemplate` — one
  `SandboxWorkloadTemplate` per harness image (invariant #5) owning
  image/resources/driverConfig, per-create policy (invariant #2),
  provider names only (invariant #3), non-secret env only (invariant
  #6).
  `docs/project/spikes/S6-template-composition.md` filled,
  ADR-002/ADR-006 composition consequences settled, status page updated.
- Spike S7 (issue #7) findings: central AGENTS.md wiring verified
  **go** on the same OpenShift 4.21.35 cluster (OpenShell 0.1.3 k8s
  driver, S4's `spike-s4-repos` PVC) — the mechanism is **clone-time
  symlink bootstrap** from `/sandbox/repos/.config/`: `AGENTS.md` is
  the single canonical name because all five harnesses read a repo-root
  `AGENTS.md` natively (Claude Code since v2.1.277, Qwen reads an
  existing one, OpenCode/Codex/omp as primary), per-harness files
  (`CLAUDE.md`/`QWEN.md`) optional for harness-specific content. The
  never-clobber guard (`-e || -L`, repo file always wins) verified
  byte-identical (sha256 before/after) on pre-existing per-repo files;
  fresh clones pick up the central file; absolute symlink targets are
  portable because every sandbox mounts the PVC at the identical path
  `/sandbox/repos` (verified across two sandboxes). Live facts recorded
  for the console: the default worker policy (no `--policy`) already
  reaches `.config/` via `include_workdir: true`, so clone/wiring
  sandboxes need no custom policy, while the pinned-repo S2 worker
  shape needs one extra `read_only: [/sandbox/repos/.config]` entry
  (prover-unverifiable, `unresolved_filesystem_path`); harness
  `@`-imports are the documented no-symlink fallback for Windows
  checkouts, and the Claude Code external-import approval dialog on
  out-of-repo absolute imports is the one interop hazard the
  `AGENTS.md` symlink wiring avoids. Unobserved on this cluster (no
  harness binaries in any reachable image, outbound net denied): the
  end-to-end harness-load check — recorded as doc-derived. Console
  gotchas: never commit the wiring symlinks (Windows `core.symlinks`),
  Claude Edit/Write refuse symlink writes (central files stay
  console-owned), and a stray `--` token in `sandbox create` becomes
  the canonical main process → silent 300 s `ProvisioningTimedOut`
  with the policy revision stuck `Pending`.
  `docs/project/spikes/S7-central-agentsmd-wiring.md` filled,
  ADR-006 channel 3 settled, status page updated.
- Spike S2 (issue #3) findings: filesystem policy viability verified
  **go** on the same OpenShift 4.21.35 cluster (OpenShell 0.1.3 k8s
  driver) — a per-sandbox policy pins `/sandbox/repos/repo-a` read-write,
  denies every read/write outside it (sibling repo, PVC root,
  `/.openshell`), keeps `/tmp` (tmux socket dir) writable, and enforces
  under `landlock.compatibility: hard_requirement` (fail-closed verified;
  `best_effort` control showed identical enforcement on a healthy kernel
  with no silent drop, so `hard_requirement` stays settled per invariant
  #2); passes the prover as `within_boundary`. Live facts recorded for
  the console: `--policy` composes with `--driver-config-json` per
  create, filesystem policy can never change live (`policy set`
  additions save but do not take effect; removals/Landlock rejected) so
  any pin change requires sandbox recreate, driver HOME is `/sandbox`
  with harness state dirs not pre-existing (list them or first-run
  fails), and prover 0.1.3 returns `unsupported`
  (`unresolved_filesystem_path`) on any non-identical boundary-vs-
  candidate path pair — never `exceeds_boundary` for filesystem
  additions. `/sandbox/repos/.config/` (central AGENTS.md, S7) is
  unreadable under the settled shape.
  `docs/project/spikes/S2-filesystem-policy-viability.md` filled,
  ADR-003 spike-verified go, status page updated.
- Spike S5 (issue #1) findings: Agent Sandbox controller v1.0.6 + OpenShell
  0.1.3 Kubernetes-driver admission verified go on the target OpenShift
  4.21.35 cluster — sandbox pod pairs pass `restricted-v2` with zero
  privileged settings and OVN-Kubernetes enforces the per-sandbox
  `NetworkPolicy` (verified denial + control); gateway values snapshot with
  `allowDriverConfig=true` recorded; OpenShift SCC gotcha (chart's default
  `fsGroup`/`runAsUser` 1000 rejected by `restricted-v2` against the
  namespace UID range `1000790000/10000`) documented for #2/#11;
  `docs/project/spikes/S5-openshift-admission.md` filled, ADR-001 spike
  outcome recorded, status page updated.
- Spike S4 (issue #2) findings: caller PVC mounts + admission labels
  verified go on the same OpenShift 4.21.35 cluster — labeled CephFS RWX
  repos PVC (`spike-s4-repos`, 10Gi, `openshell.ai/sandbox-attachable`
  labels) mounts at `/sandbox/repos` via
  `--driver-config-json` `volumes[]`/`volume_mounts[]`, replacing the
  per-sandbox workspace PVC; RW persistence across sandbox stop/start;
  two concurrent workers on the one PVC with no cross-writes and correct
  ownership (namespace SCC UID range 1000790000, no `sandbox_uid`
  override; CephFS honors `fsGroup`); unlabeled PVCs rejected by
  required-label admission with `resource_admission` left ON (read-only
  mounts also require approval); caller PVCs resolve in the sandbox
  namespace (release namespace when unset); `sub_path` variant untested.
  `docs/project/spikes/S4-pvc-mounts-admission.md` filled, ADR-002 spike
  outcome recorded, status page updated.
- Spike S3 (issue #4) findings: the SDK terminal path verified go with
  three conditions — `ExecSandboxInteractive` (PTY, binary
  streams) works end-to-end behind a Node websocket bridge to xterm.js
  against the deployed OpenShell 0.1.3 gateway (sandbox `s3-term`, ccbox
  image, `tmux 3.7c`); interactive echo loop + tmux bootstrap/attach
  exercised, resize/Ctrl-b scenarios wired but not observed to
  completion (M2 re-run residual, flagged not claimed); conditions: grant `read:packages` and
  install/verify the actual `@nvidia/openshell-sdk` package (the spike
  validated the confirmed surface from the v0.1.3 source — the GitHub
  Packages token lacked `read:packages`); the console backend proxies
  gRPC (gateway 0.1.3 exposes no Connect-protocol/WebSocket RPC
  endpoints); ADR-004's bootstrap consequence amended to durable setsid
  daemonization of the tmux server (an exec-channel child server dies
  with the channel). Pre-auth boundary held: bridge bound to `127.0.0.1`
  only, gateway reached solely by the bridge process.
  `docs/project/spikes/S3-terminal-streaming.md` filled, ADR-004
  updated, status page updated.
- Spike S9 (issue #11) findings: `pod.runtime_class_name` acceptance,
  fail-closed RuntimeClass validation, admission-label composition, and
  the full OpenShell policy stack on the runtime-class path verified go
  with a probe RuntimeClass (`runc` handler) under per-create
  `--driver-config-json`; Kata runtime **no-go on the target cluster** —
  node is a KubeVirt VM and the sandboxed-containers operator is
  bare-metal-only (install would reboot the only node, R13); guest-kernel
  Landlock/seccomp verdict deferred to a Kata-capable cluster (OpenShell
  fails closed, never silently weakened); provider-profile import +
  placeholder-injection fact base recorded; M2 UX fact base added;
  `docs/project/spikes/S9-kata-runtime-class.md` filled, ADR-001
  runtime-class addendum updated, status page updated.
- Spike S1 (issue #6) findings: **Keycloak (the platform-side RHBK
  instance) chosen as the OIDC source** for the console session and the
  gateway's OIDC auth mode — OpenShift OAuth fails the gateway's OIDC mode
  (opaque `sha256~…` tokens, no `jwks_uri` in the
  `oauth-authorization-server` metadata, route 404s the well-known paths;
  the body's fallback trigger fired); full authenticated flow verified go
  against a throwaway realm on the existing RHBK operator install
  (`v26.4.16-opr.1`) — browser → console PKCE (S256) redirect → token
  (900 s lifetime, `groups` claim present) → gateway API accepted, CLI
  device-flow login + `sandbox list` go, unauthenticated requests rejected
  (`missing authorization header`) while OIDC was on; gateway auth-only
  mode requires `--set-string` with explicit empty roles (the chart omits
  empty `--set` values from the rendered TOML, so compiled RBAC defaults
  applied instead); **gateway reverted to #1's unauthenticated state and
  verified** (mTLS registration works, zero OIDC lines in the rendered
  config, throwaway OAuthClients + realm + CLI registration deleted);
  configuration documentation tracked in #13.
  `docs/project/spikes/S1-oidc-source.md` filled, ADR-005 IdP decision
  recorded, status page updated.

- M3 wave 1/2 (issue #32) — unified error-body shape on `GET /api/repos`:
  the route's bare `{ error: string }` 503 arm becomes the D5 structured
  `{ error: { code: 'repos_root_unavailable', message } }` — every
  backend route now speaks the one shape; the frontend `App.tsx` comment
  and `sandboxStore.ts` `errorText` comment updated (the structured arm
  is the only shape; no second parser), `repos.test.ts` pins the new
  body.
- M3 wave 2 (issue #40, merged `af14ab1a`): launch-form editor Select —
  see the Added entry above.

- M5 wave 1 (issue #49) — Helm sharedEnv polish: the console chart bakes
  `TZ: "UTC"` as the default under `values.sharedEnv.data` (ADR-006
  channel 1), so the six sandbox templates carry a deterministic timezone
  at the next re-seed (the M3-c fresh-cluster finding: empty `data` → 0
  env entries); proxy and tool-default keys stay operator fill-ins
  (cluster-specific, deliberately not defaulted), noted under ADR-006's
  channel-1 Decision text; chart version/appVersion unchanged (release
  issue 8 owns it), `templates/` untouched.
- M5 wave 1 (issue #50) — OpenShift Route template: new
  `infra/helm/agents-jukebox/templates/route.yaml` exposing the frontend
  Service (targetRef `{{ fullname }}-frontend`, targetPort the Service's named
  port `http`) with `spec.tls.termination: edge` (the cluster wildcard cert is
  publicly trusted per S1:67-68; the frontend stays plain HTTP on 8080) and
  `spec.host` OMITTED — OpenShift auto-assigns
  `<route-name>-<namespace>.<apps-domain>`, which matches #13's redirect-URI
  pattern under the pinned `metadata.name: agents-jukebox`; values keys
  `route.enabled` (default true, `--set route.enabled=false` renders no Route)
  and `route.name` (override for a colliding release name) under the existing
  values structure; Chart.yaml version/appVersion unchanged (release issue 8
  owns it); CONTRIBUTING.md's Helm gate line renders the Route in its
  expectation.
- M5 wave 1 (issue #14) — cluster prerequisites deployment document: new
  `docs/architecture/deployment.md` — the one document a cluster admin
  follows to stand up everything agents-jukebox needs platform-side: the
  OLM operators table (cert-manager `v1.20.1`, RHBK `v26.4.16-opr.1`, ODF
  `v4.20.19-rhodf`, OLM built-in) and the NOT-OLM components table (Agent
  Sandbox controller v1.0.6 via kubectl manifest, OpenShell gateway chart
  0.1.3 via Helm) in separate sections, the optional Kata/sandboxed-
  containers path (S9/#11-gated), the install order (storage before PVC
  work, cert-manager before routes, Keycloak before OIDC registration,
  console release last), the `ocs-external-storagecluster-cephfs` RWX
  storage class, and the fresh-cluster gotchas (the SCC range 1000790000,
  PVC adoption via `--take-ownership`, fsGroup/CephFS ownership); versions
  are the 2026-10-10 observed baseline; `overview.md`'s issue-pointer line
  now links the doc (topology cross-linked, not duplicated); no operator
  YAML in the repo — deployment stays platform-side.

- M5 wave 1 (issue #13) — Keycloak (RHBK) configuration guide: new
  `docs/architecture/keycloak-configuration.md` consolidating the S1
  spike's platform-side OIDC configuration — realm `agents-jukebox`
  (access 900 s / refresh 1800 s / `sslRequired=external`), the two
  clients (`agents-jukebox-console` public PKCE + device-grant
  attribute + audience and groups mappers; `agents-jukebox-gateway`
  confidential `client_credentials` seeding the `agents-jukebox-oidc`
  Secret, names/keys only), issuer/JWKS (publicly trusted route cert,
  no private-CA ConfigMap), the `groups`-claim mapping path with its
  ADR-005 rationale, the OpenShell-chart enable command with explicit
  `--set-string` empties (the TOML empty-string omission gotcha) and
  the CrashLoopBackOff recovery path; `docs/architecture/overview.md`
  Deployment topology points at the guide instead of the #13 issue
  pointer.

### Fixed

- M5 wave 3 (issue #46) — stale `clone.ts` line references in
  `apps/backend/src/repos/sweeper.ts` comments updated to the post-#45
  numbers (`clone.ts:96` → `:100`; `clone.ts:233-235` → `:237-241`);
  comment-only, zero behavior impact (the M4 drift-check residue).
- M5 wave 3 — Keycloak configuration guide corrected from the #52 live
  runs: the gateway client's OWN audience mapper is required (a
  mapper-less service-account token carries `aud: account` only → the
  gateway rejects `InvalidAudience`; backend pod restart needed — the
  SDK caches the minted token), and the CLI browser flow needs
  localhost wildcard redirect URIs on the console client (the headless
  device grant needs none and is the working path).

- M4 wrap-up (drift check): `sandboxStore.ts` comment updated — the
  `TERMINAL_UI_PHASES` reference to the backend's `TERMINAL_PHASES` now
  points at `clone.ts:19` (wave 1 moved the constant); comment-only.
  Residual stale `clone.ts` line references in `sweeper.ts` comments filed
  as issue #46 (not M4-caused, comment-only).

- M3-a console topology (issue #37): one release into the `openshell`
  sandbox namespace — the backend now reads the same `repos-pvc` the
  sandboxes mount (the namespace-scoped PVC finding, the M2 LIVE
  FINDING's root cause); `podSecurityContext.fsGroup` 1000800000 →
  1000790000 (the `openshell` SCC range); the chart keeps rendering the
  PVC (spec unchanged) and adopts the pre-existing bound claim via
  `helm --take-ownership`; the runbook drops the mTLS secret-copy step
  (`openshell-client-tls` originates in `openshell`) and gains teardown and
  PVC pre-flight steps; NOTES.txt, overview.md and status.md updated;
  no backend/frontend code change.
- M0 skeleton review round 1 (issue #9): CI installs pnpm via `pnpm/action-setup` before `setup-node` caches it (setup-node's `cache: pnpm` requires pnpm on PATH); frontend `index.html` moved to `apps/frontend/index.html` (Vite default entry); Helm chart uses the `fullname` helper for resource names (honors `--release-name`) and `PORT` from `values.yaml`; dead root `@types/node` dep, dead turbo `lint`/`format` tasks and inert root vitest `include`/`exclude` removed; `CONTRIBUTING.md` quality-gate wording names the actual CI job order and the raw Biome command.
- M0 drift findings: `docs/development/agent-profile.md` layout/verification/runtime sections updated to reflect landed M0 (pnpm workspace live, dependency install user host-side, scoped gate wording, dev-runtime host-side with log-based verification); `CONTRIBUTING.md` spike list corrected to S1–S9 (nine records) and the toolchain claim corrected (host shells install pnpm 9 directly, no Corepack).

### Changed

- M4 wrap-up (docs sync) — `status.md` rewritten for M4 (current-phase
  table with the three issues and SHAs; the M3 fresh-cluster session,
  spike-handoff bullets and runbook consolidated under Done); M3 marked
  merged and M4 marked done in `overall-plan.md` (M5 next); the
  second-worker warning added to `overview.md` § System description;
  ADR-003's two-workers consequence updated from "may warn" to the
  implemented advisory Alert; `docs/development/agent-profile.md` ADR
  count corrected to 9.

- M2 (Launch + terminal) wave 1 (issue #25) — docs: `status.md` rewritten
  for M2 wave 1 (M2 is current; M1 table preserved under `Done`); added
  the five-harness-template seeding procedure (operator snippet calling
  `seedHarnessTemplates`, delete + re-create as the only maintenance path
  — no template Update RPC), the D8 ratified tag table with index digests
  recorded for the audit trail, and the in-cluster deployment runbook
  (image build/push, mTLS secret copy by name + key paths only, `fsGroup`
  cross-pod CephFS ownership rationale, deploy-only verification, and the
  real-gateway legs including the M1-deferred 4e/4f/4g).
- M2 (Launch + terminal) wave 1 (issue #25) — `REPOS_MOUNT_PATH` dedup:
  the constant is now imported from `@agents-jukebox/shared` in
  `repos/clone.ts` (previously the re-export through
  `driver-config.js`); `driver-config.ts` no longer re-exports it.
- Documentation restructured for progressive disclosure: `AGENTS.md`
  reduced to index + invariants + instructions; knowledge moved to
  `docs/architecture/overview.md`; decisions split into
  `docs/architecture/adrs/`; spikes moved from a bullet list to
  `docs/project/spikes/` records; roadmap and status pages added.
- Skills and agents adapted from the emauria project rewritten for this
  repository: `plan-milestone` body restored, `verify`/`domain-rules`/
  `test-ui`/`boundary-reviewer` rewritten, `implement` harness paths fixed;
  emauria-only skills removed (`build-frontend`, `design-schema`,
  `scaffold-endpoint`, `build-adapter`, `translate-files`).
- `CONTRIBUTING.md` spike list link fixed to `docs/project/spikes/`;
  `AGENTS.md` index table merged.
- `CONTRIBUTING.md` gained a § Quality gate; root `AGENTS.md` points to it; `docs/architecture/overview.md` documents the M0 chart.
- Spike S8 landing: `docs/project/spikes/S8-provider-profiles.md`
  Findings filled (mechanism confirmation, per-harness discovery table,
  the complete adapted profile, the four-harness adaptation path,
  negative-test results, gotchas), ADR-005's S8 consequence updated with
  the verified per-harness profile path and the go decision, status page
  S8 row closed (M0 spikes complete).
- M5 wave 1 (issue #51) — Backend OIDC service credential: four optional
  backend config keys (`oidcIssuer`/`oidcClientId`/`oidcClientSecretPath`/
  `oidcAudience`, env `OIDC_*`, partial set fails loud at load), an
  `oidcTokenProvider` wire into `createGatewayClient` (SDK `clientCredentials`,
  the client secret read lazily from the mounted file per token exchange —
  PATH in env only, invariant 6), and the values-gated Secret volume +
  mount + env block on the backend Deployment (all-empty defaults render the
  manifest byte-identical); chart version/appVersion unchanged (release
  issue 8 owns it). The gateway auth-mode enable stays wave 2 (issue #52);
  this issue is code-only.

- M5 wave 1 (issue #48) — console UI shell: one PatternFly v6 `Page` with a
  masthead (brand, static user pill, theme-toggle placeholder), a vertical
  left nav (Launch, Sandboxes) with active-item highlight (client-side view
  switching, `useState` — no router lib, ADR-005), and a footer with the
  build-time version (`__APP_VERSION__` Vite `define` from
  `apps/frontend/package.json`) + the GitHub source link; the launch form
  and sandbox panel move into the shell's content area unchanged (POST
  bodies, refresh-before-POST, second-worker warning and 409 rendering
  behavior-locked); `/terminal/<name>` stays the bare full-page terminal
  (rules-of-hooks guard untouched); `@patternfly/react-core` 6.6.1 exports
  dist-verified (`Masthead*`, `Nav*`, `Page*`; no `PageFooter` in 6.6.1 —
  plain `<footer>`).
