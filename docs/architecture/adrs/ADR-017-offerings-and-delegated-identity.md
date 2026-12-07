# ADR-017 — Provisioning from offerings and delegated identity: a bearer caller that is never an admin, an offering that pins its release

Status: decided (2026-12-06, M25) · implements #364 (25.1), #365 (25.2), #366
(25.3), #367 (25.4) · amends ADR-011 (the bearer path) and ADR-010
(the recorded release) · builds on ADR-007 (Keycloak as issuer), ADR-012
(credential relay, invariant 3), ADR-015 (audit lines) and invariant 5
(the digest pin) · evidence: spike
[S20](../../project/spikes/S20-delegated-identity.md) (verdict go), the owner
decisions of 2026-12-03/04 in
[`docs/project/plans/phase-5.md`](../../project/plans/phase-5.md) § Decisions
and § Product defaults, and the code cited per decision on
`milestone/m25-offerings`.

## Context

Phase 5 turns "create an agent" into "provision one from an offering": a
document that pins an image, resources, an OpenShell policy baseline and
skill revisions, and that may arrive from outside the console — a
caller-supplied body, or a reference into an approved repository at a
pinned commit. Two audiences need it: a person in the console, and a
trusted client acting for that person (the Record Store concierge later,
a test client in M33).

Three things had no home in the existing records. ADR-011 says every
`/api/*` route needs a console session cookie and admins are the members
of one Keycloak group; it does not say how a machine client acting for a
user authenticates, nor what such a caller may do. ADR-010 says an agent's
image, resources and policy come from the harness catalog and that the
platform composes the sandbox policy (invariant 2); it does not say what
happens when a definition outside the console claims an image, resources
and a policy of its own. And the idempotency rule ("the key identifies one
creation request; the client's code produces it, never a model") was taken
by the owner on 2026-12-03 but had no record.

One rule runs through every decision below: **the console validates what
it will run, and records what it validated.** A caller names a source,
never a URL; a definition is checked against a vendored contract before it
is trusted; the release an agent was created from is recorded on the agent
and composed on every create/recreate, so a later catalog edit or pin bump
can never silently move it; and a policy an offering declares is a checked
declaration layered under the platform's composer, never a replacement.

## Options

1. **A delegated caller reuses the console cookie/session flow.**
   Rejected: a machine client has no browser, and minting a session for it
   would give it the whole `/api/*` surface, admin routes included, instead
   of a reviewed subset.
2. **Bearer tokens accepted on every route, authenticated by `aud`
   contains.** Rejected: S20 measured Keycloak's fallback login token
   carrying `aud: ["account", …]`, so an audience-contains check would
   admit it, and an unreviewed route surface is what the allow-list exists
   to prevent.
3. **Definitions fetched from a caller-supplied URL, or from any
   branch/tag of an approved repository.** Rejected: a caller-supplied URL
   is SSRF with a body, and a movable ref makes the recorded "release" a
   guess and defeats the cache's immutability premise.
4. **Trust the definition because a caller says it is valid; trust the
   live catalog at create time.** Rejected: external input is validated
   here against the contract's own rule set, and the catalog is a curation
   layer administrators edit — an offering agent must compose from the
   release it recorded, not from what a catalog row says today.
5. **The offering's policy replaces the platform policy.** Rejected: it
   would let a document widen the sandbox's write surface or open its
   network, which are the platform composer's jobs (invariants 2 and 5).
6. **A caller-supplied document as the base form, with a reference as a
   convenience (chosen).** Owner decision D5, 2026-12-03; the reference
   form feeds the same validator.
7. **One idempotency record per (owner, key) carrying the request's hash
   (chosen)** rather than a name-based dedupe or a `replicate`-style
   check: two deliberately identical agents are two requests, and only the
   client's key can say which a retry is.

## Decision

### 1. The delegated bearer path and its allow-list (amends ADR-011)

1. **Both settings or neither.** The path exists only when
   `AUTH_DELEGATED_AUDIENCE` and `AUTH_DELEGATED_CLIENTS` are both set
   (chart `console.auth.delegatedAudience` / `.delegatedClients`); one
   alone is a boot error, and with both unset every `Authorization` header
   is ignored exactly as before (`apps/backend/src/auth/config.ts`
   `parseDelegatedConfig`).
2. **Exact audience, allow-listed `azp`, realm signature.** The token is
   verified against the realm JWKS (RS256, `iss = AUTH_ISSUER`, `sub`/
   `exp`/`iat` required, 30 s clock skew). The audience must be **exactly**
   the configured one: a bare string equals it; an array is accepted only
   as one element equal to it — any extra member (the fallback login
   token's `account`) is refused. `azp` must be in the configured client
   list. This is S20's stricter rule, adopted as a dated owner decision
   (2026-12-06) over the spec's "audience contains"
   (`auth/oidc.ts` `verifyDelegatedToken`).
3. **Route allow-list by matched pattern.** `BEARER_API_ROUTES` keys
   `"METHOD <matched route pattern>"` beside `PUBLIC_API_ROUTES`
   (`auth/plugin.ts`); a route becomes delegable only by a reviewed code
   change. Matching uses the same three-path resolution as the one gate
   (raw, decoded and matched forms): the matched route pattern must be
   keyed, and an encoded path the router would still match is refused.
   The token is verified **before** the allow-list is consulted, so a bad
   token is a 401 and never an existence oracle; a valid token on an
   off-list route, or on a path that matches no route, answers 403
   `route_not_delegable`. Shipped on the milestone: `GET /api/agents`,
   `GET /api/agents/:id`, `POST /api/agents/:id/start`,
   `POST /api/agents/from-offering` and `GET /api/agents/:id/setup`.
   Evidence: `__tests__/auth-gate.test.ts`, S20 §5–§6.
4. **A bearer caller is never an administrator.** The gate sets `via` to
   the verified `azp` on the principal, and only the bearer branch sets
   it; `isAdmin` returns false whenever `via` is present, whatever groups
   the token carries, so `rolesOf` yields no admin role
   (`auth/session.ts`). Admin rights stay a cookie-session property — two
   independent facts, deliberately: no admin route is on the allow-list,
   and the role computation refuses a bearer principal regardless.
   Evidence: `auth-gate.test.ts` matrix cases.
5. **No owner in the body.** On an allow-listed unsafe route a top-level
   `owner` or `ownerSub` key answers `400 owner_not_allowed` before the
   handler: the owner is the verified token's `sub` (`auth/plugin.ts`,
   preValidation; only bearer-admitted unsafe requests are marked).
6. **Upsert and audit.** Verified claims upsert the `users` row (display
   names and the last groups snapshot — the row a login writes, never an
   identity store), and every request's child logger carries `actor`, the
   actor's name, the admin flag and the calling client (`via`), so every
   handler, audit and completion line names both caller and client
   (ADR-015).
7. **The cookie path is untouched.** Cookie verification stays
   `onlyCookie: true` with its own HS256 session JWT; the bearer branch
   runs only when the path is configured and the request carries
   `Authorization: Bearer …`, in which case the cookie is ignored. The
   unsafe-method Origin rule continues to apply to cookie callers and
   never to bearer callers, which carry no ambient credential. Public
   routes keep their public behaviour whatever header they carry.

### 2. Where offering definitions come from, and why the console validates them

1. **Sources are platform configuration, never caller input.** Approved
   repositories and the trusted discovery location come from
   `OFFERING_SOURCES` / `OFFERING_DISCOVERY` (`offerings/sources.ts`,
   `config.ts`). A caller names a repository; the console canonicalises it
   (`https://github.com/<owner>/<repo>`) and either finds that exact
   configured entry or answers `source_not_approved`. The fetch URL is
   built from the **configured** string plus a 40-character commit and a
   repository-relative path, never from the caller's bytes.
2. **One fixed outbound host set, one pinned commit.** Only `github.com`
   sources are accepted today, mapping to the single raw-content host
   `raw.githubusercontent.com` (`OFFERING_RAW_HOST`). `revision` must be a
   full 40-character commit (`isOfferingRevision`); a branch, tag or short
   hash is refused as `offering_invalid` rule `revision_pin` before any
   network call. A non-GitHub source is refused at config load, never
   silently fetched elsewhere.
3. **A bounded fetch.** One HTTPS GET per (repository, commit, path), no
   redirects followed, an inactivity timeout plus a wall-clock deadline
   (default 10 s), a byte cap (default 256 KiB, hard ceiling 4 MiB), at
   most four concurrent fetches, and a cache bounded by entry count and
   bytes (`offerings/fetch.ts`). A private source's token is read from its
   mounted-Secret file **path** (the `AUTH_CLIENT_SECRET_PATH` pattern),
   registered with the credential scrubber and never logged or returned
   (invariant 3). Upstream status text and response bodies never enter an
   error or a log line.
4. **The contract is vendored at a pinned commit.** The four Record Store
   schemas are copied JSON-equivalently from `rh-aiservices-bu/record-store`
   at commit `df1085a36595f14b98504a726b39d13dceebbc75` (contract v0.2,
   2026-12-04), read from disk and compiled with `ajv` on the **first**
   validation and cached for the process (`loadOfferingSchemas`,
   `offerings/schemas.ts`; no boot-time caller) — a corrupted or missing
   copy throws on that first validation instead of ever passing a
   definition, so an operator sees a first-request failure, not a
   restart-time refusal. The provenance and refresh procedure are in
   `offerings/schemas/README.md`.
5. **Validation order is part of the decision.** Size cap; strict YAML
   parse with a capped alias count (a parser message never reaches the
   caller); `apiVersion`/`kind` header (an unknown `apiVersion` is refused
   by name, never read as a later version; `mode: example` catalogues are
   always refused); the contract's structural cross-field rules on the
   parsed document **before** the schema (a refusal still names them, and
   a future schema refresh cannot silently drop the console-side check);
   the vendored JSON Schema; then the typed cross-field pass, including
   `interface.primary` ∈ `interface.supported` (`offerings/validate.ts`).
6. **Task-input `pattern` is a bounded subset.** Caller-supplied regex run
   by the JS engine is accepted only in a backtracking-free subset
   (≤256 characters, no alternation/lookarounds/backreferences, bounded
   repeats, a choice-point and work bound). Anything outside is refused by
   rule name; a full RE2 engine is not a dependency M25 takes.
7. **Typed errors, console words only.** One `OfferingError` with codes
   `source_not_approved`, `offering_not_found`, `offering_invalid` (sorted
   rule names), `offering_unsupported` (dotted requirement, and where the
   contract allows the unsupported value) and
   `offering_source_unavailable` (retryable). Messages are the console's
   own words — never an upstream body, a document value or a token. Route
   mapping: the first three are 400, `offering_unsupported` 422,
   `offering_source_unavailable` 502.

**Why the console validates rather than trusting the source:** the source
is a hosting choice, not a trust anchor. The Record Store contract is the
validation contract; an approved repository at a pinned commit proves what
bytes arrived, not that they are a runnable definition. The console
compiles the vendored schemas and applies the cross-field rules itself, so
a source repository compromised, mis-tagged or simply ahead of the
contract cannot make the console compose a sandbox from an unvalidated
document. Evidence: `__tests__/offering-validate.test.ts`,
`offering-fetch.test.ts`.

### 3. What is recorded on an agent (amends ADR-010)

1. **Migration `025` records the release.** Seven additive, nullable
   columns: `offering_id`, `offering_version`, `offering_source` (jsonb),
   `image_pin`, `runtime_resources` (jsonb), `policy_baseline` (jsonb),
   `skill_revisions` (jsonb array). The CHECK is all-null or **all seven**
   set (tightened from the spec's "first five": a release without its
   checked baseline or skill revisions is the half-filled row the guard
   exists for), and the object columns must be JSON objects and the
   revisions a JSON array — `jsonb 'null'` is not SQL NULL. The columns
   are additive and re-runnable. Migration `027` adds
   `agents.offering_connections` (the connection declarations `GET
   /api/agents/:id/setup` still needs after the request body is gone),
   `offering_pending_openings`, `offering_attach_failure`,
   `offering_allowed_hosts`, `offering_hosts_error` and
   `offering_start_error`. *Flag:* the spec expected `025` for the release
   and `026` for the ledger; the ledger ships as
   `027-provision-requests.sql` (`026-agent-runtime.sql` lands with M26, so
   that lane's later migrations are `028`–`031`).
2. **The recorded release is the runtime on every create and recreate.**
   `resolveAgentRuntime` (`agents/runtime.ts`) uses the recorded
   `image_pin`/`runtime_resources` when present: image, CPU/memory and the
   PVC size (`agents/pvc-heal.ts` reads `offering.runtime.volumeSize`). The
   recorded image is re-checked against `HARNESS_IMAGE_PATTERN` and the
   deployment's approved registries; the recorded resources and interface
   against the same patterns the admin catalog PUT enforces. On the
   **create/recreate** surface that re-check runs inside
   `resolveAgentRuntime`, whose `OfferingError` the composer maps to the
   sanitized **502 `agent_runtime_failed`** (`agent-runtime.test.ts`); the
   **422 `offering_unsupported`** is the *provision-time* refusal (the
   direct `accept.ts` checks). Either way a value that no longer passes
   fails closed — never a silent catalog substitution.
3. **Catalog drift does not reach an offering agent.** A catalog edit or a
   compiled `DEFAULT_HARNESS_CATALOG` pin bump applies to agents created
   the old way; an offering agent keeps the release its row recorded,
   recreate included. This narrows ADR-010's "catalog edit applies to the
   next create" rule for offering agents: their pin is immutable content.
4. **Approved registries are a platform setting.**
   `OFFERING_APPROVED_REGISTRIES` (default
   `quay.io/rh-aiservices-bu/agents-jukebox-images`) is a
   registry/repository prefix list; an image must extend a prefix with
   `/<repository>:<tag>@sha256:<digest>`, compared with the trailing slash
   so `quay.io/team-a` cannot approve `quay.io/team-ab`. The digest pin
   stays the supply-chain guarantee (invariant 5); the registry is the
   operator's choice (ADR-010 #197 amendment). An empty list refuses every
   offering image, never all images.
5. **The baseline is a checked declaration, not a replacement.** An
   offering's `openshell.policy` is validated against the platform
   composer's default (`policy/offering-baseline.ts`): `landlock.
   compatibility` stays `hard_requirement`; every platform read-only and
   read-write path is present; the baseline adds no read-write path the
   platform default does not grant; `networkPolicies` must be empty
   (composer-owned, `policy/network.ts`). The administrator's override is
   deliberately outside the comparison. The same validator runs on every
   create/recreate, so a corrupted stored baseline is the typed refusal
   (mapped there to the composer's sanitized 502 `agent_runtime_failed`),
   not a TypeError. The strict reading is the owner decision of
   2026-12-04.
6. **The recorded source says how the definition arrived.** A fetched
   document records `{ repository, revision, path }`; a supplied document
   records `{ source: 'unverified', sha256 }`. A catalogue entry's
   identity (`metadata.id` / `release.version`) is checked against the
   reference when the caller supplies one (`id_mismatch`/
   `version_mismatch`). Recorded rows carry no credential, token or
   provider value — invariant 3. Evidence: `agent-runtime.test.ts`
   (the byte-identical old-way branch and the offering branch).

### 4. The idempotency rule (#367)

1. **One claim-first ledger with a fenced attempt.** `provision_requests`
   (`027-provision-requests.sql`) is keyed by `(owner_sub, idempotency_key)`
   and carries the canonical request hash, a per-attempt `holder` fencing
   token, the `intended_agent_id` recorded when the agent row is created
   and the published `agent_id`. Insert-first is the whole cross-request
   gate: `executeProvision` inserts the claim with a fresh attempt token,
   and a loser reads the winner's row instead of ever running the create
   path (`offerings/provision.ts`). Every later ledger mutation is a
   compare-and-set on the holder; each mutating step after the claim (PVC
   ensure, provider replace, host write, start) re-verifies the holder
   first, so an attempt that lost its lease aborts with no side effects and
   can neither publish nor delete over the takeover.
2. **Three states and a lease.** `pending` (claimed, no agent yet),
   `created` (the agent published) and `failed` (work stopped before an
   agent was published). A heartbeat keeps the claim fresh across long
   steps; a `pending` row whose heartbeat is older than the lease is a
   crashed winner and is taken over exactly once (the atomic CAS decides
   among retries), a fresh `pending` waits the bounded window (default
   7 s) and then answers `409 provisioning_in_progress`. A `failed` row is
   re-claimed by one retry with an atomic `failed → pending` CAS; the
   losing retry answers `409 provisioning_in_progress`.
3. **Publish only when settled.** The winner moves the row to `created`
   only after every durable step and the start attempt, so a concurrent
   duplicate sees either the settled row (a pure read of the created agent)
   or `provisioning_in_progress` — never a half-provisioned agent.
4. **Adoption is by id, never by name.** A resumed attempt adopts the
   agent this ledger row recorded as its `intended_agent_id` (name and
   offering identity must still match); a **different** key using a taken
   name therefore always answers the create route's `409
   agent_name_taken` before any write — a name lookup can never adopt
   another request's agent.
5. **Delete-then-retry.** The agent FK is `ON DELETE SET NULL`, so a
   `created` row whose agent was deleted has a NULL `agent_id` and answers
   `409 provisioning_agent_deleted`: the key never provisions a second
   agent behind a deletion; the client uses a new key.
6. **Stable id, immutable request.** `provisionRequestHash` canonicalises
   the offering form (document, or reference's repository/revision/path),
   the name, the task inputs and the first task with sorted object keys and
   SHA-256 — the idempotency key itself is **excluded**, so the same key
   with the same body replays (`200`, same agent, no second create/attach/
   start) and the same key with a different body answers `409
   idempotency_conflict`. Three identical agents are three keys and three
   names. The client's code produces the key, never a model (owner
   decision, 2026-12-03).
7. **A partial failure retains the agent (201).** Once the agent row is
   committed, a provider-attach, host-write or runtime-start failure does
   **not** roll it back: the agent is published (`201` first, `200` on
   replay) with names-only setup entries — `provider`/`binding` for the
   attach, `hosts` for the host write (the recorded host list
   `offering_allowed_hosts` lets the same key resume it, and the
   `network-opening` marker is re-derived so a failed first write does not
   lose it), `start` for the harness — and the failure is recorded on the
   agent (`offering_attach_failure` / `offering_hosts_error` /
   `offering_start_error`); the same key later resumes that step. A
   failure that must roll back (volume/agent write) first **claims the
   rollback** with a holder CAS that marks its own row `failed` while
   keeping owner, key and hash (so a different body on the same key still
   answers `idempotency_conflict` throughout the cleanup), and deletes the
   agent/PVC only if it still holds the holder — no takeover can observe
   `failed` while a half-provisioned agent is being removed. The auto-start
   runs the start route's `checkRunningCap`; a cap refusal keeps the row
   `created`, answers that route's `409` body and leaves the agent created
   and stopped. Exactly **one** `agent.provision` audit line is written per
   committed request (a completed replay is a read and writes none), with
   `outcome` `provisioned`, `start-failed` or `running-cap-refused` — the
   post-commit outcomes included.
8. **The setup kinds are fixed.** `GET /api/agents/:id/setup` (and the
   provision response) reports names only, in these kinds: `connection`
   (a user connection with no matching credential), `shared-provider` (an
   unresolved required binding), `binding` (a resolved binding whose
   provider is not attached), `provider` (the providers whose attach
   failed, with the typed code), `hosts` (a failed allowed-host write),
   `start` (the last auto-start failure code) and `network-opening` (an
   offering host the admin ceiling refused; never composed).

The retry/fencing edges this section names are implemented as above; the
remaining gaps — the `shared_providers` logical `binding_ref` (#454),
the credential→connection link (#455), an actionable ceiling-refused
opening (#456), the crash window between the agent insert and the ledger
intent write (#457) and the residual retry/fencing corners (#458) — are
**tracked, not waived**. Evidence: `__tests__/provision-routes.test.ts`
(replay, conflict, concurrent winner, in-progress, lease takeover,
resume, name-taken, cap, deleted-agent, partial-failure and
holder-loss cases), `packages/shared/src/offerings.ts`
`AgentSetupMissingKind`.

### 5. The binding mapping (#367)

1. **An offering names a logical binding.** A `model` connection with
   `source: organization` carries a `bindingRef` (the contract's logical
   name; `connectionId` is the connection's own id). Nothing in the
   document names a provider instance, a host or a value.
2. **An administrator maps it by registering the shared provider.** The
   console resolves `bindingRef` against the registered shared providers
   store by **name** — `getSharedProvidersByNames([bindingRef])`
   (`agents/provision-routes.ts` `resolveBinding`) — so in M25 the logical
   binding *is* the registered provider name
   (`shared_providers.provider_name`); no separate mapping column ships in
   this milestone (#454 tracks a stored logical `binding_ref`).
3. **Unresolved is a 422, never a guess.** A required organization
   connection whose binding resolves to no registered provider is refused
   with the contract's own code, as the code emits it today: when nothing
   else is unsupported the route answers `422 binding_unresolved` with
   `requirements: ["binding_unresolved"]`
   (`ProvisionBindingUnresolvedError`); beside other unsupported
   requirements it joins them in the `422 offering_unsupported` list. (The
   final tree no longer emits a separate `configuration.connections`
   requirement — that was the earlier shape; the binding half is named
   `binding_unresolved`, and #454/#455 tighten the mapping and the
   credential link.) The setup surface reports the unresolved binding as a
   `shared-provider` entry with its `bindingRef`.
4. **Values never pass through the console (ADR-012).** The provider is
   attached through the same #342 attach guard as the shared-providers
   PUT, with the M30 `credentials/taken-env-vars.ts` collision guard. A
   refused attach does not delete the agent: it is published with a
   `provider` setup entry (the provider names and the typed code) and the
   resolved-but-unattached bindings as `binding` entries, and the same key
   resumes the attach. A user connection's `connection` entry matches a
   credential by name today (a credential whose name equals the connection
   id, because `agent_credentials` has no connection column); #455 replaces
   that convention with a real link. The setup response carries ids, names
   and binding refs — never a value.
   Evidence: `shared-registry-store.test.ts`, `provision-routes.test.ts`.

### 6. Out of scope — M33 (25.8, #371)

Skill delivery through the session channel, the first task and the setup
page are **not** decided here. Skill revisions are recorded in the release
columns but no skill is delivered in M25; the session layer (M22–M24) is
where delivery will ride. ADR-017 gains those decisions with 25.8 (#371)
in M33, in this same record and with their code. M25's gate stops at "the
agent starts"; the first task is M33's.

### 7. Evidence and gate

The code and tests cited above are the M25 evidence. The live rows (a
delegated call lists its user's agents; provisioning records the release
and pins the pod image; an unsupported offering is refused with named
rules; a recreate after a catalog change keeps the digest; an old-way
agent still works, plus the bearer negatives) run on `aj-dev` from
[`docs/development/m25-gate.md`](../../development/m25-gate.md) and are
recorded on issue #417. Any row not run is `DEFERRED (M25 gate)`, never
"passed". No release is cut here; 0.8.0 is 25.8's.

## Invariants

- **2 (volume + filesystem policy):** the platform composer still composes
  the sandbox policy; an offering baseline may only retain or narrow it,
  never widen a write path, and never carries a network rule.
- **3 (no credentials persisted):** no token, credential or provider value
  is recorded, logged or returned; a source token is a mounted-Secret path
  registered with the scrubber; the provisioning request body is never
  logged.
- **4 (nothing unauthenticated), as amended:** the bearer path is the one
  gate; every other non-public `/api/*` request still requires a session,
  and a bearer token is verified before the allow-list is consulted.
- **5 (one digest-pinned image per catalog key):** an offering image is
  registry-qualified and digest-pinned under an approved registry; the tag
  never moves the content.
- **8 (backend-enforced authorization):** the route allow-list, the
  baseline check and the per-owner claim are server-side, not UI rules.
- **9 (no conversation content):** no offering value or first-task text
  enters a log, audit or database row outside what § 3–§ 5 record.

## Consequences

- A machine client can provision and read its user's agents without a
  browser session, and cannot reach anything else, cannot become an admin
  and cannot name an owner in a body.
- An offering agent's release is stable across catalog edits and pin
  bumps; the cost is that an administrator's catalog change does not reach
  it — a deliberate trade, recorded here.
- Adding a delegable route is a reviewed code change in
  `BEARER_API_ROUTES` plus the API doc row; adding an approved source or
  registry is a deployment setting, not a code change.
- The vendored contract is a supply-chain input: a schema refresh is a
  security-sensitive change with its own checklist (`schemas/README.md`).
- The offerings module owns a second outbound trust boundary (the raw
  host); a deployment with restricted console egress must allow the
  approved source hosts (`deployment.md` § Offerings).
- An offering whose requirements this deployment cannot serve is a 422
  with requirement names, so a client can distinguish "bad document"
  (`offering_invalid`) from "this deployment can't"
  (`offering_unsupported`).

## Residual risks

- **Console egress to a source host.** `aj-dev` has open console egress;
  M25 adds no NetworkPolicy, and a restricted cluster needs the source
  host allowed (noted in `deployment.md`).
- **The binding is a name match.** A logical binding equals the registered
  provider's name; renaming a provider breaks a key that had resolved.
  A dedicated mapping is tracked as #454, not waived.
- **Token exchange depends on RHBK's standard V2** (`standard.token.
  exchange.enabled`); S20 measured it, but a realm on a different Keycloak
  distribution may refuse the exchange, which fails closed (no token).
- **A partial provision completes only by the same key.** Step failures
  after the agent row commits keep the agent published with setup entries;
  the same key resumes the attach/start, but a client that abandons its key
  leaves the agent waiting for that retry (or for the credential-save
  auto-start) — the ledger has no separate "resume anything" route.
- **A ceiling-refused opening is recorded, not actionable.** The agent
  carries the refused host and the setup surface reports it as
  `network-opening`, but the console has no API to create a gateway draft:
  the existing denial/advisor draft flow is the request path, and #456
  tracks an actionable approval request.
- **Source tokens have no rotation story of their own** here; they follow
  the mounted-Secret pattern of the database and client secrets.
- **Catalog drift for old-way agents remains by design** (ADR-010): this
  record narrows it only for offering agents.

## Amendment notes applied to other records

- **ADR-011** — `· amended 2026-12-06 (#417): the delegated bearer path
  (ADR-017)` plus § "Amendment (2026-12-06, #417 — the delegated bearer
  path)": an allow-listed Keycloak access token on an explicit route list
  is the second accepted credential; the owner is the token's `sub`; the
  caller is never an administrator; the Origin rule applies only to cookie
  callers; a request carrying both cookie and bearer is treated as bearer;
  audit lines carry `via: <client>`. The cookie matrix and `onlyCookie`
  are unweakened.
- **ADR-010** — `· amended 2026-12-06 (#417): the offering release on the
  agent row (ADR-017)` plus an amendment section: the agent row may carry
  the release (offering id/version, source, image pin, offering resource
  values, policy baseline, skill revisions); recreate composes from it; an
  agent with no offering is byte-identical to today; the #197 digest-pin
  rule is unchanged.

## Future amendment

Skill delivery through the session channel and first-task semantics are
M33 additions (25.8, #371), named in § 6 and not decided in this record.
