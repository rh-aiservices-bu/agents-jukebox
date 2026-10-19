# Overall plan — agents-jukebox

Phases and milestones with goals and rough scope. Cross-cutting work (CI,
deployment, docs) is explicit. Only the next phase is planned in detail
(`docs/project/plans/phase-<N>.md` — created after the previous phase
finishes, revised with the user before execution); the rest is coarse and
will be reshaped by what we learn.

Read with: [`status.md`](status.md) (where we are), [`../architecture/overview.md`](../architecture/overview.md)
(how it works), [`../architecture/adrs/`](../architecture/adrs/) (why),
[`spikes/`](spikes/) (what is unverified).

## Phase 0 — Foundations (complete)

**M0 — Skeleton + reality checks. DONE (2026-10-10).** The quality gate
works (pnpm/Turborepo workspace, lint, typecheck, test runner, CI on PRs
into `dev`), the Helm chart deployment path renders (2 Deployments + 2
Services), and all nine cluster reality checks landed with verdicts —
S4/S5/S2/S3/S6/S1/S7/S8 **go**, S9 **Kata no-go on the current cluster**
(runtime-class plumbing go). The stack is pinned from the run: Agent
Sandbox controller v1.0.6, OpenShell 0.1.3, target cluster OpenShift
4.21.35 (single node, OVN-Kubernetes, ODF CephFS RWX). Findings in
[`spikes/`](spikes/), ADRs updated with the verified consequences,
current state in [`status.md`](status.md).

Delivered: quality gate green (host-side dynamic gate + CI), spikes
recorded in [`spikes/`](spikes/), ADRs updated with findings, and a
skeleton deployable to the cluster.

## Phase 1 — Core console (complete)

**M1 — Repos + clone flow. DONE (merged into `dev` via PR #34,
2026-10-12; real-gateway clone legs validated).** Repos PVC wiring, repo
list from the PVC, clone-via-sandbox flow with the git provider,
AGENTS.md bootstrap. Consumed the settled S7 wiring and S6 create
composition.

**M2 — Launch + terminal. DONE (merged into `dev` via PR #35,
2026-10-14; D7 stop leg + clone legs validated live).** All four issues
delivered: #25 sandbox launch from (repo × harness), five sandbox
templates, full M2 gateway-client surface, backend image + Helm mounts,
the #26 per-sandbox filesystem policy (`composePolicy` on every launch,
`/dev/pts` included), the #27 tmux + xterm terminal bridge
(`/term/<name>` websocket over the gRPC exec stream, setsid bootstrap),
and the #28 lifecycle panel (list/stop/logs/delete proxies + the
console shell).

**M3 — Credentials + editor links. DONE (merged into `dev` via PR #42
@ `8df40418`, 2026-10-19; fresh-cluster session re-validated every leg
live).** All seven issues delivered: #37 console topology (one release
into `openshell`, repos-pvc adoption), #41 frontend image, #38
provider attachments by reference, #39 shared env ConfigMap (six
templates), #32 unified error shape, #31 orphan-sandbox sweeper, #40
launch-form editor Select (`--editor vscode|cursor`). Wrap-up ADRs
written (ADR-009 + ADR-003/ADR-006 addenda).

## Phase 2 — Productization (in progress — M4 done, M5 next)

**M4 — Multi-worker guardrails. DONE (code complete 2026-10-19 on
`milestone/m4-multi-worker-guardrails` @ `ad283842` — the milestone PR
→ `dev` is the remaining gate).** All three issues delivered: #45
sandbox naming conventions (single-sourced in `packages/shared`,
documented in `overview.md`), #43 second-worker warning per repo
(advisory launch-form Alert, exact label-value match,
refresh-before-POST), #44 git-worktree guidance (one line in the #43
Alert). Wrap-up ADR candidates listed, not yet written.

**M5 — Release readiness (NEXT).** Helm polish, OpenShift Route + OIDC (S1:
Keycloak wiring, the `--set-string` auth-only gotcha, enable/revert
commands recorded in the S1 spike), CHANGELOG discipline, version
tags, first tagged release from `dev` to `main`.

## Later (coarse, will change)

- Team mode: namespace per user, RBAC mapping via the gateway's OIDC
  `roles_claim=groups` mode (builds on S1's group-mapping finding).
- Sandbox metrics surfaced in the lifecycle panel.
- Harness config screens (central `.config/` management UI).
