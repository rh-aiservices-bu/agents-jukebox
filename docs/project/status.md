# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-26. **0.5.0 is the released version** (`main` @
`cac6ae0a`, tag `v0.5.0`). `dev` @ `b08a7644`. **M16 — Identity &
session security** (milestone #19) is **implemented and accepted at
`d4110257`, docs commits on top** (`9e527381` docs sync, `ca9ca897` drift
fixes; `milestone/m16-identity-session` pushed, **[PR #258]** open into
`dev`): five issues, five squashes, all five reviewed, verified and
ACCEPTED with status comments posted.

[PR #258]: https://github.com/rh-aiservices-bu/agents-jukebox/pull/258

| Issue | Delivered | Commit |
|---|---|---|
| #196 | Group claims compared as **exact full Keycloak paths** (realm mapper `full.path` on, `AUTH_ADMIN_GROUP=/agents-jukebox-admins` with boot validation, no normalization); migration `015` rewrites group shares `name` → `/name` (PK dedupe) and adds the full-path CHECK; short-name login warning; sharing UI path rule | `1739e32f` |
| #101 | `/term` tickets in PostgreSQL: migration `016` `term_tickets`, only `sha256(ticket)` stored, single use via one atomic `DELETE … RETURNING`, 30 s TTL, purge on mint + login sweep, no entry cap (`TICKET_MAX_ENTRIES` removed), 2 s consume bound failing closed | `97215d20` |
| #107 | Chart CA bundle for an external PostgreSQL's private CA (`postgresql.caSecret.{name,key}` → mount + `NODE_EXTRA_CA_CERTS`, gated together); YAML-1.1 boolean-like name/key refused; chart-only PRs now run Quality/Test | `722f8ff4` |
| #105 | Auth-hardening lows: `oauth_states` capped at 1000 rows (insert-and-trim), repeated callback params → 400 `invalid_callback`, ticket-mint body schema, abort seam through `execStream`, one error log per failure, shared `registerRoutes` | `679945b6` |
| #100 | Default-on `agents-jukebox-postgresql` ingress NetworkPolicy (5432/TCP from the console pod only, no egress rule) + `postgresql.networkPolicy.enabled` + dev-install `POSTGRESQL_NETWORK_POLICY_ENABLED` durable across `--reset-values`; operator port-forward route and fallback | `d4110257` |

Gates on the head: shared 107 / frontend 572 / backend 1860 passed, 0
failed, 150 DB-gated skips; `helm lint` 0 failed; 7/7 render legs; 9/9
dev-install lib suites (networkpolicy 21 ok); shellcheck, markdownlint and
the link sweep clean. Reviews found zero high and five mediums, all fixed,
no split calls — four seats on #196/#101/#105/#100, three on #107. Evidence:
`.omp/reports/{verify,accept}-*.md`, notes `.omp/plans/m16-notes.md`,
handoff `.omp/plans/m16-handoff.md`.

## What remains before the milestone PR and the release

1. **Milestone PR — [#258](https://github.com/rh-aiservices-bu/agents-jukebox/pull/258)
   open into `dev`.** The branch is pushed; the five issue branches and
   their worktrees were deleted after acceptance. The PR body (draft at
   `.omp/plans/m16-pr.md`) carries the `Closes` lines, the live-row runbook,
   the verification debt and the accepted residuals; merging needs the
   owner's call.
2. **CI `postgres:16` job** — **the only evidence for the new DB-gated
   suites**: the `015` rewrite + CHECK, `016`/`term_tickets`, the ticket
   store, the pg-backed store cases and `auth-tickets` (none can run in a
   container without `TEST_DATABASE_URL`). Check in the job log that they
   ran, not skipped.
3. **Owner-run deploy, in this order** — build the console image from the
   branch, then `install.sh realm` → **rotate the session-signing Secret**
   → `install.sh console` (`deployment.md` § Full-path group claims cutover;
   `install.sh all` cannot do the rotation). Then live rows:
   - #196 R1–R7: mapper pre-check, `AUTH_ADMIN_GROUP` env, admin only via
     `/agents-jukebox-admins`, nested `/teamX/agents-jukebox-admins` not
     admin, `015`-rewritten `/devs` share visible to a root `/devs` member,
     exact-path share semantics (bare name 400), pre-rotation cookie denied.
   - #101: a quiescent **two-replica** row — mint on pod A, attach on pod
     B, a reuse of the same ticket denied — then scale back to 1.
   - #107: pod/env rows for `postgresql.caSecret` and the pass-through of
     the invalid-name refusal. The real external-PG-behind-private-CA row
     is not constructible on `aj-dev`; it stays verification debt.
   - #100: a non-console probe pod in the namespace refused on 5432, and
     the `POSTGRESQL_NETWORK_POLICY_ENABLED=false` → re-install rollback
     (policy gone). **R7a** — port-forward still reaching the database —
     is a mandatory pre-merge row: the docs assert it as fact, so if it
     fails the five operator-route surfaces flip to the blocked variant
     (`deployment.md` § Ingress NetworkPolicy).
4. **Release is M20 (0.6.0)**, not this milestone: the version surfaces
   stay at `0.5.0`; the bump, `CHANGELOG` section, `dev → main` PR, tag and
   release image happen there. Phase 4 continues with **M17 —
   Administration depth & audit**, then M18 (console UX correctness) and
   M19 (integration debt & harness images).

## What the milestone changes for operators

- **The database's network posture changed.** With the in-cluster
  PostgreSQL, only the console pod reaches 5432; an operator's `psql` pod,
  a job or a debug pod in the namespace is denied by design. `oc
  port-forward svc/agents-jukebox-postgresql 5432:5432` is the documented
  route; pods/jobs need `POSTGRESQL_NETWORK_POLICY_ENABLED=false` **in the
  params file** (a manual `--set` is erased by `--reset-values`) plus a
  re-install.
- **Group identity is stricter.** A bare `console.auth.adminGroup` now
  crash-loops the pod; a bare group share is `400 invalid_shares`; an
  existing nested-group share must be re-shared (migration `015` maps
  `name` → `/name`, the least-privilege reading). The cutover invalidates
  every session; users sign in again.
- **`helm upgrade` of an existing release keeps working**; migration
  `016` is additive (a rollback leaves an inert table), `015` is
  forward-only with a documented two-step revert.

## Not verified / open debt

- **#255** — the confidential console client's Basic auth with a
  reserved-character secret is unit-covered (RFC 6749 §2.3.1 encoding) but
  never exercised against a live RHBK: the dev-install cannot configure a
  confidential console client, and the parameters that would be needed do
  not exist (#105 item 8).
- **#256** — the console Role still grants PVC verbs on every PVC in the
  namespace, including the PostgreSQL data volume (least-privilege gap,
  #100's other half).
- **#251** — `GET /api/kept-volumes` (owner) is still unbounded, unlike the
  admin list and `GET /api/agents`.
- **#253** — the chart still cannot reject an out-of-range
  `maxKeptVolumesPerUser` at render time; the backend crash-loops on it.
- **#188** — reads as the same `Administration.test.tsx` race #207 fixed
  (PR #254); the awaits are in place, so it looks closeable — owner call,
  left open.
- Accepted residuals from this milestone: the `015` CHECK is the Decision's
  verbatim prefix-only predicate (an old pod mid-roll can store a dead
  `/`-shaped row — no privilege effect, self-heals); full paths shrink the
  `session_too_large` headroom (fail-closed, pre-existing); a ticket-mint
  body `400` bypasses the per-user rate-limit bucket (bounded, no action);
  `NODE_EXTRA_CA_CERTS` is process-global, so a PostgreSQL CA also anchors
  the console's Keycloak HTTPS (documented, accepted).
- **#249** (approve path refused while gateway chunks carry
  `enforcement: UNSPECIFIED`) sits in the **M20 — Release 0.6.0**
  milestone. **#227/#229** (ccbox inference, presence) wait on upstream.
- **#179's per-process lock residual** still applies to lifecycle/config,
  credential DELETE/detach and now nothing new: `replicaCount: 1` remains
  because of the in-process locks, the revocation registry and the socket
  caps — the ticket store is no longer a reason.
- Existing accepted limitations unchanged: kept-volume accounting is
  conservative under concurrency and for pre-0.5.0 PVCs; #225's single
  close code covers unshared and deleted; #187's stale agent page.
