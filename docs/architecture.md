# Architecture — agents-jukebox

Record of the founding brainstorm (2026-10-09). This document is the design
authority: every decision lists its alternative and why it lost. Future
sessions must update it when decisions change.

## Problem

ccbox runs AI coding harnesses (Claude Code, OpenCode, Qwen Code, Codex CLI,
Oh My Pi) in per-project containers on a workstation. It works, but only from
a laptop shell. The goal: the same n:m model — any harness on any repository,
many sessions in parallel, full isolation — from a browser, running on an
OpenShift cluster, secured by [NVIDIA OpenShell](https://github.com/NVIDIA/OpenShell).

ccbox's own Kubernetes/Apptainer mode (long-lived pod as host, RWX PVC,
SIFs, custom SCC) explicitly lists as non-goals: "Multi-user control plane,
web UI, operator, pod-per-session orchestration." This project is that
missing layer.

## Core decisions

### D1 — Topology B: OpenShell-native workers, not Apptainer-in-a-pod

The founding sketch (main container secured by OpenShell, Apptainer SIF
workers inside it, all on a PVC) was rejected after reading the OpenShell
docs.

Why rejected:

- OpenShell is not a hardening wrapper around an arbitrary container. It is
  the sandbox runtime AND the control plane: kernel-level policy on every
  syscall/file access, per-sandbox `NetworkPolicy`, per-request credential
  injection. Running Apptainer inside it requires punching holes (userns,
  mount, FUSE syscalls) through the very policy it enforces.
- All Apptainer workers inside one sandbox share one policy and one set of
  PVC-visible credentials. ccbox's whole point — per-session boundaries —
  is lost.
- OpenShell's Kubernetes driver already solves everything the SIF pipeline
  was built for: sandbox images are plain OCI (`--from quay.io/guimou/<box>`)
  — no SIF conversion, no custom SCC, no `/dev/fuse` annotation, no
  egress-firewall scripts. Two pods per sandbox (supervisor + workload),
  created by the Agent Sandbox SIG controller.

Adopted: workers are OpenShell sandboxes on the Kubernetes driver, harness
image as main process. The ccbox k8s mode stays as the manual CLI fallback.

Key evidence (OpenShell docs, v0.1.3):

- Sandboxes overview: `sandbox create --from <OCI image> -- claude`, CPU /
  memory / GPU flags, restart policies, labels.
- Runtimes doc, Kubernetes driver: caller-selected PVC mounts, OpenShift
  UID handling via SCC namespace annotations, `upstreamProxy` support.
- Templates doc: one template per harness image.
- Providers: credentials attached per create, injected only for approved
  endpoints, never visible to the agent (GitHub provider exists for clone /
  push). This is exactly the "OpenShell runtime credential injection"
  ccbox's plan deferred as a later extension.

### D2 — The n:m model survives, with no per-harness bundling

Two founding objections to topology B dissolved on evidence:

- "One image bound to one PVC": the Kubernetes driver admits caller-selected
  PVC mounts via `--driver-config-json` — `volumes[]` (claim_name,
  read_only) + `volume_mounts[]` (mount_path, sub_path). Any mount under
  `/sandbox` replaces the default workspace PVC. One RWX repos PVC in the
  sandbox namespace; every worker sandbox mounts it. `ompbox` on repo A and
  `ccbox` on repo B run concurrently as separate pods.
- "All harnesses bundled in one image": sandbox templates give one template
  per harness (`quay.io/guimou/<box>:<tag>`, own CPU/memory). Upgrades are
  template updates, independent per harness.

Wrinkle: `--template` cannot combine with inline `--driver-config-json`, so
the console backend composes the full create request itself (template values
inlined or template + separate policy/provider/provider attachments). The
backend owns request composition anyway.

### D3 — Repo isolation: whole PVC + per-sandbox filesystem policy

Every worker mounts the repos PVC read-write at `/sandbox/repos`, and each
sandbox carries a per-create OpenShell filesystem policy pinning its working
repository. Clones (and any git push) run through a dedicated one-shot
"clone sandbox" with git provider credentials attached per endpoint —
credentials never touch the console backend and never appear in worker
sandboxes.

Alternatives rejected:

- Per-repo subPath mounts only: strictest, but sessions cannot clone or
  create repos; every clone is a UI round-trip.
- Whole PVC with no policy: any agent reads every other repo's `.env` —
  discards what ccbox exists for.

Declarative filesystem policy is arguably stronger than ccbox's bind-list
isolation (it is verifiable and formally checked by OpenShell's prover), but
this is the load-bearing assumption of the project — see spike S2.
Concurrency note: two workers on the same repo are allowed (matches ccbox
multi-session behavior). Git worktrees are the intended mechanism to avoid
conflicts — each sandbox works in its own worktree; the console may warn
when launching a second worker on a repo that already has one running.
Branch/index/commit races remain the user's responsibility.

### D6 — Shared configuration: gateway env, PVC-hosted central AGENTS.md, not ConfigMap mounts

The founding brainstorm asked for ConfigMap/Secret mounts for shared env
vars and a centrally hosted AGENTS.md applied to every sandbox. Verified
against the gateway configuration reference (v0.1.3): **the typed Kubernetes
driver config does not support caller-selected Secret or ConfigMap volumes
or environment references** — automatic service-account tokens and projected
token volumes are prohibited. Caller-side ConfigMap/Secret mounts are out.

Shared configuration arrives by three supported channels instead:

1. **Global env via `--env` at create time.** The console backend composes
   every create request, so it can inject non-secret env from a ConfigMap it
   reads (via its own ServiceAccount) into every sandbox it launches —
   `TZ`, `LANG`, proxy settings, tool defaults. Nothing secret: the agent
   can read plain env values.
2. **Secrets via OpenShell providers only.** Secret env (API keys, tokens)
   never goes through `--env` or file mounts; it attaches per create via
   OpenShell providers (inference, git), injected only for approved
   endpoints, never visible to the agent or the backend.
3. **Central AGENTS.md on the repos PVC.** A
   `/sandbox/repos/.config/agents.md` (name TBD, likely per-harness:
   `CLAUDE.md`, `AGENTS.md`, `QWEN.md`, `AGENTS.md`, ...) sits on the PVC,
   maintained once by the operator or the console's config screen, mounted
   into every sandbox via the same repos-PVC mount (plus per-repo symlinks
   or harness include directives into each repo — mechanism settled in
   spike S7). Mirrors the ccbox host-home pattern: config lives outside the
   projects, applied to all projects without redefinition.

The console config screen manages both: the env-var list (stored in a
ConfigMap owned by the console) and the central AGENTS.md content (stored on
the PVC). Rationale: one writable channel already exists (the repos PVC);
adding ConfigMap mounts would require disabling resource admission or
patching OpenShell — both rejected.

Alternatives rejected:

- Caller-selected ConfigMap/Secret volumes via driver config: unsupported
  by the typed Kubernetes driver config (quote above). Enabling them would
  require disabling resource admission — a global weakening, rejected.
- Baking shared env into harness images: rebuild per change, contradicts
  the one-template-per-harness upgrade model (D2).
- Secrets via `--env`: the agent reads plain env directly; secrets must
  stay provider-attached (D6 rule 2, invariant in AGENTS.md).

### D4 — Sessions: tmux inside the sandbox, xterm.js in the browser

Worker sandboxes run a tmux server; the harness runs inside tmux. The
console backend bridges `openshell sandbox exec --tty -- tmux attach` to
browser websockets (xterm.js), forwarding resize. Sessions survive
disconnects and gateway-driven sandbox restarts; reattach replays the pane.

Alternatives:

- Native OpenShell `connect` (1 MiB replay, no tmux): less plumbing, but
  history is bounded and the session ties to process lifetime.
- ttyd-style direct websocket: bypasses the OpenShell TLS boundary —
  weakest security, rejected.

### D5 — Single user, all five harnesses, PatternFly TypeScript stack

- Personal, single-user v1: OIDC via the user's IdP (OpenShift OAuth or
  Keycloak — see open questions), one namespace, no RBAC mapping.
- All five harnesses at launch via five sandbox templates.
- React + PatternFly (OpenShift-native look), xterm.js; Node/TypeScript
  backend with `@nvidia/openshell-sdk`.
- v1 scope: launch + live terminal, clone-via-sandbox flow, sandbox
  lifecycle panel (status/logs/stop/delete), editor deep-link
  (`--editor vscode|cursor` SSH integration).

## System diagram

```mermaid
flowchart LR
    U["Browser · OIDC session"] --> W["Console UI + backend<br/>React/PatternFly · Node/TS"]
    W -- "SDK: sandbox create (template values + PVC mounts + policy + providers)" --> G["OpenShell gateway<br/>Helm · kubernetes driver<br/>allow_driver_config"]
    G --> AS["Agent Sandbox controller"]
    AS --> P1["Worker pod: e.g. ompbox<br/>tmux + harness · worktree"]
    AS --> P2["Worker pod: e.g. ccbox<br/>tmux + harness · worktree"]
    AS --> C["Clone sandbox (one-shot)<br/>git provider creds"]
    CM["ConfigMap<br/>(shared non-secret env,<br/>read by backend)"] -.-> W
    W -- "interactive exec stream ⇄ websocket<br/>(tmux attach, resize)" --> G
    P1 -.-> PVC[("repos PVC · RWX<br/>+ central .config/AGENTS.md")]
    P2 -.-> PVC
    C -.-> PVC
```

## Layout on the repos PVC (mirrors ccbox)

| Path | Purpose |
|---|---|
| `/sandbox/repos/<repo>` | Working repositories, one pinned per sandbox policy |
| `/sandbox/repos/.state/<box>/...` | Per-project harness state (history, sessions), ccbox layout preserved so CLI and console share data |
| `/sandbox/repos/.config/` | Central shared config: per-harness AGENTS.md/CLAUDE.md files + wiring into each repo (see D6, S7) |

## Setup sequence (target)

1. Install the [Agent Sandbox](https://agent-sandbox.sigs.k8s.io) controller
   (CRDs + controller) once per cluster.
2. Install the OpenShell gateway via Helm; `compute_driver = "kubernetes"`,
   `allow_driver_config = true`; OIDC auth mode.
3. Label the repos PVC for external resource admission
   (`openshell.ai/sandbox-attachable=true` + workspace label).
4. Create five sandbox templates, one per ccbox image.
5. Deploy the console (UI + backend) with OIDC client config.

## Open questions / spikes

Ordered; do not build affected surfaces before the spike lands.

- **S1 — OIDC source.** OpenShift OAuth server as the IdP (OAuthClient CR,
  no extra component) vs Keycloak. Must also satisfy the gateway's OIDC
  config and the console's session flow.
- **S2 — Filesystem policy viability (load-bearing).** Can a per-sandbox
  policy realistically pin one repo under `/sandbox/repos` while leaving
  tmux/harness state writable? Verify policy syntax, attach per create,
  and confirm the prover/advisor accept the shape. If this fails, D3 falls
  back to per-repo subPath mounts and clone-via-UI-only.
- **S3 — Terminal streaming from the SDK.** Confirm
  `ExecSandboxInteractive` (PTY resize, binary streams) is usable from
  `@nvidia/openshell-sdk` behind a Node websocket bridge; measure latency
  and reconnect behavior (supervisor keepalives, 60 s peer-byte timeout).
- **S4 — Caller PVC mounts + admission labels on OpenShift.** End-to-end:
  labeled PVC, `--driver-config-json` create, two concurrent workers on one
  PVC, correct UID (SCC annotations vs `sandbox_uid`), RWX backend behavior
  (CephFS/ODF vs EFS fsGroup caveat from ccbox docs).
- **S5 — OpenShift admission of Agent Sandbox pods.** Agent Sandbox
  controller + supervisor/workload pods pass OpenShift SCCs without
  privileged settings; OVN `NetworkPolicy` enforcement verified.
- **S6 — Template-vs-inline composition.** Whether `create_from_template` +
  per-create attachments (policy, providers) plus driver config can be
  expressed without inline flags; else backend inlines template values.
- **S7 — Central AGENTS.md wiring.** How central per-harness instruction
  files under `/sandbox/repos/.config/` reach each repo inside a sandbox:
  symlink bootstrap at clone time vs harness include directives vs per-repo
  read-only subPath mount. Must work for all five harnesses (Claude Code
  reads `CLAUDE.md`, OpenCode/Qwen/Codex/Oh My Pi read their own names)
  without clobbering per-repo instruction files.
- **S8 — Inference provider profiles per harness.** Adapt OpenShell's
  provider templates (providers/ in the OpenShell repo) per harness: the
  profile `binaries` must name the actual CLIs inside each ccbox image
  (claude/codex/qwen/opencode/omp node binaries) and `endpoints` the real
  API hosts. Verify the placeholder-key flow (sandbox env gets an opaque
  value; supervisor substitutes the real credential at profile-authorized
  endpoints only) end-to-end for at least one harness, and check
  `credential_endpoint_mismatch` behavior for wrong binary globs. Wrong
  host/binary pairing fails closed — profiles cannot be shared across
  harnesses blindly.

## Relation to ccbox

`guimou/ccbox` is consumed, not modified: its published images
(`quay.io/guimou/<box>`) become sandbox images; its home-layout conventions
(per-project state dirs) are preserved on the PVC so the workstation CLI and
this console interoperate. The ccbox k8s/Apptainer mode remains the manual
fallback; the egress firewall moves from namespace `EgressFirewall` scripts
to OpenShell per-sandbox network policy.
