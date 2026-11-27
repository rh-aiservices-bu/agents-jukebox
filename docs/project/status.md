# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-27. **0.5.0 is the released version** (`main` @
`cac6ae0a`, tag `v0.5.0`); the version surfaces stay there until M20.
`dev` @ `0bee8a3e` (PR #272 landed the S10 spike and closed PR #33). **M17
— Administration depth & audit** (milestone 20) is **complete on
`milestone/m17-administration-audit`**, which now merges `dev`;
**[PR #264](https://github.com/rh-aiservices-bu/agents-jukebox/pull/264)
is open into `dev`** and the owner merges. The branch is eight issue squashes over
`dev` plus the docs sync, the drift corrections, the #156 record, the
`dev` merge and the 2026-11-27 plan sync. M16 is merged into `dev`
(`5fdc183b`). The M16 and M17 live rows are **not merge blockers: they are
the 0.6.0 release gate, #268**.

| Issue | Delivered | Commit |
|---|---|---|
| #194 | Structured audit trail (ADR-015): one `audit` line per successfully committed unsafe `/api` mutation — 25 events, 2 documented exemptions (two committed-then-502 routes emit nothing today; #263); the gate binds `{ actor, actorName, admin }` on both `request.log` and `reply.log` after `authenticate`; `harnesses.updated_by` (migration `017`, additive/nullable/no backfill) exposed as `updatedBy` on the admin list and shown on the catalog card; a route↔event coverage test over a full enumeration app (27 = 25 + 2) | `50f243f9` |
| #190 | `deployment.md` storage sizing: the `agentVolumes.size` row now states the per-harness catalog `volume_size` override (new agents and kept volumes; a live volume keeps its size) and the `storageQuota.requestsStorage` formula uses the per-harness effective size; the stale `#90` note is gone | `7bc7f943` |
| #199 | Harness catalog create/delete in the UI: one modal gains a create mode over the missing keys of the fixed five (POST `CreateHarnessRequest`), per-row delete with a warning confirm and the verbatim `harness_in_use` refusal (dialog stays open), corrected empty-state copy, titled card. No new endpoint | `ec72b9c9` |
| #198 | The catalog `defaultCommand` reaches `/term`: a fresh tmux session's argv is the row's non-empty value when it passes the read-path re-assertion (≤16 words, `/^[a-z]+$/`, ≤64 chars/word, `argv[0]` neither a login-shell word nor a bash reserved word / shadowing builtin), else the compiled `HARNESS_CLI` word; words travel as separate argv, never a shell string; a store error keeps the `internal` close; the presence collector re-reads the same `argv[0]` per sweep for a pane-command annotation that cannot match today (every agent pane reports `bash`) — #262 | `b1bc7ece` |
| #186 | Global network policy form: the allowlist draft survives the open/allowlist toggle (the PUT still sends `[]` in open mode), Save is dirty-gated with a Reset and an "Unsaved changes" marker, the first save over a `source: 'env'` deployment default asks for confirmation, the host cap imports `GLOBAL_NETWORK_HOSTS_MAX` (513th refused in the chip input), fixed 400 copy, title is a heading. No backend change | `20bdf82b` |
| #189 | Admin/quota UI lows: a failed quota save keeps the typed draft with fixed copy; Save disabled while saving; `mapHarnessFormError` routes harness `invalid_*` codes to their fields for both modal modes (unknown/`harness_exists` → a fixed form sentence); Agents shows `X of Y agents · R of N running`, disables Create at the cap (0 = no bound) with a keyboard-reachable tooltip, refetches quotas every 30 s (hidden-tab skip) and after lifecycle transitions; `Stack hasGutter`; quota card title is a heading with `aria-describedby` inputs; terminal geometry as PF utilities + one class; helper texts name the new-agent / next-fresh-session semantics; the terminal is documented dark-only (theme → M18 #260) | `77d1a039` |
| #197 | Invariant 5 amended to the enforced rule: one catalog entry per harness key, always `<registry>/<repo>:<tag>@sha256:<digest>`; two keys may share an image; never bundle harnesses; the registry is an administrator's choice (private mirror legitimate); shipped defaults are the five `quay.io/guimou/<box>` seeds; a catalog image change is security-relevant and audited. ADR-010 amendment, `overview.md`, the domain-rules skill §5 and CHANGELOG in lock-step | `0be9e055` |
| #156 | Operator CLI runbook read path **PASS** (2026-11-26, `aj-dev`, gateway 0.1.5): CA from the `openshell-client-tls` Secret in the per-gateway `mtls/` dir verifies a port-forward with no TLS override — `status` connected/authenticated (OIDC), `whoami` = `console-user`, the paged `sandbox list` projection (2 rows, workspace `default`) and one exact-name `sandbox get` (`kind: agent`) both pass; removing `mtls/` fails with `invalid peer certificate: UnknownIssuer`. `lessons.md` corrected + one verified-fact bullet. No product code | — |

Gate on the integrated code head (`verify-m17-final.md`, `77d1a039`; the
docs sync and drift-correction commits after it re-ran markdownlint, the
link sweep, `git diff --check` and the frontend gate):
typecheck 3/3; shared 107, frontend 615, backend 1928 passed, 0 failed,
**152 DB-gated skips** across the 13 `describeWithDatabase` suites; biome
on every changed code path, `markdownlint-cli2` on the 9 changed `.md`,
the relative-link sweep, the skill frontmatter parse and `git diff
--check` clean; no `infra/**` or CI file touched. Reviews: #194/#198 got
three seats each (conformance, security, boundary; #198 needed three fix
rounds, last re-review 0/0/0), #186/#199/#189 one reviewer each with a fix
round where findings existed, #190/#197 Direct. Every issue
acceptance-checked (ACCEPTED; #156 is the owner row). Browser pass, both
themes, on a scratchpad mock of the branch SPA (`logs/scratchpad/`):
the #199 create flow (missing key only) → in-use 409 keeps the dialog → delete
removes the row and restores Add; #186 toggle keeps the draft, Save
gated, Reset, first-default confirm; #189 quota failure keeps the typed
value with fixed copy, `2 of 2 agents · 1 of 2 running`, Create disabled
at the cap, invalid volume size on the field, both helper texts, terminal
pane 460.8px/320px unchanged. No console errors. Evidence:
`.omp/reports/{verify,accept}-*.md`, notes `.omp/plans/m17-notes.md`,
PR draft `.omp/plans/m17-pr.md`.

Post-merge gate (2026-11-27, after merging `dev` @ `0bee8a3e`; log
`logs/gate-m17-devmerge-20261127-093719.log`): lint, shellcheck, the
dev-install unit tests, typecheck, build and tests exit 0 — shared 107,
frontend 615, backend 1928 passed + the same **152 DB-gated skips**;
markdownlint on all 65 `.md` files 0 issues; `git diff --check` clean.
Everything except `pnpm dedupe --check` ran; that step cannot authenticate
in this container (`ERR_PNPM_FETCH_401` against `npm.pkg.github.com` for
`@nvidia/openshell-sdk`), so CI, which has the registry token, is the
dedupe evidence.

## What remains before merging

1. **PR #264 — open, CI green on the merged head, owner merges.** Run
   [46018336377](https://github.com/rh-aiservices-bu/agents-jukebox/actions/runs/46018336377)
   on `e40f3e53` (the `dev` @ `0bee8a3e` merge plus the docs sync): Quality
   and Test pass, `postgres:16` healthy; shared 107, frontend 615, backend
   **2080 tests in 69 files, none skipped** (the previous run 45899853741
   was 1928 + the 152 DB-gated cases). The DB suites include
   `db-migrate.integration` (migration `017` apply + idempotent re-run) and
   `harness-store.integration`; `pnpm dedupe --check` passed in CI, which
   is the evidence the dev container could not produce (no
   `npm.pkg.github.com` auth there).
2. **#156 — done** (2026-11-26): the operator CLI read path PASSed with no
   TLS override and the negative control failed with
   `invalid peer certificate: UnknownIssuer`; the sanitized table is on
   the issue and `lessons.md` carries the corrected fact. `Closes #156`
   is in the PR.
3. **Nothing else blocks the merge.** The M16 and M17 live rows are the
   0.6.0 release gate (**#268**, M20): #194's audit line and `updatedBy`,
   #198's `defaultCommand` in a fresh terminal, #199's delete-and-recreate,
   #186's no-op Save and surviving draft, #189's quota toast and running
   count; plus M16's #196 R1–R7, #101's two-replica quiescent row, #107's
   pod/env rows and #100's probe-pod refusal with **R7a** (port-forward
   still reaches the database) binding — if R7a fails, the five
   operator-route surfaces flip to the blocked variant
   (`deployment.md` § Ingress NetworkPolicy). M16's deploy order (image →
   `install.sh realm` → session-secret rotation → `install.sh console`)
   stands.

## Verification debt (stated, not hidden)

- Migration `017` and the store cases are DB-gated in-container; the PR's
  CI `postgres:16` job is the evidence (item 1).
- Live audit lines, live `defaultCommand` and the real-console admin rows
  are deploy-only; the branch UI was verified against a scratchpad mock,
  not `aj-dev`.
- #156's device login was driven in omp's Chromium as `console-user`
  after the owner reported they could not run the container-side script:
  the real device-code consent and reads, never a client-credentials
  shortcut; the deviation is recorded on the issue.
- The 2026-10-27 decision keeps #156's remedy CLI-only: no admin surface
  for foreign/legacy sandboxes.

## Not verified / open debt

- **#263** (M18) — two routes commit and then answer 502 before their
  success path logs (`PUT /api/agents/:id/config` apply-failed, `POST
  /api/agents/:id/recreate` failed-create), so those committed mutations
  have no audit line today; ADR-015's rule is worded to the current
  success-only behavior. Decided in #263: emit (M18) rather than document
  as exceptions.
- **#262** (M18) — an unusable catalog `defaultCommand` warns on every
  presence sweep per running agent, and the pane-command annotation can
  never match (every agent pane reports `bash`); the docs state both.
- **#255** (M19-a) — the confidential console client's Basic auth with a
  reserved-character secret is unit-covered but never exercised against a
  live RHBK (dev-install cannot configure a confidential console client).
- **#256** (M19-c) — the console Role still grants PVC verbs on every PVC
  in the namespace, including the PostgreSQL data volume.
- **#251** (M19-c) — `GET /api/kept-volumes` (owner) is still unbounded,
  unlike the admin list and `GET /api/agents`.
- **#253** (M19-c) — the chart still cannot reject an out-of-range
  `maxKeptVolumesPerUser` at render time; the backend crash-loops on it.
- **#260** (M18) — the xterm palette is dark-only in both UI themes; a
  PF-token theme needs a shared theme context or a DOM observer.
- Accepted residuals from M17: the audit trail is log lines, not a table
  (no UI history, reading means the log pipeline, and `LOG_LEVEL` above
  `info` silently disables it); `actorName` is the session username
  snapshot, never an id-token re-read; a `defaultCommand` row that becomes
  unusable falls back (one warning per bootstrap; the presence path warns
  on every sweep today — #262) and is never
  rewritten; the harness form keeps the backend's bound copy for
  field-level codes and fixed sentences everywhere else.
- M16 residuals unchanged: forward-only `015` with the prefix-only CHECK,
  smaller `session_too_large` headroom, the ticket-mint-body rate-limit
  bypass, and `NODE_EXTRA_CA_CERTS` being process-global.
- **#249** (M19-a) — the approve path is refused while gateway-drafted
  chunks carry `enforcement: UNSPECIFIED`. Owner decision (2026-11-27):
  fix in the console, accepting `UNSPECIFIED` only for a plain host:port
  draft (`protocol: ''`) after one live probe shows such a rule blocks
  everything else; the probe runs on OpenShell 0.1.10 (#265).
- **#265** (M19-a) — OpenShell is upgraded from 0.1.5 to 0.1.10
  (gateway chart, CLI, SDK) before 0.6.0.
- **#266** (M19-c) — the console has no CSP, HSTS, Referrer-Policy or
  anti-framing headers yet.
- **#267** (M18) — docs and repository hygiene: the plan sync (this
  update), the Phase 4 definition, the root `README.md`, dependency
  updates, a Helm render in CI, and #103 (`pnpm dev` drops `DATABASE_URL`
  under turbo strict env mode).
- **#268** (M20) — the 0.6.0 live verification gate for the M16 and M17
  rows (see "What remains before merging").
- **#269** (M20) — `main` is back-merged into `dev` and the CHANGELOG
  repaired, through a PR after #264 lands.
- **#270** (M20) — the 0.6.0 release checklist (CHANGELOG, version
  surfaces, `dev → main` PR, tag, release image).
- **#271** (no milestone, not planned for 0.6.0) — tracker for running
  the console with more than one replica: #179's in-process locks, the
  revocation registry and the socket caps keep `replicaCount: 1` (the
  ticket store is no longer a reason).
- **#227/#229** (M19-b) — ccbox inference and presence wait on upstream;
  the translating proxy #230 is built as the fallback meanwhile.
- Closed by the 2026-11-27 project audit: **#188** (the same
  `Administration.test.tsx` race #207 fixed; the awaits are in place) and
  **#160** (the ccbox startup `ECONNREFUSED` no longer reproduces; see
  #227). PR #33 was closed; its S10 spike landed as PR #272.

## Next

**M18 — Console UX correctness** (the xterm theme #260 first; issues #262
and #263 are also fixed there, plus #267's hygiene), then, in order,
**M19-a — OpenShell 0.1.10 & policy** (the #265 upgrade first, then #249
and the policy advisor #112), **M19-b — Harnesses** (issue #230, the
translating proxy, is built first without waiting for the MaaS fix #227;
then exposed web-UI services #113 and the harness-image defects) and
**M19-c — Hardening**; then **M20 — Release 0.6.0** (issue #269's
back-merge after PR #264 lands, the #268 live gate, #270's version bump,
tag and release image — M17 does not bump the version). Both issues #112
and #113 ship in 0.6.0.
