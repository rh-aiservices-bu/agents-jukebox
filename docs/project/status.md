# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-25. **0.5.0 is the released version.** `main` @
`cac6ae0a` ("Release 0.5.0", release PR #239), annotated tag `v0.5.0`,
release image `quay.io/rh-aiservices-bu/agents-jukebox:0.5.0` @
`sha256:9d38cbfc8318006c4bcd1ca0a6ab83ebef90a4774a0a0297afab135fe67e4440`
(built by run 45222832679 on the tag push; content in `CHANGELOG.md` §
`[0.5.0]`). `dev` @ `36b20a51` (PR #250, the M14-closed status rewrite);
**M14 is closed** (milestone #16, six issues, evidence
`logs/verify-m14/live-20261124.md`).

**M15 — Credential lifecycle: profile drift, kept storage** (GitHub
milestone #17) is implemented, deployed and live-verified: PR **#252**
(`milestone/m15-credential-lifecycle` @ `c3905eec`) is open against `dev`
with CI green — the `postgres:16` job ran the four #143 DB suites and the
three #191 JOIN cases (backend 1965 passed / **0 skipped**). The milestone
closes with the merge; the five issues are still open.

Last known deployment: cluster `98hl9`, namespace `aj-dev`, the M15
milestone image `milestone-m15-credential-lifecycle-c3905ee` @
`sha256:b7036944862c9d6f784e0bcd7d57790b8d830b5fa5151441fd67d3eddc036f88`
(build run 45621931858; pod `imageID` match, `/api/ready` 200, restarts 0,
then one `oc rollout restart` for the quota-persistence row — new pod
restarts 0). The environment is ephemeral — re-verify it before a live
session.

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

M15 is **deployed and live-verified** on the milestone image — one deploy,
every row passing, evidence `logs/verify-m15/live-20261125.md`:

- **Credential DELETE on a live agent (#248)**: 204 on the first call with
  the sandbox running (the shipped 0.5.0 path answered 502
  `credential_delete_failed`); the provider disappears from the gateway
  immediately (`provider get` → not found) and the credential list drops
  the row. The detach is installed only at the sandbox's next create or
  recreate, so the credential stops applying then — never "revoked in
  place"; a gateway refusal keeps the shipped 502 with the row intact and
  one `step: 'detach'` log.
- **Profile regeneration (#191)**: an admin `profileTemplate` PUT
  refreshes every existing credential profile of that harness in the same
  request — profile RV 1 → 2 → 3 observed live, answer stays the catalog
  row with no report field, the affected agent's config flips
  `restartRequired: true`, the old sandbox reads
  `pending (snapshot_mismatch)` and a recreate reads
  `ready (unspecified)`. `ops/cli.js credential-profiles` printed
  `updated 1, imported 0, unchanged 2, failed 0`, a re-run `updated 0,
  unchanged 3`; a drifted profile shows *Profile out of date* via the
  derived `needsReEntry` and the marker clears after the converge.
  Operator note: a template's `binaries` replace the generated list, so
  an addition must list the generated paths too.
- **Kept volumes (#143)**: a keep-data delete is refused at the bound
  (409 `kept_volume_limit_reached`, nothing destroyed — agent, credential
  and PVC untouched) and an accepted one writes the ledger with the PVC
  labeled `orphaned=true`; owner and admin panels list and purge one PVC
  by name (204, PVC gone, second purge 404); an out-of-band
  `kubectl delete pvc` leaves a stale row that an admin purge clears; an
  admin is exempt for their own agents; the bound is runtime-adjustable in
  Administration → Quotas and a runtime change survives a pod restart
  (env seed does not clobber it).
- **Admin owner filter (#195)**: an exact-sub filter whose `total` is the
  filtered count (5 → 2 live); a non-admin's `owner` is ignored, never a
  400; empty, repeated and over-255 subs answer 400 `invalid_owner`; the
  offboarding runbook covers inventory, stop → delete-with-data, group
  shares, the 8 h session window and the no-transfer decision.
- **#140**: the deployed Route carries `timeout=130s` against the chart's
  `bindTimeoutMs: 60000`, the pod env carries
  `AGENT_MAX_KEPT_VOLUMES_PER_USER`, the render guard fails a too-short
  Route, and the `--reset-values -f` upgrade path is documented;
  `helm lint`/render pass.

## What does not work / is not verified

- **The #143 DB-gated proof is CI-only locally**: the four DB-gated suites
  this change touched/added (migration `014`, `agent-store` ledger,
  kept-volume routes/bound/race, `quotas-store`) and the three #191 JOIN
  cases skip in a container without `TEST_DATABASE_URL`. PR #252's
  `postgres:16` job is their authoritative evidence and ran them —
  backend `1965 passed`, **0 skipped**.
- **#249 (approve path)** — every gateway-drafted advisor chunk observed
  carries `enforcement: UNSPECIFIED`, which #178 refuses (400
  `network_request_unapproved_field`, admin included), so no approved rule
  can be created through the console on 0.1.5; #193's read/revoke surfaces
  were exercised on a seeded row. Tracked in the **M20 — Release 0.6.0**
  milestone (user decision, 2026-11-25).
- **#227 (ccbox inference)** — vLLM's Anthropic-compatible route rejects
  Claude Code 2.1.303's inline `role:"system"` entry (400 `literal_error`);
  filed upstream, ETA weeks. **#229** (ccbox `done`/`error` presence)
  waits on it; ccbox writes only `idle|working|blocked`.
- **Deferred verification debt**: #183's 500-agent load leg (unit-pinned),
  #205's glyph screenshot pass, the M12 blocked-dialog leg, and the
  #90/#93 browser detail passes beyond the admin page render.

## Known limitations / debt

- **`dev`'s version surfaces are stale at `0.4.0`** while `main` carries
  `0.5.0` (frontend/backend `package.json`, `Chart.yaml` `version` +
  `appVersion`): the 0.5.0 bump landed on `main` only and never came back,
  so every milestone image built from `dev` renders `Version 0.4.0` in the
  footer (observed on the deployed M15 image). Sync `dev` to 0.5.0 before
  the 0.6.0 cut — the M20 bump must start from `0.5.0`, not `0.4.0`.
- **The chart does not reject an out-of-range `maxKeptVolumesPerUser`**
  (no `values.schema.json`, no per-key guard): `10001` renders, but the
  pod then crash-loops before serving — the backend env loader and
  dev-install both reject anything outside `0..10000` at boot
  (`loadAgentLimits` throws and the process exits 1), the same posture as
  `agentLimits.maxPerUser` (#139), documented in `deployment.md`. A
  render-time guard is **#253**.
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
  defect; tracked as **#207**.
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

1. **Merge PR #252** `milestone/m15-credential-lifecycle` → `dev` (user
   review + merge; CI green with the DB suites executed), then close
   milestone #17 and the five issues citing
   `logs/verify-m15/live-20261125.md`, and delete the milestone branch.
2. **Wrap-up (decided 2026-11-25)**: the flake is **#207** (commented),
   #249 is in the **M20 — Release 0.6.0** milestone, the chart-schema gap is
   **#253**, and `dev`'s version surfaces get a tiny `chore(release)` PR to
   `0.5.0` once #252 merges (open limitation above).
3. **M16 planning** (identity & session security), then M17–M19;
   **release 0.6.0 is M20**, the end of Phase 4 — version bump across the
   four surfaces, `CHANGELOG`, PR `dev → main`, tag, release image.
4. **#227/#229/#230**: re-run Gate 0 when MaaS announces a build; if
   upstream declines or still 400s, point at #230.
