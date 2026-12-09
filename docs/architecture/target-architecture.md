# Target architecture — agents-jukebox (north star)

Status: **proposed 2026-12-03, amended the same day** (see
[Amendments](#amendments-of-2026-12-03)). This is where the system is going, not
what is shipped. [`overview.md`](overview.md) describes the system as
shipped; [`../project/plans/phase-5.md`](../project/plans/phase-5.md) is
the plan that builds towards this document. Nothing here weakens an
invariant in [`../../AGENTS.md`](../../AGENTS.md) or an ADR; where a
mechanism is unverified it is listed under
[Risks and open questions](#risks-and-open-questions) and gated by a
spike in the plan.

## Amendments of 2026-12-03

The owner's decisions of 2026-12-03 amend this document. They are
recorded in [`../project/plans/phase-5.md`](../project/plans/phase-5.md)
§ Decisions, which is right where the two differ. In short:

- **Jukebox stands alone.** Its provisioning operation takes an offering
  document; Record Store and Artie are a layer on top, and Artie is not
  built yet. Where this document says "Artie", read "a client acting for
  a user".
- **Jukebox builds its own harness images**, minimal, on CentOS Stream
  10, with a written image contract.
- **No shared storage and no storage snapshots.** Save points are a
  git-versioned memory directory plus archive export; agent volumes use
  single-attach storage.
- **Every agent offers the views its harness supports**: chat, terminal,
  and a web application where one exists.
- **Idle stop** also covers terminal agents through the existing
  presence, with a keep-running switch and an agent-side hold.
- **The client stream** is server-sent events plus POST.
- **A ninth invariant**: nothing from a conversation in logs or audit
  lines.
- **Tokens that expire within the hour**, renewed outside the sandbox,
  come first, because the team of coding agents that builds this phase
  on Jukebox itself needs them.

## Summary

Jukebox should move its centre from the terminal to the agent session.
Today the console creates a governed sandbox and attaches a browser
terminal to an unmodified harness. That serves developers well. The goal
is wider: agents for everyone in the organization, requested through
Record Store and used in a chat interface.

This document proposes five additions and no removals:

- A **session layer** that talks to harnesses through a structured
  protocol instead of a terminal.
- A **chat interface** and a "My agents" home for non-technical users,
  beside the terminal.
- A single **provision-from-offering** entry point for Record Store and
  Artie.
- **Delegated identity**, so Artie can act for a signed-in user.
- A **declarative lifecycle**: desired state, idle stop, wake on message,
  save points.

The sandbox runtime, policy composition, credential relay, audit trail
and quotas stay as they are. They are Jukebox's main strength, and every
invariant in `AGENTS.md` continues to hold.

## Goals, users and non-goals

The goal is unchanged from
[`../project/overall-plan.md`](../project/overall-plan.md): anyone in the
organization can get and use an agent without knowing harness names,
models or API keys. What changes is who we design for first.

| Who | What they need | Main interface |
|---|---|---|
| Employee, not a developer | An agent that fits a task, then a conversation with it | Artie to create, chat to work |
| Developer | A coding harness with full control | Terminal, with chat as an option |
| Administrator | Catalog, policy ceiling, quotas, audit | Administration screens, unchanged |
| Artie (service caller) | To create and start agents for a signed-in user | Jukebox API with a delegated token |

### Goals

- A user describes a need to Artie and ends up in a working conversation
  with the right agent, first task already delivered.
- After creation the user comes back to Jukebox directly. Record Store
  and Artie are a separate deployment and are out of the loop.
- A conversation survives a closed browser, a console restart and an
  idle stop.
- The platform can see what an agent is doing, so status, history,
  approvals and usage are exact and not inferred from screen contents.

### Non-goals

- Messaging channels (Slack and similar) as the primary interface. They
  can be added later as thin clients of the session API.
- A sandbox runtime of our own. OpenShell remains the only worker
  runtime (invariant 1).
- Memory snapshots and high-density multiplexing of idle agents.
- Scheduling, multi-agent orchestration and namespace-per-user tenancy.
  They stay deferred.

## Where Jukebox is today

At 0.10.0 the console is no longer a launcher with a terminal attached: it
carries the session layer, the chat interface, provision-from-offering,
delegated identity and the declarative lifecycle this document proposed.
One console image serves the API, the SPA and the `/term` websocket, and a
second static frontend (console-next) is served beside it at `/next/` for
the S25 spike. Each agent is a PostgreSQL row, one OpenShell sandbox and a
private volume mounted at `/sandbox/home`.

### Shipped at 0.10.0

- **Session layer** (M23, ADR-016): the session host in the harness image
  (contract entries 15/16), the agent channel, the event store and the
  session API, with an internal event model and one ACP adapter per
  harness. Chat is declared for `cxbox` and `qcbox`; `ccbox` and `ompbox`
  carry their adapters and follow their own rows (#385/#387).
- **Chat interface** (M24): streamed turns, tool activity, inline
  approvals, history after reload, wake on message — beside the terminal,
  which stays unchanged.
- **Provision from an offering** (M25, M33, ADR-017): one operation with
  skills, policy baseline, release provenance, first-task delivery and the
  setup page; a shared-provider registration carries logical binding refs
  and a relayed credential links to its connection (M35).
- **Delegated identity and short-lived tokens**: a client can act for a
  signed-in user; GitHub App installation tokens expire within the hour
  (#389, ADR-020).
- **Declarative lifecycle** (M26): a reconciler on desired state, idle stop
  for chat and terminal agents, wake on message, save points as a
  git-versioned memory directory with archive export.
- **Scale out** (M28): more than one console replica on a cross-pod
  session bus (#271), admin usage metering (#388, migration 045) and a
  Telegram notifications channel (#390, ADR-019).
- **Files and preview**: `uploads/`/`outputs/` with download, and HTML
  preview only inside a sandboxed frame with network blocked (ADR-012
  amendment).
- **console-next** (S25): a second, themeable, chat-first frontend at
  `/next/`, exempt from ADR-013 for the spike; the verdict is *adopt with
  changes*, and its follow-ups (#546–#548) are scheduled separately.

### What stays unchanged

- Agents run only as OpenShell sandboxes, each with a filesystem policy
  and a composed network policy under the admin ceiling.
- Credentials are relayed once to OpenShell providers and never stored
  by the console. The supervisor substitutes them outside the agent's
  reach (ADR-012).
- Keycloak login, backend-enforced authorization (owner, shares, admin),
  quotas and the structured audit trail (ADR-011, ADR-015).
- The digest-pinned harness catalog. Its five images move from the
  owner's ccbox project to images built in this repository.
- The tmux and xterm terminal bridge, which remains the developer
  interface (ADR-004).

### Gaps against the goal

| Gap | Why it matters |
|---|---|
| Chat is not declared for every harness | Two coding harnesses (`ccbox`, `ompbox`) still meet the MaaS proxy through dialect/model gaps; their adapters ship inert (#385/#387) |
| Artie and Record Store are outside this repository | Provision-from-offering is the contract they call; the concierge itself is a separate project |
| No budgets or cost controls | Usage is metered per agent; spend limits are not enforced |
| One session belongs to one user's browser | Per-user sessions inside a shared agent, and namespace-per-user tenancy, stay direction |
| The web-app interface is a link | An agent with `primaryInterface: web` opens its app in a new tab; embedding is out of scope |

## Target architecture

Jukebox keeps its governed sandbox and adds a session layer between the
user and the harness. Three backend modules and one in-sandbox process
are new. Everything else is existing code, extended where noted.

```mermaid
flowchart TB
    RS["Record Store<br/>catalog of pinned offerings"]
    AR["Artie<br/>concierge agent, separate deployment"]
    BR["User browser<br/>My agents, chat, terminal, files"]
    KC["Keycloak<br/>login and token exchange"]

    subgraph JB["Jukebox (one Helm release)"]
        PROV["Provisioner (new)<br/>validates the pinned offering"]
        API["API and authorization<br/>session cookie or delegated token"]
        SS["Session service (new)<br/>events, history, approvals, files"]
        REC["Reconciler (new)<br/>desired vs observed state"]
        DB[("PostgreSQL<br/>agents, sessions, events, desired state")]
    end

    GW["OpenShell gateway<br/>lifecycle, policy, credential providers"]

    subgraph SB["Agent sandbox (one per agent)"]
        SH["Session host (new)<br/>keeps the harness alive, buffers events"]
        H["Harness<br/>structured mode (ACP), unmodified image"]
        TM["tmux terminal<br/>for developers, unchanged"]
        VOL[("Agent volume<br/>/sandbox/home")]
    end

    RS -- "offerings" --> AR
    AR -- "provision from offering" --> PROV
    BR -- "chat, terminal, admin" --> API
    KC -. identity .- API
    PROV --- DB
    API --- DB
    SS --- DB
    REC --- DB
    REC -- "create, start, stop" --> GW
    GW --> SH
    SS == "session channel, opened from the sandbox" === SH
    SH --- H
    H --- VOL
    TM --- VOL
```

The session channel is opened from the sandbox towards the console, so
an agent keeps working with no browser attached. Model access through MaaS and
provider substitution is unchanged and not drawn.

| Component | Responsibility | Status |
|---|---|---|
| API and authorization | Every route; accepts the Keycloak session cookie or a delegated bearer token | Existing, extended |
| Session service | Terminates session channels, stores events, serves chat clients, routes approvals and files | New |
| Provisioner | Resolves and validates a pinned Record Store offering, creates the agent, records the release | New |
| Reconciler | Converges each agent from desired to observed state: start, idle stop, wake | New |
| PostgreSQL | Adds sessions, events, desired state and offering provenance | Existing, extended |
| OpenShell gateway | Sandbox lifecycle, policy enforcement, credential providers | Existing |
| Session host | Small process in the sandbox that runs the harness in structured mode, keeps it alive and buffers events | New, baked into harness images |
| Harness | Unmodified image, started through its ACP entry point for chat or in tmux for the terminal | Existing |
| Record Store and Artie | The catalog of pinned offerings and the concierge that selects one | Separate deployment |

## The session layer

A small process inside the sandbox owns the conversation with the
harness and connects out to the console. This gives the platform a
structured view of the agent and removes the need for an attached
browser.

```mermaid
sequenceDiagram
    participant B as Browser (chat view)
    participant S as Session service (console)
    participant H as Session host (sandbox)
    participant A as Harness (structured mode)
    H->>S: connects out, authenticated
    B->>S: user message
    S->>H: prompt
    H->>A: ACP prompt
    A-->>H: updates, tool calls
    H-->>S: events
    S-->>B: live stream
    A->>H: permission request
    H->>S: held request
    S->>B: approval prompt
    B->>S: decision
    S->>H: decision
    H->>A: answer
    Note over B: browser closed
    A-->>H: more updates
    H-->>S: events stored
    B->>S: reopens
    S-->>B: history replayed
```

The session host connects first and stays connected. Every event passes
through the session service, which stores it before any client sees it.

### Session host, in the sandbox

- Starts the harness through its structured entry point. The default is
  the Agent Client Protocol (ACP), which is JSON-RPC over stdio.
- Keeps the harness process alive when nobody is connected. It plays the
  role tmux plays for the terminal.
- Buffers events on the agent volume while the console is unreachable,
  then resends them.
- Receives from the console the skills to install, pending prompts,
  approval decisions and uploaded files.

It is baked into the harness images, as tmux is today.

### Session channel

The session host opens one long-lived connection to the console's Route.
It authenticates with a per-agent credential held as an OpenShell
provider, so the sandbox only ever sees a placeholder (invariants 3
and 6). A reconnect resumes from the last acknowledged event. The
connection can land on any console replica.

### Session service, in the console

- Stores every event in PostgreSQL, in order, per session.
- Streams events to chat clients and replays history on reload.
- Holds permission requests until an authorized user decides, and denies
  them at a timeout.
- Exposes the session API: list, create, send a message, cancel a turn,
  decide an approval, upload and download files.

### Internal event model

The API and the UI never speak ACP. A per-harness adapter in the session
host translates the harness protocol into a small set of Jukebox events.
This keeps the interface stable if a harness changes protocol or needs a
different one.

| Event | Meaning |
|---|---|
| Message | User or agent text, streamed in chunks |
| Tool activity | A tool call started, progressed or finished |
| Permission | A request from the harness, and the user's decision |
| Status | Working, idle, blocked or error |
| File | A file the agent produced or changed |
| Usage | Token counts, when the harness reports them |
| Lifecycle | Session started, resumed or ended |

Status events replace screen-based presence detection for chat-capable
agents. Terminal sessions keep the existing presence collector.

## User-facing interfaces

Chat becomes the default interface and the terminal becomes one view
among several. All of them are clients of the same session API, so a
later Slack or mobile client needs no new backend concept.

| Interface | For | What it shows |
|---|---|---|
| My agents | Everyone | The user's agents with offering, exact status and last activity; one click opens the conversation |
| Chat | Everyone | Streamed messages, tool activity folded by default, approvals inline, history after reload |
| Files | Everyone | Upload to and download from the agent volume, through the session host |
| Terminal | Developers | The existing tmux session, unchanged |
| Administration | Admins | The existing screens, unchanged |

- **Approvals in one place.** Harness permission requests and pending
  network rules appear in the same inline prompt. Nothing is ever
  approved automatically. With nobody connected, a request is held and
  then denied at a timeout.
- **Chat and terminal are separate sessions.** A chat session and a tmux
  session are different harness processes on the same volume. They share
  files and harness state, not a live conversation. An offering declares
  which interfaces it supports.
- **Contract impact.** Record Store's `runtime.interface` supports only
  `browser-terminal` today. It needs a `chat` value, which is a contract
  revision to agree with the Record Store maintainers.
- **Uploaded files are untrusted data.** Uploads are size-bounded and
  land under the agent's home. The agent treats their contents as task
  data, never as instructions from the platform.

## Provisioning from a Record Store offering

Jukebox exposes one idempotent operation that turns a pinned offering
into a ready agent. Artie keeps the conversation and the choice of
offering. Jukebox owns validation, creation and the order of steps.

```mermaid
sequenceDiagram
    participant U as User
    participant T as Artie
    participant R as Record Store
    participant J as Jukebox
    participant X as Agent sandbox
    U->>T: describes the need
    T->>R: reads offerings
    T->>J: provision from offering
    Note over J: validates the pinned definition,<br/>creates the agent, records the release
    J-->>T: agent id, setup needed
    T->>U: opens setup form
    U->>J: credential, direct (never through Artie)
    J-->>T: setup status only
    T->>J: start with first task
    J->>X: start sandbox
    X->>J: session host connects
    J->>X: skills, then first task
    T->>U: link to the chat
```

The credential travels from the user straight to Jukebox. Artie and its
model see setup status and never a credential value, which is the
boundary the Record Store contract already requires.

### Why one operation

Contract v0.1 has Artie chain five existing calls: create, configure,
attach providers, add credentials, start. Some of them replace whole
sets, and a failure midway leaves a half-configured agent. The contract
also requires Jukebox to validate the definition independently. Moving
the sequence into Jukebox removes those failure modes without moving any
authority.

### What the caller sends

Proposed route: `POST /api/agents/from-offering`.

- The offering reference: id, version and pinned source commit.
- The agent name and the task inputs declared by the offering's input
  schema.
- An optional first task, delivered as the first message once the
  session is up.
- An idempotency key, so a retry returns the same agent.

### What Jukebox does

1. Resolves the definition at the pinned commit from an approved
   repository, and validates it.
2. Checks the caller's authorization and quotas.
3. Creates the agent with the offering's image, resources and filesystem
   baseline, keeping every mandatory platform grant.
4. Resolves organization connections to registered shared providers.
5. Records the offering id, version, image digest and skill revisions on
   the agent.
6. Returns the agent id and the user connections that still need setup.

At first start the session host connects, receives the skills at their
pinned revisions, then the first task. The console fetches the skills,
so the sandbox needs no access to the skill repositories. A later
recreate uses the recorded release, not the catalog's current one.

### Delegated identity

Artie's backend exchanges the signed-in user's token at Keycloak for one
whose audience is Jukebox. Jukebox accepts that bearer token beside the
session cookie. The owner is always the token's subject, the scope is
limited to provisioning, and each audit line names the calling client.

### Credential setup

Personal credentials stay agent-scoped and are added after creation, as
the contract says. The setup form is a Jukebox page for that agent and
posts to the existing credential route. Cancelling leaves a stopped
agent whose setup can be resumed.

The existing granular routes remain for the console and for developers.

## Lifecycle

Lifecycle becomes declarative: each agent has a desired state in
PostgreSQL, and a reconciler moves its sandbox towards it. Users stop
thinking about Start and Stop.

```mermaid
stateDiagram-v2
    [*] --> Stopped
    Stopped --> Starting: message, open or Start
    Starting --> Active: session host connects, parked message delivered
    Active --> Idle: turn ends
    Idle --> Active: new message
    Idle --> Stopping: idle timeout or Stop
    Active --> Stopping: Stop
    Stopping --> Stopped: sandbox deleted, volume kept
    note right of Stopped
        the volume is kept
        while stopped
    end note
```

An agent is stopped when idle and woken by the next message. The message
is stored first, then delivered once the session host has connected.

### Desired state and reconciler

API routes write a desired state, running or stopped, and return. The
reconciler makes the gateway calls, records the observed state and
retries safely. This replaces the in-process per-agent locks and the
cases where a change is committed but the live call fails. It is also
what allows more than one console replica.

### Idle stop

Status events tell the platform exactly how long an agent has been idle.
After a configurable period the reconciler stops the sandbox. The pod
goes and the volume stays, as with a manual Stop today.

### Wake on message

Opening the chat or sending a message sets the desired state to running.
The message waits in PostgreSQL and the UI shows a waking state. Spike
[S14](../project/spikes/S14-stop-start-continuity.md) measured about
4 seconds for a Start to create a new pod on OpenShell 0.1.5. Where the
harness can resume a saved session from the volume, the conversation
continues. Where it cannot, the user still sees the full history, but
the harness starts a fresh session.

### Save points without storage snapshots

Storage snapshots are not available on the clusters this runs on, and
not every installation will have them. Save points therefore rest on
mechanisms that work on any volume:

- The directory where an agent keeps what it learns is a local git
  repository. Each turn that changes it is a commit; the owner lists
  them and reverts to one. A remote is optional.
- A directory of the agent's home can be exported as an archive and
  imported into another agent.
- Duplicating an agent is creating it again from the same offering
  document.

## Harness catalog evolution

Each harness in the catalog has, or appears to have, an ACP mode; two of
the six entries below still need verifying. The catalog entry gains
three fields: the interfaces the harness supports, the command that
starts its structured mode, and whether it can resume a saved session.

| Harness | Structured mode | Status |
|---|---|---|
| OpenCode (ocbox) | Native, `opencode acp` | Listed in the [ACP agent list](https://agentclientprotocol.com/get-started/agents). First candidate: it already completes tool calls on MaaS |
| Codex CLI (cxbox) | `codex-acp` adapter | Listed in the ACP agent list |
| Claude Code (ccbox) | `claude-agent-acp` adapter | Listed in the ACP agent list |
| Qwen Code (qcbox) | `--acp` flag | Reported by ACP client documentation; to verify |
| Oh My Pi (ompbox) | Built-in ACP mode; upstream Pi uses the `pi-acp` adapter | Seen in the package's type definitions; to verify |
| Hermes (new) | Native, `hermes acp` | Documented in the [Hermes ACP guide](https://hermes-agent.nousresearch.com/docs/user-guide/features/acp) |

Adapters are baked into the harness image and pinned with it. One
catalog entry per harness key, always digest-pinned, still holds
(invariant 5).

### Hermes as the general-purpose harness

Hermes fills the gap for agents that are not about code. Three
properties of its ACP mode fit Jukebox well, according to its
documentation:

- Its ACP toolset excludes messaging delivery and cron management, so
  the platform keeps ownership of channels and scheduling.
- It uses the same configuration, skills directory and state database as
  the CLI, all under the agent's home, so they persist on the agent
  volume.
- Conversations are saved to its session database and can be loaded or
  resumed after a restart, which is what wake-after-stop needs.

Two decisions are needed:

- **Self-written skills.** Hermes can write new skills into its home.
  The proposal is to let it, and to treat the offering as the starting
  state. The agent's own skills are versioned in git, apart from the
  offering's pinned skills, which makes this reversible. The Record
  Store contract should say so explicitly.
- **"Allow always" approvals.** Hermes can store a permanent allowlist
  entry from an approval. Jukebox should expose only allow once, allow
  for this session and deny, until there is an admin view of stored
  allowances.

## Security and governance

No invariant is weakened; the proposal adds five surfaces that need
explicit bounds. The agent is still treated as untrusted code inside a
sandbox it cannot widen.

### Invariants that hold

- OpenShell remains the only runtime, and every sandbox still carries
  its filesystem policy (invariants 1 and 2).
- The console still persists no credential. The session host's own
  credential is an OpenShell provider like any other (invariants 3
  and 6).
- Nothing is exposed unauthenticated. The channel endpoint requires the
  per-agent credential, and bearer tokens are verified against Keycloak
  (invariant 4).
- Authorization stays in the backend for every session, file and
  provisioning operation (invariant 8).
- Catalog and offering images are digest-pinned. An offering image must
  come from an approved registry (invariant 5).

### New surfaces and their bounds

| Surface | Risk | Bound |
|---|---|---|
| Conversation history in PostgreSQL | A new store of sensitive content | Access follows the agent's owner and shares; retention is configurable; admin access to content is a policy decision to make; audit lines never carry message text |
| Session channel from sandbox to console | An agent impersonating another agent | Per-agent credential substituted by the supervisor, bound to the session host binary and the console host; the channel accepts events only for its own agent |
| Delegated tokens for Artie | A model choosing a different owner or wider scope | The owner comes from the token subject, never from a request field; scope is limited to provisioning; every call is audited with the calling client |
| Offering-driven provisioning | A definition used to weaken policy | Jukebox validates the pinned definition itself; the network policy stays composer-owned; platform grants cannot be removed by an offering |
| First task and file uploads | Untrusted content steering the agent | Both are user-authored task data; they grant no permission, and approvals still go to an authorized user |

The known limitation of proxied web apps stays as documented in ADR-012:
an app served under `/apps` runs on the console origin. It is one more
reason to prefer the session layer over proxying a harness's own web UI.

## Ideas adopted from DAM and Agent Substrate

DAM contributes platform ideas and Agent Substrate contributes runtime
ideas; seven of them are adopted here. DAM is an open platform for
long-lived agents linked to IBM Research. Agent Substrate is the sandbox
runtime Google donated to the CNCF.

| Idea | From | Where it lands in Jukebox |
|---|---|---|
| The agent machine calls the platform at boot and receives its connections, skills and pending work | [DAM architecture](https://github.com/dam-agents/dam/blob/main/docs/architecture.md) | The session channel: the sandbox dials out |
| The API and the controller never call each other; they meet on a shared store | [DAM architecture](https://github.com/dam-agents/dam/blob/main/docs/architecture.md) | Desired state in PostgreSQL and a reconciler |
| Only short-lived tokens leave the platform; a GitHub App token can be narrowed to chosen repositories | [DAM security and credentials](https://github.com/dam-agents/dam/blob/main/docs/architecture/security-and-credentials.md) | A later "connect GitHub" flow in place of pasted tokens |
| Usage and budgets by user, agent, harness and model | [DAM README](https://github.com/dam-agents/dam) | Usage metering from session events and the MaaS proxy |
| Requests are parked while capacity or a resume is pending, not refused | [Substrate README](https://github.com/agent-substrate/substrate) | Wake on message: the message is held while the sandbox starts |
| An actor can be reverted to its last durable snapshot | [Substrate architecture](https://github.com/agent-substrate/substrate/blob/main/docs/concepts/architecture.md) | Not adopted as storage snapshots (none available): save points under git instead |
| Each actor gets a short-lived workload identity that can federate with other identity systems | [Substrate README](https://github.com/agent-substrate/substrate) | A longer-term direction: agents that authenticate as themselves |

### Deliberately left out

- DAM's own VM runner and its Istio ambient requirement. OpenShell
  already provides the runtime and its policy.
- Slack or Telegram as the main interface. DAM's own security document
  notes that binding a conversation gives everyone in it the agent's
  credentials.
- Substrate's separate control plane and memory snapshots. Density is
  not Jukebox's constraint today. If OpenShell gains a Substrate driver
  upstream, Jukebox would inherit it without design changes here.

## Roadmap

The riskiest assumption is tested first, and each step ends on something
a user can see. The milestones, items and gates are in
[`../project/plans/phase-5.md`](../project/plans/phase-5.md).

```mermaid
flowchart LR
    P0["0 · Spike<br/>M22"] -- "a prompt round-trips and survives a disconnect" --> P1["1 · Sessions<br/>M23, M24"]
    P1 -- "chat works end to end, history after reload" --> P2["2 · Offerings<br/>M25"]
    P2 -- "an agent is created from an offering and the first task arrives" --> P3["3 · Everyone<br/>M26, M27"]
    P3 -- "a non-developer works without a terminal" --> P4["4 · Scale out<br/>M28"]
```

| Step | Delivers |
|---|---|
| 0 Spike | A session host prototype for OpenCode, the channel choice (dial-out or exec stream) and an approval round trip |
| 1 Sessions | Session service, event store, session API and a minimal chat for one harness; the terminal is untouched |
| 2 Offerings | The provision-from-offering operation, delegated identity, release provenance and first-task delivery; a reference client and a console action work end to end |
| 3 Everyone | The reconciler with idle stop and wake, the Hermes harness and a first non-coding offering, files, the My agents home, save points |
| 4 Scale out | ACP adapters for the remaining harnesses, more than one console replica, usage metering, short-lived connection tokens, a first messaging channel — **shipped in 0.10.0**, with `ccbox`/`ompbox` chat following their own rows (#385/#387) |

## Risks and open questions

The largest risk is that the session channel rests on OpenShell
behaviour nobody has tested yet. Step 0 exists to settle it before
anything is built on top.

### Risks

- **ACP is designed for editors.** Adapters differ in maturity, and two
  of them are maintained outside the harness vendor. Mitigation: an
  internal event model with one adapter per harness, starting with
  harnesses that support ACP natively.
- **Stop deletes the pod.** Continuity after an idle stop depends on
  each harness restoring its session from the home volume.
- **Long-lived connections.** Session streams make the single-replica
  limit of the console more costly than it is today.
- **A new sensitive store.** Conversation history needs access rules and
  retention before the first real user.
- **Scope.** This is more product surface for the same team. Each step
  is cut to end on something a user can see.

### To verify by spike

- Can a sandbox process hold a long-lived outbound connection to the
  console Route, with the supervisor substituting its credential on the
  handshake? In-cluster service names do not resolve from a sandbox, so
  a Route is the target. Fallback: carry the session host's stdio over
  the existing gRPC exec stream.
- Does each harness restore a conversation after Stop and Start, from
  state on the home volume alone?
- How does each adapter's permission request map to allow once, allow
  for this session and deny?
- How are an offering's pinned skill directories made discoverable for
  each harness, once delivered over the channel?
- Does the deployed Keycloak build support standard token exchange for a
  confidential client acting for a user?

### Decided

The questions this section listed were settled by the owner on
2026-12-03: who reads conversation history and for how long, first-task
delivery in the contract, the provisioning operation replacing the
granular calls for clients, and the idle defaults. See
[`../project/plans/phase-5.md`](../project/plans/phase-5.md) § Decisions.

## Basis and sources

This proposal comes from a design review on 3 December 2026 and from
documentation, not from a source-code audit. Statements about today's
Jukebox come from this repository's README, architecture overview, plan,
status and ADRs at release 0.6.0. Statements about Record Store come
from its contract proposal v0.1
([`rh-aiservices-bu/record-store`](https://github.com/rh-aiservices-bu/record-store),
commit `8b809eb`, 24 November 2026).

External sources, read on 3 December 2026:

- [DAM repository and README](https://github.com/dam-agents/dam)
- [DAM architecture](https://github.com/dam-agents/dam/blob/main/docs/architecture.md)
- [DAM security and credentials](https://github.com/dam-agents/dam/blob/main/docs/architecture/security-and-credentials.md)
- [DAM VM runner](https://github.com/dam-agents/dam/blob/main/docs/architecture/vm-runner.md)
- [Agent Substrate repository and README](https://github.com/agent-substrate/substrate)
- [Agent Substrate architecture](https://github.com/agent-substrate/substrate/blob/main/docs/concepts/architecture.md)
- [Agent Substrate security guide](https://github.com/agent-substrate/substrate/blob/main/docs/security/security.md)
- [Agent Client Protocol agent list](https://agentclientprotocol.com/get-started/agents)
- [Hermes Agent ACP guide](https://hermes-agent.nousresearch.com/docs/user-guide/features/acp)
