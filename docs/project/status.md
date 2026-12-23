# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-12-23, 0.10.1 on dev; M43 code merged (#637/#638/#639 via #679; #654/#659 via #681; #640 card via #683); docs half of #642 landed (#682, refreshed in #684).

## Where we are

- **Released:** `v0.10.1` (2026-12-21). `main` at `6943c70a5` before the
  release branch. All six harnesses chat, two replicas, usage metering,
  GitHub App tokens, Telegram and console-next are in; M39 adds branch
  protection, `/apps` off-by-default, the 50 MiB session-event cap,
  shared-provider restriction, allowed-groups sign-in and `__Host-` cookies
  (migrations 047–049).
- **Phase 5 is built.** What remains is deploying it and proving the live
  rows on the stable cluster.
- **Users:** the owner's team, for the next two to three months.

## Next

1. **M39 — Consolidation and stable deployment 0.10.1** (current — docs done, PR #676 `97d5434d0`; 0.10.1 pinned `sha256:2cd842…`, Keycloak runbook, backup runbook and live-rows ledger on the stable cluster; awaiting #611/#612/#613 + #400 live rows on the stable cluster).
   Protections and limits, the 0.10.1 release, then Keycloak, the install,
   backups and the outstanding live rows on the stable cluster.
2. **M29 — Coding orchestra workshop:** #402, #615, #405, with **M40** as
   its first load.
3. **M41 — console-next replaces the classic console.**
4. **M43 — GitHub access from the agent:** #637/#638/#639 merged (PR #679); console-next prerequisites merged (#654/#659, PR #681); #640 card merged (PR #683, `f4c5d71`); #641 PAT branch and image rebuild/repin (#639 owed) pending; #642's operator guide + user guide + docs sync landed — live rows OWED on the stable cluster (Track 1).

Not steps: **M38** (upstream tracker, #393) and **M42** (Phase 6
candidates). Order and dependencies: [`plans/phase-5.md`](plans/phase-5.md)
§ Order of the open milestones.

## Live state

- **aj-dev** (`apps.cluster-9szds…`, OpenShift 4.21, OpenShell 0.1.11)
  is up: console `dev-bda206e@sha256:22c0d4b7…` (0.10.1, 47 migrations),
  2 replicas (`ce65ea5b5`), Keycloak `agents-jukebox` with
  `directAccessGrantsEnabled=true` on `agents-jukebox-console` (PR #674,
  `a3c5157e`). Smoke `smoke-check` (hmbox, `5f2464b7…`) PASSED 11/11 on
  2026-12-22 — egress `CONNECTED + POLICY_LOCAL`, OIDC session, chat reply
  and terminal stream (recorded in the project status notes, 2026-12-22; smoke rows 11/11).
- **No stable instance yet** (#400) — awaiting 0.10.1 deploy + #611/#612/#613
  (runbooks ready: `docs/operations/stable-keycloak-runbook.md`,
  `docs/operations/stable-backup-runbook.md`, `docs/operations/stable-live-rows.md`;
  stable install uses `infra/dev-install/params.stable.env.example` +
  `stable-commands.sh` / `check-stable.sh` on a separate cluster — deployment
  § Two instances — stable on its own cluster).

## Not proven live

The single list is `docs/operations/stable-live-rows.md` (#613), with one
line per check or written reason. Two groups have their own issue: the token
service (#615) and console-next (#546). A row without quoted output is owed,
never passed.

## Known limits

- Anyone the realm accepts can sign in (#627) — fixed in 0.10.1 via
  `allowedGroups` (#627); any agent owner can attach any shared provider
  (#608) — fixed in 0.10.1 via `access_rule` (#608).
- The session events an agent can store are not bounded (#607) — fixed in
  0.10.1 via the 50 MiB cap (#607).
- A web app served under `/apps` runs on the console's origin (#606) —
  fixed in 0.10.1 (`/apps` off by default, #606). No shipped harness
  exposes one.
- No backup (#612), no metrics or alerts, no spending limit.
- A session cannot be revoked before it expires (8 hours by default).
- Waking an agent takes about 11 to 12 s at the median, against a budget
  of 8 s; most of it is the sandbox bring-up (#590).
- Chat: a denied permission ends a ccbox turn as an error (#571); a
  cancelled turn and a denied tool leave no trace in the classic chat
  (#553).
- A few tests fail intermittently in CI (#616).
- 29 database test suites skip without `TEST_DATABASE_URL`; CI's
  `postgres:16` job is their evidence.

## Owner actions

- Deploy Keycloak on the stable cluster (#611) and choose OpenShift or
  Google for company accounts.
- Install 0.10.1 there (#400) once it is tagged.
- Create the two GitHub Apps (#402).
