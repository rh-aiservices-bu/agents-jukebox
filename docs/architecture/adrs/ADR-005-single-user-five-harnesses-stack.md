# ADR-005 — Single-user v1, all five harnesses, PatternFly TypeScript stack

Status: decided (2026-10-09)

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
- Five templates means 5× the provider-profile adaptation work
  (spike S8); profiles are adapted per harness and cannot be shared
  blindly.
- v1 scope: launch + live terminal, clone-via-sandbox flow, sandbox
  lifecycle panel (status/logs/stop/delete), editor deep-link
  (`--editor vscode|cursor`).
