# Overall plan — agents-jukebox

Phases and milestones with goals and rough scope. Only the current phase
is planned in detail (`docs/project/plans/phase-<N>.md`, revised with the
user before execution); the rest is coarse and will be reshaped by what
we learn.

Read with: [`status.md`](status.md) (where we are),
[`lessons.md`](lessons.md) (what Phases 0–2 taught us),
[`../architecture/overview.md`](../architecture/overview.md) (how it
works), [`../architecture/adrs/`](../architecture/adrs/) (why),
[`spikes/`](spikes/) (what is unverified).

## The goal

Let anyone in an organization provision and work with AI agents from a
browser: log in, pick or create an agent, work with it, without knowing
harness names, models or API keys. agents-jukebox is the technical
foundation: an OpenShift-native console that runs each agent as an
NVIDIA OpenShell sandbox with a harness image, persistent storage,
governed network access and credentials substituted outside the agent's
reach. Scenario helpers ("an agent for my accounting tasks") come once
the foundation stands.

## Phases 0–2 — Foundations and the launcher (2026-10-09 → 2026-10-22, closed)

M0–M5 built and live-validated the plumbing: OpenShell-native workers on
OpenShift, caller PVC mounts, per-sandbox filesystem policy, the tmux +
xterm terminal bridge, provider-based credential substitution, a Helm
chart, a Keycloak realm, CI, and nine spikes. They also built a product
shape we are not keeping: a stateless launcher of `<harness>-<repo>`
sandboxes over one shared repos PVC, with a clone flow as the entry
point, no console authentication, and a harness that never actually
started (image uid issue, S8 gotcha 1).

What we keep: the gateway facade and its contracts, the policy composer
pattern, the terminal bridge, provider wiring, the chart skeleton, the
Keycloak configuration, the spikes, and the facts in
[`lessons.md`](lessons.md). What we retire is listed in
[`plans/phase-3.md`](plans/phase-3.md) item 8.7. GitHub milestones M1,
M3, M4, M5 were closed on 2026-10-22 with a pointer here.

## Phase 3 — Agent portal (closed 2026-11-12 with 0.4.0)

Detailed plan: [`plans/phase-3.md`](plans/phase-3.md). Decisions:
ADR-010 (agent and storage model), ADR-011 (users, ownership, sharing,
admin), ADR-012 (credential relay and curated exposure), ADR-013
(single image, PostgreSQL, sardeenz UI pattern).

| Milestone | Goal |
|---|---|
| **M6 — Harness runs** | OpenShell 0.1.5 on the dev cluster and in the SDK; images usable by the sandbox uid; the harness starts at launch; first real LLM answer through provider substitution. |
| **M7 — Platform** | One image serving API + SPA; PostgreSQL with migrations; Keycloak login on every route; sardeenz UI shell. |
| **M8 — Agents** | Persistent agent entity with private volume, owner and sharing; lifecycle (start/stop/resume/recreate); terminal per agent; legacy retired. |
| **M9 — Agent configuration** | Allowed websites, env vars and credentials per agent, relayed never stored, intersected with the admin policy; review of the gateway's pending network rules by owners and admins; spikes S11 (network policy, drafts, advisor) and S12 (exposing a web UI). |
| **M10 — Administration** | Harness catalog, global network policy, shared providers and volumes, advanced policy panel, quotas; policy advisor on, manual approval only; exposed services for web-UI harnesses if S12 allows. |
| **M11 — Release 0.4.0** | From-scratch deployment run, docs sweep, first tag, `main` advanced. |

User decisions that shape this phase (2026-10-21/22):

1. Storage: private volume per agent by default; attaching an
   admin-provided shared volume is optional.
2. Credentials: the backend relays user-entered secrets to OpenShell
   providers in one request and never persists them; admins may
   pre-create shared providers.
3. Users: Keycloak OIDC login; an agent has an owner and a shared-with
   list (users and groups); one Keycloak group grants admin; one gateway
   workspace; the backend enforces access. Shared agents share storage,
   credentials and session; full tenancy is deferred.
4. Medium: browser terminal now, with room for a per-harness chat mode
   later.
5. Exposure: a curated subset (websites, env vars, credentials)
   intersected with the admin's global allowlist, plus an admin-only
   advanced raw-policy panel.
6. Store: PostgreSQL.
7. Images: built in this repository (`images/<key>`, #398, #357, #378)
   and published as digest pins; all six harnesses, ocbox and hmbox
   included.
8. UI: follow `rh-aiservices-bu/sardeenz` (PatternFly 6, masthead, left
   nav, dark/light, user menu, notifications); one image serving the
   SPA from the backend.

Added 2026-10-22 after the AgentOps workshop review
(`plans/phase-3.md` § Amendment 2026-10-22):

- **(9)** Pending network rules drafted by the gateway are reviewed by
  the agent's owner and by admins, beside the typed hostname list; the
  admin global allowlist is the ceiling.
- **(10)** The OpenShell policy advisor is enabled gateway-wide in
  manual approval mode; no auto mode is offered.
- **(11)** Agents may serve a web UI (a tweaked VS Code harness)
  exposed through the gateway, but only behind the Keycloak session;
  spike S12 decides how before anything is built.
- **(12)** OpenShell is upgraded to 0.1.5 before the live M6 work;
  the upstream Agent Sandbox controller stays the dev-cluster pin, the
  Red Hat build is the recorded alternative.

## Phase 4 — Releasable platform (2026-11-21 → 0.6.0)

Phase 4 began with the 0.4.0 release (2026-11-21) and is the phase that
takes the 0.4.0 agent portal to a 0.6.0 release: reliability and
credential/policy integrity first (M13–M15), then identity/session
security and administration depth (M16–M17), console UX correctness
(M18), the OpenShell 0.1.10 upgrade and harness depth (M19-a/M19-b), and
finally hardening and the release (M19-c, M20).

Phase 3 closed with the 0.4.0 release; **0.5.0** (2026-11-23) released its
successor, **M13 — Agent reliability** (GitHub milestone #15), and
**M14 — Credential & policy integrity** (milestone #16) closed on
2026-11-24. **M15 — Credential lifecycle: profile drift, kept storage**
(milestone #17) is merged into `dev` (PR #252 → `f35e3dd4`) and
unreleased: a credential DELETE that completes on an agent with a live
sandbox (#248), relayed platform-profile regeneration with a derived
re-entry marker (#191), a bounded, visible and reclaimable kept-volume
ledger (#143), an admin owner filter with an offboarding runbook (#195), and
the 8.3 volume-review follow-ups (#140). PR #254 (`163ccabb`) put the
`0.5.0` version surfaces back on `dev` (the release bump had landed on
`main` only) and fixed the #207 frontend flake, so the 0.6.0 cut starts
from `0.5.0`. Phase 4 continues. **M16 — Identity & session
security** is merged into `dev` (PR #258 → `5fdc183b`) and unreleased:
full-path group claims (#196), PostgreSQL `/term` tickets (#101), the
auth-hardening lows (#105), the external-PostgreSQL CA bundle (#107) and
the default-on database NetworkPolicy (#100). **M17 — Administration
depth & audit** is merged into `dev` (PR #264 → `afc138a2`, milestone #20
closed 8/8): the structured audit trail plus `harnesses.updated_by`
(ADR-015, #194), harness catalog
create/delete (#199), the catalog `defaultCommand` reaching `/term`
(#198), the global-policy form fixes (#186), the admin/quota UI lows
(#189), the invariant-5 amendment (#197), the storage-sizing docs (#190)
and the owner-attended operator CLI probe (#156).

Phase 4 then runs as five milestones; the shape is the owner's decision of
2026-11-27 (GitHub milestones #18, #21–#24):

| Milestone | Goal |
|---|---|
| **M18 — Console UX correctness** (#21) | The xterm theme from PF tokens (#260), the presence warning flood and pane annotation (#262), audit lines on the committed-then-502 routes (#263), the UI lows (#106, #137, #159, #187), the L4-only credentialed refusal as an actionable 502 (#212) and docs/repository hygiene (#267, which also carries #103). |
| **M19-a — OpenShell 0.1.10 & policy** (#22) | The upgrade from 0.1.5 to 0.1.10 first — chart, CLI, SDK (#265) — then the approve-path fix (#249: accept an `enforcement: UNSPECIFIED` plain host:port draft after one live probe; the `EditDraftChunk` path stays the fallback), the policy advisor (#112), the dead requestId fallback (#144), the admission ceiling (#145), the 8.4 lows (#148), the ops CLI templates check (#126 — closed as obsolete: the command no longer exists), the helper dedup (#185) and #255. |
| **M19-b — Harnesses** (#23) | The translating proxy (#230) first, built now without waiting for the MaaS fix (#227); then exposed web-UI services through the console reverse proxy per the S12 verdict (#113), and the harness-image defects (#117, #119, #125, #229). |
| **M19-c — Hardening** (#24) | Every hardening issue: #99, #133, #134, #208, #209, #251, #253, #256 and the security headers (#266). |
| **M20 — Release 0.6.0** (#18) | The live verification gate for the M16, M17 and M18 rows (#268), `main` back-merged into `dev` with the CHANGELOG repaired after #264 lands (#269), then the release checklist (#270: version surfaces, `dev → main` PR, tag, release image). |

Exposed web-UI services (#113) ship in 0.6.0; the policy advisor (#112)
did not make that cut and became the post-release M21 (below). #271
tracks running the console with more than one replica:
unmilestoned, not planned for 0.6.0, and `replicaCount: 1` holds until
then. #227 stays upstream-filed with #230 as the fallback; #229 waits on
it. Issues #188 and #160 were closed on 2026-11-27 (the first was the same
race #207 fixed, the second no longer reproduces — see #227). LICENSE and
SECURITY.md wait until the repository goes public.

**Phase 4 closes when M20 (#18) closes**: 0.6.0 on `main` — the release PR,
the tag and the release image — with the #268 live gate passed, the #269
back-merge done and the #270 checklist complete.

**Released 2026-12-02: 0.6.0** (this cut). The post-release **M21 —
Policy advisor delivery & credential guards (#25)** then delivered #112
(advisor on, manual only), #334 (credential env-var collision guard) and
issue #335 (the in-sandbox guide absence, upstream #3698, documented):
implemented, verified and accepted on
`milestone/m21-policy-advisor` with the live rows posted; merged
2026-12-03 as **PR #395** (`dev` @ `414a62f8`, CI green). The M21 live gate filed two open
bugs, #393 (API-proposal approvals merge an inert rule) and #394 (the
documented `ANTHROPIC_API_KEY` alternative breaks ccbox turns); the
ompbox grammar pre-bake (#117) and the follow-ups #343, #323, #275, #274
and #271 stay backlog; #135 was delivered in M27.

## Phase 5 — Agent session platform (started 2026-12-03; released 0.10.1, 2026-12-21)

Direction:
[`../architecture/target-architecture.md`](../architecture/target-architecture.md)
(the north star). Detailed plan: [`plans/phase-5.md`](plans/phase-5.md).
The plan was revised with the owner on 2026-12-03 and is mirrored to
GitHub as milestones M22 to M33 and their issues; pipelines are agreed
milestone by milestone.

Phase 5 moves the console's centre from the terminal to the agent
session, so that people who are not developers can get an agent through
Record Store and work with it in a chat.

| Milestone | Goal |
|---|---|
| **M29 — Coding orchestra workshop** | A team of coding agents works on Jukebox itself. Planned to run first; it now follows M39. Tokens that expire within the hour, agent volumes on single-attach storage, the milestone skills in distributed mode. |
| **M30 — Credential and audit guards** | Three defects from M18 and M21 on existing routes (audit line, credential variable collisions), fixed before the phase adds new routes and providers. |
| **M31 — Dependency sweep** | The Dependabot updates open when the phase was planned, and one frontend test fix; the first load for the coding orchestra. |
| **M32 — Harness images** | The harness image pipeline and base image, then the four coding harness images built here; a track of its own. |
| **M22 — Session spikes and decisions** | Settle the session channel, ACP through a session host, and delegated identity; ADR-016; the move to Node 26. |
| **M23 — Session layer** | A conversation with one harness through a session host, a channel and a session API; no user interface yet; the ocbox image with the session host. |
| **M24 — Chat interface** | Chat view, inline approvals, history; stable step 0.7.0. |
| **M25 — Offerings and delegated identity** | Provision from an offering document through the API, for a signed-in user or a client acting for one; no session layer needed. |
| **M33 — Offerings on sessions** | Skill delivery, first task, the setup page, a reference client and the console action; stable step 0.8.0. |
| **M26 — Declarative lifecycle** | Desired state and a reconciler, idle stop, wake on message. |
| **M27 — Everyone** | Hermes harness, files, the My agents home, save points under git, a first non-coding offering; stable step 0.9.0. |
| **M28 — Scale out** | Chat for the remaining harnesses, more than one console replica, usage metering, a first messaging channel (Telegram). |
| **M39 — Consolidation and stable deployment 0.10.1** | Protect the repository and the database, then install a release on the stable cluster, with backups and the outstanding live rows. |
| **M40 — Orchestra first load** | Small maintenance items, the first milestone the orchestra runs by itself. |
| **M41 — console-next replaces the classic console** | One frontend: rollout, parity, removal of the classic console. |

**Delivered in Phase 5, released as 0.10.1 (2026-12-21):** M22 (session
spikes, PR #420), M32 (harness images, PR #422), M23 (session layer,
PR #435) and M24 (chat interface, PR #441; 0.7.0), and M30 (credential and
audit guards), M25 (offerings and delegated identity) and M26 (declarative
lifecycle), merged into 0.8.0; M33 (offerings on sessions) was 0.8.1;
M27 (Everyone — #378, #379, #380, #381, #382, #135 and #383) shipped in
0.9.0; M34, M35 and M37 closed the 0.9.x hardening and the cold-start/idle
work; M28 (Scale out) delivered multi-replica (#271),
usage metering (#388), short-lived GitHub App tokens (#389), the Telegram
channel (#390) and chat for all four coding harnesses (cxbox #384,
ccbox #385, qcbox #386, ompbox #387). M36's console-next spike (S25)
landed beside the console at `/next/`. Migrations end at 049 and ADRs at
020.

**M43 — GitHub access from the agent (decided 2026-12-22, #635–#642, ADR-021):** the agent asks for a repository mid-push; the user answers on a card (App or PAT); the token service mints per-agent, repository-scoped; no operator after the one App is installed. S26 desk verdict + six live rows OWED (Track 1, stable cluster).

**Delivered in 0.10.1 (M39 hardening, 2026-12-21):** branch protection and
scanners (#605), `/apps` disabled by default (#606), per-agent session-event
cap (#607), shared-provider restriction (#608), allowed-groups sign-in (#627),
dependency hardening (#628), start-timing split fix (#603), `__Host-` cookie
prefix (#634) and the auth-hook hardening (#632); migrations 047–049.
**Remaining (re-cut 2026-12-16):** stable-cluster deployment of 0.10.1
(#400, #611, #612, #613), then M29 with M40 as its first load, and M41. M38
tracks
an upstream fix; M42 holds the candidates for Phase 6, which is not planned
yet.

## Later (coarse, will change)

- Scenario helpers and agent templates: now Record Store and its
  concierge, a separate project; the Jukebox side is Phase 5's M25.
- Chat-mode UI per harness next to the terminal: Phase 5, M23 and M24.
- Per-user sessions inside a shared agent; namespace-per-user tenancy
  using the gateway's `roles_claim=groups` mode.
- Agent metrics and cost: usage metering is Phase 5's M28; budgets stay
  later.
- M43 landed the user-facing "Connect GitHub" flow (ADR-021); the deferred item is gone.

- Omnigent gap analysis
  ([S10](spikes/S10-omnigent-gap-analysis.md)): pursue, don't adopt.
