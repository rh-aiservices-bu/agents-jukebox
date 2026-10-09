# Overall plan — agents-jukebox

Phases and milestones with goals and rough scope. Cross-cutting work (CI,
deployment, docs) is explicit. Only the next milestone is planned in
detail; the rest is coarse and will be reshaped by what we learn.

Read with: [`status.md`](status.md) (where we are), [`../architecture/overview.md`](../architecture/overview.md)
(how it works), [`../architecture/adrs/`](../architecture/adrs/) (why),
[`spikes/`](spikes/) (what is unverified).

## Phase 0 — Foundations (current)

**M0 — Skeleton + reality checks.** An empty application with the quality
gate working (pnpm/npm workspace, lint, typecheck, test runner, CI on PRs
into `dev`), one deployment path (Helm chart for the console) already
working, plus the cluster reality checks that gate everything else:

- S4 + S5 first (cluster-level: OpenShell gateway + Agent Sandbox on
  OpenShift; labeled-PVC create with two concurrent workers on one PVC).
- S2 next (filesystem policy pinning one repo — the load-bearing
  assumption).
- S3 (terminal streaming from the SDK), S6 (create composition), S1
  (OIDC source) after.
- S7, S8 with the features they gate (clone flow, LLM launch).
- S9 (Kata runtime class under OpenShell — optional hardening,
  per-create opt-in) extends the S4/S5 cluster work.

Deliverable: quality gate green, spikes recorded in
[`spikes/`](spikes/), ADRs updated with findings, and a skeleton deployable
to the cluster.

## Phase 1 — Core console

**M1 — Repos + clone flow.** Repos PVC wiring, repo list from the PVC,
clone-via-sandbox flow with the git provider (S7 wiring lands here).

**M2 — Launch + terminal.** Sandbox launch from (repo × harness), five
sandbox templates, per-sandbox filesystem policy (S2 shape), tmux + xterm
terminal bridge (S3), lifecycle panel (status/logs/stop/delete).

**M3 — Credentials + editor links.** Provider attachments per create
(S8), editor deep-links (`--editor vscode|cursor`), shared env ConfigMap
(ADR-006 channel 1).

## Phase 2 — Productization

**M4 — Multi-worker guardrails.** Second-worker warning per repo
(ADR-003), worktree guidance in the UI, sandbox naming conventions.

**M5 — Release readiness.** Helm polish, OpenShift route + OIDC (S1),
CHANGELOG discipline, version tags, first tagged release from `dev` to
`main`.

## Later (coarse, will change)

- Team mode: namespace per user, RBAC mapping (builds on S1).
- Sandbox metrics surfaced in the lifecycle panel.
- Harness config screens (central `.config/` management UI).
