# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-27 (M18 merged). **0.5.0 is the released version**
(`main` @ `cac6ae0a`, tag `v0.5.0`); the version surfaces stay there until
M20. `dev` @ `23afa52a` (= `origin/dev`, the M18 merge).
**M18 — Console UX correctness** (milestone #21) is **merged into `dev`**
— [PR #276](https://github.com/rh-aiservices-bu/agents-jukebox/pull/276)
→ `23afa52a`. The merge carries the nine issue squashes plus the docs
sync, the commit-count fix, a one-line `turbo.json` format fix, the drift
corrections and the ADR-012/ADR-013 amendments (14 commits on the
branch); all ten issues are closed and milestone #21 is closed 10/10.
**M17** is merged into `dev` (`afc138a2`) and its milestone is closed
(8/8); **M16** is merged (`5fdc183b`) and unreleased. The M16, M17 and
M18 live rows are the 0.6.0 release gate, #268 — the M18 rows are posted
on #268 (comment, 2026-11-27).

## M18 — merged into dev (2026-11-27)

| Issue | Delivered | Commit |
|---|---|---|
| #260 | Terminal palette from PF tokens: `lib/theme.ts` resolves an xterm `ITheme` from the bundled token chains for the applied `pf-v6-theme-dark` class and carries the applied theme through `ThemeContext` (`App` mounts the provider; `useTheme` stays the only state owner), applied in a layout effect before a child reads tokens. A flip rewrites `term.options.theme` in place — the emulator, its scrollback and the socket are never recreated. The M17 "Terminal colors are dark-only" copy is gone | `05dbe794` |
| #262 | Presence: the collector no longer re-reads the catalog `defaultCommand` per sweep (the `getHarnessCommand` dep and the `index.ts` `effectiveHarnessArgv` wiring are gone), so an unusable stored value falls back with exactly one warning per `/term` bootstrap; the never-matching `harness_panes` pane-command counter is retired (`shell_panes` and the byte/pane counts stay). ADR-010 dated amendment plus `api.md`/`overview.md` corrections | `cb28343d` |
| #106 | UI shell lows, test-only: guards pin that the `auth_error` strip is skipped for a `//`-leading pathname (`history.replaceState` would throw a SecurityError) and that logout never redirects for a non-http(s) `endSessionUrl` (`javascript:`, `ftp:`, `http://`); the PF 6.6.1 collapsed-`Drawer` `inert` React warning is recorded in `lessons.md` as upstream noise and is not filtered. No product change | `e98a4fcc` |
| #159 | `Terminal` clears a `reconnecting` banner on the first output frame of the current socket generation, through a functional `setStatus` that can never overwrite a newer exit/closed/error state; the retry budget still resets only on the 15 s `RECONNECT_STABLE_MS` window, so a redraw proves usability, never stability | `3695f2ee` |
| #187 | The agent page reconciles its loaded detail with the polling store instead of only painting live status over it: once the list has loaded clean, an id absent from it (deleted, unshared, or beyond the #183 cap) or a drifted `name`/`role` earns exactly one detail re-read, keyed on derived primitives (one request per store transition, not per poll). A 404 lands on "Agent not found", a 200 on the missing-id path writes nothing while the name/role drift path applies the fresh detail, and a transient list error or failed probe never blanks a usable page | `7bfc352f` |
| #137 | Agents UI lows: a *clean* sharing draft follows the server's share list when it changes content elsewhere (renames keep an unsaved draft; no conflict dialog) so Save cannot overwrite another writer's change; deleting the last agent moves focus to the empty state's Create button instead of `<body>`; the delete modal focuses Cancel, not PatternFly's Close; `renderWithProviders` answers `/api/health` itself (new `{ health: 'failed' }` option) and sends every other path to the `fetch` mock installed before render, else a `route_not_found` 404, so tests using `renderWithProviders` make no network attempt. #274 filed for a pre-existing `AgentSharedProvidersSection.test.tsx` ECONNREFUSED stderr (that file does not use the wrapper) | `52729b3e` |
| #263 | The two committed-then-502 routes now audit after the commit: `PUT /api/agents/:id/config` emits `agent.config` with `outcome: 'live-apply-failed'` and the committed host count after the compensating bump, before the 502; `runtime.recreate` takes an `onCommitted(generation)` signal (after the `bumped === undefined` check, before `createSandbox`) and the route emits `agent.recreate` with `outcome: 'create-failed'` and the generation only when the bump committed. ADR-015 amendment; vocabulary 25 and coverage 27 (25 + 2 exemptions) unchanged | `21fc8b12` |
| #267 | Docs/repository hygiene: Phase 4 defined in `overall-plan.md`; a root `README.md`; Dependabot for the pnpm workspace (GitHub Packages registry entry), GitHub Actions and the Dockerfile; `infra/dev-install/lib/chart-lint.test.sh` (tagged lint + render, plus the bare-chart negative proofs) rides the existing dev-install test loop; `turbo.json` `dev.passThroughEnv` passes `DATABASE_*`, `AUTH_*`, `OPENSHELL_*`, `PORT`, `LOG_LEVEL` and `VITE_*`, with CONTRIBUTING and the agent profile updated — the code half of #103; its host-run confirmation is owner action 3. Measured on Helm 4.2.2 | `f97d310b` |
| #212 | The gateway's L4-only credentialed refusal now answers `502 credential_rule_l4_only` with a fixed remedy sentence (never the gateway text) on the create legs only (`mapCreateError`, not the shared `mapError`), with the SPA `mapLifecycleError` branch so Start and Restart show the copy instead of "Unexpected error"; `deployment.md` documents the gateway-side prerequisite, the SDK-0.1.5 provenance and the profile-vs-composed-rule distinction, `api.md` the code on start/recreate/attach. The both-substring match degrades to the generic 502 on a reword | `cf23a429` |

### Gate and evidence

- **Post-merge CI on PR #276** (run
  [46059792905](https://github.com/rh-aiservices-bu/agents-jukebox/actions/runs/46059792905)):
  Quality pass; Test pass with `postgres:16` healthy — shared **107**,
  frontend **649** (42 files), backend **2104 passed in 69 files, none
  skipped** (1952 in-container + all 152 DB-gated cases). The merge
  commit's `dev` push run 46061743757 is green.
- Integrated gate on `cf23a429` (log `logs/gate-212.log`): backend
  typecheck + **56 files / 1952 passed**, **152 DB-gated skips** (2104);
  frontend typecheck + **42 files / 649 passed**. `packages/shared` is
  unchanged by #212: 107 tests (log `logs/gate-m18-head2.log`).
- Earlier full gate on `f97d310b`: shared 107, frontend 645, backend 1942
  passed + the same 152 skips (`logs/gate-m18-head2.log`).
- Repo-wide checks across the milestone: markdownlint 66 files 0 issues
  (after #267), biome 280 files clean (before #267, which changed no
  JS/TS source file), shellcheck clean, `chart-lint.test.sh` 2 ok / 0
  fail (both negative proofs reproduced: a broken template and a bogus
  default tag each exit 1), `turbo run dev --dry=json` lists all six
  passThroughEnv patterns, `git diff --check` clean.
- This docs commit re-ran markdownlint (66 files, 0 issues) and the
  relative-link sweep over the changed docs; both pass.
- Every M18 issue passed independent acceptance (ACCEPTED). Review seats:
  #212 ran four (conformance, quality, security, boundary — 0 high/0
  medium, lows triaged); #263 ran conformance + security; #260, #262,
  #159, #187, #137 and #267 one reviewer each, with a fix round where
  findings existed (#137 round 1 had 1 medium/1 low, fixed; round 2
  PASS). Evidence: `.omp/reports/{review,accept}-*.md`, notes
  `.omp/plans/m18-notes.md`.
- Browser both-theme merge gate for #260, PASS
  (`.omp/reports/verify-260-browser.md`, built SPA on a scratchpad mock):
  the inline xterm background is `#ffffff` light / `#292929` dark and the
  row foreground `#151515` / `#ffffff` — exact PF token values; the
  masthead toggle flips the palette in place (no reload, scrollback and
  socket alive, toggle back returns); no "dark-only" copy; console clean
  except the expected `/term`-mint 404 (the mock has no socket; the
  deployed socket/deep-link half is a #268 row below).
- Browser focus rows for #137, PASS (`.omp/reports/verify-137-browser.md`,
  same built-SPA + scratchpad-mock method): the delete modal's initial
  focus is `Cancel` (not PatternFly's Close), focus lands on the header
  Create after deleting down to one agent and on the empty state's Create
  after the last delete, both themes render, and the console stayed clean
  (no log entries, exceptions or `/term` 404s). The sharing re-seed is
  unit-covered; #137 has no deployed row.
- Live L4-only baseline repro for #212, PASS (2026-11-27, `aj-dev`
  deployed pre-#212 console, gateway 0.1.5, port-forward
  `svc/openshell 18080`, CLI 0.1.5 checksum-verified, OIDC device login as
  `console-user`): registered the gateway's `github` provider as the
  shared provider `github-l4-repro` (hosts `["github.com"]`, env var
  `GIT_TOKEN`, name only), created ccbox agent `l4-repro-m18`, attached,
  then `POST /api/agents/:id/start` → **502 `agent_runtime_failed` in
  160 ms** with the backend log carrying the gateway's
  `credentialed endpoint 'github.com:443' … uses L4-only` text. The
  console-side classifier's two substrings match the real message, so
  **#212's owner-decided live merge gate is satisfied**: the gateway's
  L4-only refusal and its exact text were reproduced against the deployed
  pre-#212 console (bare 502; evidence quoted in
  `.omp/plans/m18-notes.md`). Only the delivered
  `502 credential_rule_l4_only` body + Start/Restart toasts need a deploy
  — the deploy-only #268 row below; the owner confirmed that reading at
  the merge (2026-11-27).

### M18 residuals and deferred verification

- #159 (accepted residual, display-only): no direct test that a live
  socket's `exit`/`error` status survives an output frame; both
  stale-output probes stop at the generation guard, so a regression that
  replaced the functional `setStatus` with a nulling one would not fail a
  test. The retry budget is unchanged and well covered.
- #187: the two review lows are non-blocking and test-only (a dropped
  `listGets` helper whose replacement signal is equivalent; the derived
  primitives' placement).
- #137: the sharing-draft re-seed is unit-covered — no UI path at this
  HEAD hands a *clean* draft a changed share list (`AgentPage` sets
  `shares` only via `onSaved`) — and the browser focus rows PASS (gate
  list above); #137 has no deployed row, so no #268 entry. #274 is a
  pre-existing stderr leak, not a suite failure.
- #262: `harness_panes` is retired without a replacement; a future
  pane-command annotation needs a positive discriminator (every agent
  pane reports `bash`).
- #267: Helm in-container is 4.2.2; the test's Helm 3 claims are reasoned
  from documented behavior, not measured. Dependabot needs the
  owner-set registry secret and a post-merge PR observation; `pnpm dev`
  is a host row.
- #212: the Decision's live merge gate is satisfied — the gateway's
  L4-only refusal and its exact text were reproduced on `aj-dev` against
  the deployed pre-#212 console (2026-11-27, bare `502
  agent_runtime_failed`; the gateway's
  `[rpc] … uses L4-only … allow_uninspected_credentials` line is quoted in
  `.omp/plans/m18-notes.md`), and the owner confirmed that reading at
  the merge (2026-11-27). The delivered `502 credential_rule_l4_only` body + Start/Restart
  toasts need a deploy: deploy-only #268 row. The operator-facing
  gateway-policy surface stays a follow-up, not M18.
- #106: no product change; its confirmation gate (one `inert` console
  line) passed. #260: mock browser gate PASS (tokens/flip, no socket); the
  deployed socket/deep-link row is in the #268 list.

### M18 live rows — posted on #268 (comment, 2026-11-27)

Deploy-only rows listed on #268 that need the milestone image and, for
some, a second principal:

1. #260 — a real agent terminal (not the mock) in both themes: output
   present, flip light→dark→light with the palette following and **no
   buffer loss or emulator recreation**, and a dark-mode deep link that
   shows the dark palette immediately (no wrong-palette flash). The mock
   both-theme flip already passed; this is the socket/deep-link half.
2. #159 — an abnormal drop: the reconnecting banner clears on the first
   output frame of the new socket while the retry budget still spends.
3. #187 — a second principal deletes the agent or revokes the share while
   the page is open: exactly one detail re-read, then "Agent not found".
4. #262 — no per-sweep `defaultCommand` warning and no `harness_panes`
   field in the presence logs; a rejected stored value warns once per
   fresh `/term` bootstrap.
5. #263 — a real committed-then-502: `agent.config` with
   `outcome: 'live-apply-failed'` and the host count, `agent.recreate`
   with `outcome: 'create-failed'` and the generation; a refused
   mutation emits nothing.
6. #212 — the delivered body on a deployed milestone image:
   `502 credential_rule_l4_only` with its fixed sentence, the
   Start/Restart toast copy, and detach → start succeeds. The Decision's
   live refusal gate is satisfied (repro above); only the delivered body
   needs the deploy.
7. The M17 rows (#194's audit line and `updatedBy`, #198's
   `defaultCommand` in a fresh terminal, #199's delete-and-recreate,
   #186's no-op Save and surviving draft, #189's quota toast and running
   count) and the M16 rows (#196 R1–R7, #101's two-replica quiescent
   row, #107's pod/env rows, #100's R1–R7 with **R7a** binding — if the
   port-forward no longer reaches the database, the five operator-route
   surfaces flip to the blocked variant, `deployment.md` § Ingress
   NetworkPolicy).

Not #268 rows: #137 (its browser focus rows and sharing re-seed are
mock/unit checks), #106 (test-only) and #267 (the host-run `pnpm dev`
row and the Dependabot observation) — none changes a deployed-image
behaviour.

## M17 history — merged and closed

**PR #264 → `afc138a2`** (head `90985fcf`) merged the milestone branch,
and milestone #20 closed 8/8: #194, #190, #199, #198, #186, #189, #197
and #156, plus the docs sync, the drift corrections, the #156 record, a
`dev` merge and the 2026-11-27 plan sync; the branch is deleted. M16's
merge is `5fdc183b`.

| Issue | Delivered | Commit |
|---|---|---|
| #194 | Structured audit trail (ADR-015): one `audit` line per committed unsafe `/api` mutation — 25 events, 2 documented exemptions (`/api/auth/logout`, `/term` ticket mint; the two committed-then-502 routes' failure lines landed in M18, #263); the gate binds `{ actor, actorName, admin }` on both `request.log` and `reply.log` after `authenticate`; `harnesses.updated_by` (migration `017`, additive/nullable/no backfill) exposed as `updatedBy` on the admin list and shown on the catalog card; a route↔event coverage test over a full enumeration app (27 = 25 + 2) | `50f243f9` |
| #190 | `deployment.md` storage sizing: the `agentVolumes.size` row now states the per-harness catalog `volume_size` override (new agents and kept volumes; a live volume keeps its size) and the `storageQuota.requestsStorage` formula uses the per-harness effective size; the stale `#90` note is gone | `7bc7f943` |
| #199 | Harness catalog create/delete in the UI: one modal gains a create mode over the missing keys of the fixed five (POST `CreateHarnessRequest`), per-row delete with a warning confirm and the verbatim `harness_in_use` refusal (dialog stays open), corrected empty-state copy, titled card. No new endpoint | `ec72b9c9` |
| #198 | The catalog `defaultCommand` reaches `/term`: a fresh tmux session's argv is the row's non-empty value when it passes the read-path re-assertion (≤16 words, `/^[a-z]+$/`, ≤64 chars/word, `argv[0]` neither a login-shell word nor a bash reserved word / shadowing builtin), else the compiled `HARNESS_CLI` word; words travel as separate argv, never a shell string; a store error keeps the `internal` close. Corrected 2026-11-27 by #262: the presence tier never reads `default_command`, and the never-matching `harness_panes` annotation is removed | `b1bc7ece` |
| #186 | Global network policy form: the allowlist draft survives the open/allowlist toggle (the PUT still sends `[]` in open mode), Save is dirty-gated with a Reset and an "Unsaved changes" marker, the first save over a `source: 'env'` deployment default asks for confirmation, the host cap imports `GLOBAL_NETWORK_HOSTS_MAX` (513th refused in the chip input), fixed 400 copy, title is a heading. No backend change | `20bdf82b` |
| #189 | Admin/quota UI lows: a failed quota save keeps the typed draft with fixed copy; Save disabled while saving; `mapHarnessFormError` routes harness `invalid_*` codes to their fields for both modal modes (unknown/`harness_exists` → a fixed form sentence); Agents shows `X of Y agents · R of N running`, disables Create at the cap (0 = no bound) with a keyboard-reachable tooltip, refetches quotas every 30 s (hidden-tab skip) and after lifecycle transitions; `Stack hasGutter`; quota card title is a heading with `aria-describedby` inputs; terminal geometry as PF utilities + one class; helper texts name the new-agent / next-fresh-session semantics; the terminal is documented dark-only at M17 (that copy is gone with #260's theming) | `77d1a039` |
| #197 | Invariant 5 amended to the enforced rule: one catalog entry per harness key, always `<registry>/<repo>:<tag>@sha256:<digest>`; two keys may share an image; never bundle harnesses; the registry is an administrator's choice (private mirror legitimate); shipped defaults are the five `quay.io/guimou/<box>` seeds; a catalog image change is security-relevant and audited. ADR-010 amendment, `overview.md`, the domain-rules skill §5 and CHANGELOG in lock-step | `0be9e055` |
| #156 | Operator CLI runbook read path **PASS** (2026-11-26, `aj-dev`, gateway 0.1.5): CA from the `openshell-client-tls` Secret in the per-gateway `mtls/` dir verifies a port-forward with no TLS override — `status` connected/authenticated (OIDC), `whoami` = `console-user`, the paged `sandbox list` projection (2 rows, workspace `default`) and one exact-name `sandbox get` (`kind: agent`) both pass; removing `mtls/` fails with `invalid peer certificate: UnknownIssuer`. `lessons.md` corrected + one verified-fact bullet. No product code | — |

M17's gate on the integrated head (`77d1a039`): typecheck 3/3; shared
107, frontend 615, backend 1928 passed + 152 DB-gated skips; markdownlint
on the changed docs, the relative-link sweep and `git diff --check`
clean. The merge's CI run
[46018336377](https://github.com/rh-aiservices-bu/agents-jukebox/actions/runs/46018336377)
was green on `postgres:16` — backend **2080 tests in 69 files, none
skipped**, `db-migrate.integration` (017 apply + idempotent re-run),
`harness-store.integration` and `pnpm dedupe --check` included; the
docs-only commit ran in
[46020191941](https://github.com/rh-aiservices-bu/agents-jukebox/actions/runs/46020191941)
and the post-merge `dev` push (46021037382) was green. #156's device
login was driven in omp's Chromium as `console-user` (the owner could not
run the container-side script) — a recorded deviation, never a
client-credentials shortcut. #267 item 1 (the plan sync) landed in the
same PR.

## M16 history — merged, unreleased

PR #258 → `5fdc183b`, milestone #19 closed 5/5: full-path group claims
(#196), PostgreSQL `/term` tickets (#101), the auth-hardening lows
(#105), the external-PostgreSQL CA bundle (#107) and the default-on
database NetworkPolicy (#100). M16's deploy order stands: image →
`install.sh realm` → session-secret rotation → `install.sh console`.
The 2026-10-27 decision keeps #156's legacy-sandbox remedy CLI-only: no
admin surface for foreign sandboxes.

## Next

**M18 is merged** (PR #276 → `23afa52a`); milestone #21 is closed
10/10. Next, in order:

1. **M19-a — OpenShell 0.1.10 & policy** (#22): the upgrade from 0.1.5 to
   0.1.10 first — chart, CLI, SDK (#265) — then the approve-path fix
   (#249: accept an `enforcement: UNSPECIFIED` draft only for a plain
   host:port after one live probe on 0.1.10; the `EditDraftChunk` path
   stays the fallback), the policy advisor (#112), the dead requestId
   fallback (#144), the admission ceiling (#145), the 8.4 lows (#148),
   the ops CLI templates check (#126), the helper dedup (#185) and #255.
2. **M19-b — Harnesses** (#23): the translating proxy (#230) first,
   without waiting for the upstream MaaS fix (#227); then exposed web-UI
   services through the console reverse proxy per the S12 verdict (#113)
   and the harness-image defects (#117, #119, #125, #229).
3. **M19-c — Hardening** (#24): #99, #133, #134, #208, #209, #251, #253,
   #256 and the security headers (#266).
4. **M20 — Release 0.6.0** (#18): the #268 live gate (M16/M17/M18), the
   #269 `main` → `dev` back-merge with the CHANGELOG repaired (unblocked
   since #264 landed), then the #270 checklist — version surfaces,
   `dev → main` PR, tag, release image.

Both #112 and #113 ship in 0.6.0.

## Open debt and residuals

- **M19-a:** #249 (the approve path refuses gateway-drafted
  `UNSPECIFIED` chunks until the 0.1.10 probe; owner decision
  2026-11-27), #265 (the upgrade itself), #255 (the confidential
  console client's Basic auth with a reserved-character secret is
  unit-covered but never exercised against a live RHBK).
- **M19-b:** #227/#229 wait on upstream; #230 is built as the fallback.
- **M19-c:** #251 (`GET /api/kept-volumes` is unbounded, unlike the admin
  list and `GET /api/agents`), #253 (the chart cannot reject an
  out-of-range `maxKeptVolumesPerUser` at render time; the backend
  crash-loops), #256 (the console Role still grants PVC verbs on every
  PVC, the PostgreSQL data volume included), #266 (no CSP, HSTS,
  Referrer-Policy or anti-framing headers yet), plus the rest of the
  milestone list above.
- **M20:** #268 (the live gate), #269 (back-merge + CHANGELOG repair),
  #270 (release checklist).
- **Unmilestoned:** #271 tracks running more than one replica — #179's
  in-process locks, the revocation registry and the per-pod socket caps
  keep `replicaCount: 1` (the ticket store is no longer a reason);
  #274 is the pre-existing frontend test stderr leak; #275 tracks the two
  remaining committed-then-500 shapes that can lose their audit line
  (`PUT /api/agents/:id/shared-providers`'s unguarded version bump before
  the audit; the config PUT's post-commit read on its 200 path) — bugs
  under the ADR-015 rule, not sanctioned exceptions.
- **ADR amendments ratified and written (2026-11-27):** ADR-012's #212
  amendment (create-legs-only classification on both gateway message
  clauses, fixed console copy, gateway text log-only, no escape hatch and
  no pre-flight, the operator remedy in `deployment.md`) and ADR-013's
  theme amendment (`useTheme()` in `App` as the only state owner,
  `ThemeContext`'s deliberate non-throwing `'light'` default,
  `readTerminalTheme()` at flip time, in-place `term.options.theme`). The
  composer-approval/operator policy surface remains a follow-up.
- **Accepted M17 residuals:** the audit trail is log lines, not a table
  (no UI history; reading means the log pipeline, and `LOG_LEVEL` above
  `info` silently disables it); `actorName` is the session username
  snapshot, never an id-token re-read; a `defaultCommand` row that
  becomes unusable falls back (one warning per bootstrap, and the
  presence tier never reads it — #262) and is never rewritten; the
  harness form keeps the backend's bound copy for field-level codes and
  fixed sentences everywhere else.
- **Accepted M16 residuals:** forward-only migration `015` with the
  prefix-only CHECK, smaller `session_too_large` headroom, the
  ticket-mint-body rate-limit bypass, and `NODE_EXTRA_CA_CERTS` being
  process-global.
- Also closed by the 2026-11-27 project audit: #188 (the same
  `Administration.test.tsx` race #207 fixed) and #160 (the ccbox startup
  `ECONNREFUSED` no longer reproduces; see #227). PR #33 was closed; its
  S10 spike landed as PR #272.

## Verification debt

- The 152 DB-gated tests (13 `describeWithDatabase` suites) skip
  in-container; CI's `postgres:16` job is their evidence (M17:
  46018336377; the M18 PR run will be M18's).
- `pnpm dedupe --check` cannot authenticate in-container
  (`ERR_PNPM_FETCH_401` for `@nvidia/openshell-sdk`); CI's
  registry-token run is the evidence.
- M18 browser coverage: #260's mock both-theme gate (PASS) and #137's
  focus rows (PASS, `.omp/reports/verify-137-browser.md`). #159 and #187
  are component/route-tested; their deployed rows are in the #268 list
  above, as is #212's delivered body. #137 has no deployed row.
- `pnpm dev`'s `passThroughEnv` is host-only; the container guard is
  `turbo run dev --dry=json` (verified: the six patterns expand with the
  variables exported). The host run itself is owner action 2.
- Helm in-container is 4.2.2; the chart-lint test's Helm 3 claims are
  reasoned from documented behavior, not measured.
- The M17 UI was verified against a scratchpad mock, not `aj-dev`; the
  M17 live rows listed under #268 remain.

## Owner actions

Done at the merge (2026-11-27): the push/PR grant, the merge (PR #276 →
`23afa52a`), the `aj-dev` repro cleanup (agent `l4-repro-m18` and the
`github-l4-repro` registration deleted; the gateway `github` provider is
untouched), and the #212 merge-gate reading confirmed with the delivered
body left as the deploy-only #268 row.

1. Add `GH_PACKAGES_TOKEN` to the **Dependabot** secret store (Actions
   secrets are invisible to Dependabot) and observe the first Dependabot
   PR after merge.
2. Run the host `pnpm dev` row with the documented env (#103): the
   container cannot exercise `passThroughEnv`.
3. After the 0.6.0 deploy: the #268 live rows for M16, M17 and M18, with
   M16's deploy order above and #100's R7a binding.
