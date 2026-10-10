# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.

Updated: 2026-10-10 (#5/S6 + #1/S5 + #2/S4 + #4/S3 + #6/S1 + #3/S2 +
#7/S7 + #8/S8 spikes landed — gateway deployed, admission + OVN
enforced, caller PVC mounts verified, create composition settled:
template-reference + per-create attachments in one request with inline
as the equivalent fallback, SDK terminal path go with conditions, OIDC
source = Keycloak with gateway auth state reverted to unauthenticated,
repo isolation verified go: per-sandbox filesystem policy pins the
working repo, `hard_requirement` fail-closed, prover `within_boundary`,
central AGENTS.md wiring verified go: clone-time symlink bootstrap from
`/sandbox/repos/.config/`, AGENTS.md canonical, provider profiles
verified go: placeholder-only env in the sandbox, real credential
substituted only at the profile-authorized endpoint, deny-closed
elsewhere)

## Current phase / milestone

Phase 0 — **M0 (Skeleton + reality checks)** — skeleton **done**; all
spikes done: **#1 (S5)**, **#2 (S4)**, **#4 (S3)**, **#6 (S1)**,
**#3 (S2)**, **#7 (S7)**, **#5 (S6)**, **#8 (S8)**, **#11 (S9)** — M0's
spikes are complete. S6 finding: the create
request composes as template-reference + per-create attachments — one
`SandboxWorkloadTemplate` per harness image owns image/resources/driver
config (repos PVC mounts), the single `CreateSandboxRequest` carries
policy + provider names + labels on top, template+inline mutually
exclusive by design (server `invalid_argument`), inline verified as the
equivalent fallback (ADR-002/ADR-006 settled). S7 finding: central
per-harness instruction files wire to every repo by clone-time symlink
bootstrap from `/sandbox/repos/.config/` — AGENTS.md is the single
canonical name (all five harnesses read it natively), never-clobber
guard verified byte-identical, default policy already reaches
`.config/` (ADR-006 channel 3 settled). S8 finding: per-harness
OpenShell provider profiles verified go end-to-end — profile `binaries`
name the real CLI paths inside each ccbox image (discovered read-only
via the quay.io registry API) and `endpoints` name the real API hosts;
placeholder-only env inside the sandbox, the real credential substituted
only at the profile-authorized endpoint, deny-closed on wrong
host/path/binary/placeholder (ADR-005 consequence updated).

## Done

### Earlier
- Founding brainstorm complete; all architecture decisions made (ADR-001
  through ADR-006).
- OpenShell v0.1.3 docs verified for: caller PVC mounts, templates,
  provider credential injection, ConfigMap-mount prohibition.
- GitHub repo (`rh-aiservices-bu/agents-jukebox`, private), `dev` default
  branch, branch protection on `main`/`dev`, workflow formalized in
  `CONTRIBUTING.md`.
- `.omp/RULES.md`: commit freely; ask before push/PR (user decision).
- M0 fully tracked: issues #1–#11 in the "M0 - Skeleton + reality checks"
  milestone (#9 = skeleton, #1–#8 and #11 = spikes S1–S8 and S9).
- #9 M0 skeleton: pnpm + Turborepo workspace, stub `apps/frontend`
  (React 19 + PatternFly 6 + Vite) and `apps/backend` (Fastify) apps,
  `packages/tsconfig`, Biome lint gate, Vitest, `.github/workflows/ci.yml`,
  Helm chart at `infra/helm/agents-jukebox`, per-area `AGENTS.md`.

### Recently
- #8 (S8, provider profiles): **go** — per-harness OpenShell provider
  profiles verified end-to-end on the same OpenShift 4.21.35 cluster
  (OpenShell 0.1.3 k8s driver): one complete profile
  (`m8-ccbox-claude-maas`, binaries curl + claude paths; endpoint MaaS
  host:443 `/v1/**`) linted, imported, provider created on the gateway
  from the real credential file (value never printed), sandbox from
  `quay.io/guimou/ccbox:latest` with `--provider`; effective policy
  `_provider_m8_claude_maas` verified. In-sandbox `GET /v1/models` with
  placeholder-only env → upstream-authenticated HTTP 200 ×3 (the proxy
  substituted the real key server-side exactly at the profile-authorized
  endpoint); negative tests deny closed (non-authorized host →
  connection denied; wrong path → 403 `policy_denied`; non-authorized
  binary (node) → denied; junk placeholder → 401 upstream); key never in
  env/files inside the sandbox; `provider list` exposes names only.
  Per-harness discovery: real CLI paths + API hosts per ccbox image read
  read-only via the quay.io registry API; adaptation table for the
  remaining four harnesses recorded. Gotchas: ccbox claude binary not
  exec-readable by the sandbox uid (0700 coder vs the SCC range, no
  sudo) → curl carried the attribution proof; upstream MaaS catalog
  empty (chat 404 — auth fine, no deployments published); `--credential
  KEY` bare form expands through the shell (use exported env); `profile
  import` is create-only. Recorded in
  `docs/project/spikes/S8-provider-profiles.md`; ADR-005 updated.
- #5 (S6, create composition): **settled** — the console backend
  composes **template-reference + per-create attachments** in ONE
  `CreateSandboxRequest` via `createFromTemplate`: one named
  `SandboxWorkloadTemplate` per harness image owns image + resources +
  driver_config (the S4 repos PVC mounts), the request's governance
  overlay carries policy + provider names + labels + command. Verified
  live on gateway 0.1.3: template-created vs inline sandbox (same image,
  cpu/mem, S4 PVC driver config, S2 policy) → identical pod spec,
  resources, PVC mount, effective policy, live enforcement — only the
  provenance annotation differs; template+inline composition impossible
  by design (CLI arg conflict + server `invalid_argument`,
  `sandbox.rs:787-812`); no template Update RPC (delete + re-create to
  change); `rawSpec` escape hatch for proto-only fields (Kata S9);
  `request_id` available for durable admission from M2. Provider
  attachment verified by-reference end-to-end with credential audit
  (pod env placeholder-only; raw value absent from create request, pod
  spec, sandbox env). Recorded in
  `docs/project/spikes/S6-template-composition.md`; ADR-002/ADR-006
  updated.
- #7 (S7, central AGENTS.md wiring): **go** — clone-time symlink
  bootstrap from `/sandbox/repos/.config/` is the wiring mechanism for
  all five harnesses: `AGENTS.md` is the single canonical name (Claude
  Code reads it natively since v2.1.277; Qwen too; OpenCode/Codex/omp
  as primary), per-harness files (`CLAUDE.md`/`QWEN.md`) optional for
  harness-specific content; never-clobber guard (`-e || -L`)
  verified byte-identical on pre-existing per-repo files; symlinks
  resolve across sandboxes (PVC path stable at `/sandbox/repos`);
  default policy (`include_workdir: true`) reaches `.config/` with no
  custom policy, while the pinned-repo S2 worker shape needs one extra
  `read_only: [/sandbox/repos/.config]` entry (prover-unverifiable).
  `@`-imports documented as the no-symlink fallback; the Claude Code
  external-import approval dialog is the one interop hazard to avoid.
  Harness-load leg unobserved (no harness images on the cluster, net
  denied) — recorded as doc-derived. Recorded in
  `docs/project/spikes/S7-central-agentsmd-wiring.md`; ADR-006
  updated.
- #3 (S2, filesystem policy): **go** — per-sandbox policy pins
  `/sandbox/repos/repo-a` read-write, denies every read/write outside it
  (sibling repo, PVC root, `/.openshell`), keeps `/tmp` (tmux socket dir)
  writable, enforces under `hard_requirement` (fail-closed verified;
  `best_effort` control showed identical enforcement on a healthy kernel,
  no silent drop), passes the prover as `within_boundary`. Constraints for
  #5/#7: filesystem-policy changes require sandbox recreate (never live);
  prover 0.1.3 cannot verify boundary-vs-candidate filesystem additions
  (byte-identical boundaries or treat extra-path candidates as unproven).
  Recorded in
  `docs/project/spikes/S2-filesystem-policy-viability.md`; ADR-003
  updated.
- #11 (S9, Kata runtime class): `pod.runtime_class_name` acceptance +
  admission-label composition + full policy stack on the runtime-class
  path **verified go** (probe RuntimeClass → `runc`, per-create
  `--driver-config-json`); Kata itself **no-go on this cluster** — node is
  a KubeVirt VM, OSC operator is bare-metal-only, install would reboot the
  only node (R13). Guest-kernel Landlock/seccomp verdict deferred to a
  Kata-capable cluster (fail-closed). Recorded in
  `docs/project/spikes/S9-kata-runtime-class.md`; ADR-001 addendum
  updated.
- #1 (S5, OpenShift admission): Agent Sandbox controller v1.0.6 + OpenShell
  gateway 0.1.3 deployed on the target OpenShift 4.21.35 cluster
  (`openshell` namespace, `compute_driver="kubernetes"`,
  `allowDriverConfig=true`, workspace resources enabled); sandbox pod pair
  passes `restricted-v2` with zero privileged settings; OVN enforces the
  per-sandbox NetworkPolicy (verified denial + control). Decision **go**;
  versions pinned in
  `docs/project/spikes/S5-openshift-admission.md`.
- #4 (S3, terminal streaming): SDK terminal path verified go with three
  conditions — `ExecSandboxInteractive` (PTY, binary streams)
  works end-to-end behind a Node websocket bridge to xterm.js against
  the deployed gateway 0.1.3 (sandbox `s3-term`, ccbox image, `tmux
  3.7c`); interactive echo loop + tmux bootstrap/attach exercised,
  resize/Ctrl-b scenarios wired but not observed to completion (M2
  re-run residual). Conditions: `read:packages` token + npm package
  verification,
  backend gRPC proxying (no Connect/WebSocket RPC endpoints on gateway
  0.1.3), and durable setsid daemonization of the tmux server bootstrap.
  Pre-auth boundary held (bridge on `127.0.0.1` only). Recorded in
  `docs/project/spikes/S3-terminal-streaming.md`; ADR-004 updated.
- #6 (S1, OIDC source): **Keycloak (the platform-side RHBK instance) chosen**
  as the OIDC source for both consumers — OpenShift OAuth fails the gateway's
  OIDC mode (opaque `sha256~…` tokens, no JWKS discovery; the fallback
  trigger fired). Full authenticated flow verified go against a throwaway
  realm: browser → console PKCE redirect → token (900 s lifetime, `groups`
  claim) → gateway API accepted; CLI device-flow login + `sandbox list` go;
  unauthenticated requests rejected with `Authentication: Failed (missing
  authorization header)` while OIDC was on. **Gateway auth
  state reverted to #1's unauthenticated mode and verified** (mTLS
  registration works, zero OIDC lines in the rendered config, throwaway
  OAuthClients + realm deleted). Chart gotcha recorded: empty `--set` values
  are omitted from the rendered TOML, so auth-only mode needs
  `--set-string` with explicit empties. Configuration documentation is #13.
  Recorded in `docs/project/spikes/S1-oidc-source.md`; ADR-005 updated.

## Next

- M0's spikes are complete (S1–S9 all landed). Residual from S4: the
  `sub_path` mount variant needs one dedicated run (ADR-003's fallback
  depends on it). #13 (Keycloak configuration guide) consumes the S1
  decision — realm/clients/group-mapping path recorded in
  `docs/project/spikes/S1-oidc-source.md`; M5 consumes the recorded
  enable/revert commands and the auth-only `--set-string` gotcha. The
  next milestone phase (M1 clone flow) consumes the settled spikes:
  S6 create composition, S7 AGENTS.md wiring, S8 provider profiles
  (`--provider <per-harness-profile>` per create), S2 filesystem
  policy, S3 terminal streaming.

## Known limitations / open questions

- Spikes done: S5 (admission + OVN enforced), S4 (caller PVC mounts go),
  S3 (SDK terminal path go with three conditions), S2 (repo isolation
  verified go — pin + `hard_requirement` + prover `within_boundary`), S1
  (OIDC source = Keycloak/RHBK; flow verified; gateway auth reverted to
  unauthenticated), S7 (central AGENTS.md wiring verified go —
  clone-time symlink bootstrap, AGENTS.md canonical), S6 (create
  composition settled — template-reference + per-create attachments,
  inline equivalent fallback), S8 (provider profiles verified go —
  placeholder-only env in the sandbox, real credential substituted only
  at the profile-authorized endpoint, deny-closed), S9 (Kata no-go on
  this cluster, plumbing go).
  S6 — no template Update RPC (template changes = delete + re-create);
  `rawSpec` is the escape hatch for proto-only fields; `request_id`
  available for durable admission from M2; recorded in
  `docs/project/spikes/S6-template-composition.md`.
  S5 — finding (chart UID defaults vs the OpenShift SCC namespace range)
  recorded in `docs/project/spikes/S5-openshift-admission.md`.
  S4 — caller PVCs resolve in the sandbox namespace (release namespace
  when `server.sandboxNamespace` is unset); `sub_path` untested.
  S1 — decision recorded (Keycloak/RHBK platform-side); auth-only gotcha
  (chart omits empty `--set` values → compiled RBAC defaults apply; use
  `--set-string` with explicit empties) and the bad-issuer CrashLoopBackOff
  recovery (`oc delete pod --force` before `helm rollback`) recorded in
  `docs/project/spikes/S1-oidc-source.md`.
  S3 — conditions: `read:packages` token + npm package verification,
  backend gRPC proxying, durable setsid tmux bootstrap; numeric
  latency/reconnect sampling and the resize/Ctrl-b scenario checks are
  M2 re-run residuals, recorded in
  `docs/project/spikes/S3-terminal-streaming.md`.
  S2 — harness state dirs (`.claude`, `.omp/agent`) do not pre-exist on
  the k8s path (driver HOME `/sandbox`) and must be listed in
  `read_write`; `/.config` read constraint recorded for S7; prover model
  limit recorded for the console boundary check.
  S7 — harness-load leg unobserved (no harness-bearing image on the
  cluster, outbound net denied): the end-to-end "harness reads the
  wired file in a real session" check is doc-derived and re-runnable
  the first time a harness image exists; the wiring leg itself is
  verified. Claude Edit/Write refuse symlink writes — central files
  stay console-owned.
  Chart image references are placeholders until an image build lands in
  a later milestone.
  S8 — ccbox claude binary not exec-readable by the sandbox exec uid
  (image `0700 coder:1000`, no sudo) — the harness works only when
  launched as the image user or with a fixed fsGroup/uid mapping
  (ccbox-image/openshell-runtime integration item); upstream MaaS
  catalog empty (chat 404 for every variant — auth fine, no deployments
  published); `--credential KEY` bare form expands the env var through
  the shell (use the exported env); `profile import` is create-only.
  Recorded in `docs/project/spikes/S8-provider-profiles.md`.
- `pnpm-lock.yaml` is generated by the user's host-side `pnpm install`
  (the dev container does not install packages) — committed after that
  handoff.

## Recent notable changes
- 2026-10-10: #8 (S8, provider profiles) landed — findings-only docs
  commit; worktree `probe/` left untracked (adapted profile file
  `m8-ccbox-claude-maas.yaml`, manifest/config JSONs); sandbox `m8-s8`,
  provider `m8-claude-maas`, profile `m8-ccbox-claude-maas` deleted;
  PVC `spike-s4-repos` untouched in the S4 fixture state.
- 2026-10-10: #5 (S6, create composition) landed — findings-only docs
  commit; worktree `probe/` left untracked (throwaway `s6-policy.yaml`);
  test sandboxes `s6-tpl-sandbox`/`s6-inline`/`s6-prov`, templates
  `s6-tpl`/`s6-tpl-bare`, provider `s6-test-provider` and profile
  `claude-code` deleted; PVC `spike-s4-repos` untouched in the S4
  fixture state.
- 2026-10-10: #7 (S7, central AGENTS.md wiring) landed — findings-only
  docs commit; throwaway wiring/probe scripts (worktree `probe/` left
  untracked), test sandboxes `s7-wiring`/`s7-harness`/`s7-cleanup`
  deleted; test repos `s7-test`/`s7-test2` removed from the PVC;
  `spike-s4-repos` left in the S4 fixture state with the
  `.config/central-agents.md` layout fixture kept.
- 2026-10-10: #3 (S2, filesystem policy) landed — findings-only docs
  commit; probe scripts, candidate/boundary policies and the prover
  binary were throwaway, never committed (worktree `probe/` left
  untracked); test sandboxes `s2-policy`/`s2-besteffort` deleted; PVC
  `spike-s4-repos` left in S4's fixture state.
- 2026-10-10: #6 (S1, OIDC source) landed — findings-only docs commit;
  throwaway OAuthClients, Keycloak realm `aj-probe`, CLI registration and
  tokens deleted; gateway helm release back at #1's values (rev 10 =
  rev 2 content, OIDC disabled).
- 2026-10-10: #11 (S9, Kata runtime class) landed — findings-only docs
  commit; probe RuntimeClass and sample provider were throwaway, deleted.

- 2026-10-10: #2 (S4, caller PVC mounts + admission labels) landed —
  findings-only docs commit; labeled `spike-s4-repos` PVC (seeded
  repo-a/repo-b) left in the sandbox namespace as the #3/#7 fixture;
  test sandboxes and the unlabeled control PVC cleaned up.
- 2026-10-10: #1 (S5, OpenShift admission) landed — findings-only docs commit;
  cluster install (controller + gateway) is throwaway spike fixture, never
  merges.
- 2026-10-10: #9 (M0 skeleton) landed on dev.
- 2026-10-09: adaptation sweep — skills and agents adapted from the
  emauria project rewritten for this repo (plan-milestone body restored;
  verify/domain-rules/test-ui/boundary-reviewer rewritten; emauria-only
  skills removed; agent profile created at
  `docs/development/agent-profile.md`); CONTRIBUTING link and AGENTS.md
  index fixed; `.gitignore` added.
- 2026-10-09: documentation restructure into
  `docs/architecture/{overview,adrs/}` + `docs/project/{overall-plan,status,spikes/}`
  (progressive disclosure; `AGENTS.md` reduced to index + invariants +
  instructions).
