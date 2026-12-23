# ADR-005 — Single-user v1, all five harnesses, PatternFly TypeScript stack

> **Superseded (2026-10-22):** the single-user scope by [ADR-011](ADR-011-users-ownership-sharing-admin.md); the stack/UI parts and the frontend mirror rule by [ADR-013](ADR-013-single-image-postgresql-ui-pattern.md). Kept: PatternFly + TypeScript, all five harnesses, Keycloak as issuer (ADR-007).
>
> **Amended (2026-10-22, #68):** the "claude under `/home/coder/.local`" consequence below is stale. The M6 6.1 image rework relocates `claude` to `/usr/local/bin` (Landlock needs `/home` ungranted for the arbitrary sandbox uid) and bakes a per-harness `/etc/codebox/sandbox-state-dirs` manifest; see `docs/project/lessons.md` § ccbox images and the [ADR-010](ADR-010-agent-entity-and-storage.md) note.

Status: decided (2026-10-09) · IdP decision spike-verified (spike S1
**go**, 2026-10-10; record: ADR-007) · S8 consequence spike-verified
(spike S8 **go**, 2026-10-10)

## Context

The console needs a scope for v1: users, harness coverage, UI stack.

## Options considered

- **Users**: personal single-user vs team with namespace-per-user vs
  self-serve multi-user.
- **Harness coverage**: one (OpenCode) vs two vs all five ccbox images.
- **Stack**: TypeScript full-stack vs Go+React vs Python+React.

## Decision

- Personal, single-user v1: OIDC via **Keycloak** (spike S1: the platform-side RHBK instance — OpenShift OAuth issues only opaque tokens with no JWKS, unusable by the gateway's OIDC mode; config documented in #13), one namespace, no RBAC mapping. Leaves room to grow.
- All five harnesses at launch, via five sandbox templates (one per ccbox
  image — hard invariant, ADR-002).
- Frontend: React + **PatternFly** (not shadcn/ui), xterm.js for terminals.
  Backend: Node/TypeScript with `@nvidia/openshell-sdk`. One language across
  UI and backend; PatternFly is the OpenShift-native look.

## Consequences

- Multi-user is a later milestone; no RBAC design in v1, but the OIDC
  source must be chosen so group mapping can arrive without rework (S1).
- Five templates means 5× the provider-profile adaptation work (spike
  S8, verified go 2026-10-10): profiles are adapted per harness and
  cannot be shared blindly — each names the real CLI binary paths inside
  its image (discovered read-only via the quay.io registry API: ccbox
  claude under `/home/coder/.local`, opencode/qwen/codex npm-globally,
  omp native) and the real API endpoint hosts. One complete profile
  (`m8-ccbox-claude-maas`, MaaS gateway host:443 `/v1/**`) verified
  end-to-end: placeholder-only env in the sandbox, the real credential
  substituted only at the profile-authorized endpoint, deny-closed on
  wrong host/path/binary/placeholder; the per-harness adaptation table
  for the remaining four is recorded in
  `docs/project/spikes/S8-provider-profiles.md`.
- v1 scope: launch + live terminal, clone-via-sandbox flow, sandbox
  lifecycle panel (status, logs, stop, delete), editor deep-link
  (`--editor vscode|cursor`) — COMPLETE (M3 #40, 2026-10-16; the surface
  is the launch-form editor Select appending `--editor <value>` into the
  harness command, frontend-local; the panel deep-link form is deferred —
  the repo lives inside the sandbox and no image ships a code server).

## Addendum (2026-10-20, M4 wrap-up ratification): frontend mirror rule

`apps/frontend` has no `@agents-jukebox/shared` dependency
(`package.json` — the SPA keeps its bundle free of backend-adjacent
workspace code). Constants the UI needs from the shared package are
declared as frontend-local mirrors, each with a comment naming the
source of truth and the sync obligation. Precedents:
`HARNESSES`/`Harness` (`apps/frontend/src/lib/workers.ts`, order matches
`HARNESS_NAMES`), `WORKER_LABEL_KEY` (same file, must stay in sync with
`composeLaunchCreateRequest`), the `RepoSummary`/`SandboxSummary`/
`SandboxDetail`/`LogLine` shapes (`App.tsx`, `lib/sandboxStore.ts`,
mirroring the facade types). Ratified as the standing rule: do NOT add
`@agents-jukebox/shared` to the frontend to remove a mirror; add the
mirror with the source-of-truth comment instead. A mirror change is a
two-file change (frontend copy + shared source) and MUST keep the
comment's sync note accurate. New backend-visible constants that the UI
consumes land in `packages/shared` first, then get mirrored.
