# Phase 5 — orchestra readiness review

Reviewed on 2026-12-03 against `dev` at `7570dc4` and the 70 open issues
as they stood that evening. A desk review: nothing here was run on a
cluster. It answers one question — **can the coding orchestra (M29) run
the Phase 5 issues, one fresh session per issue, without the owner in
the loop?** — and lists what to change first.

Read with [`phase-5.md`](phase-5.md) (the plan), issues #402 to #405
(the orchestra's own items), and
[`../../development/agent-profile.md`](../../development/agent-profile.md).
This file is input for items 29.4 to 29.7. The findings and drafts are
proposals; the owner's answers to seven of them are under
[Decisions](#decisions). Delete it once those items have absorbed it.

## Verdict

- **The issues are in good shape for isolated sessions.** All 69 planned
  issues carry a spec comment with the template's headings. Every
  dependency is declared on both sides (each "needs" has its matching
  "unblocks"), there is no cycle, and the issue milestones match the
  plan table. The specs were read section by section with a script, not
  line by line: nothing found says an issue must be split, but the
  widest ones (#378 names 21 paths, #352 18, #354 and #355 16 each)
  deserve a second look when their milestone is planned.
- **The gaps are in the process around the issues, not in the issues.**
  Twelve findings follow. Four of them would stop the first run (F1, F2,
  F3, F5); the others cost time or quality.
- **The orchestra is narrower than five agents for most of the phase.**
  43 of the 69 items need rows on the real gateway, which only the pilot
  may run, one sandbox at a time; 14 items carry the `security` label
  and go to the single strong seat; M23 and M25 are almost linear. The
  wave tables below show where four implementers can really work at
  once.

## Decisions

Taken by the owner on 2026-12-03, after reading the findings. Where a
finding or a draft below differs, this section is right. They were
written into [`phase-5.md`](phase-5.md) and the issues the same evening
(milestones M32 and M33); the wave tables below still show the
milestones as they were when reviewed.

| # | Finding | Decision |
|---|---|---|
| R1 | F1 | **The pilot is an ompbox on Claude Opus**, not a ccbox. The skills, the role agents and the GPT reviewers are used as written; no Claude Code adapter is built. This replaces the "pilot (ccbox, Claude Opus)" line of 2026-12-03 in `phase-5.md` and in #402 to #405 |
| R2 | F3 | **The pilot may, on its own:** dispatch the console image build on a milestone branch (Actions: write on its App); deploy to the development namespace only; delete, in that namespace only, the agents it created under a reserved prefix (`gate-<issue>-…`). `.omp/hooks/pre/safety.js` gets an exception limited to the pilot seat. Everything else stays owner-gated |
| R3 | F2 | **The pilot writes nothing on a milestone branch.** A wrap-up issue per milestone (documentation sync, changelog, `status.md`) is written by an implementer and reviewed by the pilot; a conflicting pull request goes back to its author; the pilot's notes are comments on the tracking issue |
| R4 | F5 | **The implementers' App has the Workflows permission from the start.** In return, any pull request that touches `.github/` gets the security reviewer, whatever its pipeline |
| R5 | F7 | **Three re-cuts:** a new milestone *Harness images* with 23.9, 24.6 and 24.7; 24.8 moves to M31; M25 becomes *offerings core* (25.1 to 25.4) and *offerings on sessions* (25.5 to 25.8) |
| R6 | F8 | **One strong seat, on the standard profile, and measure.** With R1 the reviewers are GPT, so a strong seat writing with Opus is still reviewed by another vendor; the proposal under F8 to move it to a non-Claude model is void. The pilot records the wait on the strong seat; a second one is added if the queue justifies it |
| R7 | F9 | **Item 22.6 (#350) is done from the workstation, now**, outside the orchestra. The Apps stay installed on this repository only |

Added by the owner on 2026-12-06:

| # | Finding | Decision |
|---|---|---|
| R8 | F1, F5, F8 | **The repository is profile-agnostic and profiles are not committed.** A seat's model profile is mounted read-only by the platform as the main configuration of its harness; skills, agent definitions and the agent profile name role aliases only. This replaces the model names in R1 and R6 ("Claude Opus", "GPT reviewers", "standard profile" now read "the paid profile") and voids the second bullet of F5: #404 creates no tracked profile, and `.omp/profiles` stays ignored. The implementer moved from the `slow` role to `task`, so the writer and the acceptance gate no longer share an alias; the cross-vendor question of F8 becomes a property the paid profile must have, not a model chosen here. Detail: [`phase-5.md`](phase-5.md) § Model profiles |

The owner then answered the spec questions marked *Proposal* and
*Owner* in the table further down. Each answer is a decision comment on
its issue:

- The ten proposals written in the specs are accepted as they stand
  (#351, #366, #367, #370, #372, #381 twice, #397 twice, #400), and the
  pilot is woken by a polling loop (#403).
- #401: the volume binding mode is a chart setting; no ClusterRole.
- #404: one model-service key per group of seats.
- #398: minimal images that carry language servers; the browser is a
  separate variant, a new item 32.1 (#415) in M32.
- #368: 5 MB, 200 files and depth 8 per skill; 20 skills and 25 MB per
  offering; deploy-time settings.
- #375: a message waits up to 5 minutes for a wake.
- #135: a group is shown as its full path.

Still open: #364 (only if S20 ends on its fallback), the single-attach
class of the dev cluster (#401), when the orchestra changes cluster
(#405), whether the installed Oh My Pi runs one issue in batch (#403),
and the exact list of language servers (#398 records a reading to
confirm). The rows marked *Plan* are this review's reading of the plan,
not decisions.

## Findings

### Would stop the first run

#### F1 — The pilot is Claude Code, and the milestone skills are written for Oh My Pi

- `.omp/skills/implement-milestone/SKILL.md` § *Spawning in this
  runtime (OMP)* dispatches roles with OMP's `task` tool, and the role
  agents live in `.omp/agents/*.md` with OMP role aliases (`slow`,
  `plan`, `smol`). Claude Code discovers neither `.omp/skills/` nor
  `.omp/agents/`, and no `SKILL.md` or agent definition names Claude
  Code.
- The profile's reviewer and verifier seats resolve to an OpenAI model
  (`.omp/config.yml`: `plan: openai/gpt-6.1-sol`). The gateway serves
  that model on the OpenAI API only (`agent-profile.md` § Models), which
  Claude Code does not speak.
- #403 lists `.omp/skills/` and `.omp/RULES.md` under *Where*, and no
  Claude Code adapter.

Two ways out, for the owner to choose:

1. **Keep ccbox for the pilot** and add to #403: a *Spawning in Claude
   Code* section in the skill, the seven role agents mirrored under
   `.claude/agents/`, and a pilot lineup made of Claude models only.
   Reviews stay cross-vendor against the free implementers (GLM,
   DeepSeek); see F8 for the strong seat.
2. **Make the pilot an ompbox on the standard profile** (Opus session,
   the role table as written, GPT reviewers). Nothing to adapt, and the
   same harness on all five seats. The decision of 2026-12-03 says
   ccbox, so this needs the owner.

#### F2 — The orchestrator's own commits have no path into a protected milestone branch

Issue #402 protects `milestone/*` with one approving review and says the pilot
never pushes to a pull request it will approve. The skill has the
orchestrator commit on the milestone branch in five places, and #403
adds a sixth:

| Orchestrator commit today | Where the skill says so |
|---|---|
| Direct-pipeline edits | § Direct, D2 |
| Fixes after a failed gate, "on the milestone branch" | L5, F7 |
| Documentation sync, status rewrite | Step 4.2 |
| Changelog, notes and retrospective, PR draft | Step 4.4 to 4.6 |
| Conflict resolution at merge | F6; #403 "the pilot resolves trivial conflicts at merge" |
| Bringing `dev` into a long-lived milestone branch | not written anywhere yet |

A merge through the GitHub API cannot resolve a conflict, so "resolves
at merge" means a push by the pilot, which the custody rule forbids.

Proposal for #403: in distributed mode **the pilot writes nothing on a
milestone branch**. Every one of the six becomes an issue or a
follow-up pull request written by an implementer seat and reviewed by
the pilot: a wrap-up issue per milestone (M29, M30 and M31 have no
documentation item today), a "sync from `dev`" pull request opened by an
implementer on request, a conflicting pull request sent back to its
author. The notes file moves from the gitignored `.omp/plans/` to
comments on the tracking issue, where #403 already puts the pilot's
state.

#### F3 — Live rows: who builds, who deploys, who cleans up

43 items have at least one row on the real gateway. Implementers have no
route to a cluster, so each of those issues is two stages with two
owners: the implementer delivers code and tests with CI green; the pilot
proves the live rows after the merge into the milestone branch. Three
things are missing for the second stage.

- **Building the image.** `.github/workflows/console-image.yml` builds
  on a version tag or on `workflow_dispatch` only. The pilot must
  dispatch it on the milestone branch, which needs **Actions: write** on
  the pilot's App; #402 gives both Apps "checks and actions: read".
- **Deploying.** 47 spec comments say "Helm deploys are run by the
  owner: prepare the exact command as a script and hold", and
  `.omp/hooks/pre/safety.js` rejects agent-run `helm upgrade`. It is an
  OMP hook, so it would hold an ompbox pilot and, as far as the
  repository shows, not a ccbox one. The decision of 2026-12-03 lets the pilot deploy to
  the development namespace. #403 must say which rule wins and how the
  guard treats the pilot.
- **Cleaning up.** 47 spec comments repeat "no deletes in an unattended
  run". The pilot is always unattended, every live row creates an agent,
  and `status.md` already lists leftover `smoke-*` agents waiting for
  the owner. Without a rule the development namespace fills until the
  running cap refuses the next row. Proposal: the pilot may delete, in
  the development namespace only, agents it created itself under a
  reserved name prefix (`gate-<issue>-…`); everything else stays
  owner-gated.

Also worth writing down: live rows are serial (one gateway, one sandbox
at a time), so the pilot is the throughput limit of M23 to M28, not the
number of implementers.

#### F5 — The first run needs the `workflows` permission, and two un-ignored paths

- #405 picks M31 as the first autonomous milestone. Item 31.1 (#409)
  modifies `.github/workflows/ci.yml` and `console-image.yml`. Pushing a
  workflow change needs the App's **Workflows** permission, which #402
  grants "only if the image pipeline items need it". It is needed on day
  one, by #409, and later by #397 and #352, which each create a
  workflow.
- #404 creates `.omp/profiles/EnMaaS-free.yml` and
  `EnMaaS-standard.yml` as tracked files; `.gitignore` ignores
  `.omp/profiles`. The item must remove that line or the commit is
  silently empty.

### Cost time or quality

#### F4 — Workstation rules repeated in every spec

A fresh implementer reads its spec literally. These lines are in the
spec comments and are wrong inside the orchestra once 29.5 lands:

| Line in the spec comments | Issues |
|---|---|
| "Pushing a branch and opening a PR each need the owner's explicit permission" | 69 |
| "Do not run `pnpm install` in the container unless the owner grants it" | 52 |
| "Helm deploys are run by the owner" | 47 |
| "Take the cluster lock described in `parallel-sessions.md`" (a file lock in the checkout's shared scratch directory) | 47 |
| "No deletes in an unattended run" | 47 |

The first line already defers to item 29.5; the others do not. Editing
69 comments is the wrong fix. Proposal: one section in `.omp/RULES.md`,
*Inside the coding orchestra*, that names each of these lines and says
what replaces it, and one sentence in both loop prompts: "where a spec
comment repeats a workstation rule, `.omp/RULES.md` § Inside the coding
orchestra wins".

#### F6 — Files the distributed mode must change that #403 does not list

- `docs/development/agent-profile.md` — the skills read every
  repository fact from it, and these sections are workstation-only:
  *Layout* (worktrees under `/workspace/.omp/worktrees`, "the user runs
  `pnpm install` on the host"), *Branching → Integrate* ("with the
  user's explicit OK for each merge"), *Run modes*, *Runtime
  verification* ("Helm deploys are run by the user"), *Tracker*
  ("Tracking/index issue convention: none"), *Wrap-up artifacts* (plan,
  notes and PR draft under the gitignored `.omp/plans/`). #404 touches
  § Models only.
- `AGENTS.md` — the index line for `.omp/RULES.md` ("ALWAYS ask before
  pushing or creating PRs") and the *Parallel sessions* instruction
  (absolute paths to the session-bus state directory, default in `scripts/session-bus/bus.sh`). Every agent loads
  this file first. A sandbox clone lives under `/sandbox`
  (`apps/backend/src/policy/filesystem.ts`), not `/workspace`.

#### F7 — Independent work is locked inside spike-gated milestones

The plan organises work by track, but a milestone is one branch and one
pull request into `dev`, and the skill runs one milestone. Items that
could start today sit in milestones that cannot merge before the M22
spikes and the whole session layer:

| Item | Sits in | Depends on |
|---|---|---|
| 23.9 #397 image pipeline | M23 | nothing |
| 24.6 #398 four images, 24.7 #117 grammars | M24 | 23.9 only |
| 24.8 #274 frontend test leak | M24 | nothing |
| 25.1 to 25.4 (#364 to #367) | M25 | 22.3, 22.6, 30.3 — not the session layer |

Issue #405 already names 23.9 and 24.6 as the fallback first run, which has no
milestone to run in. Proposal for the owner:

- a milestone **Harness images** with 23.9, 24.6 and 24.7;
- 24.8 moved to M31, as its own spec suggests;
- M25 cut in two: **offerings core** (25.1 to 25.4) and **offerings on
  sessions** (25.5 to 25.8).

Otherwise a milestone branch for M25 opened early lives across M23 and
M24 and needs the `dev` syncs of F2.

#### F8 — One strong seat for fourteen issues, and its reviews

The `security` label routes to the strong seat (#402). Outside the
spikes that is 14 issues: all of M30, 23.3, 23.5, 23.6, 25.1, 25.2,
25.4, 27.2, 27.7, 28.4, 29.4 and 29.6. M30 and the offerings track are
planned in parallel and both queue on that one seat; 25.1 and 25.2 are
drawn in the same wave and will run one after the other.

- Capacity: a second strong seat while M30 and the offerings track
  overlap is a cost decision for the owner.
- Review independence: if the strong seat writes with Claude Opus and a
  ccbox pilot reviews with Claude Opus, the cross-vendor rule of
  `agent-profile.md` is lost on exactly the security issues. Answer to
  #404's second open question, as a proposal: the strong seat implements
  with a non-Claude paid model (`gpt-6.1-sol`), so the pilot's reviewers
  stay a different vendor.

#### F9 — Item 22.6 is in another repository

Issue #350 lands in `rh-aiservices-bu/record-store`, and #402 installs both
Apps "on this repository only". No orchestra seat can push there. Either
22.6 stays a workstation item (it has no dependency and can be done
now), or the implementers' App is also installed on `record-store`.

#### F10 — Specs that branch on a spike need the verdict written into them

Several specs say "if the spike concludes X, then …". A fresh session
would have to read the spike record and choose the branch itself, which
is a decision. When a spike or ADR issue merges, the pilot posts a dated
decision comment on each issue it unblocks, or stops and asks the owner
if the verdict re-scopes the item:

| When this lands | Decision comment on |
|---|---|
| 22.1 #345 (S18) | #349, #353, #354, #379, and #368 (file transport) |
| 22.2 #346 (S19) | #349, #352, #356, #368, #376 |
| 22.3 #347 (S20) | #364 |
| 22.5 #349 (ADR-016) | #351, #352, #353, #354, #355, and #357, #373 (who starts the session host) |
| 29.1 #399 (S22) | #389 |

#### F11 — Migration `024` is claimed twice

`phase-5.md` gives `024` to 26.1 (desired state); the spec of #367
(25.4) takes `024` for `provision_requests`. Numbers are "expected, not
reserved", and M25 and M26 may overlap, so this is the collision #403's
reservation rule exists for. Nothing to fix now; it confirms the pilot
must reserve numbers across all open milestone branches, not per
milestone.

#### F12 — Who marks an issue "in work"

Issue #402: "one [label] the pilot sets while an issue is in work". #403: the
loop script "finds the oldest open issue labelled for its seat and not
yet in work, marks it". Each seat has its own label, so two implementers
never compete; the mark only serves restart and resume. Proposal: the
loop sets it (the implementers' App can write issues) and the pilot
clears it at merge.

#### F13 — Browser rows need a seat with a browser

Nine items have browser rows, two of them in the first run (31.2, 31.4).
The orchestra starts on the owner's workstation images, which carry
Chromium (`agent-profile.md` § Runtime verification). #398 keeps a
browser out of the Jukebox-built images. When the orchestra moves to
those images, browser rows have no seat unless one image variant keeps
Chromium.

## What can run, and how wide

Waves are computed from the declared dependencies, inside each
milestone. *Seat* follows #402 (`security` goes to the strong seat).
*Evidence* is what proves the item: CI on the pull request, browser
rows, and rows the pilot runs on the real gateway after the merge. M29
is done from the workstation by definition; its seat column only shows
the shape of the work.

Ready with no spike result and no other milestone: M31 (four issues in
one wave), M30, 23.9 then 24.6 and 24.7, 24.8, 27.7, 22.6, 22.7, and
29.3, 29.4, 29.6 and 29.8 in M29.

Overlaps to sequence inside a wave (same files under *Where*): 25.1 and
25.2 share the console deployment template, `values.schema.json` and
`deployment.md`; the four adapters 28.1a to 28.1d share
`apps/backend/src/config.ts`, `packages/shared/src/harness-binaries.ts`
and `infra/openshell/profiles/`, so they are one wave on paper and four
sequential merges in practice. Across the phase,
`docs/architecture/overview.md` is touched by 27 issues, `api.md` and
`lessons.md` by 19 each, `deployment.md` by 16: these four files are
where merge conflicts will come from, more than the changelog.

### M29

| Wave | Item | Issue | Seat | Evidence | Waits for (other milestones) |
|---|---|---|---|---|---|
| 1 | 29.1 | #399 | pilot or workstation | live spike on the dev gateway | — |
| 1 | 29.3 | #401 | free | CI + pilot live rows | — |
| 1 | 29.4 | #402 | strong (owner creates the Apps) | CI | — |
| 1 | 29.6 | #404 | strong | CI | — |
| 1 | 29.8 | #323 | free | CI | — |
| 2 | 28.4 | #389 | strong | CI + pilot live rows | — |
| 2 | 29.2 | #400 | owner with the pilot (owner-run install) | CI + pilot live rows | — |
| 2 | 29.5 | #403 | free | CI | — |
| 3 | 29.7 | #405 | owner with the pilot (owner-led live run) | CI + pilot live rows | — |

### M30

| Wave | Item | Issue | Seat | Evidence | Waits for (other milestones) |
|---|---|---|---|---|---|
| 1 | 30.1 | #275 | strong | CI | — |
| 1 | 30.2 | #343 | strong | CI + pilot live rows | — |
| 2 | 30.3 | #342 | strong | CI + pilot live rows | — |

### M31

| Wave | Item | Issue | Seat | Evidence | Waits for (other milestones) |
|---|---|---|---|---|---|
| 1 | 31.1 | #409 | free | CI | — |
| 1 | 31.2 | #410 | free | CI + browser | — |
| 1 | 31.3 | #411 | free | CI | — |
| 1 | 31.4 | #412 | free | CI + browser | — |

### M22

| Wave | Item | Issue | Seat | Evidence | Waits for (other milestones) |
|---|---|---|---|---|---|
| 1 | 22.1 | #345 | pilot or workstation | live spike on the dev gateway | — |
| 1 | 22.3 | #347 | pilot or workstation | live spike on the dev gateway | — |
| 1 | 22.4 | #348 | — (obsolete, to close) | — | — |
| 1 | 22.6 | #350 | free (other repository) | CI | — |
| 1 | 22.7 | #408 | free | CI + pilot live rows | — |
| 2 | 22.2 | #346 | pilot or workstation | live spike on the dev gateway | — |
| 3 | 22.5 | #349 | free | CI | — |

### M23

| Wave | Item | Issue | Seat | Evidence | Waits for (other milestones) |
|---|---|---|---|---|---|
| 1 | 23.1 | #351 | free | CI | 22.5 |
| 1 | 23.9 | #397 | free | CI | — |
| 2 | 23.2 | #352 | free | CI | 22.2, 22.5 |
| 2 | 23.3 | #353 | strong | CI + pilot live rows | 22.1, 22.5 |
| 3 | 23.7 | #357 | free | CI + pilot live rows | — |
| 4 | 23.4 | #354 | free | CI + pilot live rows | 22.1, 22.5 |
| 5 | 23.5 | #355 | strong | CI + pilot live rows | 22.5 |
| 6 | 23.6 | #356 | strong | CI + pilot live rows | 22.2 |
| 7 | 23.8 | #358 | free | CI | — |

### M24

| Wave | Item | Issue | Seat | Evidence | Waits for (other milestones) |
|---|---|---|---|---|---|
| 1 | 24.1 | #359 | free | CI + browser | 23.5 |
| 1 | 24.6 | #398 | free | CI + pilot live rows | 23.9 |
| 1 | 24.8 | #274 | free | CI | — |
| 2 | 24.2 | #360 | free | CI + pilot live rows | 23.6 |
| 2 | 24.3 | #361 | free | CI + browser | 23.4 |
| 2 | 24.4 | #362 | free | CI + pilot live rows | 23.5 |
| 2 | 24.7 | #117 | free | CI + pilot live rows | — |
| 3 | 24.5 | #363 | free | CI + pilot live rows | — |

### M25

| Wave | Item | Issue | Seat | Evidence | Waits for (other milestones) |
|---|---|---|---|---|---|
| 1 | 25.1 | #364 | strong | CI + pilot live rows | 22.3 |
| 1 | 25.2 | #365 | strong | CI | 22.6 |
| 2 | 25.3 | #366 | free | CI + pilot live rows | — |
| 3 | 25.4 | #367 | strong | CI + pilot live rows | 22.6, 30.3 |
| 4 | 25.5 | #368 | free | CI + pilot live rows | 22.2 |
| 5 | 25.6 | #369 | free | CI + browser + pilot live rows | 22.6 |
| 6 | 25.7 | #370 | free | CI + browser + pilot live rows | — |
| 7 | 25.8 | #371 | free | CI + pilot live rows | — |

### M26

| Wave | Item | Issue | Seat | Evidence | Waits for (other milestones) |
|---|---|---|---|---|---|
| 1 | 26.1 | #372 | free | CI + pilot live rows | 23.4 |
| 2 | 26.2 | #373 | free | CI + pilot live rows | 23.4 |
| 3 | 26.3 | #374 | free | CI + pilot live rows | 24.3 |
| 3 | 26.4 | #375 | free | CI + pilot live rows | 23.5 |
| 4 | 26.5 | #376 | free | CI + pilot live rows | 22.2 |
| 5 | 26.6 | #377 | free | CI + pilot live rows | — |

### M27

| Wave | Item | Issue | Seat | Evidence | Waits for (other milestones) |
|---|---|---|---|---|---|
| 1 | 27.1 | #378 | free | CI + pilot live rows | 22.6, 23.2, 23.4, 23.6, 23.9 |
| 1 | 27.2 | #379 | strong | CI + browser + pilot live rows | 22.1, 23.3, 23.5, 24.1 |
| 1 | 27.3 | #380 | free | CI + browser | 24.3, 25.3 |
| 1 | 27.7 | #135 | strong | CI + browser | — |
| 2 | 27.4 | #381 | free | CI + pilot live rows | — |
| 2 | 27.5 | #382 | free | CI + pilot live rows | 22.6, 25.7 |
| 3 | 27.6 | #383 | free | CI + pilot live rows | — |

### M28

| Wave | Item | Issue | Seat | Evidence | Waits for (other milestones) |
|---|---|---|---|---|---|
| 1 | 28.1a | #384 | free | CI + pilot live rows | 23.2, 23.4, 23.6, 24.6, 26.5 |
| 1 | 28.1b | #385 | free | CI + pilot live rows | 23.2, 23.4, 23.6, 24.6, 26.5 |
| 1 | 28.1c | #386 | free | CI + pilot live rows | 23.2, 23.4, 23.6, 24.6, 26.5 |
| 1 | 28.1d | #387 | free | CI + pilot live rows | 23.2, 23.4, 23.6, 24.6, 26.5 |
| 1 | 28.2 | #271 | free | CI + pilot live rows | 23.5, 26.1 |
| 1 | 28.3 | #388 | free | CI + pilot live rows | 23.1, 23.5 |
| 1 | 28.5 | #390 | pilot or workstation | CI + pilot live rows | 23.5, 23.6, 25.1 |
| 2 | 28.6 | #391 | free | CI + pilot live rows | — |

## Open questions in the specs

57 questions remain in the specs' *Open questions* sections. An issue
with an open question is Full, and the skill wants it answered before
execution. Most are not owner decisions:

- **Plan** — already answered by the plan row or another issue; a
  decision comment can close it.
- **Proposal** — the spec proposes an answer; the owner can accept in
  bulk.
- **Owner** — a real decision with no proposal.
- **Spike** — a spike or ADR answers it (see F10).
- **Code** — answered below from the repository.
- **Check** — one command on an image or one setting to look at.
- **Blueprint** — technical; the blueprint agent settles it from code.

| Issue | Question | Kind | Answer or what settles it |
|---|---|---|---|
| #117 24.7 | Image or run-time approach | Plan | The plan row says "in the ompbox image built here" |
| #135 27.7 | Ambiguous username | Plan | "Never resolves silently": refuse with a typed error |
| #135 27.7 | Display form for groups | Owner | — |
| #271 28.2 | Caps per pod or shared | Plan | "Socket caps counted across pods" |
| #271 28.2 | A third replica | Blueprint | — |
| #323 29.8 | Ownership flag on every converge | Blueprint | The owner reviews the pull request |
| #342 30.3 | Refuse or warn at registration | Plan | Refuse where the harness is known, warn at registration |
| #345 22.1 | Profile `protocol` for a WebSocket upgrade | Spike | S18 itself |
| #346 22.2 | Does the pinned ocbox image have `opencode acp` | Check | One command in the image |
| #351 23.1 | Event size cap; split or reject | Proposal | 256 KiB; split or reject goes into ADR-016 |
| #352 23.2 | File-system or terminal delegation | Spike | S19 |
| #353 23.3 | A request with no `Origin` header | Code | See below |
| #353 23.3 | Where the credential is minted | Blueprint | — |
| #354 23.4, #357 23.7, #373 26.2 | Who starts the session host | Spike | ADR-016 (22.5) |
| #357 23.7 | Executable name and path | Blueprint | Fixed by 23.2, which lands first |
| #361 24.3 | Own columns or a source marker | Blueprint | — |
| #364 25.1 | `azp` as the only distinction on the fallback | Owner | Only if S20 ends on the fallback |
| #365 25.2 | Console egress and a NetworkPolicy to extend | Code | See below |
| #366 25.3 | How strict the baseline check is | Proposal | Every platform grant present, no added write path |
| #367 25.4 | Status for an unsupported offering | Proposal | 422 |
| #368 25.5 | Size and count bounds per skill | Owner | — |
| #368 25.5 | Delivery path if S18 says *exec* | Spike | S18 |
| #370 25.7 | Publish the client as an image | Proposal | Not in this item |
| #372 26.1 | 200 with a transitional status, or 202 | Proposal | 200 |
| #372 26.1 | How long a route may wait | Blueprint | — |
| #374 26.3 | Name of the system actor in audit lines | Blueprint | Record it in ADR-018 |
| #375 26.4 | How long a message waits for a wake | Owner | — |
| #376 26.5 | Offer a summary when resume fails | Plan | Not in this item |
| #378 27.1 | Hermes model endpoint: environment or file | Check | Hermes documentation; not looked up here |
| #381 27.4 | Which harnesses get a memory directory | Proposal | Hermes only |
| #381 27.4 | Named save points | Proposal | Yes, if free |
| #384 to #387 28.1 | One adapter fact each | Spike | Each issue starts by recording the wire |
| #388 28.3 | Attributing proxy counts to an agent | Blueprint | Boundary review |
| #388 28.3 | Budgets | Plan | Later |
| #389 28.4 | The renewal mechanism | Spike | S22 |
| #389 28.4 | Where long-lived material lives | Plan | #402: a Secret only the token service reads |
| #390 28.5 | User-scoped token for a service | Spike | S23 |
| #397 23.9 | One workflow or one per harness | Proposal | One, with an input and a matrix |
| #397 23.9 | Publish the base image | Proposal | Yes |
| #398 24.6 | Development tools in the images | Owner | A short list in the pull request |
| #398 24.6 | A browser variant | Owner | See F13 |
| #399 29.1 | GitHub App through the supervisor's substitution | Spike | S22 itself |
| #400 29.2 | Shared realm or its own | Proposal | Same realm, separate clients |
| #401 29.3 | Single-attach class on the dev cluster | Owner | — |
| #401 29.3 | Can the console read storage classes | Code | See below |
| #402 29.4 | Does an App's review satisfy the required approval | Check | See below; the dry run proves it |
| #403 29.5 | Oh My Pi without interaction, exiting when done | Check | See below |
| #403 29.5 | Pilot continuous or woken | Proposal | Woken by a loop; see the drafts |
| #404 29.6 | Several keys for one owner | Owner | — |
| #404 29.6 | Paid model of the strong seat | Proposal | F8 |
| #405 29.7 | When the orchestra moves clusters | Owner | After 29.3 |
| #408 22.7 | A dependency excluding Node 26 | Code | See below |

### Answers from the repository

- **#353 — no `Origin` header.** `apps/backend/src/auth/origin.ts:14`
  (`isSameOrigin`, used by the auth plugin) accepts a request without
  `Origin` only when `Sec-Fetch-Site` is `same-origin`; a non-browser
  client that sends neither header is refused with `origin_mismatch`.
  `checkUpgradeOrigin` at `:33`, used by the raw upgrade dispatcher,
  accepts a missing `Origin`. So a session host dialling the upgrade
  listener passes the Origin rule as it stands and is authenticated by
  the channel credential alone; a channel carried by a normal route
  would need its own exemption.
- **#365 — console egress.** The chart ships one NetworkPolicy,
  `postgresql-networkpolicy.yaml`, ingress-only for the database. There
  is no egress policy on the console pod to extend. Whether the cluster
  itself lets the pod reach the source host is a live check.
- **#401 — reading storage classes.** The console's Role
  (`infra/helm/agents-jukebox/templates/console-role.yaml`) is
  namespaced: one ConfigMap and PersistentVolumeClaims. StorageClass is
  cluster-scoped, so reading the binding mode needs a ClusterRole the
  chart does not have. The binding mode has to be a setting, unless the
  owner accepts a cluster-scoped read. The access mode is hard-coded at
  `apps/backend/src/agents/volumes.ts:147`
  (`accessModes: ['ReadWriteMany']`).
- **#408 — Node 26.** 188 packages in `pnpm-lock.yaml` declare a Node
  range; a scripted read found none that excludes 26. The root
  `package.json` pins `>=22.23.3 <23.0.0` and `.nvmrc` `v22.23.3`, both
  already in the item. CI on Node 26 remains the proof.

### Answers from documentation (to confirm on the real thing)

- **#403 — Oh My Pi in batch.** Oh My Pi is a fork of Pi, and Pi has a
  print mode (`-p`) that runs without the terminal interface, plus JSON
  and RPC modes
  ([Pi 0.12.0 release notes](https://pi.dev/news/releases/0.12.0),
  [Pi README](https://cdn.jsdelivr.net/npm/@mariozechner/pi-coding-agent@0.64.0/README.md)).
  Whether the Oh My Pi version on the ompbox image keeps the flag, and
  whether it runs tool calls to completion before exiting, is one
  `omp --help` and one trial away. Not confirmed here.
- **#402 — an App's approval.** GitHub's documentation says required
  approvals come from "people with write or admin permissions"
  ([GitHub Docs](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/approving-a-pull-request-with-required-reviews)).
  A GitHub community answer states that reviews from a dedicated GitHub
  App or a machine user count, unlike those of `github-actions[bot]`
  ([discussion 181487](https://github.com/orgs/community/discussions/181487)).
  That is a community answer, not a guarantee: the dry run in #402 is
  the proof, and the machine account stays the fallback.

## Drafts for item 29.5

Starting points for #403, written to be argued with. They assume the
proposals of F2, F3 and F4.

### Implementer loop — fixed prompt, one issue, fresh session

```text
You are implementer seat <seat> of the agents-jukebox coding orchestra.
You have one issue: #<N>. You have no memory of any other issue.

1. Read AGENTS.md, .omp/RULES.md (§ Inside the coding orchestra wins
   over any workstation rule repeated in a spec comment), and
   docs/development/agent-profile.md.
2. Read issue #<N>: the body, the latest "Spec" comment, every
   "Decision" comment, and every comment after them. Decisions override
   the spec; the spec overrides the body.
3. If a pull request for #<N> already exists, you are resuming: read
   its diff, its reviews and its checks, and continue from there.
4. Work on the branch the pilot named, cut from the milestone branch.
   Use only the migration, ADR and spike numbers a decision comment
   reserved for you.
5. Run the single-issue skill. Run the scoped gate before you push.
6. Push the branch and open a pull request against the milestone
   branch. Do not touch CHANGELOG.md: put your entry in the pull
   request description under "Changelog:".
7. Answer review comments with commits on the same branch. Never
   approve, never merge, never close an issue, never push anywhere else.
8. Stop and comment on the issue, then exit, when: the spec contradicts
   the code; a question needs the owner; a model or a permission is
   refused; you would need a cluster, a secret, or another repository.
   Do not work around a refusal and do not edit your own configuration.
```

### Pilot — woken by a loop, state in GitHub

The pilot does not need to run continuously. A small script polls
GitHub every few minutes (new or updated pull requests on
`milestone/*`, finished checks, new comments on the tracking issue) and
starts a fresh pilot session only when something changed. No model is
called while nothing moves, and the pilot restarts with a clean context
every time, which #403 already requires.

```text
You are the pilot of the agents-jukebox coding orchestra, orchestrator
of implement-milestone in distributed mode. Your state is the tracking
issue #<T> and GitHub itself; trust nothing you remember.

On each wake:
1. Read the tracking issue: approved plan, current wave, reserved
   numbers, notes. If the plan is not approved by the owner, stop.
2. For each open pull request of the wave: wait for its checks; review
   it with fresh reviewer sub-agents, one dimension each; request
   changes or approve. You never push to a pull request.
3. Merge approved pull requests in plan order, one at a time. After
   each merge, check the milestone branch's own CI.
4. For an issue with live rows: dispatch the image build on the
   milestone branch, take the cluster lock, deploy to the development
   namespace, run the rows starting with the egress preflight, delete
   only the gate agents you created, release the lock, and post the
   evidence on the issue.
5. When a spike or ADR issue merges, post the decision comment its
   dependants need, or stop and ask the owner if it re-scopes them.
6. Start the next wave: reserve numbers, post them as decision
   comments, label each issue for a seat (security -> strong).
7. Append to the tracking issue what changed and what you are waiting
   for. A question for the owner blocks one issue, never the wave.

You never merge into dev or main, never touch the stable namespace,
and never write on a milestone branch yourself.
```

### Conflict points

| Point | Rule |
|---|---|
| Changelog | No pull request edits `CHANGELOG.md`. Each carries a `Changelog:` paragraph; the wrap-up issue assembles them |
| Migration, ADR and spike numbers | Reserved by the pilot per wave, across every open milestone branch, as decision comments (F11) |
| `overview.md`, `api.md`, `lessons.md`, `deployment.md` | Two issues that both edit one of them never share a wave unless their sections differ; the plan says which |
| `packages/shared` exports, `config.ts` | Same rule; the four adapters of 28.1 merge one at a time |
| `status.md` | Wrap-up issue only, as today |

## For the owner

Decisions this review is waiting on, in the order they block:

1. F1 — ccbox pilot with Claude Code adapters, or an ompbox pilot.
2. F3 — may the pilot dispatch image builds, deploy to the development
   namespace, and delete its own gate agents there.
3. F2 — the pilot writes nothing on milestone branches; wrap-up becomes
   an issue.
4. F5 — Workflows permission for the implementers' App from the first
   run; Actions: write for the pilot's App.
5. F7 — a Harness images milestone, 24.8 into M31, M25 in two.
6. F8 — the strong seat's model, and whether to add a second strong
   seat.
7. F9 — 22.6 from the workstation, or the App on `record-store`.
8. The *Proposal* and *Owner* rows of the question table.
