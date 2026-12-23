# Phase 5 plan — Agent session platform

Status: **revised with the owner on 2026-12-03 and mirrored to GitHub.**
The owner settled the open decisions that day (see
[Decisions](#decisions)). Milestones M22 to M31 and one issue per item
exist, and each issue carries a spec comment revised to match, plus a
decision comment where a decision applies. `plan-milestone` agrees the
`pipeline/*` label with the owner when a milestone starts and settles the
technical questions the specs still list. A change to scope is made here first, then in the issues.

Re-cut the same evening, after the orchestra readiness review
([`phase-5-orchestra-readiness.md`](phase-5-orchestra-readiness.md)):
milestones M32 and M33 were added, eight issues changed milestone and
the pilot became an ompbox (see [Readiness review](#readiness-review)).

Numbering: M21 was already taken by *Policy advisor delivery &
credential guards* when this plan was mirrored, so Phase 5 starts at
M22. The first revision of this file numbered the same milestones M21 to
M27 and their items 21.x to 27.x; add one to read an older reference.
M29 was added on 2026-12-03 and **runs first**: a milestone's number is
its name, not its place in the order (see
[Execution order](#execution-order-and-dependencies)). M32 and M33 came
with the re-cut; an item keeps its number when it changes milestone.

| Milestone | Item and issue |
|---|---|
| M29 | 29.1 #399, 28.4 #389, 29.2 #400, 29.3 #401, 29.4 #402, 29.5 #403, 29.6 #404, 29.7 #405, 29.8 #323 |
| M30 | 30.1 #275, 30.2 #343, 30.3 #342 |
| M31 | 31.1 #409, 31.2 #410, 31.3 #411, 31.4 #412, 24.8 #274 |
| M32 | 23.9 #397, 24.6 #398, 24.7 #117, 32.1 #415 |
| M22 | 22.1 #345, 22.2 #346, 22.3 #347, 22.4 #348 (obsolete), 22.5 #349, 22.6 #350, 22.7 #408 |
| M23 | 23.1 #351, 23.2 #352, 23.3 #353, 23.4 #354, 23.5 #355, 23.6 #356, 23.7 #357, 23.8 #358 |
| M24 | 24.1 #359, 24.2 #360, 24.3 #361, 24.4 #362, 24.5 #363 |
| M25 | 25.1 #364, 25.2 #365, 25.3 #366, 25.4 #367, 25.9 #417 |
| M33 | 25.5 #368, 25.6 #369, 25.7 #370, 25.8 #371 |
| M26 | 26.1 #372, 26.2 #373, 26.3 #374, 26.4 #375, 26.5 #376, 26.6 #377 |
| M27 | 27.1 #378, 27.2 #379, 27.3 #380, 27.4 #381, 27.5 #382, 27.6 #383, 27.7 #135 |
| M28 | 28.1a #384, 28.1b #385, 28.1c #386, 28.1d #387, 28.2 #271, 28.3 #388, 28.5 #390, 28.6 #391 |

Item 28.1 is four issues, one per harness (28.1a Codex, 28.1b Claude
Code, 28.1c Qwen Code, 28.1d Oh My Pi). Item 28.2 is the existing
tracker #271, moved into M28 with its body unchanged. Item 28.4 keeps
its number and moved to M29. Item 22.4 is obsolete and waits for the
owner to close it. Items 24.7, 24.8, 27.7, 29.8 and 30.1 to 30.3 are
issues that existed before the phase and were scheduled into it on
2026-12-03; like 28.2, their titles and bodies are unchanged and a spec
comment places them in the plan. With them, every open issue of the
repository belongs to a milestone. #393 only tracks an upstream OpenShell
fix and sits in the tracker milestone M38 (created 2026-12-08; see
[Tracked, not scheduled](#tracked-not-scheduled)).

Milestones added after this plan was mirrored: M34 to M36 are closed and
recorded on the tracker and in `CHANGELOG.md`; M37 to M42 are below. The
owner re-cut the remaining work on 2026-12-16, after an audit of 0.10.0
(see [Decisions of 2026-12-16](#decisions-of-2026-12-16)).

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

A person in the organization gets an agent from an offering: a document
that pins its image, its skills and its policy. They create it from the
console, from a script, or later through Record Store and its concierge
Artie, which are a layer on top and not a requirement. They complete any
credential setup on a Jukebox page and land in a chat with the agent,
with the first task already delivered. They can close the browser and
come back later to the full history. An idle agent is stopped without
anyone asking, and opening its chat wakes it. Developers keep the
terminal, and every agent offers the views its harness supports.
Administrators keep the catalog, the policy ceiling, quotas and audit,
and gain history retention and idle settings.

The phase is built by a team of coding agents running on Jukebox itself
(M29), which is also its demonstration.

## What changes versus Phase 4

| Phase 4 shape (0.6.0) | Phase 5 shape |
|---|---|
| The terminal is the only conversation interface | Chat is the default interface; the terminal is one view for developers |
| The backend execs into the sandbox; the harness lives in tmux | A session host in the sandbox owns the harness and connects out to the console |
| Presence inferred from OSC frames and screen manifests | Exact status from session events; the presence collector stays for terminal sessions |
| No conversation history in the console | Session events stored in PostgreSQL, replayed to any client |
| `POST /api/agents` with name, description, harness and storage | Plus `POST /api/agents/from-offering`, which takes an offering document: pinned image, skills, policy baseline, recorded release |
| Browser session cookie only | Plus delegated bearer tokens for a client acting for a user (Artie later), on an allow-list of routes |
| Imperative lifecycle under in-process locks; one replica | Desired state and a reconciler with database leases |
| Manual Stop and Start | Idle stop and wake on message; save points kept under git |
| Five coding harnesses | Plus Hermes (`hmbox`) as a general-purpose harness |
| Harness images built in the owner's personal project | Harness images built in this repository, on CentOS Stream 10 |
| Agent volumes need shared (RWX) storage | Agent volumes on ordinary single-attach storage |
| Static relayed credentials | Plus tokens that expire within the hour, renewed outside the sandbox |

## Decisions

Taken by the owner on 2026-12-03. Where a milestone row below differs,
this section is right. Each affected issue carries the same text as a
decision comment.

| # | Decision | Answer | Gates |
|---|---|---|---|
| D1 | Who may read conversation history, and how long is it kept? | The owner and the principals the agent is shared with read content; administrators see metadata only, with no exceptional access. Retention is a per-deployment setting, default 90 days after the last activity; the owner can delete a session at any time | 23.1, 23.5, 24.4 |
| D2 | Session host language, packaging and home | TypeScript workspace `apps/session-host` in this repository, sharing the event types of `packages/shared`, built as one executable and baked into the harness images | 22.5, 23.2, 23.7 |
| D3 | Hermes harness key, and may a Hermes agent keep skills it writes for itself? | Key `hmbox`. Yes: the offering is the starting state, its pinned skills stay separate and unmodifiable, and the agent's own skills are versioned in git so a change can be reverted | 22.6, 27.1, 27.4 |
| D4 | Do `chat` as an interface and first-task delivery enter the Record Store contract? | Yes, both. The interface is a list among `chat`, `terminal` and `web`, with one primary | 22.6, 25.6 |
| D5 | Does provision-from-offering replace the five-call flow or sit beside it? | It replaces it for clients. The base operation takes the offering document itself; a reference to a document in an approved repository is a convenience on top | 22.6, 25.2, 25.4, 25.7 |
| D6 | Idle stop defaults | On by default: 30 minutes for chat agents, 120 minutes for terminal agents (existing presence), administrator settings. A per-agent keep-running switch, an agent-side hold that always expires, a visible warning; web-only agents are never stopped automatically | 26.3 |
| D7 | Client stream transport | Server-sent events plus POST, decided without a spike; heartbeat about every 15 seconds; a ticketed WebSocket is the noted fallback if problems appear | 22.5, 23.5 |
| D8 | A ninth invariant: conversation content never appears in logs or audit lines | Accepted, without exception: message text, tool inputs and outputs, uploaded file names and contents, first-task text | 22.5, 23.8 |
| D9 | Release points | Stable steps, not release ceremonies: 0.7.0 after M24, 0.8.0 after M33, 0.9.0 after M27, 0.10.0 after M28. A stable step is an immutable tag, pinned images, a demonstration scenario played end to end, and a deployment left in place | 24.5, 25.8, 27.6, 28.6 |

### Decisions of 2026-12-16

Taken by the owner after the audit of 0.10.0. They override the older
text of this plan where the two differ.

| Subject | Decision |
|---|---|
| Users | The owner's team, for the next two to three months |
| Stable instance | Runs on its own cluster, separate from the development cluster, with its own Keycloak deployed by hand (#611). It installs 0.10.1, because 0.10.0 lacks #581. Replaces "same cluster" and "same realm" in 29.2 |
| Sign-in on the stable instance | Local users, to simulate people who are not administrators, plus company accounts through OpenShift or Google |
| Backups | S3 or a local volume are both available; S3 is proposed (#612) |
| Coding orchestra (M29) | Still a priority, after M39. Its first load is M40 |
| console-next | Replaces the classic console (M41) |
| D1, administrators and conversations | Hiding content from them in the console is enough for now. It becomes a deployment option later (#622): the law and union agreements require privacy in some organizations and administrator access in others. This amends "no exceptional access" |
| Approvals | ompbox writing files without approval is accepted. Autonomous agents need it, and the sandbox limits the damage |

### Further decisions taken on 2026-12-03

#### Harness images

- Jukebox builds its own harness images; nothing depends on
  `quay.io/guimou` or `guimou/ccbox`, which are the owner's personal
  workstation images.
- Published as `quay.io/rh-aiservices-bu/agents-jukebox-images/<harness key>`.
- Minimal images written for Jukebox, with a written and tested image
  contract; base CentOS Stream 10 passed as a build argument (a UBI 10
  variant later; a Fedora flavour only on the owner's decision if a
  package blocks).
- Order: the pipeline (23.9) and the four coding images at terminal
  parity (24.6) in M32, a track of its own; the ocbox image with the
  session host in M23 (23.7); `hmbox` in M27.
- The coding images stay minimal but carry language servers, which Oh
  My Pi needs to work well. A browser (Chromium and Playwright) is a
  separate variant, ompbox first (32.1).
- One image workflow with a harness input and a matrix; the base image
  is published.

#### Offerings, Record Store and Artie

- Artie is still a design: nothing is coded on the Record Store side.
  Jukebox stays fully usable without Record Store, given an offering
  document.
- M33 is demonstrated with a reference client and a
  create-from-offering-file action in the console (25.7). The delegated
  identity is proven with a test client.
- The idempotency key identifies one creation request; the client's
  code produces it, never a model. Several identical agents are several
  requests.
- The contract is a versioned document that evolves with the
  implementation. Issues may be opened in
  `rh-aiservices-bu/record-store` to keep it aligned.

#### Interfaces

- Every agent offers the views its harness supports — chat, terminal,
  web application — unless its offering declares fewer. Hermes gets the
  terminal too.
- Chat and terminal are two processes of the same agent: shared files
  and settings, not the same live conversation.

#### Storage and memory

- Premise: no shared (RWX) storage and no storage snapshots, on any
  cluster. Agent volumes move to single-attach storage (29.3). Spike
  S21 (22.4) is obsolete.
- Save points are a git-versioned memory directory plus archive export
  and import (27.4). A remote for the memory repository is optional.
- A companion Git server (Gitea) for team memory is later work that
  starts with a spike; it is not in this plan's items.
- Agents share work through a common Git repository, not a common
  volume, and never by putting two agents in one pod.

#### Coding orchestra (M29)

- One pilot and four implementers, all ompbox, each started with the
  model profile of its seat: the pilot and one strong implementer on the
  paid profile, three implementers on the free profile. The strong seat
  takes issues labelled `security` and escalations. A second strong seat
  is added only if the measured queue justifies it. Which models a
  profile maps is not written in this repository (see *Model profiles*
  below).
- The pilot is the orchestrator of `implement-milestone`; GitHub is the
  bus; one issue is one fresh session.
- The owner approves each milestone plan and merges each milestone into
  `dev`. The pilot merges issue pull requests into the milestone branch
  and writes nothing on it itself: fixes, the wrap-up (documentation
  sync, changelog, `status.md`) and conflict resolutions are pull
  requests written by an implementer, and the pilot's notes are comments
  on the milestone's tracking issue.
- Only the pilot touches the development cluster. Without the owner it
  may dispatch the console image build on a milestone branch, deploy to
  the development namespace, and delete the agents it created itself
  under a reserved name prefix. It holds the live-row lock. The
  orchestra lives in a second namespace with its own
  gateway and will move to another cluster later.
- Two GitHub Apps (pilot, implementers) with tokens that expire within
  the hour; spike S22 (29.1) runs before the orchestra starts. The
  implementers' App may change workflow files; a pull request that
  touches `.github/` always gets the security reviewer.
- The pilot is woken by a polling loop and starts from a clean context
  each time; it does not run continuously.
- One model-service key per group: one for the free seats, one for the
  strong seat and the pilot, so that paid usage on the first shows a
  seat that left its profile.
- The model service has no model-scoped keys and no spend caps: the
  free and paid split is by configuration, a cost control and not a
  security boundary.

#### Readiness review

Seven decisions taken on the evening of 2026-12-03, on the findings of
[`phase-5-orchestra-readiness.md`](phase-5-orchestra-readiness.md), and
applied in this file and in the issues:

- The pilot is an ompbox on the paid profile, not a ccbox: the milestone
  skills and their role agents are used as written.
- The pilot builds, deploys and cleans up on the development namespace
  as described under *Coding orchestra*.
- The pilot writes nothing on a milestone branch.
- The implementers' App has the Workflows permission from the start.
- Re-cut: M32 *Harness images* takes 23.9, 24.6 and 24.7; 24.8 moves to
  M31; M25 keeps 25.1 to 25.4 and M33 *Offerings on sessions* takes
  25.5 to 25.8, with stable step 0.8.0.
- One strong seat on the paid profile; its queue is measured before a
  second one is added.
- Item 22.6 is done from the workstation, outside the orchestra: it
  lands in `rh-aiservices-bu/record-store`, where the orchestra's Apps
  are not installed.

#### Model profiles

Decided by the owner on 2026-12-06; it replaces "Profiles committed" in
item 29.6 and every model name in the decisions above.

- **The repository is profile-agnostic.** Skills, agent definitions and
  the agent profile name role aliases only (`default`, `smol`, `task`,
  `plan`, `slow`); `.omp/config.yml` holds no `modelRoles`.
  `docs/development/agent-profile.md` § Models is the contract a profile
  honours: what each role means and which tiers it keeps apart.
- **Profiles live outside the repository.** A seat's profile is the main
  configuration of its harness, mounted read-only by the platform when
  the container starts. A file in the agent's own clone could be edited
  by the agent; a read-only mount cannot, which is what 29.6 asks for.
  `.omp/profiles` stays ignored.
- **A seat proves its profile before it works.** The loop runs
  `scripts/harness/check-models.sh` and `scripts/harness/probe-agent.sh`
  at start and stops on a failure instead of changing its configuration.
- **The writer and the acceptance gate no longer share an alias.** The
  implementer moved from `slow` to `task`; a profile maps the writer,
  reviewer and judgment tiers to different models where its lineup
  allows.

#### Product defaults

- The console's own address is always reachable from a sandbox.
- A principal the agent is shared with can write in the chat.
- An unanswered approval is denied after 5 minutes (deploy-time
  setting).
- PatternFly's chatbot extension if it fits; Markdown rendering from
  the first version.
- Administrators keep today's dense agent view as an option.
- The first task waits for the required setup; creation starts the
  agent when setup is complete.
- An offering's network openings apply when under the ceiling; the rest
  become requests to approve.
- Approved image registries are a platform setting.
- Opening the chat of a stopped agent wakes it. Deleting an agent stays
  immediate.
- Files: 100 MB each, 20 per request, `uploads/` and `outputs/`.
- Usage is shown to administrators first.
- First non-coding offering: a data-analysis assistant on Hermes, kept
  in this repository as an example offering.
- First messaging channel: Telegram, notifications only by default,
  full conversation as an administrator's choice.
- Limits, all deploy-time settings: a session event is at most 256 KiB;
  a skill is at most 5 MB, 200 files and 8 levels deep, an offering at
  most 20 skills and 25 MB; a message waits up to 5 minutes for a wake.
- An unsupported offering answers 422. Lifecycle routes answer 200 with
  a transitional status.
- An offering's baseline must contain every platform grant and add no
  write path.
- The volume binding mode is a chart setting: the console gets no
  cluster-scoped right to read storage classes.
- The stable instance shares the Keycloak realm, with separate clients.
- A group is shown as its full path. Only Hermes gets a memory
  directory at first; a save point can be named.

## Milestones

Numbering continues after M21 (see Status). Each milestone is one
shippable increment with a milestone branch and one PR into `dev`, sized
to the profile's 3–8 issues (M29 has nine; in M28 item 28.1 is one
issue per harness). An item's bracketed tags name the hard triggers from
`docs/development/agent-profile.md` that `plan-milestone` should apply
strictly. "Real gateway" means the dev cluster's OpenShell gateway,
never a mock only, and every live row starts with the egress preflight
(`AGENTS.md`). New spike records continue from S17, new ADRs from
ADR-015, new migrations from `018`. These numbers are the next free ones
on 2026-12-03, not reservations: take the next free number when the work
starts, since M21 or a fix may use one first.

### M29 — Coding orchestra workshop

Planned to run first; in the end the phase was built from the owner's
workstation, and M29 now follows M39. Goal: a team of coding agents works
on Jukebox itself, between two owner decisions.

Gate: five agents run for 24 hours on the stable instance and deliver
M40 ready for the owner to merge into `dev`.

Open: 29.4 (#402), the token service live rows (#615), then 29.7 (#405).
29.2 (#400) moved to M39; the other items are closed.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 29.1 | **Spike S22 — short-lived credentials for a running sandbox.** [credentials, security] How an agent that runs around the clock uses a credential that expires within the hour, without restart and without the secret entering the sandbox: the gateway's own refresh, an in-place provider update, delete and re-create, or a relay. | Verdict with evidence, the working profile and calls, or a plain "nothing worked". | Live spike. Gates 28.4 and the start of the orchestra. |
| 28.4 | **Token service for GitHub App installation tokens.** [credentials, security] Built on what S22 allows: a service outside every sandbox holds the Apps' private keys, mints tokens and renews them. | An agent uses GitHub for more than two hours with no interruption; no key or token value in a sandbox, a log or the database. | Unit; real gateway. |
| 29.2 | **Stable namespace with its own gateway.** [infrastructure] A second, independent instance on the same cluster, from a tag with pinned images, where the orchestra lives. | Breaking or upgrading the development instance does not affect an agent in the stable one; commands prepared for the owner. | Owner-run install; live rows on both. |
| 29.3 | **Agent home volumes on single-attach storage.** [infrastructure, cross-service] Access mode becomes a setting with single-attach as default; create works on classes that bind on first consumer; stop, start and recreate never leave two pods on one volume. | Jukebox installs and runs with no shared (RWX) storage; existing agents unaffected. | Unit; real gateway on a single-attach class. |
| 29.4 | **GitHub Apps, labels and branch rules.** [security] Two Apps with the smallest permissions, routing labels per implementer seat, rules that let the pilot merge into `milestone/*` only. | An implementer App opens a pull request, the pilot App approves and merges it; the same merge into `dev` is refused. | Dry run. |
| 29.5 | **Distributed mode for the milestone skills.** `implement-milestone` across sandboxes with GitHub as the bus, an implementer loop with a fresh session per issue, rules for the changelog, reserved numbers and shared tables, the live-row lock as a cluster object, `.omp/RULES.md` amended. | A test milestone of two unrelated and two related issues runs end to end; the workstation mode still works. | Dry run. |
| 29.6 | **Model profiles for free and paid seats.** The repository names no model (decision of 2026-12-06): a seat's profile is mounted read-only as the main configuration of its harness, the loop always starts with it and runs the preflight (`scripts/harness/`) first. | A free seat resolves every role to a model of its profile, passes the preflight and stops on a model error instead of editing its configuration; `bash scripts/harness/profile-agnostic.test.sh` passes. | Dry run. |
| 29.7 | **Orchestra bring-up and first autonomous milestone.** Five agents in the stable instance with exactly the access each role needs; one small milestone planned, implemented, reviewed and merged by the orchestra. | 24 hours with no agent losing access and no context carried from one issue to the next; the milestone's pull request into `dev` is ready. | Live. |
| 29.8 | **dev-install: `helm_converge` and failed revisions (#323).** [infrastructure] The install scripts compare against the deployed revision, not the latest one, so a failed upgrade is never reported as `unchanged`. First in the milestone: 29.2 and the pilot's own deployments rely on it. | A failed latest revision triggers a converge; a healthy second run still prints `unchanged`. | Shell test suite. |

### M30 — Credential and audit guards

Independent of the session layer; to finish before M25. Three defects
found during M18 and M21 on existing routes. Fixing them first gives the
new Phase 5 routes and providers a correct pattern to copy.

Gate: no credential or provider the console accepts can make an agent
fail to start, and every committed write leaves its audit line.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 30.1 | **Audit line lost after a committed write (#275).** [audit, security] Two routes can commit and then fail before their audit line; close both in the way #263 did. | The step after the commit fails: same response, exactly one audit line. | Route tests. |
| 30.2 | **Two relayed credentials sharing one variable (#343).** [credentials, security] The create guard refuses a variable already taken on the agent, through one function that later items extend (channel credential, token service). | The second credential is refused with a typed error naming the variable; nothing is written. | Route tests; real gateway. |
| 30.3 | **Shared provider colliding with the platform provider (#342).** [credentials, security] Checked where the agent's harness is known, with a warning at registration. Needed before 25.4, which attaches shared providers to provisioned agents. | A colliding provider is refused with the typed error; a non-colliding one attaches and the agent starts. | Route tests; real gateway. |

### M31 — Dependency sweep

Housekeeping: the Dependabot updates that were open when the phase was
planned. Small, independent changes with no security label. It is the
first load planned for the coding orchestra (29.7), and can also be done
from the workstation before the orchestra exists. Prerequisite on the
owner's side: give Dependabot the token for the private OpenShell SDK
package, without which every one of its pull requests fails the dedupe
check.

Gate: no Dependabot pull request older than this phase is open, the
frontend suite prints no connection error, and CI is green. Item 24.8
joined this milestone with the re-cut: a fifth small, independent change.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 31.1 | **CI actions.** [CI] `pnpm/action-setup` 6, `actions/setup-node` 7.1, `docker/login-action` 4.8 (#278, #279, #280). | CI green; the console image workflow still logs in and pushes; the pinned pnpm version is unchanged. | CI. |
| 31.2 | **Fastify plugins.** `@fastify/static` 11 and `@fastify/rate-limit` 11.3 (#287, #289). | The application is served as before, deep links included; rate limits unchanged. | Backend tests; browser. |
| 31.3 | **happy-dom 21** for the frontend tests (#288). | The frontend suite passes with no new noise; the dedupe check passes. | Vitest. |
| 31.4 | **`@vitejs/plugin-react` 6** (#291). | The frontend builds, hot-reloads and loads in both themes. | Build; browser. |
| 24.8 | **Frontend test leak (#274).** One test file leaks a real request after its cleanup; fix it before the chat tests are written. | The frontend suite prints no connection error; a deliberate leak still shows. | Vitest. |

### M32 — Harness images

A track of its own, added with the re-cut: nothing here needs the
session layer, so it can start at once and merge into `dev` early. It is
also the fallback first load for the orchestra if M31 is already done.

Gate: the base image and the images of the four coding harnesses pass
the contract check, are pinned in the catalog by digest, and each opens
its terminal on the real gateway. The ocbox image follows in M23 with
the session host (23.7), so the ocbox reference to `quay.io/guimou` is
the one that remains until then.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 23.9 | **Harness image pipeline, image contract and base image.** [infrastructure, CI] `images/` with a CentOS Stream 10 base (base passed as a build argument), a workflow beside the console image workflow that publishes `quay.io/rh-aiservices-bu/agents-jukebox-images/<key>` and prints the digest reference, a written image contract derived from the code, and a check script. No dependency on the session layer. | The base image builds and passes the contract check; every contract entry names the code that relies on it. | Workflow run; docs gate. |
| 24.6 | **Jukebox images for ccbox, qcbox, cxbox and ompbox at terminal parity.** [cross-service] Four images on the base of 23.9, terminal only, one harness at a time; the catalog pins them; no reference to `quay.io/guimou` remains. Independent of the session layer. | Each harness opens its terminal, answers through MaaS and reports presence as before on its new image. | Contract check in CI; one live row per harness. |
| 24.7 | **ompbox tree-sitter grammars (#117).** In the ompbox image built here: Oh My Pi has its grammars without downloading at run time, and the natives directory stays non-writable by other users. | A syntax-aware tool works with no download attempt and no retry noise, also without a route to the grammar host. | Real gateway. |
| 32.1 | **Browser variant of the coding harness images (#415).** [infrastructure] The ompbox image plus Chromium and Playwright, published beside the plain one by the pipeline of 23.9; the layer is reusable by the other harnesses. Added on 2026-12-03: nine items have browser rows, and the plain images carry no browser. | Headless Chromium runs a Playwright script in a sandbox on the variant; the plain ompbox image is unchanged. | Contract check in CI; one live row. |

### M22 — Session spikes and decisions

Goal: settle every unverified mechanism the session layer rests on
before product code is written. Nothing ships to users.

Gate: a prompt round-trips through a prototype session host and survives
a client disconnect, and each spike has a written verdict.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 22.1 | **Spike S18 — session channel transport.** Record `docs/project/spikes/S18-session-channel.md`. From an ocbox sandbox on OpenShell 0.1.11: (a) hold an outbound WebSocket to the console Route for an hour through the supervisor proxy, with heartbeats, and record the Route's idle behaviour and the certificate trust question (the egress proxy trusts public roots only, and in-cluster `*.svc` names do not resolve — `lessons.md`, S11); (b) put a channel credential in an OpenShell provider with `auth_style: bearer`, an endpoint naming the console host and the channel path, and the prototype's own executable as the binary, then observe whether the handshake's `Authorization` header is substituted (a node script connects as the `node` executable — `lessons.md` § ccbox images); (c) the deny matrix: wrong binary, wrong path, wrong host; (d) the fallback: the same frames over the gRPC interactive exec stream without a TTY, including what happens to the in-sandbox process when the backend disconnects. Bulk data stays off the exec stream (#36). | A verdict of dial-out, exec or hybrid, with the exact profile YAML, policy rule and commands that worked. | Live spike. Gates 23.3, 23.4, 27.2. |
| 22.2 | **Spike S19 — ACP through a prototype session host.** Record `S19-acp-session-host.md`. In an ocbox sandbox with the MaaS provider, drive `opencode acp` from a throwaway client: initialize, new session, a prompt whose turn includes a tool call, a permission request answered once with allow and once with deny, a cancel mid-turn. Capture the message shapes and map them to the event model of the target architecture. Kill and restart the harness in the same pod and load the session; then Stop and Start the agent (new pod, same `HOME`) and load it again. Record where OpenCode discovers skills. | An event-mapping table, a resume verdict for both cases, and the list of ACP client capabilities the session host must implement. | Live spike. Gates 23.2, 23.6, 25.5, 26.5. |
| 22.3 | **Spike S20 — delegated identity.** Record `S20-delegated-identity.md`. On the dev realm (RHBK 26): a test confidential client standing in for a future client such as Artie and a standard token exchange of a user's access token for the audience `agents-jukebox-api`. Record the resulting claims (`sub`, `groups` as full paths per #196, `azp`, `aud`, lifetime), the realm changes for `infra/dev-install/keycloak/realm-agents-jukebox.json`, and whether the build supports it without preview features. Record the fallback: an audience mapper on Artie's own login client. | A verdict and the realm diff; a transcript with every token redacted. | Live spike. Gates 25.1. |
| 22.4 | **Spike S21 — volume snapshots.** *Obsolete (2026-12-03):* no snapshot class can be created on the clusters this runs on. Not to be started; see 27.4. | — | — |
| 22.5 | **ADR-016 — session layer.** Written after S18 and S19: the session host, the channel transport and its credential, the internal event model, the client stream transport (D7), the session host's language and packaging (D2), and the relation to ADR-004, which it complements and does not supersede. | ADR merged with status `decided`; `overview.md` untouched until code lands. | Docs gate. |
| 22.6 | **Record Store contract v0.2 proposal** *(cross-repository: `rh-aiservices-bu/record-store`)*. Propose `chat` as a `runtime.interface` value, an optional first task, provision-from-offering as the supported integration with its response and error shapes, the Hermes harness key, and the rule for self-written skills (D3, D4, D5). | The proposal is merged, or each point has a dated decision in that repository's open questions. | That repository's validator and tests pass. |
| 22.7 | **Move the console and its toolchain to Node 26.** [infrastructure, CI] One change for the image, `.nvmrc`, the `engines` range and the Node types; Dependabot told not to propose Node majors. Decided on 2026-12-03: Node 26 is the active long-term-support line, and the session host embeds the Node it is built with. First in the milestone: S19 (22.2) chooses the executable tool on this version. | CI green on Node 26; a built console image passes the gate rows on the dev cluster; #277 and #290 closed. | CI; real gateway. |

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
| 23.7 | **Jukebox ocbox image with the session host.** [cross-service] `images/ocbox/` built by the pipeline of 23.9: OpenCode at a pinned version, terminal parity first, then the checksum-verified session-host executable; the catalog pins `quay.io/rh-aiservices-bu/agents-jukebox-images/ocbox` by digest. | An ocbox agent on the new image opens its terminal as before and completes a chat round trip. | Contract check in CI; real gateway. |
| 23.8 | **Documentation.** `overview.md` gains the session layer and its module rows; `api.md` the routes; `deployment.md` the new values; `lessons.md` the facts the live runs proved; the per-area `AGENTS.md` files their specifics. `AGENTS.md` gains invariant 9 if D8 is accepted. | Link sweep and markdownlint clean. | Docs gate. |

### M24 — Chat interface

Goal: a user opens an OpenCode agent and talks to it in the browser,
closes the tab, and finds the conversation again. Stable step 0.7.0.

Gate: chat works end to end on the dev cluster, and the history is
there after a reload.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 24.1 | **Chat view.** `apps/frontend/src/chat/`: a message list with streamed agent text, tool activity folded by default, a composer and a cancel control; an event-stream client that resumes; empty, connecting, waking and error states. PatternFly 6 only (ADR-013): evaluate the PatternFly ChatBot extension before writing custom components. | Both themes; keyboard and screen-reader paths; no message text in `localStorage`. | Vitest and browser verification in both themes. |
| 24.2 | **Inline approvals.** One component for harness permission requests (23.6) and pending network rules (the data and routes behind `NetworkRequestsList.tsx`); the admin-ceiling states keep their meaning. A proposal that comes from the policy advisor's API is shown as advisory (#393). | Approve, deny and timeout work in the chat; a rule blocked by policy cannot be approved by a non-admin. | Vitest; real gateway. |
| 24.3 | **Agent page and presence.** `AgentPage.tsx` gains a Chat tab, the default when the harness declares `chat`; the Terminal tab is unchanged. `agents/presence/resolve.ts` gains a session tier that outranks the OSC and manifest tiers while a channel is connected; agent cards show it. | A status change is visible within a second of its event; terminal-only harnesses are unchanged. | Tests and browser. |
| 24.4 | **Sessions list and history.** List, open and start sessions; history after a reload and from another browser; a shared user sees the same session (shared agents share the session — decision 3 in `overall-plan.md`). The retention job of D1. | A reload mid-turn resumes the stream with no gap and no duplicate. | Vitest; real gateway. |
| 24.5 | **Live gate and stable step 0.7.0.** Gate rows on the dev cluster, then the stable step: an immutable tag, pinned console and harness images, the demonstration scenario played end to end (open an agent, talk, approve an action, reload, find the history), and a deployment left in place. | The stable step is deployed and the scenario passes on it. | Live. |

### M25 — Offerings and delegated identity

Goal: an agent is created from an offering document through the API,
for a signed-in user or for a client acting for one. Nothing here needs
the session layer, so this milestone runs as its own track (re-cut of
2026-12-03; the second half is M33).

Gate: an agent is created from an example offering through
`POST /api/agents/from-offering` on the real gateway and starts; the
delegated path is proven with a test client. The gate stops at "the
agent starts": the first task needs the session layer and belongs to
M33. There is no stable step here; item 25.9 writes ADR-017 and runs
the gate.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 25.1 | **Delegated bearer authentication.** [auth, security] `auth/plugin.ts` accepts `Authorization: Bearer` access tokens verified against the realm keys, with the Jukebox audience and an allowed client list (S20). The owner is the token subject; groups are full paths; a fixed allow-list of routes is open to bearer callers (provision, read own agents, setup status, start) and everything else stays cookie-only; the Origin rule keeps applying to cookie callers; the `users` row is upserted; every audit line carries the calling client. Realm as code under `infra/dev-install/keycloak/`, and `keycloak-configuration.md`. | A token for another audience, an unknown client, an expired token and a bearer call to a route off the list are each refused; no request field can set the owner. | Route tests; live with the S20 client. |
| 25.2 | **Offering resolution and validation.** [external input, infrastructure] `apps/backend/src/offerings/`: the approved source repositories and the discovery location are platform configuration, never caller input; the definition is fetched at its pinned 40-character commit from the console side (a private source uses a mounted Secret, platform wiring like the database secret); it is validated against the Record Store JSON Schemas vendored at a pinned contract version and against the contract's cross-field rules; `mode: example` catalogs and unknown `apiVersion` values are rejected; results are cached by repository, commit and path. | Every negative case of the Record Store validator has a matching refusal; a branch or tag is not accepted as a pin. | Unit tests with the Record Store examples as fixtures. |
| 25.3 | **Release provenance and offering-pinned runtime.** [schema, cross-service] Migration `023` adds the offering id, version, source, image pin and skill revisions to `agents`. `composeAgentCreateRequest` uses the recorded image and resources when present: the image must match `HARNESS_IMAGE_PATTERN` and an approved registry list, and the harness key must exist and be enabled in the catalog. The offering's `openshell.policy` is accepted only as a filesystem and landlock baseline that keeps every mandatory grant of `policy/filesystem.ts`; its network policies must be empty and stay composer-owned. Recreate reads the recorded release. | An offering that drops a platform grant, names an unapproved registry or carries a network rule is refused; a recreate after the catalog has advanced keeps the old release. | Unit tests; real gateway. |
| 25.4 | **`POST /api/agents/from-offering`.** [schema, auth] Takes the offering document itself, or a reference to one in an approved repository, with a name, inputs, an optional first task and an idempotency key (a `provision_requests` table: key, owner, request hash, agent id). The steps of the target architecture in one critical section; network openings applied when under the ceiling; the agent starts when its required setup is complete. `GET /api/agents/:id/setup` reports what is missing, never a value. | The same key returns the same agent; a different body with the same key answers 409; an unsupported offering is refused with the rule names. | Unit and route tests; real gateway. |
| 25.9 | **ADR-017 and the M25 gate (#417).** ADR-017 records provisioning from offerings and delegated identity, with the code it explains: the bearer path, offering sources and validation, provenance, the baseline and idempotency rules. It amends ADR-011 for the bearer path and ADR-010 for provenance. Split out of 25.8 on 2026-12-04. | ADR merged; the M25 gate rows are run on the real gateway with their evidence quoted. No release. | Docs gate; live. |

### M33 — Offerings on sessions

The second half of the former M25, after M24 and M25.

Goal: a signed-in user gets an agent from an offering document, and the
first task arrives. Stable step 0.8.0.

Gate: an agent is created from an example offering, by the reference
client and from the console, and reaches its first task; the delegated
path is proven with a test client.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 25.5 | **Skill delivery.** The console fetches each pinned skill directory in full (the 25.2 fetcher, with size and file-count caps) and delivers it over the channel before the harness starts; the adapter installs it where S19 found the harness discovers skills; a missing or invalid skill fails the start with a named error; installed revisions are recorded. | The skills are present before the first prompt; the sandbox makes no connection to the skill repository. | Real gateway. |
| 25.6 | **First task and setup page.** The first task is stored in the session outbox and delivered once, after the skills, as the first user message of a new session. A setup page for the agent lists its required connections and reuses the credential form (`CredentialModal.tsx`), then lands on the chat. | The task shows as a user message attributed to the owner; cancelling setup leaves a stopped agent. | Vitest, browser, real gateway. |
| 25.7 | **Reference client, create-from-offering-file action and integration guide.** A small command-line client that sends an offering document; an action in the console to create an agent from an offering file; a guide for whoever builds a client later (Artie, a Record Store page). All in this repository. | An agent is created both ways and reaches its first task; the reference client also works on the delegated path with a test client. | Tests; both themes; real gateway. |
| 25.8 | **ADR-017 additions, documentation and stable step 0.8.0.** ADR-017, written in M25 (25.9), gains the two decisions built here: skill delivery through the session channel and first-task semantics. | ADR merged; the stable step is deployed and its scenario passes. | Docs gate; live. |

### M26 — Declarative lifecycle

Goal: nobody has to press Stop or Start. An idle agent sleeps, and the
next message wakes it and is answered.

Gate: on the dev cluster an idle chat agent is stopped by the platform,
and a message sent to it afterwards is delivered once and answered.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 26.1 | **Desired state and reconciler.** [schema, cross-service] Migration `024` adds a desired state to `agents` and an `agent_runtime` row (observed state, applied generation, lease holder and expiry, attempts, last error). `apps/backend/src/reconciler/` claims agents with `FOR UPDATE SKIP LOCKED` leases and converges them through the existing gateway facade and its request-id recipes (ADR-009). Start, stop and recreate routes write the desired state and answer with the projected status; `agents/agent-lock.ts` keeps guarding configuration writes only. ADR-018 records the model. | Two reconciler instances never act on the same agent; a gateway outage converges after recovery with no user action; the lifecycle tests keep their meaning. | Unit tests, integration tests with two pools, real gateway. |
| 26.2 | **Session host supervision.** The reconciler ensures the session host runs for chat-capable agents after every start, and a channel that never connects becomes a named error state. | A session host killed in a running sandbox is restored without restarting the agent. | Real gateway. |
| 26.3 | **Idle stop.** On by default: chat agents after 30 minutes with no turn running, no held approval and no queued message; terminal agents after 120 minutes of idle presence with no terminal attached. A per-agent keep-running switch, an agent-side hold that always expires, a visible warning before the stop. Web-only agents are not stopped. The settings live with the quota settings. | An idle agent stops and its volume remains; a long turn is never stopped; a hold expires by itself. | Fake clock; real gateway. |
| 26.4 | **Wake on message.** A message to a stopped agent is stored in the outbox, sets the desired state to running and answers with a waking status; the running cap (#94) is checked first and answers a clear 409; the chat shows the waking state; delivery follows the channel connection and the session resume. | The message is delivered exactly once; a failed wake leaves it visible and retryable. | Route tests; real gateway. |
| 26.5 | **Session resume after a stop.** Per S19 and each adapter's `session_resume`: the saved harness session is loaded after a wake; where that is not possible a new session starts and the boundary is marked in the history. | With OpenCode, a follow-up after a stop and wake refers to the earlier turn. | Real gateway. |
| 26.6 | **Documentation and live gate.** `overview.md`, `api.md` (status projection), `deployment.md`, ADR-018. | Gate rows recorded. | Docs gate; live. |

### M27 — Everyone

Goal: a non-developer gets a non-coding agent and works with it, files
included, without ever seeing a terminal. Stable step 0.9.0.

Gate: a test user who is not a developer creates the data-analysis agent
from its offering file, gives it a file, and gets a report back.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 27.1 | **Hermes harness (`hmbox`).** An image built in this repository with Hermes and the session host, `hermes acp` as the session command, the messaging gateway and cron not started; chat and terminal both offered. The harness key, catalog entry, provider profile and adapter; approvals offer allow once, allow for this session and deny, never a permanent allow; the agent's own skills are versioned in git, apart from the offering's pinned skills. | A Hermes agent answers in the chat through MaaS, opens its terminal, runs a tool and resumes after a stop. | Real gateway. |
| 27.2 | **Files.** Upload and download through the session channel, never the exec stream (#36): routes with size and count caps, paths confined under the agent home with traversal refused, each upload announced to the agent as a file event; a Files panel in the chat. Audit `file.upload` with size and count only. | A large file round-trips intact; `../` and absolute paths are refused; a stranger gets 404. | Route tests; real gateway; browser. |
| 27.3 | **My agents home.** The Agents page for non-technical users: offering name and role, exact status, last activity, Open leading to the agent's primary interface. "New agent" offers the manual create modal and the create-from-offering-file action, and links to Record Store when its address is configured. Administrators keep the dense view as an option. | Both themes; a user with no agent sees how to get one. | Vitest and browser. |
| 27.4 | **Save points without storage snapshots.** The agent's memory and self-written skills directory is a local git repository: each turn that changes it is a commit, the owner lists and reverts them; an optional remote. Export a directory of the home as an archive and import one, with the limits and path rules of 27.2. | A change the agent made to its memory is reverted; an agent's outputs are exported and imported into another agent; nothing needs a snapshot class or shared storage. | Unit and route tests; real gateway. |
| 27.5 | **First non-coding offering: a data-analysis assistant.** An example offering in this repository on Hermes with the chat interface: a digest-pinned image, commit-pinned skills, no network opening, validated by a test. | A test user who is not a developer creates the agent from the offering file, drops a CSV file and receives a report with a chart, without a terminal. | Live. |
| 27.6 | **Documentation, live gate and stable step 0.9.0.** | Gate rows recorded; the stable step is deployed and its scenario passes. | Docs gate; live. |
| 27.7 | **Username lookup and display names (#135).** [auth, security] Share an agent by exact username; show names for principals the caller may already read, in the sharing form, the agent list, the chat's message author and the My agents home. Never a user directory. | Exact match only; an identifier the caller cannot read is not expanded; an ambiguous username never resolves silently. | Route matrix; both themes. |

### M28 — Scale out

Goal: every catalog harness in chat, more than one console replica, and
the first features that build on the session layer.

| # | Item | Acceptance | Verification |
|---|---|---|---|
| 28.1 | **Adapters for the remaining harnesses.** One issue per harness: Codex through `codex-acp`, Claude Code through `claude-agent-acp`, Qwen Code, Oh My Pi. Each adds the session host to the image this repository already builds (24.6), the adapter, the catalog fields and the approval mapping. | Each harness completes a chat round trip with an approval; its terminal is unchanged. | Real gateway, one row per harness. |
| 28.2 | **More than one console replica (#271).** Streams and channels on any replica with cross-replica fan-out, a shared revocation signal in place of the per-pod registry, socket caps counted across pods. | `replicaCount: 2` passes the chat and terminal gate rows. | Live. |
| 28.3 | **Usage metering.** Usage events rolled up by user, agent, harness and model, with the MaaS proxy as a second source where a harness reports nothing; an administration view. Budgets are a later decision. | Totals match a controlled run. | Tests; live. |
| 28.5 | **First messaging channel: Telegram.** Spike S24 on identity and security, then a Telegram client of the session API limited to direct messages with the agent's owner, linked by a one-time code from the console. Two modes: notifications only (default, no conversation content) and full conversation (an administrator's choice). | Per the spike's verdict. | Live. |
| 28.6 | **Documentation and stable step 0.10.0.** | The stable step is deployed and its scenario passes. | Docs gate; live. |

### M37 — Cold start and idle sweep (S23 follow-ups)

Added 2026-12-08 from spike S23 (#496). The warm cold path runs 21.1–21.8 s
from `running` to the channel, of which the reconciler's 20 s post-grace
exec is 20.5 s and the host boot is 0.26–0.50 s; start POST → channel is
35.0–35.2 s (first start) and 28.8 s (wake), and the first ACP session
costs 7.0 s. The six follow-ups are #505–#510.

Order: #510 first (diagnose the idle sweep on a released image), then #505
(start the host from the image; keep the grace for a dropped channel
only), #506 (warm ACP at hello), #507 (1 s pending interval or
wake-on-intent), #508 (a connecting state), #509 (pre-pull on pin change;
owner-run Helm). #506 and #509 follow #505; #507 and #508 are independent.

Gate: S23 rows A–D re-run on `aj-dev` after the egress preflight — wake →
chat ready p50 ≤ 12 s, the first prompt loses ≈7 s of ACP init, the
terminal unchanged on ocbox and hmbox; a live idle sweep stops a past-due
agent. #509's live cold row stays OWED unless a fresh node is available.
No release: it feeds the 0.10.0 step that M28 owns.

### M38 — Upstream trackers (not scheduled)

A tracker, not a delivery increment: no gate, no release, no milestone
branch, and it never blocks another milestone. Issues whose only remaining
work is an upstream fix or an external release live here. Member: #393
(OpenShell 0.1.11 accepts an advisor proposal with no binary, so the
approved rule matches no process; upstream
ai-openshell/openshell#6212). Close an issue when the upstream fix lands
and its re-test passes; close the milestone when empty.

### M39 — Consolidation and stable deployment 0.10.1

Make what was built trustworthy, then leave a release running.

Gate: 0.10.1 runs on the stable cluster from the release tag, a restore
has been rehearsed, the smoke check passes there, and every outstanding
live row has a result or a written reason. Items land as single-issue PRs
to `dev`.

| Step | Issues |
|---|---|
| Before the install | #605 branch protection and scanners, #606 `/apps` off by default, #607 bound on stored session events, #608 who may attach a shared provider, #627 only members sign in, #628 vulnerable runtime dependencies, #603 start-timing split, then #610 the 0.10.1 release |
| On the stable cluster | #611 Keycloak, #400 the install, #612 backup and restore, #613 the outstanding live rows |
| Alongside | #609 the smoke check, #614 these documents |

The cold-start rows of #613 come before the first agent is created: they
need nodes that have never pulled the images.

### M40 — Orchestra first load

The first milestone the orchestra runs by itself (29.7): small,
independent, low-risk items. If M29 is delayed they can be done from the
workstation. #616 flaky tests, #617 Dependabot, #618 the data-analysis
offering's image pin, #619 outdated operator documentation.

### M41 — console-next replaces the classic console

Gate: a user, an offering user and an administrator do their whole job in
console-next on the stable instance, and `apps/frontend` is gone.

Order: #546 rollout beside the classic console, #553 and #571 chat
defects, #620 what only the classic console can do, #621 switch the
default and remove the classic console (amends ADR-013).

### M42 — Phase 6 candidates (not scheduled)

A holding place, like M38 but for work of our own: no gate, no release,
and it blocks nothing. #537, #550, #589, #590, #596, #622, #623.

### Tracked, not scheduled

From 2026-12-08 these sit in **M38 — Upstream trackers (not scheduled)**,
which carries no gate. The rule stays: never put an external release on a
delivery milestone's gate.

- **#393 — policy-advisor API proposals approve to an inert rule.** An
  OpenShell 0.1.11 limit, filed upstream (ai-openshell/openshell#6212)
  and documented in `deployment.md` § Policy advisor. There is no
  console code to write. Re-test when the gateway is upgraded. Until
  then item 24.2 shows such a proposal as advisory.

## Execution order and dependencies

```text
M29 (workshop) ─────────────────────────────► the orchestra builds the rest
M22 ──► M23 ──► M24 ──► M33 ──► M27 ──► M28
 │       │       │       ▲       ▲
 │       │       └─ M26 ─┼───────┘
 │       │               │
 │       │              M25 (needs 22.3, 22.6 and 30.3; no session layer)
 │       │
 │       └─ 23.1 first; 23.2 and 23.3 in parallel; 23.7 needs 23.2 and
 │          23.9 (M32); 23.4 needs 23.3 and 23.7; 23.5 needs 23.1 and
 │          23.3; 23.6 needs 23.5
 └─ 22.7 first (Node 26); then 22.1 and 22.2 (they gate the session
    layer); 22.3 in parallel; 22.5 after 22.1 and 22.2; 22.6 any time
M32 (images): 23.9, then 24.6, then 24.7; needs no other milestone
```

Work is organised by track, not milestone after milestone. Three tracks
are independent from the first day:

- **Session layer:** M22, then M23, then M24. This is the critical
  path; it is two or three issues wide while the layer is built.
- **Offerings and identity:** 22.3 and 22.6, then M25 (25.1 to 25.4).
  None of them needs the session layer; M33 (25.5 to 25.8) joins it
  after M24.
- **Images:** M32 — 23.9, then 24.6 and 24.7. None needs the session
  layer.

M29 comes before all of them: 29.1 and 29.8 first, then 28.4 and 29.2;
29.3, 29.4 and 29.6 in parallel; 29.5 after 29.4; 29.7 last. M30 is a
fourth independent track: 30.1 and 30.2 in parallel, then 30.3, all
before 25.4. It suits the workstation agent that has just finished M21,
since it continues the same work on credential guards. Until the orchestra
runs, the work is done from the owner's workstation as before.

- M33 and M26 both need only M24 from the session layer, so they can
  swap or overlap; M33 also needs M25.
- 22.6 is done from the workstation, outside the orchestra (see
  [Readiness review](#readiness-review)).
- M27 needs both: 27.1 and 27.2 need the session layer, 27.5 needs
  25.7, and wake after an idle stop (M26) is what makes a
  non-developer's agent feel always available.
- 25.5 and 25.6 depend on S19's skill-discovery and session findings.
- 29.3 must land before the orchestra moves to a cluster without shared
  storage.

### Order of the open milestones (2026-12-16)

The sections above give the original track order. The work that remains
follows this one; `status.md` holds the live state.

```mermaid
flowchart LR
  P["M39, before the install<br/>#605 · #606 · #607 · #608 · #627 · #628 · #603"] --> R["#610<br/>release 0.10.1"]
  K["#611<br/>Keycloak"] --> I["#400<br/>stable install"]
  R --> I
  I --> L["#612 backup<br/>#613 live rows"]
  L --> M29["M29<br/>#402 → #615 → #405"]
  M29 --> M40["M40<br/>first load"]
  L --> M41["M41<br/>console-next"]
```

- **#605 first.** M29 gives agents write access to this repository.
- **#608 and #627 before company accounts arrive.** Without them anyone
  who can sign in may create agents and attach the orchestra's GitHub
  token.
- **#615 before #405.** The 24-hour run depends on tokens that renew.
- **M41 does not wait for M29.** It can run beside it, or be given to the
  orchestra after M40.
- **M38 and M42 are not steps.**

## Cross-repository work

| Repository | Work | Needed by |
|---|---|---|
| `rh-aiservices-bu/record-store` | Contract v0.2: the interface list with `web`, the first task, the offering document as the input of the provisioning operation, the `hmbox` harness key | 22.6 |
| `rh-aiservices-bu/record-store` | Later, not required by this plan: a catalog page or Artie as clients of the provisioning operation | — |

Nothing in this plan depends on `guimou/ccbox` any more: harness images
are built here (23.9, 23.7, 24.6, 27.1). The console pins image digests,
so an image change never surprises a deployed console (the Phase 3 rule
still holds).

## Risks and open questions

- **The channel verdict can re-scope M23.** If S18 shows that a sandbox
  cannot hold an authenticated outbound connection to the console, 23.3
  and 23.4 fall back to frames over the exec stream, and files (27.2)
  need another path because bulk data must stay off exec (#36).
- **Certificate trust.** The egress proxy trusts public roots only. The
  target clusters sign their Routes with Let's Encrypt, so this holds; a
  console behind an internal authority is a documented limitation.
- **Session resume is per harness.** If a harness cannot load a session
  after a new pod starts, wake on message still works but the harness
  loses its context; the history stays visible to the user (26.5).
- **Authentication and raw-socket code review cost.** These took four
  review rounds in M7 (`agent-profile.md` § Lessons). Start 23.3 and
  25.1 on the strongest pipeline.
- **Conversation store growth.** Events are appended for every chunk;
  23.1 sets size bounds and D1 sets retention before real users arrive.
- **Image cadence.** Session host builds must reach the harness images
  before the console can rely on a new frame; the channel hello carries
  a protocol version so an older host is refused with a clear error.
- **Team capacity.** Twelve milestones is a long phase. M22 to M24 alone
  deliver a usable chat for developers; each later milestone stands on
  its own. The orchestra widens the work only where the dependency
  graph allows: five items can start at once, then two or three at a
  time through the session layer, then seven or eight.
- **The owner is the bottleneck of an autonomous team.** The orchestra
  waits for him at two points per milestone only; everything else must
  be decidable from the issues. A question that needs him stops one
  issue, not the wave.
- **Short-lived credentials are unproven.** If S22 finds no way to
  renew a credential for a running sandbox, the orchestra starts with
  temporary narrow tokens.
- **A team that builds its own platform can cut itself off.** The
  orchestra lives in a separate namespace with its own gateway and
  never deploys there; the owner's workstation setup stays available.
- **Model spending has no cap on the service side.** The free and paid
  split is by configuration; the owner watches the budget and may have
  to interrupt work.
- **`status.md` is not updated by this plan.** It is written by the
  milestone wrap-up sync only.

### M43 — GitHub access from the agent (decided 2026-12-22, issues #635–#642)

Gate: an operator creates one **deployment App** (installable on any account, webhook off, Setup URL + callback, minimal Contents/Pull-requests/Issues write + Actions/Checks/Commit-statuses read) and its Secrets from files only; a user who has installed the App gives a running agent access to that repository **from a card in the console**, midway through a `git push`, without leaving the console and without an operator; the agent keeps pushing across three renewals; the same card works with a **personal access token** where the App does not fit; no token, key, App key, JWT or PAT appears in a sandbox env, a log line or the database. Every live row starts with the egress preflight and is Track 1 on the stable cluster.

M43 rests on spike **S26** (43.1, #635) and decision record **ADR-021** (43.2, #636). S26's seven questions have a desk verdict (no cluster touched — code/docs track only, S26 § Status) and six OWED live rows on the stable cluster; the in-place `updateProvider` path is expected to PASS, with one documented fallback (first `git push` fails, second succeeds) if it does not. ADR-021 amends ADR-012 (a relay may land on a running sandbox's provider slot) and ADR-020 (the token service mints per-agent, repository-scoped). The work after ADR-021 is:

| Issue | Item |
|---|---|
| #637 (43.3) | Token service: one token per agent, `repositories` on mint, agent-scoped renewal, existing chart connections unchanged for the orchestra, fake GitHub API seam |
| #638 (43.4) | Console: deployment App config (client id/slug + client-secret file, off by default), installation ownership via App OAuth + `GET /user/installations`, per-agent repo grants + pending requests while polling GitHub, no webhook, per-agent provider at creation |
| #639 (43.5) | Harness images (six): `git` helper with `credential.useHttpPath=true` + SSH→HTTPS rewrite, `gh` wrapper, co-author hook, new channel frame + protocol version, contract update |
| #640 (43.6) | Card in console-next: one-click grant when App covers the repo, open GitHub page otherwise, org-owner wait, non-administrable-repo guidance, wait/outcome, settings list. Merged 2026-12-23 (PR #683, `f4c5d71`); live rows OWED (stable cluster, egress preflight) |
| #641 (43.7) | Card's PAT branch: secret field, one-relay never-stored/never-logged/never-in-chat, scopes check before relay, restart fallback, one mode per agent, revocation path, audit, console does not narrow a PAT |
| #642 (43.8) | Operator guide in `deployment.md` + user guide + six live rows on the stable cluster (public clone, push-after-card, second-repo refused until granted, three renewals, PAT, no value surfaces); `overview.md` / `status.md` / `lessons.md` sync. Docs half landed on dev 2026-12-23; live rows OWED (stable cluster, egress preflight) |

Order: S26 → ADR-021 → #637 + #638 → #639 → #640 + #641 → #642. Track 1 runs every live row.

## Not in this phase

Scheduling and recurring agent work; multi-agent orchestration as a
product feature (the coding orchestra coordinates through GitHub, not
through Jukebox); namespace-per-user tenancy and per-user sessions
inside a shared agent; budgets and spend limits beyond metering, and a
per-agent list of allowed models; storage snapshots, shared (RWX)
volumes as a requirement, memory snapshots and density work; a companion
Git server for team memory (a spike first); Artie and a Record Store catalog page; a sandbox runtime
other than OpenShell; Kata as a default; the policy advisor's
auto-approval mode.
