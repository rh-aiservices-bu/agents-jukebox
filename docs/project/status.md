# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-23. **M13 — Agent reliability is merged on
`milestone/m13-reliability` @ `e648248a` and live-verified on the deployed
build `milestone-m13-reliability-e648248@sha256:95a15c35…` in namespace
`aj-dev` (single deploy, 2026-11-23); the branch is **not merged to `dev`**
yet (draft PR #237). 0.4.0 remains the released version: `main` @
`5cd2d66b`
(PR #222), annotated tag `v0.4.0`, release image
`quay.io/rh-aiservices-bu/agents-jukebox:0.4.0` @
`sha256:2d1cfbf82e1b7fe7c4c503f90497fa78b752088255dcb29abf90e03fdd357454`.
Release content lives in `CHANGELOG.md` § `[0.4.0]`; the M13 entries are
under `[Unreleased]`. Last known deployment: cluster `98hl9`, namespace
`aj-dev`, 0.4.0 from a from-scratch `install.sh all` (2026-11-21) — the
environment is ephemeral, re-verify it before a live session.

## Current phase / milestone

Phase 3 is complete and closed (M6–M12, the M10.5 hardening milestone
and **M11 — Release 0.4.0**). The current milestone is **M13 — Agent
reliability** (GitHub milestone #15), cut from the 0.4.0 live-sweep
findings on lifecycle, the delete path and presence:

- **Merged** on `milestone/m13-reliability`, each CI-green and accepted:
  #225 (revoked-user terminal notice, frontend only), #216's glyph half
  (ccbox presence matches Claude 2.1.303's real working-title glyphs;
  pack version `2026.11.21.1`), #224 (DELETE-scoped
  `409 lifecycle_outcome_unknown`, start's leftover-Pod
  `409 agent_busy`, a best-effort attempt stamp on lifecycle operations
  that enter the runtime or the lock), and
  #176 (credential-provider/profile teardown on delete with a
  fail-closed 502, the credential POST joins the agent lock,
  `ops/cli.js orphans [--delete]`).
- **Live-verified 2026-11-23** on the deployed M13 image (all six rows;
  evidence `logs/verify-m13/live-20261123.md`): #153 Claude cwd/file,
  #216 presence parity, #225 revocation notice (both themes), #176
  credentialed delete + sweep, #224's both classifications, #122's five
  timed deletes (no router 504; see the note below).
- **Out of the milestone**: #227 (ccbox inference; filed upstream with
  an ETA of weeks), with #230 (translating proxy) as the fallback.
  #229 (ccbox `done`/`error` presence) waits on #227.

## What works

Released 0.4.0, live-verified on 2026-11-19 and re-probed from scratch
on 2026-11-21 (`aj-dev`):

- SSO through Keycloak with PKCE `S256`; `console-user` is admin; the
  footer reports 0.4.0.
- Agent create → start → **running**; the private volume is Bound;
  `/term` is live with the harness TUI; the admin page renders in both
  themes (catalog, shared providers/volumes, advisor switch, ceiling,
  quotas).
- **Inference**: ocbox answered a prompt end to end (4.4 s); from inside
  a sandbox the provider-injected key gets `/v1/models` 200,
  `/v1/messages` 200 (0.56 s) and `"stream":true` 200 (0.60 s, with
  `event: message_stop`). #124's stream hang and #160's 403 do not
  reproduce.
- **#178**: a denied egress drafts an advisor chunk; the console
  disables Approve for a chunk carrying enforcement, and the backend
  answers 400 `network_request_unapproved_field` for an admin too.
- **#150**: revoking a share closes a live terminal socket with `4403`,
  and the client does not reconnect (deletion uses the same cut,
  unit-pinned).
- **#181**: a mutating RPC past its deadline aborts as 409
  `agent_busy` with no retry (DELETE scopes its own outcome — see the
  live rows below).
- **#182**: PostgreSQL scaled to 0: `/api/ready` 503 in ~20 s, the
  console goes 0/1 with **0 restarts**, and recovery is automatic.

The M13 code is CI-pinned (Quality plus the `postgres:16` Test job on
every issue PR) and was live-verified on the deployed image on 2026-11-23;
see the live rows below.

## What does not work / is not verified

### M13 live rows — run 2026-11-23 on the deployed build

One image (`milestone-m13-reliability-e648248@sha256:95a15c35…`) was built
and deployed to `aj-dev` (single deploy, subsuming D1/D2). Evidence:
`logs/verify-m13/live-20261123.md`. All six rows passed their own
criterion:

- **#153 PASS** — Claude 2.1.303 reaches its own prompt through `/term`;
  `readlink /proc/594/cwd` and a relative `!` probe file are both
  `/sandbox/home`; no shim.
- **#216 PASS** — the projected presence went `idle → working → idle`
  under driven turns and the list badge rendered working/idle in both
  themes; `osc_title_idle` matched claude's live `✳` title. The `✻/✶`
  working title did not reappear live (the ~2 s turns all 400 under #227
  and the bottom-line rule won); the unit fixture and the 2026-11-11 tap
  evidence stand.
- **#225 PASS** — a live 4403 close shows the access-removed notice
  (both themes), no Reconnect; the list explains unshared/deleted agents.
  The stale page header after the close is the accepted #187 residual.
- **#176 PASS** — a credentialed delete answered 204 in 0.36 s, the
  gateway's providers and profiles returned to baseline, the PVC is gone
  and `ops/cli.js orphans` reports 0 candidates.
- **#224 PASS** — the concurrent DELETE/start pair produced
  409 `lifecycle_outcome_unknown` (15.2 s) and 409 `agent_busy` (16.6 s);
  the immediate start after the uncertain delete answered 409
  `agent_busy` (leftover workload Pod) and the next attempt 202 — no bare
  502; `updatedAt` was stamped.
- **#122 no router 504** — 5/5 cycles: the first DELETE answered the
  honest 409 `lifecycle_outcome_unknown` at ~15.07 s (the mutating-RPC
  admission deadline), and the retry answered 204 in ~0.1 s; row 404,
  sandbox and PVC gone; zero HTML 504s and zero level-50 records. The
  2026-10-22 observable does not reproduce.

### Not fixed / blocked

- **#227 (ccbox inference)** — vLLM's Anthropic-compatible route rejects
  Claude Code 2.1.303's inline `role:"system"` message entry with 400
  `literal_error`; filed upstream with an ETA of weeks. ccbox reaches
  its prompt but no turn completes. Reproduced from outside the sandbox
  with the same key, so it is request validation, not the relay, the
  policy or the credential.
- **#229 (ccbox presence)** — the manifest tier writes only
  `idle|working|blocked` for claude (no OSC 7501), so the done toast and
  the `Done, unseen` marker stay unavailable for ccbox agents until the
  heuristic lands after #227.
- ompbox was not re-probed on the 2026-11-21 install (ocbox was).
- **A running-agent delete took two calls on this cluster (#122 run,
  2026-11-23; fixed for the uncontended leg by #236).** The live run's
  first DELETE hit the 15 s generic RPC deadline and answered 409
  `lifecycle_outcome_unknown` (honest per #224), then the retry 204.
  #236 now bounds the sandbox-removal ADMISSION by
  `agentRuntime.deleteTimeoutMs` (45 s) like the wait leg, and raises the
  default Route timeout to 130 s for the admission + wait + volume + lock
  legs. The credentialed-teardown overflow (up to ~600 s at the default
  cap of 20) remains #236's open part and was not exercised live.

### Unit/CI-pinned, not run live

Covered in tests but not exercised live: #183's truncation notice and
multi-hundred-agent load (would need 500 seeded agents); #205's glyph
screenshot pass; the M12 blocked-dialog leg; the #90/#93 browser detail
passes beyond the admin page render.

## Next steps

1. **Publish the live-record docs** (this `status.md`, `lessons.md`,
   `phase-3.md`, `CHANGELOG.md`) on `milestone/m13-reliability` and update
   draft PR #237 — a fresh push grant is required; grants do not carry
   over.
2. **Close #122 and #153** with the evidence pointer
   (`logs/verify-m13/live-20261123.md`), then merge #237 into `dev`
   (user's call), then delete the four issue worktrees/branches.
3. **#236 decision**: the two-call running-agent delete (RPC admission
   bound) and the credentialed-teardown arithmetic against the 90 s Route
   timeout.
4. **#227 follow-up**: re-run Gate 0 when MaaS announces a build; if
   upstream declines, #230; then #229.
5. **Planning**: the next milestone over the remaining backlog. No
   release is cut for M13 (0.5.0 is later).

## Known limitations / debt

- Every agent delete on a pre-D2 console leaves its relay providers and
  profiles behind; the remediation is `ops/cli.js orphans` (dry run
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
