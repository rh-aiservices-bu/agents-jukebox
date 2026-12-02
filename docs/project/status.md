# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-12-02 (**0.6.0 is released**). `main` = `d010411d`, annotated
tag **`v0.6.0`**; the release image is
`quay.io/rh-aiservices-bu/agents-jukebox:0.6.0@sha256:e84600b1…b8c4`
(built by the tag push, run 46919273894). `dev` = `938ec0bd` (back-merge of
`main`); the version surfaces (workspace packages, chart `version`/
`appVersion`) are 0.6.0 on both branches.

## Repository

- `dev` = `938ec0bd` = `origin/dev`.
- `main` = `d010411d`, tag `v0.6.0` (back-merged into `dev`).
- Open milestones: **M19-b — Harnesses** (#23; #334, #117 open) and
  **M19-c — Hardening** (#24; #335, #112 open). Both hold only
  post-0.6.0 items now; their delivered issues are verified and should be
  closed. **M20 — Release 0.6.0** (#18) closed with this cut; #323 moved
  to the backlog (`helm_converge` after a failed revision).

## 0.6.0 — what ships

The Phase 4 release (M14–M19 + M20):

- **Identity & session security (M16):** full-path Keycloak group claims,
  PostgreSQL-backed `/term` tickets, the external-PostgreSQL CA bundle,
  the default-on database NetworkPolicy.
- **Administration & audit (M17):** the structured audit trail
  (ADR-015), harness catalog create/delete, `defaultCommand` to `/term`,
  admin/quota UI fixes.
- **Console UX (M18):** theme from PF tokens, presence flood fixes,
  committed-then-502 audit lines, the L4-only credential refusal as an
  actionable 502.
- **OpenShell 0.1.11 + harnesses (M19-a/b):** the 0.1.5 → 0.1.11
  migration (chart/CLI/SDK), the opt-in MaaS translating proxy
  (`/maas/v1/messages`, `/maas/v1/responses`), exposed web-UI services
  through the console proxy, ccbox/cxbox fixes (inline system role,
  sandbox mode, presence `done`/`error`, relayed-credential path), and
  the `#249` L4 `UNSPECIFIED` approve exception.
- **Hardening (M19-c):** security headers/CSP + HSTS, the PVC
  ValidatingAdmissionPolicy, shared-registry/kept-volume bounds, the
  profile-listing cache, owner-scoped writes, the single-query access
  read, and the M7 leftovers.
- **M20:** the live gate rows, the `main → dev` back-merge, the OpenShell
  0.1.11 pin and the MaaS proxy enablement on the dev cluster.

## Live state (`aj-dev`)

- Console image `quay.io/rh-aiservices-bu/agents-jukebox:milestone-m19c-249-approve-04d54ee@sha256:e6f7e6f4…edde`
  (helm rev 21, the 0.6.0 code + #249).
- Gateway **OpenShell 0.1.11** (rev 6); gateway service routing on;
  `maasProxy` enabled with `JUKEBOX_ANTHROPIC_BASE_URL=…/maas/v1`.
- Egress works (#295 fixed by 0.1.11); the egress preflight still starts
  every network row.
- Verified on this image: #249's live rows (approve 200, rule in the
  Configuration tab, approved host reachable while another stays denied,
  revoke applies live, DB row created), #113's ten rows, #227/#302/#229
  B/C, #125's cxbox tool call, #119's warning-free start, #266's CSP rows.

## Known limitations and open work

- **Policy advisor (#112) is not shipped:** `policy.local` and draft
  chunks work on 0.1.11 and #249's approve path is live, but the
  in-sandbox guide files never install (upstream #3698, read-only
  supervisor). Tracked in **#335**; #112 waits on it.
- **#117 (ompbox tree-sitter grammars)** is image-side (pre-bake), not in
  this release.
- **#334:** a relayed credential whose env var collides with the
  auto-attached platform provider is accepted and fails at start.
- **#323:** `helm_converge` reports `unchanged` after a failed revision.
- Deferred owner-run rows: **#107** (external PostgreSQL), **#100**'s
  probe-pod refusal, **#196** R1–R7. The rest of the #268 gate passed.
- Backlog: #275 (committed-then-500 audit), #274 (frontend test leak),
  #271 (multi-replica tracker), #135 (usernames/display names).
- The 152 DB-gated backend suites skip in-container; CI's `postgres:16`
  job is their evidence.

## Owner actions after the release

1. Close the delivered M19-b/M19-c issues and the milestones (or move
   #334/#335/#112/#117 to the next milestone); #268/#270 are closed with
   the release.
2. Deploy the `0.6.0` image on `aj-dev` if desired (the cluster runs the
   equivalent `milestone-m19c-249-approve-04d54ee` build).
3. Cleanup (owner-gated): merged worktrees/branches, leftover test
   agents (`smoke-*`, `new-test`), the `issue-249` worktree and branches.

## Agent environment notes

- Ephemeral container: reinstall the OpenShell CLI at the live tag, mTLS
  bundle + gateway registration, fresh port-forward; the CLI's device
  token expires after a few hours (re-run the device login).
- Helm deploys are normally owner-run; this session ran `install.sh
  console` under an explicit grant. `CONTRIBUTING.md` § Quality gate is
  the verification contract.
