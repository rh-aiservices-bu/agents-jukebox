# ADR-003 — Repo isolation: whole PVC + per-sandbox filesystem policy

> **Superseded by [ADR-010](ADR-010-agent-entity-and-storage.md) (2026-10-22).** Isolation is now a volume boundary (one PVC per agent) with a mandatory per-sandbox policy granting that volume, not a policy pinning one repo on a shared PVC. The verified policy constraints (startup-only, prover limits, `/dev/pts`) remain valid: see `docs/project/lessons.md`.
>
> **Amended (2026-10-22, #68):** the state dirs are now pre-created by the image, and ompbox's dir is `/sandbox/.omp`; see `lessons.md`.

Status: decided + spike-verified (spike S2 **go**, 2026-10-10 — per-sandbox
filesystem policy pins the working repo, enforced under `hard_requirement`,
prover `within_boundary`)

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

- This is the load-bearing assumption of the project. Spike S2 verified it
  go (2026-10-10): a per-sandbox policy pinned `/sandbox/repos/repo-a`
  read-write on OpenShell 0.1.3/k8s, denied every read/write outside it
  (sibling repo, PVC root, `/.openshell`), kept `/tmp` writable, and
  enforced under `hard_requirement` (fail-closed verified; `best_effort`
  showed identical enforcement on a healthy kernel, with no silent drop).
  If a future environment invalidates the shape, fall back to option 2
  plus clone-via-UI-only. Three verified constraints shape the launch
  paths: filesystem-policy changes require sandbox recreate (never live
  — `policy set` additions save but do not take effect, removals and
  Landlock changes are rejected); the prover 0.1.3 cannot verify a
  boundary-vs-candidate filesystem addition (any non-identical path pair
  returns `unsupported`/`unresolved_filesystem_path`), so consoles must
  generate byte-identical boundaries or treat extra-path candidates as
  unproven; and driver HOME on the k8s path is `/sandbox`, so harness
  state dirs (`.claude`, `.omp/agent`) do not pre-exist and must be
  listed in `read_write` (or grant `/sandbox`).
- Clones and pushes run through a dedicated one-shot "clone sandbox" with
  git provider credentials attached per endpoint — credentials never touch
  the console backend and never appear in worker sandboxes.
- Two workers on the same repo are allowed (matches ccbox multi-session
  behavior). Git worktrees are the intended conflict-avoidance mechanism;
  the console warns when launching a second worker on a repo that
  already has one running — implemented M4 (#43/#44, 2026-10-19) as an
  advisory, non-blocking launch-form Alert over the polled sandbox rows
  (exact `agents-jukebox.io/launch` label-value match, refreshed before
  the POST, which proceeds regardless), with the guidance line
  "Multiple workers on this repo — use git worktrees to avoid
  conflicts." Branch/index/commit races remain the user's
  responsibility; the warning documents the mechanism, it does not
  enforce it.
- **Addendum (2026-10-16, M2 #27 re-run): `read_write` must include
  `/dev/pts`.** Tmux cannot run under a policy without it — deny-by-default
  Landlock denies `posix_openpt`/`openpty`, every tmux window fork fails
  with the misleading error text "fork failed: Permission denied" (the
  real cause is the missing path, not a permission fault). Root-caused in
  the 2026-10-13 S3 re-run (`docs/project/spikes/S3-terminal-streaming.md`);
  the S2 denial matrix missed it because the spike probed file paths on
  the PVC only, never a PTY allocation. `composePolicy` (`apps/backend/src/policy.ts`)
  emits `/dev/pts` read-write as the fifth rw baseline on every launch —
  the terminal bridge's prerequisite (ADR-004/#27 `term.ts` documents the
  dependency).

## Addendum (2026-10-20, M4 wrap-up ratification): "running" phases

The M4 second-worker warning (#43/#44) must decide which sandbox phases
count as "a worker is running on this repo". The ratified definition: the
positive list `provisioning + starting + ready` — the exact list the
gateway's own lifecycle transitions through toward `ready`. Terminal
phases (`stopped`/`completed`/`error`) never warn. Crucially, the list is
NOT `!TERMINAL`: `deleting`/unspecified/unknown phases are neither
terminal nor running, so an inverse of the terminal set would warn on
rows the gateway is tearing down or has not yet classified. Implemented
as `RUNNING_PHASES` (`apps/frontend/src/lib/workers.ts`), a
`Partial<Record<SandboxPhase, true>>` literal — a set-keyed lookup with
absence reading as "not running" (the repo's ts-set-map rule, precedent
`TERMINAL_PHASES`). Future consumers of "is a worker on repo R" must
reuse the positive list, not re-derive it from the terminal set.

Live-verified 2026-10-19 (M4 legs): the warning rendered over three
simultaneous workers on `hello-world3` (ompbox+ocbox+ccbox), and a
terminal-phase row never surfaced the warning.
