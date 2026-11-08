# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-08 (evening). **M10 — Administration: SHIPPED.** PR #211
merged to `dev` (`f440a270`), the console image `dev-f440a27` is deployed on
`cluster-mbml9` (migrations 008–012 applied), **all #92 live probes PASS**,
and the S12 spike verdict is complete (hypothesis A, #110 closed). 8/8 M10
build issues closed + #207 (the flake, root-caused) + #110. Follow-ups
open: #208/#209/#212 + the M10 review lows (#189, #190).

## Current phase / milestone

Phase 3: plan in [`plans/phase-3.md`](plans/phase-3.md), decisions in
ADR-010 to ADR-014, GitHub milestones M6–M11 with one issue per plan item.
M6–M9 closed; **M10 shipped to `dev` and live-verified** (PR #211,
image `dev-f440a27` running on the cluster). Next: M10's remaining browser
passes (#90/#93 UI, optional), then M11 planning.

M10 final state:

- **#172 #171 #150 #90 #91 #94 #93 #92** — all closed with gate + live
  evidence. #92's three mechanism probes (no-value provider substitution,
  two sandboxes on one RWX claim, shared-provider policy admission) all
  PASS on the real gateway ([close comment](https://github.com/rh-aiservices-bu/agents-jukebox/issues/92#issuecomment-6727345775)).
- **#110 S12 — closed, verdict A**: the console reverse-proxies exposed
  services under the Keycloak session; hypothesis A proven by prototype
  (401/200/403 legs live); ws leg lands with the code-server sandbox.
  10.7 (#113) stays in the phase; the wildcard-SAN gateway upgrade is a
  nicety, not a prerequisite.
- **#112 (10.6 advisor)** — still deferred: advisor surface absent on
  gateway 0.1.5 (S11 Q5) and #178 must land first.
- **#143 (orphaned volumes)** — sized out (2026-11-03, user's call),
  still open.

M9 (all issues closed with live evidence 2026-11-03) — `agent_config`
(migration `006`), the credential relay, admin shared env, the S11
verdict record, the network composer, the Configuration tab and the
pending-rule review (migrations `006`/`007`, PRs #168/#170/#173).
Issues #84–#89 and #111 are **closed**; live evidence recorded at the
M9 cluster session and re-verified during the M10 runs.

## What works today

**Everything merged through M10, live on the cluster** (console
`dev-f440a27`, gateway `openshell` 0.1.5, `cluster-mbml9`, ns `aj-fresh`,
2026-11-08): Keycloak SSO (scripted round trip verified), agent
create/start/stop/recreate/delete, shared providers + shared volumes
end-to-end (registration, attach, compose, admission), the #93 policy
override round-trip applied at recreate, the #91 admin ceiling applied
live (TTL), the harness catalog and quotas singletons (migrations
008–012), the terminal bridge (ticket → 101).

## What does not work or is not verified

- **Browser passes not yet run** (the HTTP/API halves are all verified):
  #90's Administration gallery UI, #93's panel UI, M9's #86/#89/#111 UI
  passes against the live deployment.
- **#150's revocation close codes** — unit-pinned; a live socket cut needs
  a second principal (console-user2 exists).

## Dev cluster state

**`cluster-mbml9` is UP** (returned 2026-11-08; kubeconfig context
`aj-109-fresh/api.cluster-mbml9.dyn.redhatworkshops.io:6443/admin` — the
other contexts carry stale tokens). Console release on the M10 image;
migrations at `012`. Probe artifacts cleaned; the three M9-era agent PVCs
(`agent-25c29230…`, `agent-e0bba9d1…`, `agent-fe415477…`) remain — the
user decides. The Phase 0–2 shared PVC `repos-pvc` is orphaned and kept
on purpose (`helm.sh/resource-policy: keep`).

## Known limitations / debt

- M9 follow-ups: **#169** (`markConfigApplied` stamps the current config
  version, not the composed one — TOCTOU). #171/#172 closed with M10.
- M8 follow-ups: #122 (genuine-failure criterion), #143 (orphaned PVCs
  escape the per-user cap; the namespace has no ResourceQuota — sized out
  of M10), #153/#160 (harness probes). #150 closed with M10.
- M7 follow-ups: #99 (hardening lows), #100 (PostgreSQL NetworkPolicy),
  #101 (shared ticket store before a second replica), #103, #105 (auth
  lows), #106 (UI lows), #107 (PostgreSQL CA mount).
- Shared agents share storage, credentials and session (ADR-011).
- Branch `spike/omnigent-gap-analysis` (worktree under `.omp/worktrees/`)
  is unmerged and stays until the user decides; the M9 worktrees
  (`issue-84`, `issue-88`, `issue-89`, `issue-111`) are merged and kept
  until the user says otherwise.
