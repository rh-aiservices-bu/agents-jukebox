# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-10-26. **M8 — Agents: every plan item (8.1–8.7) is merged
into `milestone/m8-agents`** (`d628ae81`). Follow-ups and the milestone
wrap-up remain before the milestone → `dev` PR. M6 and M7 are on `dev`.
The orchestration moves from Claude Code back to omp on the new model
gateway (`docs/development/agent-profile.md` § Models).

## Current phase / milestone

Phase 3: plan in [`plans/phase-3.md`](plans/phase-3.md), decisions in
ADR-010 to ADR-014, GitHub milestones M6–M11 with one issue per plan
item. **M8 is in progress, plan items done.** Next, in order:

1. **#154** (bug, data-loss risk): a second tmux window (`C-b c`) loses
   the harness shim, so omp started by hand lands in `/tmp`. Reproduce
   live first; it touches `term/bootstrap.ts`, so Full pipeline. #153
   (qwen, codex and claude cwd) can be probed in the same live session.
2. Triage the other open M8 follow-ups with the user (M8 or backlog):
   #119, #121 (probably obsolete since 8.7 removed launch: check and
   propose closing), #122, #133, #134, #135, #143, #150, #152, #153,
   #156.
3. Wrap-up: worktree cleanup, sync (this file included), drift check,
   retrospective, `CHANGELOG.md`, then the milestone → `dev` PR (user
   approval). Plan items' issues (#77–#83) stay open until that PR
   merges.
4. **M9 — Agent configuration.**

Merged into `milestone/m8-agents` (one PR per issue, CI with
PostgreSQL 16 on each):

- **8.1 #77** (PR #131): migration `004` with `agents` and
  `agent_shares`, `db/stores/agent-store.ts`, shared types.
- **8.2 #78** (PR #132): agent API with backend authorization
  (`agents/` `loadAgentForUser`). A stranger, an unknown id and a
  malformed id get an identical 404; a shared user gets 403 on
  owner-only actions (PATCH, DELETE, share writes); admins see and act
  on all (ADR-011 amendment, [`api.md`](../architecture/api.md)).
- **8.6 #82** (PR #136): Agents UI with list, create modal, agent page
  with Terminal and Sharing tabs. Sharing by subject or group id only
  (username lookup is #135).
- **8.3 #79** (PR #138): a private PVC per agent mounted at
  `/sandbox/home`, plus the per-sandbox filesystem policy granting it
  (ADR-010 amended).
- **#139** (PR #142): per-user agent cap (backend, chart value) and a
  namespace storage `ResourceQuota`. Orphaned PVCs escape the cap (#143).
- **8.4 #80** (PR #146): stored unique `sandbox_name` `agent-<13 hex>`
  (migration `005`, within the gateway's 19-character cap), inline
  create with the harness's provider attached, start, stop, recreate
  (shared users may recreate), status projected onto the agent, the six
  templates and `seedHarnessTemplates` removed.
- **#147** (PR #149): non-admin dev test users `console-user2` and
  `console-user3`.
- **8.5 #81** (PR #151): `POST /api/agents/:id/term/ticket` and
  `/term/:agentId` with agent authorization re-checked at upgrade,
  reconnect with tmux history replay; omp always started with
  `--allow-home` so it stays in `/sandbox/home`.
- **8.7 #83** (PR #155): the Phase 0–2 repository flow, its naming and
  the legacy name-based terminal and `/api/sandboxes*` routes retired.

## What works today (dev cluster, console helm rev 31, image `milestone-m8-agents-d628ae8`)

- Keycloak SSO login and logout; admin role from the
  `agents-jukebox-admins` group.
- Create an agent (harness, private volume), start, stop, recreate and
  delete it through the API and the UI; status projected from the
  sandbox.
- Owner, shared user and admin reach the same tmux session through
  `/term/:agentId`; a stranger, and a user whose share was revoked
  mid-flight, get 404 before the upgrade; reconnect replays history
  (verified live, `phase-3.md` row 8.5).
- Harness state under `HOME=/sandbox/home` survives Stop/Start on the
  agent volume.
- A model answer through MaaS for ompbox, ocbox and qcbox (prompt and
  tool call) and cxbox (prompt only), with the key held by the provider
  (M6).

## What does not work or is not verified

- **A second tmux window loses the harness shim** (#154): a hand-started
  omp switches to `/tmp`, so work there is not on the agent volume.
- **ccbox cannot answer**: MaaS `/v1/messages` never ends its stream
  (#124). **cxbox tool calls hang** on `/v1/responses` (#125);
  bubblewrap cannot run under OpenShell (#119).
- qwen, codex and claude working directory not probed (#153).
- Sandbox delete through the Route often returns 504 although the delete
  completes (#122).
- Sandboxes created outside the agent flow have no admin remedy since
  `/api/sandboxes*` was retired (#156).
- omp's first-run setup wizard appears on every new sandbox; one Ctrl-C
  skips it (`lessons.md` § ccbox images). omp grammar downloads fail on
  the read-only natives dir (#117).
- `pnpm dev` drops `DATABASE_URL` under turbo strict env mode (#103).
- Not verified live, unit-tested only: the time-expired terminal ticket
  (401) and the 4409 banner's manual Reconnect (8.5).

## Dev cluster state

`cluster-7cvpm` (workshop environment), alive until about 2026-10-30;
`KUBECONFIG=/workspace/.kubeconfig`. A replacement is installed with
`infra/dev-install` (ADR-014).

- Gateway release `openshell` (chart 0.1.5, OIDC on), namespace
  `openshell`.
- Console release `agents-jukebox` **rev 31**,
  `milestone-m8-agents-d628ae8@sha256:8f46de12…`. Rollback target rev 30
  (the #81 image): `logs/deploy-83/rollback-milestone.sh`. Values:
  `logs/deploy-83/values-rev30.yaml`; re-capture with `helm get values`
  before any deploy and apply with `-f`, never `--reuse-values`.
- The Phase 0–2 shared PVC `repos-pvc` is orphaned and kept on purpose
  (`helm.sh/resource-policy: keep`); delete it only with the user's OK.
- Keycloak realm `agents-jukebox`, test users `console-user` (admin),
  `console-user2`, `console-user3`; passwords in
  `logs/credentials/dev-install/`.
- Left for the user's cleanup from M6: namespace `aj-trial`, realm
  `agents-jukebox-trial`, ClusterRole/Binding
  `openshell-node-reader-aj-trial`, sandbox `ccbox-hello-world2`.

## Known limitations / debt

- M8 follow-ups listed under *Current phase*; M7 follow-ups still open:
  #99 (hardening lows), #100 (PostgreSQL NetworkPolicy), #101 (shared
  ticket store before a second replica), #103, #105 (auth lows), #106
  (UI lows), #107 (PostgreSQL CA mount).
- Shared agents share storage, credentials and session (ADR-011).
- Branch `spike/omnigent-gap-analysis` (worktree under
  `.omp/worktrees/`) is unmerged and stays until the user decides.
