# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-12-04 (**Phase 5 is planned and re-cut; M21 is merged into
`dev`**). `dev` = `cb0e50f7` = `origin/dev` (PR #419); `main` =
`d010411d` with tag **`v0.6.0`**. The version surfaces stay 0.6.0; the
deployed `aj-dev` image is the one built from the milestone branch
(`9577a89e`).

## Repository

- `dev` = `cb0e50f7` = `origin/dev` — PR #419 merged 2026-12-04.
- `main` = `d010411d`, annotated tag `v0.6.0`.
- Merged into `dev` since `414a62f8` (PR #395); all documentation except
  #406: #396 (M21 status), #392 (Phase 5 renumbered to M22–M28 and linked
  to its issues, the owner's decisions recorded, the M29 workshop added),
  #406 (code, below), #407 (the earlier open issues scheduled into the
  plan), #413 (Node 26 and the dependency sweep added), #414 (the
  readiness review, its decisions applied and the specs' open questions
  answered), #416 (spike desk research), #418 (ADR-017 as 25.9) and #419
  (`status.md` itself).
- #406 (`milestone/m21-followups`) is the only code: the credential guard
  refuses a relayed `ANTHROPIC_API_KEY` on ccbox with a typed 400 (#394),
  and the Administration copy marks API-proposal approvals as advisory
  (#393).
- `milestone/m21-policy-advisor` — merged into `dev` and the remote branch
  deleted; the deployed image was built from `9577a89e`.
- Milestone **#25 (M21)**: #112, #334, #335 and #394 are **closed**; the
  milestone was closed on 2026-12-04.

## Phase 5 — where the plan stands

The plan is [`plans/phase-5.md`](plans/phase-5.md): milestones **M22 to
M33**, one issue per item, mirrored to GitHub; **no Phase 5 code has been
written yet**. Re-cut on 2026-12-03: **M32 *Harness images*** (23.9, 24.6,
24.7), **M33 *Offerings on sessions*** (25.5–25.8, stable step 0.8.0),
24.8 into M31, and two new items with no spec comment yet — 32.1 #415
(browser variant of the coding images) and 25.9 #417 (ADR-017 and the M25
gate). The orchestra (M29) is decided: an ompbox pilot on Claude Opus, one
fresh session per issue, GitHub as the bus, the owner approving and
merging each milestone (`phase-5.md` § Readiness review). Behind it: the
desk review [`plans/phase-5-orchestra-readiness.md`](plans/phase-5-orchestra-readiness.md)
and documentation research for S18 to S22
[`spikes/phase-5-desk-research.md`](spikes/phase-5-desk-research.md) —
nothing was run; each spike gates its dependants. Ready with no spike
result: **M31**, **M30**, **M32**, 22.7 (#408), 22.6 (#350), 29.3, 29.4,
29.6, 29.8.

## Last delivered milestone — M21, policy advisor delivery & credential guards (#25)

- **#112 — advisor enablement** (Full, security, boundary): the install
  `settings` step enables `agent_policy_proposals_enabled` gateway-wide
  and pins `proposal_approval_mode=manual`, the service principal is
  authorized for that write (probed PASS), and the Administration copy
  states what works (API, `policy.local`, pending drafts).
- **#334 — credential env-var collision guard** (Full, security,
  boundary): a relayed credential whose `envVar` the harness's platform
  provider already supplies is refused at create with a typed 400 naming
  the variable and provider; a pre-existing row answers a typed 502 with
  a delete-and-recreate remedy instead of the opaque runtime failure.
- **#335 — guide-file limitation** (Direct): ADR-012 amended,
  `deployment.md` § Policy advisor documents that the in-sandbox guide
  files are never installed, `lessons.md` records the fact, and #112 is
  rescoped around the API half.

The branch built `quay.io/rh-aiservices-bu/agents-jukebox:milestone-m21-policy-advisor-9577a89@sha256:3c64b6a7e9f844f53c73e41834ca77c3f51c1aa18378917c5c79a4aa9d08d9cd`
(run 47186053373) and the owner deployed it. The milestone PR (branch →
`dev`), merge and release decision are the owner's.

## Live state (`aj-dev`)

- Console pod `agents-jukebox-console-55b8884687-xs947` runs the M21
  image above (pod imageID matched the digest).
- Gateway **OpenShell 0.1.11**; the policy advisor is enabled
  gateway-wide with `proposal_approval_mode=manual` — settings revision
  **12** (drift `false → true` took 11 → 12; the second run was
  `unchanged` at 12).
- `maasProxy` enabled; `/api/health` and `/api/ready` answer 200.

## What M21 ships

- **The policy advisor is on.** A sandbox can read its policy at
  `http://policy.local/v1/policy/current` and ask for network access
  through the API; owners and admins review the pending requests beside
  the typed allowlist, and nothing is ever auto-approved. The in-sandbox
  guide file is not installed, and the console says so (#335).
- **Credential collisions are caught early.** A relayed credential that
  the harness's platform provider already injects is refused at create
  with a 400 that names the variable and provider, instead of failing
  later at sandbox start.
- **Docs and ADRs match the deployed gateway:** the settings step, the
  collision guard, the guide absence and the credential-relay rules are
  recorded in `deployment.md`, `api.md`, `overview.md`, ADR-012 and
  `lessons.md`; `CHANGELOG.md` has the `[Unreleased]` entries.

## What the W3 live gate proved — and did not

Proved on the deployed image: the `settings` step converges and is
idempotent (rev 11 → 12, then `unchanged`); `policy.local` answers 200 in
a console-created sandbox; a plain proposal lands 202 pending; a **denial
draft** can be approved (host reachable after polling) and rejected
(chunk gone, host still denied); `tcp`/`tls:skip` proposals answer 400;
the gateway stays `manual` with no auto path; the Admin copy renders in
both themes. Every #334 row passed except the documented-alternative
turn: typed 400 naming the provider, `MY_MAAS_KEY` 201, the pre-existing
old-image fixture a typed 502 with the remedy, delete+recreate then a
real turn, and the modal's inline typed 400.

Two live-gate findings followed: one documented, one fixed in the M21
follow-up branch.

- **#393** — approving an **API-proposal** draft merges an inert rule
  (no binaries/`any_binary`; `ApproveDraftChunk` carries no payload).
  Only denial drafts approve today; documented in `deployment.md` and the
  Administration copy, filed upstream as
  [ai-openshell/openshell#6212](https://github.com/ai-openshell/openshell/issues/6212).
- **#394** — `ANTHROPIC_API_KEY` was the documented ccbox alternative but
  was accepted at create (201) and then broke the turn: Claude Code sends
  it as `x-api-key` over the platform provider's bearer token. **Fixed** on
  `milestone/m21-followups`: the create guard now refuses it with a
  harness-specific 400 (`HARNESS_CONSUMED_ENV`); the live row runs on the
  next deployed image.

**#343** (two relayed credentials with the same env var are accepted;
only the start backstop catches them) is backlog, not an M21 regression.

## Known limitations and open work

- **Advisor guide files are absent** (#335, upstream #3698 closed
  `not_planned`; the supervisor's `/etc` is read-only). The API and
  `policy.local` half works; no configuration installs the guide.
- **#393** is an open M21-attached bug (above); **#394** is closed, its
  live row due on the next deployed image; **#343** is the
  relayed-vs-relayed collision backlog item.
- **#117** (ompbox tree-sitter grammars) is image-side pre-bake;
  **#323** (`helm_converge` reports `unchanged` after a failed revision);
  **#275** (committed-then-500 audit), **#274** (frontend test leak),
  **#271** (multi-replica tracker), **#135** (usernames/display names)
  remain backlog.
- The 158 DB-gated backend tests skip in-container; CI's `postgres:16`
  job is their evidence.

## Earlier release

0.6.0 was released and deployed 2026-12-02 (`main` `d010411d`, tag
`v0.6.0`); its history is in `CHANGELOG.md` and git.

## Owner actions

M21:

1. Milestone #25 is closed (2026-12-04) with #112, #334, #335 and #394.
   #393 stays open, unmilestoned, until upstream
   [ai-openshell/openshell#6212](https://github.com/ai-openshell/openshell/issues/6212)
   lands (the split is documented); #394's live row is due on the next
   deployed image.
2. Cleanup (owner-gated): the leftover `smoke-*`/`new-test` agents from
   earlier milestones remain; the M21 worktrees/branches and gate agents
   were deleted by grant. Five merged remote branches still exist:
   `docs/phase-5-orchestra-readiness`,
   `docs/phase-5-spikes-desk-research`, `docs/phase-5-adr-017-in-m25`,
   `docs/phase-5-backlog-into-plan` and `docs/phase-5-node26-and-sweep`.

Phase 5:

1. #415 (32.1) and #417 (25.9) need a spec comment; `plan-milestone`
   writes them when M32 and M25 are planned.
2. The single-attach storage class of the dev cluster (#401): `aj-dev`
   offers `ocs-external-storagecluster-ceph-rbd`, the default — RBD,
   `WaitForFirstConsumer` — beside an Immediate RBD class and a CephFS
   class, so the mode is a chart setting; the choice stays the owner's.
3. Whether `omp` runs one issue in batch and exits (#403): yes on the
   workstation's `omp 19.4.0`, `omp -p` finished a two-tool-call task and
   exited 0; the ompbox image's own version is still unchecked.
4. When the orchestra moves to another cluster (#405).
5. Spike S22, first row: whether the gateway accepts
   `github-app-installation` (#399) — the installed CLI was not available
   this session; the real test needs the GitHub Apps of item 29.4.
6. Item 22.6 (#350): to do from the workstation.

## Agent environment notes

- Ephemeral container: reinstall the OpenShell CLI at 0.1.11, the mTLS
  bundle and gateway registration, and a fresh port-forward; the CLI's
  device token expires after a few hours (re-run the device login), and
  the `.kubeconfig` token 24 h after minting.
- Helm deploys are normally owner-run. `CONTRIBUTING.md` § Quality gate
  is the verification contract.
