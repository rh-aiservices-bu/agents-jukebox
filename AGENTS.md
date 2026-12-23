# AGENTS.md — agents-jukebox

OpenShift-native portal where users log in, create and share AI agents
(Jukebox harness images running as OpenShell sandboxes) and work with them
in the browser. Lean index: knowledge lives in the docs — read what the
task needs, don't guess.

## Index

| Read | When |
|---|---|
| [`.omp/RULES.md`](.omp/RULES.md) | Hard behavior rules: commit freely, but ALWAYS ask before pushing or creating PRs |
| [`docs/project/status.md`](docs/project/status.md) | Where we are right now — read first every session |
| [`docs/project/overall-plan.md`](docs/project/overall-plan.md) | What we build, in what order; the user decisions that shape each phase (Phase 3 is closed; what follows is in status.md) |
| [`docs/project/plans/phase-3.md`](docs/project/plans/phase-3.md) | Phase 3 history: the M6–M11 plan, one item per GitHub issue, plus the M10.5 hardening milestone and M12 — Phase 3 closed 2026-11-21 (M11 released 0.4.0) |
| [`docs/architecture/target-architecture.md`](docs/architecture/target-architecture.md) | Where the system is going — the north star (proposed 2026-12-03): session layer, chat, offerings, declarative lifecycle. Direction, not shipped behaviour: build nothing from it without a planned item |
| [`docs/project/plans/phase-5.md`](docs/project/plans/phase-5.md) | Phase 5 plan, M22–M42 — decisions of 2026-12-03 and 2026-12-16 recorded, order of the open milestones, mirrored to GitHub (milestones and issues); pipelines agreed per milestone |
| [`docs/project/lessons.md`](docs/project/lessons.md) | Verified facts about the gateway, the cluster and the images — rely on them, don't re-discover them |
| [`docs/architecture/overview.md`](docs/architecture/overview.md) | How the target system works: topology, agent model, modules |
| [`docs/architecture/provisioning-guide.md`](docs/architecture/provisioning-guide.md) | Building a client for `POST /api/agents/from-offering`: the request in both forms, the idempotency key, the setup status, the delegated identity, the reference client |
| [`docs/architecture/harness-image-contract.md`](docs/architecture/harness-image-contract.md) | What a harness image must guarantee the console and terminal bridge; read before changing `images/` or a harness pin |
| [`docs/architecture/adrs/`](docs/architecture/adrs/) | Why it is this way; ADR-010 to ADR-014 are the Phase 3 decisions, ADR-015 the M17 audit trail, ADR-016 the M23 session layer, ADR-017 the M25 offerings and delegated identity, ADR-018 the M26 declarative lifecycle, ADR-020 the M29 GitHub App token service, **ADR-021 the M43 GitHub access on demand (ADR-012/ADR-020 amended)**; earlier ones carry superseded/amended notices — do not weaken them without a written counter-argument |
| [`infra/dev-install/README.md`](infra/dev-install/README.md) | Installing or rebuilding a dev environment; the only path for platform profiles, templates and the realm (ADR-014) |
| [`docs/project/spikes/`](docs/project/spikes/) | Unverified assumptions; do not build gated surfaces before the spike lands |
| [`docs/README.md`](docs/README.md) | Documentation rules: lean context, admission-gated ADRs, recorded spikes |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Workflow: `dev` integration branch, milestone branches, PRs, quality gate, releases |

## Invariants — never violate

1. Agents run as OpenShell sandboxes (Kubernetes driver). Never
   Apptainer-in-container, never plain pods bypassing OpenShell.
2. Every agent sandbox mounts its agent volume AND carries a per-sandbox
   filesystem policy granting exactly its volumes under
   `hard_requirement`. No create path skips the policy.
3. Harness/LLM/tool credentials are never persisted by the console: not
   in the database, env, logs or chart values. They are relayed once to
   OpenShell providers and referenced by name afterwards (ADR-012).
4. Nothing is exposed unauthenticated: every `/api/*` route except
   health, readiness (`/api/ready`, #182) and auth, and every `/term`
   upgrade, requires the Keycloak session, or — on the reviewed
   `BEARER_API_ROUTES` allow-list only — a delegated bearer token from an
   allow-listed client (ADR-017; such a caller is never an administrator);
   backend to gateway uses the service credential.
5. One catalog entry per harness key, always digest-pinned
   (`<registry>/<repo>:<tag>@sha256:<digest>`); never bundle harnesses
   into one image. Two keys may share an image; the registry is an
   administrator's choice. All six shipped defaults are built in this
   repository (`images/<key>`, published to
   `quay.io/rh-aiservices-bu/agents-jukebox-images/<key>`); ocbox, hmbox,
   cxbox, ccbox, qcbox and ompbox also carry the session host (#357, #378,
   #384, #385, #386, #387). A catalog image change is
   security-sensitive: it is audited (#194) and never shipped unpinned.
6. Secrets never go through `--env` or volume mounts in a sandbox create
   spec; the Kubernetes driver does not support caller-selected
   ConfigMap/Secret mounts for sandboxes — do not add them. This invariant
   governs the credential channels of SANDBOX create specs: the console's
   own DB Secret file mount and the PostgreSQL pod's password env are
   intentional platform wiring (ADR-013), not violations and not
   precedents for sandbox specs. Shared non-secret env and the derived
   inference env are injected by the backend into every inline create spec
   (ADR-006 as amended).
7. Never push directly to `main` or `dev`; everything goes through PRs.
8. Authorization is enforced in the backend for every agent operation
   (owner, shared-with, admin). The UI is never the only gate (ADR-011).
9. Nothing from a conversation — message text, tool input/output, file
   names or content, first-task text — appears in a log line, an audit
   line or the database outside the session tables: `session_events`,
   `sessions.title`, `first_tasks`, `session_outbox` and
   `channel_frames`. Ids, event types, sizes, `seq` and the audit actor
   are allowed. ADR-016 records the owner's 2026-12-03 acceptance of D8,
   without exception.

## Instructions

- Verification: lint + typecheck + tests before completing work; UI
  changes verified in the browser in both themes; sandbox behavior
  changes exercised against a real gateway, not mocked only
  (gate commands: `CONTRIBUTING.md` § Quality gate). Live check: a
  Keycloak login, a launch through the API, then `/term` over a
  WebSocket; one sandbox at a time, and no deletes in unattended runs.
  Any live row that claims network works starts with the **egress
  preflight** in `docs/architecture/deployment.md` § Sandbox egress
  (#295): a `connect()` failure there invalidates the row — never record
  it as passed. (OpenShell 0.1.10 could not serve egress on a node kernel
  below 6.4; `0.1.11` fixed that and is what `aj-dev` runs since
  2026-12-01 — a failure now means a real policy/path problem, not the
  old kernel limit.)
- Never pipe a test, build or dev command into `head` (or anything
  else that exits before the command does): send the output to a file
  under an untracked scratch path and `grep`/`tail` that. The closed pipe leaves the run
  alive in the background: `pnpm -C apps/frontend test 2>&1 | head -40`
  passed 8 GB within 10 s of `head` exiting and got two agent
  containers killed (2026-11-26).
- A new unsafe `/api` route needs exactly one `auditWrite` event or a
  documented exemption (`docs/architecture/overview.md` § Audit logging,
  ADR-015) — `__tests__/audit-coverage.test.ts` fails otherwise. Never put
  a body, header, token or free text in the line.
- UI follows the sardeenz pattern (ADR-013): PatternFly 6 only,
  `pf-v6-` classes, `--pf-t--` tokens, no hardcoded colors; port
  sardeenz components rather than inventing new shells.
- Documentation is the project's memory: update
  `docs/architecture/`, `docs/project/status.md`, `lessons.md` and ADRs
  whenever behavior or design changes; remove obsolete docs.
- Per-area `AGENTS.md` files (`apps/frontend/`, `apps/backend/`,
  `apps/session-host/`) hold
  only that area's specifics; keep this file lean — derivable content
  moves to docs.
- **Model routing is never named in this repository.** Skills, agent
  definitions, briefs and docs refer to role aliases only (`default`,
  `smol`, `task`, `plan`, `slow`); which model serves a role is the launch
  profile's business, outside the repo
  ([`docs/development/agent-profile.md`](docs/development/agent-profile.md)
  § Models). Never add `modelRoles`, a model id or a provider name to
  `.omp/`; `bash scripts/harness/profile-agnostic.test.sh` fails if one
  appears.
- **Turborepo:** before changing `turbo.json` or a turbo command, read the
  docs bundled with the installed version (`node -p
  "require.resolve('turbo/package.json')"` from a workspace that depends on
  it, then its `docs/`), not memory. The block `turbo` appends to this file
  is switched off (`"agentGuidance": false`).
- **Parallel sessions:** sessions sharing this checkout coordinate through
  the shared `.session-bus/` scratch directory at the main checkout's root — **absolute paths only**, since a
  worktree's untracked `.session-bus/` is a different directory. Read
  [`docs/development/parallel-sessions.md`](docs/development/parallel-sessions.md)
  before running a heavy gate while another session is active: CPU lock,
  shared test database, live-cluster lock, message bus, merge claim. The
  CPU-lock line is restated in every subagent brief. Never merge to `dev`
  without the owner.
- **The coding orchestra:** a milestone can instead run across sandboxes —
  a pilot and implementer seats. Read
  [`docs/development/coding-orchestra.md`](docs/development/coding-orchestra.md);
  the permission delta is in `.omp/RULES.md` § The coding orchestra
  (implementers push and open their pull request without asking, the
  pilot merges into `milestone/*` and deploys to the development
  namespace; `dev`/`main`, the stable namespace and Helm uninstall stay
  with the owner).
