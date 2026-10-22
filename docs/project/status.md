# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-10-22 — **M7 merged into `dev` (PR
[#104](https://github.com/rh-aiservices-bu/agents-jukebox/pull/104)).**
Nothing from M7 is deployed or live-validated on a cluster yet. **Phase 3
plan amended** on branch `docs/plan-amendment-agentops-workshop` after
the AgentOps workshop review (`plans/phase-3.md` § Amendment
2026-10-22): new items 6.0 (OpenShell 0.1.5 upgrade), 9.7 (spike S12,
exposing a web UI), 9.8 (pending network-rule review), 10.6 (policy
advisor, manual), 10.7 (exposed services, provisional); spikes
[S11](spikes/S11-network-policy.md) and
[S12](spikes/S12-service-expose.md) written, unrun; ADR-012 amended.
The amendment is **not pushed and not mirrored to GitHub issues yet**.

## Current phase / milestone

Phase 3 — plan in [`plans/phase-3.md`](plans/phase-3.md), decisions in
ADR-010 to ADR-013, GitHub milestones M6–M11 with one issue per plan
item (the 2026-10-22 amendment's items still to file). **M7 — Platform
is done** (`milestone/m7-platform` merged as #104), plus M6 item 6.4
(#71). **Next: M6 live items, starting with 6.0.**

Done in M7 (gate green: lint, typecheck, tests, build, helm
lint/template; nothing exercised on a cluster):

- **#71 (6.4) network baselines** — per-harness egress baselines from the
  ccbox `firewall-domains*.txt` as data in `packages/shared`
  (`HARNESS_NETWORK_BASELINE`, `HARNESS_NETWORK_BASELINE_COMMON`,
  `harnessNetworkBaseline()`), refresh script
  `packages/shared/scripts/refresh-network-baselines.mjs`. The per-harness
  record excludes the common list; the helper is the entry point
  (recorded on #86 for M9).
- **#72 (7.1) single image** — Fastify serves `/api/*`, `/term` and the
  built SPA (`src/static.ts`); one repo-root `Dockerfile` (registry token
  as a BuildKit secret mount); chart = one `<release>-console`
  Deployment, one Service, one Route; nginx and the frontend image
  removed; health moved to `/api/health`; values `backend.*` →
  `console.*`.
- **#73 (7.2) PostgreSQL store** — `pg` pool from `DATABASE_URL` /
  `DATABASE_URL_PATH` (+ `DATABASE_PASSWORD_PATH`), advisory-locked
  numbered migrations at startup (startup fails loud when unreachable),
  `postgresql.*` chart values (sclorg StatefulSet + PVC + Service from an
  existing Secret, or `externalUrlSecret`), CI Postgres service container.
- **#74 (7.3) Keycloak login** — authorization-code + PKCE flow run by
  the backend (`src/auth/`), signed HttpOnly `aj_session` cookie, one
  fail-closed `/api/*` gate (only `/api/health` and four `/api/auth/*`
  routes public) with an Origin check on unsafe methods,
  `authenticate`/`requireAdmin`, in-memory single-use `/term` upgrade
  tickets, `users` and `oauth_states` tables. Also fixes the `/term`
  upgrade crash (#102: guarded URL parsing, socket `'error'` listener).
- **#75 (7.4) UI shell** — sardeenz-pattern SPA shell on React 19 +
  PatternFly 6 + `react-router` 7 (declarative mode): masthead, sidebar
  nav, theme toggle (`agents-jukebox-theme`, the only SPA storage key),
  notification drawer/toasts, `AuthContext` over `/api/auth/*`,
  `ConnectionContext` backoff gating, protected routes (`/agents`,
  admin-only `/administration`), `Login`, `AccessDenied`, `NotFound`.
  Launch form and `ConsoleShell` removed; no SPA OAuth callback page.
- **#76 (7.5) deployment docs** — `deployment.md` is the fresh-namespace
  runbook (gateway + console per namespace, install order, walk-through,
  record template, teardown); `keycloak-configuration.md` covers the
  backend code flow (redirect/post-logout URIs per origin, public or
  confidential client, admin group, logout confirmation page).

Next, in order: (1) review and merge the plan amendment branch (PR
into `dev`, user's call), then file the new items as GitHub issues
under M6/M9/M10 and amend #84, #86, #89, #93; (2) **M6 live work on the
dev cluster**: 6.0 upgrade gateway, CLI and SDK to OpenShell 0.1.5,
then 6.1–6.3 (#68–#70: ccbox images usable by the sandbox uid, harness
started at launch, first real LLM answer) — these need cluster and
ccbox work; (3) the M7 live checks below, on 0.1.5; (4) **M8 — Agents**
(8.1 schema → 8.2 API → 8.3/8.4 volume and lifecycle → 8.5 terminal →
8.6 UI; 8.7 last). Confirm #104's CI run showed the DB integration
suite executing, not skipped.

## What works today (0.3.3 live on the dev cluster, validated 2026-10-19/22; `dev` itself now carries M7, undeployed)

- Deployable with the Helm chart into the `openshell` namespace next to
  the gateway: backend + frontend images, Route, repos PVC, shared-env
  ConfigMap, mTLS client cert, OIDC service credential wiring for the
  gateway (`backend.openshell.oidc` in 0.3.3; `console.openshell.oidc` on
  `dev` since M7).
- Sandbox create / list / status / logs / stop / start / delete through
  the backend facade over `@nvidia/openshell-sdk`, deterministic
  requestIds with the bump-once retry.
- Per-sandbox filesystem policy composed on every launch
  (`hard_requirement`, `/dev/pts`, state dirs).
- tmux + xterm.js terminal bridge over `/term/<name>`.
- Provider attachment by name (`m8-*` MaaS providers; `github-clone`),
  substitution verified end to end with `curl`.

## What does not work or is not kept

- **No harness has ever run through the console**: the default command
  is a login shell and the ccbox `claude` binary is not executable by
  the sandbox uid (`lessons.md` § ccbox images). M6 closes this.
- On `dev` the shell has empty pages: no production
  route uses `requireAdmin` yet and the sandbox panel is not mounted
  (M8 8.6 re-hosts it); any authenticated user may mint a `/term`
  ticket for any sandbox until per-agent authorization (M8 8.2/8.5).
- `pnpm dev` drops `DATABASE_URL` under turbo strict env mode, so the
  backend does not start through the root dev task (#103; workaround in
  `CONTRIBUTING.md`).
- The backend refuses to start without a reachable PostgreSQL and a
  complete `AUTH_*` block (local recipe in `CONTRIBUTING.md`).
- Repo list, clone flow and sweeper, `<harness>-<repo>` naming, second
  worker warning, editor Select, central `.config/AGENTS.md` symlink:
  retired by ADR-010; removed in M8 item 8.7.
- Six sandbox templates and `seedHarnessTemplates`: retired by ADR-010;
  removed in M8 item 8.4.
- Issue #36 (exec-stream truncation on large clones): closed as not
  planned; the finding is in `lessons.md`.
- PR #33 (spike S10, Omnigent gap analysis): docs-only; merge or close
  is the user's call.

## Notable changes from M7 (on `dev`, not yet deployed)

- **Chart break for existing releases:** values `backend.*` →
  `console.*`, `frontend.*` removed (a stale overlay fails the render);
  the backend and frontend Deployments/Services are replaced by
  `<release>-console`; probes and any external checks move to
  `/api/health`.
- **New install prerequisites:** the PostgreSQL password Secret
  (`postgresql.existingSecret`), the session-secret Secret and the
  console Keycloak client (`console.auth.*`) must exist before
  `helm install` / `upgrade`
  ([`deployment.md`](../architecture/deployment.md) § Install order).
  The PostgreSQL PVC is retained on uninstall.
- **One image** `quay.io/rh-aiservices-bu/agents-jukebox:<version>` built
  from the repo-root `Dockerfile` with
  `--secret id=npm_token,env=NPM_TOKEN` (`CONTRIBUTING.md`
  § Versioning). Versions not bumped yet (0.3.3).
- `turbo.json` passes `TEST_DATABASE_URL` to `test` (Strict env mode).

## Verify on cluster / host (pending, #71–#76)

- **CI (PR #104):** the DB integration suite runs (migrations `001`–`003`
  applied twice, user/oauth-state stores), not skipped;
  `pnpm dedupe --check` with registry auth.
- **Host:** image build with `podman build --secret …`; login → shell →
  logout round-trip in a browser with the Vite dev server
  (`AUTH_PUBLIC_URL=http://localhost:5173`, backend started outside the
  turbo `dev` task until #103) — both themes with screenshots, keyboard
  navigation, sidebar collapse, DevTools showing only
  `agents-jukebox-theme` in storage and an HttpOnly `aj_session`; the
  Vite `/api` and `/term/` proxies against the real backend.
- **Cluster, single image (#72):** live deploy of one release; `curl /`
  returns the SPA and `/api/health` the JSON; the `/term` websocket
  upgrade through the edge Route.
- **Cluster, PostgreSQL (#73):** `registry.redhat.io` pull for the sclorg
  image in the release namespace; first console pod restarts until
  PostgreSQL is ready, then migrates; two console replicas migrate once
  (advisory lock); PVC retained on uninstall.
- **Cluster, login (#74):** Keycloak reachable from the browser at the
  issuer URL (Phase 3 risk); login round-trip with `/api/auth/me`
  showing username and groups; `console.auth.publicUrl` equals the Route
  host; `Secure` cookies behind the edge Route; projected Secret volume
  readable under `restricted-v2`; raw `/term` resets through the
  OpenShift router; `client_secret_basic` encoding only if a
  confidential client is used.
- **Admin detection (#74), unverified on the dev realm:** the
  `agents-jukebox-admins` group does not exist yet (only
  `agents-jukebox-users`, #52), and the console client's groups mapper
  needs **Add to ID token** ON (not just the claim existing), or every
  user — admins included — gets `roles: []`. The backend logs a warning
  naming the missing claim; check that log first if admin detection
  looks wrong.
- **Cluster, runbook (#76):** run `deployment.md` § Fresh-namespace
  walk-through in a new namespace and record it under § Dev cluster
  state; the Keycloak ≥ 18 logout confirmation page; whether setting the
  console client's PKCE method to `S256` breaks the `openshell` CLI's
  device grant or its interactive browser login
  (`keycloak-configuration.md` § Console client) — unverified either way.

## Dev cluster state

Rebuilt from scratch 2026-10-19 (`lessons.md` § Stack). Gateway in
`openshell` with `allow_driver_config=true`, resource admission on,
OIDC-enabled (#52). Six profiles imported `--global`; providers
`github-clone` and five `m8-*` exist. `repos-pvc` created by the chart;
`.config/AGENTS.md` seeded. Console release rev at backend 0.3.3 /
frontend 0.3.3 — no M7 build deployed.

- Keycloak realm `agents-jukebox` (#52, 2026-10-20/21): console client
  public, standard flow, device-grant attribute, mappers
  `agents-jukebox-gateway-audience` and `agents-jukebox-groups`; gateway
  client confidential `client_credentials` with mapper
  `agents-jukebox-gateway-self-audience`; group `agents-jukebox-users`,
  user `console-user`; Secret `agents-jukebox-oidc` in `openshell`. Not
  yet configured for the M7 login: `/api/auth/callback` + post-logout
  URIs for the `openshell` Route, the `agents-jukebox-admins` group, the
  groups mapper's *Add to ID token* check.
- Fresh-namespace walk-through (#76): not run yet — record it here with
  the template in `deployment.md` § Record the run; run it on 0.1.5
  after item 6.0 so it is not repeated.

## Known limitations / debt

- Follow-ups from the M7 reviews:
  [#99](https://github.com/rh-aiservices-bu/agents-jukebox/issues/99)
  hardening lows (static serving, image build context, DB URL, docs;
  items 14 and 17–23 fixed, by #74–#76 and later doc fixes);
  [#100](https://github.com/rh-aiservices-bu/agents-jukebox/issues/100)
  NetworkPolicy restricting PostgreSQL ingress to the console pod;
  [#101](https://github.com/rh-aiservices-bu/agents-jukebox/issues/101)
  shared websocket ticket store before more than one console replica;
  [#103](https://github.com/rh-aiservices-bu/agents-jukebox/issues/103)
  `pnpm dev` env;
  [#105](https://github.com/rh-aiservices-bu/agents-jukebox/issues/105)
  auth hardening lows (login-state rate limit, end-session without
  `id_token_hint`, …);
  [#106](https://github.com/rh-aiservices-bu/agents-jukebox/issues/106)
  UI shell lows (no mid-session 401 handling yet, CSP headers, …);
  [#107](https://github.com/rh-aiservices-bu/agents-jukebox/issues/107)
  CA bundle mount for PostgreSQL TLS with a private CA.
- Shared agents will share storage, credentials and session (ADR-011).
- `sub_path` mount variant untested (not needed by ADR-010).
- S3 residuals unobserved: 4 MiB pending-stdin and 60 s idle bounds.
- `.omp/` orchestration skills and `docs/development/agent-profile.md`
  describe the Phase 0–2 layout (repos PVC, templates); refresh when
  the Phase 3 code lands. The raw `'upgrade'` socket rules now live in
  `apps/backend/AGENTS.md` and `lessons.md` § Process.
