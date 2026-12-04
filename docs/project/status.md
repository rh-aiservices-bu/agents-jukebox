# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-12-04 (**Phase 5 has started; M22 is merged into `dev` and
M32 is ready for its PR**). `dev` = `6cf3395f` = `origin/dev` (PR #420,
M22); `main` = `d010411d` with tag **`v0.6.0`**. The version surfaces stay
0.6.0; `aj-dev` runs the M21 console image. The M32 milestone branch
`milestone/m32-harness-images` (PR #422) is based on `08efa84d` (the
owner's `docs/status-dev-cb0e50f7` commit) and merged with `dev`
`6cf3395f` in this merge.

## Repository

- `dev` = `6cf3395f` = `origin/dev` — M22's PR #420 merged 2026-12-04,
  dev CI green; five M22 issues closed (#408, #345, #346, #347, #349).
- `main` = `d010411d`, annotated tag `v0.6.0`.
- **M32 (PR #422, merged into `dev` by this merge):** #397, #398, #117
  and #415 squashed onto `08efa84d`, plus the wrap-up docs. The M22
  `dev` move was merged in; the status/CHANGELOG conflicts were resolved.

## M32 — Harness images (this milestone)

Jukebox now builds and publishes its own harness images on CentOS
Stream 10, with a written, executable contract:

- **Pipeline:** `.github/workflows/harness-images.yml` builds and
  publishes `quay.io/rh-aiservices-bu/agents-jukebox-images/<key>`; the
  base is a build argument, the digest is printed and pinned, and the
  contract check runs before the push. The temporary branch `push:`
  trigger used during M32 is removed from the shipped workflow
  (`workflow_dispatch` only; the first dispatch runs on `dev` after the
  merge).
- **Base + four images:** `base` (CentOS Stream 10, Node 24.18.0 from the
  checksum-verified official tarball, pnpm, Python, the four language
  servers, tmux, git, ripgrep), and `ccbox` (Claude Code 2.1.303),
  `qcbox` (Qwen Code 0.25.3), `cxbox` (Codex 0.163.0), `ompbox`
  (Oh My Pi 18.12.2). The compiled catalog defaults pin the run-4
  digests (`2.1.303-4`, `0.25.3-4`, `0.163.0-4`); ompbox pins the
  grammar-carrying run-5 digest (`18.12.2-5`). ocbox still uses
  `quay.io/guimou/ocbox` until #357.
- **ompbox grammars (#117):** the 39 tree-sitter grammars are pre-baked
  from the addon-pinned `stencil-hq/wasm-grammars` v1 release into
  `<PI_NATIVES_DIR>/grammars` (84,091,954 bytes, root-owned read-only);
  the in-image contract hashes them and the addon checks agreement. No
  runtime download, no retry noise.
- **Browser variant (#415):** `ompbox:18.12.2-6-browser` adds Chromium
  158 + Playwright 1.65.2 under `/usr/local/lib/jukebox-browser`; the
  offline `data:` smoke passes in a sandbox (PNG 7222 bytes). The
  console-URL row fails with `ERR_NAME_NOT_RESOLVED` (sandbox DNS cannot
  resolve the cluster apps domain) — a network-policy finding for
  browser rows, not an image defect; the offline row is the acceptance
  evidence.
- **Live rows (one sandbox at a time, egress preflight PASS):** ccbox
  answered (`M32-CCBOX-OK`); cxbox answered (`M32-CXBOX-OK2`) after the
  live `m8-cxbox-codex-maas` profile gained the MaaS proxy host (the
  dev-install rewrite covers only ccbox today — follow-up); qcbox
  answered after the profile gained the Node tarball's real path
  (`/usr/local/bin/node`); ompbox answered after selecting the MaaS
  model. Presence: qcbox idle→working→idle, cxbox idle→working, ccbox
  idle (its working transient was not captured); ompbox reports no state
  (its TUI emits nothing the collector projects, as before).
- **Contract:** [`architecture/harness-image-contract.md`](../architecture/harness-image-contract.md)
  (entries 1–14, each with the relying code and its check), the check
  script `images/contract-check.sh`, the package layout in
  `images/README.md`, and the drift test that pins the harness table to
  `packages/shared`.

## M22 — Session spikes (merged, closed)

PR #420 merged `milestone/m22-session-spikes` into `dev` as `6cf3395f`
(dev CI green, five issues closed). M22's spike resources were deleted
by the owner's order: namespace `m22-s18`, both sandboxes, the two
providers/profiles and the scratch Keycloak realm; the live realm was
untouched. Its issue branches remain for the owner (squash-merged; the
tool guard forbids force deletion).

## Live state (`aj-dev`)

- Console pod runs the M21 image
  (`quay.io/rh-aiservices-bu/agents-jukebox:milestone-m21-policy-advisor-9577a89@sha256:3c64b6a7…`);
  gateway **OpenShell 0.1.11**, `maasProxy` enabled, health/ready/auth
  200.
- The M32 catalog rows were updated through the admin API (audited):
  ccbox/qcbox/cxbox on run 4, ompbox on the run-5 grammar image; ocbox
  unchanged.
- Nine M32 test agents are stopped and left in place (no deletes):
  `m32-ccbox-live`, `m32-qcbox-live`, `m32-qcbox-old`, `m32-qcbox-final`,
  `m32-qcbox-final2`, `m32-cxbox-final`, `m32-ompbox-final`,
  `m32-ompbox-grammars`, `m32-browser-live`; the two `m32-egress-probe*`
  sandboxes are stopped.
- The temporary M32 gateway registration `m32` and its port-forward are
  session artifacts; the device token expires within hours.

## Owner actions

1. **M32 PR #422:** opened and merged into `dev` by the owner's order;
   the branch merged `dev` `6cf3395f` and resolved the status/CHANGELOG
   conflicts. Issue closing follows the PR's `Closes` lines.
2. **Cleanup:** the M32 test agents and the two egress probes were deleted
   on the owner's order; the M32 worktrees/branches and the temporary
   gateway registration/port-forward on the host remain for the owner.
3. **Browser-row finding (issue #423):** the console URL is not resolvable
   from a sandbox (`ERR_NAME_NOT_RESOLVED`); browser rows that load the
   console need a network/DNS policy decision.
4. **cxbox proxy profile (issue #424):** `install.sh profiles` rewrites
   only ccbox for the MaaS proxy; a fresh install with `maasProxy` needs
   the cxbox rewrite.
5. **Live rows on the final digests:** the ccbox/ompbox rows ran on
   the run-3 images and qcbox on run 3 after the profile fix; run 4
   differs only in the embedded contract-check script (no runtime path).
   Re-running on run 4 is optional; the shipped pins and the live
   evidence are documented.

## Known limitations and open work

- **qcbox MaaS** needs the live profile update
  (`m8-qcbox-qwen-maas` binaries include `/usr/local/bin/node`); the
  committed YAML and the shared table carry it, so a fresh dev-install
  imports it. **cxbox MaaS** needs the proxy host in
  `m8-cxbox-codex-maas`; `install.sh profiles` rewrites only ccbox today,
  so a fresh install with `maasProxy` still needs the cxbox rewrite
  (follow-up; the live profile was updated for the row).
- **Browser rows** that need the console URL are blocked by the sandbox
  DNS finding above; offline `data:` pages work.
- **#393** (policy-advisor API proposals approve to an inert rule) and
  **#343** (relayed-vs-relayed credential collision), **#323**
  (`helm_converge` after a failed revision), **#275**, **#274**, **#271**
  and **#135** remain backlog.
- The 158 DB-gated backend tests skip in-container; CI's `postgres:16`
  job is their evidence.

## Agent environment notes

- Ephemeral container: reinstall the OpenShell CLI at 0.1.11, the mTLS
  bundle and gateway registration, and a fresh port-forward; the CLI's
  device token expires after a few hours (re-run the device login), and
  the `.kubeconfig` token 24 h after minting.
- Helm deploys are normally owner-run. `CONTRIBUTING.md` § Quality gate
  is the verification contract.
