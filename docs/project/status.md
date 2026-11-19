# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-19. **0.4.0 is released.** `main` @ `5cd2d66b`
(PR #222, merged with a merge commit), annotated tag `v0.4.0`, release image
`quay.io/rh-aiservices-bu/agents-jukebox:0.4.0` @
`sha256:2d1cfbf82e1b7fe7c4c503f90497fa78b752088255dcb29abf90e03fdd357454`.
`dev` @ `8f351544`. The release notes, every capability and every
hardening bound shipped in it live in `CHANGELOG.md` § `[0.4.0]`.

## Current phase / milestone

Phase 3 is complete: M6–M12 and the M10.5 hardening milestone all
shipped. **M11 — Release 0.4.0** landed the docs/ADR sweep (#96), the
version surfaces and CHANGELOG (#97) and the from-scratch install run
plus its two dev-install fixes (#95). What remains of M11 is live
verification of the released artifact: the deployed console reporting
0.4.0 (#97) and the user-driven provider setup + browser acceptance
pass (#95). Both need a cluster session; the container has no
`KUBECONFIG` (see [`infra/dev-install/README.md`](../../infra/dev-install/README.md)).

## What works

The full Phase 3 portal, deployed from 0.4.0 and validated end to end
into a fresh namespace (`aj-m11`) from the pre-release slug image:
pods ×3 Ready, Route admitted, `/api/health` 200, `/api/ready` 200,
`/api/auth/me` 401 unauthenticated, SPA 200, Keycloak OIDC issuer +
JWKS in the gateway log, 6/6 agent profiles. Scope per
[`plans/phase-3.md`](plans/phase-3.md) and the architecture in
[`../architecture/overview.md`](../architecture/overview.md).

## What does not work / is not verified

- **#97 acceptance tail** — the deployed console must report 0.4.0
  after a redeploy with `CONSOLE_TAG=0.4.0`; the issue closes then.
- **#95 remaining legs** — Phase A providers (port-forward, gateway
  add in device-code mode, github + the five MaaS providers) and Phase B
  browser acceptance (SSO login on the Route, admin `/api/auth/me`, one
  agent create → Ready). Credentials for the shared realm users are in
  `logs/credentials/dev-install/` (they pre-date this install and are
  not reset by the realm step).
- **#216 (claude 7501 emission)** — claude 2.1.303 emits no OSC 7501
  state frames even with the startup probe answered, so ccbox
  `done`/`error` can never fire from the tap (S16 V2 answered
  negatively); ccbox presence rides the manifest tier only. Decision
  pending.
- **Deferred live legs** (cluster session; unit/CI evidence only):
  #177 post-fix no-attach re-probe; #181 Grpc-Timeout server-side
  observation; #182 kubelet NotReady on a DB outage; #178 badge
  both-theme pass; #179 two-tab DELETE-vs-recreate; #183 browser
  both-theme truncation notice + multi-hundred-agent load; #205 glyph
  screenshots; the M12 blocked-dialog live leg; the M10 browser passes
  for #90/#93; #150's revocation close codes.
- **#124 (MaaS `/v1/messages` 400)** reproduced live; also blocks the
  ccbox claude startup (#160).

## Next steps

- **Cluster session**: redeploy with `CONSOLE_TAG=0.4.0`, confirm the
  footer reports 0.4.0 (#97), then run #95 Phase A and B.
- **Decision**: #216 (claude/7501 emission gap) — tap removal or
  manifest-only presence for ccbox.
- **Browser session**: the deferred live legs above.
- **Backlog, spec'd and open**: #185 (dedup), #191 (profile freeze),
  #169 (`markConfigApplied` TOCTOU), #122, #143, #153/#160 (harness
  probes), #99/#100/#101/#103/#105/#106/#107.

## Known limitations / debt

- #179's per-agent lock is per-process (a RollingUpdate window has two
  pods); rate-limit buckets are per-pod in-memory — both correct for
  the single-replica deployment the chart ships.
- #183's draft-count sweep has no deadline (a hung gateway costs
  `ceil(stale/4) × RPC-timeout` per list request); the eviction prune
  is skipped on fully-cached sweeps (the DELETE hook is the backstop);
  ascending order keeps the oldest 500; the total/list two-read race is
  advisory.
- M12: NOTICE/licensing placement for the Apache-2.0 rule data;
  manifest sweep latency (~0.5 s per pane RPC).
- Shared agents share storage, credentials and session (ADR-011).
- Branch `spike/omnigent-gap-analysis` is unmerged and stays until the
  user decides.
