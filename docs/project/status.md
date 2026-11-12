# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-12. **M10.5 — Hardening is code complete on
`milestone/m10.5-hardening` @ `c7ab9624` (local, not pushed): all eight
issues #177–#184 implemented, reviewed, verified, accepted and
status-commented; the two live probes (#177 egress, #178 denial chunks)
ran and are recorded; the wrap-up sync (this doc, docs, lessons,
CHANGELOG) is done.** Awaiting the user's push/PR decision. Deferred
out of the milestone: issue #185 (dedup/`hasControlChar`/REST
clients/routes) and issue #191 (credential profile freeze) — both OPEN,
spec comments intact.

## Current phase / milestone

Phase 3: plan in [`plans/phase-3.md`](plans/phase-3.md), decisions in
ADR-010 to ADR-014. M10 shipped (PR #211); M12 shipped (PR #217,
live-validated) with #216 filed. **M10.5 hardening: code complete** (8
issues, `milestone/m10.5-hardening` @ `c7ab9624`). **Next: the user's
push/PR decision for the milestone branch, then M11 — Release 0.4.0**
(#95–#97), plus #216 (the claude/7501 emission gap) and the M12 browser
legs.

## What works (per-issue verified on `milestone/m10.5-hardening`)

- **#181 — bounded console→gateway RPCs + pool timeouts**: every facade
  call carries a per-call deadline (`GATEWAY_RPC_TIMEOUT_MS` 15000 /
  `GATEWAY_RPC_CREATE_TIMEOUT_MS` 30000, exec streams unbounded by
  design); a deadline abort on a mutating RPC classifies 409
  `agent_busy` (outcome uncertain, no second attempt). The PostgreSQL
  pool sets `statement_timeout`/`idle_in_transaction_session_timeout`
  (server GUCs) + `query_timeout` (client); migrations run on a
  dedicated `statement_timeout=0` pool so the advisory-lock wait and DDL
  stay unbounded. All knobs env/Helm-tunable, fail-loud.
- **#182 — real readiness probe**: unauthenticated `GET /api/ready`
  racing `SELECT 1` against `READY_DB_TIMEOUT_MS` (2000, fail-loud ≥
  5000); constant 503 body, driver detail to the server log only; the
  chart's readiness probe moved to it (`timeoutSeconds: 5`), liveness
  `/api/health` unchanged and DB-free.
- **#179 — per-agent lifecycle/config serialization**: DELETE,
  start/stop/recreate and the config PUT run under a FIFO keyed mutex
  (`AGENT_LOCK_WAIT_TIMEOUT_MS`, 30000); a 409 `agent_busy` on lock-wait
  CANCELS the queued op (never deferred); row re-checked in-lock, so a
  concurrent delete answers 404. In-process — correct for one replica.
- **#177 — credential hosts under the admin ceiling**: create refuses
  out-of-ceiling hosts 400 `credential_host_refused` (502
  `credential_ceiling_unavailable` fail-closed) before any row/provider;
  recreate attaches all-or-nothing per row with a warn; reports list
  credential hosts as source `credential` (provenance only, never a
  composed rule). **Live-proven load-bearing**: the #177 probe showed
  the provider profile governs connect-time egress on 0.1.5 — the
  console ceiling is the only gate on credential hosts.
- **#178 — approve only the representable**: the approve route refuses
  400 `network_request_unapproved_field` for EVERY caller (admins
  included) when a proposal carries any field outside the composer's
  emitted shape; the review list carries `unapprovableFields` and
  disables Approve. **Live inspection (denial chunks on 0.1.5)**:
  `allowedIps` is always empty on denial-drafted chunks (that criterion
  is defense-in-depth) but every chunk carries `enforcement:
  UNSPECIFIED` — the refusal is LIVE protection (log-and-allow would
  merge otherwise).
- **#180 — graceful shutdown**: SIGTERM/SIGINT stop the listener (503 on
  new requests), close terminal sockets `1001` (frontend
  auto-reconnects), stop the presence collector, drain within
  `SHUTDOWN_GRACE_MS` (30000) before the Fastify onClose hooks; clean
  exit 0, overrun force-exit 1. Chart: `preStop` 5 s + `terminationGracePeriodSeconds: 45`.
  Start/recreate self-heal a missing agent PVC (the create-cut).
- **#184 — abuse bounds**: per-agent credential cap
  (`CREDENTIAL_MAX_PER_AGENT`, 20, 0 = off) via a counted insert; term
  websocket caps per agent (3) and per non-admin user (8) as a raw
  pre-handshake 503; the ticket map bounded (`TICKET_MAX_ENTRIES`,
  evict-oldest); sub-keyed per-route rate limits (start/stop/recreate
  10/min, ticket mint 30/min, admins included, credential POST
  deliberately not limited) answering 429 `rate_limited` with
  `Retry-After`. Chart: nil-safe `consoleLimits.*`.
- **#183 — agent list scalability**: `GET /api/agents` returns the
  `{ agents, total, truncated }` envelope behind `AGENTS_LIST_MAX` (500)
  with `?limit=N` (no offset — a second page is never fetchable; oldest
  kept by `created_at, id`); the runtime's `statusMap()` is a
  single-flight 3 s-TTL cache shared by the list, the running cap,
  `/api/quotas` and the presence collector, invalidated by every
  lifecycle mutation, last-known on warm failure; the draft-count sweep
  is bounded to 4 concurrent reads with absent-agent eviction + a
  DELETE-hook invalidate. Frontend: truncation notice on the list page.

## What does not work / is not verified

- **#216 (claude 7501 emission)** — claude 2.1.303 emits no OSC 7501
  state frames even with the startup probe answered, so ccbox
  `done`/`error` can never fire from the tap (S16 V2 answered
  negatively); ccbox presence rides the manifest tier only. Also
  claude's title glyphs don't match the ccbox pack's braille rule.
  #124 (MaaS `/v1/messages` 400) reproduced live. Decision pending.
- **M10.5 deferred live legs** (cluster session; unit/CI evidence only):
  #177 post-fix no-attach re-probe; #181 Grpc-Timeout server-side
  observation; #182 kubelet NotReady on a DB outage; #178 badge
  both-theme pass; #179 two-tab DELETE-vs-recreate; #183 browser
  both-theme truncation notice + live multi-hundred-agent load. Real-
  Postgres LIMIT/count paging rides CI's postgres:16 job; `pnpm dedupe
  --check` is CI-only (registry auth).
- **Remaining M12 legs**: blocked-dialog live leg (unit-pinned only),
  browser both-theme passes, #205 glyph screenshots, #124 claude leg.
- **M10 residuals carried**: browser passes for #90/#93 UI + M9 UI;
  #150's revocation close codes unit-pinned only.

## Next steps

- **User**: push/PR decision for `milestone/m10.5-hardening` (8 squash
  commits + 3 small fixes + this docs commit, `c7ab9624` + docs); the
  ADR/context-file proposals in `.omp/reports/m105/sync-m105.md`;
  worktree/branch deletion is user-side (worktrees issue-177/178/179/
  180/183/184 and `feat/m10.5-*` branches left intact).
- **Next milestone**: M11 — Release 0.4.0 (#95–#97). #216 needs a
  decision first. The M12 browser legs ride the next browser session.
- **Deferred issues**: #185 and #191 stay OPEN with spec comments for a
  future run.
- **#122** (M8 genuine-failure criterion) — still the open M8 follow-up
  with live impact.

## Known limitations / debt

- **M10.5 accepted residuals**: the #183 draft-pool sweep has no
  deadline (a hung gateway costs `ceil(stale/4) × RPC-timeout` per list
  request); the eviction prune is skipped on fully-cached sweeps (the
  DELETE hook is the backstop); ascending order keeps the oldest 500;
  the total/list two-read race is advisory (REPEATABLE READ rejected).
  The #179 lock is per-process (a RollingUpdate window has two pods).
  The #180 grace timer is never `unref()`ed (harmless, `exit()` always
  follows). Rate-limit buckets are per-pod in-memory (one replica).
- **M12**: NOTICE/licensing placement for the Apache-2.0 rule data;
  manifest sweep latency (~0.5 s per pane RPC); ccbox `done`/`error`
  depends on #216.
- **M9 follow-ups**: #169 (`markConfigApplied` TOCTOU).
- **M8 follow-ups**: #122 (above), #143, #153/#160 (harness probes).
- **M7 follow-ups**: #99, #100, #101, #103, #105, #106, #107.
- Shared agents share storage, credentials and session (ADR-011).
- Branch `spike/omnigent-gap-analysis` (worktree under `.omp/worktrees/`)
  is unmerged and stays until the user decides; the M10.5 worktrees stay
  until the user says otherwise.
