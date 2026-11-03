# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-03. **M9 — Agent configuration: all five build items on
`dev`** (PRs #168, #170, #173). Nothing of M9 is deployed: the dev cluster
went away on 2026-11-02 and the first image carrying M9 has not been built.

## Current phase / milestone

Phase 3: plan in [`plans/phase-3.md`](plans/phase-3.md), decisions in
ADR-010 to ADR-014, GitHub milestones M6–M11 with one issue per plan item.
M6, M7 and M8 are closed; **M9's code is complete on `dev`**, its live
halves and the issue closures are pending (closure is a user instruction).

Merged for M9:

- **9.2 #85** (PR #168): `agent_config` (migration `006`) — allowed
  hosts, non-secret env, credential references — `PUT /config`,
  `GET /effective-policy`; a hosts change applies live and does not mark
  `restartRequired` (S11).
- **9.4 #87** (PR #168): credential relay — provider + harness-adapted
  profile in one request, the value never persisted by the console.
- **9.5 #88** (PR #168): admin shared env merged with the agent's env in
  the inline create spec.
- **9.1 #84** (PR #168): S11 verdict record
  ([`spikes/S11-network-policy.md`](spikes/S11-network-policy.md)) —
  network rules apply live, `*.svc` names are DNS-ineligible, the
  advisor's in-sandbox surface is a 0.1.6+ expectation.
- **9.3 #86** (PR #170): `policy/network.ts` composer (baseline ∪ agent
  hosts ∩ admin ceiling, fail-closed), inline `network_policies`, live
  `setPolicy` apply, the chart value `networkPolicy.globalAllow`.
- **9.6 #89** (PR #170): the Configuration tab — allowed websites,
  environment variables, credential references, restart banner.
- **9.8 #111** (PR #173): pending network-rule review — the gateway's
  draft chunks surfaced to owner/shared/admin with the admin ceiling as
  the non-admin refusal, approved rules recorded in `agent_approved_rules`
  (migration `007`) and recomposed at create/recreate/live apply, the
  agent-card pending badge.

Issues #85–#89 and #111 are merged but still open (closure pending). #84 is
closed.

## What works today

As of the last reachable cluster (`cluster-mbml9`, 2026-11-02) the console
did Keycloak SSO, agent create/start/stop/recreate/delete, the tmux
terminal with authorization re-checked at upgrade, and harness state on the
agent volume surviving Stop/Start. **That cluster is gone and its console
image predates M9**, so everything from M9 above is unit-, integration- and
browser-mock-verified only.

## What does not work or is not verified

- **M9 live halves, all deferred to the next cluster + image** (probes in
  the M9 PR bodies): #86's allowlist apply and effective-policy provenance;
  #89's browser pass against a real deployment; #111's approval loop
  (denial → drafted chunk → approve → reachable, reject, admin ceiling
  403/200, badge parity, recreate keeps the host, no token in the pod log).
- **ccbox cannot answer**: MaaS `/v1/messages` never ends its stream
  (#124). **cxbox tool calls hang** on `/v1/responses` (#125); bubblewrap
  cannot run under OpenShell (#119).
- **#122's 504-on-delete symptom is gone** (204 in 0.5 s through the Route,
  re-checked 2026-11-02); the genuine-failure log criterion stays
  unexercised.
- **A second tmux window loses the harness shim** (#154): a hand-started
  omp switches to `/tmp`.
- qwen, codex and claude working directories not probed (#153); Claude
  still blocked by #160.
- Sandboxes created outside the agent flow have no in-console remedy; the
  operator uses the CLI runbook in
  [`deployment.md`](../architecture/deployment.md) (#156 — the operator
  check itself was done 2026-11-02 on 0.1.5 and is recorded in the M9 run
  log).
- omp's first-run setup wizard appears on every new sandbox; one Ctrl-C
  skips it (`lessons.md` § ccbox images). omp grammar downloads fail on
  the read-only natives dir (#117).
- `pnpm dev` drops `DATABASE_URL` under turbo strict env mode (#103).
- Not verified live, unit-tested only: the time-expired terminal ticket
  (401) and the 4409 banner's manual Reconnect (8.5).

## Dev cluster state

**No reachable cluster.** `cluster-mbml9` (fresh `infra/dev-install`,
ADR-014) served the 2026-11-02/03 runs and went away on 2026-11-02; the API
timed out from the container for the rest of the milestone. The next run
needs, in this order:

1. a fresh cluster via [`infra/dev-install`](../../infra/dev-install/README.md)
   (gateway `openshell` 0.1.5 in namespace `aj-fresh`, realm
   `agents-jukebox`, test users `console-user` / `console-user2` /
   `console-user3`);
2. a **console image built from `dev`** (the first one carrying M8 and M9)
   pushed to `quay.io/guimou/...` and pinned in the chart;
3. then the deferred live probes, one sandbox at a time.

The Phase 0–2 shared PVC `repos-pvc` is orphaned and kept on purpose
(`helm.sh/resource-policy: keep`); delete it only with the user's OK.
Left over from M6 for the user's cleanup: namespace `aj-trial`, realm
`agents-jukebox-trial`, ClusterRole/Binding `openshell-node-reader-aj-trial`,
sandbox `ccbox-hello-world2`.

## Known limitations / debt

- M9 follow-ups: **#169** (`markConfigApplied` stamps the current config
  version, not the composed one — TOCTOU), **#171** (composer should
  ignore unrepresentable approved rows at read time; guard `MAX_RULES`
  before an approval), **#172** (stale config-store comment).
- M8 follow-ups: #122 (genuine-failure criterion), #143 (orphaned PVCs
  escape the per-user cap; the namespace has no ResourceQuota), #150 (cut
  live terminals on share revocation), #153/#160 (harness probes).
- M7 follow-ups: #99 (hardening lows), #100 (PostgreSQL NetworkPolicy),
  #101 (shared ticket store before a second replica), #103, #105 (auth
  lows), #106 (UI lows), #107 (PostgreSQL CA mount).
- Shared agents share storage, credentials and session (ADR-011).
- Branch `spike/omnigent-gap-analysis` (worktree under `.omp/worktrees/`)
  is unmerged and stays until the user decides; the M9 worktrees
  (`issue-84`, `issue-88`, `issue-89`, `issue-111`) are merged and kept
  until the user says otherwise.
