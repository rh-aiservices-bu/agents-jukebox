# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-24. **0.5.0 is the released version.** `main` @
`cac6ae0a` ("Release 0.5.0", release PR #239), annotated tag `v0.5.0`,
release image `quay.io/rh-aiservices-bu/agents-jukebox:0.5.0` @
`sha256:9d38cbfc8318006c4bcd1ca0a6ab83ebef90a4774a0a0297afab135fe67e4440`
(built by run 45222832679 on the tag push; content in `CHANGELOG.md` §
`[0.5.0]`). `dev` @ `36b20a51` (PR #250, the M14-closed status rewrite);
**M14 is closed** (milestone #16, six issues, evidence
`logs/verify-m14/live-20261124.md`).

**M15 — Credential lifecycle: profile drift, kept storage** (GitHub
milestone #17) is implemented on `milestone/m15-credential-lifecycle` @
`9bf0c78d` (last code commit `161bfebe`, docs sync `eb012f00`, drift fixes
`9bf0c78d`) — pushed; the milestone PR is not open yet, and the milestone
stays open until it merges.

Last known deployment: cluster `98hl9`, namespace `aj-dev`, the M14
milestone image `milestone-m14-credential-policy-3be66a1` @
`sha256:69d71888f4b9466b2b35f8e44d706234090d481dbac309538ceff3394bb6c9ed`
(Helm rev 4, pod `imageID` match, `/api/ready` 200, restarts 0). The
environment is ephemeral — re-verify it before a live session.

## Current phase / milestone

Phase 3 closed with 0.4.0; Phase 4 is credential and storage lifecycle.
**M14 — Credential & policy integrity** (milestone #16) closed on
2026-11-24 (#169/#175/#192/#193/#235/#236 through PR #247, one deploy,
six live rows PASS). **M15** follows with five issues, each reviewed
(quality + conformance + boundary where the diff crossed a service
boundary), verified and accepted (all five, #191 last):

| Issue | Delivered | Commit |
|---|---|---|
| #140 | The 8.3 volume-review follow-ups: the chart fails the render when `route.timeoutSeconds` cannot outlast `agentVolumes.bindTimeoutMs`; the Bound wait treats an unparseable/`null` 200 as transient; markdownlint is confined to tracked files; the Keycloak recipe upgrades with `--reset-values -f`; quota units refuse a zero/fractional mantissa; docs and `CHANGELOG` | `33431ec5` |
| #195 | Admin-only `?owner=<sub>` filter on `GET /api/agents` (exact Keycloak sub, paired `total`/`truncated`, ignored for non-admins), the admin-only filter control with a filtered empty state and truncation notice, and the offboarding runbook in `deployment.md` | `18385268` |
| #248 | Credential DELETE detaches the provider from the agent's sandbox before provider → profile → row; a missing sandbox and `detached: false` are success; only the credential DELETE opts in (agent DELETE, create compensation and orphan sweep unchanged) | `fec8afc6` |
| #143 | Kept volumes: migration `014` + `agent_kept_volumes` ledger, the in-lock preflight bound (`409 kept_volume_limit_reached`, nothing destroyed), the `quotas` third limit seeded from chart/env/dev-install, `GET`/`DELETE /api/kept-volumes` + `GET /api/admin/kept-volumes`, the owner/admin *Kept volumes* panels and the runbook | `d755bd10` |
| #191 | Relayed platform profiles regenerate on a harness `profileTemplate` PUT and through `ops/cli.js credential-profiles`; the credential list carries the derived `needsReEntry` marker; the refresh requires `updated`/`imported === true` and bumps `config_version` only on a real write | `161bfebe` |

Evidence: per-item verifier and acceptance reports in `.omp/reports/`
(`verify-m15-*.md`, `accept-m15-*.md`). #191's verification on the head is
PASS — workspace typecheck, 2495 tests passed / 0 failed with 139
DB-gated skips, the three JOIN cases run against real PostgreSQL, biome +
markdownlint + `git diff --check` clean. Fix rounds that mattered: #143's
two MEDIUMs (a retried keep-data delete could be refused by the ledger row
its own failed attempt wrote — the preflight now excludes the agent's own
`pvc_name`; the empty state contradicted the stale-row rule), and #191's
two MEDIUMs (an unapplied RPC outcome could bump `config_version`, and the
ops command swallowed the bump warning). W0 live probes answered both open
platform questions (evidence `logs/verify-m15/live-20261124.md`): detach
succeeds on a running *and* a stopped sandbox and the provider deletes
immediately after; a profile update reaches a re-created sandbox, never
the running one.

## What works

Released 0.5.0 carries M13: SSO through Keycloak with PKCE `S256`
(`console-user` is admin; the footer reports 0.5.0); agent create → start
→ **running** with the private volume Bound and `/term` live; the admin
page in both themes; #178's approve refusal, #150's live `4403` share
revocation, #181's bounded mutating RPCs, #182's PostgreSQL-scaled-to-0
recovery (503 in ~20 s, 0 restarts), #224/#176/#236's truthful delete path,
the revocation notice (#225), ccbox presence glyphs (#216) and Claude cwd
(#153). M13 was live-verified on its milestone image
(`logs/verify-m13/live-20261123.md`); M14's six rows were live-verified on
its own milestone image (`logs/verify-m14/live-20261124.md`), and 0.5.0's
uncontended delete was re-checked live on the released image (single
DELETE 204 in 31.4 s).

M15 is **implemented and gate-green, not yet deployed**. Proven by unit,
integration and real-PostgreSQL tests (plus W0 probes for the platform
facts), not yet on a live console:

- **Credential DELETE on a live agent (#248)**: 204 on a running sandbox;
  the detach is persisted but installed only at the sandbox's next
  create/recreate, so the credential stops applying then — never "revoked
  in place"; a gateway refusal keeps the shipped 502 with the row intact
  and one `step: 'detach'` log.
- **Profile regeneration (#191)**: an admin `profileTemplate` PUT
  refreshes every existing credential profile of that harness in the same
  request (answer stays the catalog row, no report field); the ops command
  converges post-upgrade drift; a drifted or missing profile shows
  *Profile out of date* on the credential list via the derived
  `needsReEntry`, and Replace re-enters the value.
- **Kept volumes (#143)**: a keep-data delete is refused at the bound
  before anything is destroyed; an accepted one writes the ledger and the
  owner/admin panels list and purge one PVC by name; the bound is
  runtime-adjustable in Administration → Quotas.
- **Admin owner filter (#195)**: an exact-sub filter whose `total` is the
  filtered count; a non-admin's `owner` is ignored; the offboarding runbook
  covers inventory, stop → delete-with-data, group shares, the 8 h session
  window and the no-transfer decision.
- **#140**: the render guard, the transient Bind-wait arm, the tracked-file
  markdown sweep and the `--reset-values -f` upgrade recipes are in the
  chart and docs; `helm lint`/render pass.

## What does not work / is not verified

- **M15 live behaviour**: the single deploy and the rows in
  `.omp/plans/m15-live-rows.md` are pending — #248's delete-on-running and
  recreate, #191's template PUT + ops converge + marker, #195's filter
  against a real Keycloak sub, #143's bound/purge/stale-row/admin-exemption
  rows, #140's deployed Route/bind values, and the both-themes UI pass.
  The container was reset since W0: reinstall the openshell 0.1.5 CLI,
  register `aj-dev`, redo the OIDC device login and restart the
  port-forward before the rows.
- **The #143 DB-gated proof is CI-only**: the four DB-gated suites this
  change touched/added (migration `014`, `agent-store` ledger, kept-volume
  routes/bound/race, `quotas-store`) skip locally without
  `TEST_DATABASE_URL`; the PR's `postgres:16` job is their evidence. The
  three #191 JOIN cases also need that job as the authoritative run (they
  passed against the dev cluster's PostgreSQL via port-forward).
- **#249 (approve path)** — every gateway-drafted advisor chunk observed
  carries `enforcement: UNSPECIFIED`, which #178 refuses (400
  `network_request_unapproved_field`, admin included), so no approved rule
  can be created through the console on 0.1.5; #193's read/revoke surfaces
  were exercised on a seeded row. **Unmilestoned tracker** (out of M15 by
  user decision); its home is the release milestone or M17.
- **#227 (ccbox inference)** — vLLM's Anthropic-compatible route rejects
  Claude Code 2.1.303's inline `role:"system"` entry (400 `literal_error`);
  filed upstream, ETA weeks. **#229** (ccbox `done`/`error` presence)
  waits on it; ccbox writes only `idle|working|blocked`.
- **Deferred verification debt**: #183's 500-agent load leg (unit-pinned),
  #205's glyph screenshot pass, the M12 blocked-dialog leg, and the
  #90/#93 browser detail passes beyond the admin page render.

## Known limitations / debt

- **The chart does not reject an out-of-range `maxKeptVolumesPerUser`**
  (no `values.schema.json`, no per-key guard): `10001` renders, but the
  pod then crash-loops before serving — the backend env loader and
  dev-install both reject anything outside `0..10000` at boot
  (`loadAgentLimits` throws and the process exits 1), the same posture as
  `agentLimits.maxPerUser` (#139), documented in `deployment.md`.
- **#179's per-process lock residual now covers the credential DELETE**:
  the detach → delete pair is not atomic across pods, so a recreate on
  another pod during a RollingUpdate can re-attach the provider between
  the two calls and the DELETE answers the shipped 502; the retry converges
  once the sandbox is gone. Accepted at M15's boundary review, not fixed.
- **Kept-volume accounting is deliberately conservative**: the preflight
  count and the ledger insert are separate statements, so *k* concurrent
  keep-data deletes of one owner's different agents can overshoot the
  bound by *k − 1*; a stale ledger row after an out-of-band
  `kubectl delete pvc` keeps holding a slot until purged; PVCs kept before
  this version (or purged outside the console) have no ledger row and are
  neither listed nor counted (the Role has no PVC `list`).
- **Known frontend flake**: `Administration.test.tsx > renders the
  singleton values in all three inputs` fails ~15 % of full-suite runs on
  a synchronous `getByLabelText` race (passes on retry; #143's verifier
  characterized it, #191's run did not reproduce it). Not a product
  defect, candidate backlog issue at wrap-up.
- **Pre-0.5.0 agent deletes** left relay providers and profiles behind;
  the remediation is `ops/cli.js orphans` (dry run first — `deployment.md`
  § Operator runbook), and the sweep cannot distinguish an adopted relay
  provider from an orphan, so `shared_providers` rows are excluded and need
  manual handling.
- **#225** has one close code for two causes (unshared or deleted), so its
  notice names both; #187's stale agent page stays an accepted residual.
  **#183**'s draft-count sweep has no deadline, skips the eviction prune on
  fully-cached sweeps, keeps the oldest 500 and its total/list two-read race
  is advisory. **M12**: NOTICE/licensing placement for the Apache-2.0 rule
  data; manifest sweep latency (~0.5 s per pane RPC).
- Shared agents share storage, credentials and session (ADR-011).
- Branch `spike/omnigent-gap-analysis` is unmerged and stays until the
  user decides.

## Next steps

1. **Open the milestone PR** `milestone/m15-credential-lifecycle` → `dev`
   (user grant), let CI's `postgres:16` job prove the four #143 DB suites
   and the three #191 JOIN cases, then merge and close milestone #17 plus
   the five issues.
2. **M15 deploy and live rows**: build the milestone image, one owner-run
   `install.sh console` deploy, then the rows in `.omp/plans/m15-live-rows.md`
   (fixture-preserving order, both themes) — evidence in
   `logs/verify-m15/live-<date>.md`.
3. **Wrap-up decisions**: file the `Administration.test.tsx` flake, place
   #249 (release milestone or M17), and decide whether the chart gains a
   `values.schema.json` for the quota keys.
4. **M16 planning** (identity & session security), then M17–M19;
   **release 0.6.0 is M20**, the end of Phase 4 — version bump across the
   four surfaces, `CHANGELOG`, PR `dev → main`, tag, release image.
5. **#227/#229/#230**: re-run Gate 0 when MaaS announces a build; if
   upstream declines or still 400s, point at #230.
