# ADR-005 — Single-user v1, all five harnesses, PatternFly TypeScript stack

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
  lifecycle panel (status/logs/stop/delete), editor deep-link
  (`--editor vscode|cursor`) — COMPLETE (M3 #40, 2026-10-16; the surface
  is the launch-form editor Select appending `--editor <value>` into the
  harness command, frontend-local; the panel deep-link form is deferred —
  the repo lives inside the sandbox and no image ships a code server).
