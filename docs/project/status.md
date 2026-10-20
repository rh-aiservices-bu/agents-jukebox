# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.

Updated: 2026-10-20 (ADR candidates ratified) — **M4 LIVE-VALIDATED
(multi-worker guardrails)**:
PR #47 merged into `dev` @ `e9cc337b`; the frontend rebuilt (0.2.0) +
backend 0.2.4 (chart values bumped `417493a6`), and the M4 warning +
worktree guidance OBSERVED LIVE in the browser against the real
gateway (user session 2026-10-19): the yellow advisory Alert renders
above the Launch button listing ALL running workers on the repo
(ompbox+ocbox+ccbox-hello-world3 simultaneously), the worktree
guidance line rides it, Launch proceeds (warn-not-block), terminal
bridge + S2 policy verified in-sandbox. ADR candidates
(running-definition positive list, refresh-before-POST, frontend
mirror rule) RATIFIED 2026-10-20 — written as ADR addenda: ADR-003
("running" positive phase list), ADR-009 (refresh-before-POST
freshness), ADR-005 (frontend mirror rule standing). Next: **M5
(release readiness)** per `overall-plan.md` Phase 2.

## Current phase / milestone

Phase 2 — **M4 (Multi-worker guardrails) MERGED (PR #47 @ `e9cc337b`,
2026-10-19).** All three issues delivered in three waves: #45 naming
conventions (wave 1, Full), #43 second-worker warning (wave 2, Full),
\#44 worktree guidance (wave 3, Light). Full gates green at each wave
(shared 17/17, frontend 33/33, backend 155/155, biome, build, dedupe,
markdownlint); both Full issues ACCEPTED (independent acceptance +
orchestrator spot re-run); #44 Light with 0 fix rounds. Wrap-up:
`status.md`/`overall-plan.md` synchronized (`f6d6ba0c`), drift check
clean (1 comment fix `1352df37`, 2 stale-comment refs filed as #46),
changelog updated.

| Issue | Wave | Deliverable | Status |
|---|---|---|---|
| #45 | 1 | Sandbox naming conventions single-sourced — `workerSandboxName`/`cloneSandboxName` helpers + `WORKER_LABEL_KEY`/`CLONE_LABEL_KEY`/`NAME_PATTERN`/`NAME_MAX_LENGTH` move to `packages/shared`; both launch composition sites, the clone composition and the panel-route name-pattern import re-point; `docs/architecture/overview.md` gains the "Sandbox naming conventions" section (shape table, exact key=value labelSelector contract, label-value asymmetry, requestId cross-refs to ADR-008/ADR-009) | done (merged `1c9f3174`; commits `82c76081` + `df9f6b48`; 13 shape tests, reviewers CLEAN, verify PASS, ACCEPTED) |
| #43 | 2 | Second-worker warning per repo — `workersOnRepo` in the new `apps/frontend/src/lib/workers.ts` (exact `agents-jukebox.io/launch` label-value match `<harness>-<repo>` across all five harnesses, no prefix/suffix parsing; clone rows excluded by label absence; running = provisioning/starting/ready, terminal phases never warn) + `App.tsx` advisory inline warning Alert above Launch + store `refresh()` immediately before the launch POST; backend unchanged (ADR-009 stateless launch; ADR-003 warn-not-block) | done (merged `adcea24a`; commit `25793b90`; 6 new tests, reviewers CLEAN, verify PASS, ACCEPTED) |
| #44 | 3 | Worktree guidance on the launch form — one plain-text line inside the #43 warning Alert ("Multiple workers on this repo — use git worktrees to avoid conflicts."; no link); the same `workersOnRepo` condition drives warning and guidance; test assertions extended (H1 inheritance: a `repo-a` worker never surfaces guidance for `a`) | done (merged `ad283842`; commit `d406ade0`; Light pipeline, review 0 high/0 medium/2 low, no fix round) |

**M3 fresh-cluster session (2026-10-19; per-issue trail under Done →
`### M3`): the dev cluster was deleted over the weekend and rebuilt
from scratch; all legs re-PASSED live.** Stack install order
reconstructed: Agent Sandbox controller v1.0.6 (`kubectl apply -f
sandbox.yaml` from the release) → OpenShell gateway chart 0.1.3
(SCC-overridden: `podSecurityContext.fsGroup=1000790000`,
`securityContext.runAsUser=1000790000`, `allowDriverConfig=true`,
label admission on; `openshell` ns annotated with the SCC uid range)
→ console release rev 1 into `openshell` (backend 0.2.3 + frontend
0.1.0; the chart CREATED the `repos-pvc` this time — no pre-existing
claim to adopt). Verified live: `gateway.toml` carries
`compute_driver=kubernetes`, `allow_driver_config=true`,
`resource_admission.enabled=true`, `fail_closed`; `/sandbox/repos`
owned `0:1000790000` (fsGroup applied); mTLS mounted; `/health` 200.
Six templates seeded in-pod (ConfigMap `data` empty → 0 env entries;
populate `values.sharedEnv.data` to bake defaults). Six profiles
imported platform-scoped (`github-https` authored from the ADR-008
contract + the five `m8-*`; NOTE: `profile import` without `--global`
lands workspace-scoped — delete + re-import with `--global`); providers
created: `github-clone` (the user's gh token via
`--credential GIT_TOKEN=<value>`) + five `m8-*` (key from the
operator's credential file; each takes the env name its profile
declares). CI finding on PR #42 (FIXED, merged): the Quality job failed
on 11 biome errors + 1 warning across the PR-added backend files —
biome version drift between the stale local gate and CI's frozen
lockfile; fix commit `fbc13339` (autofixes + one manual `let`→`const`).
Leg results (all PASS): **clone** (202 → provisioning → completed
exitCode 0; the ccbox image pull ~2 min drives provisioning; sandbox
deleted after terminal, next poll `deleted`), **launch** (202 +
requestId + ready in ~45 s; placeholder ONLY in the exec-channel env —
`openshell:resolve:env:…_MAAS_API_KEY`, not the pod spec or `kubectl
exec` env; the placeholder at the authorized endpoint → **200 with
real models** — the MaaS env now publishes a catalog, unlike the
2026-10-16 empty one; the substitution round-trip, no claude run),
**at-most-once** (re-POST → same requestId replay 202; changed payload
→ 409 `launch_exists` — observed through the UI too), **other four
harnesses** (all ready in ~45 s; tmux 3.7c + setsid live in all four),
**D7 stop** (stop → `stopped` in ~9 s; suspended CR stays; re-POST
202 replay), **M1-deferred 4f** (`.config/AGENTS.md` re-seeded onto
the fresh PVC from `infra/repos/.config/`; a fresh clone's
`AGENTS.md` symlink resolves and sha256-matches the `.config` source
`d6bd4686…`), **#31 sweeper** (completed `clone-hello-world3` deleted
within one 60-s tick after the poll observed terminal; registry
evicted; 0 clone-labeled sandboxes remain), **UI** (SPA 200 through
nginx; the editor Select renders `None` and disables while the command
field is empty, enables after typing, opens the menu and picks
`vscode`; the panel renders the full list with phase chips; the form
POSTs and the 409 `launch_exists` error shape renders as a danger
alert; the terminal bridge opens a live xterm tmux session and echoes
browser keyboard input — `whoami` → `1000790000`). THREE FINDINGS:
(1) **the clone flow hard-requires the `github-clone` provider to
exist BEFORE the first clone** — a missing provider fails
`CreateSandbox` (`provider 'github-clone' not found`), the cleanup
path fires `DeleteSandbox` immediately, and every retry with the same
deterministic requestId hits the at-most-once admission state
(`request is admitted but has no confirmed replayable success`) for
the 24 h replay window — recovery = create the provider, then use a
DIFFERENT clone name (the poisoned name's requestId stays consumed);
(2) **`profile import` without `--global` lands workspace-scoped** —
the five m8 profiles imported without the flag showed SCOPE
`workspace` and had to be deleted + re-imported with `--global`;
(3) **`kubectl cp` cannot write into a `restricted-v2` CephFS mount
owned by fsGroup** — the `.config/AGENTS.md` seed went through
in-pod `mkdir -p` (shell-owned by uid 1000790000) + `kubectl cp` to
the running backend container. The gateway's provider-refresh worker
logs `watched_count=0` — credential-rotation watching is inert on
this install (static-credential providers only); harmless for now.
ADR-009 addendum candidate (recorded, not written): the three
replay-conflict states observed live across sessions — stale replay,
admitted-without-success, no-longer-replayable (all 502 with distinct
rpc messages); the 2026-10-19 session adds the sequencing finding
that the clone provider must exist before the first create.

**Earlier real-gateway legs (2026-10-12, superseded by the
fresh-cluster session):** git provider `github-clone` created (profile
`github-https` imported platform-scoped — no built-in profiles on the
gateway), `repos-clone` template fixture created (SDK, exact
documented shape), SDK smoke passed (connect/mTLS, raw createSandbox +
requestId, get/delete/waitDeleted, at-most-once enforced live). Clone
legs 4a/4b/bad-URL PASS; **4e/4f/4g closed by the in-cluster backend
across M2/M3 sessions** (target-exists 409; #24 symlink resolution
sha256-verified on the PVC — re-verified 2026-10-19; list-vs-tree).

What M1 inherits from the spikes — one handoff bullet each:

- **S5 (admission):** stack pins — Agent Sandbox controller v1.0.6,
  OpenShell 0.1.3, OpenShift 4.21.35 (single node, OVN-Kubernetes
  enforced, ODF CephFS RWX). OpenShift SCC gotcha: chart-default
  `fsGroup`/`runAsUser` 1000 fails `restricted-v2` against the namespace
  UID range — use namespace-base UID overrides.
- **S4 (PVC mounts):** repos PVC mounts go through
  `--driver-config-json` `volumes[]`/`volume_mounts[]`; PVCs must carry
  the admission labels (`openshell.ai/sandbox-attachable` + workspace
  label) — read-only mounts too; PVC references resolve in the sandbox
  namespace; `sub_path` variant untested.
- **S2 (filesystem policy):** per-sandbox policy pins the working repo
  read-write, denies siblings/PVC root/`/.openshell`, keeps `/tmp`,
  under `hard_requirement` (fail-closed); policy changes require sandbox
  recreate (never live); the prover needs byte-identical boundary/
  candidate path sets; driver HOME is `/sandbox` — harness state dirs
  must be listed in `read_write`; the pinned-repo shape needs one extra
  `read_only: [/sandbox/repos/.config]` entry.
- **S3 (terminal):** `ExecSandboxInteractive` behind a Node websocket
  bridge to xterm.js works end-to-end; the backend proxies **gRPC** (no
  Connect/WebSocket RPC endpoints on gateway 0.1.3); tmux bootstrap =
  durable setsid daemonization; installing the real
  `@nvidia/openshell-sdk` needs a `read:packages` token. M2 re-run
  (2026-10-13, #27 Step 0 — all four residuals observed): latency
  **median 100.3–100.5 ms, p95 101.0–101.3 ms** (N=50, min 99.2 / max
  102.5, stable across 4 runs); disconnect → reattach **replays pane
  history** (the reconnect rides the durable tmux server); resize
  propagates (`session.resize(120, 40)` → `stty size` = **`39 120`** —
  tmux's status bar consumes one row; assertions must accept rows-1);
  **Ctrl-b passthrough** intact (`0x02` + `c` → windows 1 → 2). ROOT
  CAUSE: tmux **cannot run under the default discovered policy** —
  `posix_openpt`/`openpty` is denied because `/dev/pts` is not in the
  policy's path lists (deny-by-default Landlock; the misleading error
  text is "fork failed: Permission denied"); policy `read_write` +=
  `/dev/pts` fixes it — **landed in #26**: `composePolicy` emits
  `/dev/pts` as the fifth rw baseline (src/policy.ts); term.ts
  documents the dependency. Supervisor-bound
  observations: `session.cancel()` rejects the control object via an
  uncaught-exception path (`SdkError('canceled', 'exec cancelled')` from
  the SDK output queue) — the bridge catches the control-object rejection,
  not only `done`; the attach draws a full pane redraw (~450 ms) before
  the first prompt echo.
- **S6 (create composition):** the backend composes `createFromTemplate`
  — one `SandboxWorkloadTemplate` per harness image owns
  image/resources/driver_config (the repos PVC mounts); the per-create
  overlay carries policy + provider names + labels +
  command/tty/restart_policy; no template Update RPC (delete +
  re-create); `rawSpec` is the proto-only escape hatch (Kata);
  `request_id` gives at-most-once admission from M2.
- **S1 (OIDC):** Keycloak (the platform-side RHBK instance) is the OIDC
  source; console client = public PKCE (+ device grant for headless)
  and needs an audience mapper; gateway client = `client_credentials`;
  auth-only chart mode needs `--set-string` with explicit empties (the
  chart omits empty `--set` values); the configuration guide is #13;
  the enable/revert commands are M5 input.
- **S7 (AGENTS.md wiring):** clone-time symlink bootstrap from
  `/sandbox/repos/.config/`; `AGENTS.md` is the single canonical name;
  never-clobber guard (`-e || -L`); the default worker policy already
  reaches `.config/` via `include_workdir`; never commit the wiring
  symlinks; central files stay console-owned (Claude Edit/Write refuse
  symlink writes).
- **S8 (provider profiles):** one profile per harness (real CLI binary
  paths + real endpoint hosts, discovered via the quay registry API);
  attachment by reference at create; placeholder-only env inside the
  sandbox; `--credential KEY` bare form shell-expands (use exported
  env); `profile import` is create-only.
- **S9 (Kata):** `pod.runtime_class_name` plumbing verified go (composes
  per-create, validated fail-closed); admission labels are required on
  RuntimeClass references; surface the per-create opt-in only when the
  cluster exposes a Kata RuntimeClass.

## Done

### M3 (merged into `dev` via PR #42 @ 8df40418 — 2026-10-19)

- #37 console topology (wave 0, done): one Helm release into the
  `openshell` sandbox namespace — the backend reads the same
  `repos-pvc` the sandboxes mount (the namespace-scoped PVC finding,
  the M2 LIVE FINDING's root cause: the pre-M3-a backend in
  `agents-jukebox` read its own empty claim, so every console launch
  400'd `repo_not_found`). `podSecurityContext.fsGroup` 1000800000 →
  1000790000 (the `openshell` SCC range — sandbox processes run
  uid=gid=1000790000, CephFS honors fsGroup, so files either pod
  creates are readable/writable by both). The chart keeps rendering
  the PVC (spec unchanged) and adopts the pre-existing bound claim via
  `helm --take-ownership` (PVC specs are immutable except size — the
  pre-flight renders the claim spec and diffs it against the live
  one). The mTLS secret-copy step is eliminated (`openshell-client-tls`
  originates in `openshell`). `bba111f8` + fix `e77c3b9e`; NOTES.txt,
  overview.md and the runbook updated.
- #41 frontend image (wave 0/1, done): `apps/frontend/Dockerfile`
  (node:22-slim builder with the pnpm workspace install — token-less,
  no frontend dep resolves under `@nvidia` — and
  `nginxinc/nginx-unprivileged:1.30.6` runtime) serving the vite SPA
  with the `/terminal/:name` fallback; `nginx.conf.template`
  (envsubst-rendered at container start) reverse-proxying `/api/`
  (http, `proxy_read_timeout 130s` — the DELETE drain) and `/term/`
  (websocket, `proxy_read_timeout 3600s` — the bridge idles clients
  itself at 55000). Chart: real image reference +
  `BACKEND_SERVICE_URL` env on the frontend Deployment;
  `replicaCount: 1` re-renders the scaled-to-0 Deployment at the next
  `helm upgrade`. `c5638192` + fixes (`2f81e874` envsubst grammar
  crash, `/api/` timeout).
- #38 provider attachments by reference (wave 1, done): the launch
  route composes the per-harness inference provider INSTANCE name
  from `config.providers` into the create overlay's `providers` array
  when the body omits it (body `providers` = full-replacement
  override; explicit `[]` = no-provider). `DEFAULT_PROVIDERS` (five
  ratified `m8-*` ids) with `LAUNCH_PROVIDER_<HARNESS>` per-harness
  override (`` '' `` = opt-out, pattern-gated fail-loud at load);
  `PROVIDER_PATTERN` moved to config.ts as the single source. Invariant
  3 by construction: names only, never values. `158490d1` + merge
  `7b892ddd`.
- #39 shared env ConfigMap (wave 1, done; ADR-006 channel 1 + the
  six-template addendum): `shared-env.ts` reads the
  `agents-jukebox-shared-env` ConfigMap in-cluster via the backend's
  own ServiceAccount (404/absent → empty, 403 fail-loud,
  credential-looking keys warn+include, reserved Object.prototype keys
  and non-string values skipped);
  `seedHarnessTemplates` re-creates SIX templates (five harness +
  `config.cloneTemplate`) with `spec.workload.environment` baked in —
  per-launch `spec.environment` is hard-rejected when a template is
  set (ADR-006), so the template path is the only conformant channel.
  Chart: first SA/Role/RoleBinding + the ConfigMap template. Secrets
  never ride this channel (invariant 6). `4aeb2960` + merge `b9fd1491`
  plus SEC hardening `aee33e29`.
- #32 unified error shape (wave 1/2, done): `GET /api/repos`'s bare
  `{ error: string }` 503 arm becomes the D5 structured
  `{ error: { code: 'repos_root_unavailable', message } }` — every
  backend route now speaks one shape. Frontend comments updated (the
  structured arm is the only shape; `errorText` gains no second
  parser). `7fa39847`, merged `0e8121b5`.
- #31 clone-registry shrink + orphan sweeper (wave 1/2, done): the
  clone status route evicts its registry entry when a poll observes
  `not_found` (the terminal → `deleted` → 404 poll sequence is
  preserved; eviction lands one observation after the terminal one);
  `repos/sweeper.ts` (`sweepOnce` + `startCloneSweeper`) deletes
  clone-labeled sandboxes in a terminal phase older than
  `CLONE_ORPHAN_AGE_MS` (default 600 s) on a `CLONE_SWEEP_INTERVAL_MS`
  tick (default 60 s), each delete riding `deleteAndWait` with the
  listed sandbox id as `expectedSandboxId` — a second, additive
  cleanup channel to the pull-driven path (ADR-008 decision 1). New
  raw-RPC facade member `listCloneSweepCandidates` (server-side label
  selector, pagination, numeric-enum phase mapping). `cf2cf5f2` +
  review fixes + `4ee4f721`/`33253d97` gate fixes, merged `c8cea466`.
- #40 editor deep-links (wave 2, done — ADR-005's v1 scope closes):
  launch-form editor `Select` (`vscode | cursor`, optional, empty
  default) beside the Harness group; the choice appends
  `['--editor', '<value>']` AFTER the user's command tokens, only when
  a value is picked AND a command is present (a command-less launch
  has no carrier — empty command = the gateway login shell; a lone
  first `-` entry is rejected `400 invalid_command` by the backend).
  With no editor picked the body is byte-identical to pre-#40 (no
  silent default; the requestId is unchanged for the same inputs).
  The Select is disabled while the command field is empty. Frontend
  mirrors rule: `EDITORS`/`EditorChoice` declared frontend-local, no
  `packages/shared` export. Panel deep-link form NOT in M3 (URL-target
  problem: the repo lives inside the sandbox; no image ships a code
  server) — may revisit later. Verification: tsc 0, frontend suite
  27/27 (5 new tests assert exact POST bodies: appended tokens,
  no-picked byte-identical, no-lone-`--editor` after clear, disabled
  while empty, None un-pick), biome clean on the changed files.
  `43d5246c`, verified merge-ready by the gate run, merged `af14ab1a`.

Wrap-up ADRs (2026-10-16): **ADR-009** (launch-flow gateway contract —
raw createSandbox, S6 overlay-only spec, deterministic UUIDv5
requestId, stateless launch, launched workers NOT one-shot, the error
mapping table; extends ADR-008), the **ADR-003 addendum** (`/dev/pts`
must be read-write for tmux — the S2 denial matrix missed it; the
2026-10-13 S3 re-run root cause), the **ADR-006 addendum** (the
six-template re-create lifecycle, Q2 ratified), and **ADR-005's v1
scope line** marked COMPLETE.

### M2 (waves 1–3 complete — #25 + #26 + #27 + #28)

- #28 lifecycle panel (wave 3, done + accepted): `apps/backend/src/sandboxes/`
  with five REST proxies over the GatewayClient — `GET /api/sandboxes`
  (bare summary array), `GET /api/sandboxes/:name` (full detail),
  `GET /api/sandboxes/:name/logs` (`?lines=` 0-100000, absent = gateway
  default 2000), `DELETE /api/sandboxes/:name` (idempotent 204),
  `POST /api/sandboxes/:name/stop` (202, deterministic UUIDv5
  `requestId` over `<workspace>\n<name>`). All five adopt the clone
  route's `{ error: { code, message } }` (D5); `:name`/`lines` are
  validated before any gateway call. The facade's three pre-declared
  optional members are filled and tightened to required (`stop` →
  `stopSandbox`, `getLogs` → `getSandboxLogs` renamed) plus new
  `getSandbox`/`deleteSandbox`; the four constants
  (`DELETE_TIMEOUT_MS`, `NAME_PATTERN`, `NAME_MAX_LENGTH`,
  `TERMINAL_PHASES`) are exported from `repos/clone.ts` for reuse.
  Frontend: `lib/sandboxStore.ts` (plain `useSyncExternalStore`, 5 s
  poll, `stopUnavailable` D7 fallback latch — a stop 404 without
  `error.code === 'sandbox_not_found'` skips the refresh; a genuine
  `sandbox_not_found` still refreshes to drop the stale row),
  `components/SandboxPanel.tsx` (`DataList` rows; colored phase `Label`;
  clone/launch label chips with NO filter per D6; Stop/Delete gated by
  confirmation modals; D7a — `stopped` is terminal, the delete modal
  offers "no resume — delete to clear", NO start/resume; Stop disabled
  for terminal/deleting phases, Delete only for `deleting`), and
  `components/SandboxDetail.tsx` (Status/Logs/Terminal tabs; the
  Terminal tab mounts #27's `Terminal` with the same wsUrl the
  `/terminal/:name` host route computes; `Tabs` uses `mountOnEnter` so
  the websocket opens on first tab visit only). `App.tsx` hosts the
  console shell — the `/terminal/<name>` host route stays byte-for-byte,
  a minimal launch form (harness `Select`, repo `TextInput` from
  `GET /api/repos`, optional command, `POST /api/sandboxes/launch`; on
  202 the panel highlights the new row) plus the panel. No new
  dependencies; `vite.config.ts` and `main.tsx` untouched (fix rounds
  added `role="application"` to the xterm container in
  `src/term/Terminal.tsx` and RTL `afterEach(cleanup)` in
  `src/test/setup.ts`).

- #26 per-sandbox filesystem policy (S2 pin): `apps/backend/src/policy.ts`
  with the structural `LaunchPolicy` shape + a pure `composePolicy`
  (S2 candidate.yaml verbatim → proto camelCase, plus the backend deltas —
  `.config` read-only, per-harness state dirs, and `/dev/pts` read-write
  for tmux per the 2026-10-13 S3 re-run root-cause), fail-loud
  invariants. The launch route composes it inside the create try and
  rides it on `LaunchCreateRequest.spec.policy` (a composition throw
  maps to the sanitized 500 `internal` arm). Request-level only — no
  helm/mount change; `composeReposMount` stays read-write.
- #27 terminal bridge: `ws://<backend>/term/<sandboxName>` (tmux + xterm
  over the gRPC `ExecSandboxInteractive` stream) — idempotent setsid
  bootstrap on socket `jukebox-<name>`, the frame protocol
  (`input`/`resize`/`detach`/`session` ↔ `output`/`exit`/`closed`/`error`)
  with close codes 4400/4404/1011/1009/1000, the facade's
  `execInteractive`/`execStream` filled via two-phase `fromConnect`, the
  `TERM_*` config bounds, and the frontend `/terminal/:name` xterm host
  route (fit-driven resize, Reconnect). The Step-0 S3 residuals re-run is
  recorded above (S3 bullet); the real-gateway legs ride the in-cluster
  M2 deploy, and the tmux prerequisite (`/dev/pts`) is satisfied by
  #26's `composePolicy`.
- #25 sandbox launch: `POST /api/sandboxes/launch` +
  `GET /api/sandboxes/:name/status`; five per-harness workload templates
  (SDK-created fixtures via `seedHarnessTemplates`); the full M2
  gateway-client surface (`createLaunch` / `createTemplate` /
  `deleteTemplate` / `listTemplates`, plus the pre-declared optional
  wave-2/3 members `listSandboxes`/`execInteractive`/`stop`/`getLogs`);
  the per-harness state-dir table in `@agents-jukebox/shared`
  (`Harness`, `HARNESS_NAMES`, `HARNESS_STATE_DIRS`); `REPOS_MOUNT_PATH`
  deduplicated into `@agents-jukebox/shared`; the backend image
  (`apps/backend/Dockerfile`) + Helm repos-PVC/mTLS mounts + pod `fsGroup`.
  A launched worker is **not one-shot** — no terminal-phase cleanup; it
  stays `ready` until #28 stops/deletes it.

#### The six workload templates — one-time cluster fixtures

SDK-created cluster fixtures (Q2: never chart/manifest-owned), seeded via
`seedHarnessTemplates` — delete + re-create per template: the five
`HARNESS_NAMES` harness templates in order, then the clone flow's sixth
(`config.cloneTemplate` — #39, so the clone sandboxes carry the shared
env like the workers do). Idempotent (`deleteTemplate` tolerates a
missing template via the facade's `allowMissing`, and there is no
template Update RPC, so delete + re-create is the only maintenance path).
Operator-invoked — run once per cluster, and again after any template
deletion, before the first real launch. **Conformant run mode (M3-c):
in-pod** — the shared-env read (ADR-006 channel 1) needs the pod's own
ServiceAccount token, so host-side-with-port-forward is no longer
conformant for the env leg:

```sh
kubectl -n openshell exec deploy/<release>-backend -- node --input-type=module -e "
const { loadConfig } = await import('/app/apps/backend/dist/config.js');
const { createGatewayClient } = await import('/app/apps/backend/dist/gateway/client.js');
const { readSharedEnv } = await import('/app/apps/backend/dist/shared-env.js');
const { seedHarnessTemplates } = await import('/app/apps/backend/dist/launch/templates.js');
const config = loadConfig(process.env);
const sharedEnv = await readSharedEnv(config);
const gateway = await createGatewayClient(config);
await seedHarnessTemplates(gateway, config, sharedEnv);   // deletes then creates all six
console.log('seeded six templates with', Object.keys(sharedEnv).length, 'shared env entries');
"
```

The six templates (D8, ratified — Decision 2026-10-13; the sixth is the
clone flow's `repos-clone` — see below). Image reference uses the **tag**;
the index digest is recorded for the audit trail only. All six carry
`usr/bin/tmux` + `usr/bin/setsid` (D8 layer scan — the `repos-clone` sixth
reuses the ccbox D8 image) — #27's prerequisite. Resources
`{ cpu: '2', memory: '4Gi' }` for all six; the repos-PVC driver config is
`composeReposMount('repos-pvc')`. #39: each seeded template bakes the
shared non-secret env into `spec.workload.environment` (ADR-006 channel 1
— `readSharedEnv` reads the `agents-jukebox-shared-env` ConfigMap
in-cluster via the backend's ServiceAccount; empty or absent ConfigMap →
the key is omitted entirely).

| Harness | templateName | Image (`workload.image`) | Index digest (2026-10-12, recorded) |
|---|---|---|---|
| ccbox | `ccbox-worker` | `quay.io/guimou/ccbox:2.1.296` | `sha256:7618b492d759f06f376b78319ae71e2f144882c9db4e25e14493e6cc1259a33e` |
| ocbox | `ocbox-worker` | `quay.io/guimou/ocbox:1.19.0` | `sha256:a1e99a183635f09f6a1f2fbd0a9defa4ed58f9ba90a05fd78ea6222d1109e096` |
| qcbox | `qcbox-worker` | `quay.io/guimou/qcbox:0.25.1` | `sha256:b2d4a2234aef21b73fd9b7d91c08de112bf4eda73c15a3a6fbccffaabc99990f` |
| cxbox | `cxbox-worker` | `quay.io/guimou/cxbox:0.162.1` | `sha256:eada5a7d6cfb91ab714c5152bbe4a50ad5adbf9f8040cb7766ee5b0d8eb9fc51` |
| ompbox | `ompbox-worker` | `quay.io/guimou/ompbox:18.10.1` | `sha256:e34c9f545bfed00f508d4e7bdc67b5f96c426b18443f678ab1d5c9d228630315` |

Per-harness template names are overridable via `LAUNCH_TEMPLATE_<HARNESS>`
(templateName only — image/cpu/memory are ratified D8 code constants).

#### M3 cluster-session runbook (end-of-wave; operator = the user)

Prereq: the openshell CLI + gateway registration are EPHEMERAL — the
resume checklist (managed skill `agents-jukebox-resume-checklist`)
covers the reinstall, the mTLS bundle extraction, the `--local`
gateway registration (NEVER cloud — `gateway add <endpoint>` defaults
to CLOUD and demands a browser edge login) and the port-forward
(`KUBECONFIG=/workspace/.kubeconfig oc -n openshell port-forward
svc/openshell 18080:8080`). Every cluster CLI call runs with
`KUBECONFIG=/workspace/.kubeconfig`; never read/print the kubeconfig
or the credential file contents.

**Step 1 — build + push both images (HOST-side, podman; the container
runs no engine).** Build context = repo root, at the M3 commit
(`278d289a`). The backend image needs the GitHub-Packages `NPM_TOKEN`
build-arg (scrubbed in one RUN layer); the frontend build is
token-less. Both live in the `rh-aiservices-bu` org on quay.io (not
guimou); push rights required.

```sh
podman build -t quay.io/rh-aiservices-bu/agents-jukebox-backend:0.2.0 \
  --build-arg NPM_TOKEN="${NPM_TOKEN}" -f apps/backend/Dockerfile .
podman build -t quay.io/rh-aiservices-bu/agents-jukebox-frontend:0.1.0 \
  -f apps/frontend/Dockerfile .
podman login quay.io
podman push quay.io/rh-aiservices-bu/agents-jukebox-backend:0.2.0
podman push quay.io/rh-aiservices-bu/agents-jukebox-frontend:0.1.0
```

**Step 2 — PVC pre-flight (host, kubectl/helm).** PVC specs are
immutable except size: the rendered claim spec must match the live one
(storageClass `ocs-external-storagecluster-cephfs`, accessModes
`ReadWriteMany`, size `10Gi`) or `--take-ownership` fails loudly.

```sh
KUBECONFIG=/workspace/.kubeconfig helm template agents-jukebox \
  infra/helm/agents-jukebox -n openshell -s templates/repos-pvc.yaml
KUBECONFIG=/workspace/.kubeconfig kubectl -n openshell get pvc repos-pvc -o yaml
```

**Step 3 — teardown of the pre-M3-a release (host).** Its claim
`agents-jukebox/repos-pvc` is the EMPTY one (the 2026-10-14 finding
proved it) and goes with it; the data-bearing `openshell` claim is
untouched.

```sh
KUBECONFIG=/workspace/.kubeconfig helm uninstall agents-jukebox -n agents-jukebox
# optional once the namespace is empty:
KUBECONFIG=/workspace/.kubeconfig kubectl delete ns agents-jukebox
```

**Step 4 — deploy into the sandbox namespace (host).** No
`--create-namespace` (`openshell` exists). `--take-ownership` adopts
the pre-existing bound `repos-pvc` (no helm ownership annotations).
`openshell-client-tls` originates in `openshell` — no secret-copy
step. The git provider name MUST match the live gateway fixture
(`github-clone`; the chart default `git-provider` does not exist on
the dev cluster). `fsGroup: 1000790000` (the `openshell` SCC range —
sandbox processes run uid=gid=1000790000; CephFS honors fsGroup, so
files either pod creates are readable/writable by both).

```sh
KUBECONFIG=/workspace/.kubeconfig helm upgrade --install agents-jukebox \
  infra/helm/agents-jukebox -n openshell --take-ownership \
  --set backend.image.repository=quay.io/rh-aiservices-bu/agents-jukebox-backend \
  --set backend.image.tag=0.2.0 \
  --set backend.openshell.gitProviderName=github-clone
```

Deploy-only verification (before any gateway leg):

```sh
KUBECONFIG=/workspace/.kubeconfig kubectl -n openshell get pods   # backend + frontend Running
# repos PVC mounted + fsGroup applied (entries owned 1000790000):
KUBECONFIG=/workspace/.kubeconfig kubectl -n openshell exec deploy/agents-jukebox-backend -- ls -ln /sandbox/repos
# mTLS mounted by name (cert/key/ca present):
KUBECONFIG=/workspace/.kubeconfig kubectl -n openshell exec deploy/agents-jukebox-backend -- ls -l /etc/openshell-client
KUBECONFIG=/workspace/.kubeconfig kubectl -n openshell exec deploy/agents-jukebox-backend -- curl -s localhost:3000/health
```

**Step 5 — seed the six templates (IN-POD — the shared-env read needs
the pod's own ServiceAccount token; host-side-with-port-forward is not
conformant for the env leg).** Delete + re-create per template (no
template Update RPC); the `repos-clone` sixth carries the env like the
workers.

```sh
KUBECONFIG=/workspace/.kubeconfig kubectl -n openshell exec deploy/agents-jukebox-backend -- node --input-type=module -e "
const { loadConfig } = await import('/app/apps/backend/dist/config.js');
const { createGatewayClient } = await import('/app/apps/backend/dist/gateway/client.js');
const { readSharedEnv } = await import('/app/apps/backend/dist/shared-env.js');
const { seedHarnessTemplates } = await import('/app/apps/backend/dist/launch/templates.js');
const config = loadConfig(process.env);
const sharedEnv = await readSharedEnv(config);
const gateway = await createGatewayClient(config);
await seedHarnessTemplates(gateway, config, sharedEnv);   // deletes then creates all six
console.log('seeded six templates with', Object.keys(sharedEnv).length, 'shared env entries');
"
```

**Step 6 — the five `m8-*` provider profiles (host, via the
port-forward; credentials from the user's env — exported env vars,
NEVER inline values: shell history/process-table leak, S8 gotcha 3).**
Per profile: `profile lint` → `profile import` (create-only — a fix
needs delete + re-import, or `profile update <id> -f <file>`) →
`provider create`. The verified exemplar is `m8-ccbox-claude-maas`
(S8 §3); the four adaptations follow S8 §4. The five ratified ids:
`m8-ccbox-claude-maas` / `m8-ocbox-opencode-maas` /
`m8-qcbox-qwen-maas` / `m8-cxbox-codex-maas` / `m8-ompbox-omp-maas`.

```sh
export MAAS_API_KEY="$(cat /workspace/logs/credentials/maas-api-key)"   # never printed
P=/workspace/.omp/reports/profiles   # the five YAMLs are operator-local (gitignored)
openshell profile lint "$P/m8-ccbox-claude-maas.yaml"
openshell profile import "$P/m8-ccbox-claude-maas.yaml"
openshell provider create --name m8-ccbox-claude-maas \
  --type m8-ccbox-claude-maas --credential MAAS_API_KEY
# … repeat for the other four (import + provider create per id):
#   m8-ocbox-opencode-maas (OPENCODE_API_KEY), m8-qcbox-qwen-maas (QWEN_API_KEY),
#   m8-cxbox-codex-maas (CODEX_API_KEY), m8-ompbox-omp-maas (AIAND_API_KEY;
#   launch with AIAND_BASE_URL=https://maas.apps.ocp.cloud.rhai-tmm.dev/v1)
```

**Step 7 — validation legs (in order):**

1. **Clone (M1 flow)** — `POST /api/repos/clone` `{"url": "<small-repo>"}`
   → 202; poll `GET /api/repos/clone/<name>/status` → `completed`
   exitCode 0; the sandbox is deleted after the terminal phase. Gives
   `REPOS_ROOT/<repo>` for the launch legs.
2. **Launch carries provider + shared env** — `POST /api/sandboxes/launch`
   `{"harness":"ccbox","repo":"<repo>"}` → 202 `{ name, repo, harness,
   sandboxName: "ccbox-<repo>", requestId }`; `GET
   /api/sandboxes/ccbox-<repo>/status` → 200 `{ name, phase }`. Then
   in-sandbox: `printenv MAAS_API_KEY` shows the opaque placeholder
   (`openshell:resolve:env:…`, NOT the real key) and the authenticated
   `GET /v1/models` through the sandbox proxy returns 200 (catalog
   `data: []` = success; S8 gotcha 2) — the substitution round-trip,
   NOT a claude run (S8 gotcha 1: the claude binary is not exec by the
   sandbox uid; recorded, not fixed here).
3. **At-most-once** — re-POST the same launch inside the window → 409
   `launch_exists`.
4. **The other four harnesses** (ocbox/qcbox/cxbox/ompbox) — D8
   layer-scan prerequisite (tmux/setsid) confirmed live.
5. **D7 stop leg (#28)** — `POST /api/sandboxes/ccbox-<repo>/stop` →
   202; the panel polls `GET /api/sandboxes` and observes
   `stopping` → `stopped` (the 24 h at-most-once window applies to
   the `deterministicStopRequestId`). Already PASS 2026-10-14; re-run
   against the M3 image.
6. **#31 sweep observation** — after a clone completes, let the
   terminal-phase sandbox age past `CLONE_ORPHAN_AGE_MS` (600 s)
   without polling; the sweeper deletes it within a
   `CLONE_SWEEP_INTERVAL_MS` tick (60 s). Observe via `kubectl -n
   openshell get sandboxes -l agents-jukebox.io/clone`.
7. **#40 CLI-flag probe** — in a launched sandbox, probe `--help` per
   harness CLI (claude/opencode/qwen/codex/omp) to record which accept
   `--editor` and the argv shape (two tokens vs `--editor=<value>`);
   the editor control gets per-harness gating if some CLIs lack the
   flag (#40 decision comment). NOTE: the probe rides S8 gotcha 1 —
   the claude binary may not be exec by the sandbox uid; record what
   is observable.
8. **M1-deferred legs, closed by the in-cluster backend** — **4e**
   target-exists 409, **4f** #24 symlink resolution on the PVC,
   **4g** list-vs-tree re-check.
9. **UI legs (#41/#40/#28)** — the frontend Route serves the console
   (port-forward-compatible only, M3 decision): the launch form's
   editor Select renders, the panel polls, the terminal bridge opens.

Record observed behavior per leg in `status.md` (PASS/FAIL + the
exact observation). Fixture state from M0/M1 remains on the cluster
(`spike-s4-repos` PVC, the `github-clone` git provider) — fixtures
only, never merged.

### M1 (merged + real-gateway validated)

M1 issue table (merged + validated — kept for reference):

| Issue | Deliverable | Status |
|---|---|---|
| #21 | Shared repos PVC wiring — Helm `reposPvc` template + values, `composeReposMount` driver-config helper, central `.config/AGENTS.md` seed source | done + accepted (78ddeaaf; cluster leg verified: repos-pvc Bound, probe sandbox mounted, fail-loud negative) |
| #22 | Repo list API — `@agents-jukebox/shared` package, `listRepos` scan, `GET /api/repos` (503 fail-loud) | done + accepted (431946bc + fix rounds; @ 306eae67) |
| #23 | Clone flow — `POST /api/repos/clone` + status route, one-shot clone sandboxes, deterministic UUIDv5 `requestId`, structural gateway client (single runtime-SDK import point) | done + accepted (c175e505 + 14b1c36b + 90e6bbaa; post-acceptance integration follow-ups at 49ac6286) |
| #24 | AGENTS.md bootstrap — clone command composed as a `sh -c` script (git clone + S7 `wire()` never-clobber loop for `AGENTS.md`/`CLAUDE.md`/`QWEN.md` → central `/sandbox/repos/.config/`; URL rides as a quoted positional, no `--` token) | done + accepted (9f1b0688, merged 025db6c1; review PASS, 3 low; acceptance live-smoked wire/never-clobber/idempotence locally; real-gateway leg pending: symlink resolves, never-clobber sha256, idempotence, optional-file absence) |

- #21 shared repos PVC wiring: Helm chart renders the admission-labeled
  `reposPvc` (ODF CephFS RWX 10Gi) into the gateway's sandbox namespace;
  `composeReposMount` composes the S4-verified driver-config shape
  (`volumes[]`/`volume_mounts[]` under `REPOS_MOUNT_PATH` =
  `/sandbox/repos`); the central `.config/AGENTS.md` seed source lands
  in `infra/repos/.config/` (seeded into the PVC between waves — it is
  the S7 input #24 wires at clone time). Cluster leg verified:
  repos-pvc Bound, probe sandbox mounted the PVC, the
  caller-mount-replaces-workspace fact re-confirmed, the fail-loud
  negative rejected pre-create with the exact S4 admission error.
  Re-confirmed through the full clone flow (2026-10-12, #23's legs):
  the SDK-composed driverConfig mounted the PVC, the clone wrote the
  shared tree, the sandbox was deleted after the terminal phase.
- #22 repo list API: new `@agents-jukebox/shared` workspace package
  (`REPOS_MOUNT_PATH`, `RepoSummary`); backend `listRepos` (directory +
  `.git` dir/file worktree + bare detection, `defaultBranch` via the
  `HEAD` file only, metadata-only); `GET /api/repos` — bare array sorted
  by name, `REPOS_ROOT` env default `/sandbox/repos`, 503 on a missing
  root, no cache (the scan is the source at request time).
- #23 clone flow: `POST /api/repos/clone` +
  `GET /api/repos/clone/:name/status` launch one-shot clone sandboxes on
  the `repos-clone` template with a deterministic UUIDv5 `requestId`
  (at-most-once admission) and best-effort delete on failure; the
  structural gateway client in `apps/backend/src/gateway/client.ts` is
  the single runtime `@nvidia/openshell-sdk` import point (raw
  `createSandbox` — the curated `createFromTemplate` has no
  `requestId` — wrapped in the SDK's own `fromConnect` pattern; curated
  get/delete/waitDeleted). The git provider is referenced by NAME only
  (`GIT_PROVIDER_NAME` — ADR-006, invariant 3). The repos-tree env is
  unified on `REPOS_ROOT` (same root the list route scans);
  `apps/backend/AGENTS.md` SDK rule updated (in use from M1; runtime
  imports in `src/gateway/` only).

#### The `repos-clone` template — one-time cluster fixture

**#39 (M3-c):** now seeded by the same `seedHarnessTemplates` path — the
sixth delete+create pair after the five harness templates (image = the
ccbox D8 tag via `DEFAULT_CLONE_TEMPLATE`, resources `2`/`4Gi` per the
repos-clone precedent, the shared env baked in like the workers; the name
is still `OPENSHELL_CLONE_TEMPLATE`-overridable). It is re-created on
every shared-env change (six templates, delete + re-create — no Update
RPC). The manual SDK snippet below remains the documented fallback
(operator prose, NOT a chart artifact — OQ-2 decision, dated comment on
issue #23, 2026-10-11); re-run it only if the seed path is unavailable.
There is no template Update RPC in the SDK, so a spec change means
delete-and-recreate:

```ts
await client.sandboxTemplates.create({
  metadata: { name: 'repos-clone' },   // overridable via OPENSHELL_CLONE_TEMPLATE
  spec: {
    workload: {
      image: 'quay.io/guimou/ccbox',   // S7: ccbox:2.1.289 carries git+tmux; pin tag per deployment
      resources: { cpu: '2', memory: '4Gi' },
    },
    driverConfig: composeReposMount('repos-pvc'), // worktree src/driver-config.ts:8-24
  },
}, { workspace: 'default' });
```

### M0 (2026-10-10)

- #9 skeleton: workspace, both app stubs, lint/typecheck/test/CI gates,
  Helm chart, per-area `AGENTS.md`; review round 1 (2 HIGH fixed:
  CI pnpm/action-setup order, Vite entry path) → r2 PASS → accepted;
  host-side dynamic gate green (`lint`/`typecheck`/`build`/`test`/
  `dedupe`); `pnpm-lock.yaml` committed.
- #1 (S5), #2 (S4), #3 (S2), #4 (S3), #5 (S6), #6 (S1), #7 (S7), #8
  (S8), #11 (S9): all spiked, reviewed, verified, integrated; status
  comments on every issue; worktrees and issue branches removed.
- ADR-001…ADR-006 updated with spike-verified findings; ADR-001 gained
  the S9 runtime-class addendum; ADR-007 (OIDC source = Keycloak)
  ratified at the M0 wrap-up.
- Merged into `dev` as PR #15 (3ec837b0, 2026-10-10).

### Earlier

- Founding brainstorm; ADR-001…ADR-006; docs restructure
  (`docs/architecture/` + `docs/project/`); adaptation sweep of the
  `.omp/` skills/agents; GitHub repo + branch protection;
  `.omp/RULES.md` (commit freely, ask before push/PR).

## Known limitations / debt

- The dev-cluster gateway runs **unauthenticated (mTLS registration)** —
  spike-fixture state, never merges; OIDC wiring lands in M5/#13
  (invariant 4 unchanged as the target).
- `sub_path` mount variant untested (ADR-003's per-repo fallback depends
  on it).
- Clone-sandbox cleanup: pull-driven (status poll observes terminal and
  deletes) + the #31 sweeper (terminal-phase clone-labeled sandboxes
  older than 10 min on a 60 s tick) — both live-verified on the fresh
  cluster 2026-10-19.
- Error bodies are UNIFIED (one D5 structured shape across the whole
  backend API) — #32 closed the two-shape debt.
- S3 residuals: **all four observed** in the 2026-10-13 re-run (#27
  Step 0) — latency **median 100.3–100.5 ms / p95 101.0–101.3 ms**
  (N=50, min 99.2 / max 102.5, stable across 4 runs); disconnect →
  reattach **replays pane history** (durable tmux server); resize
  propagates (`stty size` = `39 120` after `resize(120, 40)` — tmux's
  status bar takes a row: assert rows-1); **Ctrl-b** passes through
  (`0x02` + `c` → windows 1 → 2). Remaining unobserved: the 4 MiB
  pending-stdin and 60 s idle bounds (need a controlled flood/idle
  window).
- Upstream MaaS catalog now PUBLISHED (2026-10-19: `GET /v1/models`
  200 with real models incl. bge-m3, gemma4, glm-53-flash) — the LLM
  chat-completions e2e is no longer blocked upstream; not yet
  exercised end-to-end (no claude run — S8 gotcha 1).
- ccbox `claude` binary not exec-readable by the sandbox uid (0700
  coder, no sudo) — ccbox-image/OpenShell-runtime integration item.
- **Clone-flow sequencing (live finding 2026-10-19):** the
  `github-clone` provider must exist on the gateway BEFORE the first
  clone POST — a missing provider fails `CreateSandbox`, the cleanup
  path deletes immediately, and retries with the same deterministic
  requestId hit the 24 h at-most-once admission state
  (`admitted but has no confirmed replayable success`); recovery =
  create the provider + a fresh clone name. Reconstruction runbook:
  create providers BEFORE the validation legs.
- **`profile import` scope (live finding 2026-10-19):** without
  `--global` the import lands workspace-scoped; providers created
  from a workspace-scoped profile may not resolve for the console
  backend — always `profile import --global --file <p>.yaml`.
- M4 residuals (2026-10-19, RESOLVED): the second-worker warning +
  worktree guidance were observed LIVE in the browser 2026-10-19
  (frontend 0.2.0 + backend 0.2.4 rebuilt/redeployed after the merge;
  the yellow advisory Alert rendered above the Launch button listing
  all three workers on hello-world3 — ompbox+ocbox+ccbox
  simultaneously — with the worktree line, and Launch proceeded).
  RESIDUAL RESOLVED 2026-10-20: the docs wrap-up ADR candidates were
  ratified and written as ADR addenda (ADR-003 running-definition
  positive list, ADR-009 refresh-before-POST freshness, ADR-005
  frontend mirror rule standing). Still open: the harness Select
  renders bare-text with no affordance (the menu DOES open and select —
  cosmetic; a MenuToggle upgrade is the polish candidate).
- No template Update RPC (template changes = delete + re-create); the
  prover 0.1.3 needs byte-identical path sets for filesystem additions.
- The fresh cluster (2026-10-19) runs NO pre-existing spike fixtures —
  the chart created `repos-pvc` on install; `spike-s4-repos` and the
  old fixtures died with the weekend teardown. The
  `.config/AGENTS.md` central seed must be re-applied after any PVC
  loss (source: `infra/repos/.config/`, in-pod `mkdir -p` + `kubectl cp`).

## Notable changes

- 2026-10-19: **M4 CODE COMPLETE (multi-worker guardrails)** — all three
  issues merged into `milestone/m4-multi-worker-guardrails` @ `ad283842`
  (waves: #45 naming conventions → #43 second-worker warning → #44
  worktree guidance; the per-issue trail is under Done). Sandbox naming
  single-sourced in `packages/shared` (`workerSandboxName`/
  `cloneSandboxName`, the two label keys, `NAME_PATTERN`/
  `NAME_MAX_LENGTH`), `docs/architecture/overview.md` gained the
  "Sandbox naming conventions" section, and the launch form warns on a
  second worker per repo (advisory, refresh-before-POST, exact
  label-value match) with the git-worktree guidance line. Every wave
  ACCEPTED (Full ×2 + Light ×1, 0 fix rounds); docs wrap-up sync is the
  last gate before the M4 milestone PR → `dev`.
- 2026-10-19: M3 MERGED (PR #42 @ `8df40418`, CI green on `fbc13339`
  after the biome-format fix chain) + the dev cluster rebuilt from
  scratch (weekend teardown) — full stack re-installed (Agent Sandbox
  controller v1.0.6 → OpenShell gateway 0.1.3 → console release rev 1:
  backend 0.2.3 + frontend 0.1.0 into `openshell`), six templates
  re-seeded, six profiles re-imported (`--global`), six providers
  created, and ALL validation legs re-PASSED live (clone, launch +
  provider substitution round-trip, at-most-once, four harnesses, D7
  stop, #24 symlink sha256, #31 sweeper tick, UI incl. the editor
  Select + terminal bridge keyboard echo). Phase 1 scope closed.

- 2026-10-15/16: M3 code complete — all seven issues implemented,
  reviewed and merged on `milestone/m3-credentials-editor-links` @
  `af14ab1a` (waves: #37 topology → #41/#38/#39 → #32/#31 → #40; the
  per-issue trail is under Done). Wrap-up ADRs written: ADR-009 (the
  launch-flow gateway contract), the ADR-003 `/dev/pts` addendum, the
  ADR-006 six-template addendum, ADR-005's v1 scope marked COMPLETE.
  Superseded by the 2026-10-19 merge + fresh-cluster session above.
- 2026-10-13: M2 wave 3 — #28 (lifecycle panel) implemented on
  `feat/m2-28-lifecycle-panel`: the five backend list/stop/logs/delete
  proxies (all D5 `{ error: { code, message } }`; `:name`/`lines`
  validated pre-gateway; fixed 500 message on non-SDK errors, detail to
  log only), the facade fill (`listSandboxes`/`getSandbox`/
  `getSandboxLogs`/`stopSandbox`/`deleteSandbox` — the three pre-declared
  optional members tightened to required; `deterministicStopRequestId`
  UUIDv5 over `<workspace>\n<name>`; four constants exported from
  `repos/clone.ts`), and the frontend console shell (`App.tsx` — the
  `/terminal/<name>` host route byte-for-byte, a minimal launch form
  and the panel), the `DataList` `SandboxPanel` (D6 no-filter label chips;
  D7a — stopped is terminal, "no resume — delete to clear", NO
  start/resume; Stop disabled for terminal/deleting, Delete only for
  deleting), the `useSyncExternalStore` `sandboxStore` (5 s poll,
  `stopUnavailable` D7 fallback latch), and the `SandboxDetail`
  Status/Logs/Terminal tabs (Terminal mounts #27's `Terminal`,
  `mountOnEnter` for a lazy websocket). Merged into
  `milestone/m2-launch-terminal` (1795c922), verification fixes
  ab9f4c90 (reply type, verbatim 502 messages, RTL cleanup, PF prop
  names, store timer typing), acceptance ACCEPTED; post-merge gates
  green (backend tsc 0 + 114/114, shared 4/4, frontend 16/16 on the
  #28 files, biome clean); the real-gateway legs (incl. the D7 stop
  leg) and the in-cluster deploy remain.
- 2026-10-13: M2 waves 1–2 complete — #26 (per-sandbox filesystem
  policy: pure `composePolicy` + structural `LaunchPolicy` on
  `LaunchCreateRequest.spec.policy`, request-level only; `/dev/pts` as
  the fifth rw baseline per the S3 re-run root cause; state dirs deduped
  against the rw baseline) and #27 (terminal bridge: `/term/<name>`
  websocket + durable setsid tmux bootstrap + the frame protocol with
  close codes 4400/4404/1011/1009/1000 + facade `execInteractive`/
  `execStream` + xterm `/terminal/:name` host route + vite `/term` ws
  proxy) integrated on `milestone/m2-launch-terminal`; gate fixes
  resolved (`d7ac0bad`: term-mock harness, dedupe baseline, biome
  format/types); post-merge gates green in-container via direct
  binaries. Wrap-up sync: status rewrite, overview/overall-plan/profile
  updates, ADR candidates listed (the `/dev/pts` S2-policy requirement,
  the terminal-bridge contract, the launch-flow gateway contract) — none
  written yet.
- 2026-10-13: M2 (Launch + terminal) wave 1 — #25 (sandbox launch, five
  templates) implemented on `feat/m2-25-sandbox-launch` (5 commits over
  `dev` @ `7d1cdac0`): launch routes (`POST /api/sandboxes/launch` +
  `GET /api/sandboxes/:name/status`), five harness workload templates
  (`seedHarnessTemplates`, D8 ratified table with index digests), the full
  M2 gateway-client surface (single runtime-SDK import point), the
  per-harness state-dir table in `@agents-jukebox/shared`,
  `REPOS_MOUNT_PATH` dedup, the backend image (`apps/backend/Dockerfile`)
  plus Helm repos-PVC/mTLS mounts and pod `fsGroup 1000790000`.
  In-cluster deployment + real-gateway legs pending; the M1-deferred
  4e/4f/4g legs are unblocked by the in-cluster backend's repos-PVC mount.
  ADR-009 (launch-flow gateway contract) is the M2 wrap-up ADR — now
  WRITTEN (2026-10-16, M3 wrap-up).

- 2026-10-12: M1 MERGED into `dev` — PR #34 (merge commit `073d7bd6`, CI
  green: Quality + Test + Classify pass, merge-skip gate skipped), all
  four issues #21–#24 closed, #31/#32 remain open as M1 follow-ups,
  milestone branch deleted (local + remote).
- 2026-10-12: M1 wrap-up sync — this status rewrite; #21/#22/#23/#24 done +
  accepted on `milestone/m1-repos-clone-flow` (18 commits over `dev` @
  3a8bb98c, including the `REPOS_ROOT` unification and the
  `packages/shared` lockfile links); #31/#32 filed as in-flight issues;
  PR draft at `.omp/plans/m1-pr.md` (local, not pushed); ADR candidates
  listed in `.omp/reports/sync-m1.md` (not written).
- 2026-10-12: #24 (AGENTS.md bootstrap) implemented after the wrap-up —
  review PASS (3 low), acceptance ACCEPTED (live-smoked wire/never-clobber/
  idempotence locally), merged 025db6c1.
- 2026-10-10: M0 wrap-up sync — status rewrite; Phase 0 closed in
  `overall-plan.md` (M1 next); verified environment pins + auth-mode
  current-state note added to `architecture/overview.md`; agent profile
  M0-conditional wording collapsed.
- 2026-10-10: pnpm lockfile committed after the user's host-side
  install; dynamic gate green host-side.
- 2026-10-10: gitignore chores through the run: `.kubeconfig`, `.envrc`,
  `.turbo`, `.pnpm-store`, `tsconfig.tsbuildinfo`, `.kube`, logs
  credentials.
- 2026-10-10: new docs issues filed — #13 (Keycloak configuration
  guide) and #14 (cluster prerequisites: operators, versions, install
  order).
- 2026-10-10: all nine spikes landed (findings-only doc commits) with
  ADR updates; see the per-spike records under `spikes/` and the
  milestone notes for the execution trail.
