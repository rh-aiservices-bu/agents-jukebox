# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.

Updated: 2026-10-09 (adaptation sweep: skills/agents synced to this repo)

## Current phase / milestone

Phase 0 — **M0 (Skeleton + reality checks)** — not started.

## Done

- Founding brainstorm complete; all architecture decisions made (ADR-001
  through ADR-006).
- OpenShell v0.1.3 docs verified for: caller PVC mounts, templates,
  provider credential injection, ConfigMap-mount prohibition.
- GitHub repo (`rh-aiservices-bu/agents-jukebox`, private), `dev` default
  branch, branch protection on `main`/`dev`, workflow formalized in
  `CONTRIBUTING.md`.
- `.omp/RULES.md`: commit freely; ask before push/PR (user decision).
- M0 fully tracked: issues #1–#9 (spikes, dependency-ordered: S5 → S4 →
  S2 → S3/S6/S1; S7/S8 with their features) and #9 (skeleton: pnpm
  workspace, Biome, Vitest, CI, Helm chart, per-area AGENTS.md) — all in
  the "M0 - Skeleton + reality checks" milestone. #11 adds spike S9
  (Kata runtime class, optional hardening, extends S4/S5 cluster access).

## In progress

- Nothing.

## Next

- Cut `milestone/m0-foundations` from `dev`; run plan-milestone over
  #1–#9. Suggested order: #9 first (quality gate + CI), then #1 (S5,
  cluster), then #2/#3 (S4/S2).

## Known limitations / open questions

- All spikes open (S1–S8); S2 is load-bearing for repo isolation.
- No code yet — repository contains documentation only.
- Per-area context files (`frontend/AGENTS.md`, `backend/AGENTS.md`) arrive
  with the M0 code structure.

## Recent notable changes

- 2026-10-09: adaptation sweep — skills and agents adapted from the
  emauria project rewritten for this repo (plan-milestone body restored;
  verify/domain-rules/test-ui/boundary-reviewer rewritten; emauria-only
  skills removed; agent profile created at
  `docs/development/agent-profile.md`); CONTRIBUTING link and AGENTS.md
  index fixed; `.gitignore` added.
- 2026-10-09: documentation restructure into
  `docs/architecture/{overview,adrs/}` + `docs/project/{overall-plan,status,spikes/}`
  (progressive disclosure; `AGENTS.md` reduced to index + invariants +
  instructions).
