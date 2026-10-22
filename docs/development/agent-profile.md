# Agent project profile — agents-jukebox

Factual, repo-specific input for the `plan-milestone`, `implement-milestone`
and `implement` skills and their role agents. Sections match the names those
skills reference. Rationale lives in the ADRs (`docs/architecture/adrs/`).

---

## Identity

- **Project:** agents-jukebox — OpenShift-native web console for launching
  AI coding harnesses (ccbox images) as OpenShell sandboxes. Repository:
  `rh-aiservices-bu/agents-jukebox` on GitHub (private).
- **Ownership:** the user owns pushes, PRs, issue closing. The agent commits
  locally on the correct branch but never pushes or opens PRs without
  explicit per-conversation permission (`.omp/RULES.md`).

## Models

- **Orchestrator (session):** `tmm/publishers/prelude-maas/models/glm-53-flash`.
  If the session is not on it, say so before starting a run.
- **Role agents** (`.omp/agents/`, spawned via the task item's `agent`):

  | Role | Agent definition | Model |
  |---|---|---|
  | Builder (Light) | `blueprint-implementer` | `tmm/publishers/prelude-maas/models/glm-53-flash` |
  | Implementer / fixer | `implementer` | `tmm/publishers/prelude-maas/models/qwen38-27b` (fallback `litemaas/Qwen3.8-27B`) |
  | Reviewer | `reviewer` | `tmm/publishers/prelude-maas/models/glm-53-flash` |
  | Boundary reviewer | `boundary-reviewer` | `tmm/publishers/prelude-maas/models/glm-53-flash` |
  | Verifier | `verifier` | `tmm/publishers/prelude-maas/models/glm-53-flash` |
  | Acceptance | `acceptance` | `litemaas/Qwen3.8-27B` (different provider from the reviewers) |

  These match the frontmatter in `.omp/agents/*.md`; keep both in sync.
- **Bare-model roles** (planner, plan reviewer, grouper, item author,
  Full blueprint, spike, sync, drift check): pass the task item's `model` as
  `tmm/publishers/prelude-maas/models/qwen38-27b`.
- **Acceptance:** always a subagent, on `litemaas/Qwen3.8-27B` — a different
  provider than every reviewer seat.
- **Report channel:** reports go to `.omp/reports/` (gitignored), one file
  per report, e.g. `.omp/reports/review-<id>-<dimension>-r<R>.md`. Delivery:
  the agent writes the full report with `write`, then sends its ≤10-line
  summary as its final result (peer messaging `agent://all` is unavailable in
  this setup). The orchestrator waits on report files in `.omp/reports/`,
  capped at 10 minutes per phase.
- **Known fallback behavior:** model-role probes can fail with a 404 when the
  catalog row is stale — `omp models refresh` once, then re-probe. No
  silent mid-run model switching is known in this runtime.
- Rationale for the tiering: different provider for acceptance
  (`litemaas/Qwen3.8-27B`) so the acceptance gate is not the reviewing model
  judging itself.

## Tracker

- GitHub (`gh` CLI). Commands:
  - List milestones: `gh api repos/:owner/:repo/milestones --jq '.[] | "\(.number)\t\(.title)"'`
  - Milestone issues: `gh issue list --milestone "<title>" --state open --json number,title,labels,body`
  - Unplanned backlog: `gh issue list --state open --json number,title,labels` (subtract milestone issues)
  - Read one issue + comments: `gh issue view <N> --json title,body,comments,milestone,state`
  - Comment: `gh issue comment <N> --body-file <file>`
  - Labels: `gh issue edit <N> --add-label <label>`; create: `gh label create <name> --description "..." --color <hex>`
  - Create milestone: `gh api repos/:owner/:repo/milestones -f title="..." -f description="..."`
  - Assign issue: `gh issue edit <N> --milestone "<title>"`
- **Decision comments:** `**Decision (YYYY-MM-DD): …**` — authoritative; a
  decision comment resolves open questions and overrides the body and the
  spec comment.
- **Spec comments:** first line `**Spec (YYYY-MM-DD)**`, then the headings
  of the work-item template verbatim (`.omp/skills/implement/references/work-item-template.md`).
- **Issues during execution:** defects detected while implementing and
  follow-ups discovered along the way become GitHub issues **immediately**
  — created with `gh issue create`, fully documented at creation (summary,
  why, constraints, validation), attached to the current milestone when
  milestone-scoped, backlog otherwise; labeled by area (`bug` for defects,
  `enhancement` for follow-ups). Do not batch them into the plan, do not
  park them in notes or chat: the tracker is where work lives. Trivial
  in-flight fixes the current issue's diff already covers stay in that
  issue's PR; anything beyond it is an issue. Never close issues without
  the user (profile *Identity*).
- **Tracking/index issue convention:** none.
- **Labels:** `bug`, `documentation`, `enhancement`, `question`, `spike`
  (reality-check spike: throwaway experiment, findings recorded in
  `docs/project/spikes/`); pipeline labels `pipeline/direct`,
  `pipeline/light`, `pipeline/full` and `security` exist (created
  2026-10-09).
- **Milestone naming:** `M<N> — <title>` (e.g. `M0 - Skeleton + reality
  checks`). `$ARGUMENTS` matches by milestone title or `M<N>` token, both
  case-insensitive, hyphen/underscore-tolerant.

## Branching

- **Base branch:** `dev` (default and integration branch). `main` is the
  release branch.
- **Milestone branch:** `milestone/<name>` cut from `dev`
  (e.g. `milestone/m0-foundations`).
- **Issue branch:** `<type>/<milestone>-<N>-<kebab-title>` off the milestone
  branch, where `<type>` is `feat|fix|chore|spike` (e.g.
  `feat/m0-3-terminal-stream`).
- **Commit format:** imperative, conventional-commit type prefix, one
  logical change: `<type>(<scope>): <summary>`. Milestone-issue commits add
  `(#<N>)` to the merge-commit message.
- **Integrate sequence** (from the main checkout on the milestone branch):

  ```bash
  git merge --no-ff <issue-branch> -m "Merge <issue-branch>: <summary> (#<N>)"
  git worktree remove <worktree>
  git branch -f <issue-branch> HEAD~0   # safety hook blocks -d on unmerged branch
  git branch -d <issue-branch>
  ```

  Merge commits are the default (history preserved); squash only for
  trivial single-commit chores.

## Layout

> **Phase 3 note (2026-10-22):** this profile still describes the Phase
> 0–2 layout (repos PVC, templates, clone flow). Until it is refreshed,
> `docs/project/plans/phase-3.md` and `docs/architecture/overview.md`
> § Backend modules are authoritative for where new code goes.

- **pnpm workspace, not a monorepo.** M0 (#9) landed the workspace:
  `apps/frontend`, `apps/backend`, `packages/tsconfig`, per-area
  `AGENTS.md` files; M1/M2 added product code — `packages/shared` (M1),
  launch/policy/term modules in the backend, the terminal UI in the
  frontend (M2).
- **Worktree location:** `/workspace/.omp/worktrees/issue-<N>` (not
  `.claude/`; this project uses omp).
- **Dependency install step (user host-side):** the dev container does
  NOT install packages; the user runs `pnpm install` on the host (shared
  /workspace mount). Never run pnpm/turbo in-container (binding runtime
  contract, long-term memory).
- **Where things live:** UI in `apps/frontend/`
  (React 19 + PatternFly 6 + Vite), backend in `apps/backend/` (Fastify),
  shared package `packages/shared` (repos/harness constants + types),
  shared tsconfig in `packages/tsconfig`, Helm chart in `infra/helm/agents-jukebox`,
  docs in `docs/`, agent config in `.omp/`.

## Verification

- **Cheap gate (Direct):** `git diff --check` for docs/config changes;
  after M0, `pnpm biome check <changed-paths>`.
- **Scoped gate (Light):** per area (user host-side; static in-container
  verification is grep/frontmatter only):
  - frontend: `pnpm -C apps/frontend typecheck && pnpm -C apps/frontend test`
  - backend: `pnpm -C apps/backend typecheck && pnpm -C apps/backend test`
  For docs/config-only work the gate is the link/reference sweep below.
- **Full gate (Full):** after M0, `pnpm -r typecheck && pnpm -r test` from
  the root, sequentially, plus lint on changed paths.
- **Infra completeness (Helm changes):** `helm lint infra/helm/agents-jukebox`,
  `helm template` renders, values documented in `docs/architecture/`.
- **Completeness layers:** for a docs/config change — every referencing file
  updated (grep the changed symbol), no stale links. After M0 — shared
  types, backend, frontend, i18n, tests. Since M2, the websocket
  protocol lives in two places (`apps/backend/src/term/term.ts` bridge +
  `apps/frontend/src/term/Terminal.tsx` client) — frame-shape changes
  touch both.
- **Docs gate (always available):** internal links resolve
  (`grep -oP '\]\([^)]+\)'` over changed `.md` files, each target exists);
  YAML frontmatter of edited `.omp` skills/agents parses.

## Runtime verification

- **Dev runtime is user host-side:** the user runs `pnpm dev` (auto-reload,
  host.containers.internal); the agent reads logs from `logs/` and verifies
  via user reports. Sandbox behavior changes are exercised against
  a real OpenShell gateway, not mocks only (hard instruction, `AGENTS.md`).
- **Frontend:** after M0, browser verification of changed UI in the dev
  server; sanitized reporting per *Content hazards*.
- **Infra changes:** `helm lint`/`helm template` locally; NetworkPolicy and
  OIDC effects are deploy-only — state "verifiable only on the cluster".

## Hard triggers

Map to the generic list in `implement-milestone`:

| Generic trigger | In this repo |
|---|---|
| Schema or migrations | none yet; after M0, anything under `apps/backend/src/db/` |
| Shared packages | `packages/shared` (in use since M1 — repos/harness constants consumed by both apps) |
| Auth/session/scoping | OIDC source (S1), gateway auth config, session handling |
| Secrets, credentials, env | OpenShell provider attachment, env injection, provider profiles (S8) — invariant 3/6 |
| Infrastructure and CI | `infra/helm/**`, GitHub workflow files, M0 tooling config |
| Security label | issue carries `security` |
| External input parsing | SDK create-request composition (S6), filesystem policy inputs (S2) |
| Cross-service | console ↔ gateway contract (`@nvidia/openshell-sdk` usage) |

## Project references

- **Named rule sets:** `.omp/RULES.md` (git permissions, 5 rules);
  `AGENTS.md` invariants (7, numbered); `docs/README.md` documentation
  rules. ADRs `docs/architecture/adrs/` (9, admission-gated).
- **Boundary-review instructions:** none beyond the `boundary-reviewer`
  agent's dimensions as written (console/gateway contract, NetworkPolicy
  pairs — M1/M2 exercised the SDK create/exec boundary; M2 added the
  `/term` websocket as a second browser-facing boundary).
- **Project skills implementation may invoke:** none — the emauria-specific
  skills were removed in the adaptation sweep; skills remaining are
  workflow skills (`plan-milestone`, `implement-milestone`, `implement`,
  `verify`, `test-ui`) that the orchestrator dispatches.
- **Exemplar directories:** `docs/` (spike records, ADR format), `.omp/`
  (agent definitions, report template).

## Wrap-up artifacts

- **Plan file** (written by `plan-milestone`): `.omp/plans/<milestone>-plan.md`.
- **Notes file** (per milestone): `.omp/plans/<milestone>-notes.md`.
- **Status document:** `docs/project/status.md`.
- **Roadmap:** `docs/project/overall-plan.md`.
- **Decision records:** `docs/architecture/adrs/ADR-00N-<slug>.md`, status
  vocabulary `decided` / `provisional` / `superseded by ADR-X`.
- **Changelog:** `CHANGELOG.md`, one `### Added/Changed/Fixed` block per
  milestone under `[Unreleased]`, moved to the version on release.
- **PR draft:** `.omp/plans/<milestone>-pr.md`.

## Content hazards

- None known. This project's content is infrastructure and workflow text;
  no medical/security/legal page content in this repo. If a spike later
  renders harness terminal output in the browser, revisit this section.

## Instrumentation

- Model fallbacks: `omp models refresh` before a run; if a role probe 404s,
  re-check with the role's exact selector. After a run, spot-check one
  subagent transcript if output contradicts its model's profile.
- Orchestration cost: not defined; skip.

## Sizing heuristics (used by plan-milestone)

- **Manageable milestone:** 3–8 issues, an autonomous run of a few hours,
  explicit spike-gated dependencies called out in the plan.
- **Modest diff (Light):** order of 150 changed lines, not 500.

## Lessons

- 2026-10-09: skills and agents were adapted from the emauria project and
  still referenced its profile, workspaces and e2e accounts; the adaptation
  sweep rewrote them for this repo and created this profile
  (`chore/adaptation-sweep`).
