# ADR-014 — The dev environment is code: one install recipe, one ops CLI, secrets by pipe only

Status: decided (2026-10-23, M6 wrap-up) · builds on ADR-007 (Keycloak),
ADR-012 (credentials) and #118 · live-verified by the #118 trial
(2026-10-22, `bb5cd25c`) except providers and sandboxes

## Context

Until M6 the dev cluster was assembled by hand: a Keycloak realm built
in the admin console, provider profiles imported with the `openshell`
CLI, templates re-seeded with a one-liner, secrets pasted into
`oc create secret`. The dev cluster is torn down on 2026-10-23 and
replaced; nothing short of a recipe would rebuild it the same way.
While building the recipe (#118), three traps showed up that an
engineer or an agent would plausibly fall into again:

- Keycloak's `partialImport` with `OVERWRITE` regenerates client UUIDs
  and secrets, silently breaking every consumer of the old secret.
- A profile or template changed by hand on the gateway drifts from the
  committed YAML and from the code that derives template env; the next
  install either reverts it or fails on it.
- Shell recipes leak secrets through argv (`ps`, `/proc/<pid>/cmdline`),
  `set -x`, an `echo` of a variable, or a command's own stdout.

## Options considered

1. Keep a written walk-through (`deployment.md`) and run it by hand.
2. A full realm export plus `partialImport`, and `openshell` CLI calls
   for profiles and templates.
3. **An idempotent recipe (`infra/dev-install/install.sh`) that
   converges each resource, a backend ops CLI for gateway state, and
   fixed secret-handling rules.**

## Decision

Option 3.

- **One path for platform state.** Platform provider profiles change
  only through the install recipe (`install.sh profiles`), which runs
  the backend ops CLI (`apps/backend/src/ops/cli.ts`) inside the console
  pod. The committed profiles under `infra/openshell/profiles/` are the
  source of truth; a hand edit to a committed profile is drift, and the
  next run reverts it. Resources outside the committed set are not
  managed: a hand-added profile survives a run, and `status` does not
  flag it. User providers (the credentials) stay out of scope: they are
  created by the user (ADR-012, `infra/dev-install/providers.md`).
  **Amended (2026-10-23, #80): sandbox templates no longer exist** —
  every agent sandbox is created from the inline create spec at
  create/recreate time (`agents/runtime.ts`, ADR-010 #80 amendment, D7),
  so the `templates` ops CLI command and the recipe's `templates` step
  are removed (ADR-014's one path now covers profiles only); `status`
  reports `profiles` drift only, not "profiles and templates".
- **The realm is reconciled one resource at a time.** The realm itself,
  each client, protocol mapper, group and the test user are read,
  merged and written back (`GET` → merge → `PUT`), or created when
  absent. `partialImport` is never used.
- **Secrets are pipe-only.** A secret value is never a command
  argument, never echoed or printed (no `echo "$SECRET"`, no `set -x`
  around it, no command whose stdout carries it), never written to a
  tracked file. It moves by pipe, `/dev/stdin` or process substitution
  (`-H @<(printf …)`). The persisted secrets — the generated test-user
  password (one per `TEST_USER`/`TEST_USERS_NONADMIN` username, amended
  by #147) — go to `0600` files under the gitignored
  the recipe's generated-credentials landing area; only their paths are
  printed.
- **The ops CLI prints ids and counts only.** Never a profile body, a
  config value or an env value. Errors print the message and exit 2,
  with no stack and no config dump. A config error names the key, never
  its value.
- Every step converges and prints `unchanged` when it finds nothing to
  do; two runs of `install.sh all` in a row are the idempotency test.

## Why

- Option 1 drifts: the walk-through was already out of date when the
  recipe replaced it, and nobody re-runs prose.
- Option 2's `partialImport` breaks client secrets on every run, and
  ad hoc CLI calls bypass the derivation code (`launch/inference-env.ts`)
  that the templates depend on.
- The secret rules extend invariant 3 from the console to its tooling:
  a recipe that leaks a secret into a terminal scrollback or a process
  table is as bad as a console that logs one.

## Consequences

- A new profile field lands in the committed YAML first, then reaches
  the gateway by `install.sh`; `profiles-consistency.test.ts` ties the
  profiles to the code. (A new harness field is the inline spec's
  concern instead, composed per create — see the #80 amendment above.)
- The ops CLI never starts the HTTP server or runs migrations; it is a
  one-shot operator tool (`apps/backend/AGENTS.md`). Every subcommand is
  gateway-only, with no database access, except the two that open a
  short-lived pool and exit: `orphans` reads `agent_credentials` and
  `shared_providers` for its exclusion set (#176), and
  `credential-profiles` (2026-11-24, #191 in M15) reads the agent
  credential rows joined to their agents plus the `harnesses` templates to
  converge the relayed platform profiles and bump `config_version` on a
  real write.
- Recipe review checks every new secret path against the pipe-only
  rule; `shellcheck -x` and the recipe's unit tests
  (`infra/dev-install/lib/*.test.sh`) are part of the quality gate.
- Not yet exercised live: provider creation and sandboxes on a fresh
  install, and the `controller` step on a cluster without
  `agent-sandbox-system` (unit-tested only). See `docs/project/status.md`.
- How to run it: [`infra/dev-install/README.md`](../../../infra/dev-install/README.md).
