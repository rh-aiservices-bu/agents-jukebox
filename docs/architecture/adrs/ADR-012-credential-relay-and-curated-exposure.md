# ADR-012 — Credentials are relayed, never stored; OpenShell exposure is a curated subset intersected with the admin policy

Status: decided (2026-10-22, Phase 3 redirection) · **amended 2026-12-22** (§ Amendment: mid-session GitHub access on a running agent, #635/#636, ADR-021) · amends ADR-006
(channels) · **amended 2026-10-22** (§ Amendment: pending-rule review,
policy advisor, exposed services) · **amended 2026-10-23** (§ Amendment:
credential env var names and profile binaries, #70) · **live-verified
2026-11-02** (spike S11 on 0.1.5: § Amendment 2026-11-02) · **amended
2026-11-04** (§ Amendment: DB-backed global network policy, #91) · **amended 2026-11-06** (§ Amendment: shared provider registries, #92) ·
**amended 2026-11-11** (§ Amendment: credential hosts under the admin
network ceiling, #177) · **amended 2026-11-12** (post-probe verdict: the
provider profile governs connect-time egress; the console ceiling
checks are load-bearing enforcement) · **amended 2026-11-21** (§
Amendment: agent delete releases its relayed credentials, #176) ·
**amended 2026-11-23** (§ Amendment: credential DELETE lock join, #235;
approved-rule revoke, #193; live admin ceiling push, #192) · **amended
2026-11-27** (§ Amendment: the console never enables or pre-flights
gateway credential admission, #212) · **amended 2026-11-30** (§ Amendment:
the substitution host can be a console-owned proxy, #230) · **amended
2026-12-01** (§ Amendment: the Responses translator, #125) ·
**amended 2026-12-02** (§ Amendment: one correlated L4 approvability
exception, #249) · **amended 2026-12-03** (§ Amendment: gateway-global
advisor settings, #112; the in-sandbox policy-advisor guide is never
installed, #335) · 10.6/10.7 delivered (#112, #113)

## Context

In Phases 0–2 an operator created providers with the CLI and the console
referenced them by name. Users of a portal must be able to give an agent
an API key or a tool credential themselves, and to say which websites
the agent may reach and which environment variables it gets, without
touching OpenShell. Invariant 3 said credentials "never live in the
console backend"; a relay necessarily holds the value for the duration
of one request.

## Options considered

1. Keep the CLI-only provider workflow; users ask an operator.
2. Store credentials encrypted in PostgreSQL and attach them at create.
3. **Relay: the backend receives the value once, creates the OpenShell
   provider (and the harness-adapted profile) in the same request,
   stores only the reference, and never logs or persists the value.**

Exposure:

- a. Raw OpenShell policy editor for everyone.
- b. **Curated fields (allowed websites, env vars, credentials) composed
  into the policy by the backend, intersected with an admin global
  allowlist; raw policy override for admins only.**

## Decision

Options 3 and b.

- **Credential relay.** `POST /api/agents/:id/credentials` carries name,
  env var, authorized hosts and the value. The backend generates a
  provider profile from the per-harness adaptation table (S8: binary
  paths per image) plus the hosts, creates the provider with the value,
  and records `{name, provider_name, hosts, env_var}`. The value is never
  a column, never in a log line (a scrubber test enforces it), never in
  the pod spec or sandbox env (the supervisor substitutes placeholders
  at authorized endpoints only). Rotation is delete + create.
- **Shared providers.** Admins may create providers (CLI or relay) and
  register them as shareable; users attach them by name without seeing
  the value.
- **Allowed websites.** Effective allowlist = harness baseline (ccbox
  firewall domains) ∪ agent list, ∩ admin global allowlist. Composed
  into the OpenShell network policy; **applied live** — spike S11
  verified `UpdatePolicy` applies host additions/removals without a
  restart (0.1.5, 2026-11-02), so no recreate is needed for network
  changes. The chart value `networkPolicy.globalAllow`
  (`AGENT_NETWORK_GLOBAL_ALLOW`) is the admin ceiling — provisional
  until M10 10.2, which replaces it with the DB-backed global policy
  behind the same `globalAllow` input. Composed agent rules reject
  wildcard hosts per S11 Q1 probes 4/5 (a wildcard never matches
  through the supervisor DNS-mapping path on 0.1.5), while ceiling
  wildcards match subdomains only (apex excluded, stricter = the safe
  failure mode).
- **Environment variables.** Admin shared env (ConfigMap, ADR-006
  channel 1) merged with agent env (non-secret, agent wins except
  reserved names), injected through the inline spec `environment` —
  fixed order: shared env → agent env → derived inference env → forced
  `HOME`; the reserved names are #85's `isReservedAgentEnvName` list.
- **Advanced panel.** Admins see the composed policy and may set a raw
  override applied at the next recreate, with the prover result shown.

Invariant 3 is reworded: harness and LLM credentials are **never
persisted** by the console (database, env, logs, chart values); they are
relayed once to OpenShell providers and referenced by name afterwards.

## Why

- Option 1 is not a portal. Option 2 makes the console a secret store
  with all the duties that implies, duplicating what OpenShell already
  does safely.
- Option a exposes OpenShell's schema to users who should not need to
  know OpenShell exists, and lets a user grant themselves anything.
- The relay keeps the single security property that matters: a running
  agent, and anyone reading the console's state, cannot obtain the value.

## Consequences

- The relay request is the one moment the value is in the backend's
  memory; TLS to the console is mandatory (the Route is edge TLS), and
  request logging must exclude the body for that route.
- ADR-006 channels: channel 1 moves from template-baked env to inline
  spec env; channel 2 is unchanged in mechanism and gains the relay as
  its creation path; channel 3 (central `.config/AGENTS.md` by clone-time
  symlink) is retired with the shared repos PVC — a per-agent
  instruction file lives on the agent volume if needed.
- Profile generation per harness depends on the S8 adaptation table
  staying accurate per image tag; the harness catalog (M10) carries the
  profile template next to the image.
- A credential's authorized hosts and the allowed-websites list are
  distinct: the first is where a value may be substituted, the second is
  where the agent may connect at all. The UI explains both.

## Amendment 2026-10-22 — pending-rule review, policy advisor, exposed services

Context: the AgentOps workshop review (plan § Amendment 2026-10-22)
showed two gateway features the curated model had not accounted for.
The gateway **drafts a pending network rule** for every blocked
binary → host:port (`GetDraftPolicy` / `ApproveDraftChunk` /
`RejectDraftChunk`, with prover risk findings and a `review_token`),
and the **policy advisor** lets the agent itself propose a rule from
inside the sandbox (`http://policy.local`, approval mode `manual` or
`auto`). Both are callable from the SDK the console already uses.

Options considered for pending rules: (i) ignore them, typed list only;
(ii) admins only review them; (iii) **owners and admins review them,
with the admin global allowlist as the ceiling**, beside the typed
list. For the advisor: (a) off; (b) **on gateway-wide, manual approval
only**; (c) auto mode offered per agent.

Decision: (iii) and (b).

- **Pending-rule review** is a third source of allowed hosts next to
  the harness baseline and the typed list: effective allowlist =
  baseline ∪ typed hosts ∪ approved chunks, ∩ admin allowlist. Owner,
  shared-with users and admins may approve or reject (the same
  authorization as every agent operation, ADR-011); a chunk whose host
  the admin policy blocks is shown but not approvable by a non-admin.
  Approved chunks are recorded on the agent so a recreate keeps them;
  the audit trail joins the gateway's draft history (when/what — the
  proto entry carries no approver field) with the console's
  `agent_approved_rules` rows (who — `approved_by`; amended 2026-11-04
  by #93, which lands that join). The UI shows the
  prover's risk findings with each chunk and never hides a flagged one.
- **Policy advisor** is enabled gateway-wide with
  `proposal_approval_mode = manual`. A proposal is a pending chunk
  with a justification and flows through the same review; the console
  offers no auto mode and never passes `--approval-mode auto`. The
  reason is the same as for option b above: an agent that can grant
  itself network access makes the curated allowlist meaningless.
- **Exposed services** (`ExposeService`) are wanted for harnesses that
  serve a web UI, but only behind the Keycloak session (invariant 4).
  How that gate is built — console reverse proxy or gateway-gated URL —
  is spike S12's question; nothing is exposed before it lands.

Landed in 9.8 (#111): the gateway service client drives
`getDraftPolicy` → `approveDraftChunk`/`rejectDraftChunk` through
`apps/backend/src/gateway/client.ts` (workspace-scoped raw RPCs with
`workspaceScope`); `GET/POST /api/agents/:id/network-requests…` surface
the pending chunks to owner/admin/shared callers with the admin ceiling
as the non-admin refusal — keyed on the CALLER's admin flag, not the
projected relationship role, so an admin who owns the agent keeps the
bypass; endpoint hosts are normalized with `normalizeAgentHost` before
the ceiling compare and before recording, and a host the #86 composer
cannot represent (an IP literal, a `*.` wildcard — surfaced as
`unsupportedHosts` on the list wire) is refused with 400
`network_request_unsupported_host` for every caller, admins included, so
no stored row can break the agent's composition surface; a decided
meanwhile `FAILED_PRECONDITION` (matched on the Connect code, not only
the recorded message) answers 409 `network_request_stale`; the decision
response carries `decided` (the decided chunk's `blockedByPolicy` /
`blockedHosts`, which is how an admin's approval of a blocked host is
reported). The review token is backend-only — never serialized to a
response, never logged (redact paths + a sentinel test). Approved
endpoints are recorded in `agent_approved_rules` (migration 007) after
the gateway confirms, and #86's composer reads the rows at the three
composition sites (create compose, effective-policy report, PUT live
apply). #171 hardens that read side: an approved row the composer cannot
represent (an IP literal, a `*.` wildcard, a port outside 1–65535) is
dropped with a caller-supplied warn naming the agent and host instead of
failing the composition (log-only; the baseline/agent fail-loud throws
stay), and an approval whose ceiling-blind projection would exceed
`MAX_RULES` (512) is refused 409 `network_request_rule_budget_exceeded`
for every caller, nothing recorded; #178's allowlist verdict additionally
refuses 400 `network_request_unapproved_field` for every caller when a
proposed endpoint carries any field outside the composer's emitted shape
(a credential binding, the uninspected-credential escape hatch, SigV4
signing, L7 controls, …), nothing recorded. The frontend list is the second commit of the same PR. The
decision's deterministic `requestId` is a UUIDv5 salted with the
chunk's `review_token`, so a re-approval of a stale, same-named chunk
after a recreate is a new intent rather than a replay of the previous
success inside the gateway's 24 h window (S11's chunk names are
host:port-derived and stable across a recreate).

The revoke (#193, landed 2026-11-23) closes the other half of the review
loop: a mistaken or prompt-injected approval was permanent because
`agent_approved_rules` had no delete path. The new `DELETE
/api/agents/:id/approved-rules/:host/:port` route (owner or admin) deletes
every stored chunk row for one exact endpoint and recomposes the agent's
policy through the SAME composition expression as the config PUT
(`apps/backend/src/agents/recompose.ts`), live-applying it when the sandbox
runs. The gateway remains the decision authority (`approveDraftChunk`): no
approve/reject RPC is called and the draft history is untouched. A
credential-declared host stays **declared** (provenance only, § Amendment
2026-11-11) and a shared-provider, baseline or agent host keeps its own
rule — the revoke removes only the approved grant and never widens another
source's. The row is deleted first (the durable revocation) and the live
apply is the second half: an apply or compose failure answers the fixed 502
`agent_runtime_failed` (cause logged) and bumps `configVersion` so
`restartRequired` says a recreate is pending, and a retry that finds no row
(`removed: false`) re-composes and re-applies — it converges. The hard
delete removes the row's `approved_by`, so `listApprovedRuleAudit` loses
that entry (the gateway history keeps when/what with `approvedBy: null`);
the #194 `network.revoke` audit event is the durable WHO record (a
structured `audit` line; the actor is the gate's binding, ADR-015). A
revoked rule returns only through a NEW denial chunk + approval
— the gateway has already decided the old chunk.

Consequences: items 9.8, 10.6 and 10.7 in the Phase 3 plan; spikes S11
(questions 4–5) and S12; the credential profile's authorized hosts
remain distinct from all three allowlist sources. The composition
formula in § Decision reads with "∪ approved chunks" inserted.

## Amendment 2026-11-02 — S11 verdicts on 0.1.5

Context: spike S11 ran against the fresh dev gateway on 0.1.5 (cluster
`cluster-mbml9`, release `openshell` in ns `aj-fresh`, 2026-11-02) and
replaces the "to be live-verified" state of the three clauses this ADR
carried for M9: the relay's draft-surface (§ Decision "composed onto the
sandbox"), the live-update clause in § Decision "Allowed websites", and
the advisor enablement mechanics (§ Amendment 2026-10-22).

Decision:

- **The relay's approval loop is a backend API, confirmed.** The gateway
  service client (`agents-jukebox-gateway`, not the public console
  client) drives `getDraftPolicy` → `approveDraftChunk`/`rejectDraftChunk`
  end-to-end; an approved chunk becomes a live rule proven by an
  in-sandbox re-connect (`[policy:allow_github_com_80 engine:opa]`).
  Stale tokens fail closed with `FAILED_PRECONDITION` ("refetch and
  review again"); raw RPCs require `workspaceScope`. 9.8 (#111) has its
  backend API.
- **Network allowlists apply live.** `UpdatePolicy` applies host
  additions and removals without a restart; the filesystem/Landlock
  block stays startup-only (ADR-003 stands). The "restart to apply"
  behaviour 9.2/9.6 gated on does not exist for network changes.
- **The advisor's in-sandbox surface is a 0.1.6+ expectation.** On
  0.1.5 the drafts are gateway-side only: `policy.local` routes return
  404 and the skills file is absent. 10.6 (#112) enables the advisor
  gateway-wide via the per-sandbox setting
  `agent_policy_proposals_enabled` (confirmed key), but the agent-facing
  HTTP surface does not ship on 0.1.5.
  **Dated correction (2026-11-29, OpenShell 0.1.10, #283):** the surface
  still does not appear on 0.1.10 in the dev cluster — with both
  gateway-global settings on (revision 2) and after a gateway restart, a
  sandbox created afterwards has no `/etc/openshell`, `policy.local`
  refuses connections, and a denied egress drafts no chunk. Until #283
  resolves, the advisor path above is not exercisable and #112 / #249
  stay open.
  **Superseded by § Amendment 2026-12-03:** on 0.1.11 `policy.local`
  answers and proposals/drafts are held by `manual`; the guide files are
  still absent (#335). Enablement is gateway-global settings written by
  the install `settings` step, not a per-sandbox setting.
- **In-cluster exposure is DNS-limited.** The supervisor policy DNS does
  not forward `*.svc` names upstream, so in-cluster service-CA TLS
  endpoints are unreachable even with a matching rule
  (`policy_dns_upstream_nxdomain`); in-cluster model endpoints need
  plain HTTP + an L4 rule + an upstream-resolvable name, or a public-CA
  Route.

Consequences: items 9.3 (#86), 9.8 (#111) and 10.6 (#112) unblocked; the
composed allowlist must keep homogeneous rule sets (one inspected rest
rule or L4-only endpoints per rule) because prover 0.1.5 rejects
mixed-protocol rules, and must never set `allowedIps` (it replaces the
SSRF internal-IP check).

## Amendment 2026-11-04 — DB-backed global network policy (#91, 10.2)

Context: § Decision's "Allowed websites" clause marked the chart value
`networkPolicy.globalAllow` (`AGENT_NETWORK_GLOBAL_ALLOW`) provisional until
M10 10.2. The env value was parsed once at boot and captured in closures, so
an operator could not narrow or open the ceiling without a redeploy, and the
pending-review projection (the `blockedByPolicy`/`blockedHosts` flags) read
the same boot-time copy — any runtime source would have left the four
ceiling consumers disagreeing (plan review finding M1).

Decision:

- **The ceiling is a DB-backed singleton** (`global_network_policy`,
  migration `010`): `mode` (`allowlist` | `open`), `allowed_hosts`,
  `blocked_hosts`, `updated_by` (the saving admin's Keycloak sub) and
  `updated_at`. There is NO seed row: an auto-seeded `open` row would
  silently open a restricted deployment on upgrade, so the env value stays
  the fallback until the first save. Precedence: saved row > env > the
  compiled-in `["*"]`.
- **One provider, four consumers.** `policy/network-ceiling.ts` is a 15 s
  TTL cache over the row (the `network-request-counts` pattern): the
  effective-policy report, the PUT-config live apply, create/recreate and
  the pending-review projection all read it, and the admin write
  `invalidate()`s it (immediate on the writing replica, TTL-bounded
  elsewhere — the same order as S11's ~10 s supervisor poll). A failed
  refresh serves the last-known ceiling plus one warn; a cold failure
  rejects into the callers' sanitized 5xx mapping. It never falls open to
  `["*"]`.
- **Deny precedence and one matcher.** The blocklist is part of the
  ceiling: a host that matches it is never emitted as a rule, whatever the
  mode or an allowlist match (`blockedByAdmin: true`, provenance only). An
  exact host admits only itself and a `*.d` entry admits strictly
  sub-labels — the SAME rule for the allowlist and the blocklist, and the
  apex of a wildcard is never covered. A bare `*` is not an entry in either
  list (`mode: open` is its representation); the write path refuses it.
- **Admin API and UI.** `GET`/`PUT /api/admin/network-policy`, both behind
  `requireAdmin`, validating at the boundary (an empty allowlist and a
  `*` entry are 400s — the composer's empty-ceiling throw stays as
  belt-and-braces). The effective-policy report gains
  `network.globalBlock` and `network.globalAllowSource` (`database` |
  `env`), the groundwork 10.4 (#93) labels build on.
- **S11 semantics unchanged.** The ceiling is console-side composition: a
  change is not pushed into a running sandbox, it applies at the agent's
  next create, recreate or configuration save. `NETWORK_POLICY_APPLY`
  stays `{ mode: 'live', runningHarnessPicksUp: 'immediately' }`.

  **Amendment 2026-11-23 (#192).** The first sentence above is superseded
  for the admin API: a `PUT /api/admin/network-policy` now pushes the
  recomposed ceiling to every RUNNING agent before it answers — through the
  one composition expression, under the per-agent lock, bounded by
  `networkPolicy.push.maxAgents` / `.budgetMs` and reported per agent in
  the 200 body. A failed push sets `restartRequired` (the honest pending
  signal); `busy` / `gone` / `not_running` set nothing, and a bounded-out
  agent is reported `skipped` — never silently dropped, and no retry is
  scheduled. Non-running agents are unchanged: their next create, recreate
  or configuration save composes the new ceiling exactly as before. S11
  itself is unchanged — the live `UpdatePolicy` RPC applied per agent
  inside that composition is what makes the push possible.

Consequences: `networkPolicy.globalAllow` is documented as the
seed/fallback (deployment.md); the effective ceiling is administered at
runtime. The blocklist lets an operator deny a host a harness baseline
would otherwise admit, which the allowlist alone could not express without
enumerating every other host.

## Amendment 2026-10-23 — credential env var names and profile binaries (#70)

Context: wiring the five harnesses to MaaS (#70, spike
[S15](../../project/spikes/S15-maas-first-call.md), "S-C") showed three
constraints on the per-harness profile that § Decision's "adaptation
table" did not spell out. Each one fails closed and silently: the CLI
gets no key, or its connection is denied.

Decision:

- **The credential env var is named exactly what the CLI reads
  natively** (`ANTHROPIC_AUTH_TOKEN` for Claude Code, `OPENAI_API_KEY`
  for qwen, `CODEX_API_KEY`, `OPENCODE_API_KEY`, `AIAND_API_KEY`).
  Template env cannot alias one variable to another
  (`OPENAI_API_KEY="$QWEN_API_KEY"` stays a literal string), so the
  provider must inject the placeholder under the CLI's own name. The
  name must also match the profile's `auth_style`: `bearer` substitutes
  only into the `Authorization` header.
- **The profile's `binaries` list the real egress executable**, the
  process that opens the connection, not the CLI's entry point. qwen is
  a node script, so its profile lists `/usr/bin/node-24`; a glob on
  `/usr/local/bin/qwen` never matches. This widens the grant to any
  node process in that sandbox, bounded by the profile's endpoint.
- **A rename is profile update, then provider delete and re-create.**
  A provider keeps the env var name it was created with; updating the
  profile does not migrate it. Run `install.sh profiles` first, then
  delete and re-create the provider (by the user,
  `infra/dev-install/providers.md` §4b); sandboxes created before that
  keep the old binding until they are recreated.

Consequences: `profiles-consistency.test.ts` checks that each committed
profile's credential env var is the one the harness wiring reads; a
new harness adds its profile and its row there (`apps/backend/AGENTS.md`).
The relay (§ Decision) generates profiles from the same rules.

## Verified live (2026-11-02, #87 implementation)

The code half of the relay (#87) landed on `milestone/m9-agent-configuration`
and the facts below are proven by the implementation and its tests; the
live-cluster probes (L1–L10) remain gated on a user-run console deploy.

- The relay exists as specified: `POST /api/agents/:id/credentials` parses
  `{name, envVar, hosts[], value}`, generates the provider profile from the
  shared `HARNESS_BINARIES` table (`packages/shared/src/harness-binaries.ts`,
  the exact `binaries:` blocks of `infra/openshell/profiles/*.yaml`,
  qcbox listing the real egress executable `/usr/bin/node-24`), imports it
  platform-scoped with `source: 'console'`, creates the workspace-scoped
  provider with `profileWorkspace: ''`, and stores only
  `{name, provider_name, hosts, env_var}` in `agent_credentials`.
- The value is never a column (whole-schema DB-absence test),
  never a log line (pino `hooks.logMethod` scrubber installed
  unconditionally in `logging.ts`, belt-and-braces release discipline in
  the route), never in a response (`AgentCredential` carries no `value`
  and no `providerName`; pinned by a unit test).
- Hosts are exact hostnames only — `*.domain` is rejected here even though
  #85 accepts it for `allowedHosts` (the profile must name each host,
  § Amendment on profiles).
- The five native credential env names are accepted and the derived
  inference keys are rejected (§ Amendment 2026-10-23; regression test).
- Rotation stays delete + create; the DELETE detaches the provider from the
  agent's sandbox when one exists (#248), then removes provider → profile →
  row, row last, so every DELETE is retryable.

## Amendment 2026-11-06 — shared provider registries (#92, 10.3)

Context: § Decision's "Shared providers" clause said admins may create
providers and register them as shareable, with users attaching by name
without seeing the value; it did not say what a registration IS; the issue body's "or create through the relay" alternative is out of
scope: creating a provider through the console would route the value
through console memory a second way and make the registry a credential
surface — invariant 3 forbids it. The operator runbook and the per-agent
relay remain the only two ways a provider is created.

Decision:

- **A shared provider is metadata over a platform provider that already
  exists on the gateway.** A `shared_providers` row (migration `012`)
  stores `provider_name` (the gateway provider instance name — the
  registry key), `display_name` (presentation only, unique), an
  optional harness restriction, `hosts` (exact hostnames, `*.` refused)
  and `env_var` (the credential env-var NAME) — never a value.
  Registration resolves the named provider instance on the gateway and
  validates the declared subset against the profile that instance was
  created from (its `type`): an instance with this name must exist
  (`400 invalid_shared_provider` — the registry key is the provider
  instance name, not the profile id, so a renamed instance such as
  `--name github --type github-https` registers as `github`), a live
  platform profile of that type must exist
  (`409 shared_provider_unknown`), every host must be an endpoint host of
  that profile on port 443 and the env var must be one of its
  credential envVars (`400 invalid_shared_provider`) — an admin can
  only publish exposure the gateway actually grants. The console never
  reads, stores or relays a credential value in this flow
  (`ProfileLive` carries none).
- **Attachment is a launch-composition input.** `PUT
  /api/agents/:id/shared-providers` replaces the agent's reference set
  (owner/admin; the read is shared-visible) and ALWAYS bumps
  `config_version` — `restartRequired` holds until the next recreate,
  because providers attach at create/recreate, never live (the
  credential-reference discipline).
- **The attached hosts join the composed allowlist** as source
  `'shared-provider'`, treated exactly like `'agent'` entries (port 443,
  harness binaries, normalized fail-loud) and still intersected with the
  admin ceiling and blocklist; provenance is visible in the
  effective-policy report and the #93 admin report. An owner who never
  saw the value also never typed the host — without this fourth source
  the substitution would fail at the network policy.

## Amendment 2026-11-11 — credential hosts under the admin network ceiling (#177, 10.5)

Context: the § Consequences bullet "A credential's authorized hosts and
the allowed-websites list are distinct: the first is where a value may be
substituted, the second is where the agent may connect at all" assumed
profile hosts were substitution-only. The verified spike evidence says
otherwise: S15 (`docs/project/spikes/S15-maas-first-call.md` — qwen got
`connect EACCES` until the provider profile admitted the host), S8
(`S8-provider-profiles.md` "profile-derived network policy") and S9
(`policy=true`) show the provider profile governs **connect-time egress**,
not only value substitution — an unchecked credential host is real egress
silently outside the admin ceiling.

Decision:

- **Create-time:** `POST /api/agents/:id/credentials` refuses (400
  `credential_host_refused`) any request host outside the admin ceiling,
  before any row or provider exists; a cold ceiling read is 502
  `credential_ceiling_unavailable` (fail-closed). #91 deny precedence: a
  blocklisted host is refused even under an open `['*']` ceiling.
- **Compose-time:** at create/recreate a stored credential row whose
  hosts the (possibly tightened) ceiling refuses attaches **all-or-nothing**
  — the provider is skipped with a warn (provider + host names only).
  #191's profile regeneration inherits both boundaries as its contract.
- **Report:** credential hosts appear in the effective-policy and admin
  reports as source `'credential'`, hosts-only — never a composed rule (a
  rule would widen the profile's path-scoped `/v1/**` grant to all paths
  on 443 at the policy layer); the profile remains the enforcement point.
  `allowed` on a report is ceiling membership only, and attach is
  all-or-nothing per ROW: a stored row mixing an admitted and a refused
  host reports the admitted host `allowed: true` while recreate drops the
  whole row (the report cannot represent row grouping) — an operator must
  read `allowed` as "the ceiling admits this host", never as "this
  credential's provider is attached".
  Credential rows are re-evaluated at the next recreate; a running sandbox
  keeps its last-attached provider until then — tightening the ceiling does
  not revoke an already-attached provider, and #191's platform-profile
  regeneration does not re-evaluate a credential row against the ceiling.
Amendment (2026-11-12, post-probe): the live probe (cluster session
2026-11-12, gateway 0.1.5, report
`.omp/reports/m105/live-probe-177-egress.md`) answered the deferred
question: the provider profile GOVERNS connect-time egress — a relayed
credential whose profile carried a `/v1/**` grant reached
`example.com` (404 from upstream through the profile grant) while the
admin ceiling was an allowlist that excluded it; the denial for
non-granted paths names policy `_provider_aj_*` at layer `l7`. The
profile is the substitution + path-scope mechanism, NEVER the
admin-policy enforcement point: the console-side ceiling checks this
amendment adds (create-time 400, compose-time all-or-nothing attach)
are load-bearing enforcement of the admin policy on credential hosts,
not defense-in-depth. api.md's hosts-only note states the same.

Consequences: parity with Amendment 2026-11-06 (shared hosts intersect
the same ceiling); `adminCeilingAllows` stays the ONE matcher — no second
ceiling helper was added.

## Amendment 2026-11-21 — agent delete releases its relayed credentials (#176)

Context: § Decision's relay (the provider is the value's only home;
rotation = delete + create) and the per-credential DELETE's row-last rule
(§ Consequences: provider → profile → row, row last) stopped at the
credential's own DELETE. Deleting the AGENT cascaded `agent_credentials`
(`006-agent-config.sql:31`) but never touched the gateway, so every
credential of a deleted agent left a provider holding the user's secret —
invisible to the console, unreachable by any route, and never released.
The delete path simply had no provider step between the sandbox removal
and the volume.

Decision:

- **The agent-level delete releases the gateway state of every credential
  row.** Inside the DELETE's locked span the order is: in-lock re-check →
  read the agent's credential provider names (before `runtime.remove`,
  because the row step's cascade would hide them) → remove the sandbox →
  delete the workspace provider and its platform profile per row
  (provider → profile, both `allowMissing`) → the volume step → the row
  → the terminal revocation. The provider step sits before the cascade
  because a provider left after the row is gone has no console owner at
  all.
- **The row-last rule now holds at the agent level.** A teardown failure
  answers `502 credential_teardown_failed` (fixed body, no provider or
  credential name) with the agent row, the volume and every credential
  row still present; both gateway deletes are `allowMissing`, so a retry
  re-runs the idempotent steps and converges. The failure stamps the
  lifecycle-attempt `updatedAt` (#224's convention) so an operator can
  see the attempt.
- **Providers are released for both `deleteData` values.** `deleteData`
  is a storage choice; a credential is not storage. The volume keeps its
  `remove`/orphan split unchanged.
- **The credential POST joins the per-agent lock.** A create can no
  longer interleave a delete's provider-name read/teardown (the window a
  re-list cannot close: the provider create can land after the teardown's
  `allowMissing` delete while the row is cascaded). The create holds the
  lock for its whole write span and first re-checks the row exists inside
  it — a liveness check, not an auth re-run (ADR-011's order is
  unchanged). A create queued past `AGENT_LOCK_WAIT_TIMEOUT_MS` answers
  `409 agent_busy` and its queued closure is cancelled, never deferred:
  the bounded refusal is the accepted price of never leaking a secret.
  The lock stays in-process; #179's documented cross-pod rollout-window
  residual applies (no advisory lock, no new table). **The credential
  DELETE joins the same per-agent lock** (amended 2026-11-23, #235): its
  row read moved inside the lock, so it can no longer land between a
  create's row insert and its provider create — the interleaving that
  left a gateway provider holding the relayed secret with no
  `agent_credentials` row while the create answered 201 for a row that
  was already gone. What remains is the bounded wait (a delete queued
  past `AGENT_LOCK_WAIT_TIMEOUT_MS` answers `409 agent_busy` and writes
  nothing), serialization behind lifecycle operations and a credential
  POST, and #179's cross-pod rollout window, unchanged. See
  § Amendment 2026-11-23 — credential DELETE joins the per-agent lock
  (#235); the `orphans` sweep below remains the remediation for leaks a
  pre-fix build left.
- **`ops/cli.js orphans [--delete]` is the remediation for leaks the fix
  cannot reach.** Candidates are `aj-<uuid>`-shaped gateway providers and
  profiles with no `agent_credentials` row and no `shared_providers`
  row; the pattern is the first admission (a `github` or seeded `m8-*`
  name never matches it), and a name the console already accounts for —
  a live agent's credential or a provider registered in the admin
  registry — is excluded even when it matches, so an adopted relay
  provider is operator state the sweep cannot delete. The command is
  dry-run by default, and `--delete` performs the same provider →
  profile pair. Runbook: `deployment.md` § Operator runbook: orphaned
  relay providers.
- **Invariants 3/6 hold unchanged.** The provider was the value's only
  home and the teardown is gateway-only: no Secret, ConfigMap, volume or
  persisted material is added, logs carry `{ agentId, providerName,
  code }` (names are non-secret identifiers), and the 502 body is fixed
  text. The sweep's two gateway reads are metadata-only projections and
  its output is names and counts on an operator's stdout.

Consequences: the per-credential row-last rule is now the agent-level
rule; the delete sequence grew one gateway step and one failure code
(`credential_teardown_failed`), and the credential create grew one lock
acquisition and reuses the shipped `409 agent_busy` vocabulary — no new
error class.

## Amendment 2026-11-23 — credential DELETE joins the per-agent lock (#235)

Context: the 2026-11-21 amendment closed the create-vs-agent-delete
ordering but left the credential DELETE lockless, and the residue was an
orphan of exactly the class that amendment set out to end. Because the
create inserts its row before it admits the provider (§ Design 6 step 5),
a DELETE landing in that window read the half-built row, its two
`allowMissing` gateway deletes were no-ops, it removed the row, and the
create then imported the profile, created the provider and answered 201
for a row that was gone. The provider held the user's secret with no
`agent_credentials` row: invisible to the console, unreachable by any
route — remediation only `ops/cli.js orphans --delete`.

Decision:

- **The DELETE takes the same per-agent lock as the create.** One
  acquisition per HTTP operation at the route layer; authorization
  (`loadAgentForUser(…, { requireOwner: true })`) stays before it, per
  ADR-011. Inside the lock the order is: liveness re-check
  (`agentExists` — a 404 `agent_not_found` for an agent whose own DELETE
  already ran, never an auth re-run) → the credential row read → the
  provider detach from the agent's sandbox (`{ sandboxName }`, #248 — the
  credential DELETE is the only caller that opts in) → the provider delete
  → the profile delete → the row delete → the config bump. The row read
  moved inside the lock; a read outside it would leave the window open.
- **The lock, not a POST-side re-check.** A re-check in the create
  before `createProvider` would close one ordering only, and would still
  admit the profile for a row that a delete had removed; the lock closes
  create-then-delete and delete-then-create together, with no new
  window, no new config key and no schema change. Both gateway deletes
  stay `allowMissing` and the row is still deleted last, so a retry
  after any partial failure converges; the `store.delete` false branch
  stays as the cross-pod fallback (404).
- **The teardown is one helper.** `teardownCredentialProvider`
  (`apps/backend/src/credentials/teardown.ts`) owns detach (opt-in,
  `{ sandboxName }`, #248) → provider → profile, fail-fast by default,
  `continueOnFailure` for the create compensation. It never acquires the
  lock (holder-callee, #179's non-reentrancy contract), never logs and never
  throws.
- **A queued delete is refused, not deferred.** A DELETE waiting past
  `AGENT_LOCK_WAIT_TIMEOUT_MS` answers the shipped `409 agent_busy`
  (vocabulary unchanged) and its queued closure is cancelled — it wrote
  nothing, so a retry starts fresh.
- **Accepted residuals.** A credential DELETE now waits behind lifecycle
  operations and a credential POST: its holder span is the three teardown
  RPCs (each bounded by `GATEWAY_RPC_TIMEOUT_MS`), and the wait bound plus
  that span stays inside `route.timeoutSeconds` (30 s + 3 × 15 s ≤ 75 s,
  130 s configured; `deployment.md` § `agentRuntime.lockWaitMs`). The lock
  stays in-process, so #179's cross-pod rollout window applies unchanged.
  The `orphans` sweep remains the remediation for leaks a pre-fix build
  left; it is no longer the only path for new ones.
- **Invariants 3/6 hold.** No new log line, response body, error message
  or persisted material: the delete's error logs still carry
  `{ agentId, providerName, step, code }` — names and the SDK's
  `errorCode` (non-secret identifiers) — the 502 body is the fixed
  `credential_delete_failed`, and the helper has no logger at all. The
  route's auth surface is unchanged (invariant 4).

## Amendment 2026-11-27 — the console never enables or pre-flights gateway credential admission (#212)

Context: the console composes every composed sandbox host (baseline,
typed, shared-provider, approved) as an L4-only endpoint in the
`agent-allow` rules (`protocol: ''`), and a credential's hosts stay
provenance — never a composed rule (§ Amendment 2026-11-11, #177). The
gateway then refuses a create whose composed policy pairs an L4-only
rule with a credential for that host, and the console cannot see the
gateway's inspection configuration or stand in for it.

Decision:

- **The console admits the provider attach and never composes the
  escape hatch.** Attaching a shared provider, or relaying a
  credential, whose host is also credentialed answers 200; the refusal
  arrives on the next create leg — a start of an absent sandbox, or a
  recreate. No composed sandbox rule carries
  `allow_uninspected_credentials`, and no credential is admitted or
  refused on the basis of a host's inspection state. (The
  `github-https` provider profile's own
  `allow_uninspected_credentials` flag governs that profile's endpoint,
  not the composed rule.)
- **Never pre-flight admission.** The console does not probe the
  gateway to learn whether a host is inspectable: the check would need
  a real sandbox create, would widen the write surface before any
  commit, and would still read a configuration the console does not
  own.
- **Admission is an operator act.** L7 inspection, or the
  `allow_uninspected_credentials` escape hatch, is gateway
  configuration the operator sets per the gateway's own policy
  reference — documented in `deployment.md` § Credentialed hosts and
  L4-only rules (#212) — never by the console and never in chart
  values.
- **The create legs alone classify the refusal.** `mapCreateError` —
  not `mapError`, which also serves stop and delete — maps it to
  `502 credential_rule_l4_only` with one fixed remedy sentence naming
  both remedies. Both stable message clauses are required (`uses
  L4-only` and `allow_uninspected_credentials`) on the console-side SDK
  error (`rpc` code), never on a gateway log line: a reworded gateway
  message degrades to the generic `502 agent_runtime_failed`, never a
  guess.
- **The gateway's own text never reaches the client.** It rides
  `err.cause` into the request log only; the body is the fixed
  sentence (invariant 3, CWE-209). The SPA surfaces the server copy
  verbatim for that code — Start and restart share the one
  `mapLifecycleError` branch — so exactly one wording exists.

Rejected:

- **Silently setting `allow_uninspected_credentials` on the composed
  rule.** It is the security-sensitive escape hatch the gateway
  requires to be explicitly approved; a user's create must not grant it
  on that user's behalf, and the console cannot know which hosts need
  it.
- **Probing admission before the attach.** The probe is a create, it
  reads configuration the console does not own, and it turns a metadata
  write into a sandbox lifecycle operation.
- **Echoing the gateway's message to the client.** It is gateway-owned
  and unstable, and invariant 3 / CWE-209 keep it out of the body.

Consequences: L4-only + credentialed is a documented deployment
prerequisite — on such a deployment every create leg of that agent is
refused until an operator changes the gateway policy or the provider is
detached, and the console's 502 names the remedy. The actionable answer
depends on the gateway keeping its two message clauses; a rewording
degrades to the generic 502, still sanitized. The
composer-approval/operator surface — showing composed credentialed
rules and letting an operator approve them — remains a follow-up, not
part of this amendment.

## Amendment 2026-11-30 — the substitution host can be a console-owned proxy (#230)

The ccbox MaaS credential may now be substituted at the chart's opt-in
`maasProxy` Route instead of MaaS itself. The host is `maasProxy.host` — the
chart renders it as the Route's `spec.host` and computes the shared-env
`JUKEBOX_ANTHROPIC_BASE_URL` from the same value (dev-install's default is
`<release>-maas-proxy-<namespace>.<apps-domain>`, but any host the router
serves is valid). The Route serves `path: /maas`; the ccbox provider
profile names the same host with `path: /maas/v1/**`. The proxy forwards
`Authorization` verbatim to the fixed `sharedEnv.data.JUKEBOX_LLM_BASE_URL`
upstream, having inspected it only for the `Bearer` scheme prefix (any
other scheme gets a local 401 with no upstream call); it never decodes,
logs, stores or caches the value, and it serves no path but
`POST /maas/v1/messages`. The § Amendment 2026-11-11/#177 checks are
unchanged and still load-bearing — a deployment whose admin ceiling is not
open must admit the proxy host, or the create-time 400 / compose-time attach
refusal stands — and the provider profile remains the enforcement point for
connect-time egress and value substitution. The console's relayed-credential
composer is untouched and still fixes `port 443, /v1/**`
(`apps/backend/src/credentials/profiles.ts`), so a console-relayed ccbox
credential cannot reach the proxy: the platform provider
(`m8-ccbox-claude-maas`) is the supported path until #302 lands.

## Amendment 2026-11-30 — exposed services are proxied by the console (#113, 10.7)

S12 (`docs/project/spikes/S12-service-expose.md:416-425`) settled exposure
as hypothesis A: the raw service URL is unauthenticated in both
`ServiceAuthorizationMode`s, so the console session must be the only gate.
Implementation:

- The console's own OIDC service credential calls `ExposeService` (create
  inline via the create request's **top-level** `serviceExposures` — the
  proto field is `CreateSandboxRequest.service_exposures = 9`;
  `SandboxSpec` has none, so a spec-nested value is silently dropped — and
  re-adopted on start by `ListServices`); no credential value is stored,
  logged, echoed or relayed. The numeric proto
  `ServiceAuthorizationMode.STRIP` is set explicitly (the package-root enum
  is the string variant and would serialize to NaN). The exposed address is
  resolved `applicationUrl` → `url` → `gatewayUrl` (#321: on gateway 0.1.10
  with gateway service routing and no public application address,
  `applicationUrl` is empty by design and the routed host is in
  `url`/`gatewayUrl`); a candidate whose hostname is the console's
  configured gateway address — the `domain: false` shape — is never dialled.
- The console reverse-proxies the service at `/apps/:agentId/*`, HTTP and
  websockets, under the Keycloak session. Authorization is the same
  `loadAgentForUser` matrix as every agent route (strangers get the
  indistinguishable 404), per request, before any gateway read or dial;
  status before endpoint resolution; an endpoint is proxied only when its
  `sandboxId` equals the id of the agent-labelled sandbox found by the
  cached sweep. The session cookie is never forwarded upstream and every app
  `Set-Cookie` is forced into `/apps/<id>/` — except a `__Host-` cookie,
  which browsers reject unless `Path=/` and no `Domain`, so it keeps
  `Path=/` (visible to sibling app prefixes; an accepted residual). A
  failed start warm-up is non-fatal and is **not** retried by the proxy
  (`decide` is read-only: it adopts a listed endpoint but never
  re-exposes), so the app answers 503 `app_unavailable` until the next
  start/recreate.
- **Same-origin known limitation (owner decision 2026-11-30, accepted for
  0.6.0).** Agent-controlled app code served under `/apps/:agentId/` runs on
  the console origin and can call `/api/*` with the viewing user's session
  and read `localStorage`. This is inherent to hypothesis A. The
  mitigations (httpOnly session cookie never forwarded, cookie paths forced
  into the agent prefix, a new tab with `rel="noopener noreferrer"`, never
  framed, explicit user action) reduce neither `/api` authority nor
  DOM/localStorage access. A separate-host design (wildcard DNS + SAN) is
  the documented alternative if this is ever revisited.
- No `auditWrite` on the proxy path: it is a transport pass-through
  (ADR-015 § Amendment 2026-11-30).

## Amendment 2026-12-01 — the Responses translator (#125)

The console-owned proxy of the 2026-11-30 amendment gains a second path,
`POST /maas/v1/responses`, translating a Responses request into one
`/v1/chat/completions` request and the chat SSE stream back into Responses
SSE events. It changes nothing about the credential channel:

- **Same bearer boundary, same one upstream.** The bearer the OpenShell
  supervisor substitutes is inspected once for the `Bearer` scheme prefix
  and forwarded verbatim; it is never decoded, logged, stored or cached. The
  upstream is the fixed `sharedEnv.data.JUKEBOX_LLM_BASE_URL`, never a
  caller-named origin, and local errors carry constant envelopes only — an
  upstream error's text is never relayed (the translator's failures use a
  fixed `error:{code, message}`).
- **Stateless by construction.** The translator keeps no response store and
  no `previous_response_id` support: the client replays the conversation in
  `input` every turn, and a request that asks for state is a local 400. No
  credential or prompt is persisted anywhere.
- **cxbox's relayed-credential path follows the same key.** codex appends
  `/responses` to its `base_url`, which the term shim takes from
  `JUKEBOX_ANTHROPIC_BASE_URL` when the chart computes it; the cxbox
  provider profile therefore names `/maas/v1/**` exactly when the proxy is
  enabled and `/v1/**` otherwise. The profile remains the enforcement point
  for connect-time egress and value substitution, and the 2026-11-11
  admin-ceiling checks are unchanged.

## Amendment 2026-12-02 — one correlated approvability exception: an L4 plain host:port draft may carry enforcement UNSPECIFIED (#249)

Context: gateway denial drafts carry `enforcement: UNSPECIFIED` (the M14
0.1.5 live sweep and the 2026-12-02 0.1.11 probe); #178 refused that field
for every caller, so approve was unreachable and `agent_approved_rules`
stayed empty. The 2026-11-27 source reading found the draft builder's L4
arm emits `protocol ''` with unset enforcement, and `parse_l7_config`
returns `None` without an L7 protocol, so the gateway does not consume the
field for a plain host:port rule. The 0.1.10 checkpoint could not run
(#283/S17: no chunk drafted); 0.1.11 fixed the broker and the denial
pipeline, so the hard gate ran there.

Evidence (2026-12-02, `aj-dev`, gateway 0.1.11 chart rev 6, CLI 0.1.11
from the release tarball with sha256 verified over mTLS + OIDC device
grant, console image `dev-7ae47da@sha256:8fd668de…7485`, node kernel
5.14.0-570):

- The console pending list for a real agent carried
  `endpoints: [{host, port, enforcement: "UNSPECIFIED"}]` and
  `unapprovableFields: ["enforcement"]` — i.e. `protocol ''`, empty
  `allowedIps`, `tls`/`access` `UNSPECIFIED`, no rules, no extras.
- In a disposable bare sandbox (`probe249`, no-network policy),
  `api.github.com:443` and `www.google.com:443` were denied before the
  approval. Approving the `api.github.com` chunk through
  `openshell rule approve` — the same `ApproveDraftChunk` RPC the console
  facade calls; the pre-change console route refuses the shape by design,
  a recorded method substitution — returned
  `OK Chunk approved. Policy version: 2, hash: 0d4e2b0ee621`.
- After: `api.github.com:443` connected; `www.google.com:443` still got
  `Permission denied` at connect time; a fresh denial
  (`api.anthropic.com:443`) drafted a new pending chunk.
- The console route itself was not exercised pre-change. Report
  `.omp/reports/live-probe-249-l4-unspecified.md`; raw outputs
  (uncommitted; the raw outputs were kept in a gitignored work area at the time — see S17 and lessons.md for the probe verdicts).

Decision:

- **One correlated per-endpoint exception.** An endpoint with
  `protocol ''` may carry `enforcement 'UNSPECIFIED'` and the request is
  approvable; both fields are read from the same endpoint's review.
- **Everything else still refuses** 400
  `network_request_unapproved_field` for every caller, admins included:
  `AUDIT` anywhere, `UNSPECIFIED` with a non-empty `protocol`, non-empty
  `allowedIps`, a non-empty `protocol`, `tls`/`access` off `UNSPECIFIED`,
  L7 `rules`, any other populated proto field.
- **No UI change.** `unapprovableFields` is the single approvability
  source (invariant 8). The accepted endpoint carries
  `enforcement: 'UNSPECIFIED'` on the wire for information; `protocol`
  never rides it.
- **No DB change.** Approve records host/port/binaries plus chunk/approver
  metadata; the endpoint's `enforcement` never enters the DB.
- **No post-approve re-apply.** The gateway holds `UNSPECIFIED` until the
  next composition writes `ENFORCE` (`composeNetworkPolicies`,
  `apps/backend/src/gateway/client.ts:124`) — the accepted window of the
  owner Decision 2026-11-28. The console never sets `enforcement` and
  never calls `EditDraftChunk`.

Rejected:

- **A chunk-level exception** (`supported.some(...)` or a post-loop
  delete): one clean endpoint must not excuse another endpoint's field.
- **Accepting `AUDIT` anywhere or `UNSPECIFIED` on any non-empty
  `protocol`.**
- **The `EditDraftChunk` rewrite** (facade + route + shared type + UI —
  held as the fallback only if the probe had failed).
- **Re-applying the composed policy immediately after approve.**

Consequences: a real gateway draft is approvable, so #193's show/revoke
gets its first real rows and #112 can build on this verdict; #112 must not
add a second approvability check; a future gateway/source change to the
draft builder or `parse_l7_config` needs a fresh live probe.

## Amendment 2026-12-03 — gateway-global advisor settings; the guide files stay absent (#112, #335)

Context: the 2026-11-02 bullet above ("0.1.6+ expectation") and its
2026-11-29 correction were written against 0.1.5/0.1.10. On 0.1.11 the
surface is real but partial: the W0.5 probe (2026-12-03, `aj-dev`,
gateway 0.1.11, console 0.6.0, CLI 0.1.11, node kernel 5.14; raw output
`.omp/reports/m21/probe-0111/`) found `policy.local` 200 in a
**console-created** sandbox, a plain `POST /v1/proposals` landing a
pending L4 chunk, denial drafts held by `manual`, and `protocol: tcp` /
`tls: skip` refused 400 with no chunk. The guide files
(`/etc/openshell/skills/…`, `/AGENTS.md`) never install — upstream #3698,
read-only supervisor rootfs. The console service principal **is**
authorized for the gateway-global write (`client.raw`, revision 8 → 9 →
10, restored).

Decision:

- **Enablement is two gateway-global settings**, written through the
  console facade's `UpdateConfig` (`global: true`; no workspace scope,
  sandbox or policy): `agent_policy_proposals_enabled=true` and
  `proposal_approval_mode=manual`. The `install.sh settings` step
  converges them after `console` and before `profiles`/`verify`, reads
  before writing, reads back, and exits 1 on residual drift; a second run
  is `unchanged` with an equal `settingsRevision`.
- **No other mechanism.** No chart `gatewayConfig` key, no
  `AgentCreateRequest` settings field, no console UI/API toggle, no
  other approval mode anywhere. Nothing writes a setting at sandbox
  scope, so no sandbox can disable the advisor or change the mode.
- **Approvability is unchanged.** #178's refusal and the 2026-12-02
  amendment's single L4 `UNSPECIFIED` exception remain the only rules;
  this amendment adds no second check.
- **The Admin copy states the limitation**: proposals are drafted and
  held for manual approval; the in-sandbox guide is not installed on
  this gateway (#335).

Consequences: the step targets 0.1.11, and nothing skips it automatically
on a 0.1.5 rollback — the runbook excludes `settings` there because the
step's behaviour on 0.1.5 is not proven (S11 recorded both setting keys
as real on 0.1.5 while the in-sandbox surface was absent), and a failed
RPC aborts the run via `set -e`; a `403` for the service principal would
be a STOP (not observed on 0.1.11) with the owner-run CLI plus the
read-only `ops settings --check` as the documented fallback; the guide
limitation stays #335's, and the advisor's end-to-end approve/reject
path is exercised by #112's live rows on top of #249's exception.

## Amendment 2026-12-03 — the in-sandbox policy-advisor guide is never installed (#335, #283, S17)

Context: the advisor's two halves were undifferentiated through 0.1.10
(the 2026-10-22 amendment and its 2026-11-02/2026-11-29 corrections).
0.1.11 fixes the broker/denial half (#295) and its 2026-12-02 re-probe
separated the halves for the first time.

Evidence (`aj-dev`, gateway 0.1.11 chart rev 6, CLI 0.1.11, node kernel
5.14.0-570, 2026-12-02; S17 policy-advisor re-probe evidence and
`docs/project/spikes/S17-policy-advisor-0.1.10.md`):

- `GET http://policy.local/v1/policy/current` answers 200 in a sandbox
  created after the settings were enabled (#283; and in a
  console-created agent sandbox, M21 W0.5, 2026-12-03).
- Two out-of-policy hosts produced two pending L4 plain host:port draft
  chunks with `enforcement: UNSPECIFIED`, held by
  `proposal_approval_mode=manual`; the #249 exception makes that shape
  approvable through the console.
- The guide files (`/etc/openshell/skills/policy_advisor.md`,
  `/etc/openshell/skills/policy-advisor/SKILL.md`, `/AGENTS.md`) are
  absent both when the flag is already on at create and after a timed
  `false → true` toggle (rev 7 → 8) whose supervisor log shows
  `Setting changed … old:false new:true`, `agent-driven policy proposals
  toggled`, then `WARN … Failed to install sandbox agent skill on
  toggle-on`.

Decision:

- The API/draft half is supported and approvable; the guide half is
  absent in every mode and no configuration closes it.
- `skills::install_static_skills()` runs only on the toggle and writes
  the supervisor process's own `/etc`
  (`crates/openshell-supervisor/src/config_runtime.rs:1606`); the
  supervisor Pod is `readOnlyRootFilesystem: true` and distroless.
  Upstream `ai-openshell/openshell#3698` is closed `not_planned`.
- The console does not duplicate the upstream guide text and does not
  add a filesystem-policy or mount exception in M21. #112 ships the
  enablement machinery and the manual-only guarantee without a
  guide-presence row; a console-delivered guide would need its own issue
  and a feasibility checkpoint.

## Amendment 2026-12-18 — the /apps proxy is off by default (#606)

Context: a harness web UI proxied under `/apps` runs on the console's
own origin, so page JavaScript on `/apps/:agentId/` can `fetch('/api/*')`
as the viewer. The owner accepted this for 0.6.0 when agents required
manual approval, skills came only from the catalog, and shares were
limited. Since then agents run without approval by design, skills arrive
from offering repositories, and agents are shared widely: the sandbox
is the protection and this surface is a way around it. No shipped
harness declares an `exposedPort`, so the surface only opens when an
administrator adds one to a catalog row.

Decision: the chart value `console.apps.enabled` (env `APPS_ENABLED`)
defaults to `false`. When off the backend answers every `/apps/*`
HTTP/websocket request with `404 app_not_found` before any catalog or
gateway work, `agentExposure` never emits an `appPath`, and the frontend
offers no \"Open app\". Turning it on restores today's behaviour.
A deployment that needs the feature must first move the proxied app to
its own host with its own sign-in handoff — a separate design tracked
as future work. Until that host exists the console default stays off.

Consequences: with the proxy off the console sends no app bytes and
the page's origin threat is absent; a deployment that enables it
accepts that a page under the console origin can call the console API
as the viewer. The separate-host design removes that origin sharing and
must land before the default ever flips. The previous installation
note (\"must not expect `/etc/openshell/**` …\") still applies for the
policy-advisor gap and is owned by #335/#112.

## Amendment 2026-12-22 — mid-session GitHub access on a running agent (#635, #636, M43, ADR-021)

Context: the relay was "relayed once and referenced by name afterwards" (delete+create, next create only). M43 needs a grant that lands mid-push with no restart: the same per-agent provider slot receives its minted installation token (or a PAT) in place. The App/secret custody of ADR-020 stays.

Decision: the console relays a value into an **existing** provider instance with `updateProvider` (`credentialExpirationTimes` set to GitHub's `expires_at` for App tokens, unset for a PAT). The provider was attached at creation (sentinel until the first grant) and the supervisor's placeholder-substitution carries the new value on the next handshake. If S26 Q1's live row proves that a running `git` never sees the update, the card shows "restart needed" and the **next** `git` (new process) carries it — the one-retry fallback of S26. A PAT follows the same slot; the token service skips that agent. The write is audited once per grant with ids only (`github.grant`, `github.pat_relay`).

Consequences: the `POST /api/agents/:id/credentials` delete+create path stays for harness/LLM credentials (rotation semantics unchanged); GitHub on-demand is the only path that mutates a live provider. The session channel gains the one new frame type the helper speaks over (ADR-021 §7; protocol version bump). Every agent now composes its GitHub provider's network rules at creation.

Evidence: S26 (desk verdict 2026-12-22, live rows OWED), ADR-021.
