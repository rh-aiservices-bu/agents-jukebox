# Architecture overview — agents-jukebox

System description for a competent engineer who has never seen the code.
Decisions and their rationale live in [`adrs/`](adrs/); verified facts
about the platform in [`../project/lessons.md`](../project/lessons.md);
open verification work in [`../project/spikes/`](../project/spikes/).

This describes the **Phase 3 target** (ADR-010 to ADR-014). Where the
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
sandbox named `agent-<13 hex>` (the generated `sandbox_name` column —
short, not the agent's own id, because the gateway caps a routable
sandbox name at 19 characters, ADR-010 #80 amendment), created through
`@nvidia/openshell-sdk` from the inline spec — never a template, which
the gateway rejects for a per-create `environment` — image and
resources from the harness catalog [M10],
the agent's PVC mounted at `/sandbox/home` (OpenShell 0.1.5 rejects a
mount at `/sandbox` itself, ADR-010 amendment [#79]) with the inline
spec pointing `environment.HOME` there, an optional admin-registered
shared PVC at `/sandbox/shared/<name>`,
a filesystem policy granting exactly those paths under `hard_requirement`
(invariant 2), a network policy composed from the harness baseline, the
agent's allowed websites, the pending rules its owner or an admin
approved, and the admin global allowlist (ADR-012 as amended [M9]),
the merged environment (admin shared env + agent env), and the agent's
providers by name. The sandbox is stopped and resumed without losing
state and recreated (generation bump) when a startup-only setting
changes.

Inside the sandbox the harness runs in a tmux session [M6]: the term
bootstrap starts the harness CLI in the session on first attach, cwd'd
into the repo, through a fixed wrapper script keyed by harness (ADR-004
as amended by #69); on harness exit the pane drops to a login shell,
with no auto-restart. The backend bridges the gRPC interactive exec
stream to a browser websocket (`/term/<agentId>`, xterm.js, resize
forwarding, reconnect replays history; ADR-004). Stop/Start gives a
fresh harness session (no continuity across Stop/Start until the agent
volume, 8.3).

### Inference wiring (#70)

Two non-secret ADR-006 channel 1 shared-env keys, `JUKEBOX_LLM_BASE_URL`
(the MaaS OpenAI-compatible base, ending `/v1`) and `JUKEBOX_LLM_MODEL`
(the full served model id, e.g. `publishers/prelude-maas/models/gemma4`),
drive the LLM wiring for every harness. The backend derives each
harness's own native env var names from these two generic keys
(`apps/backend/src/launch/inference-env.ts`), because inline spec env
cannot alias one variable to another (spike S-C) and every CLI reads a
different name:

- ccbox, qcbox, ompbox: derived inline spec env
  (`ANTHROPIC_BASE_URL`/`ANTHROPIC_MODEL`/…, `OPENAI_BASE_URL`/
  `OPENAI_MODEL`, `AIAND_BASE_URL`).
- ocbox: a single `OPENCODE_CONFIG_CONTENT` JSON blob (non-secret; its
  API key field is opencode's own `{env:…}` runtime reference, resolved
  by opencode itself, not baked by the backend).
- cxbox: codex ignores base-URL env entirely, so its wiring is a fixed
  CLI shim in the term bootstrap's wrapper script
  (`apps/backend/src/term/bootstrap.ts`), not inline spec env — see below.

Neither key set is the "inference wiring off" state (today's behaviour,
unchanged); setting exactly one, or a value that fails validation, or a
shared env that collides with a key the derivation would set, fails the
inline spec composition loud, naming the offending key only (never its value,
invariant 3).

The MaaS credential rides channel 2 (an OpenShell provider), named per
profile to match the env var the CLI reads natively: `ANTHROPIC_AUTH_TOKEN`
(ccbox), `OPENCODE_API_KEY`, `OPENAI_API_KEY` (qcbox), `CODEX_API_KEY`,
`AIAND_API_KEY` (ompbox) — `infra/openshell/profiles/*.yaml`.

For qcbox, cxbox and ompbox, the CLI also needs flags the inline spec env
alone cannot provide (`qwen --auth-type openai`, codex's `-c
model_provider=…`, `omp --model`). `harnessWrapperScript` prepends a
compile-time-literal shell function of the CLI's own name
(`export -f`'d) that reads the sandbox's actual inference env at run
time and falls back to the bare CLI when it is unset — never a config
coupling in `term.ts`.

ccbox is wired (derived env, profile credential, binary) but excluded
from live acceptance: MaaS's `/v1/messages` stream never sends its
terminating chunk, so Claude Code hangs waiting for it
([`lessons.md`](../project/lessons.md) § ccbox images, spike S-C in
[`S15-maas-first-call.md`](../project/spikes/S15-maas-first-call.md)).
Follow-up issue #124 for the fix (translating proxy, or an upstream
fix); linked from `docs/project/plans/phase-3.md` row 6.3. cxbox has
the same family of problem on `/v1/responses`: a plain prompt answers,
but a tool-call turn never returns (#125). ompbox and ocbox, which use
`/v1/chat/completions`, answer and run tool calls, and so does qcbox
once its provider carries `OPENAI_API_KEY`.

Credentials (ADR-012 [M9]) never rest in the console: the user enters a
value in the agent's configuration, the backend creates an OpenShell
provider with a harness-adapted profile in the same request and keeps
only the reference. The sandbox env carries placeholders; the supervisor
substitutes the real value only on requests to the profile's authorized
hosts from the profile's binaries. Admins may register shared providers
and shared volumes for users to pick from [M10].

When the harness tries a host it was not given, the gateway drafts a
pending rule (binary, host, port, prover risk findings) and the console
shows it beside the typed allowlist for the owner or an admin to approve
or reject within the admin's ceiling [M9 9.8]. The gateway's policy
advisor is on in manual mode, so a harness may also propose a rule from
inside the sandbox; the proposal is just another pending chunk and is
never auto-approved [M10 10.6]. Harnesses that serve a web UI can be
exposed through the gateway and opened from the console behind the
session, once spike S12 settles how [M10 10.7, provisional].

```mermaid
flowchart LR
    U["Browser · PatternFly SPA<br/>Keycloak session"] -->|"/api · /term"| C["Console (one image)<br/>Fastify API + static SPA"]
    C --> DB[("PostgreSQL<br/>agents · shares · config · catalog")]
    C -- "SDK: create/start/stop/exec<br/>(inline spec: image, mounts, policy,<br/>env, providers)" --> G["OpenShell gateway<br/>kubernetes driver"]
    C -- "K8s API: PVC per agent" --> K8S["OpenShift"]
    G --> AS["Agent Sandbox controller"]
    AS --> A1["agent-1 · ccbox<br/>tmux + claude"]
    AS --> A2["agent-2 · ompbox<br/>tmux + omp"]
    A1 -.-> V1[("agent-1 PVC<br/>/sandbox/home")]
    A2 -.-> V2[("agent-2 PVC<br/>/sandbox/home")]
    A2 -.-> VS[("shared PVC<br/>/sandbox/shared/team")]
    KC["Keycloak (RHBK)"] -.-> U
    KC -.-> C
```

## Layout on an agent volume

| Path | Purpose |
|---|---|
| `/sandbox/home` | The agent volume's mount point AND `HOME` (inline spec `environment.HOME`); harness state (`.claude`, `.config/opencode`, ...) |
| `/sandbox/home/work` (convention) | Repositories and files the agent works on; the agent clones here itself |
| `/sandbox/shared/<name>` | Optional admin-registered shared volume, read-write |
| `/sandbox` itself | The image's own directory (not a mount); ephemeral — anything a harness writes outside `HOME` here does not persist, where it is even writable (see below) |

The per-sandbox policy's `read_write` list has `/sandbox`, not just
`/sandbox/home` (ADR-010 amendment): Landlock rules are hierarchical, so
this grants the whole tree under `/sandbox` — the agent-home mount, the
shared mount, and the image's own (ephemeral) directories — not only
"the agent's volumes". Deliberate for Phase 3 (the container is the
agent's own); tightening to just the mounts is future work once 8.4
confirms harness state lands entirely under `HOME`.

**The policy grant does not make `/sandbox` itself writable.** Landlock
is a ceiling, not a floor: it can only permit what the filesystem's own
Unix permissions also allow, and `/sandbox` the directory is root-owned
`0:0 755` (verified live, #80 round 2 / `verify-80-r1.md` §Step 4) while
only `/sandbox/home` is group-writable (`0:<fsGroup> 2775`, #79). So a
non-root harness process can write under `/sandbox/home` and
`/sandbox/shared/<name>` (its own mount points, each with group-write
perms) but gets `EACCES` writing into the `/sandbox` root directly —
`touch /sandbox/x` fails live even though the policy's `read_write` list
covers it. The policy-level grant on `/sandbox` only matters for
anything that *does* have Unix write permission under it (the mount
points above); it does not open up the bare directory.

## Backend modules (target)

| Module | Role |
|---|---|
| `gateway/` | The only place that imports the OpenShell SDK at runtime; facade with deterministic requestIds and the bump-once retry (ADR-009) |
| `db/` | `pg` pool + env loader (`connection.ts`), advisory-locked runner (`migrate.ts`) applying `migrations/NNN-name.sql` at startup, one store module per aggregate under `stores/` (agents, shares, config, credentials refs, users, catalog) |
| `auth/` | OIDC code flow (`oidc.ts`, `routes.ts`), session JWT cookie (`session.ts`), the global gate and `authenticate` / `requireAdmin` (`plugin.ts`), `/term` tickets (`tickets.ts`) — see § Console authentication |
| `agents/` | Agent API, authorization matrix, lifecycle state machine, volume management, per-user agent cap (`limits.ts`, #139) |
| `policy/` | Filesystem and network policy composition (pure functions, unit-tested) |
| `credentials/` | Relay to providers, profile generation per harness, log scrubbing |
| `term/` | `POST /api/term/ticket` and the raw `'upgrade'` listener (Origin → ticket → name, rejected before the handshake), tmux + websocket bridge, starts the harness on first attach (#69) |
| `admin/` | Catalog, global network policy, shared providers and volumes, quotas |

Implemented today (M7 + M6, M8 in progress): `gateway/`, `db/` (stores `user-store`,
`oauth-state-store`, `agent-store`; #77: `agents` + `agent_shares`,
visibility query, share replacement, admin listing `listAllAgents`;
migrations `001`–`004`), `auth/`, `agents/` (#78: the agent API and its
authorization helper `loadAgentForUser`, routes in
[`api.md`](api.md); #79: `agents/volumes.ts` — the per-agent PVC
lifecycle over a `node:https` Kubernetes REST seam), `policy/filesystem.ts`
(#79: the per-agent filesystem policy composer), `term/` (with the harness bootstrap in
`term/bootstrap.ts`, #69), plus
the Phase 0–2 modules (`repos`, `launch/`, `sandboxes/`) that M8
retires; `launch/inference-env.ts` (#70) derives the per-harness MaaS
env, composed into the inline create spec by `agents/runtime.ts` (#80).
Agent ids are caller-generated UUIDs, names unique per owner, strangers'
visibility resolved by `listVisibleAgents` / `resolveAgentAccess`
(owner / shared; the API overlays admin and answers strangers 404,
ADR-011 amendment of 2026-10-23). `ops/` (#118) is
not a server module: `node dist/ops/cli.js <profiles|status>` is a
one-shot operator tool run inside the console pod by
`infra/dev-install`, converging the platform provider profiles through
the same `gateway/` facade — sandbox templates no longer exist (#80,
ADR-014 amended); `templates` is not a CLI subcommand.

## Console authentication

Implemented in M7 (#74; decisions in ADR-011 and its 2026-10-22
amendment; realm setup in
[`keycloak-configuration.md`](keycloak-configuration.md)).

- **Login** — `GET /api/auth/login` stores a one-time `state` row
  (PKCE verifier + nonce) in `oauth_states`, sets the same `state` in
  an HttpOnly cookie scoped to the callback path and redirects to
  Keycloak; `GET /api/auth/callback` compares the two, consumes the
  row, exchanges the code (public
  client, or `client_secret_basic` when `AUTH_CLIENT_SECRET_PATH` is
  set), verifies the ID token against the realm JWKS, upserts the
  `users` row and sets the session cookie. Errors land the browser on
  `/?auth_error=<code>` (the SPA shows it on the login page).
- **Session** — a stateless HS256 JWT (`iss=agents-jukebox`,
  `aud=agents-jukebox-session`, `AUTH_SESSION_HOURS`, default 8) in the
  HttpOnly, `SameSite=Lax` cookie `aj_session` (`Secure` behind TLS),
  carrying `sub`, username, email and groups. No refresh, no
  server-side revocation; the SPA never sees the token. Admin = member
  of `AUTH_ADMIN_GROUP` in the ID token's `groups` claim (a warning is
  logged when the claim is missing). `POST /api/auth/logout` clears the
  cookie and returns Keycloak's end-session URL (no `id_token_hint`, so
  Keycloak ≥ 18 asks for confirmation).
- **Gate** — one global `onRequest` hook, fail-closed: a request is
  `/api` if its raw path, its percent-decoded path or its matched route
  is under `/api`; only five exact routes are public (`/api/health`,
  `/api/auth/{info,login,callback,logout}`), and only when all three
  forms equal the route. Without auth configured every protected route
  answers 401 (the backend also refuses to start without a complete
  `AUTH_*` block). Unsafe methods additionally need an `Origin` equal to
  `AUTH_PUBLIC_URL` (or `Sec-Fetch-Site: same-origin`), else 403
  `origin_mismatch`.
- **Websocket** — the SPA mints a single-use ticket (`POST
  /api/term/ticket`, 30 s, bound to the sandbox name and `sub`) and
  opens `/term/<name>?ticket=…`. The `/term` upgrade runs on the raw
  `http.Server 'upgrade'` event, outside Fastify's gate: it checks
  Origin and consumes the ticket before `handleUpgrade`, answering a raw
  401/403 on a bad Origin or a missing/expired/reused ticket; a
  shape-invalid name (ticket otherwise valid) instead completes the
  handshake and closes with 4404. Tickets live in
  memory per pod, so the console runs one replica until #101.

## Frontend modules

| Module | Role |
|---|---|
| `App.tsx` | Connection/auth gating, the sardeenz-pattern shell (masthead, sidebar nav, notification drawer) and the top-level route tree |
| `contexts/ConnectionContext.tsx` | Polls backend reachability with backoff before anything else renders |
| `contexts/AuthContext.tsx` | Fetches `/api/auth/info` + `/api/auth/me`, tracks session expiry, exposes `login`/`logout`/`hasRole`; also listens for the `auth:unauthorized` window event (any `lib/api.ts` 401) and ends the session with a `session_expired` notice |
| `contexts/NotificationContext.tsx` | In-memory notification list and toast queue, deduped |
| `pages/Login.tsx`, `AccessDenied.tsx`, `Agents.tsx`, `Administration.tsx`, `NotFound.tsx`, `TerminalPage.tsx` | Routed pages; `routes.tsx` holds the route table. `pages/AgentPage.tsx` (`/agents/:id`) is registered directly in `App.tsx` inside the shell but outside the route table, so it has no nav entry (the sidebar's "Agents" link stays highlighted by prefix match) |
| `pages/Agents.tsx` + `components/AgentCard.tsx`, `AgentStatusLabel.tsx`, `AgentLifecycleActions.tsx` | Agent list as a PF `Gallery` of cards, not a table: no `@patternfly/react-table` dependency (ADR-013), each card carries multi-line content and several actions, and a user has a handful of agents, not hundreds, so a table's sorting/density benefits do not apply (sardeenz card pattern). Start/Stop reflect the live projected status (8.4: off/starting/running/stopping/error); Open stays disabled until 8.5, and the Terminal tab is an empty state until then |
| `components/CreateAgentModal.tsx`, `EditAgentModal.tsx`, `DeleteAgentModal.tsx`, `AgentSharingTab.tsx`, `AgentIdentityFields.tsx` | Create/edit/delete and sharing UI for `pages/Agents.tsx` and `pages/AgentPage.tsx`. Role gating (owner/admin vs. shared) only hides these actions in `AgentCard.tsx`/`AgentPage.tsx`; the backend enforces authorization on every request (ADR-011) |
| `lib/api.ts` | Fetch wrapper (`apiFetch`/`apiJson`) used by every agent API call; any 401 dispatches the `auth:unauthorized` window event, which `AuthContext` listens for to end the session |
| `lib/agentApi.ts`, `lib/agentStore.ts`, `lib/agentValidation.ts`, `lib/agentNotifications.ts` | `agentApi.ts` wraps the agent REST endpoints; `agentStore.ts` polls `GET /api/agents` every 5 s with no overlapping requests and resets on teardown; `agentValidation.ts` mirrors the backend's name/description/principal limits client-side; `agentNotifications.ts` toasts on agent status transitions detected by the store |
| `components/SandboxPanel.tsx`, `components/SandboxDetail.tsx`, `lib/sandboxStore.ts`, `lib/workers.ts` | Not mounted by `App.tsx` since the #75 shell replaced `ConsoleShell.tsx`. No frontend code calls the legacy `/api/sandboxes*` routes or `POST /api/term/ticket` any more; those routes are admin-only in the backend as of #80 (ADR-011 amendment), not reachable by a regular user even if re-mounted. 8.7 (#83) retires these modules |

Login is a single redirect to `/api/auth/login`; the Keycloak code-flow
callback is handled entirely by the backend (ADR-011), so there is no
SPA-side OAuth callback route. The SPA never reads or writes the
session: it lives only in the HttpOnly `aj_session` cookie, sent with
`credentials: 'same-origin'` on every API call.

## Deployment topology

- OpenShell gateway via Helm (0.1.5): `compute_driver = "kubernetes"`, `allow_driver_config = true`,
  resource admission on, policy advisor on in manual mode [M10], OIDC
  mode with Keycloak as issuer (ADR-007); the console talks to it with a
  service credential (client credentials) over mTLS gRPC on 8080.
- Agent Sandbox controller (upstream v1.0.6; the Red Hat build of Agent
  Sandbox on OpenShift AI is the recorded alternative, `deployment.md`)
  installed once per cluster; OVN-Kubernetes enforces `NetworkPolicy`
  (S5).
- Console release in the same namespace as the gateway (its sandbox
  namespace): one Deployment, one Service, one edge-TLS Route,
  PostgreSQL (in-cluster StatefulSet or external URL), the shared-env
  ConfigMap, RBAC for PVC management [M8].
- Per-agent PVCs created by the console with the admission labels
  (`openshell.ai/sandbox-attachable=true` + workspace label), CephFS RWX,
  must bind Immediately (the backend waits for Bound before answering
  `POST /api/agents`). Deleting an agent with `deleteData=false` labels
  its PVC `agents-jukebox.io/orphaned=true` and strips the attachable
  label instead of deleting it, for a cluster admin to reclaim later.
  Bounded by a per-user agent cap (`agentLimits.maxPerUser`, default 5,
  admins exempt) and, optionally, a namespace storage `ResourceQuota`
  (`storageQuota.*`, off by default in the chart, turned on by
  dev-install) — #139.
- Harness images: `quay.io/guimou/<box>:<tag>@sha256:<digest>` adapted to
  run as an arbitrary uid [M6, #68]: per-harness state dirs pre-created
  0777 under `/sandbox` (manifest `/etc/codebox/sandbox-state-dirs`,
  matching `HARNESS_STATE_DIRS`), `claude` and omp natives relocated
  under `/usr/local` (Landlock needs `/home` ungranted), pinned by
  manifest-list digest in `config.ts`.

Install runbook (prerequisites, install order, fresh-namespace walk-through): [`deployment.md`](deployment.md).
Keycloak realm and clients: [`keycloak-configuration.md`](keycloak-configuration.md).

## Relation to ccbox

`guimou/ccbox` is owned by the same author and adapted for this project:
the images stay usable from the workstation launchers and gain
arbitrary-uid friendliness for OpenShell (#68: pre-created 0777 state
dirs under `/sandbox`, binaries and natives relocated under
`/usr/local`, a `profile.d` script restoring the env exec sessions
drop). It is only a base/example image; a later project-owned catalog
will replace it, so the recipe is kept portable. Its per-harness
firewall domain lists are the egress baseline per harness. Egress control moves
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
