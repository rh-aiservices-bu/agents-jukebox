# AGENTS.md — agents-jukebox

OpenShift-native web console for launching AI coding harnesses (ccbox
images) as OpenShell sandboxes. Lean index: knowledge lives in the docs —
read what the task needs, don't guess.

## Index

| Read | When |
|---|---|
| [`.omp/RULES.md`](.omp/RULES.md) | Hard behavior rules: commit freely, but ALWAYS ask before pushing or creating PRs |
| [`docs/architecture/overview.md`](docs/architecture/overview.md) | How the system works: topology, diagram, PVC layout, deployment |
| [`docs/architecture/adrs/`](docs/architecture/adrs/) | Why it is this way — decisions with rationale; do not weaken them without a written counter-argument |
| [`docs/project/overall-plan.md`](docs/project/overall-plan.md) | What we build, in what order (phases, milestones) |
| [`docs/project/status.md`](docs/project/status.md) | Where we are right now — read first every session |
| [`docs/project/spikes/`](docs/project/spikes/) | Unverified assumptions; do not build gated surfaces before the spike lands |
| [`docs/README.md`](docs/README.md) | Documentation rules: lean context, admission-gated ADRs, recorded spikes |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Workflow: `dev` integration branch, milestone branches, PRs, releases |

## Invariants — never violate

1. Workers are OpenShell sandboxes (Kubernetes driver). Never
   Apptainer-in-container, never plain pods bypassing OpenShell.
2. Every worker sandbox mounts the repos PVC at `/sandbox/repos` AND
   carries a per-sandbox filesystem policy pinning the working repo. No
   launch path skips the policy.
3. Harness/LLM credentials never live in the console backend or sandbox
   env. They attach per create via OpenShell providers (git, inference).
4. The gateway is never exposed unauthenticated: browser via OIDC; backend
   to gateway via service credential.
5. One image per harness: sandbox templates (`quay.io/guimou/<box>:<tag>`),
   never bundled into one image.
6. Secrets never go through `--env` or volume mounts; the Kubernetes driver
   does not support caller-selected ConfigMap/Secret mounts — do not add
   them. Shared non-secret env is injected by the backend at create time
   (ADR-006).
7. Never push directly to `main` or `dev`; everything goes through PRs.

## Instructions

- Verification: lint + typecheck + tests before completing work; UI
  changes verified in the browser; sandbox behavior changes exercised
  against a real gateway, not mocked only.
  (gate commands: `CONTRIBUTING.md` § Quality gate).
- Documentation is the project's memory: update
  `docs/architecture/`, `docs/project/status.md`, and ADRs whenever
  behavior or design changes; remove obsolete docs.
- Per-area `AGENTS.md` files (`frontend/`, `backend/`, ...) hold only that
  area's specifics; keep this file lean — derivable content moves to docs.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->
