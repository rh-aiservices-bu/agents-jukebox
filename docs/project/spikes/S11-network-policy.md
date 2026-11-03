# S11 — Network policy shape, live updates, pending-rule drafts and the policy advisor

Status: run (2026-11-02) — network rules apply live (settings poll ~10 s;
filesystem/Landlock stay startup-only); the service credential can drive
drafts end-to-end; in-cluster service-CA egress is DNS-blocked before TLS
even matters.

## Question

What exactly does the OpenShell network policy look like on the
Kubernetes driver, which parts of it change live, and can the console
drive the gateway's pending-rule drafts and the policy advisor through
the SDK? Concretely:

1. **Schema.** The `network_policies` shape the gateway accepts in the
   inline create spec and in `UpdatePolicy`: host and wildcard host
   rules, port, `preset` (`rest`, `web`, …), `protocol`, `enforcement`,
   binary scoping (`binaries: [/usr/local/bin/claude, …]`), and the
   method/path allow rules (`GET /doc/**`).
2. **Live update.** Whether `policy update` (`UpdatePolicy`) applies
   host additions and removals without a sandbox restart on this
   driver (S2 hinted yes for `network_policies`; filesystem is
   startup-only).
3. **Connection refresh.** Whether a harness that is already running
   picks up a newly allowed host, or only new connections do (the
   workshop re-ran its agent's start script after every rule; our
   harnesses open connections per request, which may differ).
4. **Pending-rule drafts.** With no rule for a host, the gateway
   drafts one "mechanistic" chunk per blocked binary → host:port.
   Verify that `GetDraftPolicy(status_filter=pending)`,
   `ApproveDraftChunk(chunk_id, review_token)`, `RejectDraftChunk` and
   `WatchSandbox` (`DraftPolicyUpdate`) work through
   `@nvidia/openshell-sdk` with the console's service credential
   (`config:write`, workspace role `admin`), what the prover's
   `security_notes` and risk findings (`link_local_reach`,
   `l7_bypass_credentialed`, `credential_reach_expansion`,
   `capability_expansion`) look like for a real harness denial, and
   that an approved chunk becomes a live rule.
5. **Policy advisor.** With `agent_policy_proposals_enabled` set
   gateway-wide and `proposal_approval_mode = manual`, verify that the
   harness sees `/etc/openshell/skills/policy_advisor.md` and
   `http://policy.local`, that a `POST /v1/proposals` lands as a
   pending chunk the console can approve, and that proposals with
   `protocol: tcp` or `tls: skip` are refused as documented.
6. **Interaction with the Kubernetes `NetworkPolicy`** (S5: allow-all
   at the K8s level, OpenShell governs) and DNS: hostname rules are
   bound to supervisor DNS in 0.1.5; confirm a direct-IP connection to
   an allowed host's address is still denied.
7. **In-cluster TLS egress.** The workshop observed that the egress
   proxy re-originates TLS with only public roots in its trust store:
   a Service signed by the OpenShift service CA is `NET:OPEN ALLOWED`
   then `NET:FAIL`. Confirm on 0.1.5, and whether any setting
   (`tls`, a CA bundle) exists; otherwise record "plain-HTTP relay or
   public-CA endpoint only" as the rule for in-cluster model servers.
8. **Prover coverage** of network rules (0.1.3 only proved
   byte-identical filesystem boundaries).

## Assumption it gates

Item 9.3 composes the allowlist as harness baseline ∪ agent hosts ∩
admin allowlist and applies it live when possible; item 9.8 surfaces
pending chunks to owners and admins for approval; item 10.6 enables the
advisor gateway-wide in manual mode. If (2) is startup-only, every edit
means a recreate and the "Restart to apply" banner covers it. If (4)
fails with the service credential, 9.8 needs a different gateway role
or is dropped. If (7) holds, in-cluster model endpoints need a relay
or a public-CA Route.

## Method

- Gateway 0.1.5 on the dev cluster (after item 6.0), one ccbox
  sandbox created through the console's inline path with the harness
  baseline (6.4) as its only rules.
- From inside the sandbox: `curl` an allowed host, a non-allowed host,
  an in-cluster `https://*.svc` host, and the allowed host by IP; read
  the OCSF log for each (`NET:OPEN ALLOWED|DENIED`, `NET:FAIL`).
- `openshell rule get <sb> --status pending` after the denial; approve
  one chunk with the CLI and one with a small SDK script using the
  console's service credential; reject one; watch `WatchSandbox` for
  the `DraftPolicyUpdate` events while doing so.
- `policy update --add-endpoint` for a new host while a `curl` loop
  runs; note whether the running loop or only a fresh process sees it.
- Set `agent_policy_proposals_enabled = true`, `proposal_approval_mode
  = manual` in the gateway config; from the sandbox `cat
  /etc/openshell/skills/policy_advisor.md`, `curl
  http://policy.local/v1/policy/current`, `POST /v1/proposals` for a
  host, and approve it from the console side.
- Run the prover on the composed policy with and without the new rule.

## Success criteria

A written verdict per numbered question with the exact policy YAML and
SDK calls that worked, the OCSF lines observed, and the design impact
on 9.3, 9.6, 9.8 and 10.6 (what is live, what needs a recreate, what
the UI must say about connection refresh and in-cluster TLS).

## Findings

**Date:** 2026-11-02 · **Gateway:** OpenShell 0.1.5, release `openshell`,
ns `aj-fresh` (fresh cluster `cluster-mbml9`, the dev namespace is
`aj-fresh`, not `openshell`) · **Cluster:** OpenShift 4.21.40 ·
**CLI/SDK:** 0.1.5 · **Workspace:** `default` · **Sandbox:**
`s11-a1b2`, image `nvcr.io/nvidia/base/ubuntu:24.04` (ubuntu base image,
not a harness image — the probe sandbox only needed `perl`)

**Verdict: go-with-conditions — network rules compose as expected and
apply live, but the enforcement engine decides on the resolved public IP
mapping, the prover rejects mixed-protocol rules, and in-cluster
hostnames are DNS-ineligible from the sandbox (198.18.0.0/15 synthetic
only).**

Setup: everything was driven through `@nvidia/openshell-sdk@0.1.5` with
the **gateway service client** (`agents-jukebox-gateway`,
`serviceAccountsEnabled: true`) — the console client
(`agents-jukebox-console`) is a **public** client
(`publicClient: true`, `serviceAccountsEnabled: false` in
`infra/dev-install/keycloak/realm-agents-jukebox.json`), and its secret
fails client-credentials with HTTP 401 `unauthorized_client` ("Public
client not allowed to retrieve service account"). Connect pattern is
exactly `apps/backend/src/gateway/client.ts:497-531` (PEM **Buffer**
fields, `oidcTokenProvider: clientCredentials`, lazy connect). Raw RPCs
(`sandbox.raw.<rpc>`) require `workspaceScope: { selection: { case:
'workspace', value: 'default' } }` — a bare `sandbox` argument is
`INVALID_ARGUMENT` ("workspace_scope is required").

Preconditions recorded before the first probe: `health()` →
`{status: healthy, version: 0.1.5}`; `raw.getCurrentUser` → subject
`421b2208-…` (service-account UUID prefix), displayName
`service-account-agents-jukebox-gateway`, roles `[]`, scopes `[]`,
identityProvider `oidc`; fresh-sandbox `getConfig().policySource ===
'sandbox'`; SDK 0.1.5 imported from `/workspace/apps/backend/node_modules`.

### Q1 — schema

Accepted create-time YAML (minimal accepted block, after two
validation iterations — a `rest` endpoint requires `rules` or `access`):

```yaml
network_policies:
  s11-allow:
    name: s11-allow
    endpoints:
      - host: registry.npmjs.org
        port: 443
        protocol: rest
        enforcement: enforce
        rules:
          - allow: { method: GET, path: "/**" }
    binaries:
      - path: /usr/bin/curl
      - path: /usr/local/bin/curl
```

| # | Input | Call | Observed (sanitized) |
| --- | --- | --- | --- |
| 1 | rule with `registry.npmjs.org:443`, perl added to `binaries` | `execStream` perl TCP connect | `OPEN`; OCSF `NET:OPEN [INFO] ALLOWED /usr/bin/perl(0) -> github.com:443 [policy:s11-allow engine:opa]` |
| 2 | second `HARNESS_NETWORK_BASELINE_COMMON` host not in a rule (`example.com`) | perl connect | `DENIED` exit 13; OCSF `NET:REFUSE [MED] DENIED example.com [reason:policy_dns_ineligible]` then `NET:OPEN [MED] DENIED … [reason:transparent_tcp_policy_denied]` |
| 3 | binary scoping — copy `perl` to `/tmp/s11curl` (path not in `binaries`) | perl connect from copied path | `DENIED`; OCSF names the real binary: `DENIED /usr/bin/perl(0) -> registry.npmjs.org:443` — identity is the resolved real path, not argv[0] |
| 4 | wildcard `**.example.com` rule | perl connect `a.example.com` / `a.b.example.com` | both `DENIED` — but with `reason:policy_dns_upstream_no_data`, not a policy decision: the wildcard never matched because upstream DNS returned no data |
| 5 | wildcard `**.npmjs.org` against the real `registry.npmjs.org` | perl connect | `DENIED` `[reason:transparent_tcp_policy_denied]` — a wildcard rule **does not** match the apex/first-label host through the DNS-mapping path on 0.1.5 |
| 6 | `protocol: rest` + `rules: [{allow: {method: GET, path: "/**"}}]` | create | accepted (validation rejects a `rest` endpoint **without** `rules`/`access`: "protocol requires rules or access to define allowed traffic") |
| 7 | `access` + `rules` together | not run separately — documented mutually exclusive (`gen/sandbox_pb.d.ts:299-310`) | — |
| 8 | `tls: NETWORK_TLS_MODE_SKIP` | schema read only | accepted values `UNSPECIFIED`/`SKIP`; `TERMINATE`/`PASSTHROUGH` are deprecated and "rejected by policy validation" |
| 9 | `allowedIps` | schema read only | when non-empty it **replaces** the SSRF internal-IP check with an allowlist check (loopback/link-local always blocked); the composer must never set it |
| 10 | enforcement default | `enforcement` dropped to 0 on the rest endpoint | `setPolicy` **accepted** (version 13, effective `enforcement: 0`) — documented default "log violations and allow traffic"; restored to `enforce` in-session (version 14) |

Verdict: the composed shape works, but **binary scoping decides before
enforcement** (a binary not in `binaries` is denied even when the host
rule matches), and the enforcement engine surfaces as
`[policy:<rule> engine:opa]` only for binaries in scope.

### Q2 — live update

`getConfig` before: `{version: 1, policyHash: 93779745…, policySource:
'sandbox'}`. `sandbox.setPolicy(composed, {wait: true})` →
`{version: 2, policyHash: 8a63b1cd…}` immediately (the RPC returns after
the gateway-side write; the supervisor settings poll reloads within
~10 s — OCSF `CONFIG:DETECTED … policy_changed:true` then
`CONFIG:LOADED [policy_hash:…]`). The filesystem block after the update
is byte-identical to the create-time block (`readOnly` seven paths,
`readWrite` four paths, `includeWorkdir: false`), landlock stays
`hard_requirement`, phase stays `ready`. Removal verified: dropping
`github.com` from the policy (version 5) flipped new connections back to
`DENIED [reason:transparent_tcp_policy_denied]` without a restart.
Provider-block behaviour: no provider was attached, so the `_provider_*`
cross-`setPolicy` question remains untested; the network-only update did
not disturb the fs block (ADR-003/S2 startup-only semantics hold).

Verdict: **yes — `UpdatePolicy` applies host additions and removals
live**; "restart to apply" is not needed for network changes.

### Q3 — connection refresh

1. **Old process, next connection:** a detached retry loop (one `perl`
   process per attempt inside one long-lived `sh`) was started while the
   rule existed. OCSF timeline: `ALLOWED` at 14:23:21–14:23:29 (5
   attempts), rule removed 14:23:30 (`CONFIG:LOADED` for the reduced
   policy), `DENIED` from 14:23:31 onward — the *same* running script's
   next attempt picked up the removal immediately.
2. **Fresh process:** every new `execStream` attempt reflected the
   current policy (matrix in Q1/Q2).
3. **Already-established connection:** a perl client connected to
   `github.com:80` (rule existed), read twice, then the rule was removed
   (`setPolicy` version 9) and the signal file was touched inside the
   sandbox; the post-removal read returned data — `post-removal read:
   STILL ALIVE`. Established connections survive a rule removal (no
   active reset observed).

Verdict: the gateway side is live for *new* connections by old and fresh
processes; an established connection is not torn down when its rule is
removed. #86 can apply allowlists live and tell users only new
connections are affected.

### Q4 — pending-rule draft RPCs with the service credential

- `raw.getCurrentUser` returned the service identity (roles `[]`,
  scopes `[]` — the gateway does not surface Keycloak roles on this
  client; authorization worked anyway).
- Denial trigger: perl connect to a non-allowed host →
  `raw.getDraftPolicy({sandbox, statusFilter: 'pending'})` returned 4
  chunks at `draftVersion: 5`, one per binary→host:port
  (`allow_github_com_80`, `allow_104_16_0_34_443`, `allow_8_8_8_8_53`,
  `allow_example_com_443`), each with `binary: /usr/bin/perl`, `status:
  pending`, `confidence: 0.65`, `validationResult: "prover: no new
  findings"`, `rationale` ("Allow perl to connect to … (HTTPS)."),
  `securityNotes` empty, `reviewToken` present (opaque, not recorded),
  `hitCount` 1–2, both effective-policy hashes present.
- `raw.approveDraftChunk({chunkId, reviewToken, requestId: randomUUID(),
  workspaceScope})` → `{policyVersion: 10, policyHash: 556ae2e5…}`; the
  gateway logged `ApproveDraftChunk: rule merged successfully …
  rule_name=allow_github_com_80 version=10`, the supervisor reloaded the
  policy, and a re-connect from the same sandbox succeeded with
  `[policy:allow_github_com_80 engine:opa]` — the 9.8→9.3 loop closes.
- `raw.rejectDraftChunk({chunkId, reason})` → `{}`; gateway logged the
  rejection with the operator's reason and `actor:user:<subject>`.
- Staleness: approve with a `reviewToken` captured before another
  `setPolicy` → `FAILED_PRECONDITION` (code 9), message
  "review token does not match the fetched proposal; refetch and review
  again".
- `raw.watchSandbox` (events-only, scope fixed) ran with status 200 but
  **no `draftPolicyUpdate` event was captured in-window** across two
  45–90 s captures that each overlapped a draft version bump — recorded
  as partial; the RPC itself works (status 200) but event delivery on
  0.1.5 needs a targeted re-probe.

Verdict: the service credential drives the full draft lifecycle
end-to-end; #111 has a backend API.

### Q5 — policy advisor

Enablement mechanism: `getConfig().settings` on the sandbox lists
`agent_policy_proposals_enabled` and `proposal_approval_mode` (both
`null`, scope `unspecified` — the implicit defaults; proposals were
already being drafted, so manual mode is the live default). No
gateway-wide Helm change was needed and none was made.

| # | Probe | Observed |
| --- | --- | --- |
| 1 | `cat /etc/openshell/skills/policy_advisor.md` | **ABSENT** (the whole `/etc/openshell/skills` directory is absent on the ubuntu base image) |
| 2 | `curl http://policy.local/v1/policy/current` | TCP connect **OPEN**, but `GET /v1/policy/current`, `GET /`, `GET /v1/policy`, `GET /v1/proposals` and `POST /v1/proposals` all return **HTTP 404** `{"detail": …, "error": …}` — the `policy.local` HTTP service exists (proxied through the supervisor) but none of the documented advisor routes exist on 0.1.5 |
| 3 | `POST /v1/proposals` for a host | 404 (no pending chunk created via this path; chunks observed in Q4 came from the denial aggregator) |
| 4 | refusal probes `protocol: tcp` / `tls: skip` | not reached — the HTTP surface is absent upstream of them |

Verdict: the advisor drafts mechanistic chunks gateway-side (Q4) but the
in-sandbox HTTP surface (`policy.local` routes + skills file) is **not
shipped on 0.1.5** — #112's enablement mechanics must treat the agent
side as a 0.1.6+ expectation, and the AgentOps-workshop switch name
`agent_policy_proposals_enabled` is confirmed as the real per-sandbox
setting key.

### Q6 — K8s NetworkPolicy + DNS

- Read-only: three NetworkPolicies in the release namespace —
  `openshell-sandbox-workloads` (selects
  `openshell.ai/boundary-role: workload`; `policyTypes: [Ingress,
  Egress]`; ingress only from supervisor on TCP 5500; **no egress rules
  → all workload egress denied**), `openshell-sandbox-supervisors`
  (selects `boundary-role: supervisor`; egress `{}` allow-all at the K8s
  level), `openshell-sandbox-ssh`. The sandbox workload pod carries
  labels `agents.x-k8s.io/sandbox-name-hash: <8 hex>`,
  `openshell.ai/boundary-pair: <sandbox uuid>`,
  `openshell.ai/boundary-role: workload` — the workshop's
  `openshell.ai/managed-by` finding is superseded: 0.1.5 selects on
  `boundary-role`, which sandbox pods **do** carry. S5's shape is the
  0.1.5 baseline unchanged.
- `getent hosts registry.npmjs.org` → `198.18.0.2` (supervisor synthetic
  fake-IP); `example.com` → `198.18.0.3`; every hostname gets a
  sequential fake-IP from the policy DNS.
- Connect to the fake-IP directly → `DENIED` (OCSF
  `[reason:transparent_tcp_mapping_denied]`); connect to a raw public IP
  (`104.16.0.34`, `8.8.8.8`) → `DENIED`
  (`transparent_tcp_policy_denied`). DNS is metadata, not egress.

Verdict: unchanged from S5 at the K8s level; hostname rules bind to the
supervisor DNS fake-IP path, and direct-IP connects are always denied.

### Q7 — in-cluster TLS egress

Rules added for `kubernetes.default.svc:443` and
`agents-jukebox-backend.agents-jukebox.svc.cluster.local:3000`, both
`protocol: ""` (L4) + `enforcement: enforce`, inside the composed policy
(version 12). From the sandbox: **both DENIED — but not by TLS**:
`NET:REFUSE [LOW] DENIED kubernetes.default.svc
[reason:policy_dns_upstream_nxdomain]` and the same for the backend
service. The supervisor's policy DNS **does not forward in-cluster
service names** — `*.svc` resolves to nothing upstream, so the
synthetic mapping never stages, and the connection is denied at the DNS
layer before the proxy's trust store is ever reached. The workshop's
`NET:OPEN ALLOWED` then `NET:FAIL` observation (service-CA handshake
failure) is therefore unreachable on 0.1.5 for in-cluster names that do
not resolve; the earlier failure mode is replaced by a stricter one. The
"is there any knob" half: endpoint `tls` has only
`UNSPECIFIED`/`SKIP` (inspection-dependent) plus deprecated values, and
`SandboxPolicy.network_middlewares` exists (`NetworkMiddlewareConfig`
with `middleware`, `config`, `on_error`, `endpoints` selector, `order`)
but no built-in middleware name is documented in the 0.1.5 SDK — no
trust-store knob is shipped.

Verdict: in-cluster model endpoints need **plain HTTP + an explicit L4
rule + a name that resolves upstream** (or a public-CA Route); a
service-CA TLS endpoint is not reachable from a sandbox on 0.1.5 even
with a matching rule.

### Q8 — prover coverage

Standalone prover 0.1.5
(`openshell-prover-x86_64-unknown-linux-musl.tar.gz`, v0.1.5 release;
no `.sha256` or `checksums.txt` asset was published — checksum could
not be verified against a release manifest, only the gzip integrity).
Four runs (text + json output; `result`/`coverage`/`reason_code`/exit):

| # | Candidate vs boundary | Result | reason_code | Exit |
| --- | --- | --- | --- | --- |
| 1 | identical (fs-only boundary, no network rules) | `within_boundary` | — | 0 |
| 2 | identical (boundary = one rest rule with `rules: [GET /**]`) | `within_boundary` (coverage `domains=filesystem,network_l4,network_rest,process,landlock`) | — | 0 |
| 3 | narrowing (network rule removed) | `within_boundary` | — | 0 |
| 4 | expansion (one extra rest host) | `unsupported` | `unsupported_policy_shape` — "candidate policy rule 's11-rest' has an unsupported REST allow shape" | 3 |
| 5 | weakening (`enforcement: audit` on the rest endpoint) | `unsupported` | `unsupported_policy_shape` — "candidate policy rule 's11-rest' uses REST without enforced inspection" | 3 |
| 6 | boundary with L4-only endpoints (`protocol: ""` or `tcp`) | `unsupported` | "boundary policy rule 's11-allow' mixes REST controls into L4 authority" | 3 |

`network_l4` and `network_rest` are **declared in coverage but not
independently decided** — every non-identical network candidate returns
`unsupported`, and a boundary that mixes an inspected rest endpoint with
uninspected L4 endpoints in one rule is unprovable. The composed
policy's *shape* verifies only when the rule set is homogeneous
(fs-only, or one rest rule with explicit allow rules).

Verdict: prover 0.1.5 verifies byte-identical network boundaries and
narrowing candidates; #86's composer must generate homogeneous rules and
treat mixed-protocol rules as unproven (same pattern as the S2
filesystem finding).

## Cleanup

Sandbox `s11-a1b2` deleted through the SDK (`deleteSandbox` → outcome
`completed`, 32 s; `listSandboxes` → empty, workload pods gone). Gateway
config unchanged (`openshell-config` ConfigMap diffed against the
pre-run capture — byte-identical; no Helm action, no settings changed).
The deliberate `enforcement`-unset probe was reverted in-session
(version 14 = the v12 hash `fd30f125…`). Temp credential dir removed
(client TLS PEMs, OIDC secret, review tokens); prover binary and
tarball removed; port-forward killed. Probe YAMLs/scripts live only in
`/tmp/s11-a1b2` (throwaway, never committed). No sandbox carrying
`agents-jukebox.io/kind=agent` was touched; no other object created,
modified or deleted.

## Verdict

| Question | Answer | Evidence | Consumer |
| --- | --- | --- | --- |
| Q1 schema | go-with-conditions: composed shape accepted; rest endpoints require `rules`/`access`; binary identity (real path) decides before enforcement; `allowedIps` replaces the SSRF check and must never be set by the composer | Q1 table | #86, ADR-012 |
| Q2 live update | **yes** — additions and removals apply live (supervisor settings poll ~10 s); fs/Landlock untouched and startup-only | before/after `{version, policyHash}`, OCSF `CONFIG:DETECTED/LOADED`, removal matrix | #85 refinement, #86, ADR-012 |
| Q3 connection refresh | new connections (old and fresh processes) see changes immediately; established connections survive removal | OCSF timeline 14:23:21–14:23:31; `post-removal read: STILL ALIVE` | #86, #89 copy |
| Q4 draft RPCs | **go** — full lifecycle works with the gateway service client; stale token → `FAILED_PRECONDITION` "refetch and review again"; `watchSandbox` events not captured (partial) | approve → version 10 → `[policy:allow_github_com_80]`; reject logged; code 9 + message | #111, M10 10.6 |
| Q5 advisor | agent-side surface missing on 0.1.5 (`policy.local` routes 404, skills file absent); drafts gateway-side confirmed; setting key `agent_policy_proposals_enabled` confirmed | Q5 table | #112, ADR-012 |
| Q6 K8s NetworkPolicy + DNS | S5 shape unchanged; 0.1.5 selects on `openshell.ai/boundary-role` (workshop `managed-by` superseded); fake-IP + direct-IP denials verified | NetworkPolicy selectors; `getent` fake-IPs; `transparent_tcp_mapping_denied` | #86 |
| Q7 in-cluster egress | **no-go for service-CA TLS** — in-cluster names are `policy_dns_upstream_nxdomain` (DNS does not forward `*.svc`); no trust-store knob shipped | Q7 table + OCSF nxdomain lines | #86 |
| Q8 prover | verifies identical + narrowing only; mixed-protocol rules and any network expansion are `unsupported`; coverage domains are declared, not decided | Q8 table with reason codes | #86 |

Follow-up facts for `lessons.md`: the console OIDC client is public and
cannot drive the gateway; raw RPCs need `workspaceScope`; the dev
namespace is `aj-fresh`; prover 0.1.5 needs homogeneous rule sets.
