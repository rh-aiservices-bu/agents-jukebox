# Status — agents-jukebox

One-page answer to "where are we now?". Rewritten constantly; disposable.
History lives in git and `CHANGELOG.md`; durable facts in
[`lessons.md`](lessons.md).

Updated: 2026-11-30 (**M19-c issue work complete on the milestone
branch; PR pending**). **0.5.0 is the released version** (`main` @
`cac6ae0a`, tag `v0.5.0`); the version surfaces stay there until M20.
`dev` @ `5c9ca4e3` (= `origin/dev`). M19-a — OpenShell 0.1.10 & policy
(milestone #22; [PR #284](https://github.com/rh-aiservices-bu/agents-jukebox/pull/284)
→ `30de8d2b`) and M19-b — Harnesses (milestone #23; #230 via
[PR #310](https://github.com/rh-aiservices-bu/agents-jukebox/pull/310))
are merged. **M19-c — Hardening (milestone #24)** has #253/#300 in
`dev` ([PR #307](https://github.com/rh-aiservices-bu/agents-jukebox/pull/307)
→ `5aadafd4`) and the remaining nine issue squashes ready on the local
`milestone/m19c-hardening` (`ac65f541`); the PR into `dev` awaits the
owner's grant. The **#295** egress blocker (0.1.10 network-broker panic
on the 5.14 node kernel) still gates issues #283, #249 and #112; the
upstream fix
([ai-openshell/openshell#6076](https://github.com/ai-openshell/openshell/pull/6076))
is expected in a release around 2026-12-02.

## M19-b — merged into dev (2026-11-30)

| Issue | Delivered | Commit |
|---|---|---|
| #230 | The opt-in **MaaS Anthropic translating proxy**: backend `maas-proxy` config/server/transform with `MAAS_PROXY_*` fail-loud ranges, the chart `maasProxy.*` block (Deployment/Service/Route, off by default), dev-install `MAAS_PROXY_*` keys and one `step_console` hunk, an `ops.sh profile_bundle ccbox` branch; #230 sprite columns stay honest: the proxy is a console-owned workload, not a sandbox | `5c9ca4e3` (PR #310) |

Milestone #23 is **not finished**. A second M19-b run has four local
branches, **not pushed** (owner grant pending): #302 relayed ccbox path
(`04973f28`, `/maas/v1/**` with the proxy on, `/v1/**` otherwise), #229
heuristic done/error (`c1f05179`), #119 codex `sandbox_mode`
(`ade90b43`) — unit evidence only; #227's proxy verified against a
vLLM-shape stub; #125 closed by investigation (codex 0.172 dropped
`wire_api="chat"`; a `/v1/responses` translator in the proxy is the
remaining path); #117 is image-side (`PI_NATIVES_DIR`). Every live row
stays gated on #295 or an owner deploy; #113 stays open. #308 (the
`maasProxy` schema block) was moved to M19-c.

## M19-c — Hardening (milestone branch ready, 2026-11-30)

- **In `dev` since #307:** #253 (`values.schema.json` for `agentLimits`)
  and #300 (stale console Secret verify guard; its live row passed on
  `aj-dev` — flag-on, fail-closed before the realm held the web client,
  a stale canary refused, the heal returned verify 0; left flag-on).
- **On `milestone/m19c-hardening` (local, nine accepted squashes):**
  - #308 — the `maasProxy` values schema (draft-07, fail-loud ranges,
    render-test cases; no template change).
  - #256 — a chart-shipped `ValidatingAdmissionPolicy`: the console
    ServiceAccount may create/patch/delete only `agent-<uuid>` PVCs
    carrying `agents-jukebox.io/agent`; the PostgreSQL and gateway PVCs
    are out of reach; `get` stays namespace-wide by design; the
    deployment.md read-back runbook covers a broken policy.
  - #266 — console security headers (CSP with `frame-ancestors 'none'`,
    `Referrer-Policy: no-referrer`, `nosniff`, `X-Frame-Options: DENY`)
    on every response, plus the Route HSTS annotation
    `max-age=31536000` (no includeSubDomains/preload); no dependency.
  - #251 — the owner kept-volume list is bounded (`?limit`, exact
    `truncated`, store `LIMIT`).
  - #209 — the shared-registry listings are hard-capped at 100 rows
    (the any-session `GET /api/shared-volumes` included).
  - #208 — the platform-profile listing is a 30 s single-flight cache;
    registration stays live and drops it.
  - #133 — the three owner mutations are scoped by the row owner in the
    write itself (defense in depth; 404/403 unchanged).
  - #134 — `getAgentWithShares` is one query (same shape/order; no
    constant-time claim).
  - #99 — M7 leftovers: any-depth secret families in `.dockerignore`,
    digest-pinned node/postgres, `STATIC_DIR` in `BackendConfig` +
    `path.resolve`, the chart `DATABASE_URL` identifier guard (default
    byte-identical), migrate rollback coverage, the gateway client
    secret trimmed, and the docs (invariant 6's sandbox scope clarified).
- **Verification:** the chart lib loop 17/17, backend/frontend/shared
  typecheck clean, targeted suites green; the DB suites skip in-container
  (CI `postgres:16` is their evidence); the live rows (CSP browser both
  themes, #256 impersonated dry-run, #266 HSTS at the router) are
  owner/deploy-run.
- **#285:** the operator-CLI device-grant live row passed on `aj-dev`
  (flag-on, OIDC via the public console client); the closure decision and
  the flag-off revert row stay with the owner.
- **Blocked:** #283, #249 and #112 on #295 / the advisor-surface defect;
  do not describe them as delivered.
- **Drift check:** three doc findings (offboarding anchors, the #208
  cache note, the #308 milestone tag), fixed.

## M19-a — merged into dev (2026-11-28/29)

| Issue | Delivered | Commit |
|---|---|---|
| #265 | The stack moved from OpenShell 0.1.5 to **0.1.10**: chart `openshell-0.1.10` at `oci://quay.io/ai-openshell/charts/openshell` pinned by the tgz sha256 `a9adf388…5625`, one `GATEWAY_CHART_NAME` constant for the pull and its CI test, public `@ai-openshell/sdk@^0.1.10` (the GitHub Packages token story removed: `.npmrc` deleted, no CI/Dockerfile auth step, Dependabot's npm registry block gone), the facade import specifiers plus the `suspending`/`suspended` phase arms, a dated 0.1.10 lesson section, and the offline `helm lint`/`template` render gate for both gateway values branches | `a995ba6b` |
| #185 | One exported `hasControlChar` (packages/shared), one `kube/request.ts` REST seam (4 MiB cap, 10 s timeout, pod-lifetime CA cache, per-request SA-token re-read), one `routeErrorHandlerFor`/`INVALID_BODY` factory with the admin variant delegating; wire contracts, log labels and the strict C1 parser preserved | `58b13dd9` |
| #144 | `GatewayClient.stopSandbox`/`startSandbox` require the caller's `requestId`; `deterministicStopRequestId`/`deterministicStartRequestId` and their fallbacks deleted, so an omitted id is a compile error; the runtime's per-transition `agentRequestId` is unchanged | `d93c8486` |
| #148 | The runtime's create-path/status-map warnings go through an injected `warn` sink (default `console.warn`, repointed at `app.log.warn` so the credential scrubber applies); the `agent_busy` body and the SPA's lifecycle/approved-rule copy stop promising "try again shortly" (an unresolved admission never expires); the in-memory agent store frees `sandbox_name` on delete | `820a9962` |
| #255 | Opt-in confidential console client in dev-install (`CONSOLE_CLIENT_CONFIDENTIAL=true`, default `false`): the `realm` step flips the client and **reads** the secret Keycloak generates into the `agents-jukebox-console-client` Secret (this RHBK refuses `PUT …/client-secret`; GET reads, POST rotates — the live fix `c963881a`), the `console` step renders the conditional `console.auth.clientSecret` block, `verify` asserts the state secret-free; the tracked template keeps the public default. The flag-on live rows pass (byte-equal secret, SPA login with admin, idempotent re-run); the operator CLI's device grant needs #285 | `6bc732ec`, `c963881a` |
| #145 | `infra/dev-install` raises the gateway's per-caller mutation admission ceiling to `10_000` in both values branches as the nested map the 0.1.10 chart requires (a dotted scalar fails the render); an offline `gateway-admission-limit.test.sh` pins it; a dated ADR-009 amendment and `deployment.md` § Gateway admission limit record the semantics and the operator read-back | `ee602f15` |
| #126 | Closed as obsolete (not planned): the `openshell templates` command no longer exists (ADR-014), so the ops-CLI templates check has nothing to test | — |

### Live evidence (checkpoint 1, 2026-11-28/29, `aj-dev`)

- **Gateway:** chart `openshell-0.1.10` rev 3; pod on
  `quay.io/ai-openshell/gateway:0.1.10`. CLI **0.1.10** installed from
  the verified release tarball (sha256 matches) with the
  `openshell-client-tls` trust anchor; after a device login as
  `console-user`, `openshell status` reports Connected / Authenticated
  (OIDC) / 0.1.10 with no `--gateway-insecure`.
- **Console image:** the **#265 checkpoint image**
  `quay.io/rh-aiservices-bu/agents-jukebox:milestone-m19a-openshell-0110-a995ba6@sha256:2792c66381661bd1acd2c90d731c31008df3cd8327ffd29f9a84a44d8c7ff64f`
  (SDK 0.1.10). It predates #144/#148/#255/#145. Deployed first with
  `kubectl set image` (a temporary Helm-release drift), then reconciled
  through Helm with `install.sh console` on 2026-11-29; `/api/health`
  ok, `/api/ready` 200, login `roles:["admin"]`.
- **Four legs on that image:** create `m19a-leg` → 201; start → 202 →
  running; `/term` over the websocket (ticket → WS → TUI intro →
  `!echo m19a-term-ok` matched); stop → 202.
- **Invariants 1/2/6 on the live sandbox:** OpenShell sandbox CRD plus
  supervisor session `Ready`; policy `read_write: [/sandbox, /tmp, …]`
  with `landlock.compatibility: hard_requirement`; pod env carries only
  non-secret names (LLM base URL/model ids, `HOME`, `OPENSHELL_*`) and
  the only Secret volume is OpenShell's own sandbox bootstrap; the six
  providers survived the upgrade.
- **Admin repair (#282):** the live console client's groups mapper had
  `full.path=false`, so the full-path `AUTH_ADMIN_GROUP` never matched
  and every admin route answered 403. Converged the live mapper
  (`full.path`/`full.group.path` `true`) with the owner's realm grant;
  a fresh login shows `roles:["admin"]` and
  `GET /api/admin/network-policy` returns 200.
- **Cleanup:** the throwaway agents (`m19a-probe*`, `m19a-leg`) were
  deleted with `deleteData=true` (204 each). The gateway-global network
  policy was left **allowlist** with `maas.apps.ocp.cloud.rhai-tmm.dev`
  only — restore it to `open` before handing the cluster back.
- **CI:** console-image build 46185539883 is green for `6bc732ec`; a
  milestone-branch push triggers no workflow, so the `dev` PR is the CI
  vehicle. The last in-container full gate (at `820a9962`): typecheck
  3/3, shared 111, backend 1972 passed / 152 DB-skipped, frontend 649.

### Dev cluster state (2026-11-29)

- Namespace `aj-dev`; console Deployment on the #265 checkpoint image
  digest `sha256:2792c663…7ff64f`, reconciled by Helm with `install.sh
  console` (the earlier `kubectl set image` drift is gone).
- Gateway release `openshell`, chart `openshell-0.1.10` rev 3, pod image
  `quay.io/ai-openshell/gateway:0.1.10`; CLI 0.1.10. Rollback target:
  rev 2 (chart `helm-chart-0.1.5`).
- Login `console-user` (admin group), roles `["admin"]` after the #282
  mapper convergence; `/api/health` ok, `/api/ready` 200.

### Blocked and open

- **#283 — the 0.1.10 advisor surface is absent.** With
  `agent_policy_proposals_enabled=true` and
  `proposal_approval_mode=manual` (global), the gateway restarted, and
  a sandbox created afterwards: no `/etc/openshell`, `policy.local`
  refuses connections, and a denied egress produces **no draft chunk**.
  There is no live input for the approve path, so **#249**'s premise is
  unreproducible and **#112** cannot be built or accepted. Both stay
  open in milestone #22; whichever live gate first shows a chunk
  unblocks them.
- **#282 — admin-group path contract.** Filed from the live incident.
  The mapper reconcile code path exists, so the durable ask is a shell
  test proving a `full.path:false` live mapper converges to the
  template's `true` (plus the optional `isAdmin` tolerance decision).
  A fresh realm is correct; an upgraded realm is only healed by a
  `realm` re-run, and the symptom is a silent 403 — see `lessons.md`.
- **#145's live value is not applied yet:** the running gateway predates
  the `10_000` pin, so the read-back (values + `openshell-config`) is a
  deploy row.
- **The poisoned-id message check** (`isReplayBumpTrigger`'s two
  strings on 0.1.10) was not replayed at checkpoint 1; it remains an
  open probe against a reworded gateway error.

### Next

1. Finish M19-c (#24): per-issue PRs into `milestone/m19c-hardening`,
   then one milestone PR into `dev` (owner grants per push/PR;
   `postgres:16` is the DB-suite evidence).
2. After the OpenShell release carrying upstream PR #6076
   (~2026-12-02): run `logs/spike-283/fix-release/runbook.md` on a
   scratch namespace, post the verdict on #6076 and in #295, then
   re-probe #283 and decide #249/#112.
3. The #285 operator-CLI device-grant live row on `aj-dev` (flag on)
   and its closure decision.
4. M19-b (#23) continues in its own session (#302, #229, #227, #125,
   #119, #117, #113).
5. M20 — Release 0.6.0 (#18) after M19-b and M19-c.

## M18 and earlier — merged

M18 (Console UX correctness, #21) is merged into `dev`
([PR #276](https://github.com/rh-aiservices-bu/agents-jukebox/pull/276)
→ `23afa52a`, milestone closed 10/10); M17 is `afc138a2` (#20 closed
8/8) and M16 is `5fdc183b`, both unreleased. The M16–M18 live rows are
part of the 0.6.0 release gate, #268 (rows posted on the issue). Per-
issue detail is in `CHANGELOG.md` and `git log`.

## Limitations and debt

- The deployed console image is the **#265 checkpoint build**; the
  #144/#148/#255/#145 code has no live image yet, so their deployed
  rows (the #255 flag-on set, the #148 copy in both themes) are pending
  the final build (next step 2).
- #283 keeps the policy-review surface unusable end to end; #249 and
  #112 cannot be finished, and the milestone must not be described as
  delivering them.
- #282's durable proof is open; until then, an upgraded realm silently
  loses admin after a client change. `install.sh realm` is the heal.
- #145's value buys headroom only; unresolved admissions still never
  expire (`lessons.md` § OpenShell gateway behaviour), and the ceiling
  is one bucket for every user because the console is one service
  principal.
- The six squash-integrated issue branches remain **local**
  (`chore/m19a-145-…`, `chore/m19a-185-…`, `feat/m19a-265-…`,
  `feat/m19a-255-…`, `fix/m19a-144-…`, `fix/m19a-148-…`): `-d` refuses
  an unmerged tip and the hook blocks `-D`, so the owner deletes them.
- Six #185 review lows were accepted; the substantive one is a missing
  mid-stream `error` case in `kube-request.test.ts`.
- The pre-existing frontend flake #274 (`AgentSharedProvidersSection`
  plus `NetworkRequestsList` in one process) surfaced at the #265 gate
  (1/3 full runs red); CI is the authoritative frontend signal.
- The 152 DB-gated tests skip in-container; the PR's `postgres:16` job
  is their evidence.

## Verification debt

- The PR into `dev` is the first CI run for the milestone branch; the
  backend DB suites, `pnpm --frozen-lockfile` and `pnpm dedupe --check`
  (no private registry remains since #265) are CI-only here.
- Browser/e2e: none ran for #148's copy in this milestone; it is a
  unit-tested string change plus the #255 flow's manual row.
- Live rows deferred to the final image: #144's stop/start with the
  required id (unit + integration covered), #148's warn seam in a real
  component crash, #255's confidential login/re-run.
- Helm and cluster steps were run by the owner (no Helm or installs in
  the agent container); the docs gate run here is markdownlint plus the
  relative-link sweep.

## Owner actions

1. Decide #285's closure after the CLI device-grant row, and #283's
   closure after the upstream-fix probe.
2. Grant each M19-c push/PR and the milestone PR merge (a fresh grant
   per conversation); merge only on green.
3. Owner-run: the scratch-namespace #295 probe (Helm install/teardown)
   once the fixed release exists; `install.sh` deploys stay yours.
4. Restore the gateway-global network policy to `open` when the policy
   experiments are done.
5. Build/deploy the final console image and run the pending live rows
   (M19-a/M19-b/M19-c) at the 0.6.0 deploy (#268).
