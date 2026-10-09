# CONTRIBUTING.md — agents-jukebox

## Branch model

| Branch | Role |
|---|---|
| `main` | **Release branch.** Always shippable. Only release PRs from `dev` land here; every merge is followed by a release version tag. |
| `dev` | **Default branch and integration branch.** All development flows through it. CI runs the full quality gate on every PR into `dev`. |
| `milestone/<name>` | One branch per milestone, cut from `dev`. All milestone work lands here; merged back to `dev` via PR. |
| `fix/<name>`, `spike/<name>` | Ad-hoc branches from `dev` for bug fixes and spikes; same PR path into `dev`. |

- `main` and `dev` are protected: no direct pushes. Everything goes through PRs.
- Never commit directly to `dev` or `main`.

## Workflow

1. **Issues.** Every unit of work is a GitHub issue — features, fixes, spikes.
   Spikes (the S1–S8 list in `docs/project/spikes/`) get their own issue when
   they are picked up; the issue records the findings and the decision.
2. **Milestones.** Issues are grouped into GitHub milestones. One milestone =
   one shippable increment with a goal stated in the milestone description.
3. **Milestone branch.** When a milestone starts, create
   `milestone/<milestone-name>` from `dev`.
4. **Plan and implement.** Use the project skills in `.omp/skills/`:
   `plan-milestone` turns the milestone's issues into an executable plan
   (ordered, dependencies mapped); `implement-milestone` executes the plan
   issue by issue with review and verification. Individual ad-hoc tasks use
   `implement`.
5. **PR to `dev`.** When the milestone is done, open a PR from
   `milestone/<name>` into `dev`. The PR description links the milestone and
   the issues it closes. Review before merge; the quality gate (lint,
   typecheck, tests; browser verification for UI; real-gateway exercise for
   sandbox behavior — see `AGENTS.md` § Verification) must pass.
6. **Release.** When `dev` has accumulated releasable work, open a PR from
   `dev` into `main`, merge it, then tag the release
   (`git tag -a vX.Y.Z -m "..." && git push origin vX.Y.Z`). Release notes
   summarize the milestones included. `main` is only ever advanced by release
   PRs, and each release PR is followed immediately by its version tag.
7. **Bug fixes.** `fix/<name>` from `dev`, PR back into `dev`. If a fix must
   ship immediately, it lands in `dev` first, then rides the release PR (or
   an early release) into `main`. Cherry-picking directly into `main` is not
   allowed.

## Versioning

Semantic versioning (`X.Y.Z`) on the release tag. `0.x` while pre-1.0.

## Commits and PRs

- Imperative mood, one logical change per commit.
- PR titles follow the branch purpose; the description states what changed
  and how to verify it (run command + expected observable result).
- Reference issues with closing keywords (`Closes #N`) in the PR body.
