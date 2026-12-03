# Phase 5 plan — Agent session platform

Status: **proposed 2026-12-03 — mirrored to GitHub the same day, not yet
revised with the owner.** Milestones M22 to M28 and one issue per item
exist; nothing here is approved for execution. Every issue carries a
spec comment in the work-item format, with open questions, and none has
a `pipeline/*` label: `plan-milestone` settles the open questions and
the pipeline with the owner, milestone by milestone, before work starts.
A change to scope is made here first, then in the issues.

Numbering: M21 was already taken by *Policy advisor delivery &
credential guards* when this plan was mirrored, so Phase 5 starts at
M22. The first revision of this file numbered the same milestones M21 to
M27 and their items 21.x to 27.x; add one to read an older reference.

| Milestone | Item and issue |
|---|---|
| M22 | 22.1 #345, 22.2 #346, 22.3 #347, 22.4 #348, 22.5 #349, 22.6 #350 |
| M23 | 23.1 #351, 23.2 #352, 23.3 #353, 23.4 #354, 23.5 #355, 23.6 #356, 23.7 #357, 23.8 #358 |
| M24 | 24.1 #359, 24.2 #360, 24.3 #361, 24.4 #362, 24.5 #363 |
| M25 | 25.1 #364, 25.2 #365, 25.3 #366, 25.4 #367, 25.5 #368, 25.6 #369, 25.7 #370, 25.8 #371 |
| M26 | 26.1 #372, 26.2 #373, 26.3 #374, 26.4 #375, 26.5 #376, 26.6 #377 |
| M27 | 27.1 #378, 27.2 #379, 27.3 #380, 27.4 #381, 27.5 #382, 27.6 #383 |
| M28 | 28.1a #384, 28.1b #385, 28.1c #386, 28.1d #387, 28.2 #271, 28.3 #388, 28.4 #389, 28.5 #390, 28.6 #391 |

Item 28.1 is four issues, one per harness (28.1a Codex, 28.1b Claude
Code, 28.1c Qwen Code, 28.1d Oh My Pi). Item 28.2 is the existing
tracker #271, moved into M28 with its body unchanged.

Read with:
[`../../architecture/target-architecture.md`](../../architecture/target-architecture.md)
(the north star this phase builds towards),
[`../overall-plan.md`](../overall-plan.md) (where this phase sits),
[`../lessons.md`](../lessons.md) (verified facts every item relies on),
[`../../architecture/overview.md`](../../architecture/overview.md) (the
system as shipped), ADR-004 (terminal bridge), ADR-009 (gateway
contract), ADR-010 to ADR-012 and ADR-015 (the decisions this phase
extends), spike [S14](../spikes/S14-stop-start-continuity.md) (Stop
deletes the pod), and the Record Store contract proposal v0.1
([`rh-aiservices-bu/record-store`](https://github.com/rh-aiservices-bu/record-store)).

## Goal

A person in the organization describes a need to Artie, the Record Store
concierge. Artie selects a pinned offering and asks Jukebox to provision
it. The person completes any credential setup on a Jukebox page and
lands in a chat with the agent, with the first task already delivered.
They can close the browser and come back later to the full history. An
idle agent is stopped without anyone asking, and the next message wakes
it. Developers keep the terminal. Administrators keep the catalog, the
policy ceiling, quotas and audit, and gain history retention and idle
settings.

## What changes versus Phase 4

| Phase 4 shape (0.6.0) | Phase 5 shape |
|---|---|
| The terminal is the only conversation interface | Chat is the default interface; the terminal is one view for developers |
| The backend execs into the sandbox; the harness lives in tmux | A session host in the sandbox owns the harness and connects out to the console |
| Presence inferred from OSC frames and screen manifests | Exact status from session events; the presence collector stays for terminal sessions |
| No conversation history in the console | Session events stored in PostgreSQL, replayed to any client |
| `POST /api/agents` with name, description, harness and storage | Plus `POST /api/agents/from-offering`: pinned image, skills, policy baseline, recorded release |
| Browser session cookie only | Plus delegated bearer tokens for Artie, on an allow-list of routes |
| Imperative lifecycle under in-process locks; one replica | Desired state and a reconciler with database leases |
| Manual Stop and Start | Idle stop and wake on message; volume snapshots |
| Five coding harnesses | Plus Hermes as a general-purpose harness |

## Decisions needed before execution

Each one changes scope. A proposal is given so that the plan is concrete;
the owner's answer replaces it.

| # | Decision | Proposal | Gates |
|---|---|---|---|
| D1 | Who may read conversation history, and how long is it kept? | Owner and shared principals read content; administrators see metadata only; retention configurable per deployment | 23.1, 24.4 |
| D2 | Session host language, packaging and home | A new workspace `apps/session-host`, TypeScript sharing the event types of `packages/shared`, built as one executable and baked into the ccbox images | 22.5, 23.2 |
| D3 | Hermes harness key, and may a Hermes agent keep skills it writes for itself? | A sixth key (name to choose); yes, the offering is the starting state and snapshots make it reversible | 22.6, 27.1 |
| D4 | Do `chat` as an interface and first-task delivery enter the Record Store contract? | Yes, in contract v0.2 | 22.6, 25.6 |
| D5 | Does provision-from-offering replace Artie's five-call flow or sit beside it? | It replaces it for Artie; the granular routes stay for the console and developers | 22.6, 25.4, 25.7 |
| D6 | Idle stop defaults | On for chat-capable agents, off for terminal-only agents until idleness can be proven for them | 26.3 |
| D7 | Client stream transport | Server-sent events for server to client and plain POST for client to server, under the normal gate; no new raw upgrade for browsers | 22.5, 23.5 |
| D8 | A ninth invariant: conversation content never appears in logs or audit lines | Accept | 23.8 |
| D9 | Release points | 0.7.0 after M24, 0.8.0 after M25, 0.9.0 after M27 | 24.5, 25.8, 27.6 |

## Milestones

Numbering continues after M21 (see Status). Each milestone is one
shippable increment with a milestone branch and one PR into `dev`, sized
to the profile's 3–8 issues (M28 has nine, because item 28.1 is one issue
per harness). An item's bracketed tags name the hard triggers from
`docs/development/agent-profile.md` that `plan-milestone` should apply
strictly. "Real gateway" means the dev cluster's OpenShell gateway,
never a mock only, and every live row starts with the egress preflight
(`AGENTS.md`). New spike records continue from S17, new ADRs from
ADR-015, new migrations from `018`. These numbers are the next free ones
on 2026-12-03, not reservations: take the next free number when the work
starts, since M21 or a fix may use one first.

### M22 — Session spikes and decisions

Goal: settle every unverified mechanism the session layer rests on
before product code is written. Nothing ships to users.

Gate: a prompt round-trips through a prototype session host and survives
a client disconnect, and each spike has a written verdict.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 22.1 | **Spike S18 — session channel transport.** Record `docs/project/spikes/S18-session-channel.md`. From an ocbox sandbox on OpenShell 0.1.11: (a) hold an outbound WebSocket to the console Route for an hour through the supervisor proxy, with heartbeats, and record the Route's idle behaviour and the certificate trust question (the egress proxy trusts public roots only, and in-cluster `*.svc` names do not resolve — `lessons.md`, S11); (b) put a channel credential in an OpenShell provider with `auth_style: bearer`, an endpoint naming the console host and the channel path, and the prototype's own executable as the binary, then observe whether the handshake's `Authorization` header is substituted (a node script connects as the `node` executable — `lessons.md` § ccbox images); (c) the deny matrix: wrong binary, wrong path, wrong host; (d) the fallback: the same frames over the gRPC interactive exec stream without a TTY, including what happens to the in-sandbox process when the backend disconnects. Bulk data stays off the exec stream (#36). | A verdict of dial-out, exec or hybrid, with the exact profile YAML, policy rule and commands that worked. | Live spike. Gates 23.3, 23.4, 27.2. |
| 22.2 | **Spike S19 — ACP through a prototype session host.** Record `S19-acp-session-host.md`. In an ocbox sandbox with the MaaS provider, drive `opencode acp` from a throwaway client: initialize, new session, a prompt whose turn includes a tool call, a permission request answered once with allow and once with deny, a cancel mid-turn. Capture the message shapes and map them to the event model of the target architecture. Kill and restart the harness in the same pod and load the session; then Stop and Start the agent (new pod, same `HOME`) and load it again. Record where OpenCode discovers skills. | An event-mapping table, a resume verdict for both cases, and the list of ACP client capabilities the session host must implement. | Live spike. Gates 23.2, 23.6, 25.5, 26.5. |
| 22.3 | **Spike S20 — delegated identity.** Record `S20-delegated-identity.md`. On the dev realm (RHBK 26): a confidential client for Artie and a standard token exchange of a user's access token for the audience `agents-jukebox-api`. Record the resulting claims (`sub`, `groups` as full paths per #196, `azp`, `aud`, lifetime), the realm changes for `infra/dev-install/keycloak/realm-agents-jukebox.json`, and whether the build supports it without preview features. Record the fallback: an audience mapper on Artie's own login client. | A verdict and the realm diff; a transcript with every token redacted. | Live spike. Gates 25.1. |
| 22.4 | **Spike S21 — volume snapshots.** Record `S21-volume-snapshots.md`. On `ocs-external-storagecluster-cephfs`: is there a `VolumeSnapshotClass`; snapshot a Bound RWX agent volume while its agent is stopped; restore into a new claim that passes the console PVC guard (#256) and carries the admission labels; timing, storage-quota accounting and the RBAC verbs the console ServiceAccount would need. | A verdict with the manifests that worked. | Live spike. Gates 27.4. |
| 22.5 | **ADR-016 — session layer.** Written after S18 and S19: the session host, the channel transport and its credential, the internal event model, the client stream transport (D7), the session host's language and packaging (D2), and the relation to ADR-004, which it complements and does not supersede. | ADR merged with status `decided`; `overview.md` untouched until code lands. | Docs gate. |
| 22.6 | **Record Store contract v0.2 proposal** *(cross-repository: `rh-aiservices-bu/record-store`)*. Propose `chat` as a `runtime.interface` value, an optional first task, provision-from-offering as the supported integration with its response and error shapes, the Hermes harness key, and the rule for self-written skills (D3, D4, D5). | The proposal is merged, or each point has a dated decision in that repository's open questions. | That repository's validator and tests pass. |

### M23 — Session layer

Goal: a conversation with an OpenCode agent through the session API on
the real gateway, with no terminal and no browser attached. No user
interface yet.

Gate: a prompt sent through the session API to an ocbox agent is
answered; the turn completes with no client connected; no event is lost
across a console restart.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 23.1 | **Event model and schema.** [schema, shared package] `packages/shared/src/sessions.ts`: the event union (message, tool activity, permission, status, file, usage, lifecycle), the channel frames (hello with a resume cursor, event, ack, command) and the API shapes, with size bounds. Migrations `018-sessions.sql` (`sessions`: id, agent id with cascade delete, harness session id, title, state, created by, timestamps), `019-session-events.sql` (`session_events`: session id, sequence, host event id, type, payload, timestamp; primary key on session and sequence, unique on session and host event id) and `020-session-outbox.sql` (commands waiting for the session host: prompt, cancel, decision). One store module per table under `apps/backend/src/db/stores/`. Retention per D1. | Appends are ordered and idempotent on the host event id; deleting an agent removes its sessions; each migration runs twice. | Integration tests (the CI `postgres:16` job); migration tests from a bare schema. |
| 23.2 | **Session host.** [new workspace] `apps/session-host`: starts the harness's structured command, implements the ACP client side that S19 lists, translates through an adapter interface (OpenCode first), journals unacknowledged events under the agent home and resends them after a reconnect, and executes console commands (new or load session, prompt, cancel, permission decision). CI builds one executable with a published checksum. It never logs message content. | Against a scripted fake ACP agent: a full turn, a permission round trip, a cancel, a reconnect that resumes, and a journal replay after a kill. | Unit tests in the workspace; added to `pnpm -r typecheck`, `pnpm -r test` and the CI quality job. |
| 23.3 | **Channel endpoint and credential.** [auth, credentials, raw socket, security] `apps/backend/src/sessions/channel.ts`: one entry on the shared raw `upgrade` listener (`upgrade.ts`), or the exec-carried variant, per S18. A per-agent channel credential is generated at create and recreate, relayed once to an OpenShell provider whose profile names the console host, the channel path and the session-host binary, stored only as a SHA-256 (migration `021`), rotated on recreate and released on delete with the other relay providers (`credentials/teardown.ts`). One live channel per agent; frames for another agent are refused; frame size and rate are capped; heartbeats run under the Route's idle timeout. | A wrong credential, a wrong agent id, an oversized frame and a second concurrent channel each fail closed; the credential value appears in no log, row, environment or create spec. | Unit and route tests; the S18 deny matrix on the real gateway; the `credentials/scrub.ts` test extended. |
| 23.4 | **Sandbox composition and harness catalog.** [cross-service, schema, external input] `composeAgentCreateRequest` (`agents/runtime.ts`) attaches the channel provider, adds the console host for the session-host binary to the composed network policy as a platform rule (`policy/network.ts`), injects the non-secret channel URL, and starts the session host once the sandbox is running (one detached, idempotent exec; 26.2 moves this to the reconciler). Migration `022` adds `interfaces`, `session_command` and `session_resume` to `harnesses`; `packages/shared/src/harness-catalog.ts`, `db/stores/harness-store.ts`, the admin routes and `api.md` change together. ocbox is seeded with `chat`. | An ocbox agent created through the API has a connected channel shortly after it is running, with no terminal attach; a harness without `chat` behaves exactly as today. | Composer unit tests; real gateway. |
| 23.5 | **Session API and client stream.** [auth] `apps/backend/src/sessions/routes.ts`: list and create sessions, read events after a sequence number, send a message, cancel a turn, and an event stream (D7) with resume and heartbeats. Authorization through `loadAgentForUser`; open streams are closed when a share is revoked (the `term/revocation.ts` registry). Audit events `session.create`, `session.message` and `session.cancel` carry ids and counts only (ADR-015), and `audit-coverage.test.ts` is updated. Per-user rate limits. | The authorization matrix (owner, shared user, shared group, admin, stranger, unauthenticated) on every route; a message posted while the channel is down is delivered once after the reconnect. | Route tests; real gateway: prompt and answer through `curl` with a session cookie; a console restart mid-turn loses no event. |
| 23.6 | **Permission requests.** A decision route with allow once, allow for this session and deny; requests are held in PostgreSQL and denied at a configurable timeout when nobody decides; the decision is authorized like any agent operation and audited as `session.permission` with the option only. The adapter never offers a permanent allow. | Allow, deny and timeout observed against OpenCode; a shared user's decision is attributed to that user. | Route tests; real gateway. |
| 23.7 | **ocbox image with the session host** *(cross-repository: `guimou/ccbox`)*. Bake the checksum-verified session-host executable into the ocbox image, keep the workstation launcher working, publish the tag and digest, bump the catalog seed. The session-host path joins the binaries the provider profiles are built from (`packages/shared/src/harness-binaries.ts`). | The digest is recorded in `lessons.md`; `opencode acp` and the session host run as an arbitrary uid. | Live on the dev cluster. |
| 23.8 | **Documentation.** `overview.md` gains the session layer and its module rows; `api.md` the routes; `deployment.md` the new values; `lessons.md` the facts the live runs proved; the per-area `AGENTS.md` files their specifics. `AGENTS.md` gains invariant 9 if D8 is accepted. | Link sweep and markdownlint clean. | Docs gate. |

### M24 — Chat interface

Goal: a user opens an OpenCode agent and talks to it in the browser,
closes the tab, and finds the conversation again. Release 0.7.0.

Gate: chat works end to end on the dev cluster, and the history is
there after a reload.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 24.1 | **Chat view.** `apps/frontend/src/chat/`: a message list with streamed agent text, tool activity folded by default, a composer and a cancel control; an event-stream client that resumes; empty, connecting, waking and error states. PatternFly 6 only (ADR-013): evaluate the PatternFly ChatBot extension before writing custom components. | Both themes; keyboard and screen-reader paths; no message text in `localStorage`. | Vitest and browser verification in both themes. |
| 24.2 | **Inline approvals.** One component for harness permission requests (23.6) and pending network rules (the data and routes behind `NetworkRequestsList.tsx`); the admin-ceiling states keep their meaning. | Approve, deny and timeout work in the chat; a rule blocked by policy cannot be approved by a non-admin. | Vitest; real gateway. |
| 24.3 | **Agent page and presence.** `AgentPage.tsx` gains a Chat tab, the default when the harness declares `chat`; the Terminal tab is unchanged. `agents/presence/resolve.ts` gains a session tier that outranks the OSC and manifest tiers while a channel is connected; agent cards show it. | A status change is visible within a second of its event; terminal-only harnesses are unchanged. | Tests and browser. |
| 24.4 | **Sessions list and history.** List, open and start sessions; history after a reload and from another browser; a shared user sees the same session (shared agents share the session — decision 3 in `overall-plan.md`). The retention job of D1. | A reload mid-turn resumes the stream with no gap and no duplicate. | Vitest; real gateway. |
| 24.5 | **Live gate and release 0.7.0.** Gate rows on the dev cluster, `CHANGELOG.md`, version surfaces, the `dev` to `main` release PR, the tag and the back-merge (`CONTRIBUTING.md` § Workflow). | The release image runs on the dev cluster; the gate rows are recorded. | Live. |

### M25 — Offerings and delegated identity

Goal: Artie provisions an agent from a pinned Record Store offering for
a signed-in user, and the first task arrives. Release 0.8.0.

Gate: the Lisa journey of the Record Store flow document runs end to end
on the dev cluster through the new operation.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 25.1 | **Delegated bearer authentication.** [auth, security] `auth/plugin.ts` accepts `Authorization: Bearer` access tokens verified against the realm keys, with the Jukebox audience and an allowed client list (S20). The owner is the token subject; groups are full paths; a fixed allow-list of routes is open to bearer callers (provision, read own agents, setup status, start) and everything else stays cookie-only; the Origin rule keeps applying to cookie callers; the `users` row is upserted; every audit line carries the calling client. Realm as code under `infra/dev-install/keycloak/`, and `keycloak-configuration.md`. | A token for another audience, an unknown client, an expired token and a bearer call to a route off the list are each refused; no request field can set the owner. | Route tests; live with the S20 client. |
| 25.2 | **Offering resolution and validation.** [external input, infrastructure] `apps/backend/src/offerings/`: the approved source repositories and the discovery location are platform configuration, never caller input; the definition is fetched at its pinned 40-character commit from the console side (a private source uses a mounted Secret, platform wiring like the database secret); it is validated against the Record Store JSON Schemas vendored at a pinned contract version and against the contract's cross-field rules; `mode: example` catalogs and unknown `apiVersion` values are rejected; results are cached by repository, commit and path. | Every negative case of the Record Store validator has a matching refusal; a branch or tag is not accepted as a pin. | Unit tests with the Record Store examples as fixtures. |
| 25.3 | **Release provenance and offering-pinned runtime.** [schema, cross-service] Migration `023` adds the offering id, version, source, image pin and skill revisions to `agents`. `composeAgentCreateRequest` uses the recorded image and resources when present: the image must match `HARNESS_IMAGE_PATTERN` and an approved registry list, and the harness key must exist and be enabled in the catalog. The offering's `openshell.policy` is accepted only as a filesystem and landlock baseline that keeps every mandatory grant of `policy/filesystem.ts`; its network policies must be empty and stay composer-owned. Recreate reads the recorded release. | An offering that drops a platform grant, names an unapproved registry or carries a network rule is refused; a recreate after the catalog has advanced keeps the old release. | Unit tests; real gateway. |
| 25.4 | **`POST /api/agents/from-offering`.** [schema, auth] Idempotency through a `provision_requests` table (key, owner, request hash, agent id); the steps of the target architecture in one critical section; organization connections resolved from their `bindingRef` to registered shared providers through an admin-managed mapping that extends the shared registry (#92); quotas through `createAgentWithinLimit`; the response carries the agent and a setup list (connection, kind, required, state); a setup-status route returns states and never values. An unsupported requirement is named in the error and never substituted. Audit `agent.provision`. | The same key returns the same agent; a different body under the same key answers 409; a failure after the row exists leaves a stopped agent whose setup can resume. | Route tests; real gateway. |
| 25.5 | **Skill delivery.** The console fetches each pinned skill directory in full (the 25.2 fetcher, with size and file-count caps) and delivers it over the channel before the harness starts; the adapter installs it where S19 found the harness discovers skills; a missing or invalid skill fails the start with a named error; installed revisions are recorded. | The skills are present before the first prompt; the sandbox makes no connection to the skill repository. | Real gateway. |
| 25.6 | **First task and setup page.** The first task is stored in the session outbox and delivered once, after the skills, as the first user message of a new session. A setup page for the agent lists its required connections and reuses the credential form (`CredentialModal.tsx`), then lands on the chat. | The task shows as a user message attributed to the owner; cancelling setup leaves a stopped agent. | Vitest, browser, real gateway. |
| 25.7 | **Artie integration** *(cross-repository: Artie's tools and skill)*. Tools for provisioning, setup status, start and listing the user's agents over the bearer path; no credential value in any tool argument or result. | The Lisa journey, revised for contract v0.2, runs end to end. | Live on the dev cluster. |
| 25.8 | **ADR-017, documentation and release 0.8.0.** ADR-017 records provisioning from offerings and delegated identity; it amends ADR-011 for the bearer path and ADR-010 for provenance. | ADR merged; release checklist complete. | Docs gate; live. |

### M26 — Declarative lifecycle

Goal: nobody has to press Stop or Start. An idle agent sleeps, and the
next message wakes it and is answered.

Gate: on the dev cluster an idle chat agent is stopped by the platform,
and a message sent to it afterwards is delivered once and answered.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 26.1 | **Desired state and reconciler.** [schema, cross-service] Migration `024` adds a desired state to `agents` and an `agent_runtime` row (observed state, applied generation, lease holder and expiry, attempts, last error). `apps/backend/src/reconciler/` claims agents with `FOR UPDATE SKIP LOCKED` leases and converges them through the existing gateway facade and its request-id recipes (ADR-009). Start, stop and recreate routes write the desired state and answer with the projected status; `agents/agent-lock.ts` keeps guarding configuration writes only. ADR-018 records the model. | Two reconciler instances never act on the same agent; a gateway outage converges after recovery with no user action; the lifecycle tests keep their meaning. | Unit tests, integration tests with two pools, real gateway. |
| 26.2 | **Session host supervision.** The reconciler ensures the session host runs for chat-capable agents after every start, and a channel that never connects becomes a named error state. | A session host killed in a running sandbox is restored without restarting the agent. | Real gateway. |
| 26.3 | **Idle stop.** Idleness comes from session status events and attached clients: no turn running, no terminal socket, no held approval, for longer than the configured period. The setting lives with the quotas (administration screen), with an optional per-offering default; zero disables it. Terminal-only agents are excluded (D6). Audit `agent.stop` with the reason. | An idle chat agent is stopped; an agent mid-turn or with a held approval is not. | Tests; real gateway. |
| 26.4 | **Wake on message.** A message to a stopped agent is stored in the outbox, sets the desired state to running and answers with a waking status; the running cap (#94) is checked first and answers a clear 409; the chat shows the waking state; delivery follows the channel connection and the session resume. | The message is delivered exactly once; a failed wake leaves it visible and retryable. | Route tests; real gateway. |
| 26.5 | **Session resume after a stop.** Per S19 and each adapter's `session_resume`: the saved harness session is loaded after a wake; where that is not possible a new session starts and the boundary is marked in the history. | With OpenCode, a follow-up after a stop and wake refers to the earlier turn. | Real gateway. |
| 26.6 | **Documentation and live gate.** `overview.md`, `api.md` (status projection), `deployment.md`, ADR-018. | Gate rows recorded. | Docs gate; live. |

### M27 — Everyone

Goal: a non-developer gets a non-coding agent through Artie and works
with it, files included, without ever seeing a terminal. Release 0.9.0.

Gate: a test user who is not a developer creates a Hermes-based agent
through Artie, gives it a file, and gets a result back in the chat.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 27.1 | **Hermes harness** *(part cross-repository: image in `guimou/ccbox`)*. An image with Hermes and the session host, `hermes acp` as the session command, the messaging gateway and cron not started. The new key (D3) lands across `packages/shared` (`HARNESS_NAMES`, `HARNESS_BINARIES`, the network baseline), `HARNESS_CLI` in `term/bootstrap.ts`, `launch/inference-env.ts`, a provider profile under `infra/openshell/profiles/`, the catalog seed, and a Hermes adapter whose approvals offer no permanent allow. | A Hermes agent answers in chat on MaaS, runs a tool and resumes after a stop. | Real gateway. |
| 27.2 | **Files.** Upload and download through the session channel, never the exec stream (#36): routes with size and count caps, paths confined under the agent home with traversal refused, each upload announced to the agent as a file event; a Files panel in the chat. Audit `file.upload` with size and count only. | A large file round-trips intact; `../` and absolute paths are refused; a stranger gets 404. | Route tests; real gateway; browser. |
| 27.3 | **My agents home.** The Agents page for non-technical users: offering name and role, exact status, last activity, Open leading to the chat. "New agent" links to Record Store when its address is configured and keeps the manual create modal for developers. | Both themes; a user with no agent sees the way to Artie. | Vitest and browser. |
| 27.4 | **Volume snapshots.** Per S21: snapshot, list, delete and restore through the `kube/request.ts` seam; an `agent_snapshots` ledger (migration `025`); routes for snapshot, restore and clone, only while the agent is stopped, bounded per user with the quotas; chart RBAC and the PVC guard updated; controls on the agent page. | A restore brings back a deleted file; a clone is an independent agent; the bounds hold. | Tests; real cluster. |
| 27.5 | **First non-coding offering** *(cross-repository: Record Store)*. A real research or data-analysis offering on Hermes with the chat interface: a built image, pinned skills and a `live` catalog entry. | It is created through Artie by a non-developer test user. | Live. |
| 27.6 | **Documentation, live gate and release 0.9.0.** | Gate rows recorded; release checklist complete. | Docs gate; live. |

### M28 — Scale out

Goal: every catalog harness in chat, more than one console replica, and
the first features that build on the session layer.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 28.1 | **Adapters for the remaining harnesses.** One issue per harness: Codex through `codex-acp`, Claude Code through `claude-agent-acp`, Qwen Code, Oh My Pi. Each covers the image bake in ccbox, the adapter, the permission mapping and the resume verdict. Qwen Code and Oh My Pi start by verifying their ACP mode. | One live chat row per harness. | Real gateway. |
| 28.2 | **More than one console replica (#271).** Streams and channels on any replica with cross-replica fan-out, a shared revocation signal in place of the per-pod registry, socket caps counted across pods. | `replicaCount: 2` passes the chat and terminal gate rows. | Live. |
| 28.3 | **Usage metering.** Usage events rolled up by user, agent, harness and model, with the MaaS proxy as a second source where a harness reports nothing; an administration view. Budgets are a later decision. | Totals match a controlled run. | Tests; live. |
| 28.4 | **Short-lived connection tokens.** Spike S22 first: can a provider's value be rotated without delete and re-create (`lessons.md`: a provider keeps the env-var name it was created with)? Then a "Connect GitHub" flow issuing repository-narrowed tokens. | Per the spike's verdict. | Live spike, then real gateway. |
| 28.5 | **First messaging channel.** Spike S23 on identity and credential semantics, then a Slack client of the session API limited to direct messages with the agent's owner. | Per the spike's verdict. | Live spike, then live. |
| 28.6 | **Documentation and release.** | Release checklist complete. | Docs gate; live. |

## Execution order and dependencies

```text
M22 ──► M23 ──► M24 ──► M25 ──► M27 ──► M28
 │       │       │       │       ▲
 │       │       │       │       │
 │       │       └──────► M26 ───┘
 │       │
 │       └─ 23.1 first; 23.2 and 23.3 in parallel; 23.4 needs 23.3 and
 │          23.7; 23.5 needs 23.1 and 23.3; 23.6 needs 23.5
 └─ 22.1 and 22.2 first (they gate everything); 22.3 and 22.4 in
    parallel; 22.5 after 22.1 and 22.2; 22.6 any time
```

- M25 and M26 both need only M24, so they can swap or overlap. If the
  Record Store contract revision (22.6) is late, run M26 first.
- M27 needs both: 27.1 and 27.2 need the session layer, 27.5 needs M25,
  and wake after an idle stop (M26) is what makes a non-developer's
  agent feel always available.
- 25.5 and 25.6 depend on S19's skill-discovery and session findings.
- 27.4 depends only on S21 and can move earlier if a slot opens.

## Cross-repository work

| Repository | Work | Needed by |
|---|---|---|
| `guimou/ccbox` | Session host and ACP adapter baked into ocbox, then the other images; the Hermes image | 23.7, 27.1, 28.1 |
| `rh-aiservices-bu/record-store` | Contract v0.2; a real non-coding offering | 22.6, 27.5 |
| Artie's tools and skill | Provisioning through the new operation and the bearer path | 25.7 |

The console pins image digests, so a ccbox change never surprises a
deployed console (the Phase 3 rule still holds).

## Risks and open questions

- **The channel verdict can re-scope M23.** If S18 shows that a sandbox
  cannot hold an authenticated outbound connection to the console, 23.3
  and 23.4 fall back to frames over the exec stream, and files (27.2)
  need another path because bulk data must stay off exec (#36).
- **Certificate trust.** The egress proxy trusts public roots only. On a
  cluster whose Route certificate is not publicly trusted, dial-out
  needs a different target; S18 records what works.
- **Session resume is per harness.** If a harness cannot load a session
  after a new pod starts, wake on message still works but the harness
  loses its context; the history stays visible to the user (26.5).
- **Authentication and raw-socket code review cost.** These took four
  review rounds in M7 (`agent-profile.md` § Lessons). Start 23.3 and
  25.1 on the strongest pipeline.
- **Conversation store growth.** Events are appended for every chunk;
  23.1 sets size bounds and D1 sets retention before real users arrive.
- **Image cadence.** Session host releases must reach the ccbox images
  before the console can rely on a new frame; the channel hello carries
  a protocol version so an older host is refused with a clear error.
- **Team capacity.** Seven milestones is a long phase. M22 to M24 alone
  deliver a usable chat for developers; each later milestone stands on
  its own.
- **`status.md` is not updated by this plan.** It is written by the
  milestone wrap-up sync only.

## Not in this phase

Scheduling and recurring agent work; multi-agent orchestration;
namespace-per-user tenancy and per-user sessions inside a shared agent;
budgets and spend limits beyond metering; memory snapshots and density
work; a sandbox runtime other than OpenShell; Kata as a default; the
policy advisor's auto-approval mode.
