# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.

Updated: 2026-10-12 — M1 MERGED + validated (PR #34, `073d7bd6`); clone
legs PASSED; 4e/4f/4g deferred to M2 (backend-in-cluster); M2 next.

## Current phase / milestone

Phase 1 — **M1 (Repos + clone flow) — MERGED into `dev`** (PR #34, merge
commit `073d7bd6`, CI green: Quality + Test + Classify pass, merge-skip
gate skipped as expected). All four issues closed; #31/#32 remain open as
M1 follow-ups; M2 is next (`M2 — Launch + terminal`, issues #25–#28).
Milestone branch deleted (local + remote).

| Issue | Deliverable | Status |
|---|---|---|
| #21 | Shared repos PVC wiring — Helm `reposPvc` template + values, `composeReposMount` driver-config helper, central `.config/AGENTS.md` seed source | done + accepted (78ddeaaf; cluster leg verified: repos-pvc Bound, probe sandbox mounted, fail-loud negative) |
| #22 | Repo list API — `@agents-jukebox/shared` package, `listRepos` scan, `GET /api/repos` (503 fail-loud) | done + accepted (431946bc + fix rounds; @ 306eae67) |
| #23 | Clone flow — `POST /api/repos/clone` + status route, one-shot clone sandboxes, deterministic UUIDv5 `requestId`, structural gateway client (single runtime-SDK import point) | done + accepted (c175e505 + 14b1c36b + 90e6bbaa; post-acceptance integration follow-ups at 49ac6286) |
| #24 | AGENTS.md bootstrap — clone command composed as a `sh -c` script (git clone + S7 `wire()` never-clobber loop for `AGENTS.md`/`CLAUDE.md`/`QWEN.md` → central `/sandbox/repos/.config/`; URL rides as a quoted positional, no `--` token) | done + accepted (9f1b0688, merged 025db6c1; review PASS, 3 low; acceptance live-smoked wire/never-clobber/idempotence locally; real-gateway leg pending: symlink resolves, never-clobber sha256, idempotence, optional-file absence) |

New in-flight issues filed during the run (both attached to M1, neither
blocks the milestone PR): **#31** (clone-registry shrink + orphan-sandbox
sweeper — the plan-D7 pull-driven-cleanup residual) and **#32** (unified
error-body shape — the clone API's `{ error: { code, message } }` vs the
repo list's bare `{ error: string }`).

**Next:** M2 (launch + terminal, #25–#28) — plan-milestone M2 next; the
remaining M1 validation legs (4e/4f/4g) are **deferred to M2** (dated
decisions on #22/#23/#24, 2026-10-12): the backend-in-cluster
deployment mounts the repos PVC, closing the list/tree check.

**Real-gateway legs (2026-10-12, first run):** git provider `github-clone`
created (profile `github-https` imported platform-scoped — no built-in
profiles on the gateway), `repos-clone` template fixture created (SDK,
exact documented shape), SDK smoke passed (connect/mTLS, raw
createSandbox + requestId, get/delete/waitDeleted, at-most-once
enforced live). Clone legs: 4a PASS (real clone → `completed` exitCode
0, ~2 min), 4b PASS (sandbox deleted after terminal, next poll
`deleted`), bad-URL PASS (terminal `error` exitCode 1, no partial tree;
sandbox orphaned — pull-driven cleanup never fired without a poll,
cleaned manually, exactly the #31 residual). **4e/4f/4g DEFERRED TO M2**
(dated decisions on #22/#23/#24): target-exists 409, #24 symlink
inspection on the PVC, list-vs-tree re-check — the backend-in-cluster
deployment mounts the repos PVC at `/sandbox/repos`, closing the
list/tree check the host-side backend cannot run.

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
  `@nvidia/openshell-sdk` needs a `read:packages` token; resize/Ctrl-b
  passthrough and numeric latency/reconnect sampling are M2 re-run
  residuals.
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

### M1 (merged + real-gateway validated)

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

Created once per cluster via the SDK (operator prose, NOT a chart
artifact — OQ-2 decision, dated comment on issue #23, 2026-10-11). There
is no template Update RPC in the SDK, so a spec change means delete +
re-create. Re-run this before the first real clone after any template
deletion:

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
- Clone-sandbox cleanup is pull-driven (a status poll observes the
  terminal phase and deletes): the in-memory registry never shrinks,
  and a poll that stops leaves a terminal-phase sandbox as an orphan —
  tracked as **#31**.
- Two error-body shapes across the backend API (clone's
  `{ error: { code, message } }` vs repo list's bare `{ error: string }`)
  — tracked as **#32**.
- S3 residuals: numeric latency/reconnect sampling, resize-propagation
  and Ctrl-b checks wired but not observed to completion.
- S7 harness-load leg unobserved (no harness-bearing image reachable) —
  the end-to-end "harness reads the wired file" check is doc-derived and
  re-runnable when a harness image exists.
- Upstream MaaS catalog empty (chat 404; auth fine) — LLM-launch e2e is
  blocked on the MaaS side, not on this repo.
- ccbox `claude` binary not exec-readable by the sandbox uid (0700
  coder, no sudo) — ccbox-image/OpenShell-runtime integration item.
- Chart image references are placeholders until an image build lands in
  a later milestone.
- No template Update RPC (template changes = delete + re-create); the
  prover 0.1.3 needs byte-identical path sets for filesystem additions.
- Throwaway spike fixtures remain on the cluster (gateway install
  `openshell`, PVC `spike-s4-repos` with repo-a/repo-b) — fixtures only,
  never merge.

## Notable changes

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
