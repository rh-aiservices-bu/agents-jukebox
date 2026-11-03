# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-10-30. **M8 — Agents: CLOSED and merged.** PR #164 merged
into `dev` (`a2913f9f`); PR #165 (M8-closure docs) merged (`8d912356`).
All 8 plan items and every approved follow-up are on `dev`. Next: M9 —
Agent configuration.

## Current phase / milestone

Phase 3: plan in [`plans/phase-3.md`](plans/phase-3.md), decisions in
ADR-010 to ADR-014, GitHub milestones M6–M11 with one issue per plan
item. **M8 closed 2026-10-30 (PR #164 into `dev`).** Follow-up state:

- **Deployed + live-verified:** #122 (terminal cancel logging, rev 34,
  `live-evidence-122-20261030.md`), #154 (tmux shim, live 2026-10-29),
  #152 subitems 1+2 (PR #162).
- **Merged, runtime pending:** #156's operator runbook (PR #161) —
  first operator CLI check still to do.
- **M9:** #150 (cut live terminals on share revocation), #143 (orphaned
  PVCs escape the per-user cap; the namespace currently has **no**
  ResourceQuota).
- **Open, left as-is:** #119 (cxbox, backlog per 2026-10-27 decision),
  #133/#134/#135 (backlog), #153 (qwen+codex PASS, Claude blocked by
  #160), #160 (Claude ECONNREFUSED root cause).
- **Obsolete, closure pending user instruction:** #121 (sandbox naming
  decoupled by #80/#83), #152 subitem 3 (legacy page removed).
  Plan items' issues (#77–#83) are now closable (user instruction
  pending).

Merged into `dev` via PR #164 (one PR per issue, CI with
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

## What works today (dev cluster, console helm rev 34)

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
- **S11 network-policy verdicts landed 2026-11-02** (fresh cluster, not
  yet reproducible on `cluster-7cvpm`): network rules apply live,
  filesystem/Landlock stay startup-only; the gateway service client
  (not the public console client) drives the draft lifecycle; in-cluster
  service names are DNS-ineligible from a sandbox on 0.1.5
  (`policy_dns_upstream_nxdomain`); the advisor's in-sandbox surface
  (skills file, `policy.local` routes) is not shipped on 0.1.5;
  prover 0.1.5 needs homogeneous network rule sets. Record:
  `docs/project/spikes/S11-network-policy.md`.
- **#122 fix deployed and live-verified 2026-10-30** (`logs/deploy-122/live-evidence-122-20261030.md`):
  bridge-initiated cancel after a mid-conversation detach logged as
  routine — no error-level record, no error object/stack. The old
  symptom (sandbox delete through the Route returning 504 although the
  delete completes) needs a delete check to confirm.
- Sandboxes created outside the agent flow have no in-console remedy;
  the operator uses the CLI runbook in `docs/architecture/deployment.md`
  (#156, merged via PR #161; first operator CLI check still pending).
- omp's first-run setup wizard appears on every new sandbox; one Ctrl-C
  skips it (`lessons.md` § ccbox images). omp grammar downloads fail on
  the read-only natives dir (#117).
- `pnpm dev` drops `DATABASE_URL` under turbo strict env mode (#103).
- Not verified live, unit-tested only: the time-expired terminal ticket
  (401) and the 4409 banner's manual Reconnect (8.5).

## Dev cluster state

Fresh cluster `cluster-mbml9` (2026-11-02, `infra/dev-install`,
ADR-014); `KUBECONFIG=/workspace/.kubeconfig`.

- Gateway release `openshell` 0.1.5 (OIDC on), namespace **`aj-fresh`**
  (S11 verified 2026-11-02 against it; the pre-install docs' `openshell`
  namespace is stale).
- Console release `agents-jukebox` (rev from the fresh `infra/dev-install`
  run; the `cluster-7cvpm` rev 34 image is gone with the old cluster).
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
