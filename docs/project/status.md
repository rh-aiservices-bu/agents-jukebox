# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-08. **M10 — Administration: 8 of 8 build issues implemented
on `milestone/m10-administration` @ `dc79ecac`** (local-only, no PR — push
and PR need the user's explicit grant). Nothing of M9/M10 is deployed: the
dev cluster went away on 2026-11-02 and no image carries M9 or M10.

## Current phase / milestone

Phase 3: plan in [`plans/phase-3.md`](plans/phase-3.md), decisions in
ADR-010 to ADR-014, GitHub milestones M6–M11 with one issue per plan item.
M6, M7 and M8 are closed; **M9's code is on `dev`** (PRs #168/#170/#173),
**M10's code is on `milestone/m10-administration`** — 8 issues accepted
(#172 #171 #150 #90 #91 #94 #93 #92, all F5–F8-reviewed, gate-green),
live halves deferred to the next cluster + image.

M10 state (branch local-only @ `dc79ecac`):

- **#172 #171 #150 #90 #91 #94 #93** — accepted 2026-11-04/06, gate-green
  at `a4727bd0`.
- **#92 shared providers + shared volumes** — accepted 2026-11-08 after two
  review rounds + fix rounds: registry keys are the mounted/handle names;
  provider key = the gateway provider INSTANCE name (profile resolved via
  `getProvider().type`, hosts validated against profile endpoints on port
  443); volume admission = attachable + console-workspace label + RWX + no
  agent label; composer source `shared-provider` wired into the ceiling,
  budget guards and the #93 admin report; migration `012`. Verifier PASS
  7/7 gates, acceptance ACCEPT-WITH-GAPS
  ([comment](https://github.com/rh-aiservices-bu/agents-jukebox/issues/92#issuecomment-6726522701)).
  Follow-ups filed: #208 (cache/rate-limit live profile listing), #209
  (registry listing pagination/bounds).
- **#110 spike S12** — findings merged (docs-only, `2a658fd8`); the exposed
  URL serves unauthenticated in BOTH auth modes → console proxy is the only
  branch (hypothesis B fails invariant 4); blocked on the user's gateway
  wildcard-SAN upgrade.
- **#112 (10.6 advisor)** — verification pass deferred: the advisor surface
  is absent on gateway 0.1.5 (S11 Q5), the cluster is down, and #178 must
  land first; the #178-derived acceptance criterion is recorded on the issue
  ([comment](https://github.com/rh-aiservices-bu/agents-jukebox/issues/112#issuecomment-6726527630)).
  #143 (orphaned volumes) is the one M10 issue not yet implemented.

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

Nothing is deployed. The last reachable cluster (`cluster-mbml9`,
2026-11-02) ran the M9-era console: Keycloak SSO, agent
create/start/stop/recreate/delete, the tmux terminal with authorization
re-checked at upgrade, harness state surviving Stop/Start. **That cluster
is gone**, so M9 (on `dev`) and M10 (on `milestone/m10-administration`) are
unit-, integration- and browser-mock-verified only; the verifier and
acceptance gates ran in-container with PG suites skipped (CI is the DB
evidence) and every live probe deferred.

## What does not work or is not verified

- **All M9 + M10 live halves, deferred to the next cluster + image**:
  M9's probes (in the PR bodies for #168/#170/#173) and M10's — #92's
  three mechanism probes (provider substitution with no value in the
  console; two sandboxes on one RWX claim; policy admission), #93's
  override round-trip against a real gateway, #91's network-policy
  enforcement, #90's catalog against real sandboxes, #94's quota
  backstops live.

## Dev cluster state

**No reachable cluster.** `cluster-mbml9` (fresh `infra/dev-install`,
ADR-014) served the 2026-11-02/03 runs and went away on 2026-11-02; the
user confirmed it is down (2026-11-08). The next run needs, in this order:

1. a fresh cluster via [`infra/dev-install`](../../infra/dev-install/README.md)
   (gateway `openshell` 0.1.5+, realm `agents-jukebox`, test users
   `console-user` / `console-user2` / `console-user3`);
2. a **console image built from `milestone/m10-administration`** (the first
   one carrying M9 and M10) pushed to `quay.io/guimou/...` and pinned in
   the chart;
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
