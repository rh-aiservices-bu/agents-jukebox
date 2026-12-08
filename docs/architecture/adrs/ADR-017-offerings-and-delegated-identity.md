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
   token, the `intended_agent_id` recorded **before** the agent row is
   inserted (two-phase intent, #457) and the published `agent_id`. Insert-first is the whole cross-request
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
opening (#456) and the residual retry/fencing corners (#458) — are
**tracked, not waived**; the crash window between the agent insert and
the ledger intent write is closed (#457: the intent is written first). Evidence: `__tests__/provision-routes.test.ts`
(replay, conflict, concurrent winner, in-progress, lease takeover,
resume, name-taken, cap, deleted-agent, partial-failure and
holder-loss cases), `packages/shared/src/offerings.ts`
`AgentSetupMissingKind`.

### 5. The binding mapping (#367)

> Amendment 2026-12-08 (#455): the user-connection half is now an explicit
> `agent_credentials.connection_id` link (migration 040); see point 4.

1. **An offering names a logical binding.** A `model` connection with
   `source: organization` carries a `bindingRef` (the contract's logical
   name; `connectionId` is the connection's own id). Nothing in the
   document names a provider instance, a host or a value.
2. **An administrator maps it by registering the shared provider.** The
   console resolves `bindingRef` against the registered shared providers
   store: the logical binding names first
   (`getSharedProvidersByBindingRefs`, migration 041's
   `shared_provider_bindings`), then `provider_name` as the fallback for a
   registration made before 041 (#454, amendment 2026-12-08). One
   registration may answer several logical names; a name is unique across
   the registry; no backfill invents one. The M25 behaviour — the logical
   binding *is* the registered provider name — remains the fallback, not
   the only mapping.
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
   credential by its explicit `connectionId` (amendment 2026-12-08, #455:
   migration 040 adds `agent_credentials.connection_id`, one credential per
   connection by a partial unique index; the name-equals-connection-id
   convention remains the fallback for pre-040 rows, which are never
   backfilled). The setup response carries ids, names
   and binding refs — never a value.
   Evidence: `shared-registry-store.test.ts`, `provision-routes.test.ts`.

### 6. Skill delivery through the session channel (#368, 25.6)

The M25 release columns record skill revisions; M33 makes them real. The
delivery rides the session channel (ADR-016), never the sandbox create
spec — invariant 6 keeps secrets and caller mounts out of specs, and a
skill tree is content, not wiring.

1. **Expose, don't push.** The offering lists `skills`
   (`{id, revision, source}`); the console fetches each once and installs
   it over the agent's authenticated channel before the agent may execute
   a prompt. The host is the only writer: the console sends a manifest
   and bounded chunks; the host installer materialises the tree under the
   agent home.
2. **One pinned tarball per skill.** The transport is a single
   `codeload.github.com/<owner>/<repo>/tar.gz/<40-hex commit>` request per
   skill (owner decision, 2026-12-06, over trees + per-file raw GETs: one
   request, one cap, one integrity point). The tarball is gunzipped with
   `node:zlib` and parsed by the console's own ustar/PAX reader
   (`offerings/tar.ts`; no new dependency) — regular files only, links
   and unknown entry types refused, unsafe paths refused, path traversal
   and empty names refused, and every cap enforced while scanning.
3. **Bounded and validated.** Defaults 5 MB total, 200 files, depth 8;
   the console sends its effective `limits` in the first `install_skills`
   frame and the host enforces them under a compiled ceiling (64 MB,
   1000 files, depth 32) — a deployment may raise the caps up to the
   ceiling, never above. A missing root `SKILL.md`, a lying stream (bytes
   beyond the declared size) and an over-cap tree are typed refusals
   (`skill_path_invalid`, `skill_too_large`, `limit_exceeded`).
4. **The protocol gate.** `SESSION_PROTOCOL_VERSION` is 2. The handshake
   runs `install_skills` → chunked `install_chunk` frames (each ≤ the
   256 KiB frame cap) → a `skill_installed` ACK per skill (the real ACK id
   is `<install uuid>:<sequence>`; it never enters the outbox). The
   console's registry is **not executable** from hello until every
   recorded skill confirms for the current generation; prompts and
   `session_new` arriving earlier queue in the outbox (202, undelivered)
   and flush only after confirmation. The ACKs have their own bounded
   budget (the count of chunks sent per connection, capped at 2× the
   burst), so a 300-file skill at the production 100/s frame rate is not
   rate-limited while a non-ACK flood still closes 4412. A v1 host is
   refused at hello with `skill_install_unsupported` while still accepted
   for no-skill agents.
5. **The host installer owns the store.** Its root is anchored under the
   agent home (realpath-resolved; an escaping root is refused); the
   version store is `.jukebox/<id>/<40-hex revision>` and the discovery
   path `skillDir/<id>` is a symlink into it. Only a real directory whose
   name equals its marker's revision and whose marker names the same
   skill is replaced or removed; every level is `lstat`ed and never
   written or chmod-ed through a link; a revision change stages and swaps
   the discovery link in one `rename(2)`. Installed skills are read-only
   (directories 0444/0555, files 0444); the agent's `openCode`/`skills`
   adapter sees `<home>/.../skills/<id>`.
6. **The failure is typed and only confirmation clears it.** A rejected
   fetch, an unsupported host, a refused archive or a failed install
   records `skill_install_failed` / `skill_install_unsupported` with the
   skill id; the agent is not reported running, the error survives a
   manual Start and a provisioning retry (one conditional UPDATE, never
   an unconditional clear), and only a channel confirmation for the
   generation clears it. Setup reports the pending state as
   `{kind: 'start', code: 'skill_install_pending'}` with
   `ready: false`. Invariant 9: skill content never enters a log, an
   audit line or a database row — ids, sizes and event types do.

### 7. The first task and the setup page (#369, 25.6)

1. **Stored, then delivered once.** `first_tasks` (migration `031`,
   one row per agent, `text`/`created_by`/`delivered_at`) records the
   request's `firstTask` at provisioning. After the skill confirmation,
   one transaction creates the session (title from the offering/agent),
   appends the user message event attributed to `created_by`, enqueues
   `session_new` + the `prompt` outbox row and sets `delivered_at`; a
   reconnect or a second confirmation cannot deliver it twice (the
   undelivered row is the guard), and a failed transaction leaves it for
   the next confirmation. The text lives only in `first_tasks` and the
   session events (invariant 9).
2. **The setup page is the way each gap is closed.** `GET
   /api/agents/:id/setup` drives a page that lists every missing kind
   (the fixed list of § 4.8 plus `skill_install_pending`), renders the
   credential form for each missing connection with the credential name
   fixed to the connection id (read-only), and offers "Start and open
   chat" (a cap refusal is a clear 409 message) or "Finish later" (the
   agent stays stopped). An unauthenticated visit runs the login flow and
   returns. Saving the last required credential keeps the existing
   auto-start hook as the one path that starts the agent.
3. **Create from file.** A caller can create from a local offering
   document (JSON or YAML; the console parses YAML, so the browser sends
   the raw text): the modal shows a client-side summary (JSON only — no
   YAML parser in the browser, owner decision 2026-12-06), generates the
   idempotency key in the client and reuses it on retry, and renders the
   422 rule names. The reference client (`scripts/offering-client/`)
   does the same from a terminal, prints the key for retry and never the
   token, and supports `--status`. The guide is
   [`docs/architecture/provisioning-guide.md`](../provisioning-guide.md).

### 8. Evidence and gate

The code and tests cited above are the M25 and M33 evidence. The M25 live
rows (a delegated call lists its user's agents; provisioning records the
release and pins the pod image; an unsupported offering is refused with
named rules; a recreate after a catalog change keeps the digest; an
old-way agent still works, plus the bearer negatives) run on `aj-dev` from
[`docs/development/m25-gate.md`](../../development/m25-gate.md) and are
recorded on issue #417. The M33 live rows (a skill is installed and its
`SKILL.md` is read by the agent before the first task runs; no
sandbox→skill-source connection is open; a 300-file skill installs; the
first task opens a chat exactly once; the setup page closes each gap in
both themes; the reference client provisions with a delegated token) run
from [`docs/development/m33-gate.md`](../../development/m33-gate.md) and
are recorded on #371. Any row not run is `DEFERRED (M33 gate)`, never
"passed". 0.8.0 is cut from this milestone.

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

## Residual risks (M33 additions)

- **The tar reader is our own code.** A dependency-free ustar/PAX parser is
  a small attack surface on hostile input; it is fuzzed by the validation
  tests (paths, links, sizes, lying headers), but it is not a hardened
  library. A malformed archive fails the skill install, never the console.
- **The install ACK budget is a count, not an exact-id set.** A host that
  sends ACKs for chunks it did not receive spends the general budget at
  the cap; it can never confirm an install the console did not send.
- **An incoherent managed leaf is refused, not reconciled.** A marker
  naming another revision (a crash mid-swap on an older build, a torn
  store) leaves the leaf untouched and the install fails; an operator
  removes it. Never auto-deleted.
- **First-task delivery can wait indefinitely.** An agent whose skills
  never confirm keeps its task undelivered (the row is the guard); a
  failure after the confirmation leaves the task for the next
  confirmation, and there is no separate "deliver now" action.
- **The browser summary is JSON-only.** A YAML document created from the
  console shows name and size only before submission (no browser YAML
  parser, owner decision 2026-12-06); the server's validation is the
  authoritative check either way.

## Amendment notes for ADR-016 and ADR-015 (M33)

- **ADR-016 (session layer)** — an amendment section: the channel
  command set is fixed to `prompt`/`session_new` for console-originated
  work, `canExecute` is false until every offering skill confirms, and
  install traffic (manifest, chunks, ACKs) is channel-internal and never
  enters the session outbox.
- **ADR-015 (audit lines)** — an amendment note: the offering routes'
  existing rows (`agent.provision`; `credential.create`/`.delete` from the
  setup page) are unchanged; skill installation and first-task delivery
  write **no audit line** (channel traffic and session events, ids and
  sizes only — invariant 9, as ADR-015 § vocabulary allows).
