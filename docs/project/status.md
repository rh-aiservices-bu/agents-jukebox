# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-12-09 evening (**28.1 is closed: all six harnesses declare
chat**; M36/S25 closed). `main` carries tag **`v0.9.0`**; `dev` =
`b9e8934a0`. M28 now holds only **#391** (0.10.0, lane B) and #537
(28.3 follow-up, not a release blocker).

## Now — 28.1 closed; the harness carriers rebuilt on session host 0.1.0-33

- **28.1 — the four chat adapters are closed.** cxbox (#384), qcbox (#386),
  ccbox (#385, PR #569) and ompbox (#387, PR #572) all declare chat; the
  shipped catalog's six rows all declare chat (`interfaces` includes `chat`,
  a `sessionCommand`, `sessionResume: true`).
  - ccbox: the adapter's Agent SDK child is pinned to the image CLI
    (`CLAUDE_CODE_EXECUTABLE=/usr/local/bin/claude`) — the SDK's bundled
    `cli.js` stalled under the MaaS proxy while the CLI answered. Live rows
    PASS (approve/deny/cancel/resume/stop-wake). A denied permission ends the
    turn as a console error: follow-up **#571**.
  - ompbox: the earlier model-id blocker cleared — the MaaS proxy now serves
    publisher-form ids, so omp's discovered `aiand` catalog resolves the
    deployment model. Live rows PASS (file writes are ungated by omp's own
    client-`fs` design; shell/delete gate).
- **Session host 0.1.0-33** (PR #570) is the first carrier of #566's
  ended-turn permission guard. Its live row is **OWED**: no shipped harness
  can leave a permission open past its own turn end, so the guard was not
  reproduced from the UI (the fake-ACP scenario covers it).
- **ocbox `1.19.3-50` and hmbox `0.19.0-53`** rebuilt on the new host (PR
  #573) and audited into the live catalog. Smoke: ocbox terminal + chat PASS
  (2.79 s); hmbox terminal PASS; **hmbox chat BLOCKED** on the live
  deployment — `LAUNCH_PROVIDER_HMBOX=''` (the M27 workaround) means a plain
  hmbox agent gets no `OPENAI_API_KEY`, and the wrapper exits 78
  (`acp_initialize_failed`). Re-enable the platform provider (owner-run Helm
  re-render) and re-run that row.

## Then — M34 and M37 closed

- **M34 — closed** (milestone 38, 7/7). #514 fixed the save-point push
  egress: git's HTTPS helper (`git-remote-http`, matched by its resolved real
  path) was missing from the composed rule, so the push was denied; one rule
  for the remote's own host/port now carries `MEMORY_PUSH_BINARIES` (source
  `memory-remote`, admin-ceiling gated, live-applied on `PUT /memory-remote`).
  Live proof: OCSF `ALLOWED /usr/libexec/git-core/git-remote-http ->
  github.com:443` and GitHub answers authentication (bogus token). **M27 gate
  row 6 stays PARTIAL:** the write sub-check is OWED on a real PAT; do not
  read it as a full PASS. #423 decided not-planned: sandbox DNS maps every
  name but the proxy denies by host+binary, and the console Route's platform
  rule stays session-host-only (widening it would expose the channel bearer
  under endpoint-scoped substitution); browser rows run on the workstation.
- **M37 — cold start and idle sweep: gate PASSED** (rows A–D; report:
  [`docs/development/m37-gate.md`](../development/m37-gate.md)). Wake → chat
  ready p50 5.93 s (budget 12 s) with `host_start='image'` and zero
  `session host ensure` execs (#505); `lifecycle started` 15 ms after the
  session create — S23's 7.03 s ACP init is gone (#506); `/term` echo
  round-trips on ocbox and hmbox; a live idle sweep stopped the past-due
  agent with `stopped 1` and the row reached `off`/`idle` (#510). #509
  (pre-pull DaemonSet) is the one **OWED** row — no fresh node on `aj-dev`
  to measure cold pulls; the DaemonSet merged as PR #540 and the issue is
  closed with the cold row recorded as OWED, not passed.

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
