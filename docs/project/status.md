# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-12-15 (**fresh dev cluster, live rows re-run**). `main` still
carries tag **`v0.10.0`** (`6943c70a5`); `dev` is the post-release perf
lane at `12ff73906`. The development instance `aj-dev` moved to a new
single-node cluster (`apps.cluster-rx46t.dyn.redhatworkshops.io`) and runs
the **dev image**, not the release: `agents-jukebox:dev-bda206e@sha256:22c0d4b7…`
(= `dev` code; `12ff73906` is docs-only over `bda206e24`). The release
image stays `quay.io/rh-aiservices-bu/agents-jukebox:0.10.0@sha256:2c0662d2…`
for `v0.10.0` deployments.

## 0.10.0 — the stable step (2026-12-09)

- **Chat on all six harnesses.** cxbox (#384), qcbox (#386), ccbox (#385,
  PR #569: the adapter's Agent SDK child is pinned to the image CLI via
  `CLAUDE_CODE_EXECUTABLE`) and ompbox (#387, PR #572: the MaaS proxy serves
  publisher-form model ids). Live rows PASS for cxbox/qcbox/ccbox; ompbox
  7/8 (file writes are ungated by its client-`fs` design). **hmbox chat is
  OWED** on the live deployment: `LAUNCH_PROVIDER_HMBOX=''` (the M27
  workaround) leaves a plain hmbox agent without `OPENAI_API_KEY`.
- **Multi-replica console** (#271): cross-pod bus, frame relay, revocation
  polling, advisory locks; `replicaCount: 2` supported. The Helm live rows
  are owner-run and **OWED**; the cross-pod e2e test runs in CI (a teardown
  race in it was fixed by PR #578 after it failed the release run).
- **Usage metering** (#388, migration 045) with an admin Usage view; live
  row 5/5 on a controlled ten-turn run.
- **Short-lived GitHub App tokens** (#389, ADR-020) and a **Telegram
  channel** (#390, ADR-019, migration 046).
- **console-next** (#522, M36/S25) served at `/next/`, chart-gated off by
  default; live rows recorded, verdict *adopt with changes* (follow-ups
  #546–#548).
- **M37** closed (gate rows A–D PASS; #509's live pre-pull row OWED — no
  fresh node).
- **Session host 0.1.0-33** carries #566's ended-turn permission guard; its
  guard-specific live row is **OWED** (no shipped harness leaves a
  permission open past its own turn end; the fake-ACP scenario covers it).

### OWED in 0.10.0 (never claimed as passed)

- Helm `replicaCount: 2` live rows (#271, owner-run). Re-run target: the
  new `aj-dev` cluster.
- M27 gate row 6's real-PAT write sub-check (policy fixed by #514) — needs
  the owner's `github` provider on the new cluster.
- #509's live pre-pull row — needs a genuinely cold node (the new cluster
  is no longer cold for ocbox/hmbox).
- The console-next S25 subset: Helm install, `tmux` true colour,
  ghostty-web, Firefox/Safari, large-file preview, gallery click-through,
  `extraThemes` ConfigMap — needs a console-next deploy on the new cluster.
- The session-host guard's ended-turn reproduction (no shipped harness
  leaves a permission open past its turn end).
- The start-line **phase split** re-row (#603): on `dev-bda206e` the split
  is emitted only when the running observation precedes the connect
  (1/6 ocbox, 0/5 hmbox, 2026-12-15).

## 2026-12-15 — new dev cluster, OWED rows re-run

- **The dev cluster was rebuilt** (single node, OpenShift 4.21,
  OpenShell 0.1.11, PostgreSQL 16, ODF CephFS RWX). `install.sh all` on
  `dev` code (EXIT 0), realm + clients + three test users, gateway
  registered with OIDC (never `--gateway-insecure`), six MaaS providers
  created. The bootstrap found two environment traps now in
  [`lessons.md`](lessons.md): platform profiles are imported but the
  console attaches **provider instances** by name, and the credential file
  quotes its values.
- **Egress preflight PASS** on the new node (0.1.11, kernel 5.14):
  allowed host `CONNECTED`, `policy.local` `POLICY_LOCAL`, out-of-policy
  host denied, no broker panic — #295 stays closed.
- **All six harnesses chat on the dev image**: ocbox, hmbox (clears the
  OWED row — the provider is no longer disabled), ccbox, cxbox, qcbox,
  ompbox; each start reached `running` + `connected` in 11–45 s and the
  turn ended `end_turn`. cxbox streams a codex "model metadata not found"
  notice as a non-final message before its answer — cosmetic.
- **#595's OWED row is recorded, not cleared**: the line is emitted once
  per start at the connected tick with an exact `requestToChannelMs`, but
  the phase split needs the running observation on an earlier tick —
  1/6 ocbox, 0/5 hmbox. #603 has the fix. Row in
  [`start-latency.md`](../development/start-latency.md).
- The start line's `trigger: wake` path (a message on a stopped agent)
  was exercised unintentionally twice and wakes the agent correctly.

## 28.1 — the four chat adapters closed (2026-12-09)

- cxbox (#384), qcbox (#386), ccbox (#385) and ompbox (#387) all declare
  chat; the six catalog rows carry a `sessionCommand`, `sessionResume: true`
  and `interfaces` including `chat`.
- Follow-ups: #571 (a denied permission ends a ccbox turn as a console
  error). #553 (classic chat UI markers) stays open.
- ocbox `1.19.3-50` and hmbox `0.19.0-53` rebuilt on session host 0.1.0-33
  (PR #573) and audited into the live catalog.

## Then — M34 and M37 closed

- **M34 — closed** (milestone 38, 7/7). #514 fixed the save-point push
  egress (the git HTTPS helper was missing from the composed rule; one rule
  for the remote's host/port carries `MEMORY_PUSH_BINARIES`, source
  `memory-remote`). **M27 gate row 6 stays PARTIAL** — the write sub-check
  is OWED on a real PAT. #423 decided not-planned (DNS is proxy-denied by
  host+binary; browser rows run on the workstation).
- **M37 — cold start and idle sweep: gate PASSED** (rows A–D;
  [`docs/development/m37-gate.md`](../development/m37-gate.md)). Wake→chat
  ready p50 5.93 s; `lifecycle started` 15 ms after session create; `/term`
  round-trips on ocbox and hmbox; a live idle sweep stopped a past-due
  agent. #509 merged but its live row is OWED.

## Post-0.10.0 on `dev` — console start latency (perf-console, 2026-12-09)

- **#585** emitted one content-free start-timing line per start/wake, with
  `scripts/start-latency.mjs` and
  [`start-latency.md`](../development/start-latency.md); **#586** added the
  250 ms transition follow, **#587** wake-on-intent in both consoles,
  **#588** enabled the chart pre-pull with the six live pins; **#589** is the
  status-push design (beyond the one-day gate). PRs #591–#595.
- **Live row, revision 48** (N=5 warm wakes): hmbox request→channel p50
  **11.16 s** (start→running 9.40 s, running→channel 0.97 s); ocbox 12.24 s.
  The cost is the sandbox bring-up (the parallel startup lane measured a
  1.3–7.7 s volume publish per wake), ~2× the M37 gate, not console-side.
  Prepull DaemonSet 1/1 Ready; the cold-image comparison stays OWED (one
  warm node).
- **Browser rows**: no start on open in the classic console or `/next/`,
  gesture wake 48–461 ms to “Starting”, the typed draft survives, an admin
  on another owner's Off agent gets no content tabs and no start; zero
  console errors.
- **PR #595** (`dev` `bda206e24`) moved the chat channel line to the
  connected tick with the hello stamp, so ocbox's phase split is exact; its
  live re-row is OWED until the console image
  `dev-bda206e@sha256:22c0d4b7…` is deployed (owner-run:
  `logs/perf-console/deploy-595.sh`). **#596**: reconciler-only chat starts
  (console crash, no intent) still emit no channel line.

## Open after the phase

- **M29** — owner-run completion rows (#400, #402, #405); the milestone
  stays open.
- **#537** — attribute the MaaS proxy's usage counts to the calling agent;
  the known follow-up, not a release blocker.
- **#571**, **#553**, **#546–#548** — chat/permission and console-next
  follow-ups.
- **M38** (upstream trackers, no execution slot): #393 / OpenShell #6212.

## 0.9.0 — the stable step

- **M27 — Everyone.** A non-developer creates the data-analysis agent from
  its offering file, uploads a file in the chat and receives a report with a
  chart, with no harness, model or key choice and no terminal: the sixth
  harness (`hmbox`, Hermes), Files over the agent's authenticated session
  channel (upload/download/export/import with SHA-256, containment and the
  deployment caps), the My agents home, git-backed save points with a plain
  git remote, exact-username sharing with display names, and the first
  non-coding offering.
- **M29 — Coding orchestra.** Agent home volumes on single-attach storage
  (#401), distributed milestone mode for the skills (#403), the seats'
  model-profile contract (#404), the second independent instance on one
  cluster (#400, offline half), the tool-guard hardening (#492) and the
  serial database integration suites (#487). Live items #400/#402/#405 stay
  **OWED** (owner-run) — not claimed.
- **#488 — the session channel repair.** Node reports a ws write's success
  as `null`; the registry and the session host read `null !== undefined` as a
  failure, so every file send reported false, the routes answered `502`
  while the host had received the frame, and the delivered answer closed the
  channel `4410 unexpected_frame`. Fixed on both sides; a stale host file
  frame is now consumed (never channel-fatal) and the close line names the
  frame type. The rebuild also re-pinned the CentOS Stream 10 base (the old
  digest was garbage collected upstream): session host `0.1.0-28`,
  `ocbox 1.19.3-37`, `hmbox 0.19.0-38`.
- Also in the tree: the offering provisioning race fixes (#456/#457), the
  network-opening actionability fix (#503), the cold-start spike S23.

## M35 — Offerings residuals and cold-start insight (delivered 2026-12-08)

Six items, each a single-issue PR to `dev` (lane B):

- **#457 — the provisioning crash window closes.** The ledger's advisory-locked
  intended id is written before the agent row; a crash between the two resumes
  on the intended id (fenced insert, retry sweep), so a same-key retry no longer
  answers 409 `agent_name_taken` for an orphan it cannot see.
- **#458 — the retry/fencing edges.** A persistent host-write failure keeps the
  setup not-ready with its `hosts` entry (never `ready: true`), a lost holder is
  control flow (nothing recorded on the winner), and both response surfaces are
  sentinel-clean.
- **#455 — credentials link to their connection.** Migration 040 adds
  `agent_credentials.connection_id` (partial unique per agent); the POST accepts
  `connectionId` naming a declared user connection (409
  `credential_connection_taken`, 400 `invalid_connection_link`); the setup
  computation prefers the link with the name convention as the pre-040
  fallback; rotation keeps the link and the credential row shows it.
- **#454 — logical binding names.** Migration 041 stores
  `shared_provider_bindings` (globally unique ref → provider, 1–8 per
  registration, 409 `binding_ref_taken`, one transaction, no backfill);
  provisioning and both setup resolvers match the logical name first and fall
  back to `provider_name` only for a registration with no bindings; an
  unresolved required binding stays 422 `binding_unresolved`.
- **#456 — a refused network opening is actionable.** The setup page lists the
  refused host as a `network-opening` entry with a route to the agent's network
  requests; the console cannot create a gateway draft chunk (no create RPC) and
  a ceiling-blocked host still needs an administrator — both recorded in
  `api.md`.
- **#496 — spike S23.** `docs/project/spikes/S23-cold-start-latency.md` times
  the cold path (ocbox/hmbox first start and wake): the reconciler's 20 s
  post-grace exec is 61–75 % of running → channel, host boot is 0.26–0.50 s, ACP
  initialise 7.0 s; the adopted candidates are filed as #505–#510 and the
  wake → chat-ready budget with them is p50 8 s / worst 12 s. Cold-image rows
  are OWED (no uncached pin).
- **#393 — the policy-advisor API defect is still upstream on 0.1.11**
  (approvals merge a rule with no binary or `any_binary`); re-tested
  2026-12-08 with dated evidence on the issue, kept open as the upstream
  tracker and unmilestoned from M35.

## M27 live gate on the release build

Console `dev-91f3273@sha256:438fb015…` (built from `dev` `91f3273d3`, the
release tree), catalog rows PUT and audited. Report:
[`docs/development/m27-gate.md`](../development/m27-gate.md) and
`logs/m34/gate-report.md`.

| Row | Verdict |
| --- | --- |
| 0 image + deploy | PASS |
| 1 egress preflight | PASS |
| 2 non-developer create | PASS |
| 3 chat + tool + approval | PASS (deviation: the harness offers no session-allow option) |
| 4 files | PASS (576 B + 25 MiB, attachment download, caps, audit) |
| 5 sleep and wake | wake PASS; idle leg OWED (`idleStopMinutes: 120`) |
| 6 save points | OWED — push `502 {"code":"network"}` (policy gap, #514); other sub-checks PASS |
| 7 My agents home | PASS |
| 8 no terminal | PASS |
| 9 coding harnesses | PASS 4/5; ompbox OWED (namespace PVC 34/34) |
| 10 username sharing | PASS |

M33 row 9 (old-way agent start and channel acceptance): **PASS** — the old-way skills-free agent starts and the channel accepts it with zero install frames; #371 and the M33 milestone close on it.

## Live state (`aj-dev`)

- Console `quay.io/rh-aiservices-bu/agents-jukebox:dev-91f3273@sha256:438fb015…`
  deployed with `kubectl set image`; the Helm release's `console.image`
  still names the M27 tag — converging it is the owner's step.
- `GET /api/harnesses`: six rows; `ocbox` `1.19.3-37@sha256:9340b337…`,
  `hmbox` `0.19.0-38@sha256:de70c3c2…` (base `stream10-37/38@sha256:f8e1dadd…`).
- Gateway **OpenShell 0.1.11**; egress preflight PASS (`CONNECTED`,
  `POLICY_LOCAL`, out-of-policy denied, 0 `panicked`) — `logs/m34/gate/1/`.
- `org-model-default` registered; the offering source works without a token
  (public repository); `console.launchProviders.hmbox` is `""`;
  `storageQuota.persistentVolumeClaims` 34 (in use ~27).
- PVC/CPU stay the operational limit: five simultaneous harness terminals
  can exceed the quota (stop idle gate agents before row 9).

## Debt / OWED

- **#423** — a sandbox browser cannot resolve the console Route (the console
  host rule is endpoint-scoped to the session-host binary; general DNS is
  not intercepted). Finding posted; gateway/product decision, OWED.
- **#514** — a save-point push answers `502 {"code":"network"}`: the
  bundled policy opens `curl`/`hermes` for the remote host and denies `git`;
  filed from M27 gate row 6.
- **#400/#402/#405** — the M29 live items (owner): #400 stable deploy,
  #402 the GitHub App, #405 the second-instance bring-up; the M26/M27 rows
  that depend on them.
- **M28 28.2** (#271 + #444) is delivered on `dev` — `replicaCount: 2` is
  supported; the live two-replica rows are owner-run
  (`logs/m28/runbook-two-replica.md`).

## Next

**M28 — Scale out** continues: 28.1 the harness chat adapters (cxbox wire
record, then ccbox/qcbox/ompbox), 28.3 usage metering, 28.5 the Telegram
spike (S24) and 28.6 the 0.10.0 stable step; 28.2 more than one replica is
delivered (#271+#444, PRs #521/#523) with its live rows owner-run. #445
(the chat drawer title) and #424 (the cxbox MaaS profile) are fixed on
`dev` for 0.9.1. Phase 5 plan: [`plans/phase-5.md`](plans/phase-5.md).
