# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-12-05 (**M23 — Session layer is merged into `dev`**; the
gate is recorded on the issues, and #356's permission rows are unblocked
by PR #436, pending one console deploy). `dev` = `5fbcff4b` =
`origin/dev` (PR #436); `main` = `d010411d` with tag **`v0.6.0`**. The
version surfaces stay 0.6.0; `aj-dev` still runs the M23 console image
(`c0fff9e`, rev 25) — the 0.7.0 deploy comes with M24.

## Repository

- `dev` = `5fbcff4b` = `origin/dev` — PR #435 merged M23 (`ec06dda4`)
  and PR #436 the permission-ask fix (`5fbcff4b`), 2026-12-05. M22
  (`6cf3395f`) and M32 (`7e8247ef`) are the preceding merges; M32's
  milestone #36 is closed 4/4.
- `milestone/m23-session-layer` — M23, #351-#358, merged by PR #435; the
  milestone #27 has 8/8 issues closed. The gate and its two deferrals are
  recorded on the issues.
- **M24 — Chat interface** (milestone #28, #359-#363) — plan drafted in
  `.omp/plans/m24-plan.md`, awaiting the owner's approval; base
  `5fbcff4b`.
- `main` = `d010411d`, annotated tag `v0.6.0`.

## M23 — Session layer (delivered)

The console composes a per-agent channel provider and a `platform`
network rule for the console host; inside the sandbox the session host
owns the harness over ACP, journals events and dials the console over an
authenticated WebSocket; seven session routes expose chat with an
authenticated SSE stream (`Last-Event-ID`/`after`, 15 s heartbeat). New
deploy values: `consoleLimits.sessionMaxStreamsPerAgent` (3),
`consoleLimits.sessionMaxStreamsPerUser` (8) and
`sessions.permissionTimeoutSeconds` (300).

Gate 2026-12-05 (console `c0fff9e`; rows on ocbox `1.19.3-12`,
session-host `0.1.0-7`): audited catalog PUT, channel open 16 s after recreate, one host per
sandbox, qcbox negative, platform rule and S18 curl fail-closed, egress
preflight, chat round trip, idle SSE >10 min, exact resume. Deferred, on
the issues: permission live rows — **unblocked by PR #436**: opencode
asks only when the derived config carries the `permission` block, which
it now does; the rows run after one console deploy + agent recreate —
and the owner-run console restart mid-turn (a restart during the host
start can kill the host — #373's reconciler). Gate-found fixes:
`libatomic` in the ocbox image, the host sends the supervisor's
placeholder as the handshake bearer, and the empty-`hostEventId` resume
ack is legal. The final pins (`1.19.3-13`, `0.1.0-8`) are post-gate:
they differ only by the resume-ack validator fix. On them, a sandbox
restart was observed live to reconnect the channel, accept the resume ack
and deliver the 4 queued commands with no invalid frame; the
console-restart mid-turn row remains deferred.

## M32 — Harness images (delivered)

Merged into `dev` as `7e8247ef`; milestone #36 is closed (4/4 issues).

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
  grammar-carrying run-5 digest (`18.12.2-5`). The in-repo ocbox image
  (`1.19.3-13`) installs OpenCode 1.19.3, carries the session host
  (`0.1.0-8`) and is the catalog pin (#357, M23).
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
- The ten M32 test agents and the two `m32-egress-probe*` sandboxes were
  deleted after the merge; no `m32-*` agents or sandboxes remain.
- The temporary M32 gateway registration `m32` is a session artifact in
  the ephemeral container home; the port-forward was stopped and the
  device token expires within hours.

## Owner actions

1. **M32 PR #422:** merged into `dev` as `7e8247ef`; Quality/Test and
   dev CI green; #397/#398/#117/#415 closed; milestone #36 closed.
2. **Cleanup:** done — ten test agents and two egress probes deleted;
   five worktrees, five local and four remote M32 branches removed; the
   port-forward stopped. The ephemeral `m32` gateway registration in the
   container home is the only session artifact left.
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
