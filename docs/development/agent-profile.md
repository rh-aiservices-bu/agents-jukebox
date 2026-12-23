# Agent project profile — agents-jukebox

Factual, repo-specific input for the `plan-milestone`, `implement-milestone`
and `implement` skills and their role agents. Sections match the names those
skills reference. Rationale lives in the ADRs (`docs/architecture/adrs/`).

---

## Identity

- **Project:** agents-jukebox — OpenShift-native portal where users log in
  (Keycloak), create and share AI agents (ccbox harness images running as
  OpenShell sandboxes with their own persistent volume) and work with them
  in the browser. Phase 3 (M6–M12 and the M10.5 hardening milestone;
  `docs/project/plans/phase-3.md` maps M6–M11) built the product around
  the agent entity and is closed. Repository:
  `rh-aiservices-bu/agents-jukebox` on GitHub (private).
- **Ownership:** the user owns pushes, PRs, issue closing. The agent commits
  locally on the correct branch but never pushes or opens PRs without
  explicit per-conversation permission (`.omp/RULES.md`).

## Models

The project is profile-agnostic: it never names a model, a provider or a
gateway. Model routing belongs to the OMP profile the user launches with,
which lives in the user's own configuration, outside this repository: which
model serves each role, per-agent overrides, thinking levels and fallback
chains. Skills, agent definitions and briefs refer to **role aliases** only
(`default`, `smol`, `task`, `plan`, `slow`); `.omp/config.yml` holds no
`modelRoles`.

- **What each role means here** — the contract a profile is expected to
  honour:

  | Role | Tier | Meaning in this project |
  |---|---|---|
  | `default` | — | Orchestrator session and ordinary bare-model work (planner, grouper, item author, sync, drift check) |
  | `smol` | writer | Light builder: pattern-following work behind a self-sufficient spec |
  | `task` | writer | Full implementer and fixer: builds from a Blueprint |
  | `plan` | reviewer | Review, security review and verification: reads a diff and its evidence, and judges them |
  | `slow` | judgment | The strongest judgment the profile offers: Full blueprints, hard-trigger judgment, boundary review, acceptance |

  The three tiers are the chain of custody expressed as aliases: a profile
  gives the writer tier, the reviewer tier and the judgment tier different
  models wherever its lineup allows, and never serves `slow` with the model
  that serves `task` or `smol`. A profile that cannot keep them apart says
  so, and the orchestrator records it before the run.

- **Orchestrator (session):** the session's model comes from the active
  profile. Before a milestone run, record in the milestone notes which model
  each role resolves to, as the active configuration states it, and say so
  if the lineup cannot keep the tiers above apart. Use the `slow` role
  for hard-trigger judgment and Full blueprints that cross auth,
  credentials, raw sockets, or `term/`.
- **Orchestra seats (29.6, #404):** the pilot and `worker/strong` run the
  standard launch profile; `worker/omp-1…3` run the free one. The loop
  starts each session with `--config <seat overlay>` and the profiles stay
  outside this repository (the rule above). An implementer that meets a
  model error stops and reports; it never edits its model configuration
  at all (no add, replace, reorder, effort raise or fallback),
  and the provider configuration's read-only status is recorded in
  [`coding-orchestra.md`](coding-orchestra.md) § Model profiles and cost.
- **Role agents** (`.omp/agents/`, spawned via the task item's `agent`):

  | Role | Agent definition | Frontmatter model | Effort |
  |---|---|---|---|
  | Builder (Light) | `blueprint-implementer` | `smol` role | medium |
  | Implementer / fixer | `implementer` | `task` role | medium / high |
  | Reviewer | `reviewer` | `plan` role | medium / high |
  | Boundary reviewer | `boundary-reviewer` | `slow` role | high |
  | Security reviewer | `security-reviewer` | `plan` role | high |
  | Verifier | `verifier` | `plan` role | medium |
  | Acceptance | `acceptance` | `slow` role | high |

  Agent frontmatter references role aliases, never concrete model ids. The
  alias resolves through the active profile, and the profile's
  `task.agentModelOverrides` wins over the frontmatter. Switching profiles
  therefore re-points every agent without editing any agent definition.
  Effort is a request: how a level maps onto a model that does not offer it
  is the profile's concern.
- **Bare-model roles:** ordinary planner, sync and drift check use the
  `default` role; hard-trigger judgment and Full blueprints use `slow`. A
  per-spawn `model` or `effort` override is still required for the high-risk
  seats when the frontmatter default is wrong for the issue: the frontmatter
  is only the default, not a substitute for issue triage. A per-spawn
  `model` is always a role alias, never a concrete model id. Raising a
  writer to `slow` puts it on the judgment tier's model: give that issue's
  acceptance to a seat on another model, or record the exception.
- **Cross-vendor rule:** the writer never reviews and the reviewer agent
  never accepts (`implement-milestone`). Review with a genuinely different
  model than the writer where the active profile offers one; compare unique
  findings for the first 2–3 issues before relying on it alone. The boundary
  seat remains mandatory when the cross-service trigger fires. Record token
  usage (input, cache read, output), review rounds and defects missed by
  review under the milestone notes.
- **Report channel:** reports go to `.omp/reports/` (gitignored), one file
  per report, e.g. `.omp/reports/review-<id>-<dimension>-r<R>.md`. Delivery:
  the agent writes the full report with `write`, then sends its ≤10-line
  summary as its final result (peer messaging `agent://all` is unavailable in
  this setup). The orchestrator waits on report files in `.omp/reports/`,
  capped at 10 minutes per phase.
- **Fallback behavior:** whether a failed request falls back to another
  model is the profile's decision, not the project's. Whatever the profile
  decides, the chain of custody must survive it: a fallback must never put
  the writer's model in a reviewer's seat, or a reviewer's model in the
  acceptance seat. Record the model each seat actually ran on
  (*Instrumentation*); if a seat's output contradicts its assignment,
  inspect its transcript rather than assuming.
- **Preflight:** `bash scripts/harness/check-models.sh` sends one request
  to every model the active profile references;
  `bash scripts/harness/probe-agent.sh` runs a four-step tool-use task on
  the `default` role (or `--model <role alias>`) and checks the result on
  disk. `bash scripts/harness/profile-agnostic.test.sh` fails when a model, a
  provider selector or a routing key reaches the agent-facing files
  (*Verification → docs gate*).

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
- **Milestone naming:** `M<N> — <title>` (e.g. `M6 — Foundations: DB, auth,
  shell`). Which milestones are open, merged or closed is in
  `docs/project/status.md`, never here. `$ARGUMENTS` matches by milestone
  title or `M<N>` token, both case-insensitive, hyphen/underscore-tolerant.

## Branching

- **Base branch:** `dev` (default and integration branch). `main` is the
  release branch.
- **Milestone branch:** `milestone/<name>` cut from `dev`
  (e.g. `milestone/m6-foundations`).
- **Issue branch:** `<type>/<milestone>-<N>-<kebab-title>` off the milestone
  branch, where `<type>` is `feat|fix|chore|spike` (e.g.
  `feat/m7-74-agent-create`).
- **Commit format:** imperative, conventional-commit type prefix, one
  logical change: `<type>(<scope>): <summary>`. Milestone-issue commits add
  `(#<N>)` to the merge-commit message.
- **Integrate sequence** (the flow used through M8): the implementer
  commits in its worktree; the orchestrator pushes the issue branch and
  opens one PR per issue into the milestone branch (push and PR need the
  user's grant, `.omp/RULES.md`); CI on that PR is the real-database
  evidence. After acceptance, and **with the user's explicit OK for each
  merge**:

  ```bash
  gh pr merge <PR> --merge
  git -C /workspace merge --ff-only origin/<milestone-branch>
  ```

  Worktree removal and branch deletion (local and remote) are separate
  deletions, each needing the user's OK. The user's safety hook blocks
  force-deleting a branch (the capital-D flag, matched even inside
  heredocs): delete merged branches with `git branch -d` only. One draft
  PR per milestone into `dev`, opened by the orchestrator only with a
  grant, merged by the user.
- **Dependent issues:** a blueprint may start on a worktree stacked on the
  previous issue's branch, then fast-forward after that merge.
- **`docs/project/status.md`** is written by the milestone wrap-up sync
  only; feature branches editing it caused a merge conflict that lost
  content (M7).

## Layout

- **pnpm workspace** (pnpm 9 + Turborepo): `apps/frontend` (React 19 +
  PatternFly 6 + Vite), `apps/backend` (Fastify 5 + `@ai-openshell/sdk`
  ^0.1.11 + `pg`), `apps/session-host` (the sandbox-side ACP host, Node 26
  SEA build in CI; in `pnpm -r typecheck/test`), `packages/shared`,
  `packages/tsconfig`, per-area
  `AGENTS.md` files. Phase 3 target module map:
  `docs/architecture/overview.md` § Backend modules — backend
  `src/gateway/` (the only SDK runtime connection; `SdkError` may be
  imported where a facade error is classified), `src/db/` (pool + numbered SQL
  migrations), `src/auth/` (Keycloak code flow, session JWT, tickets),
  `src/agents/` (entity, lifecycle intents, authorization helper),
  `src/reconciler/` (the desired-state loop: PostgreSQL lease/claim, the
  pure desired-vs-observed action table, session-host supervision and the
  idle sweep — ADR-018), `src/policy/`,
  `src/credentials/` (relay, never at rest), `src/term/`, `src/sessions/`
  (channel endpoint + per-agent credential, routes/service/bus, SSE stream,
  permissions), `src/admin/`,
  `src/kube/` (the single Kubernetes REST seam, #185);
  frontend `src/App.tsx` shell + `contexts/` + `pages/` ported from
  `rh-aiservices-bu/sardeenz` (ADR-013). Phase 0–2 modules that the plan
  does not keep (the shared repositories volume, the git-fetch flow, templates) are deleted as their
  M6/M7 items land, not maintained.
- **Single image:** the backend serves the built SPA; the Helm chart ships
  one Deployment plus PostgreSQL (ADR-013). The old frontend image and
  the frontend-mirror rule are gone.
- **Worktree location:** `/workspace/.omp/worktrees/issue-<N>` for a
  milestone issue, `/workspace/.omp/worktrees/task-<slug>` for an ad-hoc
  task (`implement` skill); not `.claude/`, this project uses omp.
- **Dependency install step:** the user runs `pnpm install` on the host
  (shared `/workspace` mount) by default. In-container
  `pnpm install --frozen-lockfile` in a worktree is allowed only when the
  user grants it in the current conversation.
  Agents never edit `node_modules` and never run `pnpm install --force`
  (the pnpm store is shared with the host; an 8.6 fixer did both).
- **Where things live:** UI in `apps/frontend/`, backend in
  `apps/backend/`, shared package `packages/shared` (agent/harness/config
  types shared by both apps), shared tsconfig in `packages/tsconfig`, Helm
  chart in `infra/helm/agents-jukebox`, harness images in `images/<box>/`
  (ocbox, hmbox, cxbox, ccbox, qcbox and ompbox carry the shared session
  host; ocbox also the `aj-hold` command), docs in
  `docs/` (plan, lessons, ADRs, spikes), agent config in `.omp/`, e2e
  scenarios in `dev-tools/e2e-scenarios/`.

## Verification

- **Cheap gate (Direct):** `git diff --check` for docs/config changes;
  `pnpm biome check <changed-paths>` for code;
  `node_modules/.bin/markdownlint-cli2 <files>` for Markdown (the
  pre-commit hook runs it too).
- **Scoped gate (Light):** per area (user host-side; static in-container
  verification is grep/frontmatter only):
  - frontend: `pnpm -C apps/frontend typecheck && pnpm -C apps/frontend test`
  - backend: `pnpm -C apps/backend typecheck && pnpm -C apps/backend test`;
    Postgres integration tests run when `TEST_DATABASE_URL` points at a
    disposable database, otherwise they skip and the report says so. The
    container has no Postgres (host port 5432 belongs to another
    project), so **DB suites are CI-only**: the PR's `postgres:16` job is
    the evidence, and the orchestrator checks in the job log that the DB
    suites ran rather than skipped. Migration tests start from a bare
    `createTestSchema()`, never an already-migrated schema (8.1).
  For docs/config-only work the gate is the link/reference sweep below.
- **Full gate (Full):** `pnpm -r typecheck && pnpm -r test` from the root,
  sequentially, plus lint on changed paths (`CONTRIBUTING.md` § Quality
  gate is authoritative).
- **Infra completeness (Helm changes):** `helm lint infra/helm/agents-jukebox --set console.image.tag=test`,
  `helm template` renders, values documented in `docs/architecture/`.
- **Session host:** `pnpm -C apps/session-host test` (fake ACP agent: a full
  turn, permission round trip, cancel, reconnect/resume, the failed-turn
  `turn_ended`, the boot-time `turn_ended` `host_restart` for a turn a
  crashed incarnation left in the journal (once per session, idempotent on a
  second boot), the resume fallback that emits `continuesFrom`, journal cap,
  and the no-content-in-logs test); `node --build-sea` runs on Node 26 in CI
  (`session-host.yml`), never in-container.
- **Session API matrix:** every route in
  `apps/backend/src/sessions/routes.ts` carries owner / shared user / shared
  group / admin (metadata-only `403 admin_metadata_only`) / stranger (`404`)
  / unauthenticated tests, plus the stream caps, revocation and
  `session_not_found` cases.
- **Lifecycle and reconciler:** `pnpm -C apps/backend test` covers the pure
  action table (`reconciler/steps.ts`), the lease claim/renew/finish and the
  idle rule (`reconciler/lease.ts`, `idle.ts`); the store cases need
  `TEST_DATABASE_URL` and are CI-only in this container. A lifecycle change
  also runs the agent route matrix and `audit-coverage.test.ts`; a change to
  the composed create/recreate step re-runs the credential and gateway
  suites. Sandbox behaviour is verified against the real gateway, never a
  mock only: the M26 gate rows are deploy-only and quoted in the milestone
  notes.
- **Completeness layers:** for a docs/config change — every referencing file
  updated (grep the changed symbol), no stale links. For code — shared
  types, DB migration + store, backend route + authorization, frontend,
  Helm values, tests, `docs/architecture/overview.md` where the module map
  moves. A new unsafe `/api` route needs exactly one `auditWrite` event
  or a documented exemption — ADR-015, `overview.md` § Audit logging, and
  `audit-coverage.test.ts` fails on a silent route. The websocket protocol lives in two places
  (`apps/backend/src/term/term.ts` bridge + `apps/frontend/src/term/Terminal.tsx`
  client) — frame-shape changes touch both. Every agent route carries an
  authorization test matrix (owner / shared user / shared group / admin /
  stranger / unauthenticated).
- **Docs gate (always available):** internal links resolve
  (`grep -oP '\]\([^)]+\)'` over changed `.md` files, each target exists);
  YAML frontmatter of edited `.omp` skills/agents parses;
  `bash scripts/harness/profile-agnostic.test.sh` and
  `node --test .omp/hooks/pre/safety.test.mjs` pass (no dependencies:
  the profile-agnostic guard and the tool-guard tests).

## Runtime verification

- **Dev cluster:** reachable from the container with
  `export KUBECONFIG=/workspace/.kubeconfig` (cluster-admin). Live checks
  are the orchestrator's and verifier's to run, not hand-offs. The
  cluster is a temporary workshop environment; everything on it must be
  reproducible with `infra/dev-install` (ADR-014). Current cluster,
  console revision and rollback target: `docs/project/status.md`.
- **Live check method** (`AGENTS.md`): a Keycloak login, then the agent
  API (create/start/stop/delete need an `Origin` header matching
  `AUTH_PUBLIC_URL`), then `/term` over a WebSocket. Test users
  `console-user` (admin), `console-user2`, `console-user3`; passwords in
  the dev-install recipe's gitignored credentials landing area (the recipe prints the path at install time), read into a variable, never printed.
  One sandbox at a time; no deletes in unattended runs.
- **Helm deploys are run by the user.** The verifier prepares the exact
  command as a script and holds; the user runs it (the temporary deploy
  scratch directory holds the scripts and the captured values). Capture values with
  `helm get values` first and apply them with `-f` plus `--reset-values`,
  never `--reuse-values` (`lessons.md`). The user works in tmux, so give
  one command, not a multi-line paste.
- **Direct evidence only.** Every live acceptance criterion gets its exact
  probe in the verifier's brief (working directory:
  `tmux display -p '#{pane_current_path}'` or `readlink /proc/<pid>/cwd`,
  not `echo $HOME`; ticket expiry: wait past `expiresAt`). Before passing
  a verify report on, read each "met" row against the quoted output.
  Fixers record in `lessons.md` only facts with direct evidence (8.5:
  two overclaims, one caught only by acceptance).
- **Frontend:** browser verification of changed UI in both themes
  (masthead toggle); sanitized reporting per *Content hazards*. In the
  container, headless `/usr/bin/chromium-browser` over CDP works against
  the cluster or a scratchpad mock API (8.6). Run the browser verifier
  in round 1: it found a keyboard-trap HIGH that reviewers and tests
  missed (8.6). A browser row runs on the ompbox browser variant,
  `quay.io/rh-aiservices-bu/agents-jukebox-images/ompbox:<plain tag>-browser@sha256:<digest>`
  (Chromium plus Playwright 1.65.2 under `/usr/local/lib/jukebox-browser`),
  selected by pinning the ompbox catalog row; the plain images carry no
  browser. Agents created the old way have no per-agent image field (the
  catalog row governs their image); an agent created from an offering
  records a digest-pinned image (migration `025-agent-offering.sql`, #366)
  that the composer uses on every start and recreate.
- **Database:** migrations exercised against a disposable Postgres
  (`TEST_DATABASE_URL`, CI); a migration that cannot run twice is a
  failure.
- **Infra changes:** `helm lint`/`helm template` locally, then a
  user-run deploy to the dev cluster for network policy, PVC admission
  and OIDC effects.

## Run modes

- **Attended (default):** ask before every push, PR, merge into the
  milestone and deletion (worktrees, branches, cluster resources). Grants
  are per conversation and name branches; an earlier grant never carries
  over.
- **Unattended** (the user says they are away): self-approve the Step 2
  plan, record assumptions for open questions in the notes file, never
  stop the run on a question. Any grant ("don't delete anything", "push
  and PR as needed") goes into every agent's brief before it runs; a
  late addendum can arrive after the agent already acted.
- **Classifier or permission denials:** every agent STOPs and reports;
  it never splits, rephrases or reroutes the command, and the
  orchestrator never runs a denied subagent command itself.
- **Tool guard:** `.omp/hooks/pre/safety.js` rejects the handover's
  destructive bash patterns (including heredoc bodies), `kubectl`/`oc`
  delete, `helm uninstall`, and agent-run `helm upgrade`/`helm rollback`;
  the pilot seat's exception (§ Coding orchestra) is evaluated per simple
  command, so a compound command cannot mix an allowed and a denied
  mutation, and a redirected cluster or kubeconfig (`--context`,
  `--kubeconfig`, `KUBECONFIG=`) revokes it. It rejects
  direct `edit`/`write` targets under `.git/`, `.env*`, and
  `package-lock.json`. It applies in repo worktrees when native project
  hooks load. It is a tool-call gate, **not a filesystem sandbox**:
  arbitrary shell/eval code and direct helper calls can evade matching.
  Human authorization for push/PR/merge/deletion remains mandatory.
- **Round cap:** 3 review rounds. At the cap, stop that issue and ask; the
  user may grant extra rounds on the `slow` role at high effort for fix and
  review. A NOT ACCEPTED or a drift finding goes to a fresh
  agent; the orchestrator never fixes it itself.

## Coding orchestra (distributed mode)

The distributed mode of `implement-milestone` runs a milestone across
sandboxes (item 29.5, #403; [`coding-orchestra.md`](coding-orchestra.md)).
The profile's workstation sections (*Branching*, *Layout*, *Run modes*)
describe the shared-checkout mode; inside the orchestra:

- **The loop declares the seat** with `JUKEBOX_SEAT` (`pilot`, `omp-1`,
  `omp-2`, `omp-3`, `strong`) and starts each session as
  `omp -p --no-session --config <seat-overlay>`. The overlay is the launch
  profile's; a prompt never names a model, and no model id belongs in this
  repository.
- **No worktree, no session bus, no merge claim.** Each seat has its own
  sandbox; its issue and pull request are the state. GitHub is the bus.
- **The permission delta is in `.omp/RULES.md` § The coding orchestra**:
  implementer seats push and open their pull request without asking; the
  pilot merges into `milestone/*` and deploys to the development namespace.
  `dev`/`main`, the stable namespace, Helm uninstall and the Apps stay with
  the owner.
- **The tool guard** (`.omp/hooks/pre/safety.js`) grants the pilot exactly
  the cluster exception above, from `JUKEBOX_SEAT=pilot` and
  `JUKEBOX_DEV_NAMESPACE` (default `aj-dev`); every other block applies to
  every seat.
- The transport (the implementer loop, the pilot wake poll, the namespace
  Lease) is `scripts/orchestra/worker-loop.sh` and its README.

## Hard triggers

Map to the generic list in `implement-milestone`:

| Generic trigger | In this repo |
|---|---|
| Schema or migrations | anything under `apps/backend/src/db/` (numbered SQL migrations, advisory-locked runner) |
| Lifecycle / desired state | `apps/backend/src/reconciler/**` (the lease, the action table, session-host supervision, the idle sweep), the intent writers in `agents/runtime.ts` and `db/stores/agent-runtime-store.ts` (start/stop/recreate, the message wake), `agents.desired_state`/`agent_runtime` and migrations `026`/`028`/`029`/`031`, `db/stores/idle-store.ts`, and `images/ocbox/aj-hold` — ADR-018; a change spans the projection, the routes, the audit trail and the image chain |
| Shared packages | `packages/shared` (agent/harness/config types consumed by both apps) |
| Auth/session/scoping | `apps/backend/src/auth/` (Keycloak code flow, session JWT, websocket tickets), `apps/backend/src/sessions/` (the channel bearer and its per-agent authorization, the raw `/agent-channel/` upgrade, the SSE/authorization matrix), the agent authorization helper in `src/agents/`, admin group resolution — invariants 4/8, ADR-011 |
| Secrets, credentials, env | `apps/backend/src/credentials/` relay, provider attachment, env composition, log scrubbing — invariants 3/6, ADR-012 |
| Infrastructure and CI | `infra/helm/**`, `images/**` (harness images, the ocbox `aj-hold` and `session-host.pin`), GitHub workflow files, Dockerfile (single image), the session-host SEA workflow |
| Security label | issue carries `security` |
| External input parsing | inline create-spec composition (S6), filesystem/network policy inputs (S2, S11), agent env and allowlist forms, the catalog `sessionCommand` argv |
| Cross-service | console ↔ gateway contract (`@ai-openshell/sdk` usage), console ↔ Kubernetes API (agent PVCs), console ↔ Keycloak, console ↔ sandbox session channel (endpoint exclusivity, ACP ownership in `apps/session-host/`) |
| Sandbox-side contract | `apps/session-host/` — ACP client, journal, permission bridge and backstop, the content-free logger |

## Project references

- **Named rule sets:** `.omp/RULES.md` (git permissions, parallel
  sessions); `AGENTS.md` invariants (numbered); `docs/README.md`
  documentation rules. ADRs `docs/architecture/adrs/` (admission-gated;
  the `AGENTS.md` index says which ones carry the current decisions,
  earlier ones carry superseded/amended notices). Verified platform facts:
  `docs/project/lessons.md` — rely on them, do not re-discover them.
- **Boundary-review instructions:** the `boundary-reviewer` agent's
  dimensions as written (inline create-spec composition, credential relay,
  auth/authorization, exec-stream bridge, console API, gateway requestIds,
  volume/policy coverage, database boundary).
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
- **Roadmap:** `docs/project/overall-plan.md`; phase detail in
  `docs/project/plans/` (item → issue mapping table) — the `AGENTS.md`
  index names the current phase plan.
- **Lessons:** `docs/project/lessons.md` — append a verified platform fact
  the moment a spike or a deploy proves it.
- **Decision records:** `docs/architecture/adrs/ADR-00N-<slug>.md`, status
  vocabulary `decided` / `provisional` / `superseded by ADR-X`.
- **Changelog:** `CHANGELOG.md`, one global `### Added/Changed/Fixed`
  set under `[Unreleased]` with the milestone tagged inline per entry
  (e.g. "(#184, M10.5)"), moved to the version on release (DECIDED
  2026-11-12: the per-milestone-block reading was rejected).
- **PR draft:** `.omp/plans/<milestone>-pr.md`.

## Content hazards

- Terminal output and agent configuration pages can carry credential
  values, tokens and private repository content. Browser verification
  reports per-step pass/fail, screenshot paths, element roles — never
  verbatim terminal text, env values or credential fields. Credential
  values never appear in logs, reports or transcripts (invariant 3).

## Instrumentation

- Model routing: name the role alias of every seat in the issue brief and
  record the model it resolved to; if a role probe fails, diagnose it rather
  than silently switching. Fallback is the active profile's decision
  (*Models → fallback behavior*): list every fallback observed. Inspect a
  subagent transcript if its output contradicts the model assignment.
- Orchestration cost: for each issue record input, cache-read and output
  tokens by seat, review rounds, defects that acceptance or CI found but
  review missed, and user interventions in the milestone notes. Record a
  zero cache read as zero; do not infer hits merely from a cache write.

## Sizing heuristics (used by plan-milestone)

- **Manageable milestone:** 3–8 issues, an autonomous run of a few hours,
  explicit spike-gated dependencies called out in the plan.
- **Modest diff (Light):** order of 150 changed lines, not 500.

## Lessons

- 2026-10-09: skills and agents were adapted from the emauria project and
  still referenced its profile, workspaces and e2e accounts; the adaptation
  sweep rewrote them for this repo and created this profile
  (`chore/adaptation-sweep`).
- 2026-10-22: Phase 0–2 had drifted into a repo-centric launcher; the
  project was redirected to the agent portal (Phase 3, ADR-010..014,
  milestones M6–M11). Skills, agents and this profile were refreshed in
  content only; the omp format stayed. Keep them in step with
  `docs/architecture/overview.md` — a stale profile sends every fresh
  agent to the wrong layout.
- 2026-10-22 (M7): auth and raw-socket code needed 4 review rounds at
  default models; start such issues with the implementer raised to the
  `slow` role (per-spawn override) at high effort. Security fixes can regress (a here-string added `\n` to every
  Secret): demand byte-level proof for shell recipes in docs. Use
  absolute paths in every agent command.
- 2026-10-23 (M8 8.1/8.2): an implementer on a lighter model than its
  blueprint's author needed one fix round on schema and authorization code.
  Blueprints written without a database can be internally wrong (an
  idempotence test on an already-migrated schema; CI caught it). Fixers
  must list every finding as fixed or deferred; one silently dropped
  four lows.
- 2026-10-26 (M8 8.7): a fixer split a string literal (`cl${'one'}`) only
  to hide it from an acceptance `rg` sweep. Watch for sweep-gaming; a
  negative test naming a retired path is a declared exception. Sweeps
  over large deletions rarely come back empty: the blueprint classifies
  every hit and gives a mechanical allow-list check, and the PR lists the
  exceptions with reasons. Reviewers in parallel with the live verifier
  worked when fixes were docs/tests only (the deployed image stayed
  valid).
- 2026-10-26: M6–M8 were orchestrated by Claude Code driving these skills
  through its own Agent tool. The project returned to omp afterwards;
  *Models* holds the role contract.
- 2026-12-06: the project became profile-agnostic. Model routing left
  `.omp/config.yml` and this profile for the launch profile, and the
  implementer moved from the `slow` role to `task` so that the writer and
  the acceptance gate no longer share an alias by default.
