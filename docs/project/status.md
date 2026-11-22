# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-21. **M13 — Agent reliability is in progress on
`milestone/m13-reliability`**: four fixes are merged there (last code
commit `b40f2ac7`) and the branch is **not merged to `dev`** (`dev` @
`3b0256db`). 0.4.0 remains the released version: `main` @ `5cd2d66b`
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
- **Pending**: #122 and #153, both live-only verifications.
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

The M13 code itself is unit/CI-pinned only (Quality plus the
`postgres:16` Test job on every issue PR); see the live rows below.

## What does not work / is not verified

### Live rows pending a deploy

None of the four merged fixes is on a deployed image. **D1** (wave-1
image: #224, #225, #216) and **D2** (#176) are user-run Helm deploys.
Until they exist these rows are unrun, and no claim beyond CI holds:

- **#225** — a share revoked while attached shows the access-removed
  notice (both causes named, no Reconnect) instead of the generic
  not-shared copy; the list's empty state explains unshared or deleted
  agents. Browser, both themes.
- **#216** — a live ccbox prompt paints the working title glyph and the
  manifest tier projects `working → idle`; presence is projected;
  browser, both themes. The model call may still 400 under #227 — the
  title paints during it.
- **#224** — delete's `409 lifecycle_outcome_unknown` is "observe if it
  fires"; the start leftover-Pod `409 agent_busy` retry converges.
- **#176** — after a user-run delete, `openshell provider list` and
  `profile list` are back to baseline, and `ops/cli.js orphans` counts
  only the pre-existing set.
- **#122** — five timed `deleteData=true` deletes through the Route
  answer 204 inside its 90 s timeout, on the D2 build (the delete
  sequence changed). By arithmetic, not measured: ~100 s contended
  (30 s lock + 15 s admission + 45 s delete wait + ~10 s volume) **plus
  2 × 15 s × credentials** for the #176 teardown inside the lock — ~130 s
  with one credential and ~700 s at the default cap of 20, against the
  90 s Route timeout. #236 owns the decision (bound the teardown, raise
  the timeout, or accept the 504); no timeout change is made without a
  reproduction.
- **#153** — only Claude's row remains: through `/term`, the correlated
  live process's `/proc/<pid>/cwd` plus a relative `!` probe file, both
  in `/sandbox/home`. The probe is local, so #227 does not gate it; it
  needs a live grant (Stop only, no deletes).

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

### Unit/CI-pinned, not run live

Covered in tests but not exercised live: #183's truncation notice and
multi-hundred-agent load (would need 500 seeded agents); #205's glyph
screenshot pass; the M12 blocked-dialog leg; the #90/#93 browser detail
passes beyond the admin page render.

## Next steps

1. **Deploy**: D1, then D2 (user-run `helm upgrade`; capture values with
   `helm get values` and apply `-f` + `--reset-values`; rollback target
   0.4.0). Every live row quotes the digest it ran on.
2. **Run the M13 live rows above** in an attended session with a fresh
   grant. Deletes are user-authorized; #153 stops and reports if
   `ECONNREFUSED` recurs.
3. **Milestone → `dev` PR** once the rows are recorded (draft body in
   `.omp/plans/m13-pr.md`). #122 and #153 stay open until their rows are
   accepted or explicitly dispositioned; the milestone closes then. A
   new push/PR/merge grant is required — grants do not carry over.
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
