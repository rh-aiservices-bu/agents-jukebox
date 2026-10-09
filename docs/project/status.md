# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.

Updated: 2026-10-09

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

## In progress

- Nothing.

## Next

- M0: quality-gate skeleton (workspace, lint, typecheck, tests, CI, Helm
  path) + spikes S4/S5 on the cluster.

## Known limitations / open questions

- All spikes open (S1–S8); S2 is load-bearing for repo isolation.
- No code yet — repository contains documentation only.
- Per-area context files (`frontend/AGENTS.md`, `backend/AGENTS.md`) arrive
  with the M0 code structure.

## Recent notable changes

- 2026-10-09: documentation restructure into
  `docs/architecture/{overview,adrs/}` + `docs/project/{overall-plan,status,spikes/}`
  (progressive disclosure; `AGENTS.md` reduced to index + invariants +
  instructions).
