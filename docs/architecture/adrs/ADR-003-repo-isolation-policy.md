# ADR-003 — Repo isolation: whole PVC + per-sandbox filesystem policy

Status: decided, load-bearing assumption gated by spike S2 (2026-10-09)

## Context

ccbox's invariant "a session sees exactly one repository" was enforced by
bind lists (only the project dir is mounted). With a shared repos PVC
mounted into every sandbox (ADR-002), the mount no longer enforces
isolation — the policy layer must.

## Options considered

1. **Whole PVC read-write + per-sandbox filesystem policy** pinning the
   working repository.
2. **Per-repo subPath mounts only**: the repos root is never mounted in
   worker sandboxes.
3. **Whole PVC, no policy**: every agent sees every repo.

## Decision

Option 1. Every worker mounts the repos PVC read-write at `/sandbox/repos`;
each sandbox carries a per-create OpenShell filesystem policy pinning its
working repository.

## Why

- Declarative filesystem policy is verifiable and formally checked by
  OpenShell's prover — arguably stronger than bind lists.
- Option 2 is strictest but sessions cannot clone or create repos; every
  clone is a UI round-trip.
- Option 3 discards what ccbox exists for: any agent reads every other
  repo's `.env`.

## Consequences

- This is the load-bearing assumption of the project. If the policy shape
  proves impractical (spike S2), fall back to option 2 plus
  clone-via-UI-only.
- Clones and pushes run through a dedicated one-shot "clone sandbox" with
  git provider credentials attached per endpoint — credentials never touch
  the console backend and never appear in worker sandboxes.
- Two workers on the same repo are allowed (matches ccbox multi-session
  behavior). Git worktrees are the intended conflict-avoidance mechanism;
  the console may warn when launching a second worker on a repo that
  already has one running. Branch/index/commit races remain the user's
  responsibility.
