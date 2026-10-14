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

## Phase 1 — Core console (in progress — M1 + M2 done, milestone PR pending)

**M1 — Repos + clone flow. DONE (merged into `dev` via PR #34,
2026-10-12; real-gateway clone legs validated).** Repos PVC wiring, repo
list from the PVC, clone-via-sandbox flow with the git provider,
AGENTS.md bootstrap. Consumed the settled S7 wiring and S6 create
composition.

**M2 — Launch + terminal. DONE (2026-10-13, on
`milestone/m2-launch-terminal` @ `2cdabc3b` — not yet merged to `dev`).**
All four issues delivered: #25 sandbox launch from (repo × harness),
five sandbox templates, full M2 gateway-client surface, backend image +
Helm mounts; #26 per-sandbox filesystem policy (`composePolicy` on
every launch, `/dev/pts` included); #27 tmux + xterm terminal bridge
(`/term/<name>` websocket over the gRPC exec stream, setsid bootstrap);
issue #28 lifecycle panel (list/stop/logs/delete proxies + the console
shell). Verified + accepted in-container; the real-gateway legs (incl.
the D7 stop leg) and 4e/4f/4g ride the in-cluster M2 deploy.

**Next:** the M2 milestone PR → `dev`, then the in-cluster deploy +
real-gateway validation legs (runbook in [`status.md`](status.md)),
then **M3**.

**M3 — Credentials + editor links.** Provider attachments per create
(S8: one profile per harness, by reference — the settled S6 shape),
editor deep-links (`--editor vscode|cursor`), shared env ConfigMap
(ADR-006 channel 1).

## Phase 2 — Productization

**M4 — Multi-worker guardrails.** Second-worker warning per repo
(ADR-003), worktree guidance in the UI, sandbox naming conventions.

**M5 — Release readiness.** Helm polish, OpenShift Route + OIDC (S1:
Keycloak wiring, the `--set-string` auth-only gotcha, enable/revert
commands recorded in the S1 spike), CHANGELOG discipline, version
tags, first tagged release from `dev` to `main`.

## Later (coarse, will change)

- Team mode: namespace per user, RBAC mapping via the gateway's OIDC
  `roles_claim=groups` mode (builds on S1's group-mapping finding).
- Sandbox metrics surfaced in the lifecycle panel.
- Harness config screens (central `.config/` management UI).
