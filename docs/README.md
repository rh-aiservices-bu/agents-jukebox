# agents-jukebox documentation

This directory is the project's memory. Each artifact answers one question;
keep them separate and keep them current. Obsolete documentation is actively
harmful — prune it.

| Artifact | Question it answers | Where |
|---|---|---|
| Architecture overview | How does the system work? | [`architecture/overview.md`](architecture/overview.md) |
| Harness image contract | What must any harness image provide, and how is it checked? | [`architecture/harness-image-contract.md`](architecture/harness-image-contract.md) |
| Target architecture (north star) | Where is the system going? | [`architecture/target-architecture.md`](architecture/target-architecture.md) — proposed direction, not shipped behaviour |
| Console API | Which agent routes exist, who may call them, what they answer? | [`architecture/api.md`](architecture/api.md) |
| Provisioning guide | How does a client create an agent from an offering document? | [`architecture/provisioning-guide.md`](architecture/provisioning-guide.md) |
| End-user guide — GitHub access | How do I let my agent work on a private repository? | [`user-github-access.md`](user-github-access.md) |
| Decision records | Why is it this way? | [`architecture/adrs/`](architecture/adrs/) |
| Roadmap | What are we building, in what order? | [`project/overall-plan.md`](project/overall-plan.md) |
| Detailed phase plan | What exactly does the current phase build, in what order? | [`project/plans/phase-<N>.md`](project/plans/phase-3.md) — one per phase, created after the previous phase finishes, revised with the user before execution, then mirrored as GitHub milestones and issues; Phase 4 is the section in [`project/overall-plan.md`](project/overall-plan.md) (there is no `phase-4.md`); Phase 5 is [`project/plans/phase-5.md`](project/plans/phase-5.md), proposed and not yet mirrored |
| Lessons | What did the platform teach us that we must not re-discover? | [`project/lessons.md`](project/lessons.md) — verified facts, append-mostly |
| Status | Where are we right now? | [`project/status.md`](project/status.md) |
| Spikes | What is unverified, and what did we learn? | [`project/spikes/`](project/spikes/) |
| Workflow | How do we work? | [`../CONTRIBUTING.md`](../CONTRIBUTING.md); several sessions on one checkout: [`development/parallel-sessions.md`](development/parallel-sessions.md) |
| Coding orchestra | How does a milestone run across sandboxes? | [`development/coding-orchestra.md`](development/coding-orchestra.md) — the distributed mode of the milestone skills (#403) |
| Changelog | What changed? | [`../CHANGELOG.md`](../CHANGELOG.md) |

## Rules

- **Context file stays lean.** `AGENTS.md` is index + invariants + instructions
  only. Knowledge belongs here, pointed at from there. If a sentence in the
  context file could be derived by reading a document in this directory,
  move the sentence here.
- **ADRs are admission-gated.** A decision record exists only if a future
  engineer or agent could plausibly get it wrong at real cost without it.
  One short file per decision: context, options, choice, consequences,
  status (`decided` / `provisional` / `superseded by ADR-X`).
- **Spikes are recorded, and their artifact is kept when it is
  product-shaped (owner, 2026-12-09).** Every reality check gets a file under
  `project/spikes/`: the question, the assumption it gates, the method,
  success criteria, and — after running it — the findings and the design
  impact. An unrun spike gates the surfaces that depend on it. A spike that
  produces product-shaped code is **not** thrown away: the code lands in the
  repository (a workspace or module), with tests and a way to run it, and the
  record points at it. A throwaway is for a measurement (a probe script, a
  timing run), never for an interface; if the outcome is meant to be
  demonstrable or comparable, build it in the tree from the start.
- **Status is disposable.** `project/status.md` is rewritten constantly,
  never archived; durable facts move to `project/lessons.md`. Everything
  else is append-mostly.
- **Superseding, not deleting.** A superseded ADR stays in the tree with
  a notice at the top pointing at its successor; the facts it verified
  move to `project/lessons.md`.
- **Per-area context files** (`frontend/AGENTS.md`, `backend/AGENTS.md`, ...)
  arrive with the code structure (M0) and hold only that area's specifics.
