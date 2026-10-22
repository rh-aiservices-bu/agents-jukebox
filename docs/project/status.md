# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-10-22 — **M7 progressing on `milestone/m7-platform`:
single image, PostgreSQL store, network baselines, Keycloak login
(#74) and the UI shell (#75) are merged to the milestone branch;
deployment docs (#76) are on their own branch going through review.**
Nothing from M7 is merged to `dev` or deployed/live-validated on a
cluster yet. `dev` (0.3.3) is still the Phase 0–2 launcher.

## Current phase / milestone

Phase 3 — plan in [`plans/phase-3.md`](plans/phase-3.md), decisions in
ADR-010 to ADR-013, GitHub milestones M6–M11 with one issue per plan
item. **Current: M7 — Platform** on `milestone/m7-platform` (cut from
`dev` @ 86dfbf30), plus M6 item 6.4 (#71). M6 items 6.1–6.3 (#68–#70:
ccbox images usable by the sandbox uid, harness started at launch, first
real LLM answer) are still open and need cluster work.

Done on the milestone branch (gate green: lint, typecheck, tests, build,
helm lint/template; nothing exercised on a cluster):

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
  the backend (`src/auth/{config,routes,oidc,plugin,session}.ts`),
  signed HttpOnly session cookie, `authenticate`/`requireAdmin` guards
  on every `/api/*` route except `/api/health` and `/api/auth/*`,
  in-memory per-pod `/term` upgrade tickets. Merged to
  `milestone/m7-platform`.
- **#75 (7.4) UI shell** — sardeenz-pattern SPA shell ported onto React
  19 + PatternFly 6 + `react-router` 7 (declarative mode): masthead,
  sidebar nav, theme toggle (`agents-jukebox-theme` in `localStorage`,
  the only SPA storage key), notification drawer/toasts, `AuthContext`
  consuming `/api/auth/*`, `ConnectionContext` backoff gating, protected
  routes (`/agents`, admin-only `/administration`), `Login`,
  `AccessDenied`, `NotFound`. Launch form and `ConsoleShell` removed; no
  `OAuthCallback` page (the backend owns `/api/auth/callback`). Merged
  to `milestone/m7-platform` on top of the #74 merge.
- **#76 (7.5) deployment docs** — `deployment.md` is the fresh-namespace
  runbook (gateway + console per namespace, install order, walk-through),
  `keycloak-configuration.md` covers the backend code flow (redirect/
  post-logout URIs per origin, public or confidential client, admin
  group, logout confirmation). On branch `feat/m7-76-deployment-docs`,
  going through review. Live walk-through pending (below).

Next: merge #76 once review passes; then the milestone PR into `dev`
(its first CI run must show the integration suite executing, not
skipped) and a live deploy.

## What works today (0.3.3 on `dev`, live-validated 2026-10-19/22)

- Deployable with the Helm chart into the `openshell` namespace next to
  the gateway: backend + frontend images, Route, repos PVC, shared-env
  ConfigMap, mTLS client cert, OIDC service credential wiring for the
  gateway (`backend.openshell.oidc` in 0.3.3; `console.openshell.oidc` on
  the milestone branch).
- Sandbox create / list / status / logs / stop / start / delete through
  the backend facade over `@nvidia/openshell-sdk`, deterministic
  requestIds with the bump-once retry.
- Per-sandbox filesystem policy composed on every launch
  (`hard_requirement`, `/dev/pts`, state dirs).
- tmux + xterm.js terminal bridge over `/term/<name>`.
- Provider attachment by name (`m8-*` MaaS providers; `github-clone`),
  substitution verified end to end with `curl`.
- Keycloak realm, clients and group mapper documented
  (`docs/architecture/keycloak-configuration.md`).

## What does not work or is not kept

- **No harness has ever run through the console**: the default command
  is a login shell and the ccbox `claude` binary is not executable by
  the sandbox uid (`lessons.md` § ccbox images). M6 closes this.
- **The console API and websocket are unauthenticated** (invariant 4
  only half met) — on `dev` and on the milestone branch; #74 closes this
  once integrated.
- The `/term` upgrade listener (`term/term.ts`) parses `req.url` with an
  unguarded `new URL()`: a malformed request target throws in a raw
  listener outside Fastify and stops the console — on `dev` and on the
  milestone branch (#102). Fixed on the #74 branch.
- `pnpm dev` drops `DATABASE_URL` under turbo strict env mode, so the
  backend does not start through the root dev task (#103).
- The backend now refuses to start without a reachable PostgreSQL
  (`DATABASE_URL`; local recipe in `CONTRIBUTING.md` § Quality gate).
- Repo list, clone flow and sweeper, `<harness>-<repo>` naming, second
  worker warning, editor Select, central `.config/AGENTS.md` symlink:
  retired by ADR-010; removed in M8 item 8.7.
- Six sandbox templates and `seedHarnessTemplates`: retired by ADR-010;
  removed in M8 item 8.4.
- Issue #36 (exec-stream truncation on large clones): closed as not
  planned; the finding is in `lessons.md`.
- PR #33 (spike S10, Omnigent gap analysis): docs-only; merge or close
  is the user's call.

## Notable changes on the milestone branch

- **Chart break for existing releases:** values `backend.*` →
  `console.*`, `frontend.*` removed (a stale overlay fails the render);
  the backend and frontend Deployments/Services are replaced by
  `<release>-console`; probes and any external checks move to
  `/api/health`.
- **New install prerequisite:** the PostgreSQL password Secret
  (`postgresql.existingSecret`) must exist before `helm install` /
  `upgrade` ([`deployment.md`](../architecture/deployment.md)
  § PostgreSQL). Its PVC is retained on uninstall.
- **One image** `quay.io/rh-aiservices-bu/agents-jukebox:<version>` built
  from the repo-root `Dockerfile` with
  `--secret id=npm_token,env=NPM_TOKEN` (`CONTRIBUTING.md`
  § Versioning). Versions not bumped yet (0.3.3).
- `turbo.json` passes `TEST_DATABASE_URL` to `test` (Strict env mode).

## Verify on cluster / host (pending)

- Host: build the image with `podman build --secret …`; `pnpm dedupe
  --check` (blocked in the container: no registry token for
  `@nvidia/openshell-sdk`).
- Host (#75): login → shell → logout round-trip against the #74 backend,
  both themes, with browser screenshots — needs
  `AUTH_PUBLIC_URL=http://localhost:5173` (otherwise the logout `Origin`
  check 403s) and the backend started outside the turbo `dev` task until
  #103 is fixed; not attempted in the sandboxed implementer environment.
- CI: the milestone PR's first run shows the DB integration tests
  executing (5 passed), not skipped.
- Cluster (#72): live deploy of the single release; `curl /` returns the
  SPA and `/api/health` the JSON; the `/term` websocket upgrade through
  the edge Route.
- Cluster (#73): `registry.redhat.io` pull for the sclorg image in the
  release namespace; first console pod restarts until PostgreSQL is
  ready, then migrates; two console replicas migrate once (advisory
  lock); PVC retained on uninstall.
- Cluster (#74, merged to the milestone branch, not yet cluster-verified):
  Keycloak reachable from the browser at the issuer URL (Phase 3 risk);
  login round-trip; client Basic-auth encoding (RFC 6749) against RHBK.
- Cluster (#76): run `deployment.md` § Fresh-namespace walk-through in a
  new namespace and record it under § Dev cluster state; also the
  confidential-client Basic auth (`client_secret_basic`) against RHBK if
  a confidential client is used; whether setting the console client's
  PKCE Code Challenge Method to `S256` breaks the `openshell` CLI's
  headless device grant or its optional interactive browser login
  (`keycloak-configuration.md` § Console client) — unverified either
  way, for both flows.

## Dev cluster state

Rebuilt from scratch 2026-10-19 (`lessons.md` § Stack). Gateway in
`openshell` with `allow_driver_config=true`, resource admission on,
unauthenticated (mTLS registration) until the OIDC enable (#52, not in
this run). Six profiles imported `--global`; providers `github-clone` and
five `m8-*` exist. `repos-pvc` created by the chart; `.config/AGENTS.md`
seeded. Console release rev at backend 0.3.3 / frontend 0.3.3 — no M7
build deployed.

- Keycloak realm `agents-jukebox` (#52, 2026-10-20/21): console client
  public, standard flow, device-grant attribute, mappers
  `agents-jukebox-gateway-audience` and `agents-jukebox-groups`; gateway
  client confidential `client_credentials` with mapper
  `agents-jukebox-gateway-self-audience`; group `agents-jukebox-users`,
  user `console-user`; Secret `agents-jukebox-oidc` in `openshell`;
  gateway `openshell` OIDC-enabled — not yet configured for the M7
  login: `/api/auth/callback` + post-logout URIs for the `openshell`
  Route, the `agents-jukebox-admins` group, the groups mapper's
  *Add to ID token* check.
- Fresh-namespace walk-through (#76): not run yet — record it here with
  the template in `deployment.md` § Record the run.

## Known limitations / debt

- Follow-ups from the M7 reviews:
  [#99](https://github.com/rh-aiservices-bu/agents-jukebox/issues/99)
  hardening lows from #72/#73 (static serving, image build context, DB
  URL);
  [#100](https://github.com/rh-aiservices-bu/agents-jukebox/issues/100)
  NetworkPolicy restricting PostgreSQL ingress to the console pod;
  [#101](https://github.com/rh-aiservices-bu/agents-jukebox/issues/101)
  shared websocket ticket store before more than one console replica.
- No store modules yet under `apps/backend/src/db/stores/`; the only
  migration is `001-schema-migrations.sql`. First stores arrive with #74.
- Shared agents will share storage, credentials and session (ADR-011).
- `sub_path` mount variant untested (not needed by ADR-010).
- S3 residuals unobserved: 4 MiB pending-stdin and 60 s idle bounds.
- `.omp/` orchestration skills and `docs/development/agent-profile.md`
  describe the Phase 0–2 layout (repos PVC, templates); refresh when
  the Phase 3 code lands. M7 showed raw `'upgrade'` socket handling needs
  its own review rule/exemplar (`lessons.md` § Process).
