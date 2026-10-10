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
console composes each create request — template image/resources, caller PVC
mounts, per-sandbox filesystem policy, per-create provider attachments.

All worker sandboxes mount one RWX repos PVC at `/sandbox/repos` (any mount
under `/sandbox` replaces OpenShell's default workspace PVC). A per-sandbox
filesystem policy pins the one repository that session works in. Harness
terminals run inside tmux in the sandbox; the backend bridges the
interactive exec stream to browser websockets (xterm.js) with resize
forwarding. Repository clones run as one-shot sandboxes with git provider
credentials attached per endpoint.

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
| `/sandbox/repos/.config/` | Central shared config: per-harness AGENTS.md/CLAUDE.md files + wiring into each repo (ADR-006, spike S7) |

## Deployment topology

- OpenShell gateway via Helm: `compute_driver = "kubernetes"`,
  `allow_driver_config = true`, OIDC auth mode.
- [Agent Sandbox](https://agent-sandbox.sigs.k8s.io) controller installed
  once per cluster; OVN-Kubernetes enforces `NetworkPolicy` (a hard
  OpenShell requirement).
- Repos PVC labeled for external resource admission
  (`openshell.ai/sandbox-attachable=true` + workspace label).
- Five sandbox templates, one per ccbox image.
- Console (UI + backend) deployed in-cluster with OIDC client config.
- **M0 Helm chart**: `infra/helm/agents-jukebox` — one Deployment+Service per app (frontend 8080, backend 3000 with `PORT` env and `/health` probes), placeholder images until builds land; no secret or credential wiring (invariant 6).

Setup order and spike-gated steps: [`../project/overall-plan.md`](../project/overall-plan.md).

## Relation to ccbox

`guimou/ccbox` is consumed, not modified: its published images
(`quay.io/guimou/<box>`) become sandbox images; its home-layout conventions
(per-project state dirs) are preserved on the PVC so the workstation CLI and
this console interoperate. The ccbox k8s/Apptainer mode remains the manual
fallback; egress control moves from namespace `EgressFirewall` scripts to
OpenShell per-sandbox network policy.
