# CONTRIBUTING.md — agents-jukebox

## Branch model

| Branch | Role |
|---|---|
| `main` | **Release branch.** Always shippable. Only release PRs from `dev` land here; every merge is followed by a release version tag. |
| `dev` | **Default branch and integration branch.** All development flows through it. CI runs the quality gate on every PR into `dev`; a merge push whose content is byte-identical to the validated PR head skips the duplicated re-run (the CI `gate` job). |
| `milestone/<name>` | One branch per milestone, cut from `dev`. All milestone work lands here through PRs, which CI gates like PRs into `dev`; merged back to `dev` via PR. |
| `fix/<name>`, `spike/<name>` | Ad-hoc branches from `dev` for bug fixes and spikes; same PR path into `dev`. |

- `main` and `dev` are protected by GitHub rulesets: a PR is required, the
  CI jobs `Quality` and `Test` must pass, and deletion and force pushes are
  refused. Nobody can bypass them. On a docs-only PR both jobs are skipped,
  which counts as passed.
- Secret scanning with push protection is on: a push that contains a known
  secret format is refused. Dependabot alerts and security updates are on.
- Never commit directly to `dev` or `main`.

## Workflow

1. **Issues.** Every unit of work is a GitHub issue — features, fixes, spikes.
   Spikes (the S1–S9 list in `docs/project/spikes/`, nine records) get their
   own issue when they are picked up; the issue records the findings and the
   decision.
2. **Milestones.** Issues are grouped into GitHub milestones. One milestone =
   one shippable increment with a goal stated in the milestone description.
3. **Milestone branch.** When a milestone starts, create
   `milestone/<milestone-name>` from `dev`.
4. **Plan and implement.** Use the project skills in `.omp/skills/`:
   `plan-milestone` turns the milestone's issues into an executable plan
   (ordered, dependencies mapped); `implement-milestone` executes the plan
   issue by issue with review and verification. Individual ad-hoc tasks use
   `implement`.
5. **PR to `dev`.** When the milestone is done, open a PR from
   `milestone/<name>` into `dev`. The PR description links the milestone and
   the issues it closes. Review before merge; the quality gate (lint,
   typecheck, tests; browser verification for UI; real-gateway exercise for
   sandbox behavior — see `AGENTS.md` § Verification) must pass.

   **Merge method — standard merge by default:** keep history — merge
   commits (GitHub's *Create a merge commit*) are the default for every PR
   into `dev` and `main`, so the branch structure and the PR remain visible
   in history. Squash-merge is the exception, for trivial small edits where
   the branch history would be noise (a single-commit chore branch). Note
   the CI merge-skip gate relies on merge commits: a squash-merge has a
   single parent, so `HEAD^2` never exists and its push always re-runs the
   full gates (safe, just not optimized).
6. **Release.** When `dev` has accumulated releasable work, open a PR from
   `dev` into `main`, merge it, then tag the release
   (`git tag -a vX.Y.Z -m "..." && git push origin vX.Y.Z`). Release notes
   summarize the milestones included. `main` is only ever advanced by release
   PRs, and each release PR is followed immediately by its version tag.
   The tag push builds and pushes the image (§ Versioning). Then **back-merge
   `main` into `dev`** with a PR (never a direct push): the release commit,
   its `[X.Y.Z]` `CHANGELOG.md` section and any version-surface edit live on
   `main` alone until it lands, and the next release PR collides at the top
   of the changelog until it does. After the back-merge,
   `git rev-list --count origin/dev..origin/main` is 0 and no entry appears
   both under `[X.Y.Z]` and under `[Unreleased]`.
7. **Issues during execution.** Defects detected while implementing and
   follow-ups discovered along the way become GitHub issues **immediately**
   — fully documented at creation (summary, why, constraints, validation),
   not notes in a plan or chat. Milestone-scoped defects/follow-ups attach
   to the current milestone; everything else goes to the backlog. The plan
   is the revision artifact, not the tracker — the tracker is where work
   lives. Trivial in-flight fixes that the current issue's diff already
   covers stay in that issue's PR; anything beyond it is an issue.
8. **Bug fixes.** `fix/<name>` from `dev`, PR back into `dev`. If a fix must
   ship immediately, it lands in `dev` first, then rides the release PR (or
   an early release) into `main`. Cherry-picking directly into `main` is not
   allowed.
9. **Parallel sessions.** When more than one session works on this checkout
   at the same time, follow
   [`docs/development/parallel-sessions.md`](docs/development/parallel-sessions.md):
   one heavy gate at a time under the CPU lock, the test-database and
   live-cluster locks, the session bus, and the owner-only merge claim.

## Quality gate

The gate is the contract for every change. Run it locally before pushing and it runs in CI on every PR into `dev`, `main` or a `milestone/**` branch (`.github/workflows/ci.yml`; pushes to milestone branches do not trigger it).

**Markdown lint hook (one-time per working copy):** `git config core.hooksPath .githooks` — every commit then lints its staged `.md` files (`.githooks/pre-commit`, `markdownlint-cli2`). Failures block the commit; `--no-verify` skips it — CI runs no markdown step, so the backstop is this hook plus running `pnpm exec markdownlint-cli2 '**/*.md'` locally before pushing (doc links are checked in review). `core.hooksPath` is not versioned — set it once per working copy.

- Toolchain: Node 26 (version in `.nvmrc`); pnpm 9.15.9 pinned by the `packageManager` field (CI installs it via `pnpm/action-setup`; host shells install pnpm 9 directly — no Corepack). On a fresh working copy run `pnpm install` (host side — the dev container does not install packages).
- Full gate (CI `quality` job runs `lint → typecheck → build → dedupe`; tests run in the separate CI `test` job):
  - `pnpm lint` (Biome, `--error-on-warnings` — raw: `biome check --error-on-warnings .`)
  - `shellcheck -x infra/dev-install/*.sh infra/dev-install/lib/*.sh .github/scripts/*.sh`
  - `for t in infra/dev-install/lib/*.test.sh; do bash "$t"; done` (the dev-install recipe's unit tests; CI runs them in the `quality` job)
  - `pnpm typecheck`
  - `pnpm build`
  - `pnpm test`
  - `pnpm dedupe --check`
- Docs: `pnpm exec markdownlint-cli2 '**/*.md'` and keep all doc links resolving.
- Scoped (iterate fast): `pnpm -C apps/frontend typecheck && pnpm -C apps/frontend test` (same for `apps/backend`); recursive: `pnpm -r typecheck && pnpm -r test`.
- Helm: `helm lint infra/helm/agents-jukebox --set console.image.tag=test` and `helm template agents-jukebox infra/helm/agents-jukebox --set console.image.tag=test` (must render 1 Deployment + 1 StatefulSet (`<release>-postgresql`, volumeClaimTemplate `data`) + 2 Services (console, postgresql) + the `route.name` Route — edge TLS, no `spec.host` — + the shared-env ConfigMap + ServiceAccount/Role/RoleBinding + the `postgresql.networkPolicy.enabled` NetworkPolicy `<release>-postgresql` (default on; absent with `postgresql.enabled=false` or the value `false`; with `maasProxy.enabled=true`, additionally 1 Deployment + 1 Service + 1 Route named `<release>-maas-proxy` — the opt-in MaaS translating proxy, #230; with `prepull.enabled=true`, additionally 1 DaemonSet `<release>-prepull` — the opt-in catalog-pin pre-pull, #509; with `tokenService.enabled=true`, additionally 1 Deployment named `<release>-token-service` — the #389 GitHub App token service, default off) + the cluster-scoped console PVC ValidatingAdmissionPolicy/ValidatingAdmissionPolicyBinding `<release>-<namespace>-console-pvc-guard` (#256); `templates/NOTES.txt` renders on `helm install`/`upgrade`, e.g. `helm install agents-jukebox infra/helm/agents-jukebox --set console.image.tag=test --dry-run=client`). The chart has no safe default image, so `console.image.tag` is `required` — every invocation names one; a bare `helm lint` reports the missing value instead of linting the real chart (an error on Helm 3, a load-time warning on Helm 4) and any render fails without it. `--set postgresql.enabled=false,postgresql.externalUrlSecret.name=x` renders no PostgreSQL objects (external database); setting both or neither fails the render.
- Dev servers: `pnpm dev` (turbo, persistent) — frontend on 5173, backend on 3000, both bound `0.0.0.0` (reachable from the host at `host.containers.internal`). Output is teed to `logs/frontend.log` and `logs/backend.log` (gitignored) — tail them for live logs. The Vite dev server proxies `/api` and `/term/` (websocket; the trailing
  slash matters — Vite matches proxy keys by prefix, so a bare `/term` key
  would also capture any `/term…` SPA route) to `VITE_BACKEND_URL`
  (default `http://localhost:3000`).
- **Local PostgreSQL**: `podman run -d --name aj-postgres -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=agents_jukebox -p 127.0.0.1:5432:5432 docker.io/library/postgres:16`; then `export DATABASE_URL=postgresql://postgres@127.0.0.1:5432/agents_jukebox` in the shell that runs `pnpm dev` — the backend refuses to start without it. Integration tests: create a second database (`podman exec aj-postgres createdb -U postgres agents_jukebox_test`) and run `TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/agents_jukebox_test pnpm -C apps/backend test`.
- **Local Keycloak login** (#74): the backend also refuses to start without
  `AUTH_*` env. Minimum for local dev against a real realm:
  `AUTH_ISSUER` (the realm's issuer URL — `http://` only accepted for a
  loopback host), `AUTH_PUBLIC_URL`, `AUTH_CLIENT_ID` (required, no
  default — e.g. `agents-jukebox-console`), `AUTH_ADMIN_GROUP` (required,
  no default; must be a full Keycloak group path beginning with `/` —
  e.g. `/agents-jukebox-admins`; the Helm chart's
  `values.yaml` defaults it for the cluster deploy, but the backend
  itself does not), and `AUTH_SESSION_SECRET_PATH` pointing at a
  local file holding a random secret at least 32 characters long, e.g.
  `(umask 077; mkdir -p ~/.config/agents-jukebox && openssl rand -base64 48 >
  ~/.config/agents-jukebox/session-secret) && export
  AUTH_SESSION_SECRET_PATH=$HOME/.config/agents-jukebox/session-secret`
  — outside the repository, so it cannot be committed. Optional:
  `AUTH_CLIENT_SECRET_PATH` (confidential client only — omit for a
  public client), `AUTH_SESSION_HOURS` (default 8, range 1..24).

  **`AUTH_PUBLIC_URL` is the browser's origin, not the backend's own
  port** — under local dev that is `http://localhost:5173` (the Vite
  dev server the browser actually loads the SPA from; export it in the
  shell that runs `pnpm dev`), never
  `http://localhost:3000` (the backend). It drives two things that both
  break if it names the wrong origin: the CSRF Origin check in
  `apps/backend/src/auth/plugin.ts` (the gate compares it against the
  browser-sent `Origin` header on every unsafe method —
  `/api/agents/:id/term/ticket`, `/api/auth/logout`,
  agent create/start/stop/recreate/update/delete and share writes
  (`/api/agents/*`) — so `AUTH_PUBLIC_URL=…:3000`
  makes every one of those fail `403 origin_mismatch` under `pnpm dev`,
  since the browser's `Origin` is always `:5173`); and the post-login
  redirect target `${AUTH_PUBLIC_URL}/`, which must be an origin that
  serves the SPA — `:3000` alone serves only the API. Use the backend's
  own port only when the backend itself serves the built SPA (no Vite
  proxy in front, e.g. against a production build).

  **Keycloak client entries for local dev**: on the console client add
  Valid redirect URI `http://localhost:5173/api/auth/callback`,
  post-logout `http://localhost:5173/`, web origin
  `http://localhost:5173` (dev realm only); load the SPA at exactly
  `http://localhost:5173` — `http:` is accepted only on a loopback host.
  `AUTH_ISSUER` stays the realm's `https://` issuer.

  **Turbo env passthrough**: `pnpm dev` passes the exported `DATABASE_*`,
  `AUTH_*` and `OPENSHELL_*` variables plus `PORT`, `LOG_LEVEL` and
  `VITE_*` through turbo's `passThroughEnv` (`turbo.json`); turbo strict
  mode drops every other variable, so export them in the shell that runs
  `pnpm dev`. A dry run verified the six patterns expand; the host-run
  confirmation of #103 (a `pnpm dev` that boots the backend against
  PostgreSQL with these variables exported) is still pending — an owner
  row, so treat the recipe as untested end to end until it is recorded.

  See `docs/architecture/keycloak-configuration.md` for setting up the
  realm/client and `docs/architecture/deployment.md` § Console login for
  the production chart-value equivalents.

- **Local OpenShell gateway**: the backend refuses to boot without
  `OPENSHELL_GATEWAY` and the two PEM **file paths**
  `OPENSHELL_CLIENT_CERT` / `OPENSHELL_CLIENT_KEY`; `OPENSHELL_CA_CERT`
  (path) and `OPENSHELL_WORKSPACE` (default `default`) are optional.
  Export them in the shell that runs `pnpm dev` like the rest. Real values
  for a working terminal are the cert/key/CA the `openshell` CLI writes
  under `~/.config/openshell/gateways/<name>/mtls/{ca.crt,tls.crt,tls.key}`
  (recorded in `docs/project/lessons.md`), with
  `OPENSHELL_GATEWAY=https://127.0.0.1:18080` behind
  `kubectl -n <ns> port-forward svc/openshell 18080:8080`. For a
  **DB/auth-only smoke** the paths only have to name readable, non-empty
  files — nothing else is validated and the SDK connects lazily, so boot
  succeeds and gateway RPCs fail at use. Against the OIDC-enabled dev
  gateway, gateway calls additionally need the optional
  `OIDC_ISSUER`/`OIDC_CLIENT_ID`/`OIDC_CLIENT_SECRET_PATH` triple (all
  three or none).

## Versioning

Semantic versioning (`X.Y.Z`) on the release tag. `0.x` while pre-1.0.

Version surfaces (bump together): Chart `version` and `appVersion`, and
the `version` of `apps/backend`, `apps/frontend` and `packages/shared`
`package.json`. `console.image.tag` is NOT one of these — the chart
ships it as a required `""` (no default) specifically so every deploy
must name an explicit image tag; `infra/dev-install` sets it from the
params file's `CONSOLE_TAG`, independently of the chart's own version.
One image, `quay.io/rh-aiservices-bu/agents-jukebox`, built and pushed
by
`.github/workflows/console-image.yml` from the repo-root `Dockerfile` —
never built on the host for a real push:

- Tag push `vX.Y.Z` → image tag `X.Y.Z` (release).
- Actions → "Console image" → Run workflow, on a branch → image tag
  `<branch-slug>-<shortsha>` (dev/cluster testing of work still on a
  branch).
- `latest` is never pushed; every pull names an explicit tag.
- No PR or branch-push build — only the two triggers above.
- The resulting digest is printed in the run's job summary.

Repo secrets: `QUAY_USERNAME`/`QUAY_PASSWORD` (a robot account with Write
on the quay repo; created by hand in the repository settings, not by
CI). The SDK is a public npm package (#265), so the build takes no
registry token.

Fallback (local/host build, e.g. when CI is unavailable): `podman build
-t quay.io/rh-aiservices-bu/agents-jukebox:<version> .`

## Commits and PRs

- Imperative mood, one logical change per commit.
- PR titles follow the branch purpose; the description states what changed
  and how to verify it (run command + expected observable result).
- Reference issues with closing keywords (`Closes #N`) in the PR body.
