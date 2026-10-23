# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-10-23 — **M6 — Harness runs is integrated on
`milestone/m6-harness-runs`** (PRs #114, #120, #123 and #127, plus
issue #115 via PR #116 on `dev`). The milestone PR into `dev` is #129,
open until qcbox answers. M7 is
on `dev` (PR #104) and was deployed and browser-validated on the dev
cluster during M6. **The dev cluster (`cluster-7cvpm`) is torn down the
night of 2026-10-23**; a new one comes the week of 2026-10-26, installed
with the #118 recipe.

## Current phase / milestone

Phase 3 — plan in [`plans/phase-3.md`](plans/phase-3.md), decisions in
ADR-010 to ADR-014, GitHub milestones M6–M11 with one issue per plan
item. **M6 is done except for qcbox's first answer** (a provider
recreation, see below). **Next: M8 — Agents** (8.1 schema → 8.2 API →
8.3/8.4 volume and lifecycle → 8.5 terminal → 8.6 UI; 8.7 last), on the
new cluster.

Done in M6 (gate green at each merge: lint, typecheck, tests — shared
38, frontend 97, backend 413 + 10 DB suites skipped locally —
shellcheck, helm lint/template):

- **#109 (6.0) OpenShell 0.1.5** — gateway chart, CLI and
  `@nvidia/openshell-sdk` `^0.1.5`; `deployment.md` step 3 nulls the
  gateway's `fsGroup`/`runAsUser` so `restricted-v2` assigns the
  namespace uid. Live: gateway 0.1.5, facade create/stop/start/exec, a
  fresh-namespace step 3.
- **#68 (6.1) sandbox-uid images** — `guimou/ccbox#86`: per-harness state
  dirs pre-created 0777 under `/sandbox` (manifest
  `/etc/codebox/sandbox-state-dirs` = `HARNESS_STATE_DIRS`), `claude` and
  omp natives under `/usr/local`, `profile.d` env restore. Five images
  pinned by `tag@sha256` in `config.ts` (ccbox 2.1.303-1, ocbox
  1.19.3-1, qcbox 0.25.3-1, cxbox 0.163.0-1, ompbox 18.12.2-1). Live:
  `<cli> --version` as uid 1000790000 in all five.
- **#69 (6.2) harness starts in tmux** — the term bootstrap
  (`term/bootstrap.ts`) starts the harness CLI on first attach through a
  fixed wrapper, cwd'd into the repo; on exit it prints the status and
  `exec`s a login shell, no auto-restart. Stop/Start gives a fresh
  harness session (continuity is 8.3). Attach target `=<name>:`. The
  launch `command` field is gone (400 `invalid_command`, requestId hash
  without it; ADR-009 amended). Live: all five harnesses start in the
  repo dir through `/term`.
- **#70 (6.3) MaaS wiring** — two optional shared-env keys,
  `JUKEBOX_LLM_BASE_URL` and `JUKEBOX_LLM_MODEL`, drive a derived
  per-harness template env (`launch/inference-env.ts`) and CLI shims
  for qwen, codex and omp in the wrapper. Profiles committed under
  `infra/openshell/profiles/`; ccbox and qcbox credentials renamed
  `ANTHROPIC_AUTH_TOKEN` / `OPENAI_API_KEY`. Live (console rev 15,
  gemma4): **ompbox** prompt + tool call PASS (6.3 minimum), **ocbox**
  PASS, **cxbox** prompt PASS but the tool call hangs (#125), **qcbox**
  postponed (provider still on `QWEN_API_KEY`), **ccbox** deferred
  (#124). The key is the `openshell:resolve:env:` placeholder in every
  sandbox.
- **#71 (6.4) network baselines** — done in M7 (data in
  `packages/shared`).
- **#115 (6.5) console image CI** — `console-image.yml` on `vX.Y.Z` tags
  and dispatch, on `dev` via PR #116; every M6 deploy used its images.
- **#118 (6.6) dev-install recipe** — `infra/dev-install/install.sh`
  (idempotent steps `check` → `verify`, Keycloak realm as code, provider
  profiles and templates through the backend ops CLI
  `apps/backend/src/ops/`, provider credentials user-only in
  `providers.md`). Chart: `console.image.tag` required, optional
  `console.image.digest`, repos PVC kept on uninstall.
  **Trial (2026-10-22, namespace `aj-trial`, realm
  `agents-jukebox-trial`):** the first run found 5 defects and its
  re-verify found 3 more (PR #127, merged at `bb5cd25c`). The fixes:
  the SCC uid-range jsonpath, `grep -q` under `pipefail`, absent-resource
  lookups under `set -e`, a server-side diff gate for `controller`, a
  named test user so Keycloak's required-action page doesn't block the
  first login, helm 4 `pull` stdout, and `diff` as a required tool. As
  of `bb5cd25c`, `all` runs end to end on a fresh namespace with an
  empty chart cache, and run 2 prints `unchanged` at every step,
  `controller` included. `verify` is green (profiles 6/6, templates
  6/6), an SSO login as the new test user returns `roles: ["admin"]`,
  and no secret appeared in output. Not exercised: providers and
  sandboxes (they need the user's MaaS key), and the fresh-cluster
  `controller` path (no `agent-sandbox-system` yet), which is covered
  by `controller-diff.test.sh` only.

- **Wrap-up proposals accepted and written (2026-10-23):** ADR-014 (the
  dev environment as code); amendments to ADR-004 (the #70 CLI shims),
  ADR-012 (credential env var names, profile binaries, rename =
  recreate the provider) and ADR-013 (CI-built image, required tag);
  root `AGENTS.md` (invariants 5 and 6, dev-install index row, the
  live-check method) and `apps/backend/AGENTS.md` (`ops/`, the
  bootstrap literal rule, the add-a-harness checklist); CI on PRs into
  `milestone/**`; spikes S-A, S-B and S-C recorded as
  [S13](spikes/S13-harness-images-launch-path.md),
  [S14](spikes/S14-stop-start-continuity.md) and
  [S15](spikes/S15-maas-first-call.md).

Next, in order: (1) merge #129 into `dev` once qcbox answers; (2) on the new
cluster: install with `infra/dev-install`, create the providers with
the renamed credentials (`providers.md`), launch one sandbox per
harness and rerun the qcbox prompt; (3) **M8 — Agents**.

## What works today (dev cluster, console helm rev 15, image `milestone-m6-harness-runs-1349521`)

- Keycloak SSO login, `/api/auth/me` with the admin role, logout
  (browser, 2026-10-22).
- Launch from the API, the harness CLI starting in tmux in the repo dir,
  attach / re-attach through `/term`, exit to a login shell, Stop/Start,
  delete.
- A model answer through MaaS for ompbox and ocbox (prompt and tool
  call) and cxbox (prompt only), with the key held by the provider.
- Sandbox create / list / status / logs / stop / start / delete through
  the facade; the per-sandbox filesystem policy on every launch.

## What does not work or is not kept

- **ccbox cannot answer**: MaaS `/v1/messages` never ends its stream
  and Claude Code hangs (#124; options: translating proxy or upstream
  fix).
- **cxbox tool calls hang** on MaaS `/v1/responses` (#125); bubblewrap
  cannot run under OpenShell (#119).
- **qcbox** needs its provider recreated with `OPENAI_API_KEY`
  (`infra/dev-install/providers.md` §4b); its interactive answer is
  unverified.
- Repo names with `.` or `_` fail launch with a 500: the gateway only
  accepts lowercase alphanumerics and `-` in sandbox names (#121).
- Sandbox delete through the Route often returns 504, though the delete
  completes (#122).
- omp's first-run setup wizard appears before the prompt on every new
  sandbox; one Ctrl-C skips it (`lessons.md` § ccbox images).
- Harness state and the tmux session do not survive Stop/Start (agent
  volume, 8.3).
- On `dev` the UI shell has empty pages (the sandbox panel is re-hosted
  in 8.6); any authenticated user may mint a `/term` ticket for any
  sandbox until per-agent authorization (8.2/8.5).
- `pnpm dev` drops `DATABASE_URL` under turbo strict env mode (#103).
- Repo list, clone flow, `<harness>-<repo>` naming, the six templates and
  `seedHarnessTemplates`: retired by ADR-010; removed in M8 (8.4, 8.7).

## Notable changes from M6

- **Launch API:** a body with a `command` key gets 400; every launch
  requestId changed once at the #69 deploy.
- **Chart:** `console.image.tag` has no default (a deploy must name a
  tag); new `console.image.digest`; the repos PVC carries
  `helm.sh/resource-policy: keep`.
- **Providers:** the ccbox and qcbox profiles' credential env vars are
  `ANTHROPIC_AUTH_TOKEN` and `OPENAI_API_KEY`; an install created before
  #70 must recreate those two providers (`providers.md` §4b, with a
  device-code `gateway login`). The live dev profiles were converged to
  the committed ones on 2026-10-23 (`ops profiles`: updated 5).
- **Shared env:** `JUKEBOX_LLM_BASE_URL` + `JUKEBOX_LLM_MODEL` (both or
  neither; dev-install's `MAAS_MODEL`), then re-seed the templates
  (`install.sh templates`).
- **Gate:** `shellcheck -x` on the dev-install scripts
  (`CONTRIBUTING.md` § Quality gate); CI now also runs on PRs into
  `milestone/**` branches.
- **OpenShell 0.1.5:** template pod labels/annotations are rejected
  unless allowlisted (the console sets none).

## Verify on cluster / host (pending)

- **#118 on the new cluster:** the `controller` install path on a
  cluster without `agent-sandbox-system` (unit-tested only), the
  providers, and a sandbox at `ready` per harness. The trial answered
  the four offline questions with yes: `helm get values` keeps the
  `null`s, templates come back `unchanged 6`, CLI 0.1.5 has `provider
  get/update`, and the service credential can import profiles.
- **#70:** the qcbox answer after the provider rename; the ccbox and
  cxbox stream fixes (#124, #125).
- **#69:** a browser screenshot of the harness prompt (the live check
  drove `/term` over a WebSocket the way `Terminal.tsx` does).
- **M7 leftovers:** Keycloak logout
  confirmation, PKCE S256 versus the `openshell` CLI login flows,
  `client_secret_basic` with a confidential client, `pnpm dedupe
  --check` with registry auth.

## Dev cluster state

`cluster-7cvpm`, single node, torn down the night of 2026-10-23.
Gateway release `openshell` rev 3 (chart 0.1.5, OIDC on). Console
release `agents-jukebox` **rev 15**, image
`milestone-m6-harness-runs-1349521` @ `sha256:3de333ba…6311e`, values
`logs/dev-install/values-openshell.yaml` plus a session-scratchpad
overlay setting `JUKEBOX_LLM_BASE_URL` / `JUKEBOX_LLM_MODEL` (gemma4);
rollback `helm rollback agents-jukebox 14`. Templates re-seeded with the
derived env (`unchanged 6` on re-run). Profiles converged to the
committed YAML on 2026-10-23 (`updated 5`), so `m8-ccbox-claude-maas`
and `m8-qcbox-qwen-maas` now carry the new credential names; the
providers created before #70 must be recreated (`providers.md` §4b).
Sandboxes: only `ccbox-hello-world2` (stopped).
Keycloak realm `agents-jukebox`: `/api/auth/callback` and the legacy
`/callback` redirect URIs, `agents-jukebox-admins` group, test user
`console-user` (password in `logs/credentials/dev-install/`).

- #118 trial namespace `aj-trial`, left for cleanup: gateway release
  `openshell` rev 2 (0.1.5, OIDC on), console release `agents-jukebox`
  rev 1, ClusterRole/Binding `openshell-node-reader-aj-trial`, realm
  `agents-jukebox-trial` (users `trial-user`, `trial-user2`), six
  profiles and six templates, no providers or sandboxes. The trial's
  `controller` run re-owned the managedFields of the shared controller
  Deployment and CRDs (`agents-jukebox-dev-install`); spec and pod were
  unchanged.

## Known limitations / debt

- M6 follow-ups: [#117](https://github.com/rh-aiservices-bu/agents-jukebox/issues/117)
  omp grammar downloads fail on the read-only natives dir;
  [#119](https://github.com/rh-aiservices-bu/agents-jukebox/issues/119)
  codex package copy, daemon, bubblewrap (M8);
  [#121](https://github.com/rh-aiservices-bu/agents-jukebox/issues/121)
  launch name validation (M8);
  [#122](https://github.com/rh-aiservices-bu/agents-jukebox/issues/122)
  delete 504 and exec-cancelled log noise (M8);
  [#124](https://github.com/rh-aiservices-bu/agents-jukebox/issues/124)
  ccbox on MaaS `/v1/messages`;
  [#125](https://github.com/rh-aiservices-bu/agents-jukebox/issues/125)
  cxbox tool call on MaaS `/v1/responses`.
- M7 follow-ups still open: #99 (hardening lows), #100 (PostgreSQL
  NetworkPolicy), #101 (shared ticket store before a second replica),
  #103 (`pnpm dev` env), #105 (auth lows), #106 (UI lows), #107
  (PostgreSQL CA mount).
- A 63-character repo name gives a 69-character sandbox name that
  `/term` rejects (4404); moot once M8 agent ids land (#81), re-check
  there.
- Shared agents will share storage, credentials and session (ADR-011).
- `.omp/` orchestration skills and `docs/development/agent-profile.md`
  still describe the Phase 0–2 layout in places; refresh with M8.
