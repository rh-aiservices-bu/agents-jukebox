# Architecture overview — agents-jukebox

System description for a competent engineer who has never seen the code.
Decisions and their rationale live in [`adrs/`](adrs/); open verification
work in [`../project/spikes/`](../project/spikes/).

## Problem

[ccbox](https://github.com/guimou/ccbox) runs AI coding harnesses (Claude
Code, OpenCode, Qwen Code, Codex CLI, Oh My Pi) in per-project containers on
a workstation. It works, but only from a laptop shell. agents-jukebox
delivers the same n:m model — any harness on any repository, many sessions
in parallel, full isolation — from a browser, on an OpenShift cluster,
secured by [NVIDIA OpenShell](https://github.com/NVIDIA/OpenShell).

ccbox's own Kubernetes/Apptainer mode (long-lived pod as host, RWX PVC, SIFs,
custom SCC) explicitly lists as non-goals: "Multi-user control plane, web
UI, operator, pod-per-session orchestration." This project is that missing
layer. ccbox is consumed, not modified.

## System description

A web console (React + PatternFly UI, Node/TypeScript backend) authenticates
the user via OIDC and drives an OpenShell gateway through
`@nvidia/openshell-sdk`. Every coding session is an OpenShell **sandbox** on
the gateway's Kubernetes driver: the Agent Sandbox controller creates a
supervisor pod + workload pod pair per sandbox, the workload image comes
from a per-harness sandbox template (`quay.io/guimou/<box>:<tag>`), and the
console composes each create request — template reference (one
`SandboxWorkloadTemplate` per harness owns image/resources/driver
config) plus the per-create overlay (PVC mounts live in the template,
policy, provider names, labels, command — spike S6 settled; ADR-002/
ADR-006).

All worker sandboxes mount one RWX repos PVC at `/sandbox/repos` (any
mount under `/sandbox` replaces OpenShell's default workspace PVC —
spike S4 verified go; ADR-002). A per-sandbox filesystem policy pins
the one repository that session works in, read-write
(`hard_requirement` fail-closed; ADR-003). Harness terminals run
inside tmux in the sandbox; the backend bridges the interactive exec
stream (gRPC `ExecSandboxInteractive`) to browser websockets
(`/term/<sandbox>`; xterm.js) with resize forwarding (spike S3 verified
go with conditions; ADR-004). One S2-policy requirement the spike's
denial matrix missed: tmux needs `/dev/pts` read-write (deny-by-default
Landlock denies `posix_openpt` otherwise) — the policy composer grants
it on every launch. Repository clones run as one-shot
sandboxes with git provider credentials attached per endpoint, and wire
the central per-harness instruction files in by clone-time symlink
bootstrap from `/sandbox/repos/.config/` (spike S7 verified go;
ADR-006). The console⇄gateway clone contract (one-shot lifecycle,
deterministic requestId, error facade) is ADR-008.
The console lists, inspects, stops and deletes sandboxes through REST
proxies over the same facade (`/api/sandboxes[...]`) — the lifecycle
panel polls every 5 s; stop carries its own deterministic requestId
(at-most-once, same contract shape as launch). The launch flow
(`POST /api/sandboxes/launch` + status route — raw createSandbox with
the S6 overlay-only spec, deterministic UUIDv5 requestId, stateless
launch, launched workers NOT one-shot) is ADR-009.
Launching a second worker on a repo that already has one running is
allowed (ADR-003): the launch form warns — an advisory, non-blocking
Alert over the polled sandbox rows, refreshed immediately before the
POST (which proceeds regardless) — and points at git worktrees as the
conflict-avoidance mechanism.

Credential injection: sandbox env holds opaque placeholders (e.g.
`ANTHROPIC_API_KEY=dummy`); the OpenShell supervisor substitutes the real
credential only on requests bound for provider-profile-authorized endpoints.
The real value never enters the sandbox.

```mermaid
flowchart LR
    U["Browser · OIDC session"] --> W["Console UI + backend<br/>React/PatternFly · Node/TS"]
    W -- "SDK: sandbox create (template values + PVC mounts + policy + providers)" --> G["OpenShell gateway<br/>Helm · kubernetes driver<br/>allow_driver_config"]
    G --> AS["Agent Sandbox controller"]
    AS --> P1["Worker pod: e.g. ompbox<br/>tmux + harness · worktree"]
    AS --> P2["Worker pod: e.g. ccbox<br/>tmux + harness · worktree"]
    AS --> C["Clone sandbox (one-shot)<br/>git provider creds"]
    CM["ConfigMap<br/>(shared non-secret env,<br/>read by backend)"] -.-> W
    W -- "interactive exec stream ⇄ websocket /term/<sandbox><br/>(tmux attach, resize)" --> G
    P1 -.-> PVC[("repos PVC · RWX<br/>+ central .config/AGENTS.md")]
    P2 -.-> PVC
    C -.-> PVC
```

## Layout on the repos PVC (mirrors ccbox)

| Path | Purpose |
|---|---|
| `/sandbox/repos/<repo>` | Working repositories, one pinned per sandbox policy |
| `/sandbox/repos/.state/<box>/...` | Per-project harness state (history, sessions), ccbox layout preserved so CLI and console share data |
| `/sandbox/repos/.config/` | Central shared config: per-harness AGENTS.md/CLAUDE.md files + wiring into each repo (ADR-006, spike S7) |

## Sandbox naming conventions

Every sandbox the console creates carries a deterministic name and one
`agents-jukebox.io/*` label. The shapes and keys are single-sourced in
`packages/shared/src/index.ts` (`workerSandboxName`/`cloneSandboxName`,
`WORKER_LABEL_KEY`/`CLONE_LABEL_KEY`, `NAME_PATTERN`/`NAME_MAX_LENGTH`).

| Sandbox | Name | Label key | Label value | requestId derivation |
|---|---|---|---|---|
| Worker | `<harness>-<repo>` | `agents-jukebox.io/launch` | the full sandbox name | [ADR-009 §2](adrs/ADR-009-launch-flow-gateway-contract.md) |
| Clone | `clone-<name>` | `agents-jukebox.io/clone` | the bare repo name (NOT `clone-<name>`) | [ADR-008 §2](adrs/ADR-008-clone-flow-gateway-contract.md) |

The label **value asymmetry** is load-bearing: a launch's label value is the
full sandbox name (`<harness>-<repo>`), a clone's is the bare repo name — a
sandbox can carry the launch key with a `clone-<name>`-shaped value without
being a clone. Detection that needs "a worker on repo R" filters client-side
on an exact `key=value` match: the gateway's labelSelector supports exact
`key=value` only (no bare-key, no existence form — the clone sweeper's
label-absence filter is the precedent).

Repo names satisfy `NAME_PATTERN` (1–63 chars per `NAME_MAX_LENGTH`, starting
and ending `[a-z0-9]`, inner `[a-z0-9._-]`), enforced at clone admission, at
launch admission, and on the panel routes' `:name` validation. A repo name
containing `-` is unambiguous inside `<harness>-<repo>`: the status route
(`GET /api/sandboxes/:name/status`) splits on the FIRST `-` and checks the
harness segment against the five fixed harnesses — the harness segment is
verified, never parsed, so the remainder is the repo regardless of its own
dashes.

The deterministic requestId derivations are ADR-008 §2 (clone: sha256 over
`<workspace>\n<name>\n<url>`, UUIDv5-formatted) and ADR-009 §2 (launch: sha256
over the payload fields, UUIDv5-formatted, providers deliberately not hashed)
— cross-referenced, not restated. A deterministic same-name collision surfaces
as the gateway's `already_exists` → 409 `launch_exists` (ADR-009 §3).

## Deployment topology

- OpenShell gateway via Helm (0.1.3): `compute_driver = "kubernetes"`,
  dev-cluster gateway runs unauthenticated (mTLS registration); the
  OIDC wiring (Keycloak) is decided — realm/client configuration is
  documented in [`keycloak-configuration.md`](keycloak-configuration.md).**
- [Agent Sandbox](https://agent-sandbox.sigs.k8s.io) controller
  (v1.0.6) installed once per cluster; OVN-Kubernetes enforces
  `NetworkPolicy` (a hard OpenShell requirement — verified by spike S5
  on OpenShift 4.21.35).
- Repos PVC labeled for external resource admission
  (`openshell.ai/sandbox-attachable=true` + workspace label) and
  mounted via caller PVC mounts (spike S4 verified go; ODF CephFS RWX).
- Five sandbox workload templates, one per ccbox image
  (`quay.io/guimou/<box>:<tag>`, tags ratified 2026-10-13 — index
  digests recorded in [`../project/status.md`](../project/status.md)) —
  SDK-created cluster fixtures seeded via `seedHarnessTemplates`
  (delete + re-create is the only maintenance path — no template Update
  RPC; spike S6 settled; see ADR-002/ADR-006).
- Console (UI + backend) deployed in-cluster in the `openshell` sandbox
  namespace — one Helm release co-located with the sandboxes it drives
  (M3-a topology) — with OIDC client config.
- **M0 Helm chart**: `infra/helm/agents-jukebox` — one Deployment+Service per app (frontend 8080, backend 3000 with `PORT` env and `/health` probes), plus the admission-labeled repos PVC template (`reposPvc` values; the chart releases the claim into the release namespace, which since M3-a IS the sandbox namespace — one release; the pre-existing bound claim adopted via `helm --take-ownership`), both app images real (`apps/backend/Dockerfile`, `apps/frontend/Dockerfile`); no secret or credential wiring (invariant 6). **M2 state**: the backend Deployment renders the full M2 env (gateway URL, workspace, `GIT_PROVIDER_NAME`, mTLS PEM file PATHS), mounts the `openshell-client-tls` secret + the shared repos PVC at `/sandbox/repos`, and sets pod `fsGroup` for cross-pod CephFS ownership; the backend image is real (`apps/backend/Dockerfile`, `quay.io/rh-aiservices-bu/agents-jukebox-backend:0.2.0`); the frontend image is real (`apps/frontend/Dockerfile`, `quay.io/rh-aiservices-bu/agents-jukebox-frontend:0.1.0`) serving the console via nginx with `/api` + `/term` proxied to the backend Service. In-cluster deployment into `openshell` per the runbook in [`../project/status.md`](../project/status.md); `fsGroup` is the `openshell` SCC range 1000790000. The M2 console (launch form + lifecycle panel + terminal) ships with the backend deploy; the frontend build needs the pinned @xterm deps installed.
Pinned versions from the M0 run: Agent Sandbox controller v1.0.6,
OpenShell gateway/supervisor/sandbox-runtime 0.1.3, `openshell` CLI
0.1.3, target cluster OpenShift 4.21.35 (single node, OVN-Kubernetes,
ODF CephFS RWX storage) — see
[`../project/spikes/S5-openshift-admission.md`](../project/spikes/S5-openshift-admission.md).

Setup order and spike-gated steps: [`../project/overall-plan.md`](../project/overall-plan.md).
Cluster prerequisites (operators, versions, install order):
[`deployment.md`](deployment.md).

## Relation to ccbox

`guimou/ccbox` is consumed, not modified: its published images
(`quay.io/guimou/<box>`) become sandbox images; its home-layout conventions
(per-project state dirs) are preserved on the PVC so the workstation CLI and
this console interoperate. The ccbox k8s/Apptainer mode remains the manual
fallback; egress control moves from namespace `EgressFirewall` scripts to
OpenShell per-sandbox network policy.
