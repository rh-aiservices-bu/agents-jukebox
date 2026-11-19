# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-19. **0.4.0 is released and live-verified.** `main` @
`5cd2d66b` (PR #222, merged with a merge commit), annotated tag `v0.4.0`,
release image `quay.io/rh-aiservices-bu/agents-jukebox:0.4.0` @
`sha256:2d1cfbf82e1b7fe7c4c503f90497fa78b752088255dcb29abf90e03fdd357454`;
`dev` @ `d1299dcb`. The release notes, every capability and every
hardening bound shipped in it live in `CHANGELOG.md` § `[0.4.0]`.
A cluster session on 2026-11-19 ran the released image end to end and
cleared the deferred live legs (below).

## Current phase / milestone

Phase 3 is complete and closed: M6–M12, the M10.5 hardening milestone
and **M11 — Release 0.4.0** (docs/ADR sweep #96, version surfaces #97,
from-scratch install #95). The milestone is closed with no open issues.
What is left of Phase 3 is not release work: one inference-path defect
(#124), three small findings filed from the live sweep (#224, #225 and
the #216 presence gap), and the backlog below.

## What works

The full Phase 3 portal, deployed from 0.4.0 and validated end to end
into a fresh namespace (`aj-m11`): pods ×3 Ready, Route admitted,
`/api/health` 200, `/api/ready` 200, `/api/auth/me` 401 unauthenticated,
SPA 200, Keycloak OIDC issuer + JWKS in the gateway log, 6/6 agent
profiles. Scope per [`plans/phase-3.md`](plans/phase-3.md) and the
architecture in [`../architecture/overview.md`](../architecture/overview.md).

Live-verified on the released image (2026-11-19, all with evidence on
the issues):

- SSO `/api/auth/login` → Keycloak with PKCE `S256`; `console-user` is
  admin; the footer reports 0.4.0.
- Admin page renders in both themes with zero console errors (catalog
  5/5, shared providers/volumes, advisor switch, ceiling, quotas).
- Agent create through the UI → start → **running**, `/term` live with
  the harness TUI.
- **#178** — a denied egress drafts an advisor chunk; the console shows
  "Cannot be approved: the proposal carries enforcement", disables
  Approve, and the backend answers 400 `network_request_unapproved_field`
  for an admin too.
- **#150** — revoking a share closes the live socket with **4403**
  ("authorization revoked") and the client does not reconnect.
- **#181** — a mutating RPC that exceeds the deadline aborts and is
  classified 409 `agent_busy` with no retry.
- **#182** — PostgreSQL scaled to 0: `/api/ready` 503 within ~20 s, the
  console Pod goes NotReady with **0 restarts** (liveness is DB-free and
  never fires); recovery is automatic when the DB returns.

## What does not work / is not verified

- **#124 (inference path)** — the dominant gap: a sandbox with providers
  attached cannot use the model. ccbox answers **403** from MaaS on both
  `/v1/models` and `/v1/messages` (four probes out of four; `claude -p`
  → "Failed to authenticate. API Error: 403") while the **same key**
  works from outside the sandbox, and the live profile is correct (host
  substituted, `/v1/**`, bearer, binaries). ompbox fails differently:
  `omp` starts but reports `no-model` and "Model
  `aiand/publishers/prelude-maas/models/gemma4` not found". First
  question: is the provider substitution firing at all? S15's
  `/v1/messages` streaming block still sits behind this.
- **#216 (presence)** — a running ccbox agent shows `presence: null`;
  the collector logs `manifest unknown; no write` on every poll, so the
  manifest fallback classifies nothing either.
- **#224** — a delete that hits the RPC deadline answers 409
  `agent_busy` ("try again shortly") although the outcome is unknown;
  the next start 502s on the leftover workload-pod UID, and the row
  stays `off` with a frozen `updatedAt`.
- **#225** — a revoked user's terminal shows the generic agent-404
  ("This agent does not exist, or it is not shared with you") instead of
  an access-removed notice; the list just says "No agents yet".
- **Still unit/CI-pinned, not run live**: #183's truncation notice and
  multi-hundred-agent load (would need 500 seeded agents); #205's glyph
  screenshot pass; the M12 blocked-dialog leg; the #90/#93 browser
  detail passes beyond the admin page render above.

## Next steps

- **Next milestone: Phase 4 planning.** Phase 3 is closed; the backlog
  below is the input. No milestone exists yet — run
  `plan-milestone` over the chosen scope first.
- **Fix first**: #124 (inference path — nothing else is usable without
  it), then #224 and #225 (both small, both filed from the live sweep).
- **Decision**: #216 (claude/7501 emission gap) — tap removal or
  manifest-only presence for ccbox, and whether the manifest tier needs
  a ccbox rule.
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
