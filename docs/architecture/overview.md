# Architecture overview — agents-jukebox

System description for a competent engineer who has never seen the code.
Decisions and their rationale live in [`adrs/`](adrs/); verified facts
about the platform in [`../project/lessons.md`](../project/lessons.md);
open verification work in [`../project/spikes/`](../project/spikes/).

This describes the **Phase 3 target** (ADR-010 to ADR-013). Where the
code on `dev` still has the Phase 0–2 shape, the milestone that changes
it is named in brackets; [`../project/status.md`](../project/status.md)
says what is live.

## Problem

Anyone in an organization should be able to log in to a portal, pick or
create an AI agent, and work with it in the browser, without knowing
harness names, models or API keys. The agents run as NVIDIA OpenShell
sandboxes on an OpenShift cluster: each one a harness image
([ccbox](https://github.com/guimou/ccbox): Claude Code, OpenCode, Qwen
Code, Codex CLI, Oh My Pi), its own persistent volume, a governed network
allowlist, and credentials substituted by the OpenShell supervisor so the
agent never sees them. agents-jukebox is the console and backend that
make this a product; scenario helpers come later.

## System description

One container (Fastify backend serving the React + PatternFly 6 SPA,
ADR-013 [M7]) is deployed by a Helm chart into the gateway's sandbox
namespace with a PostgreSQL database [M7]. Users authenticate with the
organization's Keycloak realm (OIDC code flow run by the backend,
ADR-011 [M7]); every API route and websocket upgrade requires the
session, and the backend authorizes each agent operation against owner,
shared-with principals and the admin group.

An **agent** (ADR-010 [M8]) is a PostgreSQL row owned by a user: name,
harness, storage, configuration, shares. Its runtime is one OpenShell
sandbox named `agent-<id>`, created through `@nvidia/openshell-sdk` from
the inline spec: image and resources from the harness catalog [M10],
the agent's PVC mounted at `/sandbox` (HOME, state and workspace in
one), an optional admin-registered shared PVC at `/sandbox/shared/<name>`,
a filesystem policy granting exactly those paths under `hard_requirement`
(invariant 2), a network policy composed from the harness baseline, the
agent's allowed websites and the admin global allowlist (ADR-012 [M9]),
the merged environment (admin shared env + agent env), and the agent's
providers by name. The sandbox is stopped and resumed without losing
state and recreated (generation bump) when a startup-only setting
changes.

Inside the sandbox the harness runs in a tmux session [M6]; the backend
bridges the gRPC interactive exec stream to a browser websocket
(`/term/<agentId>`, xterm.js, resize forwarding, reconnect replays
history; ADR-004).

Credentials (ADR-012 [M9]) never rest in the console: the user enters a
value in the agent's configuration, the backend creates an OpenShell
provider with a harness-adapted profile in the same request and keeps
only the reference. The sandbox env carries placeholders; the supervisor
substitutes the real value only on requests to the profile's authorized
hosts from the profile's binaries. Admins may register shared providers
and shared volumes for users to pick from [M10].

```mermaid
flowchart LR
    U["Browser · PatternFly SPA<br/>Keycloak session"] -->|"/api · /term"| C["Console (one image)<br/>Fastify API + static SPA"]
    C --> DB[("PostgreSQL<br/>agents · shares · config · catalog")]
    C -- "SDK: create/start/stop/exec<br/>(inline spec: image, mounts, policy,<br/>env, providers)" --> G["OpenShell gateway<br/>kubernetes driver"]
    C -- "K8s API: PVC per agent" --> K8S["OpenShift"]
    G --> AS["Agent Sandbox controller"]
    AS --> A1["agent-1 · ccbox<br/>tmux + claude"]
    AS --> A2["agent-2 · ompbox<br/>tmux + omp"]
    A1 -.-> V1[("agent-1 PVC<br/>/sandbox")]
    A2 -.-> V2[("agent-2 PVC<br/>/sandbox")]
    A2 -.-> VS[("shared PVC<br/>/sandbox/shared/team")]
    KC["Keycloak (RHBK)"] -.-> U
    KC -.-> C
```

## Layout on an agent volume

| Path | Purpose |
|---|---|
| `/sandbox` | `HOME` of the sandbox user; harness state (`.claude`, `.config/opencode`, ...) |
| `/sandbox/work` (convention) | Repositories and files the agent works on; the agent clones here itself |
| `/sandbox/shared/<name>` | Optional admin-registered shared volume, read-write |

## Backend modules (target)

| Module | Role |
|---|---|
| `gateway/` | The only place that imports the OpenShell SDK at runtime; facade with deterministic requestIds and the bump-once retry (ADR-009) |
| `db/` | `pg` pool + env loader (`connection.ts`), advisory-locked runner (`migrate.ts`) applying `migrations/NNN-name.sql` at startup, one store module per aggregate under `stores/` (agents, shares, config, credentials refs, users, catalog) |
| `auth/` | OIDC code flow, session JWT, `authenticate` / `requireAdmin`, websocket tickets |
| `agents/` | Agent API, authorization matrix, lifecycle state machine, volume management |
| `policy/` | Filesystem and network policy composition (pure functions, unit-tested) |
| `credentials/` | Relay to providers, profile generation per harness, log scrubbing |
| `term/` | tmux + websocket bridge |
| `admin/` | Catalog, global network policy, shared providers and volumes, quotas |

## Frontend modules

| Module | Role |
|---|---|
| `App.tsx` | Connection/auth gating, the sardeenz-pattern shell (masthead, sidebar nav, notification drawer) and the top-level route tree |
| `contexts/ConnectionContext.tsx` | Polls backend reachability with backoff before anything else renders |
| `contexts/AuthContext.tsx` | Fetches `/api/auth/info` + `/api/auth/me`, tracks session expiry, exposes `login`/`logout`/`hasRole` |
| `contexts/NotificationContext.tsx` | In-memory notification list and toast queue, deduped |
| `pages/Login.tsx`, `AccessDenied.tsx`, `Agents.tsx`, `Administration.tsx`, `NotFound.tsx`, `TerminalPage.tsx` | Routed pages; `routes.tsx` holds the route table |
| `components/SandboxPanel.tsx`, `components/SandboxDetail.tsx`, `lib/sandboxStore.ts`, `lib/workers.ts` | Not mounted by `App.tsx` since the #75 shell replaced `ConsoleShell.tsx`; kept with their tests because M8 item 8.6 re-hosts the sandbox detail/panel inside the agent page |

Login is a single redirect to `/api/auth/login`; the Keycloak code-flow
callback is handled entirely by the backend (ADR-012), so there is no
SPA-side OAuth callback route. The SPA never reads or writes the
session: it lives only in the HttpOnly `aj_session` cookie, sent with
`credentials: 'same-origin'` on every API call.

## Deployment topology

- OpenShell gateway via Helm (0.1.3): `compute_driver = "kubernetes"`,
  `allow_driver_config = true`, resource admission on, OIDC mode with
  Keycloak as issuer (ADR-007); the console talks to it with a service
  credential (client credentials) over mTLS gRPC on 8080.
- Agent Sandbox controller (v1.0.6) installed once per cluster;
  OVN-Kubernetes enforces `NetworkPolicy` (S5).
- Console release in the same namespace as the gateway (its sandbox
  namespace): one Deployment, one Service, one edge-TLS Route,
  PostgreSQL (in-cluster StatefulSet or external URL), the shared-env
  ConfigMap, RBAC for PVC management [M8].
- Per-agent PVCs created by the console with the admission labels
  (`openshell.ai/sandbox-attachable=true` + workspace label), CephFS RWX.
- Harness images: `quay.io/guimou/<box>:<tag>` adapted to run as an
  arbitrary uid [M6], pinned by digest in the catalog.

Install runbook (prerequisites, install order, fresh-namespace walk-through): [`deployment.md`](deployment.md).
Keycloak realm and clients: [`keycloak-configuration.md`](keycloak-configuration.md).

## Relation to ccbox

`guimou/ccbox` is owned by the same author and adapted for this project:
the images stay usable from the workstation launchers and gain
arbitrary-uid friendliness for OpenShell. Its per-harness firewall
domain lists are the egress baseline per harness. Egress control moves
from namespace `EgressFirewall` scripts to the OpenShell per-sandbox
network policy. The baseline itself is data in `packages/shared`
(`HARNESS_NETWORK_BASELINE`, `HARNESS_NETWORK_BASELINE_COMMON`,
`harnessNetworkBaseline()`), refreshed from a local ccbox checkout via
`packages/shared/scripts/refresh-network-baselines.mjs`; M9 (9.3) composes
it with agent hosts and the admin allowlist.

## Relation to sardeenz

The UI skeleton (masthead, theme toggle, notifications, user menu, nav,
auth and connection contexts) and the backend auth and migration
patterns follow `rh-aiservices-bu/sardeenz` (ADR-013), ported to this
project's toolchain (React 19, Biome, pnpm).
