# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.

Updated: 2026-10-12 — M1 in progress (issue #23 clone flow landed).

## Current phase / milestone

Phase 0 — **M0 (Skeleton + reality checks) — COMPLETE.** The skeleton
landed (#9: pnpm/Turborepo workspace, React 19 + PatternFly 6 frontend
stub, Fastify backend stub, Biome + Vitest + CI, Helm chart at
`infra/helm/agents-jukebox`; lockfile committed after the host-side
install; host-side dynamic gate green). All nine cluster spikes landed
with verdicts: **S5, S4, S2, S3, S6, S1, S7, S8 = go; S9 = Kata no-go on
this cluster, runtime-class plumbing go**. ADR-001…ADR-006 updated with
verified findings; every spike record filled under
[`spikes/`](spikes/). Branch `milestone/m0-foundations` holds the full
milestone diff; the PR into `dev` is the user's call.

**Next: M1 — Repos + clone flow** (Phase 1). What M1 inherits from the
spikes — one handoff bullet each:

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

### M1 (in progress)

- #23 clone flow landed: `POST /api/repos/clone` +
  `GET /api/repos/clone/:name/status` (one-shot clone sandboxes on the
  `repos-clone` template, deterministic UUIDv5 `requestId` for
  at-most-once admission, best-effort delete on failure) and the
  structural gateway client in `apps/backend/src/gateway/client.ts` —
  the single runtime `@nvidia/openshell-sdk` import point;
  `apps/backend/AGENTS.md` SDK rule updated (in use from M1, imports in
  `src/gateway/` only). The git provider is referenced by NAME only
  (`GIT_PROVIDER_NAME` — ADR-006, invariant 3).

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
  the S9 runtime-class addendum.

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

- 2026-10-10: M0 wrap-up sync — this status rewrite; Phase 0 closed in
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
