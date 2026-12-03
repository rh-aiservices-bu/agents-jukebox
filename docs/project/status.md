# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-12-03 (**M21 is implemented, verified and deployed on
`aj-dev`; the milestone PR is pending the owner**). `dev` = `010ee3f0` =
`origin/dev`; `main` = `d010411d` with tag **`v0.6.0`**. The M21 work sits
on `milestone/m21-policy-advisor` @ `b54a0e0c` (pushed; **PR #395** into
`dev`, awaiting the owner's merge), and the version surfaces stay 0.6.0.

## Repository

- `dev` = `010ee3f0` = `origin/dev` — unchanged by M21.
- `main` = `d010411d`, annotated tag `v0.6.0`.
- `milestone/m21-policy-advisor` = `b54a0e0c` (the image was built from
  `9577a89e`; the later commits add the docs sync, the drift fixes and a
  `dev` merge), pushed; **PR #395** into `dev`, not merged.
- Milestone **#25 (M21)** holds exactly three issues (#112, #334, #335);
  all three are implemented, reviewed, verified and accepted on the
  branch, with their live rows posted.

## Current milestone — M21, policy advisor delivery & credential guards (#25)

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

Not proved — two open bugs are attached to M21:

- **#393** — approving an **API-proposal** draft merges an inert rule
  (no binaries/`any_binary`; `ApproveDraftChunk` carries no payload).
  Only denial drafts approve today.
- **#394** — `ANTHROPIC_API_KEY` is the documented ccbox alternative but
  is accepted at create (201) and then breaks the turn: Claude Code
  sends it as `x-api-key` over the platform provider's bearer token.
  Deleting the credential restored the turn; that gate row did not pass.

**#343** (two relayed credentials with the same env var are accepted;
only the start backstop catches them) is backlog, not an M21 regression.

## Known limitations and open work

- **Advisor guide files are absent** (#335, upstream #3698 closed
  `not_planned`; the supervisor's `/etc` is read-only). The API and
  `policy.local` half works; no configuration installs the guide.
- **#393 / #394** are open M21-attached bugs (above); **#343** is the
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

1. Merge **PR #395** (branch → `dev`) when CI is green, then scope #393
   and #394 — #394 makes the currently documented ccbox alternative a
   false recommendation until fixed or the docs change (kept as M21
   follow-ups by owner decision).
2. Cleanup (owner-gated): the `issue-334` worktree and
   `fix/m21-334-credential-env-collision`/milestone branches after the
   merge, the stopped gate agents (`26e52316`, `d7297d85`, `092fb694`,
   `855c62e8`), and the leftover `smoke-*`/`new-test` agents.

## Agent environment notes

- Ephemeral container: reinstall the OpenShell CLI at 0.1.11, the mTLS
  bundle and gateway registration, and a fresh port-forward; the CLI's
  device token expires after a few hours (re-run the device login), and
  the `.kubeconfig` token 24 h after minting.
- Helm deploys are normally owner-run. `CONTRIBUTING.md` § Quality gate
  is the verification contract.
