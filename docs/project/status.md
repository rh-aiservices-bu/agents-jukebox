# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-24. **0.5.0 is the released version.** `main` @
`cac6ae0a` ("Release 0.5.0", release PR #239), annotated tag `v0.5.0`,
release image `quay.io/rh-aiservices-bu/agents-jukebox:0.5.0` @
`sha256:9d38cbfc8318006c4bcd1ca0a6ab83ebef90a4774a0a0297afab135fe67e4440`
(revision `cac6ae0a`; built by run 45222832679 on the tag push). Release
content lives in `CHANGELOG.md` § `[0.5.0]`. `dev` @ `679d61e8` (the M14
merge, PR #247). **M14 is closed**: milestone #16 closed, its six issues
closed with live evidence, and the milestone plus issue branches deleted.
The next release (0.6.0) is the end of Phase 4, so `dev` is ahead of
`main` by the whole milestone.
Last known deployment: cluster `98hl9`, namespace `aj-dev`, the M14
milestone image `milestone-m14-credential-policy-3be66a1` @
`sha256:69d71888f4b9466b2b35f8e44d706234090d481dbac309538ceff3394bb6c9ed`
(Helm rev 4, pod `imageID` match, `/api/ready` 200, restarts 0; the tag
in `logs/dev-install/aj-dev.env`; evidence
`logs/verify-m14/live-20261124.md`). The environment is ephemeral —
re-verify it before a live session.

## Current phase / milestone

Phase 3 is complete and closed (M6–M12, the M10.5 hardening milestone and
**M11 — Release 0.4.0**). **M13 — Agent reliability (milestone #15) is
closed**: #176, #216, #224, #225, #122 and #153, each CI-green, merged to
`dev` through PR #237, and live-verified on 2026-11-23 on the deployed
milestone build (evidence `logs/verify-m13/live-20261123.md`). Release
0.5.0 adds #236's first half (see below).

**M14 — Credential & policy integrity (milestone #16) is closed**: all six
issues (#169, #175, #192, #193, #235, #236) merged to `dev` through PR #247
(`679d61e8`), one owner-run deploy of
`milestone-m14-credential-policy-3be66a1`, six live rows PASS
(`logs/verify-m14/live-20261124.md`), post-merge gate green (backend 1708
passed / 126 DB skips, frontend 536 passed). Every issue carries a
post-merge evidence comment. The six issue branches and the milestone
branch are deleted; `dev`, `main` and `spike/omnigent-gap-analysis` remain.

**Phase 4 continues after M14**: the phased roadmap is
`.omp/plans/phase-4-plan.md` (M15 credential lifecycle with #191 head, M16
identity, M17 admin+audit, M18 UX, M19 integration, M20 release 0.6.0).
Two findings from the M14 live sweep are backlog candidates before M15:
a credential DELETE cannot complete while the agent has a sandbox, and the
approve path is unreachable because every gateway-drafted chunk carries
`enforcement: UNSPECIFIED` (which #178 refuses).

## What works

Released 0.5.0; the M13 rows were live-verified on the deployed milestone
build (`milestone-m13-reliability-e648248@sha256:95a15c35…`, one deploy,
2026-11-23), and 0.5.0 differs from it only by #236's admission bound and
Route timeout, of which the uncontended delete was re-checked live on the
released image (single DELETE 204 in 31.4 s, first call).

- SSO through Keycloak with PKCE `S256`; `console-user` is admin; the
  footer reports 0.5.0.
- Agent create → start → **running**; the private volume is Bound;
  `/term` is live with the harness TUI; the admin page renders in both
  themes (catalog, shared providers/volumes, advisor switch, ceiling,
  quotas).
- **#178**: a denied egress drafts an advisor chunk; the console
  disables Approve for a chunk carrying enforcement, and the backend
  answers 400 `network_request_unapproved_field` for an admin too.
- **#150**: revoking a share closes a live terminal socket with `4403`,
  and the client does not reconnect (deletion uses the same cut,
  unit-pinned).
- **#181**: a mutating RPC past its deadline aborts as 409
  `agent_busy` with no retry (DELETE scopes its own outcome).
- **#182**: PostgreSQL scaled to 0: `/api/ready` 503 in ~20 s, the
  console goes 0/1 with **0 restarts**, and recovery is automatic.
- **Delete path is truthful (#224/#176/#236)**: an uncertain
  sandbox-removal admission answers `409 lifecycle_outcome_unknown`; a
  start colliding with a leftover workload Pod answers `409 agent_busy`
  instead of a bare 502; lifecycle operations that enter the runtime or
  the lock best-effort stamp `updatedAt`; a credentialed delete releases
  the relayed providers and profiles (live: 204 in 0.36 s, gateway back
  to baseline, PVC gone, `ops/cli.js orphans` 0 candidates); the delete
  admission is bounded by `agentRuntime.deleteTimeoutMs` (45 s) and the
  chart's Route timeout is 130 s.
- **M14 (#169/#192/#193/#235/#236), live on the milestone image**: the
  config save stamps the version it composed (a clean running agent saves
  and stays `restartRequired false`; a genuine pending bump is never
  silenced); an admin ceiling save pushes live to running agents
  (`push: complete`, 1 of 1 applied) and a blocked host is unreachable in
  the same sandbox without a recreate; an approved rule shows with its
  approver and date, and a revoke answers 200 `removed:true,
  applied:live`, drops the host from the effective list and denies the
  request live; a credential create racing a credential DELETE serializes
  on the per-agent lock with exactly one provider added and one removed
  and `ops/cli.js orphans` 0; an agent delete with 3 credentials answers
  204 in 3.2 s and releases its providers and PVC (0 credentials: 32.3 s).
- **Revocation notice (#225)**: a live `4403` close shows the
  access-removed notice in both themes with no Reconnect; the agents
  list explains that an unshared or deleted agent leaves the list.
- **ccbox presence (#216)**: the manifest pack classifies Claude
  2.1.303's real working title glyphs (`✻`/`✶`, pack
  `2026.11.21.1`); the projected presence went `idle → working → idle`
  under driven turns and rendered in both themes.
- **Claude cwd (#153)**: Claude 2.1.303 reaches its own prompt through
  `/term`; `/proc/<pid>/cwd` and a relative probe file are both
  `/sandbox/home`; no shim.

## What does not work / is not verified

- **#227 (ccbox inference)** — vLLM's Anthropic-compatible route rejects
  Claude Code 2.1.303's inline `role:"system"` message entry with 400
  `literal_error`; filed upstream with an ETA of weeks. ccbox reaches
  its prompt but no model turn completes. Reproduced from outside the
  sandbox with the same key, so it is request validation, not the relay,
  the policy or the credential. The console side is proven correct.
- **#229 (ccbox presence)** — the manifest tier writes only
  `idle|working|blocked` for claude (no OSC 7501), so the done toast and
  the `Done, unseen` marker stay unavailable for ccbox agents until the
  heuristic lands after #227.
- **Credential DELETE cannot complete while the agent has a sandbox**
  (live, M14): the gateway (0.1.5) refuses `DeleteProvider` for a provider
  attached to a sandbox — running *or* stopped — so the provider → profile
  → row teardown stops at the provider, answers 502
  `credential_delete_failed` and leaves the row intact. Fail-closed, but
  `api.md`'s "every DELETE is retryable" never converges until the sandbox
  is deleted. Backlog candidate; orthogonal to #235, whose lock works.
- **The approve path is unreachable** (live, M14): every gateway-drafted
  advisor chunk observed carries `enforcement: UNSPECIFIED`, which the
  shipped #178 check refuses (400 `network_request_unapproved_field`, admin
  included), so no approved rule can be created through the console on this
  gateway; #193's read/revoke surfaces were exercised on a seeded row.
  Backlog candidate naming the gateway-side ask. #236's bounded teardown is
  no longer open — it was exercised live (204 in 3.2 s with 3 credentials,
  32.3 s worst observed, both inside the 130 s Route).
- ompbox was not re-probed on the 2026-11-21 install (ocbox was).
- **Deferred verification debt**: #183's 500-agent load leg (unit-pinned), #205's glyph screenshot pass, the M12 blocked-dialog leg, the
  #90/#93 browser detail passes beyond the admin page render.

## Known limitations / debt

- Every agent delete on a pre-0.5.0 console leaves its relay providers
  and profiles behind; the remediation is `ops/cli.js orphans` (dry run
  first — `deployment.md` § Operator runbook). The sweep cannot tell an
  adopted relay provider from an orphan, so a provider registered in
  `shared_providers` is excluded and needs manual handling.
- After #224, an agent's `updatedAt` moves on lifecycle operations that
  enter the runtime or the lock — a start/stop/delete attempt (success
  or failure) and a failed recreate — and the stamp is best-effort,
  while the pre-runtime refusals (running-cap 409, PVC 5xx) do not move
  it. A rename and a successful recreate (its generation bump) also move
  the column, so a staleness check must not read it as activity.
- #179's per-agent lock is per-process (two pods in a RollingUpdate
  window), and rate-limit buckets are per-pod in memory — correct for
  the single-replica deployment the chart ships. The #176 credential
  POST lock inherits the same residual.
- #225 has one close code for two causes (unshared or deleted), so its
  notice names both; #187's stale agent page stays an accepted residual.
- #183's draft-count sweep has no deadline (a hung gateway costs
  `ceil(stale/4) × RPC-timeout` per list request); the eviction prune is
  skipped on fully-cached sweeps; ascending order keeps the oldest 500;
  the total/list two-read race is advisory.
- M12: NOTICE/licensing placement for the Apache-2.0 rule data;
  manifest sweep latency (~0.5 s per pane RPC).
- Shared agents share storage, credentials and session (ADR-011).
- Branch `spike/omnigent-gap-analysis` is unmerged and stays until the
  user decides.

## Next steps

1. **M15 planning** (`plan-milestone`): credential lifecycle, #191 head,
   per `.omp/plans/phase-4-plan.md`. Fold #248 and #249 in, or leave them
   for their own milestone — they gate the credential UI work.
2. **#248 / #249**: the two M14 live findings — a credential DELETE that
   cannot complete while the sandbox exists, and the approve path #178
   refuses for every gateway-drafted chunk.
3. **Release 0.6.0** closes Phase 4 (after M15–M19): version bump across the
   four surfaces, CHANGELOG, PR `dev → main`, tag, release image.
4. **#227/#229/#230**: re-run Gate 0 when MaaS announces a build; if
   upstream declines or still 400s, point at #230.
