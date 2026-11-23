# Phase 3 plan — Agent portal

Status: **drafted 2026-10-22 and mirrored to GitHub** (milestones M6–M11,
issues #68–#97, plus #52 carried into M7). The issue is the tracker;
this file is the revision artifact — revise here first, then amend the
issue. **Amended 2026-10-22** after the AgentOps workshop review
(§ Amendment 2026-10-22): items 6.0, 9.7, 9.8, 10.6, 10.7 and spikes
S11/S12 are new (issues #109–#113); 9.1, 9.3, 9.6 and 10.4 changed
(#84, #86, #89, #93 amended).

| Item | Issue | Item | Issue | Item | Issue |
|---|---|---|---|---|---|
| 6.1 | #68 | 7.5 | #76 | 9.3 | #86 |
| 6.2 | #69 | 8.1 | #77 | 9.4 | #87 |
| 6.3 | #70 | 8.2 | #78 | 9.5 | #88 |
| 6.4 | #71 | 8.3 | #79 | 9.6 | #89 |
| 7.1 | #72 | 8.4 | #80 | 10.1 | #90 |
| 7.2 | #73 | 8.5 | #81 | 10.2 | #91 |
| 7.3 | #74 | 8.6 | #82 | 10.3 | #92 |
| 7.4 | #75 | 8.7 | #83 | 10.4 | #93 |
| (gateway OIDC enable) | #52 → M7 | 9.1 | #84 | 10.5 | #94 |
| 6.0 | #109 | 9.2 | #85 | 10.6 | #112 |
| 9.7 | #110 | 9.8 | #111 | 10.7 | #113 |
| 6.5 | #115 | 6.6 | #118 | | |
| 8.3a | #139 | | | 11.1–11.3 | #95–#97 |

Read with: [`../overall-plan.md`](../overall-plan.md) (why this phase
exists and what we keep from Phases 0–2),
[`../lessons.md`](../lessons.md) (verified facts about the gateway and
the cluster that every item below relies on),
[`../../architecture/overview.md`](../../architecture/overview.md)
(target architecture), ADR-010 to ADR-014 (the decisions this phase
implements).

## Goal

A user of the organization opens the console URL, logs in with the
configured Keycloak realm, sees the agents available to them, starts or
resumes one and works with it in a browser terminal. They can create
further agents by picking a harness and storage, configure each agent's
OpenShell exposure (allowed websites, environment variables, credentials
substituted at LLM or tool endpoints) from the console, and share an
agent with other users or groups. When an agent is blocked on a host it
was not given, the owner sees the gateway's pending rule and approves or
rejects it within the administrator's ceiling. An administrator curates
which harnesses exist, which network access is allowed globally, and
which shared credentials and volumes users may attach. Agents that
serve a web UI (a tweaked VS Code harness) can be opened from the
console once spike S12 shows how to gate that behind the session.

Everything below is the technical foundation; scenario helpers ("an agent
for my accounting tasks") come after this phase.

## What changes versus Phases 0–2

| Phase 0–2 shape | Phase 3 shape |
|---|---|
| Stateless launch of `<harness>-<repo>` sandboxes | Persistent **agent** record (PostgreSQL); the sandbox is the agent's runtime |
| One shared repos PVC, policy pins one repo | Private volume per agent; optional admin-provided shared volume (ADR-010) |
| Repo list + clone-via-sandbox as entry point | Retired; the agent clones inside its own volume |
| No console authentication | Keycloak OIDC login on every API and websocket route; owner / shared-with / admin (ADR-011) |
| Credentials pre-created by the operator with the CLI | Relayed by the backend to OpenShell providers, never persisted; admin shared providers (ADR-012) |
| Two images (nginx + backend) | One image, Fastify serves the SPA (ADR-013) |
| Hand-rolled PatternFly shell | sardeenz UI skeleton: masthead, sidebar, theme toggle, notifications, user menu (ADR-013) |
| Empty default command (login shell); harness never ran | Harness starts at launch inside tmux; images adapted for the sandbox uid |

## Milestones

Numbering continues from M5. Each milestone is one shippable increment
with a milestone branch and one PR into `dev`. Items are sized for a
fresh agent with this repository's context; each carries acceptance
criteria and the verification expected. "Real gateway" means the dev
cluster's OpenShell gateway, never a mock only.

### M6 — Harness runs

Goal: a harness actually starts through the console and makes a real
LLM call through provider substitution. Nothing later is testable
without this; it is also the smallest milestone.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 6.0 | **Upgrade to OpenShell 0.1.5 (gateway, CLI, SDK).** Before any live M6 work: `helm upgrade` the dev gateway to chart 0.1.5 (images 0.1.5), CLI 0.1.5, `@nvidia/openshell-sdk` `^0.1.5` in the backend; regenerate nothing by hand — the chart's certgen hook and `checksum/gateway-config` roll what is needed. Re-verify the `lessons.md` facts the release notes touch: restricted-PSS install (`pkiInitJob.securityContext`, `fsGroup`/`runAsUser` null per the 0.1.5 OpenShift doc versus our namespace-range values), stop/start of a sandbox in `Error`, labeled workspaces after a gateway restart, the OCSF log file now `.jsonl`, hostname rules bound to supervisor DNS. **Breaking:** SDK callers that set pod labels or annotations on the template are rejected unless `allowed_pod_labels` / `allowed_pod_annotations` are set in `[openshell.drivers.kubernetes]`; audit `gateway/client.ts` for any label we send (the Phase 0–2 worker labels go in 8.7) and the reserved `internal.openshell.ai/` prefix. Update `deployment.md`, `lessons.md` § Stack and the chart pin. | Gateway reports 0.1.5; the existing create/stop/start/exec facade tests pass against it; `deployment.md` step 3 installs 0.1.5 in a fresh namespace. | Live on the dev cluster; gate. |
| 6.1 | **ccbox images usable by an arbitrary uid.** In `guimou/ccbox` (user-owned), make the five images run as any uid in the OpenShift SCC range: group-writable `/home/coder` (`chgrp 0`, `chmod g=u`), harness binaries and their npm trees world-readable and executable, `HOME` honoured when the driver sets it (OpenShell sets `/sandbox`). Keep the images working for the workstation launchers. Publish tags and record their digests. | `openshell sandbox exec` as uid 1000790000 runs `<harness> --version` in all five images; the workstation `ccbox` smoke still passes in the ccbox repo. | Live on the dev cluster; digest table in `lessons.md`. |
| 6.2 | **Launch starts the harness.** Default sandbox command becomes the harness CLI inside the tmux session (not a login shell); `HOME` and harness state dirs live on the agent volume (M8) — for M6, on the sandbox's own workspace. Remove the free-text command and editor Select from the launch form. | Opening the terminal shows the harness prompt, not a shell; Start gives a fresh harness session on terminal attach (continuity: 8.3). | Real gateway, browser terminal, screenshot in the PR. |
| 6.3 | **First end-to-end LLM call.** With the `m8-*` providers attached, a prompt typed in the harness returns a model answer through the MaaS endpoint; the real key never appears in the pod env. | One recorded transcript per harness that has a working provider profile (minimum: ompbox, plus an ompbox browser run). ccbox deferred to #124, superseded by #227 (user decision 2026-10-23). | Real gateway; S8 spike record updated with the result, `lessons.md` gotcha 1 closed. **Note (#70, updated 2026-11-21):** ccbox is wired (derived env, profile, binary); the original `/v1/messages` stream-hang premise (#124) did not reproduce on the 2026-11 MaaS build, and the remaining blocker is vLLM rejecting Claude Code 2.1.303's inline `role:"system"` with a 400 — tracked in #227 (upstream-filed; #230 is the translating-proxy fallback). Evidence covers the other four harnesses plus an ompbox browser run. |
| 6.4 | **Harness network baselines.** Import `firewall-domains-<harness>.txt` from ccbox into `packages/shared` as the per-harness minimum egress allowlist (the hosts a harness needs to function at all). Data only; consumed by M9. | Shared constant per harness with a provenance comment and a test that it is non-empty and well-formed. | Unit tests. |
| 6.5 | **CI builds and pushes the console image** (added 2026-10-22, user decision Q9 of the M6 planning). `console-image.yml` on `vX.Y.Z` tags and `workflow_dispatch`, registry token as a BuildKit secret only, digest in the job summary. | A dispatched run pushes `quay.io/rh-aiservices-bu/agents-jukebox:<branch-slug>-<shortsha>` and reports its digest; no token in any layer or build arg; the image runs on the dev cluster through `helm upgrade`. | CI run on the milestone branch plus a dev-cluster deploy; landed on `dev` directly (PR #116). |
| 6.6 | **Reproducible dev-environment install recipe** (added 2026-10-22, dev cluster teardown). `infra/dev-install/install.sh`: idempotent steps from namespace to verify, Keycloak realm reconciled as code, provider profiles and templates through the backend ops CLI; provider credentials stay user-only. | On a new cluster, following only the repo: SSO login, `/api/auth/me` admin, six profiles and six templates, a sandbox at `ready`; re-runs are no-ops; no secret in the repo, output or history. | A fresh-namespace trial on a real cluster. |

### M7 — Platform: one image, PostgreSQL, login, UI shell

Goal: the deployable foundation. One container serves API and SPA, every
route is authenticated against Keycloak, the database exists with a
migration runner, and the sardeenz UI skeleton is in place with empty
pages. Nothing agent-specific yet.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 7.1 | **Single image.** Backend serves the built frontend with `@fastify/static` (SPA fallback); one `Dockerfile` at the repo root; Helm chart collapses to one Deployment, one Service, one Route; nginx config and the frontend image are removed; version surfaces reduced to Chart `version`/`appVersion`, the workspace `package.json` files and one image tag. | `helm template` renders 1 Deployment + 1 Service + 1 Route + PVC + ConfigMap; `curl /` returns the SPA and `/api/health` the JSON. | Gate + Helm lint + live deploy on the dev cluster. |
| 7.2 | **PostgreSQL store.** `pg` pool from `DATABASE_URL`, numbered SQL migrations under `apps/backend/src/db/migrations/`, runner under a Postgres advisory lock (sardeenz pattern), `schema_migrations` table, run at startup; Helm template for an in-cluster PostgreSQL (StatefulSet + PVC + existing-Secret reference, never a templated password) with a `postgresql.externalUrlSecret` alternative; dev instructions for a local Postgres. Integration tests run against a real database when `TEST_DATABASE_URL` is set, skip otherwise. | Backend refuses to start without a reachable DB; migrations idempotent across two replicas. | Gate + a CI job with a Postgres service container. |
| 7.3 | **Keycloak login (backend).** OIDC Authorization Code flow with PKCE against the realm's console client; backend-issued session JWT (`@fastify/jwt`) carrying `sub`, username, email, groups; `authenticate` and `requireAdmin` decorators; admin = member of the configured Keycloak group; public routes limited to `/api/health`, `/api/auth/*`, static assets; websocket `/term` authenticated by a short-lived ticket. Users table upserted at login (`sub`, username, email, last groups snapshot). Rework the existing `OIDC_*` env into a documented auth config block; the gateway service credential (M5 #51) is unchanged. | Unauthenticated `/api/*` → 401; non-admin on an admin route → 403; login round-trip against the dev Keycloak works; token never in `localStorage`. | Gate + live login on the dev cluster. |
| 7.4 | **UI shell (sardeenz pattern).** Add `react-router`; port the sardeenz skeleton to React 19 + Biome: `Page` with masthead (hamburger, brand, Sun/Moon theme toggle writing `pf-v6-theme-dark`, notification badge + drawer, user dropdown with logout), sidebar `Nav` from a routes table with version footer, `AuthContext`, `NotificationContext` (toasts + drawer), `ConnectionContext` states (initializing, connecting, failed, access denied), Login / OAuth callback / Access denied pages. Pages: Agents (empty state), Administration (admin only, empty). Remove `ConsoleShell.tsx` and the launch form. | Both themes render correctly; keyboard navigation and ARIA labels on every control; no `pf-` class without the `v6` prefix; no hardcoded colors. | Vitest + browser verification in both themes with screenshots. |
| 7.5 | **Deployment docs.** Rewrite `deployment.md` and `keycloak-configuration.md` for the single release: console client redirect URIs, groups mapper, admin group, DB secret, image. Record the from-scratch install order and verify it on the dev cluster. | A fresh namespace reaches the login page following the doc only. | Live run; doc links resolve. |

### M8 — Agents

Goal: the agent as the unit. A user lists their agents (owned and shared),
creates one by choosing a harness and storage, launches, stops, resumes,
deletes it, and works in its terminal. Legacy repo-centric code is
retired.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 8.1 | **Agent schema + store.** Migrations: `agents` (id, name, description, owner_sub, harness, storage_mode `private`/`shared`, volume_name, shared_volume_name, generation, created_at, updated_at), `agent_shares` (agent_id, principal_type `user`/`group`, principal, granted_by, created_at). Store module with typed queries; access query "agents visible to (sub, groups)". | Store tests against the real DB; unique (owner, name). | Integration tests. |
| 8.2 | **Agent API with authorization.** `GET/POST /api/agents`, `GET/PATCH/DELETE /api/agents/:id`, `PUT /api/agents/:id/shares`. Every handler resolves the agent then checks owner / shared / admin in the backend; the UI is never the only gate (invariant 8). Error shape stays the unified `{error:{code,message}}`. | 403 for a non-shared user, 404 never leaks existence to strangers (use 403 consistently or 404 consistently — decide and document). | Gate + route tests. |
| 8.3 | **Private volume per agent.** Backend creates a PVC per agent through the Kubernetes API with its ServiceAccount (admission labels `openshell.ai/sandbox-attachable=true` + workspace label; size from harness defaults); mounted at `/sandbox/home` (OpenShell 0.1.5 rejects a mount at `/sandbox`), `HOME` pointed there by 8.4's inline env; what persists is `HOME`; deleted with the agent (confirmation + explicit "delete data" switch). Optional shared volume (admin-registered PVC name, M10) mounted at `/sandbox/shared/<name>`. Policy: `read_write` keeps `/sandbox` and the shared mount; `hard_requirement`; `/dev/pts` and `/tmp` as before. | Two agents on the same harness never see each other's files; stop/start keeps data; recreate (generation bump) keeps data. | Real gateway denial matrix (S2 method) recorded in `lessons.md`. |
| 8.3a | **Bound agent volume creation.** Per-user agent cap (`agentLimits.maxPerUser` / `AGENT_MAX_PER_USER`, default 5, 0 = no cap) enforced in the same transaction that counts and creates the agent row (row-locked `SELECT ... FOR NO KEY UPDATE`, not an advisory lock or a counter column); admins exempt. Optional namespace storage `ResourceQuota` (`storageQuota.*`, on by default in dev-install, off by default in the chart) backstops the per-user cap and also covers the infra PVCs sharing the namespace. New error codes `409 agent_limit_reached` and `507 storage_quota_exceeded`, distinct because only the first is self-resolvable by the caller. | Cap and quota enforced server-side regardless of UI; a caller at their cap gets 409 before any PVC call; a quota-full namespace gets 507 and the agent row is rolled back; admin create still succeeds past the per-user cap. | Route + store unit tests; real-Postgres concurrency test (row lock holds under concurrent creates); `helm template` quota render checks; real gateway/PVC quota-rejection check deferred to live verification. |
| 8.4 | **Agent runtime lifecycle.** Sandbox name `agent-<13 hex>` (generated `sandbox_name` column, ≤ 19 chars — the gateway's own routable-name cap, not a UUID); create through the **inline** spec path (S6-verified; the template path rejects per-create env and M9 needs env) with image/resources from the harness catalog; inline spec sets `environment.HOME=/sandbox/home`, mounts the 8.3 driver config/policy, and attaches `config.providers[harness]` by reference (Q5-A); makes each harness's state land under `HOME`; requestId per (workspace, agent id, generation) PLUS a per-transition discriminator taken from the observed sandbox state (start/stop need this — a deterministic id alone would replay a stale success for 24h, F2), with the bump-once retry on poisoned ids and a stale-replay guard on create; `start`, `stop`, `recreate` (generation+1, delete-then-create order, used when config requires it), `status` projected onto the agent (`off`, `starting`, `running`, `stopping`, `error`), never stored. Removes `seedHarnessTemplates` and the six templates; the legacy `/api/sandboxes*` routes and the terminal ticket mint become admin-only. | State machine tests (unit + route); live start/stop/resume/recreate on the dev cluster (see `status.md` for current run status). | Real gateway. |
| 8.5 | **Terminal per agent.** `POST /api/agents/:id/term/ticket` mints a single-use agent-bound ticket (owner/shared/admin, `requireOwner: false`); `/term/:agentId` reuses the tmux + xterm bridge with the M7 ticket auth and the 8.2 authorization, re-authorizing at upgrade; reconnect replays tmux history. Frontend: Open navigates to the agent page, whose Terminal tab hosts the live terminal while running; exponential-backoff reconnect on an unexpected close. Legacy name-based terminal stays admin-only until 8.7. | Owner and a shared user both reach the same session; a stranger gets **404** before the upgrade (ADR-011 #78 amendment); an expired ticket gets 401. | Real gateway + browser, verified live 2026-10-23, round 3 on 2026-10-26 (`lessons.md`): owner/shared same tmux session, `HOME=/sandbox/home`, and the harness cwd `/sandbox/home` (omp needed `--allow-home`; observed on console rev 28 through `/term`: omp's status line `📁 ~`, `readlink /proc/<omp pid>/cwd` = `/sandbox/home`, a `pwd > cwd-probe.txt` run from omp's prompt landed in `/sandbox/home`; opencode also in `/sandbox/home`), stranger 404, share-revoked-mid-flight 404, 409 while not running, reconnect banner observed in-browser in both themes, replay in the light theme only. **#153 (open, first-run probe on console rev 32, 2026-10-27, `lessons.md`):** qwen passed (harness PID cwd `/sandbox/home` plus a relative harness-created file); codex's native engine cwd was `/sandbox/home` but no harness-created file resulted (file unproved); claude's wrapper exited with status 1 before a live PID was inspected (cwd and file unproved). Not verified live: the time-expired-ticket 401 (skipped by explicit decision, unit-tested: `auth-tickets.test.ts` for the store and `apps/backend/src/__tests__/term.test.ts` (~line 1179) for the real upgrade path with the clock past the TTL) and the 4409 banner's manual Reconnect action (unreachable live under `AgentPage`'s own status-gating, unit-tested `Terminal.test.tsx` case 5). |
| 8.6 | **Agents UI.** Agents page: cards or table with harness, status, owner, shared badge, Start/Stop/Open/Delete; Create-agent modal (name, harness from the catalog, storage private or shared volume); Agent page with a Terminal tab and a Sharing tab (add user or group principal). Notifications for lifecycle transitions. | Browser-verified in both themes; empty, loading, error states; confirmation on delete. | Vitest + browser screenshots. |
| 8.7 | **Retire the repo-centric code.** Remove `repos.ts`, clone routes, the clone sweeper, `<harness>-<repo>` naming helpers, worker labels, the second-worker warning, `infra/repos/.config`, their tests and docs; mark ADR-008 superseded and fold its replay-state findings into ADR-009's amendment. | No reference to `repos`, `clone`, `WORKER_LABEL_KEY` remains outside `lessons.md` and superseded ADRs. | `rg` sweep + gate (the sweep passes with declared exceptions, see the PR); verified live 2026-10-26 on console rev 29 (upgrade) / rev 30 (rollback to 28), `lessons.md`: `repos-pvc` kept its UID through the upgrade and Helm stopped tracking it; the rollback re-adopted the same claim (same UID and creationTimestamp, WARN `using cluster state as baseline`); the retired routes answer 404 to an admin session; `/term/<non-agent-path>` gets 401 before the handshake even with a valid agent ticket; agent create/start/ticket/`/term/:agentId` tmux attach/stop/delete worked end to end, `/sandbox/repos` absent in the sandbox; sandbox labels are `agents-jukebox.io/kind` and `agents-jukebox.io/agent` only. Not verified live: `/terminal/<name>` NotFound in the browser (no browser tool in the run; unit-tested in `apps/frontend/src/App.test.tsx`). |

**#153 update (2026-11-23):** all three rows are proved. Qwen passed and
Codex passed cwd+file on 2026-10-27; Claude's row passed live on
2026-11-23 on `milestone-m13-reliability-e648248@sha256:95a15c35…`
(`/proc/<pid>/cwd` and a relative `!` probe file both in
`/sandbox/home`; no shim). The 2026-10-27 `ECONNREFUSED` exit-1 state
stays in `lessons.md` as history; the remaining ccbox defect is the
model-call 400 (#227).

### M9 — Agent configuration

Goal: the curated OpenShell exposure per agent, intersected with the
admin's global policy; credentials relayed and never stored.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 9.1 | **Spike S11 — network policy shape, drafts, advisor.** Run [`S11-network-policy.md`](../spikes/S11-network-policy.md) on OpenShell 0.1.5 (after 6.0): the `network_policies` schema (host/wildcard, port, preset, binary scoping, method/path rules), whether `policy update` applies host changes live and whether a running harness sees them, the pending-rule draft RPCs (`GetDraftPolicy`, `ApproveDraftChunk`, `RejectDraftChunk`, `WatchSandbox`) through the SDK with the console's service credential, the policy advisor in manual mode (`policy.local`, skills file), K8s `NetworkPolicy` and DNS interaction, in-cluster TLS egress through the proxy's public-roots trust store, and the prover's coverage of network rules. Gates 9.3, 9.8, 10.6. | Written verdict per question with the exact policy YAML and SDK calls that worked. | Live spike. |
| 9.2 | **Config schema + API.** `agent_config` (agent_id, allowed_hosts text[], env jsonb non-secret, updated_at); `agent_credentials` (agent_id, name, provider_name, hosts text[], env_var, created_at) — values are never columns. `GET/PUT /api/agents/:id/config`; validation (hostnames, env names, reserved names such as `HOME`, `PATH`). Changing config marks the agent `restart required` unless S11 shows live update. | Store + route tests; a secret value in a PUT is rejected at the schema level. | Integration tests. |
| 9.3 | **Network allowlist composition.** Effective allowlist = harness baseline (6.4) ∪ agent `allowed_hosts` ∪ approved pending rules (9.8), ∩ admin global allowlist (M10; until then, a config-file allowlist). Compose the OpenShell network policy at create/recreate; apply live through `UpdatePolicy` when S11 permits, and tell the user whether the running harness picks the change up or needs a restart (S11 question 3). Rules are per binary: the harness catalog's S8 binary table supplies the `binaries` list. | Agent reaches an allowed host and is denied a non-allowed one; an admin-blocked host is denied even if the agent lists it or a pending rule for it was approved. | Real gateway denial test. |
| 9.4 | **Credential relay.** `POST /api/agents/:id/credentials` with `{name, envVar, hosts[], value}`: backend generates a provider profile from the S8 harness adaptation table (binaries per harness) plus the hosts, creates the OpenShell provider with the value in the same request, stores only the reference, logs never contain the value; `DELETE` removes the provider; rotation = delete + create. Attach the agent's providers (and admin shared ones) at create/recreate. | Value absent from DB, logs, pod spec and sandbox env; substitution observed at the authorized host; deny on a wrong host. | Real gateway; invariant 3 test in the backend (log scrubber). |
| 9.5 | **Env injection.** Inline spec `environment` = admin shared env (ConfigMap, ADR-006 channel 1) merged with agent env (agent wins except reserved names); placeholders for credentials come from the provider profile. | Env visible inside the sandbox exactly as composed; secrets never present. | Real gateway. |
| 9.6 | **Configuration UI.** Agent page gains a Configuration tab: allowed websites (chips with validation, baseline shown read-only, admin-blocked shown disabled) with the **pending requests** list from 9.8 beside it, environment variables (key/value table), credentials (name, env var, hosts, value field write-only, "replace" action), and a "Restart to apply" banner. | Browser-verified both themes; write-only secret fields never echo a value. | Vitest + screenshots. |
| 9.7 | **Spike S12 — exposing an agent's web UI.** Run [`S12-service-expose.md`](../spikes/S12-service-expose.md) on 0.1.5: gateway service-domain prerequisites, who can reach an `ExposeService` URL in `STRIP` and `BEARER_PASSTHROUGH`, console reverse-proxy under the Keycloak session (hypothesis A) versus a gateway-gated URL (B), lifecycle across stop/start/recreate. Gates 10.7. Can run in parallel with 9.2–9.6. | Verdict A, B or neither, with gateway values and the console changes required. | Live spike. |
| 9.8 | **Pending network-rule review.** The gateway drafts one pending chunk per blocked binary → host:port in every sandbox (S11 question 4). Backend: `GET /api/agents/:id/network-requests` (pending chunks with host, port, binary, prover `security_notes` and risk findings), `POST …/network-requests/:chunkId/approve` and `…/reject` with the gateway `review_token`; owner, shared-with and admin may act (8.2 authorization), **but approval is capped by the admin global allowlist**: a chunk whose host the admin policy blocks is shown as "blocked by policy" and cannot be approved by a non-admin. Approved chunks are recorded in `agent_config` so a recreate keeps them (9.3). A `WatchSandbox` subscription (or polling until S11 proves it) updates the count; the agent card shows a badge. UI: a "Pending requests" list beside the allowed-websites chips in 9.6 with host, binary, risk findings, Approve / Reject, and a note when the harness must be restarted to use the new rule. | Owner approves a chunk → the host is reachable; non-admin cannot approve an admin-blocked host (403 with a clear code); rejected chunks disappear; the agent card badge counts pending chunks. | Real gateway (S11 fixture) + Vitest + screenshots. |

### M10 — Administration

Goal: the admin supersedes user choices and curates what users can pick.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 10.1 | **Harness catalog.** Table `harnesses` (key, display name, image, tag, digest, default command, resources, volume size default, enabled, provider profile template) seeded from today's `DEFAULT_HARNESS_TEMPLATES`; admin CRUD API + UI; the create-agent modal lists enabled harnesses only. | Disabling a harness hides it from users but keeps existing agents runnable. | Tests + browser. |
| 10.2 | **Global network policy.** Table `global_network_policy` (allowed hosts, blocked hosts, mode `allowlist`/`open`); admin UI; 9.3 reads it. | Effective policy of an agent is viewable by its owner and the admin. | Tests + real gateway. |
| 10.3 | **Shared providers and volumes.** Admin registers gateway providers (created with the CLI or through the relay) as shareable, and PVCs as attachable shared volumes; users pick from these lists. | A shared provider attaches to an agent without the user knowing the value; a shared volume mounts read-write at `/sandbox/shared/<name>`. | Real gateway. |
| 10.4 | **Advanced policy panel (admin).** Read-only view of the composed OpenShell policy per agent (typed rules, approved pending chunks, advisor-proposed rules each labelled with their origin) plus a raw override (YAML) applied at next recreate, with the prover result shown; `GetDraftHistory` as an audit trail of who approved what. | Override round-trips; a prover `unsupported` result is shown, not hidden; the history lists approvals by console user. | Real gateway. |
| 10.5 | **Resource and quota defaults.** Per-harness CPU/memory/volume defaults from the catalog, admin-editable; per-user agent count limit. | Limits enforced in the backend with clear 4xx codes. | Tests. |
| 10.6 | **Policy advisor, gateway-wide, manual approval only.** Set `agent_policy_proposals_enabled = true` and `proposal_approval_mode = manual` in the gateway config (chart `gatewayConfig`, documented in `deployment.md` step 3); never pass `--approval-mode auto` and offer no auto mode in the UI. The harness's proposals (`POST http://policy.local/v1/proposals`) arrive as pending chunks and flow through 9.8 unchanged; the proposal's `justification` is shown next to the chunk. Admin UI: a read-only switch showing the advisor is on, with the explanation that agents may ask but never self-approve. | A proposal made from inside a sandbox appears in the owner's pending list with its justification; `tcp` / `tls: skip` proposals are refused by the gateway (S11 question 5). | Real gateway. |
| 10.7 | **Exposed services for web-UI harnesses** *(provisional, gated by S12 — do not start before the spike's verdict).* Harness catalog gains optional `exposedPort` + `serviceName`; the backend exposes the service at create/recreate (`ExposeService`) and the agent page gains "Open app", gated the way S12 decides (console reverse proxy under the session, or gateway-gated URL). First harness: the tweaked VS Code image, in the user's ccbox repo. | Owner and shared user open the app after login; a stranger gets 403; a stopped agent shows "not running"; the exposure survives recreate. | Real gateway + browser. |

### M11 — Release 0.4.0

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 11.1 | **From-scratch deployment run.** Fresh namespace, follow `deployment.md` only: Keycloak client, DB secret, chart install, first login, first agent, first LLM answer. Fix every doc gap found. | Runbook executes without tribal knowledge. | Live. |
| 11.2 | **Docs and ADR sweep.** `overview.md`, `status.md`, `lessons.md`, ADR statuses, per-area `AGENTS.md`; remove anything describing the Phase 0–2 shape as current. | Link sweep clean; markdownlint clean. | Docs gate. |
| 11.3 | **Release.** CHANGELOG `0.4.0`, version surfaces, PR `dev` → `main`, tag `v0.4.0` (the first tag ever; `main` is at the founding commit today). | Tag exists; `main` matches `dev`. | GitHub. |

## Execution order and dependencies

```text
M6 ──► M7 ──► M8 ──► M9 ──► M10 ──► M11
 │      │      │      │       │
 │      │      │      │       └─ 10.6 needs 9.8; 10.7 needs S12 (9.7) and 10.1
 │      │      │      └─ 9.1 (spike S11) first; 9.3 and 9.8 depend on it;
 │      │      │         9.7 (spike S12) in parallel with 9.2–9.6
 │      │      └─ 8.1 → 8.2 → 8.3/8.4 → 8.5 → 8.6; 8.7 last
 │      └─ 7.1 and 7.2 independent; 7.3 needs 7.2; 7.4 needs 7.3 (done, PR #104)
 └─ 6.0 first (gateway + SDK on 0.1.5); then 6.1 (image work in the ccbox
    repo); 6.2/6.3 need both; 6.4 independent (done, #71)
```

M6 is deliberately small and first: it closes the one blocker that has
been open since spike S8 and gives every later milestone a working
harness to test against. M7 landed before M6's live items (PR #104);
6.0 now opens the live work so that every later live check runs on
0.1.5 and nothing is verified twice.

## Risks and open questions

- **Inline create path and per-agent env (8.4, 9.5) — closed, risk no
  longer open (verified live 2026-10-23).** S6 verified the inline path
  equivalent to the template path, including resources and mounts.
  `composeAgentCreateRequest` (8.4, `agents/runtime.ts`) composes the
  full shape (`environment` + providers + the 8.3 policy) in one
  request and is unit/route tested; the first live tests of 8.4
  (`verify-80-r1.md` rev 22, `verify-80-r3.md` rev 23, `cluster-7cvpm`)
  sent the full shape end to end — create, start, stop, start again
  (HOME data persisted) and recreate (new gateway sandbox id) all
  passed against the real gateway.
- **PVC creation by the backend (8.3).** Needs RBAC on
  `persistentvolumeclaims` in the sandbox namespace and the admission
  labels; CephFS RWX is what the cluster offers. RWO would also do for a
  private volume but prevents the console from reading it; keep RWX for
  now.
- **Policy with the agent volume at `/sandbox/home` (8.3, amended
  2026-10-23 per #79).** `read_write` may not contain `/`; `/sandbox` is
  fine and covers `/sandbox/home`. OpenShell 0.1.5 rejects a caller
  mount at `/sandbox` itself (`validate_workspace_mount_target`,
  `driver_mounts.rs:200-208`), so the agent PVC mounts at
  `/sandbox/home` and 8.4's inline spec sets `environment.HOME` there
  instead of relying on the driver's default `/sandbox` HOME.
- **Unbounded per-user PVC creation (8.3 round-1 security review,
  #139). RESOLVED by #139 (8.3a):** a deploy-time per-user agent cap
  (`agentLimits.maxPerUser`, default 5, 0 = no cap, admins exempt) plus
  an optional namespace storage `ResourceQuota` (`storageQuota.*`, off
  by default in the chart, turned on by dev-install) now bound
  creation. No rate limit beyond the cap itself.
  Runtime adjustment of the cap by a portal admin (rather than a
  redeploy) is tracked separately as #141.
- **Live network-policy update (9.1).** If `policy update` does not
  apply host changes live, every allowlist edit means a recreate; the
  UI already models "restart required", so the product still works.
  Even when it does, the workshop's agent only saw new rules after a
  restart because it connected to its tools at startup; our harnesses
  may behave the same for a long-lived LLM connection. S11 question 3
  decides what the 9.8 UI says after an approval.
- **Pending-rule RPCs need `config:write` and the workspace `admin`
  role (9.8).** The console's service credential must carry them;
  if the gateway's OIDC role mapping gives it less, 9.8 falls back to
  the typed list only. S11 checks this first.
- **In-cluster TLS egress (9.3, 6.3).** The egress proxy trusts only
  public roots (workshop observation, S11 question 7): an agent cannot
  reach a model server or MCP gateway signed by the OpenShift service
  CA, even when allowed. Model endpoints must be public-CA Routes or
  reached through a plain-HTTP in-cluster relay; the MaaS endpoint used
  in 6.3 is public, so M6 is not affected.
- **0.1.5 label/annotation admission (6.0).** The SDK rejects
  caller-set pod labels unless allowlisted in the driver config; the
  console sets none after 8.7, but the Phase 0–2 worker labels still
  exist on `dev` until then — 6.0 must either allowlist them or drop
  them early.
- **Exposed services and the session gate (9.7, 10.7).** A gateway URL
  that anyone with network reach can open would break invariant 4;
  that is why 10.7 is provisional until S12 shows how to put the
  Keycloak session in front of it.
- **ccbox image changes (6.1)** happen in another repository with its own
  release cadence. The console pins digests, so a ccbox change never
  surprises a deployed console.
- **Shared agents share everything** (storage, credentials, session).
  Accepted for this phase (decision 3 in `overall-plan.md`); per-user
  sessions on a shared agent are a later phase.
- **Keycloak reachability from the browser** for the code flow: the
  realm must be reachable at the issuer URL used by the backend. The
  dev RHBK instance is platform-side; verify in 7.3 before building the
  UI on it.

## Amendment 2026-10-22 — AgentOps workshop review

Source: the team's [AgentOps in Action
workshop](https://rhpds.github.io/agentops-in-action-workshop/modules/index.html)
(OpenShift 4.22, OpenShift AI 3.5, Red Hat build of Agent Sandbox,
OpenShell gateway per participant, Hermes agent in a sandbox), its
GitOps charts (`rhpds/agentops-in-action-workshop`
`automation/gitops/tenant-openshell`) and the recipe repos
`rh-aiservices-bu/agentops-rh1-lab` and
`rh-aiservices-bu/agent-harness-in-a-box`. The "OpenShell console" of
module 2 is the CLI's TUI (`openshell term`) served through ttyd; there
is no upstream web UI, so our M9/M10 surfaces remain our own build, but
the TUI's `sandbox_draft` screen showed a gateway feature the plan had
missed. Verified facts carried into `lessons.md` § Observed on other
clusters.

Decisions, one per question reviewed with the user:

1. **Pending network-rule review** (TUI "draft" screen): owners *and*
   admins review and approve the gateway's pending rules, the admin
   global allowlist is the ceiling, and the list sits beside the typed
   hostname chips. → new item 9.8; 9.3, 9.6, 10.4 amended; ADR-012
   amended.
2. **Policy advisor**: enabled gateway-wide, manual approval only, no
   auto mode offered anywhere. → new item 10.6; ADR-012 amended.
3. **Exposing an agent's web UI** (`service expose`): wanted, for a
   tweaked VS Code harness among others; the auth story (console proxy
   under the Keycloak session versus a gateway-gated URL) is unproven.
   → new spike S12 (item 9.7) and provisional item 10.7.
4. **OpenShell 0.1.5**: upgrade gateway chart, CLI and SDK now, before
   the live M6/M8 work. → new item 6.0; S11 and S12 run on 0.1.5.
5. **Recipes**: image conventions (binaries under `/usr/local/bin`,
   HOME `/sandbox`, shared dirs `1777` at build), per-binary rule
   templates, the passthrough-TLS Route for gRPC, the in-cluster TLS
   egress limitation, the sandbox-pod label the chart's NetworkPolicy
   misses. → `lessons.md`; inputs to 6.1, 9.3 and S11.
6. **Agent Sandbox controller**: keep the upstream pin (v1.0.6) for
   the dev cluster; the Red Hat build (OLM `agent-sandbox-operator`,
   channel `preview-0.9`, OpenShift AI 3.5) is recorded as the
   supported alternative in `deployment.md` and validated when a
   cluster with it is available. No plan item.

Mirrored to GitHub on 2026-10-22 as issues #109 (6.0), #110 (9.7), #111 (9.8), #112 (10.6) and #113 (10.7); amendment notes appended to issues #84, #86, #89 and #93.

## Not in this phase

Scenario helpers and harness auto-selection; chat-mode UI per harness;
per-user sessions inside a shared agent; namespace-per-user tenancy;
metrics; Kata runtime class (S9 no-go on this cluster); the policy
advisor's auto-approval mode (decision 2 above); exposed services
beyond what S12 proves.
