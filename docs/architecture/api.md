# Console API — agents

## Authentication

Every route below requires the browser session cookie described in
[`overview.md`](overview.md#console-authentication) — except the six public
routes listed there and the delegated-bearer routes below. A denied request
answers 401 `unauthenticated` before any handler runs.

**Public configuration (#380).** `GET /api/auth/info` is one of the public
routes and answers `{ mode: 'oauth', oauthLoginUrl: '/api/auth/login',
recordStoreUrl? }`. `recordStoreUrl` is the operator's non-secret Record
Store address (chart `console.recordStoreUrl`, env `RECORD_STORE_URL`);
it is absent (no key) when unset, and the SPA links `New agent` to it only
after re-checking it is an absolute `http(s)` URL. It carries no per-user
state or credential.

**Delegated bearer (#364, M25).** When the console is configured with both
`AUTH_DELEGATED_AUDIENCE` and `AUTH_DELEGATED_CLIENTS` (chart
`console.auth.delegatedAudience` / `.delegatedClients`), a trusted client
may call these routes with `Authorization: Bearer <Keycloak access token>`
on behalf of the token's user:

| Route | What the caller can do |
|---|---|
| `GET /api/agents` | list the agents the subject owns or is shared with |
| `GET /api/agents/:id` | read one such agent |
| `POST /api/agents/:id/start` | start one such agent |
| `POST /api/agents/from-offering` | provision an agent from an offering document (#367) |
| `GET /api/agents/:id/setup` | read the setup status of one such agent (#367) |

Nothing else is delegable, and the list is a reviewed code change
(`BEARER_API_ROUTES` in `auth/plugin.ts`). The token is accepted only when ALL hold: the signature
verifies against the realm JWKS; `iss` equals `AUTH_ISSUER`; the
normalized `aud` is EXACTLY one entry equal to `AUTH_DELEGATED_AUDIENCE`
(a bare string and a one-element array are the same claim shape; any extra
audience — the fallback login token's `account` — is refused); `azp` is one
of `AUTH_DELEGATED_CLIENTS`; and it is not expired (30 s clock skew
allowed). The subject is `sub`; `groups` are full Keycloak paths and
authorize exactly as a session cookie's groups do. A delegated caller is
**never** an administrator, whatever groups its token carries, so the admin
branch of `GET /api/agents` and the non-owner-admin role are unreachable
for it. The owner of anything a delegated route creates or acts on is the
token's `sub`: a delegated unsafe request whose JSON body carries an own
top-level `owner` or `ownerSub` key answers 400 `owner_not_allowed` before
the handler runs. An invalid token answers 401 `unauthenticated`; a valid
token on a non-public route that is not on the list answers 403
`route_not_delegable` — a path that matches no route is that same 403,
never a 404, and an encoded path the router would otherwise match is
refused too. The public routes listed in
[`overview.md`](overview.md#console-authentication) keep their public
behaviour whatever header they carry and never reach the bearer path. A
bearer request carries no ambient credential, so the Origin rule does not
apply to it — the Origin check continues to apply to cookie-authenticated
unsafe requests. When a request carries both the session cookie and an
`Authorization: Bearer` header, the bearer token wins and the cookie is
ignored. With the two settings unset the bearer path is off: every
`Authorization: Bearer` header is ignored, exactly as before.

**Allowed groups (#627).** With `AUTH_ALLOWED_GROUPS` set, a session or bearer
subject outside the allowed groups (and not an administrator) answers
`403 group_required` on every non-public route, including `/api/auth/me`.
Public routes (logout included) are unchanged. The `/apps` upgrade answers a
raw 403 `group_required`. A browser navigation to `/apps/<id>` by a refused
session is redirected to `/?auth_error=group_required`. Both consoles treat a
mid-session `group_required` as the end of the session and show the refusal
page. A refused sign-in also clears the browser's older session cookie. A
session cookie without a `groups` array answers 401 `unauthenticated` (#632).

**Telegram channel service credential (#390).** When the console is
configured with `TELEGRAM_CHANNEL_SERVICE_TOKEN_PATH` (chart
`channels.telegram.enabled`), the Telegram bot authenticates with
`Authorization: Jukebox-Channel <token>` on exactly three reviewed service
routes (each registration carries `config.channelService: true`; the gate
matches the route, never the request path text):

| Route | What the bot can do |
|---|---|
| `POST /api/channels/telegram/service/link-claims` | claim a one-time link code for the sending Telegram account |
| `GET /api/channels/telegram/service/link-status` | read whether one Telegram account has a link or an unexpired pending claim |
| `GET /api/channels/telegram/service/feed` | read the content-free notification feed |

The token is at least 43 characters (32 random bytes in base64) from the
existing Secret `channels.telegram.existingSecret` / `serviceTokenKey`; both
sides `sha256`-hash it and compare with `timingSafeEqual`, so there is no
length oracle and no credential value in a chart value, a database row or a
log line. A wrong or absent token answers 401 `unauthenticated`; a valid
token on any route whose registration does not carry the flag — a 404, or
even the channel's own cookie routes — answers 403 `route_not_delegable`.
Because the allow-list is the matched route's identity, a percent-encoded
alias the router decodes (`…/%66eed`, `link%2Dstatus`) is the same route:
the service credential reaches the handler, and every refusal below applies
to every spelling of the path. Fastify's auto HEAD sibling for the two GET
service routes inherits the same flag, so the gate refuses HEAD with 405
`method_not_allowed`: a HEAD can never run the feed read that advances the
poller cursor. The rule holds in the other
direction too: a session cookie (owner, stranger or administrator alike) on
a service route answers 403 `route_not_delegable`, so only the service
principal reaches the three handlers — the matched-route check runs after
the session is verified, so an anonymous request still answers 401.
The principal is `service:telegram-channel` with `via: 'telegram-channel'`,
never an administrator (`isAdmin` answers false for any `via`), never a
console session and never upserted into `users`; a channel request carries
no browser Origin, so the Origin rule does not apply. The backend resolves
the acting user from the link row on every request (ADR-019). With the env
unset the scheme is not recognized and every request without a cookie
answers 401.

## Conventions

Every route below requires the session cookie unless [§ Authentication](#authentication)
grants it a delegated bearer path (401 `unauthenticated` when
absent or invalid; see [`overview.md`](overview.md#console-authentication)).
Unsafe methods (`POST`, `PATCH`, `PUT`, `DELETE`) additionally need
`Origin` equal to `AUTH_PUBLIC_URL`, or `Sec-Fetch-Site: same-origin`
when no `Origin` header is sent (403 `origin_mismatch` otherwise). Every
audited unsafe route writes exactly one structured `audit` line after its
commit — on its success path, or on a committed-then-502 path
(`network.revoke`; the config PUT's failed live apply; the recreate's failed
create after the generation bump). A post-commit failure that pre-empts the
line is a bug (#275), not a sanctioned exception. The vocabulary is the
`AUDIT_EVENTS` table (44 events today) plus the named exemptions (logout,
term-ticket mint, the internal usage ingest below); a refusal that committed
nothing emits nothing; see [`overview.md`](overview.md#audit-logging).

The one system-to-system unsafe route outside the actor model is the
internal usage ingest (`POST /internal/usage/maas`): no user actor, counts
only, no content; it is a named exemption in
`apps/backend/src/__tests__/audit-coverage.test.ts` (ADR-015).

Every non-2xx response has the body `{ "error": { "code": "...",
"message": "..." } }`. Agent ids are lowercase UUIDs
(`AGENT_ID_PATTERN`); a malformed id behaves exactly like an unknown
one. Wire types live in `packages/shared/src/agents.ts`; the agent-config
wire types and validators live in `packages/shared/src/agent-config.ts`
(#85). A 413 (body
too large) or 415 (wrong content type) from Fastify's body parser —
which runs before any route handler — also answers with `invalid_body`
at its own status code; it never depends on the agent (a stranger and
an owner get the same 413/415 on the same oversized or mistyped
request).

Every `Agent` (and so every `AgentSummary`/`AgentDetail`) carries
`sandboxName`: the gateway sandbox name (`agent-<13 hex>`,
`AGENT_SANDBOX_NAME_PATTERN`, ≤ 19 characters — the gateway's own
routable-name cap, ADR-010 #80 amendment), a generated DB column, never
written by the app.

An agent created from an offering (#366, M25) also carries `offering`, the
release recorded at creation: `{ id, version, source, image, imageDigest,
skillRevisions, runtime, policyBaseline }`. `source` is either a verified
`{ repository, revision, path }` at a full commit or the marker
`{ source: "unverified", sha256 }` for a document supplied directly;
`runtime` is `{ cpu, memory, volumeSize, interface }`; `policyBaseline` is
the declared, checked OpenShell baseline. The field is absent for an agent
created the old way, whose image and resources still come from the harness
catalog. When present, every start and recreate creates the sandbox with
the RECORDED image and resources — a catalog row that later changed never
substitutes another release — the recorded image must still be a
digest-pinned reference on an approved registry
(`offerings.approvedRegistries`), and the recorded baseline is re-checked
against the platform composer so a dropped mandatory grant refuses the
create instead of weakening the policy. Upgrading an existing agent to a
newer release is not part of this surface; a `web` offering's exposed
service and port come from its recorded interface.

## Roles

Every by-id route resolves the caller's role on the agent before doing
anything else, in this order:

| Caller / agent state | `requireOwner: false` | `requireOwner: true` |
|---|---|---|
| id malformed, or unknown | 404 `agent_not_found` | 404 `agent_not_found` |
| owner (`ownerSub === sub`), admin or not | ok, role `owner` | ok, role `owner` |
| admin, not owner (shared or not) | ok, role `admin` | ok, role `admin` |
| shared by a `user` share on `sub` or a `group` share equal to one session group's **full path** (#196), not admin | ok, role `shared` | **403 `agent_owner_required`** |
| stranger (none of the above) | **404 `agent_not_found`** | **404 `agent_not_found`** |
| unauthenticated | 401 `unauthenticated` (global gate, before the handler) | same |

**Delegated bearer callers are never administrators** (§
[Authentication](#authentication)): the `admin` rows above never apply to
them, whatever groups their token carries — their caller is resolved with
`admin: false`, so the admin-only `owner` filter and the non-owner-admin
role are unreachable.

**The Telegram channel routes are owner-gated** through the same table with
`requireOwner: true`, so an administrator passes exactly as on every other
agent route while the SPA hides the section from non-owners; the channel's
service claim re-decides the code's agent owner through the same table with
`admin: false` and is never an administrator (§
[Telegram channel](#telegram-channel-390)).

Owner-only routes (`requireOwner: true`): `PATCH /api/agents/:id`,
`DELETE /api/agents/:id`, `PUT /api/agents/:id/shares`,
`PUT /api/agents/:id/config`, `POST /api/agents/:id/credentials`,
`DELETE /api/agents/:id/credentials/:credId`,
`DELETE /api/agents/:id/sessions/:sid` (#362) and
`GET /api/agents/:id/user-lookup` (#135). The username lookup is a read,
but it is scoped like a management action: it exists only for the sharing
form, a shared principal gets `403 agent_owner_required` and a stranger
the usual `404 agent_not_found`; a non-owner administrator is allowed. The session DELETE is
owner-only: a shared principal gets `403 agent_owner_required` and a
non-owner administrator `403 admin_metadata_only` (D1); an administrator
who owns the agent is the owner. Shared principals may
`GET /api/agents/:id`, `GET /api/agents/:id/config`,
`GET /api/agents/:id/credentials`,
`GET /api/agents/:id/effective-policy` (#86),
`GET /api/agents/:id/network-requests` (#111),
`POST /api/agents/:id/network-requests/:chunkId/approve` (#111),
`POST /api/agents/:id/network-requests/:chunkId/reject` (#111),
the session list/create (`GET|POST /api/agents/:id/sessions`), the
stored-event and live-stream reads (`GET …/sessions/:sid/events`,
`GET …/sessions/:sid/stream`) and the message/cancel writes (#355:
`POST …/sessions/:sid/messages`, `POST …/sessions/:sid/cancel`) and see
the agent in `GET /api/agents`; they may never rename, delete, re-share,
reconfigure it or relay a credential. Administrators who are not the
owner see session **metadata** only — the list and each
`SessionSummary` — and every session content read or write answers `403
admin_metadata_only` (#355).
`POST /api/agents/:id/{start,stop,recreate}` are `requireOwner: false`
("operable" per the ADR-011 amendment below): owner, shared and admin
callers may all trigger them, recreate included.
**Since #581 the content boundary covers the terminal and the proxied
app too.** A terminal is a shell in the sandbox and `/apps` proxies the
harness UI — both are content, not operation. `POST
/api/agents/:id/term/ticket` and `/apps/:agentId/*` (HTTP and websocket)
answer a non-owner administrator `403 admin_metadata_only`, while the
owner and every shared principal keep them. The [ADR-011
amendment](adrs/ADR-011-users-ownership-sharing-admin.md) records why the #81
"operable" reading stopped at the ticket.

The kept-volume routes (#143) are NOT by-agent routes: `GET
/api/kept-volumes` is caller-scoped (any session, the caller's own ledger
rows), `DELETE /api/kept-volumes/:pvcName` is owner-or-admin on the
ledger row itself, and `GET /api/admin/kept-volumes` is `requireAdmin` —
see the route sections below.

## Routes

### `GET /api/agents`

Who: any session. Returns the agents the caller may see as the
`AgentListResponse` envelope (`packages/shared/src/agents.ts`):
`{ agents, total, truncated }` (200). `agents` is the same
`AgentSummary[]` as before — every per-item field is unchanged
(`status`, `role`, `pendingNetworkRequests?`, `presence?` included), plus
`errorCode?` (#373): the durable `last_error` word behind a projected
`error` (e.g. `session_channel_unavailable`, the session-host supervision
bound). A fixed lowercase code only — a stored value that is not one is
dropped (`null`), so no content ever rides the wire.
`channelState?` (#508) projects the reconciler's resettable chat-channel
phase from the same read, beside `errorCode`: `null`/absent = no phase
recorded (an absence just began — the 20 s grace — or the read degraded);
`connecting` = the grace elapsed / an ensure is due; `connected` = a live
channel was recorded; `disconnected` = an ensure ran and a recheck is due;
`unavailable` = the supervision bound (the projection is `error` then);
`none` = not a chat composition. It is allow-listed on read like
`errorCode` — a stored value outside those five words drops to `null`. The
SPA derives the Chat tab's starting / connecting / ready phase from it plus
`status` (#508, S23), so a `running` agent whose channel is not up yet shows
"connecting" instead of offering its start control.
`ownerName?` (#135) is the owner's `users.username` — the Keycloak
`preferred_username` snapshot at their last login — resolved in ONE batch
for the listed agents' owner subs (subs the caller already reads). It is
absent when the owner has no `users` row (never signed in) or the names
read failed, and the UI falls back to `ownerSub`. Never an email, and no
name is resolved for a sub that is not in the response.

Issue #380 adds three list-only fields the home view reads, all computed
from the same row and never from the UI: `primaryInterface`
(`chat|terminal|web`) is
the agent's recorded offering primary interface, else the harness catalog
declaration; absent when it cannot be computed (the SPA then falls back to
the agent page). `appPath` is set only when the primary is `web` and the
harness declares an exposure (the `/apps/<id>/` proxy path the card opens in
a new tab); otherwise absent. The recorded offering labels ride the existing
release object as `offering.name`/`offering.role` (migration `037`): absent
for a pre-037 agent, with the SPA falling back to the harness key and the
agent description — never an error and never a backfill.
An admin sees every agent (`listAllAgents`), role `owner` on their own
agents and `admin` on the rest; anyone else sees their own and
shared-with agents (`listVisibleAgents`), role `owner` or `shared`.
`total` is the untruncated count of agents the caller may see (a
`SELECT COUNT` over the same visibility predicate — with an admin
`owner` filter, the count of that owner's agents); `truncated` is
`total > agents.length`.

An admin may narrow the list with `?owner=<sub>` — an exact match on the
agent's Keycloak user `sub` (no trimming on the wire; the UI trims before
it sends). It applies to both `agents` and `total` (the pair shares one
predicate), so a filtered list never carries an unfiltered count. A `sub`
that owns nothing and a `sub` that does not exist answer the same
`{ agents: [], total: 0, truncated: false }` (200 — never a 404 and
never an existence probe). A non-admin's `owner` is ignored entirely:
valid, empty, repeated and over-long values answer the same body as the
request without the param (a 400 would confirm an admin-only shape, and
the non-admin list already answers the caller's own scope). There is no
"list owners" surface: admin cards print `Owner: <sub>` and the Keycloak
admin console is the source of the `sub`.

The list is capped at `AGENTS_LIST_MAX` (500). `?limit=N` may lower it:
absent → the server cap; a value above the cap clamps to it; a
non-integer, zero or negative value → 400 `invalid_limit`. There is NO
offset or cursor — a second page is never fetchable; the cap is a load
bound, not a browsing surface. Any caller's list can truncate: the
user quota (`maxAgentsPerUser`, default 5) bounds only the agents a
user OWNS, but shared-with visibility is not quota-bounded — an owner
(or a group share) can make an unbounded number of agents visible to a
non-admin, so a non-admin list can exceed the cap and truncate too
(`truncated: true`, the same notice). When the cap bites, the OLDEST
500 agents (ascending `created_at, id`, the spec-pinned order) are
kept; a newly created agent sorts last and may be absent from the list
— its card is reachable through its detail view
(`GET /api/agents/:id` / the agent page URL), which exists precisely
for that.

Each summary may also carry `presence` (M12 #201): absent when the
presence layer is unavailable or its read failed, `null` when the agent
has no live presence (pod not running / no session / nothing fresh), an
`AgentPresence` object otherwise. The object
(`packages/shared/src/agents.ts`) carries `state`
(`idle|working|done|blocked|error`, a separate axis from the pod-phase
`status`), `kind?` (`permission|question|auth`, blocked only), `msg?`
(the harness's own line, untrusted — the UI renders it as text and
strips nothing on the wire), `progress?` (0–100), `lastActivityAt` (ISO
— the `agent_status.last_activity_at` state-word-change stamp, #204's
final semantics: CASE-guarded in BOTH tier writers, each on its own
state word, so it is how long the CURRENT state has held — exact when
the projected tier's word was the most recent change, a lower bound
across a tier hand-off, never an overstatement; NOT the tier's report
time) and `stale?` (display-only, RESERVED — no shipped path emits it
yet: the reported tier resolves a stale volatile state to `null`,
never to a stale object, and the manifest tier's projection does not
set the field; the UI handles it defensively).

The `status` of every item is the durable projection (#372, ADR-018):
one `lifecycleStates` read over the page's agent ids — desired vs observed,
no gateway call in the read path (see [§ Status projection](#status-projection-80-372)).

Errors: 401 (gate); 400 `invalid_limit`; 400 `invalid_owner` (admin
only, before any store read); 500 `internal`. The
200-never-fails degradation is unchanged: a failed projection read
answers 200 with every agent `error` (and one warn), never a 5xx.

### `POST /api/agents`

Who: any session (creates an agent they own).

Request JSON: `{ name, description?, harness, storageMode?, sharedVolumeName? }`
(`CreateAgentRequest`). `sharedVolumeName` must be a registered
shared-volume registry key — the registry is the admission gate (400
`shared_volume_not_registered`). `description` is a single line: at
most 500 characters, and any control character (including newline and
tab) gives `invalid_description`. The same rule applies to PATCH.

Success: 201 `AgentDetail` (`role: 'owner'`, `shares: []`, `status: 'off'`).

Errors (check order): 401; 403 `origin_mismatch`; 400 `invalid_body` /
`invalid_name` / `invalid_description` / `invalid_harness` /
`invalid_storage_mode` / `invalid_shared_volume`; 400 `harness_disabled`
(#90 — an administrator disabled the harness, or its catalog row was
deleted; the create form hides both too, invariant 8, and an existing
agent on either still starts); 400 `shared_volume_not_registered`; 400
`shared_volume_pvc_missing` (#214 — the registered volume's PVC no longer
exists in the sandbox namespace; the create answers in milliseconds instead
of a start-time 502); 409
`agent_limit_reached` (caller
already owns `max_agents_per_user` agents — #94: the DB `quotas` singleton,
seeded from the deploy-time `AGENT_MAX_PER_USER`, which stays the
seed/fallback; `0 = no cap`; admins are exempt); 409 `agent_name_taken`; 401
`unauthenticated` ("session user is unknown; sign in again" — a stale
session after a DB rebuild); 502 `volume_provision_failed` (an
Immediate-binding class: the agent volume could not be created or did not
reach `Bound` before the create answered; the agent row is rolled back
(`#79`). With `WaitForFirstConsumer` the claim is created unbound, the
create answers, and the first start waits for `Bound`, failing the step
with the same code on the row and leaving the sandbox for a Recreate
(the pinned gateway deletes by name only; non-destructive recovery,
`#401`); 507
`storage_quota_exceeded` (the namespace
storage `ResourceQuota` is full; the agent row is rolled back — #139);
500.

### `POST /api/agents/from-offering` (#367)

Who: any session or a delegated bearer client (the route is on the bearer
allow-list; the owner is the token's `sub`). Creates an agent from a
Record Store v0.2 offering — the document is the base form. A client's
integration guide — both request forms, the idempotency key, the setup
status, the delegated token exchange and the reference client — is
[`provisioning-guide.md`](provisioning-guide.md). A complete worked file from
this repository is
[`examples/offerings/data-analysis/agent.yaml`](../../examples/offerings/data-analysis/agent.yaml).

```json
{
  "offering": { "document": "<AgentOffering YAML or JSON text>" },
  "name": "lisa-paul",
  "inputs": { "repositoryUrl": "https://…" },
  "firstTask": "optional text",
  "idempotencyKey": "<8-128 chars of [A-Za-z0-9._~-]>"
}
```

`offering` carries exactly one of `document` (at most
`OFFERING_MAX_DOCUMENT_BYTES`, default 256 KiB) or `reference`
(`{ repository, revision, path }` — an approved repository and a full
40-character commit). `taskInputs` (the contract's wire spelling; `inputs` is accepted as the
blueprint's alias, never both) maps the offering's input
properties to values and is validated against the declared schema with
defaults applied.
`firstTask` is stored once in `first_tasks` (migration `033-first-tasks.sql`,
with `034`/`035` adding content deletion and the originating session) and delivered
after the agent's skills are confirmed AND its full setup status reports no
missing entry (#369 r2): one transaction creates the session (title = the
agent name), appends the owner's user `message` event, enqueues the
`session_new` and `prompt` commands and sets the delivered marker, so a
reconnect never delivers it twice. The attempt sites are the channel's
welcome/confirmation path once that socket is executable, and a readiness
retry (`tryDeliverFirstTask`) when the setup becomes ready while a live,
executable host is connected (the credential-save auto-start after a start,
and a successful manual start). A committed retry dispatches its two commands
(`session_new`, then `prompt`) on that live channel through the same flush
path every other command uses — the rows stay undelivered until the host's
`command_ack`, and a second trigger has no delivery to dispatch. Every
attempt re-checks the registry: with no connected executable channel nothing
is written, so a start that never becomes ready (or a cap refusal) leaves the
task undelivered and writes no marker. The delivered row records its originating `session_id` (migration
`033`): the retention sweep and the owner's immediate session delete clear
the archived text only for THAT session's content, never for another session
of the same agent, and both paths take the session row before `first_tasks`
so a concurrent erasure cannot deadlock. The
text is conversation content — never in the agents row, a log or an audit
line (invariant 9). The session content retention (#362) and the owner's
session delete clear the archived text in the same transaction and only for
the originating session (`first_tasks.session_id`): the row and its delivered
marker stay, `content_deleted` records the wipe, and migration `032` makes
the non-empty CHECK conditional on that flag.

Idempotency is per owner: the request hash covers the offering form, name,
inputs and first task, never the key. The insert-or-conflict IS the claim:
the same owner + key with the same hash returns the recorded result; a
different hash is 409 `idempotency_conflict`. The winner publishes the
ledger as `created` together with the agent id only after EVERY durable
step (agent row, PVC, provider attach, allowed hosts) and the start attempt
finished, so a concurrent duplicate seeing `pending` waits a bounded window
and then answers 409 `provisioning_in_progress` — it never reads or mutates
a half-provisioned agent. A `created` row is a pure read: the recorded
agent and its stored setup state are returned with 200, no re-attach, no
host write and no second start. A deleted agent leaves the row `created`
with a NULL id and answers 409 `provisioning_agent_deleted`. A `failed` row
existed only before any agent was published; exactly one same-key retry may
take it over, adopt an agent its crashed predecessor left, ensure the PVC
and finish. A `pending` row carries a heartbeat (`updated_at`, touched at
each durable step and by a timer during long binds); a retry whose row is
older than the lease (3× the poll window) takes a crashed winner over
exactly once through the same adopt/PVC/hosts/start path, while a fresh
`pending` still answers `provisioning_in_progress`. Each attempt carries a
`holder` fencing token: publish, rollback and heartbeats are compare-and-set
on it, so a stalled original that lost the lease can neither delete nor
publish over the takeover. Adoption of an existing agent is allowed only on
the SAME ledger row (resume/takeover); a different key using a taken name
answers 409 `agent_name_taken` before any write. A provider attach failure after the agent row commits does NOT roll back:
the agent is published (201) with a names-only `provider` setup entry (and
`binding` entries for its resolved-but-unattached bindings), and the same key
later resumes the attach. A runtime start failure likewise keeps the agent
published with a `start` entry and the same key resumes the start. A
running-cap refusal keeps the row `created` with the same `start` entry. A
host-write failure keeps the agent published with a `hosts` setup entry and
the same key resumes the host write from the recorded host list. Adoption
uses the ledger row's recorded `intended_agent_id`, never a name lookup, so a
cross-key same-name request always answers 409 `agent_name_taken`. Before every mutating step after the claim (PVC ensure, provider
replace/config bump, host write, start) the attempt re-verifies its holder
CAS; an attempt that lost the lease aborts with no side effects. A failure
that must roll back (volume/agent write) first CLAIMS the rollback with a
holder CAS that marks its own row `failed` (keeping the owner/key/hash, so a
different body on the same key still answers `idempotency_conflict` through
the whole cleanup); only a successful claim followed by a still-held holder
check deletes the agent/PVC this attempt created. A resumed host write that
completes the setup starts the agent cap-aware (the `network-opening` marker
is re-derived from the recorded host list, so a failed first write does not
lose it). The credential-save route
rechecks an offering agent's setup
and starts it cap-aware when the last required credential made it complete
(the credential response is unchanged).

Steps, in order: validate and accept the offering (harness enabled, image
from an approved registry with a digest pin, interface supported, the
baseline checked against the platform policy, every required organization
binding resolvable); create the agent row with the recorded release
(identity, source — `{source: 'unverified', sha256}` for a supplied
document — image pin, runtime, policy baseline, skill revisions, the
connection declarations and the offering's display name/role —
`offering_name`/`offering_role`, migration `037-agent-offering-labels.sql`,
issue #380; a pre-037 row carries neither and is never backfilled); provision
its PVC; attach the offering's shared
providers through the #342 attachment guard (the same guard as the
shared-providers PUT, inside the taken-env-vars check); write the
offering's `allowedHosts` under the admin ceiling (a ceiling-refused host is
never written — no silent grant, and the gateway's denial/advisor draft
flow surfaces it as a pending network request when the sandbox needs it);
start the agent when no required connection is missing.

Success: 201 `{ agent: { id, name, offering: { id, version } }, setup:
{ ready, missing } }` (`ProvisionAgentResponse`); an idempotent replay
answers 200 with the same shape. `missing` names a required connection
(`{ kind: 'connection', name: <connectionId>, bindingRef?, sharedProvider? }`)
or a required organization binding with no registered provider
(`{ kind: 'shared-provider', name }`) — ids, names and refs only, never a
value. An offering host the admin ceiling refused is recorded on the agent
and reported as `{ kind: 'network-opening', name: host, host }` (the
console cannot create a gateway draft itself — there is no API for it; the
existing denial/advisor draft flow is the request path when the sandbox
needs the host, and the composer never grants a refused host). A step that
failed after the agent row committed adds `state: 'failed'` and the typed
refusal's `code` (e.g. `shared_provider_env_var_conflict`); the auto-start
records its failure as `{ kind: 'start', name: 'start', code }` (cleared by
the next successful start) instead of hiding it in a 502. Only the
non-`network-opening` entries keep `ready` false.

Errors: 401; 403 `route_not_delegable` for a bearer on another route; 400
`invalid_body` / `invalid_name` / `invalid_idempotency_key` /
`invalid_offering` / `invalid_task_input` / the offering validator's codes
(`offering_invalid`, `source_not_approved`, `offering_not_found`); 409
`idempotency_conflict` / `provisioning_in_progress` (a concurrent request
with the same key is still recording its agent — retry with the same key;
the console never runs a second create) / `provisioning_agent_deleted`
(the key already created an agent that was since deleted — use a new key,
the ledger keeps the row) / `running_limit_reached` (the auto-start hit the
owner's max-running cap; the agent stays created and stopped, exactly the
start route's 409) / `agent_limit_reached` / `agent_name_taken`; 422
`offering_unsupported` with a top-level `requirements` array naming every
refused requirement (a harness disabled in the live catalogue, an image
outside the approved registries, an interface the selected harness row does
not declare,
a baseline that weakens the platform policy) — nothing is created; 422
`binding_unresolved` with the logical binding names when a required
organization binding has no registered provider; 502
`offering_source_unavailable` (retryable) / `volume_provision_failed`;
507 `storage_quota_exceeded`; 500. Audit: one `agent.provision` line
(`agentId`, `offeringId`, `offeringVersion`, `outcome`) — never the
document, inputs, names or task text.

### `GET /api/agents/:id/setup` (#367)

Who: owner, admin or shared — the same matrix as `GET /api/agents/:id`;
a stranger gets the same 404.

Success: 200 `{ ready: boolean, missing: [...] }` (`AgentSetupResponse`).
`ready` is true when no required connection is missing AND every recorded
offering skill has an `agent_skill_installs` confirmation for the current
generation (#368). A missing confirmation (or a `skill_install_failed` /
`skill_install_unsupported` value, which adds a `kind: 'start'` entry) keeps
`ready: false`; a manual `POST …/start` answers `starting`, never `running`,
and only the channel's confirmation clears the typed error. A same-key
provision retry uses the same guarded clear: it never removes a typed skill
failure and keeps answering not-ready until the confirmation row exists. An organization
connection is satisfied when its `bindingRef` resolves to a registered
shared provider that is attached to the agent — the logical `bindingRefs`
match first, `providerName` second only for a registration with no binding
names (a pre-041 row; a missing registration is `kind: 'shared-provider'`).
A user connection is satisfied when a relayed
credential's `connectionId` equals the connection id (#455, migration 040),
or — for a pre-040 row with no link — when the credential's name equals the
connection id (the M25 convention, still used by the reference client).
Names, ids and refs only — never a credential value.

Errors: 401; 404 `agent_not_found`; 500. A plain agent created the old way
answers `{ ready: true, missing: [] }`.

The SPA's `/agents/:id/setup` page (#369) reads this route plus the agent
detail's connection declarations and lists EVERY required connection by
state (#369 r8): a satisfied one (a user connection with no missing entry, or
an organization binding with no `shared-provider`/`binding` entry) renders
read-only "Ready" with its name and kind; a missing user connection opens the
shared credential form with the connection id as its prefilled read-only name
and posts the existing `POST /api/agents/:id/credentials` body with the
connection id in `connectionId` (#455; `envVar`,
`hosts`, `value` — the value never echoes); an unattached or unregistered
organization binding shows its provider/binding copy with no form. Other
missing kinds (a provider attach failure, a host write, a network opening, a
typed start error) stay a separate issue list; a `network-opening` entry
carries an *Open network requests* action to the agent's Configuration tab
(the gateway's denial request appears there after the agent's first attempt —
the console cannot create one, #456, and a policy-blocked host needs an
administrator). When `ready`, "Start and
open chat" posts the start route (a 409 shows the route's own cap copy) and
navigates to the agent page, whose Chat tab is the default for a declared
harness; "Finish later" leaves the agent stopped and returns to the agent
page. An unauthenticated visit goes through login and returns to the page.

### `GET /api/agents/:id`

Who: owner, admin or shared. `loadAgentForUser(req, id, { requireOwner: false })`.

Success: 200 `AgentDetail`. The detail may also carry `presence`
(M12 #201, the same three-state contract as the list above), `errorCode`
(#373, the durable fixed code word behind a projected `error`, as on the
list), `channelState` (#508, the resettable chat-channel phase, the same
five-word allow-listed contract as the list) and `appPath` (#113/#380 — the
`/apps/<id>/` proxy path when the
agent's harness declares an exposure, `null` otherwise; the list sets it
only for a `web` primary). The
`shares` list is returned in full
(every principal's `sub` or full group path and `grantedBy`) to every
role that can read it, owner and admin and shared alike — a shared
principal sees who else the agent is shared with, not just their own
grant. #135 adds display names under the same rule: `ownerName?` and
`shares[].principalName?` are resolved from `users.username` in ONE batch
for the subs already present in this response (the owner and the USER
share principals) — never a per-UUID endpoint, never a sub outside the
response, never `grantedBy`, never an email. A group share keeps its full
Keycloak path as the only display form (`principalName` is never set for
a group); a user with no `users` row has no `principalName` and the UI
falls back to the sub. A failed names read omits every name and keeps the
200. The same decoration rides the `PUT /api/agents/:id/shares` 200
response (the sharing tab replaces its state from it).

Errors: 401; 404 `agent_not_found`; 500.

### `GET /api/agents/:id/user-lookup` (#135)

Who: owner or admin (`loadAgentForUser(req, id, { requireOwner: true })`).
Shared principals get `403 agent_owner_required`, strangers the same
`404 agent_not_found` as a missing agent, unauthenticated requests 401 —
all decided BEFORE the query is read.

Query: `?username=<value>` — one string, trimmed, bounded to 1–255
characters after the trim, no control characters. Missing, repeated or
non-string is `400 invalid_username`. The match is EXACT and
case-sensitive against `users.username` (the Keycloak
`preferred_username` snapshot; `WHERE username = $1 LIMIT 2`). There is
deliberately **no listing, no prefix or substring search, no wildcard, no
email or groups in the body, and no per-UUID name endpoint** — this is a
principal resolution for the sharing form, not a user directory.

Success: 200 `{ sub, username }` — the stored (canonical) username is
echoed so the UI can show what matched. Every answer carries
`cache-control: no-store`.

Errors: `400 invalid_username`; `404 user_not_found` for BOTH zero rows
and more than one row (byte-identical body: the never-signed-in case is
the 0-row case, and the two causes stay indistinguishable; the SPA's copy
names both); `503 user_lookup_unavailable` when the users directory is
not wired; `429 rate_limited` (10 requests / 60 s per caller sub, admins
included); the agent matrix above; `500`. A read: it writes no audit line
(the audit contract covers committed unsafe mutations only).

### `GET /api/agents/:id/effective-policy` (#86)

Who: owner, admin or shared. `loadAgentForUser(req, id, { requireOwner:
false })` — the same six-row matrix as GET-by-id. Read-only report, no
gateway call: what the console WOULD compose for this agent right now,
plus per-host provenance.

Success: 200 `EffectivePolicy` (`packages/shared/src/network-policy.ts`):
`harness`; `network.mode` (`open` when the ceiling is `['*']`, else
`allowlist`); `network.globalAllow` echoed; `network.globalBlock` echoed
(the admin blocklist — a host in it is never a rule, in either mode);
`network.binaries` (the
`HARNESS_BINARIES` list the rules were built with); `network.rules` (the
composed allowlist — baseline ∪ agent ∪ shared-provider ∪ approved
filtered by the admin ceiling, 443/baseline-agent/shared-provider ports,
chunk ports for approved); and
`network.hosts[]` carrying `sources` (every contributor, order baseline →
agent → shared-provider → credential → approved/advisor → platform),
`allowed` and `blockedByAdmin` — a host outside the
ceiling (an allowlist miss OR a blocklist hit) is provenance-only, never a
rule. `platform` (#354) is the console-channel rule a chat-declared
harness gets: the console host on the `AUTH_PUBLIC_URL` port (443 when
absent), restricted to `/usr/local/bin/jukebox-session-host`; it is
emitted after the ceiling/blocklist (never ceiling-filtered, never
removable) and rendered with `sources: ['platform']` ("platform (console
channel)"). A `credential`-source host (the relayed credentials' declared
hosts, #177) is provenance + `allowed`/`blockedByAdmin` only — never a
composed rule. LIVE-PROBE VERDICT (2026-11-12, 0.1.5): the relayed
provider profile governs connect-time egress — the ceiling does NOT gate
the wire by itself; the console-side checks at the credential boundaries
(create-time 400, compose-time all-or-nothing attach) are the
load-bearing enforcement of the admin policy on credential hosts, not
defense-in-depth (ADR-012 Amendment 2026-11-12). 0.1.5 probe only: not
re-verified on 0.1.10 (#249/#283 block the related live probes; this one
needs a fresh credentialed-egress run). `allowed` = ceiling
membership; attach is per-row all-or-nothing — a mixed credential row
reports the admitted host `allowed: true` while recreate drops the whole
row (#177). Credential rows are re-evaluated at the next recreate; #191's
profile regeneration refreshes a credential's platform profile after a
catalog-template change or an ops converge, but it never re-evaluates a
stored row against a tightened ceiling.
`network.globalAllowSource` says where the ceiling came from:
`database` = the admin-saved global policy (`/api/admin/network-policy`),
`env` = the deployment default (`AGENT_NETWORK_GLOBAL_ALLOW`) or no wired
provider. `apply` is
`{ mode: 'live', runningHarnessPicksUp: 'immediately' }` (S11 Q2/Q3
verdict: host additions and removals apply live; a running harness's
next connection picks the change up immediately).

Errors: 401; 404 `agent_not_found`; 502 `agent_runtime_failed` (a stored
pre-#86 wildcard host cannot compose — sanitized, the cause is logged,
never echoed); 500.

### `GET /api/agents/:id/network-requests` (#111)

Who: owner, admin or shared. `loadAgentForUser(req, id, { requireOwner:
false })` — the same six-row matrix as GET-by-id. The gateway service
client reads the pending draft chunks for the agent's sandbox
(`getDraftPolicy`, `statusFilter: 'pending'`; the sandbox name comes from
the agent row, never input).

Success: 200 `NetworkRequestsResponse`
(`packages/shared/src/network-requests.ts`): `requests[]` — one entry per
pending chunk with `chunkId`, `ruleName`, `endpoints`, `binary`,
`origin` (`denial` | `advisor`), `stage`,
`supersedesChunkId?` (omitted when empty), the four free-text fields
`rationale`/`securityNotes`/`validationResult`/`applicationError` (each
bounded at 4096 characters total, the cut marked with an `…` suffix),
`hitCount`, `firstSeen`/`lastSeen` (ISO or null), and the ceiling
projection: every endpoint host is normalized with `normalizeAgentHost`
(the same helper #86's composer runs, so the flag can never contradict
the composed rule) before the `adminCeilingAllows` compare —
`blockedHosts` is the deduped normalized subset outside
`networkPolicy.globalAllow` (fail-closed) and `blockedByPolicy` =
`blockedHosts.length > 0`. `endpoints` (one entry per supported
endpoint: `host` + `port` as the composer will read them, plus the #178
review fields below when off their composer default) carries the
representable, normalized subset, so a
chunk whose endpoints are all unrepresentable is listed with an empty
`endpoints` array. Endpoint hosts the console cannot represent in a
composed policy — an IP literal, a `*.` wildcard, an endpoint without a
host name, anything `normalizeAgentHost` rejects — ride `unsupportedHosts`
(the raw drafted strings, deduped, each bounded to 253 characters with an
`…` cut; an empty entry is an endpoint that carries no host name) and are
excluded from `blockedHosts`; any such endpoint makes the request not
approvable (400 on the approve route, see below). `pendingCount` =
`requests.length`; `applyNote` is derived from #86's shipped
`NETWORK_POLICY_APPLY` (`'live'` on 0.1.5; not re-verified on 0.1.10 —
live-apply itself is S11's 0.1.5 result, not re-probed at checkpoint 1);
`sandboxPresent` is `true`.
Each endpoint may also carry the #178 review fields — `allowedIps` (each
entry bounded at 64 characters with an `…` cut), `enforcement`/`tls`/
`access` (proto enum-value names), `rules` (the L7 rule count) — omitted
when at the composer default (allowedIps empty, `ENFORCE`, `UNSPECIFIED`,
`UNSPECIFIED`, 0) so the wire is unchanged for every chunk the console
could already approve. `unapprovableFields` is the deduped, fixed-order
list of review-field names that make this request unapprovable
(`allowedIps`, `protocol`, `enforcement`, `tls`, `access`, `rules`, then
any other populated proto field outside the composer's emitted shape —
the ALLOWLIST verdict, named after the proto field); empty = no
review-field refusal — NOT itself approvable: an `unsupportedHosts`
refusal (and the non-admin ceiling) is independent and can still refuse
approval (see below). It is derived backend-side, and the approve
route refuses on it (see below) — the UI only mirrors it. One correlated
exception (#249): an endpoint with `protocol ''` (a plain host:port L4
rule) may also carry `enforcement: 'UNSPECIFIED'` — the gateway's own
draft shape — and the request still approves; the accepted endpoint then
carries `enforcement: 'UNSPECIFIED'` on the wire for information
(`protocol` never rides the wire). `AUDIT` anywhere, `UNSPECIFIED` with a
non-empty `protocol`, and every other non-default field still refuse
(ADR-012 § Amendment 2026-12-02; probe
`.omp/reports/live-probe-249-l4-unspecified.md`).

Errors (check order): 401; 404 `agent_not_found`; 200 with
`sandboxPresent: false` when the gateway reports `not_found` (a vanished
sandbox; unprobed on a stopped sandbox → the documented empty
behaviour); 502 `network_requests_unavailable` (any other gateway
failure — sanitized, the gateway code is logged, never echoed); 500.

### `POST /api/agents/:id/network-requests/:chunkId/approve` (#111)

Who: owner, admin or shared (`requireOwner: false` — the ADR-012
amendment governs). The ceiling refusal below keys on the CALLER's admin
flag, not the projected relationship role — `decideAgentAccess` projects
owner first, so an admin who owns the agent is `role: 'owner'` and keeps
the bypass. Body ignored (the SPA sends `{}`). The chunk is re-read from
the gateway's pending set at decide time; the `reviewToken` is
backend-only (never serialized to a response, never logged).

Success: 200 `NetworkRequestDecisionResponse` computed locally — the
fetched set minus the decided chunk re-projected as in GET (no second
RPC), `decision: 'approved'`, `policyVersion` (string) and `policyHash`
from the approve result, and `decided: { chunkId, ruleName,
blockedByPolicy, blockedHosts, origin }` for the decided chunk as it read
at decide time — `origin` is the chunk's gateway origin (`denial` |
`advisor`): an `advisor` approval is recorded but does not take effect
(it carries no requesting binary, so the proposed host stays denied),
whereas a `denial` approval is the live merge described below. The row is
gone from `requests`, so an admin approving a ceiling-blocked host —
`decided.blockedByPolicy: true` — must be told the outcome for its origin:
a `denial` approval merged live and the next composed apply (config PUT /
recreate) will close the blocked hosts again until the admin policy admits
them; an `advisor` approval is recorded but the host stays denied. The gateway merges the rule live (S11 Q4); `agent_config` is NOT
written, `restartRequired`/the banner is unaffected, `applyNote` stays
`'live'`. The approved endpoints
are recorded in `agent_approved_rules` (migration 007; #93 adds the
`origin` column) after the gateway confirms — normalized hosts only, so a
stored row is always one the composer can read, and `origin` carries the
chunk's gateway origin (`denial` | `advisor`, #112 c); a failed record is
logged and absorbed — success never turns into an error. Approvals
serialize per agent within one console process (#175): an in-process
per-agent lock spans the budget guard, the decision RPC and the record,
so two racing approvals cannot both pass the guard and over-record past
the 512-rule budget — the second reads the first's row.

Errors (check order): 401; 404 `agent_not_found`; 404
`network_request_not_found` (a malformed or unknown chunk id — one body,
the caller can't tell the two apart; a chunk already left the pending
set; or a vanished sandbox); 400 `network_request_unsupported_host` (a
chunk endpoint host the console cannot represent in a composed policy —
an IP literal or a `*.` wildcard; refused for EVERY caller, admins
included, before the decision RPC, and nothing is recorded); 403
`network_request_blocked_by_policy` (a caller without the admin flag
approving a host the admin policy blocks — an admin may approve; for a
`denial` draft the gateway merges the rule live (S11 Q4), so a blocked
host opens at approve time, and #86's ceiling filter closes it again at the
next composed apply until the admin policy admits the host; an `advisor`
proposal is recorded but does not open the host); 400
`network_request_unapproved_field` (any proposed endpoint carries a
field outside the composer's emitted shape — the ALLOWLIST verdict: an
endpoint is approvable only if it carries nothing beyond `{host, port(s),
protocol '', tls UNSPECIFIED, enforcement ENFORCE, access UNSPECIFIED,
no rules, no allowedIps, advisorProposed}` — except `enforcement
UNSPECIFIED` on the same endpoint's `protocol ''` (the #249 L4
exception) — so non-empty `allowedIps`, a
non-empty `protocol`, `enforcement` neither ENFORCE nor that exception
(`AUDIT` anywhere, or `UNSPECIFIED` with a non-empty `protocol`),
`tls` ≠ UNSPECIFIED, an `access` preset, L7 `rules`, or any OTHER
populated proto field (a credential binding, SigV4 signing, the
uninspected-credential escape hatch, deny rules, L7 path/query controls,
… — named after the proto field) refuses; refused for EVERY caller,
admins included, before the decision RPC, and nothing is recorded — the
gateway's approve RPC has no field filter, so the full proposed rule
would merge live); 409 `agent_busy` (the approval waited past
`AGENT_LOCK_WAIT_TIMEOUT_MS` for another approval *of the same agent* to
finish — the in-process per-agent lock serializes the budget guard, the
decision RPC and the record, so two racing approvals cannot both
over-record past the 512-rule budget; the refused approval is cancelled
and NEVER runs later, so it is safe to retry); 409
`network_request_rule_budget_exceeded` (approving
the chunk would push the ceiling-blind projected composition — baseline ∪
typed ∪ stored ∪ candidate — past the composed policy's 512-rule budget;
refused for EVERY caller, admins included, before the decision RPC, and
nothing is recorded; removing allowed hosts on the configuration makes
room); 409 `network_request_stale` (the review token no longer matches
the live inputs, OR the chunk was decided meanwhile — a gateway
`FAILED_PRECONDITION`, discriminated on the Connect code, reload and
review again); 502 `network_requests_unavailable`; 500.

### `POST /api/agents/:id/network-requests/:chunkId/reject` (#111)

Who: owner, admin or shared (`requireOwner: false`). Request JSON:
`{ reason? }` — unknown keys, control characters or a reason over 500
characters (`NETWORK_REQUEST_REASON_MAX_LENGTH`) give `invalid_body`.

Success: 200 `NetworkRequestDecisionResponse` computed locally as in
approve, `decision: 'rejected'`, `policyVersion: null`/`policyHash:
null` (the reject RPC is void), plus `decided` as in approve. Nothing is
recorded and `agent_config` is untouched.

Errors (check order): 401; 404 `agent_not_found`; 400 `invalid_body`;
404 `network_request_not_found` (as in approve); 409
`network_request_stale` (stale token or decided meanwhile); 502
`network_requests_unavailable`; 500.

### Session API (#355)

The session layer's console half (ADR-016 § D7): eight routes under
`/api/agents/:id` — the REST surface for sessions, stored events and the
live event stream. Every route resolves the agent through
`loadAgentForUser` first (invariant 8): the seven list/read/create/write
routes with `{ requireOwner: false }`, the delete with
`{ requireOwner: true }`. The access matrix is the agent one: owner,
shared user and shared group may list, read content, create and write;
an administrator who is **not** the owner sees metadata only (the list
and each `SessionSummary`, with `title: ''`) and every content or write
route answers `403 admin_metadata_only`; the delete is owner-only (a
shared principal gets `403 agent_owner_required`). An admin who owns the
agent is `role: 'owner'` and follows the owner column. A stranger, an
unknown or malformed agent id and an unauthenticated call are the gate's
own `404 agent_not_found` / `401 unauthenticated`; after the gate, a
malformed, unknown or another agent's session id is one `404
session_not_found` body — never "exists but not yours".

`SessionSummary` is `{ id, agentId, title, state: 'active' | 'ended',
createdBy, createdAt, lastEventAt, lastSeq }`. `lastSeq` is the highest
assigned event `seq` (0 before the first event). The events response's
`nextSeq` is the highest `seq` in the page, or the request's `after`
when the page is empty — pass it back as `after` to continue.

| Method and path | Purpose | Access | Success |
|---|---|---|---|
| `GET /api/agents/:id/sessions?limit=` | List, newest first; `limit` 1–500, default 500 | owner/shared; admin metadata | `200 { sessions: SessionSummary[] }` |
| `POST /api/agents/:id/sessions` | Create; queues `session_new` | owner/shared | `201 SessionSummary` |
| `GET /api/agents/:id/sessions/:sid/events?after=<seq>&limit=` | Stored events after a sequence | owner/shared | `200 { events, nextSeq }` |
| `GET /api/agents/:id/sessions/:sid/stream` | Server-sent events, live | owner/shared | `200 text/event-stream` |
| `POST /api/agents/:id/sessions/:sid/messages` | `{ text }`; appends a user event, queues prompt, wakes a stopped agent | owner/shared | `202 { sessionId, seq, agentStatus, wakeTimeoutMs? }`; `409 running_limit_reached` keeps the message and carries `wakeTimeoutMs` |
| `POST /api/agents/:id/sessions/:sid/cancel` | Queues `cancel` | owner/shared | `202 { sessionId }` |
| `DELETE /api/agents/:id/sessions/:sid` | Deletes the session row and its content | owner (shared 403, non-owner admin 403) | `204` |
| `POST /api/agents/:id/sessions/:sid/permissions/:requestId` | `{ decision }`; decides a pending approval | owner/shared | `200 { requestId, option, seq }` |

Rate limits (per caller `sub`, 60 s buckets, the shared `rate_limited`
body and `retry-after` header): create 10/min, message 30/min, cancel
30/min, session delete 10/min, permission decision 30/min. The three GETs
are unlimited.

**Retention.** `sessions.retentionDays` (default 90 days; `0` = keep
everything) is measured from a session's last event, or its creation time
before the first event. Expired content — the session's events, queued
commands and permission-request rows — is deleted in one transaction per
session while the row and `next_seq` stay and the title is cleared; the row
becomes `state: 'ended'`. The cutoff is re-checked inside that transaction:
a message accepted after the candidate selection keeps the whole session
fresh (the failure direction is always "keep content"). The candidate query
excludes ids whose delete failed earlier in the same tick, so a poison row
cannot starve later rows (it is retried on the next tick). `SessionSummary`
has no deletion marker, so an expired session reads as an ended session with
an empty history. The list order is `created_at DESC` (newest first). **No
admin content view exists**; an administrator stays metadata-only and
receives `title: ''` (D1 — the prompt-derived title is content-derived
metadata, not metadata access). The agent's owner may delete a session row
(see Delete).

Create (`POST /sessions`): the body is optional; `{ title? }` accepts a
string title of at most 200 characters. An absent/`null` body, `{}` and
extra keys are accepted; a non-object body, a non-string title or a
201-character title is `400 invalid_body`. The session row and its
`session_new` command commit in one transaction; a stopped agent queues
the command and #353's reconnect flush delivers it after the next start
(no status check on create), behind the fresh channel's #376 resume gate
when there is one. An untitled session (`title: ''`) gets its
title, in the same transaction as the first accepted user message, from
that message's whitespace-collapsed first 200 code points (never split
surrogate pairs); a title supplied
at creation is never overwritten. The title is content-derived metadata:
owner/shared callers see it in the list, a non-owner administrator sees
`title: ''`, and it is never logged or audited.

Message (`POST …/messages`): `{ text }` must be a non-empty string of at
most 32768 UTF-8 bytes (`400 invalid_message`). The session must be
`active` (`409 session_ended`). The accept's transaction first takes the
agent's intent-row lock and reads the agent's **durable projection** under it
(#374 fix r8), so an idle stop either commits before that read — the message
then wakes — or waits for the accept's prompt, which the stop's post-lock
re-read sees and aborts. `running` and `starting` accept the message without
a cap read; `off`, `error` and `stopping` are wakeable. For a wakeable agent
the AGENT OWNER's running cap is read after the durable commit and before the
wake (`running`/`starting` occupy a slot — and so does an observed
`running`/`starting` sandbox whose display word is `error`; a genuinely
stopped/errored sandbox is free — § Status projection). Over the cap: the
user event and its `prompt` outbox row still commit (the row's
`delivered_at IS NULL` is the durable "undelivered" mark) and the route
answers `409 running_limit_reached` with the message kept; no wake is
written. Under the cap: the event and prompt commit, then the route writes
`desired_state = 'running'` through the idempotent wake (`ensureRunning`: a
burst of messages writes one intent) and signals the reconciler. Before the
intent the route runs the same #180 PVC self-heal as start/recreate (once the
cap has allowed the wake, so a refusal
stays zero-volume); a failed heal writes no intent, leaves the message queued
and answers `202 starting` like a failed intent write — the UI's retry hits
the start route. The 202 is `{ sessionId, seq, agentStatus,
wakeTimeoutMs? }`: `agentStatus` is `running` when the message did not wake,
`starting` when it woke (or found a start in flight); `wakeTimeoutMs`
(`SESSION_WAKE_TIMEOUT_S`, default 300 s) is present only with `starting` and
is the client's waking-state bound — the server never expires the stored
message. Over the cap the answer is `409 running_limit_reached`: the unified
`{ error: { code, message } }` body plus the same `wakeTimeoutMs` at the top
level, because the wake was not written and the client's Retry (a start)
must arm the identical bound — a cap-refused message cannot wait past the
configured time either, including while the gateway is unavailable. The user
event (`role: 'user'`, `final: true`, `author: { sub,
name }`, `hostEventId: console:<uuid>`) and the prompt outbox command commit
in one transaction. A live channel is flushed immediately; a channel-down
prompt stays queued and is replayed after the next `hello`, the host
de-duplicating by command id, so it is delivered exactly once. Until that
hello replay finishes the socket is not usable for direct sends: a prompt
committed in the window stays queued and the drain walks the durable outbox
one session at a time, page by page, in that session's acceptance order —
`session_outbox.accept_seq` (migration `030`): the accepting event's `seq`,
or the next number of the session's own counter (`sessions.outbox_seq`) for
a command without an event, both assigned under the session row lock inside
the accepting transaction, so the sequence is that transaction's commit order
and the write adds no second lock — the `202` is answered only after that
commit — and the transaction-start `created_at` (which a late-committing row
can sort behind the cursor on) never decides delivery. A nudge restarts the
walk from the oldest pending session — so the host sees the older prompts
first however large the backlog, and a wake never reorders prompts. `delivered_at` flips only on the host's
`command_ack`, never on write-to-socket. The stored
event is published on the in-process bus before the `202` reaches the caller,
and the cap refusal's commit is published and audited too (one
`session.message` line with `{agentId, sessionId, textBytes}`; a message
whose wake committed the intent carries `woke: true` on that same line —
ADR-015 amendment 2026-12-06 — instead of a second `agent.start` event).
A projection read failure is `500 internal` and writes nothing. There is no
`agent_not_running` on this route: a stopped agent is woken, and a delivered
prompt that arrives before the host loaded the session is #450's known race
(not this route's verdict).

Cancel (`POST …/cancel`): the same `404`/`409` legs (`409 session_ended`;
`409 agent_not_running` when the agent's durable projection is not
`running`; a projection read failure is `500`); queues one `cancel`
command. The state re-check and
the outbox insert share one transaction under the session row lock, so an
expiry tick or the owner's DELETE that commits while the request is in
flight answers the family's `409 session_ended` / `404 session_not_found`
and queues nothing — a cancel can neither recreate a queued command after
expiry (the retained row keeps the FK satisfied) nor turn an owner delete
into a 500.

Delete (`DELETE …/sessions/:sid`): owner-only and unconditional — the
owner may delete any of the agent's sessions, any state, including one
whose content retention already deleted (D1: erasing just-accepted history
is the point, not a retention path). A shared principal is `403
agent_owner_required`; a non-owner administrator is `403
admin_metadata_only`; a stranger is the gate's `404 agent_not_found`; an
unauthenticated call is `401`. After the gate, a malformed, unknown or
another agent's session id and a second delete are the one `404
session_not_found` body. The agent-scoped `DELETE FROM sessions` removes the
row; the schema's foreign keys cascade its `session_events`,
`session_outbox` and `session_permission_requests` rows. `204` with an empty
body (the row is gone synchronously, unlike the family's `202` writes).
Open streams for that session get the final `revoked` frame and a terminal
close (never the agent's other streams); exactly one `session.delete` audit
line carries `{ agentId, sessionId }` after the commit and before the `204`,
and no refusal audits. The route also sends the host a per-session `revoked`
channel frame (`reason: 'session_deleted'`), so the host drops that
session's unacknowledged journal events and never replays them — no
reconnect/replay loop, and the agent's other sessions stay live. A host
event for a session whose row is gone (a delete that raced a channel-down
host) is answered with the same per-session `revoked` frame (`reason:
'session_not_found'`), never stored or acked; a host event for a session
whose content retention already deleted (the row and `next_seq` stay) is
answered the per-session `revoked` frame (`reason: 'session_deleted'`), so
the host drops its unacknowledged journal lines instead of replaying them on
every reconnect. Only a `hello` naming another agent closes `4413`. An SSE
stream whose lookup saw the row but whose registration loses the race to the
delete is closed with the same final `revoked` frame: `open` re-checks the
row after registering, and `closeSession` catches every commit after that.
A message whose append races the delete answers the family's `404
session_not_found` (the append's row lock matches no row).
No `cancel` command is queued: the outbox rows cascade.

**Chat load behaviour.** The chat keeps the selected session in the agent
page's query string as `?session=<id>` — ids only, never a title or message
text. Selecting a row (or creating a session) rewrites the parameter with
`replace`; deleting the active session removes it; a mount reads it back, so
a reload keeps the conversation being read. A link without the parameter
opens the newest *created* session, and an id that is not one of this agent's
sessions (deleted elsewhere, another agent's link) falls back to the newest
and rewrites the parameter. The sidebar merges a list snapshot taken before a
create/delete with the local state newest-first by `createdAt`, so an
overlapping request can neither hide a just-created row, reorder two creates,
nor resurrect a deleted one. The stream resume itself is
`useSessionStream`'s stored-backlog + `Last-Event-ID` path, not a URL
guarantee about a turn already running elsewhere.

**Session resume on connect (#376).** After the hello's resume acks, the
console continues the conversation before it drains the outbox. It picks
the most recently active session — `state: 'active'`, a stored
`harness_session_id`, content not deleted; recency is
`lastEventAt ?? createdAt`, with `lastSeq` then `id` breaking ties — and
sends ONE synthesized command whose ack releases the held drain. The
harness catalog's `sessionResume` decides the kind: `session_load` with the
stored harness id when true, else `session_new` carrying `continuesFrom`
(that id). The drain is held at most `RESUME_GATE_TIMEOUT_MS` (30 s, a code
constant, not a chart value) and then fails open — the queued prompts carry
their own harness-id hint and are still delivered. The host ignores either
command while it still holds the session (a reconnect is not a restart). A
`session_load` the adapter cannot do (`canResume` false) or the harness
refuses falls back to a new harness session; the `started` event then
carries `continuesFrom`. Only that event replaces the stored
`harness_session_id` (`replaceHarnessSession`); the ordinary
`started`/`resumed` binding stays first-wins, so a replayed event cannot
clobber a newer binding. The shared `lifecycle` event payload gains the
optional `continuesFrom` string (an opaque harness id, never content); the
chat folds it into a fixed restart divider at that `seq` — "The agent was
restarted here and may not remember the conversation above." — and every
stored event above it stays displayed. Stored history is never replayed as
prompts, and the session-create route's `session_new` carries no
`continuesFrom`.

Permission decision (`POST …/permissions/:requestId`): the body
`{ decision }` is required and is one of `allow_once`, `allow_session` or
`deny` — anything else, or an option the harness did not offer for this
request (the row stores the offered set exactly as the host reported it),
is `400 invalid_decision` with no state change. The session must belong
to the agent (`404 session_not_found`); an unknown request id and another
session's request id are the same `404 permission_request_not_found`
body. A request already decided or expired is `409
permission_already_decided` (the first decision wins, applied with one
conditional update). An administrator who is not the owner answers `403
admin_metadata_only` (D-F — deciding requires reading what the harness
asked, which the content routes already refuse admins); a stranger is the
agent gate's `404 agent_not_found`; an unauthenticated call is `401`.
Exactly one `decided` event, one `permission_decision` command and one
`session.permission` audit line (ids + the chosen option) are committed
per accepted decision. The response is always `200` after that commit —
delivery is exactly-once on the outbox id and does not gate the status.
An undecided request is expired after
`sessions.permissionTimeoutSeconds` (default 300) and answered `deny`
(one `expired` event, one deny command, one audit line with option
`expired`); the sandbox's own backstop denies at the setting + 30 s.
`allow_always` never exists. The M23 gate did not exercise an approval —
OpenCode 1.19.3 auto-approves tool calls, so no `permission` event fired; the
route, store and sweeper are unit- and store-tested, and the live row stays
deferred.

Stream (`GET …/stream`): a plain authenticated GET (the Origin rule does
not apply — the method is safe and the stream never writes). Headers:
`content-type: text/event-stream; charset=utf-8`, `cache-control:
no-store`, `connection: keep-alive`, `x-accel-buffering: no`; the stream
is never compressed or buffered (`reply.hijack()` plus raw writes). Each
event is `id: <seq>\ndata: <JSON SessionEvent>\n\n`. On open the stream
subscribes before reading the backlog, so a live event that commits
during the replay is buffered and flushed in order; de-duplication is by
`seq` only (no gap, no duplicate). Resume: `Last-Event-ID` first, else
`?after=`, default `0`; anything but a non-negative decimal integer is
`400 invalid_after`. While idle, a `: keep-alive` comment is written
every 15 s (`SESSION_STREAM_HEARTBEAT_MS`, a code constant, no chart
knob). Open streams are bounded per agent
(`consoleLimits.sessionMaxStreamsPerAgent`, default 3) and per non-admin
user (`consoleLimits.sessionMaxStreamsPerUser`, default 8); admission
happens before any header and answers `429 stream_limit_reached`.
Revocation (share removal, agent delete) and shutdown end the stream
with one final `event: revoked` frame whose data is
`{"sessionId","reason":"revoked"|"shutdown"}`, then FIN; a client that
reconnects with the last `id` resumes without loss, and a slow consumer
is disconnected so it can resume from `Last-Event-ID`. The console restart
mid-turn was not exercised in the M23 gate; the reconnect and resume path is
unit-tested.

### Files API (#379)

The Files surface for the chat: three chat-transfer routes under
`/api/agents/:id/files` (the archive export/import pair lives in
[§ Save points, memory remote and archives](#save-points-memory-remote-and-archives-381)).
Bulk content never rides an HTTP request body end to end — it travels over the
agent's session channel (`sessions/files.ts`, S18's dial-out verdict), and the
console only streams between `req.raw`/`reply.raw` and the channel. Uploads
land in the agent home's `uploads/`; the agent's products are read from
`outputs/`.

| Method and path | Query | Body | Success |
|---|---|---|---|
| `GET /api/agents/:id/files/list` | `dir=uploads\|outputs` | — | `200 { dir, entries: [{ name, bytes, modifiedAt }], truncated, limits: { maxFileBytes, maxPerRequest } }` |
| `GET /api/agents/:id/files` | `path=<home-relative>` | — | `200` octet-stream with `Content-Disposition: attachment` and `Content-Length` |
| `POST /api/agents/:id/files` | `path=<uploads-relative>`, `sessionId`, `count` | raw `application/octet-stream`, `Content-Length` required | `201 { path, bytes, sha256, notified }` |

**Access matrix.** Identical to the session content routes: the owner, a
shared user and a shared group member are served; a non-owner administrator
gets `403 admin_metadata_only`; a stranger gets the gate's `404
agent_not_found`; an unauthenticated call is `401 unauthenticated`. The upload
additionally needs an active session of that agent (`404 session_not_found`
for a malformed/foreign/unknown id, `409 session_ended` for an ended or
content-expired row) and a live channel that advertised the `files` feature
(`409 agent_not_running` with no channel, `409 files_unsupported` for a
pre-#379 host).

**Validation and limits.** `path` must be a safe relative path: non-empty,
≤ 1024 UTF-8 bytes, ≤ 16 segments, no `..`/empty segment, no backslash or
control character, no segment starting with `.jukebox`. An upload path is
`uploads/`-relative and validated as the whole composed path, so it can never
name `outputs/`; a download path is home-relative. `count` is the number of
files in the user's upload action (default 1): above `SESSION_FILES_MAX_PER_REQUEST`
(default 20) → `413 too_many_files` before the body is read (the panel refuses
the same selection first). Missing/non-integer `Content-Length` → `411
file_length_required`; over `SESSION_FILES_MAX_BYTES` (default 100 MiB) → `413
file_too_large` before consuming the body, and a body that crosses the cap
mid-flight is aborted with the same answer. The POST carries the per-route
rate limit (`SESSION_FILES_RATE_PER_MINUTE`, default 60 per 60 s) → `429
rate_limited`; the download is an unlimited GET like every other read. The
deployment's effective values are read back from `GET /files/list`, so the
panel never hardcodes them.

**Listing bounds.** One `file_list_result` frame must fit under the channel's
256 KiB frame cap (the console closes a channel that exceeds it, taking the
chat with it), so the host cuts the name-sorted listing by a serialized-byte
budget (`SESSION_FILE_LIST_MAX_BYTES`, 128 KiB) before `SESSION_FILE_LIST_MAX_ENTRIES`
(1000). A cut listing answers `truncated: true`; the route preserves the flag
and the panel says how many files it is showing. The cut is deterministic: the
same directory yields the same sorted prefix.

**Transfer protocol.** An upload sends `file_put_begin { transferId, sessionId,
path, bytes, limits: { maxBytes } }`, then sequential `file_chunk` frames
(each at most 128 KiB of raw bytes, base64), then `file_put_end { sha256 }`.
The session host stages into `.jukebox-upload-<id>.part` in the target
directory, verifies the SHA-256 the console computed over the streamed bytes,
`fsync`s, and renames over the target (atomic, same directory, never follows a
link). A short write is retried until every byte landed, never counted as
success. A digest mismatch or an aborted/interrupted transfer discards the
temporary file; no partial file ever becomes visible. A download is the mirror
image: `file_get` → `file_result` (size) → `file_chunk` frames → `file_end`;
the console acks each dequeued chunk so the host keeps at most four unacked
chunks (backpressure), and a stalled transfer is aborted after 120 s. One
transfer at a time per agent: a competing start answers `409
file_transfer_busy`. The panel uploads its selection sequentially.

**Confinement and content.** The session host is where the file system is: it
resolves the agent home once, requires every managed directory to be a real
directory (never a symlink) whose real path stays under the home, follows a
download path's symlinks and refuses anything resolving outside the home, and
refuses a symlinked upload target. Containment is anchored to DESCRIPTORS, not
pathname snapshots: the harness can swap a path between the check and the use,
so the opened descriptor's target (`/proc/self/fd/<fd>`) must be inside the
home, and an upload's temp, rename and cleanup resolve through the verified
parent directory descriptor. The console applies the same normaliser
before sending. Uploaded content is untrusted: the console never parses,
executes, previews or logs it, and never injects it into the conversation —
the agent receives a fixed notification message naming the path. Every
download is `Content-Type: application/octet-stream` with `Content-Disposition:
attachment` (an ASCII fallback plus RFC 5987 `filename*`),
`Cache-Control: no-store` and `X-Content-Type-Options: nosniff` (the raw
hijacked reply never passes through the global `onSend` headers), so an
agent-authored HTML file is never rendered on
the console origin (ADR-012's accepted limitation is not widened).

**Audit.** Exactly one `file.upload` line per committed upload: `agentId`,
`sessionId`, `bytes` and the declared `count` — never the path, the file name,
the digest or the content (invariant 9). No audit line on any refusal and none
on the two GETs.

### Save points, memory remote and archives (#381)

The hmbox agent's memory directory (`$HERMES_HOME`, `/sandbox/home/.hermes`)
is one git repository inside the agent volume. The console lists its commits
("save points"), reverts to one without rewriting history, tags one, exports
or imports it as a tar and optionally pushes it to a plain git remote. All
work happens in the session host; the backend only carries frames
(`sessions/memory.ts`) and one row of remote metadata. No storage snapshot,
`VolumeSnapshotClass` or ReadWriteMany volume is involved.

| Method and path | Query / body | Access | Success |
|---|---|---|---|
| `GET /api/agents/:id/save-points` | — | owner, shared; non-owner admin `403 admin_metadata_only` (#581: tags and file counts are content) | `200 { savePoints: [{ id, time, sessionId, turn, filesChanged, tags }], memory: { ready, lastErrorCode } }` |
| `POST /api/agents/:id/save-points/:commit/revert` | — | owner only | `200 { commit, savePoint? }` (the new revert commit) |
| `POST /api/agents/:id/save-points/:commit/tag` | `{ name }` | owner only | `200 { commit, tag }` |
| `GET /api/agents/:id/memory-remote` | — | owner, shared | `200 MemoryRemote` |
| `PUT /api/agents/:id/memory-remote` | `{ url, credentialName? }` | owner only | `200 MemoryRemote`; `url: null` clears |
| `POST /api/agents/:id/memory-remote/push` | — | owner only | `200 { pushed: true }` (a failure returns its mapped code and records `lastErrorCode`) |
| `GET /api/agents/:id/files/export` | `dir=<home-relative>` | owner, shared | `200 application/x-tar` streamed with `Content-Length`, `no-store`, `nosniff` |
| `POST /api/agents/:id/files/import` | `dir=<home-relative>`; raw tar body (`application/x-tar` recommended, any raw body is streamed), `Content-Length` required | owner only | `201 { dir, bytes, entries, sha256 }` |

**Access.** `commit` must match `^[0-9a-f]{7,40}$` (`400 invalid_commit`
before any frame) and a tag must match `SAVE_POINT_TAG_PATTERN` plus the
host's `git check-ref-format` (`400 invalid_tag`). A non-owner administrator
may read the save-point list only (it is metadata) and answers `403
admin_metadata_only` on every write, the remote and archives; a shared
principal may list and export and answers `403 agent_owner_required` on a
write. A stranger gets the agent gate's `404 agent_not_found`; an
unauthenticated call is `401`. `dir` is a safe home-relative directory
(≤ 8 segments, no `.`/`..`/absolute, no `.jukebox*`, no harness-internal
names) → `400 invalid_dir`. With no live channel → `409 agent_not_running`;
a host that did not advertise `memory`/`files` → `409 memory_unsupported` /
`files_unsupported`. Remote failures map to `409` (`no_remote`,
`credential_unavailable`, `busy`), `400`/`404` for the save-point codes, and
`502` for an `io` failure.

**Behaviour.** The host commits after a turn only when `git status` is
non-empty: the subject is `turn <sessionId> <n>` and it never carries content.
It stages `memories/`, `SOUL.md` and only real marker-less directories under
`skills/` (a managed offering skill carries `.jukebox-skill.json` and is not
versioned). Revert is `git restore` plus one new commit — history is never
rewritten and an identical tree is a no-op. A push hands the named credential to the git child over an inherited pipe
(fd 3) that a private credential helper reads to answer git's credential
prompt; the value is never in the child's environment, argv, a log line or a
file. Git presents it as HTTP basic auth with an `x-access-token` username
(the point of the helper is that no header, environment value or config file
may carry it). The value is relayed from the credential-create handler's in-memory relay,
never stored, logged or audited, and a push after a backend restart answers
`credential_unavailable` until the owner saves it again (`https`/`http` URLs
only — an ssh URL with a credential is refused the same way). The host asks
for that value with the credential NAME and the exact remote URL it is about
to push; the console answers only when the configured remote's name and URL
both match, so a remote the owner changed meanwhile never lends an older URL
a newer credential (a mismatch returns no value and the push reports
`credential_unavailable`).

**Push egress (#514).** The composed sandbox policy carries one rule for the
remote's own host/port with git's HTTPS helper
(`MEMORY_PUSH_BINARIES`: `/usr/libexec/git-core/git-remote-http`, its `https`
name and `/usr/bin/git` — the supervisor matches the resolved real path, so
git's separate transport process is the binary to name) and nothing else; the
rule's provenance is `memory-remote` in the effective-policy report. The
admin ceiling still decides: a remote host outside it is reported
`blockedByAdmin` and composes no rule (the push then fails `network`). A
remote naming the console's own host, or a host that cannot be represented,
is dropped and reported like a bad approved row — never thrown, so a stored
row cannot brick the next create; endpoint exclusivity holds for this source
too. The
rule is composed at create/recreate and live-applied when `PUT /memory-remote`
changes the remote, so a running agent does not need a recreate. An
`ssh`/scp remote composes no rule: the relayed value is HTTP basic auth only.

**Archives.** One directory under the home travels as a ustar stream over
the #379 file channel (`file_export` → `file_export_begin` → chunks →
`file_end`; import mirrors it with `file_import_begin` and
`file_import_result`). The reader accepts regular files and directories only:
a symlink, hardlink, device, FIFO, GNU longname or PAX header is `400
invalid_file_path`; an absolute or `..` name is refused the same way. The total
tar bytes are capped by `sessions.filesMaxBytes` in both directions and the
entry count/depth by code constants (10,000 / 8). An export's `dir` is walked
from the requested components through verified descriptors (`O_DIRECTORY |
O_NOFOLLOW`): a symlinked or non-directory component is refused
(`invalid_path`) instead of selecting another subtree, even one inside the
home. Import parses into a fresh
temp directory inside the target, re-walks it for link entries and merges it
through the verified target descriptor; a refused entry leaves the target
untouched and writes nothing outside it. A failure after entries were already
replaced still rolls every operation back in reverse; if one of those
originals cannot be restored and verified (its anchored parent is gone, or the
backup is not the inode the apply recorded), the host never deletes that
backup: it stays in a `.jukebox-upload-backup-<id>` directory inside the
target and the import answers `500 import_rollback_incomplete`, so the target
is inspected rather than trusted.

**Audit.** Exactly one line per accepted write: `save_point.revert`
(`agentId`, a 12-char commit, `outcome`), `save_point.tag` (`agentId`, commit,
`tag`), `memory.remote.set` (`agentId`, `haveUrl`, `haveCredential`,
`outcome`), `memory.remote.push` (`agentId`, booleans, `outcome`),
`file.export` (`agentId`, `bytes`) and `file.import` (`agentId`, `bytes`, `entries`). The remote
URL, a credential name+value pair and any file content never reach a line.

### `GET /api/agents/:id/approved-rules` (#193)

Who: owner, admin or shared (`loadAgentForUser(req, id, { requireOwner:
false })` — the config-read matrix). Read-only: no lock, no gateway call.

Success: 200 `AgentApprovedRulesResponse` — `{ rules: AgentApprovedRule[] }`,
one entry per stored `(chunk, host, port)` approval, ordered by host, port,
then approval time: `{ chunkId, ruleName, host, port, binaries, origin:
'denial' | 'advisor', approvedBy, approvedAt }`. `approvedBy` is the raw
Keycloak sub (the `PolicyAuditEntry` precedent) and `approvedAt` an ISO
timestamp. The rows are chunk-scoped on purpose: the same host:port may
carry several approvals (the Configuration tab groups them by host:port and
shows every distinct approver). No provenance is carried here — the
effective-policy report (`network.hosts[].sources`) stays the single
provenance source.

Errors: 401; 404 `agent_not_found` (malformed id, unknown agent, stranger);
500.

### `DELETE /api/agents/:id/approved-rules/:host/:port` (#193)

Who: owner or admin (`loadAgentForUser(req, id, { requireOwner: true })`
FIRST — authorization precedes validation, ADR-011); the global
Origin/Sec-Fetch-Site gate covers DELETE. Deletes EVERY stored chunk row
for one exact hostname + port, then recomposes the agent's policy through
the same composition expression as the config PUT and live-applies it when
the sandbox is running (`agents/recompose.ts`, G1). The gateway remains the
decision authority: no approve/reject RPC is called and the draft history
is untouched; a revoked rule returns only through a NEW denial chunk +
approval (ADR-012 § Amendment 2026-10-22).

`host` must normalize to an exact, non-wildcard hostname and `port` must be
an integer 1–65535 (`^[0-9]{1,5}$`); otherwise 400 `invalid_approved_rule`
with nothing deleted. The NORMALIZED host is what is matched, so an
uppercase path segment still matches the stored lowercase row. The delete
is idempotent: a valid endpoint with no stored row answers 200 `{ removed:
false, … }` and still recomposes/applies (healing a previous failed apply).
A host another source still declares — an allowed host, the harness
baseline, a shared provider, or a credential-declared host (#177:
provenance only, never a composed rule) — keeps that source's own rule; the
revoke removes only the approved one.

Success: 200 `{ removed: boolean, applied: 'live' | 'pending' }`
(`removed: false` = no stored row; `applied: 'pending'` = the sandbox was
not running and `configVersion` was bumped when rows were removed).

Failure semantics — the row is deleted FIRST, on purpose (the durable
revocation is the stored row; the live apply is the second half and can
fail):

| outcome | response | side effects |
|---|---|---|
| applied | 200 `{ removed, applied: 'live' }` | none beyond delete + apply |
| not running | 200 `{ removed, applied: 'pending' }` | `configVersion` bumped when rows were removed (a `removed: false` retry does not bump again) |
| live apply failed | 502 `agent_runtime_failed` (fixed body, cause logged) | `configVersion` bumped ALWAYS (`restartRequired` true); row stays deleted; a retry re-composes and re-applies |
| compose failed | 502 `agent_runtime_failed` (cause logged) | `configVersion` bumped when rows were removed; row stays deleted; the retry converges |

Other errors (check order): 401; 403 `origin_mismatch`; 404
`agent_not_found` (malformed id, unknown agent, stranger, or the agent
vanished mid-request — the FK cascade already removed the rows); 403
`agent_owner_required`; 400 `invalid_approved_rule`; 409 `agent_busy` (the
lock wait expired — the queued revoke is CANCELLED and the row is
untouched); 502 `agent_runtime_failed`; 500.

Audit: one `network.revoke` event per committed revoke — `audit: true`,
`event: 'network.revoke'`, `agentId`, `host`, `port`, `removedRows` and
`applied` (`applied` | `not-running` | `apply-failed` | `compose-failed`),
with the acting user from the gate's logger binding (`actor`, `actorName`,
`admin`; ADR-015). Hosts and ports are non-secret policy data
(invariant 3). The committed-revoke exception is deliberate: the row is
deleted before the live apply, so the revocation is durable even when the
apply fails. Known consequence: the hard delete removes the row's
`approved_by`/`approved_at`, so `listApprovedRuleAudit` (and the admin
panel's audit join) loses that entry while the gateway's draft history
keeps when/what with `approvedBy: null`; this audit event is the durable
WHO record.

### `PATCH /api/agents/:id`

Who: owner or admin. `loadAgentForUser(req, id, { requireOwner: true })`.

Request JSON: `{ name?, description? }` (`UpdateAgentRequest`), at
least one field.

Success: 200 `AgentDetail` with the updated fields.

Errors: 401; 403 `origin_mismatch`; 404 `agent_not_found`; 403
`agent_owner_required`; 400 `invalid_body` / `invalid_name` /
`invalid_description`; 409 `agent_name_taken`; 500.

### `GET /api/agents/:id/config`

Who: owner, admin or shared. `loadAgentForUser(req, id, { requireOwner:
false })`.

Success: 200 `AgentConfig` (`{ allowedHosts, env, configVersion,
appliedGeneration, restartRequired, updatedAt }`). A missing row reads
as the empty config (version 0, `restartRequired: false`, `updatedAt:
null`). `restartRequired = configVersion > appliedConfigVersion`,
derived on every read, never stored. It is cleared by a sandbox
recreate (`POST /api/agents/:id/recreate`) plus the composer's
`markConfigApplied` call (issue #86/#88), and — for a running sandbox —
by the `PUT /api/agents/:id/config` live apply, but only when that write
left nothing pending (`replaceConfig`'s derived `restartRequired` is
false: a hosts-only write on a fully-applied row). An `env` change is
create-time only, so it is never stamped by the PUT and stays pending
until the next recreate; a failed live apply always bumps `configVersion`
to keep the flag honest, while a PUT whose status projection degrades
bumps only when the request's hosts changed (an unchanged-hosts write
has nothing to apply). The applied stamp is a compare-and-set (#169):
`markConfigApplied` stamps only the `configVersion` its caller composed
the sandbox from, so a config write landing between that compose and the
stamp is refused and leaves `restartRequired` true (the pre-stamp re-read
is the first-line guard; the conditional write closes the residual
window). Bump ownership: the *store* bumps
`configVersion`/`updatedAt` only for an `env` change
(`agent-config-store.ts` CONFIG_CHANGED); the *route* additionally
bumps when the request's hosts changed and the sandbox is not running
(off/starting/stopping/error; row existence gates the update leg — a
fresh no-row insert is already version 1 over applied 0), so a stopped
sandbox's `restartRequired` reports the pending recreate (see the PUT
below). Host policy changes apply live on a running sandbox (S11 Q2
verdict, 2026-11-02); an approved rule has its own live paths — an
approval merges at the gateway (S11 Q4) and a revoke (#193) recomposes and
applies the curated policy — and neither bumps `configVersion` on success,
while credential changes are NOT live (they still bump via
`bumpAgentConfigVersion` — #87). The agent detail and list routes do not
carry the flag.

Errors: 401; 404 `agent_not_found`; 500.

### `PUT /api/agents/:id/config`

Who: owner or admin. `loadAgentForUser(req, id, { requireOwner: true })`
— authorization precedes validation; the global Origin/Sec-Fetch-Site
gate covers PUT (no route-local CSRF).

Request JSON: `{ allowedHosts, env }` (`UpdateAgentConfigRequest`),
both required, replaced wholesale. Hosts are normalized (trim +
lowercase), de-duplicated and sorted. Bump ownership: the *store* bumps
`configVersion` only for an `env` change; the *route* additionally
bumps when the request's hosts changed and the sandbox is not running
(off/starting/stopping/error; row existence gates the update leg — a
fresh no-row insert is already pending) so `restartRequired`
reports the pending recreate — host policy changes apply live on a
running sandbox (S11 Q2 verdict, 2026-11-02) and do NOT mark restart
required there; an approved rule has its own live paths (an approval
merges at the gateway, S11 Q4; a revoke recomposes and applies, #193),
while an `env` change is create-time only and credential changes are NOT
live (#87 still bumps via `bumpAgentConfigVersion`). `env` keys must match
`^[A-Z_][A-Z0-9_]*$` (≤ 128 chars), must not be reserved
(`HOME`/`PATH`/`USER`/`HERMES_HOME`, `TMUX*`, `JUKEBOX_*`, the derived
inference keys), and values must be strings of at most 4096 characters without
control characters and must not start with `openshell:`; a schema-level
guard rejects credential-shaped names and values. A `*.domain` host is
rejected (`400 invalid_host` — wildcard hosts are not supported; list
exact hostnames; S11 Q1 probes 4/5): the sandbox policy composer cannot
represent a wildcard. The console's own hostname is reserved (#354, S18
endpoint exclusivity): a host that normalizes to the public origin's host
is refused with `400 console_host_reserved`, because the session channel
rides that host and the sandbox may reach it for the session-host binary
only. When the hosts change and the live apply does not
happen (the sandbox is not running), the route bumps `configVersion` so
`restartRequired` reports the pending change (#86 round 2): a stopped
sandbox is resumed by `start()` without recomposing, and an absent
sandbox's next `createSandbox` composes the hosts and clears the flag
via `markConfigApplied`.

Success: 200 — the same `AgentConfig` shape as GET.

The whole read→compose→write→apply→stamp span of this route is
serialized per agent behind the lifecycle lock (#179): overlapping
config PUTs (and a DELETE or lifecycle op) queue instead of
interleaving, so the last writer's live apply always matches the last
writer's row. The live-apply stamp is conditional on the version this
request wrote (#169, compare-and-set): a `config_version` bump landing
between the write and the stamp — e.g. a shared-providers replace, which
takes no agent lock — refuses the stamp, so the response reports
`restartRequired: true` instead of silently clearing it. The audit line
survives a post-commit failure of the applied branch's re-read/stamp or
the final response read: the committed host count is already in hand, so
`agent.config` is emitted and the request still answers today's 500 (#275).
The pending-bump leg keeps its log-and-continue: it cannot throw, so it
neither loses the line nor changes the answer.

Errors (check order): 401; 403 `origin_mismatch`; 404
`agent_not_found` (malformed id, unknown agent, stranger, or the agent
vanished between lookup and write — including a row deleted while the
request waited for the lock, #179); 403 `agent_owner_required`; 400
`invalid_body` / `invalid_host` / `invalid_env_name` /
`reserved_env_name` / `invalid_env_value` / `secret_value_rejected`
(rejection bodies and log lines name keys or indexes only, never
values — ADR-012); 409 `agent_busy` (another config/delete/credential
operation held this agent's lock past `AGENT_LOCK_WAIT_TIMEOUT_MS`; the
request's queued work is CANCELLED, not deferred — the config write never
runs after the 409, and a retry starts fresh — #179; lifecycle no longer
contends this lock since #372); 502
`agent_runtime_failed` — a compose failure (pre-commit: nothing is
stored, applied or audited) or a failed live apply (the stored write
stands and the 502 audits `outcome: 'live-apply-failed'`; the live apply
renders through `sendRuntimeError`); 500.

### `DELETE /api/agents/:id?deleteData=true|false`

Who: owner or admin. `loadAgentForUser(req, id, { requireOwner: true })`.
`deleteData` is required, exactly `true` or `false`: `true` deletes the
agent's PVC; `false` keeps it (#79/#143): the PVC is labeled
`agents-jukebox.io/orphaned=true` and stripped of the attachable label, the
kept volume is recorded in the `agent_kept_volumes` ledger, and its owner
(or an administrator) can list and purge it afterwards — see `GET
/api/kept-volumes` below. The console still cannot enumerate orphaned PVCs
out of band (the Role has no PVC `list`), so volumes kept before this
version are neither listed nor counted. A registered shared PVC is NEVER
deleted or relabeled by an agent delete (#92, the ADR-010 amendment): the
volume step touches only the agent's own `volume_name` — the shared claim
is other agents' storage too, and it survives with its registry row.

**The kept-volume bound (#143).** A `deleteData=false` delete is refused
with `409 kept_volume_limit_reached` when the AGENT OWNER already keeps
`maxKeptVolumesPerUser` volumes (the `quotas` singleton's third limit,
default 5, `0` = no bound; adjust it at `PUT /api/admin/quotas`). The
check is a PREFLIGHT inside the per-agent lock, before anything is
destroyed: on refusal the agent row, its sandbox, every credential and
the PVC are untouched (no sandbox removal, no teardown, no relabel) — the
caller can only resolve it by purging a kept volume or deleting this
agent with `deleteData=true`. The count is the owner's, never the
caller's, and it never includes the volume this delete is about to keep:
a retried delete is guaranteed never to be refused by the ledger row its
own failed attempt wrote. An admin is exempt for their OWN agents only
(an admin deleting someone else's agent is refused against that user's
bound). `deleteData=true` is never refused. A failed quotas or kept-count
read fails closed (500), never an unbounded delete. Order on an accepted
delete is K8s-first: the PVC is orphan-labeled, then the ledger row is
inserted (`ON CONFLICT (pvc_name) DO NOTHING`), then the agent row is
deleted; a ledger-insert failure is a 500 with the agent row intact while
the orphan patch is idempotent, so a retried delete converges (the
operator runbook names it). A stale ledger row after an out-of-band PVC
delete keeps holding a slot until purged — purge treats an already-gone
PVC as success.

Success: 204, empty body.

A failed or refused removal (lock-wait 409, `lifecycle_outcome_unknown`,
`sandbox_name_conflict`, 502/504, `credential_teardown_failed`,
`volume_delete_failed`) still best-effort stamps the agent's `updatedAt`:
the column marks the last operation to enter the runtime or the lock,
not an activity change — a rename and recreate's generation bump move it
too, and a failed stamp write (logged as a warn) never changes the
response. A successful delete removes the row (#224).

The sandbox is removed first, via `agents/runtime.ts`'s `remove`,
before the row or the volume is touched (D10, #80): a failure or
timeout here leaves the agent row and its volume untouched. Inside the
same synchronous, locked span the agent's `agent_runtime` row is cleared
after `runtime.remove` succeeds (so the reconciler stops touching the
agent) and restored — observed `off`, failure budget kept — if a later
delete step fails (#372, ADR-018); delete semantics are otherwise
unchanged and no desired-state write happens. Once the
row is gone, the agent's attached `/term/:agentId` sockets are
re-decided and any still open are closed with `4403`
`TERM_CLOSE_REVOKED` before the response (#150,
[`overview.md`](overview.md#terminal-frame-protocol) § Live revocation);
in the usual ordering the sandbox removal above has already ended the
exec, so the exit path closes them first and this cut applies only to a
socket the exec death has not yet reached.

For every `agent_credentials` row — read before the sandbox is removed,
because the row step's `ON DELETE CASCADE` would take them with it — the
route then releases the gateway state: the workspace provider and its
platform profile, provider → profile per row, both `allowMissing`, ordered
`createdAt, name`. Providers are released for **both** `deleteData` values
(a credential is not storage). The loop is bounded by the request's one
delete budget (`agents/delete-budget.ts`): a row starts only while the
remaining budget can fund both of its gateway calls (each
`GATEWAY_RPC_TIMEOUT_MS`, so `2 ×` it per row) and still leave the volume
step its own 10 s reserve — `40 000 ms` at the chart defaults. A row the
budget cannot fund makes **neither** call; the route answers the same fixed
`502 credential_teardown_failed` with the agent row, the volume and every
credential row still present (already-released rows are `allowMissing`
no-ops on retry), so a retry converges. A failed delete answers that same
502 (#176/#236).

Errors: 401; 403 `origin_mismatch`; 404 `agent_not_found` (unknown
agent, stranger, or the row vanished between the lookup and the delete
— including a concurrent lifecycle operation that committed while this
delete waited for the lock, #179); 403
`agent_owner_required`; 400 `invalid_delete_data`; 409
`kept_volume_limit_reached` (#143 — the agent owner already keeps the
maximum kept volumes; nothing was touched: the sandbox, the credentials,
the PVC and the agent row are unchanged; only a `deleteData=false` delete
is refused); 409
`agent_busy` (another config/credential/approval operation held this
agent's lock past `AGENT_LOCK_WAIT_TIMEOUT_MS`; the delete's queued work
is CANCELLED, not deferred — a 409 means the delete did not happen and it
will not run later; a retry starts fresh — #179); 409
`sandbox_name_conflict` (the sandbox's labels do not match this agent —
`remove()`'s label guard: an out-of-band sandbox reused the name; the
owner cannot delete the agent until an operator removes the foreign
sandbox with the `openshell` CLI, following the
[operator runbook](deployment.md#operator-runbook-foreign-or-legacy-gateway-sandboxes);
the console has no sandbox route outside the agent routes); 409
`lifecycle_outcome_unknown` (the sandbox-removal ADMISSION reached the
mutating-RPC deadline, so whether the sandbox is gone is unknown: the
row and volume are kept, and a blind retry cannot be trusted — reload
the agent and observe before retrying; a LATER delete retry converges
because `deleteAndWait` is idempotent by name with `allowMissing`
(#224); 502 `agent_runtime_failed` (the sandbox could not be
removed, #80); 504 `agent_runtime_timeout` (the removal did not
finished inside `agentRuntime.deleteTimeoutMs`, #80); 502 `credential_teardown_failed`
(a credential provider or profile could not be released, or the request's
teardown budget ran out first; the sandbox is already gone, while the agent
row, the volume and every credential row survive and a retry converges
(#176/#236); 502 `volume_delete_failed`
(issue #79: the volume could not be deleted or relabeled; the agent is
not deleted); 500.

### `GET /api/kept-volumes` (#143)

Who: any session (the global gate only). The caller's OWN kept volumes —
the `agent_kept_volumes` ledger rows whose `owner_sub` is the session's
sub, newest first. An admin sees their own rows here too; the cross-owner
list is `GET /api/admin/kept-volumes`.

Success: 200 `KeptVolumeListResponse` (`packages/shared/src/agents.ts`):
`{ volumes: KeptVolume[], truncated }` — each volume `{ pvcName, agentId,
agentName, ownerSub, keptAt }`. `agentName` is the name the agent had at
deletion (a label, not a key); there is no size. Volumes kept before this
version have no ledger row and are not listed. A volume whose PVC was
deleted out of band keeps its row, stays listed and holds a slot until
purged; purging frees the slot without touching a PVC.

`?limit=` goes through the shared list parser (default and clamp
`AGENTS_LIST_MAX` = 500; anything that is not a positive integer → 400
`invalid_limit`); the route reads `limit + 1` rows so `truncated` is exact
— `truncated: true` means more of the caller's rows exist than fit in this
list, and the owner page shows that notice instead of a silent cut. There
is NO offset or cursor — a second page is never fetchable; the cap is a
load bound, not a browsing surface (#251).

Errors: 401; 400 `invalid_limit`; 500.

### `DELETE /api/kept-volumes/:pvcName` (#143)

Who: the row's owner or an administrator — the target is a LEDGER ROW, not
an agent, so `loadAgentForUser` does not apply. The `:pvcName` must be a
canonical `agent-<uuid>` name; the route refuses anything else before any
database or Kubernetes call, `volumes.remove`'s own
`assertAgentVolumeName` is the second barrier between a stored string and a
PVC `DELETE`, and the chart's `console-pvc-guard` ValidatingAdmissionPolicy
(#256) is the third: it refuses any PVC write by the console ServiceAccount
that is not an `agent-` name carrying the `agents-jukebox.io/agent` label.
The console Role has no PVC `list` and this route never gains one.

Order: the PVC is deleted first (through the same primitive the agent
delete uses), then the ledger row. A Kubernetes failure keeps the row and
answers 502, so a retry converges; `remove` treats an already-gone PVC
(404) as success, so purging a stale row after an out-of-band
`kubectl delete pvc` frees the slot with no PVC to delete.

Five callers: malformed name, unknown name, another user's row (stranger),
a shared user and a group member of the (now deleted) agent all get the
SAME byte-identical `404 kept_volume_not_found` — a share is a grant on
the agent row, which is gone in the same request that wrote the ledger
row, so a former shared user has no claim on the kept data. Unauthenticated
is 401 from the global gate.

Success: 204, empty body.

Errors: 401; 403 `origin_mismatch` (unsafe method, global gate); 404
`kept_volume_not_found` (unknown, malformed or not yours); 502
`kept_volume_delete_failed` (the PVC could not be deleted; the row is
still listed); 500.

### `POST /api/agents/:id/start`

Who: owner, shared or admin. `loadAgentForUser(req, id, { requireOwner: false })`.

Writes the desired state (`desired_state = 'running'`) and answers with the
durable projection (#372, ADR-018). The route never calls the gateway: the
reconciler observes the sandbox and runs the one step toward the desired
state (create when absent; `startSandbox` when stopped or suspended, see
[§ Status projection](#status-projection-80-372); already running → no-op),
retrying with backoff. The fast-transition wait is **0 ms** — the intent
write signals the loop and the SPA's 500 ms poll renders the transition.
The Chat tab also uses this route to wake a stopped agent when it is
opened (#375, the 2026-12-03 Decided bullet): one call per open, the same
cap and audit; creating a session or loading the list does not wake.

With `agentVolumes.bindingMode: WaitForFirstConsumer` the reconciler's
create step waits for the claim to bind once the sandbox exists (ADR-010
amendment, #401); a timeout records `last_error = volume_provision_failed`
(the wire `errorCode`) and leaves the sandbox for a Recreate (the
pinned gateway deletes by name only; non-destructive recovery), and the
projection reaches `error` at the attempt bound — never an indefinite
`starting`.

Request body: none (empty JSON object).

Success: 200 `AgentDetail` with the projected `status` (`starting` when the
sandbox is not yet running at the generation; the observed word otherwise).
The body's `updatedAt` is the best-effort attempt stamp written after the
intent write. The same stamp applies to `stop` (success path only — there
is no synchronous attempt left to fail); a refusal before the intent — the
running-cap 409, the PVC 5xx — and the row-gone 404 do not stamp. The
column is not an activity signal: a rename moves it too (#224).

Errors: 401; 403 `origin_mismatch`; 404 `agent_not_found` (unknown
agent, stranger, or the row vanished at the intent write); 409
`setup_incomplete` (#369 r2 — an offering agent whose setup status still
reports a blocking missing entry (a required connection/credential, an
unresolved or unattached shared provider, a failed host write or attach).
The body is the unified `{ error }` shape plus `missing: [{ kind, name,
... }]` — names, ids and codes only, never a value. A recoverable typed
`start` entry does not block the retry (a start is how it is retried), a
recorded `network-opening` never blocks, and the provisioning/credential
auto-start paths call the runtime directly so their semantics are
unchanged); 409
`running_limit_reached` (#94/#372 — the agent OWNER's durable running count
(`running`/`starting`, or an observed `running`/`starting` sandbox whose
display is `error` — [§ Status projection](#status-projection-80-372)) has
reached `max_running_agents_per_user`; a
shared user's or another admin's start consumes the owner's slots, and
the exemption covers only an admin's OWN agents; a start of an agent
already occupying a slot (projected or observed `running`/`starting`)
occupies no new slot and is allowed through;
advisory-strength under concurrent starts — the count is a projection, not
a row lock); 500
`internal` (the route's generic catch-all for any unexpected handler
failure — including the agent PVC's existence lookup failing, which is
fail-closed: the sandbox is never admitted against unknown storage);
502 `volume_provision_failed` (the agent PVC was missing — a create cut
between the row commit and the provision, #180 — and the re-provision
attempt failed; the PVC is re-provisioned from the recorded offering
release's `volumeSize` when present (#366), else the per-harness catalog
`volume_size`, `AGENT_VOLUME_SIZE` fallback); 507
`storage_quota_exceeded` (the namespace storage `ResourceQuota` refused
the re-provision); 429
`rate_limited` (#184 — the caller's `sub`-keyed bucket, 10 requests per
60 s window per route, admins included; every counted response carries
`x-ratelimit-limit` (the bucket max), `x-ratelimit-remaining` and
`x-ratelimit-reset` (window remainder in seconds), and a refused one
adds `Retry-After` in seconds; the body is the unified shape).
Unlike the create route, the agent row PREDATES the
request and is never rolled back — a failed start leaves the agent
startable-retryable; a 409 `create_failed` from the API server means a
concurrent start healed the PVC first and the request proceeds. The
shared claim (`sharedVolumeName`) is never re-provisioned here.

A runtime step that keeps failing is not a route error: the projection
turns `error` after the attempt bound (8 consecutive failures), the code
stays in the server log (`last_error`), and the next intent or the hourly
retry recovers. The pre-#372 live codes (`agent_busy`,
`agent_runtime_*`, `sandbox_name_conflict`, `credential_rule_l4_only`,
`credential_env_var_conflict`, `agent_env_invalid`) can no longer be
produced by this route.

### `POST /api/agents/:id/stop`

Who: owner, shared or admin. `loadAgentForUser(req, id, { requireOwner: false })`.

Writes the desired state (`desired_state = 'stopped'`) and answers with the
durable projection (#372, ADR-018). The reconciler calls `stopSandbox` when
the sandbox is running; already stopped or absent is a converged no-op. The
route never calls the gateway; the fast-transition wait is 0 ms.

Request body: none (empty JSON object).

Success: 200 `AgentDetail` with the projected `status` (`stopping` while a
running sandbox has not yet stopped; the observed word otherwise). The
attempt stamp applies on success (as on `start`).

Errors: 401; 403 `origin_mismatch`; 404 `agent_not_found` (the row vanished
at the intent write); 429 `rate_limited` (10/60 s, #184; the
`x-ratelimit-*` headers as on `start`); 500 `internal`. No PVC-heal codes
(stop never provisions — the #180 self-heal runs on start and recreate
only) and no live-runtime codes (a failed step is the projected `error`
after the attempt bound).

### `PUT /api/agents/:id/keep-running` (#374)

Who: the agent's owner or an administrator (`loadAgentForUser(req, id,
{ requireOwner: true })`; a shared user gets `403 agent_owner_required`, a
stranger the usual `404 agent_not_found`). The owner's switch that suspends
the idle stop for a bounded time (ADR-018 amendment 2026-12-06).

Request JSON `KeepRunningRequest`: `{"minutes": <integer 0..10000>}` — `0`
turns the switch off; a positive value is clamped to
`quotas.maxKeepRunningMinutes`. A `0` cap forbids turning the switch on
(`403 keep_running_forbidden`); `{"minutes": 0}` is always accepted.

Success: 200 `KeepRunningResponse` — `{ keepRunningUntil: ISO | null,
maxKeepRunningMinutes }`. The expiry is `now() + minutes` computed in the
store's statement (one clock); an expired value behaves like `null` and is
never nulled by a job. One `agent.keep-running` audit line
(`{ agentId, minutes: <effective>, enabled }`) follows the commit. The
switch is not a lifecycle intent: it does not wake the reconciler; the next
idle sweep (≤ 30 s) reads it and moves the warning deadline.

Errors (check order): 401; 403 `origin_mismatch`; 403
`agent_owner_required`; 404 `agent_not_found`; 400 `invalid_body` /
`invalid_minutes`; 403 `keep_running_forbidden`; 429 `rate_limited` (the
same 10/60 s sub-keyed bucket as the lifecycle routes, #184); 500.

### `POST /api/agents/:id/recreate`

Who: owner, shared or admin. `loadAgentForUser(req, id, { requireOwner: false })`.

Commits one transaction that bumps `generation` and sets
`desired_state = 'running'` (with a baseline row one generation behind when
none exists), then answers the bumped row (#372, ADR-018 D6). The
reconciler deletes the existing sandbox (waiting up to
`agentRuntime.deleteTimeoutMs`) and creates a fresh one at the bumped
generation — never the reverse order. Used when a startup-only setting
changed and a stop/start cannot pick it up.

Request body: none (empty JSON object).

Success: 200 `AgentDetail` with `generation` incremented and the projected
`status` (`starting` — the replace is pending or in flight).

Errors: 401; 403 `origin_mismatch`; 404 `agent_not_found` (the row vanished
at the intent write); **409 `running_limit_reached`**: a recreate ends in a
sandbox create, so it is charged against the agent OWNER's running quota
exactly like a start (#94 review ruling; a recreate of a stopped agent is
not a cap bypass; the already-occupying short-circuit (projected or observed
`running`/`starting`) keeps the legitimate running-agent recreate passing —
it occupies no new slot — and
the check runs before the intent, so a refused recreate leaves the sandbox
untouched); 429 `rate_limited` (10/60 s, #184; the `x-ratelimit-*` headers
as on `start`); 500 `internal`.

Like start, recreate first self-heals a missing agent PVC (the #180
create-cut heal: re-provision from the recorded offering `volumeSize`
(#366) or the catalog `volume_size`, row kept, shared claim never
re-provisioned — see start's Errors for the 500/502/507 shapes).

The reconciler's create leg classifies the same gateway refusals
(`credential_rule_l4_only`, `credential_env_var_conflict`); they are no
longer route errors — the route has already answered 200 with `starting`,
and a persistent refusal surfaces as the projected `error` after the
attempt bound, with the code in the server log
(see
[§ Credentialed hosts and L4-only rules (#212)](deployment.md#credentialed-hosts-and-l4-only-rules-212)
and
[§ Credential env-var collision guard (#334)](deployment.md#credential-env-var-collision-guard-334)).

### `POST /api/agents/:id/term/ticket`

Who: owner or a shared principal. `loadAgentForUser(req, id, { requireOwner: false })`
(#81) lets a shared caller mint, but a **non-owner administrator is refused
`403 admin_metadata_only`** before the runtime probe (#581: the terminal is
content, and an administrator never reads content).

Mints a single-use, 30 s ticket bound to this agent id and the caller's
principal snapshot (`sub`, groups, admin flag at mint time), for the
SPA to open `/term/:agentId?ticket=…` (see
[`overview.md`](overview.md#console-authentication) and its § Terminal
frame protocol). The store is PostgreSQL-backed (the shared `term_tickets`
table, migration `016`) and the ticket is persisted only as
`sha256(ticket)` — the plaintext appears in this response and nowhere
else. Any console replica can consume it exactly once (one atomic
`DELETE … RETURNING`), and a console restart does not lose it.
Authorization resolves before anything agent-dependent
(D2): a stranger or malformed id never reaches the runtime status call.
The request body is not used — but it is validated: it must be absent or
an empty JSON object.

Request body: none or `{}` — the route's only body schema declares
`type: ['object', 'null']` with `additionalProperties: false` (#105), so
an extra key, an array or a JSON string is `400 invalid_body`. The body
is otherwise unused; it carries no field.

Success: 200 `TermTicketResponse` — `{ ticket, expiresAt }`
(`expiresAt` an ISO timestamp, from the database clock).

Errors: 401; 403 `origin_mismatch`; 400 `invalid_body` (a body that is
neither absent nor an empty JSON object, #105 — rejected before the
handler, so before the per-user rate-limit bucket); 404
`agent_not_found` (malformed id, unknown agent, or a stranger); 409
`agent_not_running` (resolved and authorized, but `status !== 'running'`
at mint time); 502
`agent_runtime_failed` (the live status projection itself threw); 503
`auth_unavailable` (tickets not configured for this deployment, **or the
ticket-store write failed** — a transient database failure, logged once,
never a 500); 429
`rate_limited` (#184 — the caller's `sub`-keyed bucket, 30 mints per
60 s, admins included; a refused one adds a `Retry-After` header in
seconds and the body is the unified shape — the `x-ratelimit-*` headers
as on `start`). A
successful mint does not guarantee the agent is still `running` by the
time the websocket upgrades — the upgrade re-checks and answers 4409
after the handshake if it is not (overview.md § Websocket).

### `PUT /api/agents/:id/shares`

Who: owner or admin. `loadAgentForUser(req, id, { requireOwner: true })`.

Request JSON: `{ shares: [{ principalType: 'user' | 'group', principal
}] }` (`ReplaceSharesRequest`) — replaces the full share list. A `user`
`principal` is a non-empty Keycloak `sub`; a `group` `principal` is a
full Keycloak group path beginning with `/` (e.g. `/devs`, at most 255
characters) — anything else is `400 invalid_shares`, with **no**
normalization (no silent `/` prefix, #196).

Success: 200 `{ shares }` (`ReplaceSharesResponse`).

After the write commits, the route re-decides the agent's attached
`/term/:agentId` sockets against a fresh row and closes every one the new
list no longer authorizes with `4403` `TERM_CLOSE_REVOKED` before this
response; a re-check whose store read fails closes nothing and logs one
warn record ([`overview.md`](overview.md#terminal-frame-protocol) § Live
revocation, #150).

Errors: 401; 403 `origin_mismatch`; 404 `agent_not_found`; 403
`agent_owner_required`; 400 `invalid_body` / `invalid_shares`; 500.

### `GET /api/agents/:id/credentials`

Who: owner, shared or admin. `loadAgentForUser(req, id, { requireOwner:
false })`.

Success: 200 `AgentCredential[]` (`packages/shared/src/agents.ts`) —
`{ id, name, envVar, hosts, createdAt, needsReEntry? }`, ordered
`createdAt, name`. The list is the reference rows only: the gateway-side
provider name and the credential value are never returned
(`AgentCredential` carries no `providerName` and no `value` field — pinned
by a unit test).

`needsReEntry` (#191) is **derived at read time**, never stored: the live
platform profile of each credential (`aj-<uuid>`) is compared by content
(ignoring `resourceVersion`) against the profile the current composition
would generate (the stored row + the harness catalog's profile template +
the compiled `HARNESS_BINARIES`). Three states:

- `true` — the live profile drifted or is missing; the credential cannot
  work and the user must replace it (delete + create re-enters the value),
  or an operator converges (`ops/cli.js credential-profiles`).
- `false` — the live profile is in sync.
- **absent** — the derivation did not run.

A platform-profile or harness-catalog read failure answers **200** with the
rows unmarked and one warn (never a 500 — the reference rows stay readable
during a gateway outage); the next successful list corrects the marker. Zero
credentials make no gateway call. Cost: one paginated platform-profile list
per non-empty read — no write, no cache. A failed refresh is signalled by
this marker plus an ids-only log line, never by `restartRequired` alone.

Errors: 401; 404 `agent_not_found`; 500.

### `POST /api/agents/:id/credentials`

Who: owner or admin. `loadAgentForUser(req, id, { requireOwner: true })`
— authorization precedes validation.

Request JSON: `{ name, envVar, hosts[], value, connectionId? }`
(`CreateCredentialRequest`). `connectionId` (#455, migration 040) explicitly
links the credential to a declared `source: 'user'` connection of the
agent's offering; anything else (an unknown id, an organization connection
or a non-string) answers `400 invalid_connection_link`. A credential serves
at most one connection: a second link to the same connection answers
`409 credential_connection_taken` (the partial unique index on
`(agent_id, connection_id)`). The response and the list carry `connectionId`
when linked; a row created before migration 040 keeps `NULL` and is never
backfilled — the setup computation falls back to the name-equals-connection
convention for it. `name` follows
`^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$` — except #369 r4: a name equal to one of
the agent offering's DECLARED connection ids follows the schema's id pattern
(`^[a-z][a-z0-9-]{0,62}$`, which may end in `-`), so the setup page's
fixed-name form can save it; an undeclared connection-shaped name keeps the
regular rules. `envVar` must match
`^[A-Z_][A-Z0-9_]*$` (≤ 128 chars) and must not be reserved: exact
`HOME`/`PATH`/`USER`, `TMUX*`, `JUKEBOX_*`, and every derived inference
key (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, …) are rejected. The five
native credential names (`ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`,
`CODEX_API_KEY`, `OPENCODE_API_KEY`, `AIAND_API_KEY`) are accepted
(ADR-012 amendment 2026-10-23) **unless the agent harness's platform
provider already supplies that name** — such a credential could never
attach. The create answers `400 credential_env_var_conflict` naming the
variable and the conflicting platform provider (for ccbox the refused name
is `ANTHROPIC_AUTH_TOKEN`). The ccbox harness also consumes
`ANTHROPIC_API_KEY` itself — Claude Code presents it as `x-api-key`, which
overrides the platform provider's bearer token — so that name is refused
with the same code and a message naming the harness behaviour (#394; the
`HARNESS_CONSUMED_ENV` row in the same module). Choose a name the harness
does not consume, for example `MY_MAAS_KEY`, and reference it from the
tool's own configuration.
The env-key authority is the committed table
`HARNESS_PLATFORM_ENV` (`packages/shared/src/harness-credentials.ts`),
pinned to `infra/openshell/profiles/*.yaml` by
`profiles-consistency.test.ts`; the live profile matching the configured
provider name adds its declared env vars (additive defense only). An empty
`LAUNCH_PROVIDER_<HARNESS>` means no platform provider is attached: no
profile read and no platform collision source — the credential and channel
sources below still refuse.
One composed check treats every variable already taken on the agent as
refused: the harness's platform/consumed variables above, the session
channel's reserved variable (a catalog row declaring `chat`; the
validation-time `JUKEBOX_` prefix already answers it), any other
relayed credential's variable, and each attached shared provider's
env-var set (#342 — its registry row's recorded `envVar` unioned with the
env vars its live instance injects, read in the second pass). A second
credential reusing a taken
variable answers the same `400 credential_env_var_conflict` — naming the
variable and, for a credential collision, the existing credential's name,
never a value — before any write (#343). A pre-existing row wins over a
committed platform/harness key, so the refusal names the existing row
rather than a provider.
`hosts` are exact hostnames only (no
`*.domain`, no IP literals), normalized, de-duplicated, sorted, ≤ 100.
`value` is relayed byte-exact: ≤ 4096 chars, no control characters,
never trimmed.

The backend generates an OpenShell provider profile for the agent's
harness (binaries from the shared `HARNESS_BINARIES` table, endpoints
from the request's hosts, `bearer`/`authorization` auth style), imports
it platform-scoped, creates the workspace-scoped provider with the
value, and stores only `{name, provider_name, hosts, env_var}` in
`agent_credentials` — the value is never a column, never in a log line
(a scrubber test enforces it), never in any response. Each endpoint is
`port 443` on the requested host with the deployment's API path:
`/v1/**` by default, and for ccbox the path of the shared env's
`JUKEBOX_ANTHROPIC_BASE_URL` (`/maas/v1/**` when the translating proxy
is enabled, #302) — the console reads that ConfigMap once at boot, and a
catalog profile template's own `endpoints[].path` still wins. The row is
inserted before the gateway calls; any provider failure compensates
(provider → profile → row) and answers a fixed 502. The write bumps
`config_version` so `restartRequired` becomes true until the agent is
recreated.

Hosts are checked against the administrator's network ceiling at create,
and again at every recreate when providers attach (a pre-existing row the
ceiling no longer admits attaches without its provider, with a warn
(#177)).

The create runs the guard in two lookups over one composition, all inside
the per-agent lock and before `randomUUID`, `registerSecret` and the row
insert; a refused request writes nothing and registers no secret. The
FIRST lookup is relayed-row only, with no gateway and no registry read: a
variable held by an existing
relayed credential is refused naming that credential. On a miss the
SECOND lookup reads the live sources: when a platform provider
is attached, the create reads the platform profiles once (after the
ceiling and hosts refusals) and refuses a variable taken by the committed
`HARNESS_PLATFORM_ENV`/`HARNESS_CONSUMED_ENV` table or the matching live
profile — a harness-consumed name keeps its harness sentence. It also
reads the attached shared providers LIVE-AWARE — each registry row's
recorded `envVar` unioned with every env var its live instance injects
(the instance's stored credential names from `ListProviders` — values
redacted, never read — plus its current profile's declared keys, instance
name → type → profile, #342) — so a key the row does not name
cannot slip past; a failed shared-provider read fails closed with the
same 502. An agent with no platform provider and no attached shared
provider performs no gateway read. The channel
reservation is evaluated in the same final lookup and answers last, after
the platform check (so a channel-only name on a platform-attached agent
with an unreadable profile list is the same fail-closed 502), without any
gateway read when no platform provider is attached. A profile-read failure
fails closed (`502 credential_env_check_unavailable`, retry) — never a
silently unvetted 201.

The create holds the agent's config lock for its whole span — the same
per-agent lock the config PUT and DELETE use (lifecycle no longer takes it
since #372) — and re-checks inside it that the row still exists (a
liveness check, not an auth re-run). A create queued past
`AGENT_LOCK_WAIT_TIMEOUT_MS` answers `409 agent_busy`, its queued work is
cancelled, and it writes nothing (#176).

Success: 201 `AgentCredential` (`{ id, name, envVar, hosts,
createdAt }` — no `value`, no `providerName`, and no `needsReEntry`: the
derived marker exists only on the list response, #191).

Rotation = delete + create (no rotate endpoint, no provider update
path — `infra/dev-install/providers.md` § 4b is operator-only).

Errors (check order): 401; 403 `origin_mismatch`; 404
`agent_not_found` (malformed id, unknown agent, stranger); 403
`agent_owner_required`; 400 `invalid_body` / `invalid_credential_name`
/ `invalid_env_var` / `reserved_env_var` / `invalid_hosts` /
`invalid_host` / `invalid_value` (rejection bodies and log lines name
the credential name, the env-var name or an index — never a value or a
value prefix, ADR-012); 400 `credential_host_refused` (hosts outside the
administrator's network policy — the body names the refused hosts; a
blocklisted host is refused even under an open `['*']` ceiling, #91 deny
precedence; no row is inserted, no provider created, no value
registered); 502 `credential_env_check_unavailable` (the agent harness's
platform profile could not be read before any row, secret registration or
provider — fail-closed, retry); 400 `credential_env_var_conflict`
(the `envVar` is already supplied by the agent harness's platform
provider, is consumed by the harness's own auth path — #394 —, is
already taken by another credential of the agent — #343 —, or is
supplied by an attached shared provider — #342; the body names
the variable and, for a provider or credential collision, the provider or
the existing credential's name, never a value; checked after the
ceiling/hosts refusals and before the name/limit insert checks); 502
`credential_ceiling_unavailable` (the ceiling read failed before any row
or gateway call — fail-closed, never a silently unvetted 201); 409
`credential_name_taken` (the per-agent
label unique); 409 `credential_limit_reached` (the per-agent count cap,
`CREDENTIAL_MAX_PER_AGENT`, default 20, 0 = off — #184; the caller
resolves it by deleting a credential); 409 `agent_busy` (a config,
delete or credential operation holds the per-agent lock past
`AGENT_LOCK_WAIT_TIMEOUT_MS`; the queued create is CANCELLED, never
deferred, and writes nothing — #176). Order at create: the admin
ceiling check FIRST (fail-closed, nothing written), then the hosts
refusal, then the row-source collision check (no gateway read), then the
platform/channel collision check (one fail-closed live read when a
platform provider is attached), then the counted insert (count checked
inside the same transaction that inserts the row), and only then the
gateway calls —
ADR-012's row-before-gateway ordering holds; 502
`credential_provider_failed` (the profile import or
provider create failed; the row and any gateway state are compensated);
500.

### `DELETE /api/agents/:id/credentials/:credId`

Who: owner or admin. `loadAgentForUser(req, id, { requireOwner: true })`.

Removes the credential in this order — detach the provider from the agent's
sandbox, then provider → profile → row: the row is deleted last, so any
failure leaves it and every DELETE is retryable (the two gateway deletes are
allowMissing and the detach is idempotent, so a retry after a recreate
converges). The write bumps `config_version` so `restartRequired` becomes
true.

The detach (`DetachSandboxProvider`, #248) names the agent row's
`sandboxName` and is persisted but **not** installed into a running sandbox:
the credential stops applying at the sandbox's next create/recreate — its
network grant is composed into the sandbox policy, not the provider — never
live in place (verified live 2026-11-24). A sandbox that no longer exists
answers `NOT_FOUND` and a provider that was never attached answers
`detached: false`; both count as success and the teardown continues.
`DeleteProvider` then succeeds immediately for a running or stopped sandbox
(no revocation wait; verified live 2026-11-24, running *and* stopped). A
detach the gateway refuses (`FAILED_PRECONDITION`, e.g. a lingering suspended
CR) is a real failure: the fixed 502 `credential_delete_failed` with the row
intact and one `step: 'detach'` error log. The retry converges once the
refusing sandbox is gone: the agent `DELETE` removes it (before releasing the
providers), so a later attempt's detach answers `NOT_FOUND` and succeeds. A
recreate is not that path — it always yields a sandbox for the row, whose
generated `sandboxName` is fixed for the row's life.
A detach that reaches its RPC deadline answers the same 502
(`code: 'aborted'`) and converges on retry — the detach is idempotent. The
agent DELETE path is unaffected: it removes the sandbox before releasing the
providers, so it passes no sandbox name and never detaches.

The delete joins the agent's per-agent config lock (#235; lifecycle no
longer takes it, #372): the lock is acquired after the authorization
lookup and before the row is read, so the read can only see a credential
whose create completed —
a DELETE can no longer land between a concurrent credential POST's row
insert and its provider create. A delete queued past
`AGENT_LOCK_WAIT_TIMEOUT_MS` answers `409 agent_busy` (its queued
closure is CANCELLED, never deferred) having written nothing, so a retry
starts fresh.

Success: 204, empty body.

Errors: 401; 403 `origin_mismatch`; 404 `agent_not_found` (also the
in-lock liveness answer when the agent's own DELETE released it while
this delete waited); 403 `agent_owner_required`; 404
`credential_not_found` (one constant body for "unknown" and "another
agent's credential"); 409 `agent_busy` (the lock wait expired — nothing
was written; ordering note: the lock is acquired after authorization and
before the row read, so a queued delete answers `409` in preference to a
`404` it would otherwise return); 502 `credential_delete_failed` ("the
credential is still listed" — the row is kept; the failed leg — the sandbox
detach, the provider delete or the profile delete — is named by the error
log's `step`); 500.

### `GET /api/agents/:id/shared-providers` (#92)

Who: owner, admin or shared. `loadAgentForUser(req, id, { requireOwner:
false })` — the config-read matrix.

Success: 200 `AgentSharedProvidersResponse`
(`packages/shared/src/shared-registry.ts`): `attached` — the agent's
attached shared providers as `SharedProviderSummary[]` (`providerName`,
`displayName`, `harness` (null = any harness), `hosts` and `envVar` —
names and hostnames only, never a value — plus the computed
`platformEnvConflicts`, the harnesses whose platform or harness-consumed
credential env table contains `envVar`, #342; never stored); `available` —
registered ∧
harness-compatible ∧ not already attached, so an attach picker never
lists an attached row. Both ordered by provider name and capped at
`SHARED_REGISTRY_LIST_MAX` = 100 rows (#209 — the registry listings' hard
cap, no pagination).

Errors: 401; 404 `agent_not_found`; 503 `shared_registry_unavailable`
(the registries are not wired in this deployment); 500.

### `PUT /api/agents/:id/shared-providers` (#92)

Who: owner or admin. `loadAgentForUser(req, id, { requireOwner: true })`
— authorization precedes validation (a stranger with an invalid body
gets 404, not 400).

Request JSON: `{ providerNames }` (`ReplaceSharedProvidersRequest`) —
the full replace-set, deduped; at most `SHARED_PROVIDERS_MAX` = 50
names (400 `invalid_shared_providers` beyond the bound); an empty array
detaches everything.

Every name must be registered (400 `shared_provider_not_registered`) and
harness-compatible — a row with a non-null `harness` must equal the
agent's harness (400 `shared_provider_harness_mismatch`). A candidate
whose env var is already taken on the agent is refused (400
`shared_provider_env_var_conflict`, the message naming the provider, the
variable and the non-secret source): a committed platform or
harness-consumed key of the agent's harness or a key the live configured
platform provider instance injects beyond those tables, the session
channel's reserved variable on a chat-declared harness, an existing
relayed credential's variable, or another candidate in the same set. A
candidate is judged on the UNION of its registry row's `envVar` and every
key its live instance injects — never a substitution: a drifted profile
must not drop the recorded key, and a second live key must not slip past;
the live key set is the instance's STORED credential names (the gateway's
`ListProviders` keeps the keys and redacts the values — the console reads
the names only, never a value) unioned with the keys its current profile
declares; an unresolved instance contributes the recorded key only.
The registry row records the SELECTED `envVar`; a multi-credential
profile is legal, because the live key set above is what the check sees.
An EMPTY replace (pure
detach) has no candidate to check and performs no gateway read at all, so
it succeeds during a gateway outage. The live read is one
`listProviders`/`listPlatformProfiles` pair; a failed read fails closed
(`502 shared_provider_env_check_unavailable`, retry, nothing written). The
check runs after the harness-compatibility check and before the
rule-budget guard; the replace-set is what attaches, so the current
attachments are not a source. Nothing is stored and `config_version` does
not move on a refusal (#342). The candidate set then runs through the
composer's rule budget: if the composed
network policy would exceed its 512 rules, the write is refused (409
`shared_provider_rule_budget_exceeded`) with the stored set unchanged —
detach providers or remove typed hosts to fit. The write is
one transaction; a provider deleted between the validation and the write
(the RESTRICT FK) answers the same 400. The whole
validate→replace→audit→bump span holds the per-agent lock (the config
PUT's lock): two replace-sets cannot interleave their DELETE-then-INSERT
transactions, and a credential create on the same agent serializes
against the attachment. A lock wait past `AGENT_LOCK_WAIT_TIMEOUT_MS`
answers `409 agent_busy` with nothing written; the in-lock existence
re-check answers 404 for an agent deleted while queued (a liveness
check, not an auth re-run). After a successful write the
route ALWAYS bumps `config_version` (a provider reference is a
launch-composition input: providers attach at create/recreate, never
live), so `restartRequired` becomes true until the next recreate. The
route's one `agent.shared-providers` line follows the committed replace
and precedes the bump, so a failed bump still audits before the unchanged
500 (#275). The admin registry writes themselves never bump agent config
rows.

The attach cannot pre-flight the gateway's credential admission: a
declared host that is also credentialed and that the gateway has not
been configured to inspect is admitted here (200) and refused at the
next **create leg** — a start of an absent sandbox, or a recreate — with
`502 credential_rule_l4_only`; a start of a stopped sandbox resumes it
without recomposing, so it does not re-check the admission (see
[§ Credentialed hosts and L4-only rules (#212)](deployment.md#credentialed-hosts-and-l4-only-rules-212)).

Success: 200 `AgentSharedProvidersResponse` — a fresh read of attached +
available, so the UI re-renders from the response.

Every attach enforces the provider's `accessRule` (#608): `everyone` is
open, `restricted` allows only listed users (by sub) or groups (exact
full-path) and administrators (admin bypass); mismatch is
`403 provider_access_denied`. Already-attached providers keep working —
a rule change is not retroactive (matches the volume precedent); only
new attaches are refused. Provisioning from an offering enforces the same
rule.

Errors (check order): 401; 403 `origin_mismatch`; 404 `agent_not_found`;
403 `agent_owner_required`; 503 `shared_registry_unavailable`; 400
`invalid_shared_providers`; 409 `agent_busy` (the lock wait); 404
`agent_not_found` (the in-lock liveness re-check); 400
`shared_provider_not_registered` / `shared_provider_harness_mismatch`;
403 `provider_access_denied` (ACL); 502 `shared_provider_env_check_unavailable` (the live env-var read runs
before the conflict check — fail-closed, nothing written); 400
`shared_provider_env_var_conflict`; 400 `console_host_reserved`; 409
`shared_provider_rule_budget_exceeded`; 400
`shared_provider_not_registered` (the RESTRICT-FK race); 500.

### `GET /api/shared-volumes` (#92)

Who: any session (the global gate only; no `requireAdmin` — the
`GET /api/harnesses` precedent). The create modal's shared-volume list.

Success: 200 `SharedVolumeSummary[]`
(`packages/shared/src/shared-registry.ts`): `{ pvcName, displayName,
description }`, display-name order — the summary projection only, no
`createdBy`/`createdAt`. At most `SHARED_REGISTRY_LIST_MAX` = 100 rows
(#209 — the registry listing's hard cap, no pagination).

Errors: 401; 503 `shared_registry_unavailable`; 500.

### `GET /api/harnesses` (#90)

Who: any session (the global gate only; no `requireAdmin`). The create
modal's harness list: every ENABLED catalog row, ordered by key.

Success: 200 `HarnessCatalogEntry[]` (`packages/shared/src/harness-catalog.ts`):
`key`, `displayName` (null = show the key), `image` (the invariant-5
`name:tag@sha256:<digest>` pin), `tag`/`digest` (metadata parsed from the
pin), `defaultCommand` (empty = the shared `HARNESS_CLI` fallback; otherwise the
argv the `/term` bootstrap runs when it holds at most 16 bare lowercase words
of at most 64 characters each and its first word is neither a login-shell word
(`bash`/`sh`/`zsh`/`dash`/`fish`) nor a shell reserved word nor a builtin that
would shadow, replace or block the harness; the first word also keys the CLI
shim; anything else falls back to the compiled CLI word),
`cpu`/`memory` (the limits the inline create spec composes, #90's 8.4
read), `volumeSize` (null = the `agentVolumes.size` fallback; a non-null
value is that harness's new-agent volume size, #94/#190),
`enabled`, `exposedPort`/`serviceName` (nullable, reserved for #113),
`interfaces` (the declared interfaces: `terminal`, `chat`, `web`; default
`['terminal']`), `sessionCommand` (the session host's argv; empty = the row
declares no chat), `sessionResume` (the harness session can be resumed),
`memoryDir` (#381 — the home-relative directory that is the agent's
git-backed memory repository, e.g. `.hermes`; `null` = the harness has none.
It is catalog seed data from migration `038`, converged from the compiled
default, and the admin write routes do not change it) and
`createdAt`/`updatedAt` (ISO). The admin-only `profileTemplate` and
`updatedBy` are NOT on this read (the create modal never needs them); the
admin list below carries both.

Errors: 401; 500.

### `GET /api/admin/harnesses` (#90)

Who: administrator (`AUTH_ADMIN_GROUP`; the route carries `preHandler:
app.requireAdmin`, 403 `forbidden` for every other session). Every row,
disabled included.

Success: 200 `HarnessCatalogEntry[]`, ordered by key. The list carries the
admin-only `updatedBy` (#194): the Keycloak `sub` of the administrator who
last created or edited the row, or `null` = never edited in the console (a
boot-seeded row).

Errors: 401; 403 `forbidden`; 500.

### `POST /api/admin/harnesses` (#90)

Who: administrator. Request JSON `CreateHarnessRequest`: `key` (one of the
fixed `HARNESS_NAMES` keys — the catalog curates them and never adds a key
outside the union), `image`
(required; the full `name:tag@sha256:<digest>` pin, invariant 5), `cpu`
(required; whole cores or millicores, e.g. `2` / `500m`), `memory`
(required; a `Mi`/`Gi`/`Ti` size) and the optional `displayName` (≤ 63
characters), `tag`/`digest` (default: parsed from `image`; `digest` is the bare 64
lowercase hex characters), `defaultCommand`
(≤ 16 bare lowercase CLI words with no per-word length bound, stored as
sent — the write path does not screen the first word: a value whose first
word is a login-shell word (`bash`/`sh`/`zsh`/`dash`/`fish`), a shell
reserved word or a builtin that would shadow, replace or block the harness
is accepted and stored, and the `/term` read path rejects it, or any word
longer than 64 characters, then runs the compiled
`HARNESS_CLI` word instead — one warning per bootstrap on that read path,
and the presence collector never reads the value — no per-sweep warning
path exists),
`volumeSize` (`Mi`/`Gi`/`Ti`, or null),
`enabled` (default true), `profileTemplate`, `exposedPort` (integer
1..65535, or null), `serviceName` (≤ 19 characters, or null — the
gateway's sandbox-routing label cap, #322), `interfaces` (default
`['terminal']`; any of `chat`/`terminal`/`web`, each at most once),
`sessionCommand` (default `[]`; at most 8 argv tokens, 64 bytes each and
256 bytes total, each a bare word or a flag `--x` / `--flag=value` — shell
metacharacters are refused) and `sessionResume` (default false; boolean).
Declaring `chat` requires a non-empty valid `sessionCommand`; the reverse
constraint applies on PUT against the row that will exist, so a partial
update cannot create or leave an inconsistent pair (`400
invalid_session_command`).
`profileTemplate` is a JSON object validated against the templateable
`ProfileInit` subset — `displayName`, `description`, `category` (the
`ops/profiles.ts` spellings), `credentials`, `endpoints`, `binaries`,
`inferenceCapable`, `discovery`; `id`, `envVars` and `host` are rejected
(the relay generates the profile id and the credential request drives the
env var and the hosts), unknown keys are rejected at every level, and no
credential value can pass (invariant 3).

Only a previously deleted key can be created: the boot seed owns the first
insert, and an existing row answers 409 (edit it through PUT instead).

Success: 201 the created `HarnessCatalogEntry`, with `updatedBy` stamped to
the administrator's `sub` (#194).

Errors (check order): 401; 403 `origin_mismatch`; 403 `forbidden`; 400
`invalid_body` / `invalid_harness` / `invalid_image` / `invalid_display_name`
/ `invalid_tag` / `invalid_digest` / `invalid_default_command` /
`invalid_cpu` / `invalid_memory` / `invalid_volume_size` / `invalid_enabled`
/ `invalid_profile_template` / `invalid_exposed_port` /
`invalid_service_name` / `invalid_interfaces` / `invalid_session_command` /
`invalid_session_resume`; 409 `harness_exists`; 500.

### `PUT /api/admin/harnesses/:key` (#90)

Who: administrator. The key is immutable (it is the path identity); every
other column is editable through `UpdateHarnessRequest` — the POST fields
minus `key`, all optional, at least one required. `tag`/`digest` are the
pin's metadata: they always follow `image` — a value that contradicts the
pin (or the stored image, when the body omits `image`) is refused
(`400 invalid_tag` / `invalid_digest`). With `image` present, `null`/absent
for `tag`/`digest` means "derive from the new pin"; without `image`, a
`tag`/`digest` value must match the STORED pin (a `null` there is a mismatch,
`400`). Every other nullable field accepts an explicit `null` to clear it.

Success: 200 the updated row (`updatedAt` moves; `updatedBy` is stamped to
the administrator's `sub`, #194).

A catalog edit applies to the NEXT create or recreate of an agent
**created the old way**: a running sandbox keeps its image/resources until
it is recreated, and the edit does not flip `restartRequired` (that flag
tracks `agent_config` writes, not the catalog). An agent created from an
offering (#366) keeps its recorded release instead — the catalog edit never
moves its image, resources or volume size. `defaultCommand` is the exception: it is read when a tmux session
is bootstrapped, so it applies to the agent's next FRESH terminal (after a
Stop/Start, a recreate, or a tmux server death); a terminal that is already
open keeps the command it is running. The `/sandbox` volume is untouched
either way.

An effective `profileTemplate` change (#191) is the one catalog edit that
reaches existing credentials: after the DB update commits, the route
re-composes every existing credential profile of that harness (the stored
row + the new template + the compiled `HARNESS_BINARIES`) and converges the
gateway — content compare, `updatePlatformProfile` with the live
`resourceVersion`, import only when the profile is missing. A refreshed
profile bumps its owning agent's `config_version` (once per agent per run;
the usual `restartRequired` + recreate prompt), because a profile is
installed into a sandbox at create/recreate; a failed row is logged
ids-only and left for the derived `needsReEntry` marker and the next
converge. The answer stays the stored catalog row — there is no refresh
report field, and a refresh failure never fails the PUT (the catalog edit
landed). A `profileTemplate` value equal to the stored one triggers
nothing.

Errors (check order): 401; 403 `origin_mismatch`; 403 `forbidden`; 404
`harness_not_found` (a key outside the fixed five can never exist); 400
`invalid_body` (no field at all, or an unknown field such as `key`) and the
per-field codes above; 500.

### `DELETE /api/admin/harnesses/:key` (#90)

Who: administrator. Refused (`409 harness_in_use`) while agents reference
the key — disabling is the day-to-day curation, and a hard delete would
hide the row those agents still run on. An unreferenced row is removed
(204). While the row is missing, `POST /api/agents` refuses that harness
(`400 harness_disabled`, the same body a disabled row answers) — a delete must never silently un-disable a harness,
and existing agents on it still start (the runtime falls back to the
compiled shape). The boot seed re-creates a deleted key on the next restart
(`INSERT … ON CONFLICT DO NOTHING`) with `enabled` back at its default
`true`; a delete-then-POST round trip replaces the row with the posted
values and survives the restart (the seed's insert then conflicts and is a
no-op) — POST defaults `enabled` to `true` too, so posting `enabled: false`
is how a re-created row stays disabled).

Errors: 401; 403 `origin_mismatch`; 403 `forbidden`; 404
`harness_not_found`; 409 `harness_in_use`; 500.

### `GET /api/admin/network-policy` (#91)

Who: administrator (`AUTH_ADMIN_GROUP`; the route carries `preHandler:
app.requireAdmin`, 403 `forbidden` for every other session). The effective
admin ceiling for agent egress (ADR-012 amendment 2026-11-04): the
DB-backed singleton when an admin has saved one, otherwise the deployment
default.

Success: 200 `GlobalNetworkPolicy` (`packages/shared/src/global-network-policy.ts`):
`mode` (`open` | `allowlist`); `allowedHosts` (empty in `open` mode);
`blockedHosts` (denied in both modes — a host in both lists is blocked);
`updatedBy` (the saving admin's Keycloak sub) and `updatedAt` (ISO), both
`null` while the deployment default is in effect; `source` (`database` |
`env`). With `source: 'env'` the body is the parsed
`AGENT_NETWORK_GLOBAL_ALLOW`: `["*"]` → `mode: 'open'`, a host list →
`mode: 'allowlist'`, and `blockedHosts: []`.

Errors: 401; 403 `forbidden`; 500.

### `PUT /api/admin/network-policy` (#91)

Who: administrator. Replaces the whole document — request JSON
`UpdateGlobalNetworkPolicyRequest`: `mode` and both host arrays (last write
wins; the single `INSERT … ON CONFLICT` is atomic across replicas). Entries
are trimmed, lowercased and deduped; exact hostnames and `*.domain`
patterns are legal in BOTH lists (a wildcard admits the subdomains, never
the apex — the same matcher serves the allowlist and the blocklist). A bare
`*` is never an entry (`mode: 'open'` is its representation); each list
holds at most 512 entries; `allowlist` mode needs at least one allowed host
(an empty ceiling would deny every host); `open` mode requires an empty
`allowedHosts`. `updatedBy` records the caller's Keycloak sub, and the
write invalidates the in-process ceiling cache, so this replica's four
consumption sites see it on their next call; other replicas converge within
the provider's 15 s TTL.

The write is then pushed live (#192; ADR-012 amendment 2026-11-23): every
RUNNING agent is recomposed and its policy applied — through the one
composition expression, under the agent's per-agent lock with at most a
2 s wait — before the PUT answers. Bounded starting of pushes: at most
`networkPolicy.push.maxAgents` (100) agents, and no new push starts after
`networkPolicy.push.budgetMs` (45 s); a candidate past either bound is
REPORTED (`skipped`), never silently dropped, and no retry is scheduled.
Agents that are not running pick the ceiling up at their next create,
recreate or configuration save, exactly as before.

Success: 200 the stored `GlobalNetworkPolicy` (with `source: 'database'`)
plus a route-local `push` report (admin-only; not a shared contract —
mirrored in `apps/frontend/src/lib/adminApi.ts`):

- `status` — `complete` (every candidate applied), `partial` (at least one
  did not) or `unavailable` (the agent/status sweep failed: no agent was
  pushed, and the save still stands — the route answers 200 with the stored
  row intact).
- `candidates` — running agents found by the sweep (`0` when
  unavailable); `applied`; `notApplied`; `truncated` (`true` when a
  cap/budget skip exists).
- `agents` — EVERY candidate in agent-id order, each
  `{ id, name, outcome, code? }`: `applied`; `failed` (`code`: `apply` |
  `compose` — the agent keeps its current policy and `restartRequired` is
  set); `busy` (the per-agent lock was held — the holder converges, no
  bump); `gone` (the row was deleted concurrently); `not_running` (stopped
  between the sweep and the lock); `skipped` (`code`: `cap` | `budget`).
  Entries carry ids, names and outcome codes only — causes stay in the
  server log (CWE-209).

Errors (check order): 401; 403 `origin_mismatch`; 403 `forbidden`; 400
`invalid_body` / `invalid_mode` / `invalid_allowed_hosts` /
`invalid_blocked_hosts`; 500 (a push failure never 5xx's after the upsert
landed).

### `GET /api/admin/agents/:id/policy` (#93)

Who: administrator (`preHandler: app.requireAdmin`; the Roles note below).
The advanced policy panel's report for one agent: the composed OpenShell
policy, its provenance, the stored override and the approval audit trail.
`loadAgentForUser(req, id, { requireOwner: false })` runs inside the
handler — a non-admin is 403 `forbidden` BEFORE any agent lookup (a
non-admin learns nothing about id existence), an unknown id is 404
`agent_not_found` for an admin.

Success: 200 `AgentPolicyReport`
(`packages/shared/src/policy-admin.ts`): `composedYaml` — the composed
fs/landlock block plus the composer's `network_policies` map, one
proto-camelCase dialect (OQ2; the same shape the create request carries);
`hosts[]` — the composer's per-host provenance (`sources` include
`advisor` for an approved advisor-proposed chunk, #112 c,
`shared-provider` for an attached shared provider's hosts, #92,
`credential` for a relayed credential's declared hosts (#177,
provenance only, never a composed rule) and `platform` for a
chat-declared harness's console-channel rule: the console host on the
`AUTH_PUBLIC_URL` port (443 when absent), restricted to
`/usr/local/bin/jukebox-session-host`, emitted after the ceiling/blocklist
and never removable);
`ceiling` — the
provenance block from #91 (mode, both lists, `updatedBy`/`updatedAt` null
while the deployment default is in effect, `source`), which is where the
amendment's `admin` origin label lives (OQ4 — the ceiling is a filter, not
a rule source); `override` — the stored raw YAML (null when none);
`audit[]` — the join: the gateway draft history (when/what; the proto
entry carries no approver field) left-joined on `chunkId` with the
console's `agent_approved_rules` rows (WHO — `approvedBy`, the raw Keycloak
sub, OQ5; `null` = RPC-only corroboration); `chunks[]` — the approved
chunks' prover `validationResult` verbatim, bounded at 4096 characters
(OQ3 — displayed, never swallowed; the candidate-level prover verdict does
not exist on 0.1.5, and is not re-verified on 0.1.10 — the advisor
surface that would emit one is absent there, #283).

Errors: 401; 403 `forbidden`; 404 `agent_not_found`; 502
`agent_runtime_failed` (a composition failure — sanitized, the cause is
logged, never echoed); 500. A gateway failure on the history/chunks reads
degrades BOTH sections to `[]` with one warn and still answers 200 (the
composed half stays authoritative).

### `PUT /api/admin/agents/:id/policy-override` (#93)

Who: administrator. Stores the agent's policy override — the raw YAML
validated by the pure `policy/override.ts` against the proto shape (OQ2
dialect) and the S2 schema constraints (absolute paths, no `..`, no
duplicates, ≤ 256 paths, `read_write` never contains `/`), with
`landlock.compatibility` pinned to `hard_requirement`. An override
carrying `network_policies` is REFUSED (400, nothing stored — OQ1: the
override replaces filesystem/landlock/process only, so the ceiling-
governed network surface stays single-source). No gateway call, no live
apply: the override lands at the agent's NEXT recreate (filesystem policy
is startup-only, S2 §6). `createdBy` records the caller's Keycloak sub.

Success: 200 `{ saved: true }`.

Errors (check order): 401; 403 `origin_mismatch`; 403 `forbidden`; 404
`agent_not_found`; 400 `invalid_body` (a non-object body or a non-string
`yaml`); 400 `invalid_policy_override` (the validator's fixed reason —
malformed YAML, an unknown field, an S2 violation, or the named
`network_policies` refusal); 500.

### Admin routes and id existence (Roles note)

Both #93 routes (and every `requireAdmin` route) answer 403 `forbidden`
for a non-admin BEFORE resolving the agent: the error is identical for a
known and an unknown id, so a non-admin cannot probe id existence through
the admin surface.

### `GET /api/quotas` (#94, #143)

Who: any session (the global gate only). The caller's own view of the
per-user limits (#94/#143/#374): the `quotas` singleton's six values plus the
caller's own usage — one `listOwnedAgents` read, one `countKeptVolumes`
read and one `lifecycleStates` projection (#372: the durable desired/
observed state; a slot counts while the projection is `running`/`starting`
or the observed sandbox is `running`/`starting`, so a display `error` does
not release a physically running sandbox; see
[Status projection](#status-projection-80-372)). No gateway call, no cache.

Success: 200 `QuotasUsage` (`packages/shared/src/quotas.ts`):
`maxAgentsPerUser`, `maxRunningAgentsPerUser`, `maxKeptVolumesPerUser`
(`0 = no cap`), `idleStopMinutes` (chat; `0` disables),
`idleStopTerminalMinutes` (terminal-only; `0` disables),
`maxKeepRunningMinutes` (`0` forbids the owner switch), `ownedAgents` (rows
the caller owns; shared agents never
count), `runningAgents` (the caller's owned agents projected
`running`/`starting`, plus any observed `running`/`starting` sandbox whose
display is `error`) and `keptVolumes` (the caller's own
`agent_kept_volumes` rows — a live count of the kept bound's usage, the
`deleteData=false` deletes included).

Errors: 401; 500 (a failed quotas or projection read — fail-loud: an
unknown usage number would be misleading). The projection's freshness is
the reconciler's observation interval (ADR-018), not a separate poll.

### `PUT /api/admin/quotas` (#94, #143)

Who: administrator (`preHandler: app.requireAdmin`). Updates the `quotas`
singleton (migration `009`, the `AGENT_MAX_PER_USER` supersession; migration
`014` added `max_kept_volumes_per_user`; migration `029` added the idle
periods and the keep-running cap — the env stays the seed/fallback
while `updated_by IS NULL`, so an admin edit survives restarts and a later
env change never clobbers it).

Request JSON `UpdateQuotasRequest`: `maxAgentsPerUser`,
`maxRunningAgentsPerUser`, `maxKeptVolumesPerUser`, `idleStopMinutes`,
`idleStopTerminalMinutes` and/or `maxKeepRunningMinutes`, each an integer
0..10000 (at least one field; unknown fields refused). The three period/cap
fields are minutes: `0` disables the idle stop for that class, and a `0`
keep-running cap forbids the switch. A field-only PUT keeps the others (the
partial-patch contract).

Success: 200 `QuotasSettings` (the six limits). The write stamps
`updated_by` with the session's sub and moves `updated_at`; it takes effect
immediately (the next create/start/keep-data delete reads the row — no
restart, no `restartRequired`, which tracks `agent_config` writes only).

Errors (check order): 401; 403 `origin_mismatch`; 403 `forbidden`; 400
`invalid_body` / `invalid_max_agents_per_user` /
`invalid_max_running_agents_per_user` /
`invalid_max_kept_volumes_per_user` / `invalid_idle_stop_minutes` /
`invalid_idle_stop_terminal_minutes` / `invalid_max_keep_running_minutes`;
500.

### `GET /api/usage` (#388)

Who: any session (the global gate only). The caller's own metering rows —
the rollup a stored `usage` session event writes inside its own transaction
(migration `045`) — grouped by UTC day, agent and model. `owner_sub` comes
from the session sub, never from the request; proxy rows are unattributed
(`owner_sub IS NULL`) and never appear here.

Query: `from` and `to` required, strict `YYYY-MM-DD`, real calendar dates
inside PostgreSQL's `date` domain (`0001-01-01` … `9999-12-31`; a year-zero
day would fail the query), `from <= to`, at most 366 inclusive days.

Success: 200 `UsageResponse` (`packages/shared/src/usage.ts`):
`{ from, to, groupBy: 'agent', rows, totals }`; each row is
`{ day, key (the agent id), source: 'session', model, inputTokens,
outputTokens, totalTokens, turns }`, and `totals` sums the rows with the
same saturating addition the store uses (`USAGE_MAX_COUNT`).

Errors: 401; 400 `invalid_date_range` (a constant sentence; the input is
never echoed); 500 (a failed read is fail-loud: an unknown usage number
would be misleading).

### `GET /api/admin/usage` (#388)

Who: administrator (`preHandler: app.requireAdmin`; 403 `forbidden` before
any validation, identical for every caller). The same rollup aggregated
over a range.

Query: `from`/`to` as above; `groupBy` one of `user`, `agent`, `harness`,
`model`, `day` (absent = `day`). The unattributed `maas-proxy` rows are
included for `model` and `day` (where they are meaningful) and excluded
from `user`/`agent`/`harness` (they carry no such key). `agent` rows are
keyed by the agent id, retained after the agent is deleted. The own route's
`UsageRow` shape cannot carry a second grouping key, so the admin `day`
rows carry `day` and the model grouping carries `model` as `key`.

Success: 200 `UsageResponse` with the requested `groupBy`; summed token
counts and turns.

Errors (check order): 401; 403 `forbidden`; 400 `invalid_date_range` /
`invalid_group_by`; 500.

### `POST /internal/usage/maas` (#388)

The MaaS proxy's internal ingest — deliberately OUTSIDE `/api`: no session
cookie applies and there is no user actor. Authentication is a bearer
compared timing-safely against the content of `USAGE_INGEST_SECRET_PATH`
(a mounted file; the env carries only the PATH). Unconfigured (no secret)
answers a constant 404 `not_found`; a missing/wrong bearer answers 401
`unauthenticated` before the body is parsed. The route reads no request or
response text, logs no body and writes **no audit line** (the named ADR-015
exemption; the proxy's counts/status-only flush line is the trail).

Request JSON `UsageIngestRequest`: `{ batchId, counts }` — `batchId` a UUID
(the retry-idempotency key), `counts` at most 256 entries of
`{ day, model, inputTokens, outputTokens, totalTokens, turns }` (ids and
non-negative integer sizes only; model 1..200 chars). The proxy sends one
aggregate as one or more batches: every POST body is at most 65,536 bytes of
UTF-8 JSON (`USAGE_INGEST_MAX_BATCH_BYTES`, half this route's 128 KiB parser
limit) and each chunk carries its own `batchId`, so the 256-entry cap is the
second bound rather than the only one — a single oversized body can never
413 and be retried forever. The three token counters are safe non-negative
integers (at most `Number.MAX_SAFE_INTEGER`, the same maximum the session
feed's store clamps to); `turns` is additionally clamped to the PostgreSQL
`integer` maximum (2,147,483,647), so no wire counter can fail the batch's
insert.

Success: 200 `{ accepted }` — the number of counts applied; `0` means the
batch id was already delivered (an idempotent success, nothing
double-counted). Old batch ids are pruned after 7 days.

Errors: 404 `not_found` (unconfigured); 401 `unauthenticated`; 400
`invalid_body` (a malformed JSON body — the parser's fixed family error; an
oversized body answers that same constant body at its own 413); 400
`invalid_usage_ingest_body` (a shape violation); 500.

### `GET /api/admin/kept-volumes` (#143)

Who: administrator (`preHandler: app.requireAdmin`; 403 `forbidden` before
any store read, identical for every caller). Every owner's
`agent_kept_volumes` ledger rows, newest first — a database-table read,
NEVER a Kubernetes PVC list (the console Role has no `list` verb on
`persistentvolumeclaims`).

`?limit=` goes through the shared list parser (default and clamp
`AGENTS_LIST_MAX` = 500; anything that is not a positive integer → 400
`invalid_limit`); the route reads `limit + 1` rows so `truncated` is exact.

Success: 200 `KeptVolumeListResponse`: `{ volumes, truncated }` —
`truncated: true` means more rows exist than fit in this list. `ownerSub`
is shown per row because the ledger stores no username (the
Administration page displays the raw sub; look it up in Keycloak).

Errors: 401; 403 `forbidden` (a non-admin gets this BEFORE `invalid_limit`
is evaluated); 400 `invalid_limit`; 500.

### `GET /api/admin/shared-providers` (#92)

Who: administrator (`preHandler: app.requireAdmin`; 403 `forbidden`
before any lookup). Every shared-provider registry row.

Success: 200 `SharedProvider[]`
(`packages/shared/src/shared-registry.ts`): `providerName` (the gateway
provider instance name — the registry key; the instance's `type` picks
the platform profile its hosts and envVar are validated against),
`displayName` (presentation
only, unique), `harness` (null = any harness), `hosts` (exact lowercase
hostnames), `envVar` (the credential env-var NAME — never a value),
`platformEnvConflicts` (computed, never stored: the harnesses whose
platform or harness-consumed credential env table contains `envVar`; a
non-empty list is the registration warning — an agent of that harness
cannot attach the provider, #342),
`createdBy` (the registering admin's Keycloak sub) and `createdAt` (ISO).
Display-name order, at most `SHARED_REGISTRY_LIST_MAX` = 100 rows (#209 —
the registry listings' hard cap, no pagination).

Errors: 401; 403 `forbidden`; 500.

### `GET /api/admin/shared-providers/available` (#92)

Who: administrator. The live gateway provider instances projected for
the registration modal, each carrying its platform profile's metadata
and flagged with whether it is already registered.

Success: 200 `AvailableProviderProfile[]`: `providerName` (the gateway
provider instance name — the submitted registry key), `type` (the
profile type the instance was created from), `displayName`,
`category` (the proto enum's snake_case spelling, default
`unspecified`), `hosts` (the resolved profile's endpoint hosts, deduped
and sorted), `envVars` (the union of the resolved profile's
credentials' envVars), `profileFound` (false = no live platform
profile matches the instance's type — the instance is listed but
unregistrable, with the POST refusing 409 `shared_provider_unknown`)
and `registered`. Hosts and env-var names are not secret (ADR-012); no
credential value exists anywhere in `ProfileLive`.

Platform-profile metadata (`type`, `displayName`, `category`, `hosts`,
`envVars`, `profileFound`) is read through a 30 s single-flight cache
(#208): a profile imported within the window can show
`profileFound: false` for up to 30 s, and concurrent loads share one
gateway read. Registration still re-validates against the live instance,
and a successful registration drops the cached listing.

Errors: 401; 403 `forbidden`; 500 (a gateway failure — honest: the POST
re-validates against the live instance, fail-safe).

### `POST /api/admin/shared-providers` (#92)

Who: administrator. Registration is metadata over something that already
exists (ADR-012): the console never creates a provider here — the value
would have to reach it, which invariant 3 forbids.

Request JSON `CreateSharedProviderRequest`: `providerName` (the gateway
provider instance name — the registry key; ≤ 255 characters),
`displayName` (≤ 63),
`harness` (absent or null = any harness, else one of the fixed five),
`hosts` (1..100 exact hostnames — `*.domain` wildcards refused;
normalized and deduped), `envVar` (`^[A-Z_][A-Z0-9_]*$`, ≤ 128) and
`accessRule` (#608 optional; `{kind:'everyone'}` or
`{kind:'restricted', users:[...], groups:[...]}` — exact full-path group
compare, same as agent shares; absent = `everyone` except when the
profile is `github-https`, where absent defaults to restricted to the
creator; admins always pass the ACL regardless of the list).

The backend resolves the named provider instance on the gateway and
validates against the profile that instance was created from: an
instance with this name must exist (400 `invalid_shared_provider` —
the registry key is the provider instance name, not the profile id, so
a renamed instance such as `--name github --type github-https`
registers as `github`); the instance's `type` must match a live
platform profile (409 `shared_provider_unknown`); every declared host
must be an endpoint host of that profile on port 443 and `envVar` must
be one of its credential env vars (400 `invalid_shared_provider`) — an
admin can only publish exposure the gateway actually grants.
`createdBy` records the caller's Keycloak sub;
log lines carry the provider name only (invariant 3). The response's
`platformEnvConflicts` is computed from the committed
`HARNESS_PLATFORM_ENV`/`HARNESS_CONSUMED_ENV` tables (`platformEnvConflicts`
in `packages/shared/src/harness-credentials.ts`, #342): a non-empty list
is a WARNING that agents of those harnesses cannot attach the provider —
registration is never refused for it (the attachment is what is refused,
see `PUT /api/agents/:id/shared-providers`). The row records the SELECTED
`envVar`; a profile may declare several. Both collision guards read the
instance's STORED credential names (the gateway keeps the key names and
redacts the values; the console never reads a value) plus the current
profile's declared keys, so a multi-credential profile — and a profile
edited after registration, where a drifted instance may keep injecting
the old key — is checked in full.

Registration validates the profile's endpoints only; it cannot see the
gateway's L4/L7 credential admission, so a registered provider can
still be refused at an agent start (`502 credential_rule_l4_only`, see
`PUT /api/agents/:id/shared-providers`).

Success: 201 the created `SharedProvider` (with the computed
`platformEnvConflicts` warning list).

Errors (check order): 401; 403 `origin_mismatch`; 403 `forbidden`; 400
`invalid_body` / `invalid_shared_provider` (the parser's bounds); 400
`invalid_shared_provider` (no provider instance with this name exists
on the gateway); 409 `shared_provider_unknown` (the instance's type has
no matching platform profile); 400 `invalid_shared_provider` (a host
that is not an endpoint host of the profile on port 443, or an env var
its credentials do not carry); 409 `shared_provider_exists` (either
unique constraint — provider name or display name); 500.

### `PATCH /api/admin/shared-providers/:providerName` (#608)

Who: administrator. Update who may attach this provider. Body
`{ accessRule }` (`UpdateSharedProviderRequest`): `{kind:'everyone'}` or
`{kind:'restricted', users:[...sub…], groups:[...'/full/path'…]}` — same
validation as POST; `restricted` needs ≥1 user or group. Already-attached
agents keep their provider (documented in `PUT /api/agents/:id/shared-providers`);
only new attaches are refused.

Audited `shared-provider.update` (provider - kind only).

Success: 200 `SharedProvider`; 400 `invalid_shared_provider`; 404
`shared_provider_not_found`; 500.

### `DELETE /api/admin/shared-providers/:providerName` (#92)

Who: administrator. Refused (409 `shared_provider_in_use`, the message
names the attachment count) while any agent attaches the provider — the
`ON DELETE RESTRICT` FK makes the guard honest (no attach can slip
between the count and the delete). An unreferenced row is removed (204);
unknown → 404. The delete never touches the gateway provider itself.

Errors: 401; 403 `origin_mismatch`; 403 `forbidden`; 409
`shared_provider_in_use`; 404 `shared_provider_not_found`; 500.

### `GET /api/admin/shared-volumes` (#92)

Who: administrator. Every shared-volume registry row plus its usage.

Success: 200 `SharedVolumeWithUsage[]`: the `SharedVolume` row
(`pvcName`, `displayName`, `description`, `createdBy`, `createdAt`) plus
`attachedAgents` (how many agents have this claim as their
`shared_volume_name`). Display-name order, at most
`SHARED_REGISTRY_LIST_MAX` = 100 rows (#209 — the registry listings' hard
cap, no pagination).

Errors: 401; 403 `forbidden`; 500.

### `POST /api/admin/shared-volumes` (#92)

Who: administrator. `pvcName` IS the mounted name (ADR-010 #92
amendment): it must be a DNS-1123 subdomain — lowercase alphanumeric
segments joined by dots, each segment starting and ending alphanumeric,
hyphens allowed inside; dots are legal, underscores are not; ≤ 63
characters — because it becomes the `/sandbox/shared/<pvcName>` mount
suffix.

Request JSON `CreateSharedVolumeRequest`: `pvcName`, `displayName`
(≤ 63), `description` (optional, ≤ 500). The registration checks live
Kubernetes state through the existing PVC seam: the claim must exist in
the sandbox namespace (400 `shared_volume_pvc_missing`) and pass the
four attachability checks under one code (400
`shared_volume_not_attachable`, reason-specific message): it carries
`openshell.ai/sandbox-attachable: 'true'`; its
`openshell.ai/sandbox-attachable-workspace` label equals the console's
workspace (an absent label and a foreign workspace are distinct
reasons — the gateway's resource admission rejects both); its
`spec.accessModes` include `ReadWriteMany` (a RWO claim cannot serve
two concurrent agents); and it carries no `agents-jukebox.io/agent`
label (a per-agent claim is somebody's private HOME — never registrable
as shared). Binding is deliberately unchecked — an unbound claim is the
admin's promise, the create path is where a missing claim fails. A
failed PVC lookup (anything other than 200/404, the internal
`pvc_lookup_failed`) answers 500 fail-closed — never register a volume
whose existence is unknown. `createdBy` records the caller's Keycloak
sub.

Success: 201 the created `SharedVolume`.

Errors (check order): 401; 403 `origin_mismatch`; 403 `forbidden`; 400
`invalid_body` / `invalid_shared_volume`; 400
`shared_volume_pvc_missing`; 400 `shared_volume_not_attachable`; 409
`shared_volume_exists` (either unique — PVC name or display name); 500
(the PVC lookup failed).

### `DELETE /api/admin/shared-volumes/:pvcName` (#92)

Who: administrator. Refused (409 `shared_volume_in_use`) while any agent
uses the claim as its storage (an explicit EXISTS over
`agents.shared_volume_name` — the column predates the registry, no FK).
Otherwise the registry row is removed (204); unknown → 404. The delete
never deletes or relabels the PVC itself.

Errors: 401; 403 `origin_mismatch`; 403 `forbidden`; 409
`shared_volume_in_use`; 404 `shared_volume_not_found`; 500.

### Proxied app `/apps/:agentId/*` (#113)

Not part of the `/api` contract: the console reverse-proxies the agent's
exposed harness web UI (a catalog row declaring `exposedPort` +
`serviceName`, or a recorded offering interface declaring `web` — #366; the
recorded pair wins for an offering agent, and a recorded interface without
`web` (chat/terminal only) declares NO exposure — the recorded interface list
is authoritative and an offering agent never inherits the catalog pair). Every
method (`GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS`) is
forwarded; `/apps/<id>` answers a `308` to `/apps/<id>/` preserving the raw
query. The session cookie is required (a document navigation — GET/HEAD with
`Sec-Fetch-Mode: navigate`, or no such header with `Accept: text/html` —
answers `302` to `/api/auth/login` instead of the 401 JSON); unsafe methods
need the same Origin rule as `/api`; authorization is the agent matrix
(owner and shared served; a **non-owner administrator gets `403
admin_metadata_only`** — the proxied UI is content (#581); a stranger gets
`404 agent_not_found`, a malformed or empty id `404 route_not_found` on both
legs — the HTTP and upgrade paths share one parser). Decisions, in order: the per-agent
in-flight cap is **reserved first** → `429 rate_limited`
(`retry-after: 1`), so a cold burst cannot fan out the decision; then no
exposure declared → `404 app_not_found`; the cached status sweep not
`running` (or the sweep itself failed cold) → `409 agent_not_running` /
`503 app_unavailable`; no usable endpoint (absent, foreign
sandbox id, unusable service address — `applicationUrl` → `url` →
`gatewayUrl`, never the gateway's own host (#321) —, list failure) → `503 app_unavailable`;
an upstream connection failure → `502`, a timeout → `504`, an unexpected
handler error → `500 internal` (constant bodies, never gateway text). Bytes,
status and headers pass through verbatim (no body rewriting, no redirect
following); `X-Forwarded-Prefix` is `/apps/<id>`. Every app `Set-Cookie` is
forced into `/apps/<id>/` with `Domain` removed, except a `__Host-` cookie,
which keeps the browser-required `Path=/` (and loses `Domain`) — it is then
visible to sibling app prefixes (accepted residual; browsers reject a
`__Host-` cookie on any other path). The websocket leg
`/apps/:agentId/*` upgrades against the session cookie (no `/term`
ticket — a third-party UI cannot mint one), re-authorizes against a fresh
row, then applies the same decision map as raw pre-upgrade rejections
(`400 bad_handshake` for a malformed client handshake, refused before any
upstream dial; `401`/`403`/`404`/`409`/`500`/`502`/`503 app_limit_reached`),
with the per-agent/per-user socket caps (reserved synchronously before the
upstream dial) and the shared revocation registry closing a de-authorized
socket `4403`. Relayed frames are dropped while the receiving side has
`bufferedAmount` ≥ 1 MiB (the `/term` watermark) instead of queueing in the
console's heap, and an upstream whose browser handshake never completed is
terminated with the browser socket.

### Websocket `/term/:agentId`

Not a Fastify route — the raw `http.Server 'upgrade'` listener, outside
the session gate. Takes the ticket minted above in the `ticket` query
param. Pre-upgrade HTTP rejections are raw responses with no 101:
401/403 (Origin, ticket, path binding), 404 `agent_not_found` (fresh-row
re-check), 500 `internal`, 503 `agent_lookup_timeout` when the
fresh-row re-check has not finished within 5 s (#152), and 503
`terminal_limit_reached` when a connection cap is full (#184 —
`TERM_MAX_SOCKETS_PER_AGENT` per agent, admins included;
`TERM_MAX_SOCKETS_PER_USER` per non-admin user, admins exempt from the
per-user bound only, ADR-011; a closed socket frees its slot). The ticket
consume itself is bounded at 2 s (`TICKET_LOOKUP_TIMEOUT_MS`, #101): a
consume that rejects or does not settle by then answers the same raw 401
`unauthenticated` as a missing ticket — no new code, and never a hang.
Inside the socket, the tmux-ensure bootstrap and the interactive attach
are abortable (#105): a client that leaves before the attach settles
gets no in-band `error` frame and leaves no error record (only `debug`
lines), and a session that fails after attaching emits one error record,
not two. When no tmux server exists for the sandbox, the bootstrap starts
the harness catalog's effective `defaultCommand` (a non-empty row value whose
first word is neither a login-shell word (`bash`/`sh`/`zsh`/`dash`/`fish`) nor
a shell reserved word nor a builtin that would shadow, replace or block the
harness, else the compiled `HARNESS_CLI` word; an unusable stored value falls
back with one warning per bootstrap, and the presence collector never reads
the value),
read at bootstrap only — an
attach to an existing session never re-reads it, so a catalog edit reaches
the next fresh session. The lookup-timeout 503 is distinct from the mint route's 503
`auth_unavailable`; both 503s are distinct rejections on the same raw
path. Malformed requests
and a peer gone during the re-check are dropped without a response. A
browser cannot read these statuses and sees an abnormal close. An
attached socket is closed `4403` `TERM_CLOSE_REVOKED` when a share
replacement or an agent deletion de-authorizes it (#150). Full
protocol (frames, close codes, the frontend's retry rule):
[`overview.md`](overview.md#terminal-frame-protocol).

## Status projection (#80, #372)

`status` on every `AgentSummary`/`AgentDetail` is the **durable projection**
(#372, ADR-018 § Projection): desired state (`agents.desired_state`) vs the
last observed sandbox phase and the generation the sandbox was applied at
(`agent_runtime`). It is never a live gateway call in the read path: the
detail route reads the row (`projectionOf`), the list/quotas/running-cap read
one `lifecycleStates` query for their page.

| Durable state | `status` |
|---|---|
| attempts ≥ 8 (the failure budget) | `error` |
| desired running, observed `error` | `error` |
| desired running, observed `running`, applied = current generation (or NULL) | `running` |
| desired running, anything else (off, starting, stopping, a stale generation) | `starting` |
| desired stopped, observed `off` or `error` | the observed word |
| desired stopped, observed `running`, `starting` or `stopping` | `stopping` |

`starting` therefore covers a pending recreate (applied generation behind)
as well as "the user asked for running and the sandbox is not there yet";
`stopping` is the reverse. A stop of an already-stopped sandbox answers
`stopping` for at most one reconcile tick (the stale no-op, ADR-018 D5).
`last_error`'s fixed code word rides the agent read wire as `errorCode`
(#373) — never as text.

**Running-slot accounting.** The running cap and `GET /api/quotas` count a
slot while the projected status is `running`/`starting` **or** the observed
sandbox state is `running`/`starting`, whatever the display word. A
projected `error` — the attempt bound, including #373's
`session_channel_unavailable` — therefore never releases the slot of a
sandbox that is still physically running; a genuinely `off`/`error` observed
sandbox does not occupy one. The display status is unchanged: `error` stays
the UI word (the cap reads `observed_state`, never rewrites the projection).
This also keeps a channel-errored agent's own start/recreate passable: it
already occupies its slot, so the intent adds no new one.

The 8-attempt failure budget is shared by lifecycle steps and session-host
supervision (#373): an agent whose chat channel never connects records
`last_error = session_channel_unavailable` (a fixed code that also reaches
the read wire as `errorCode`), projects `error`, and is retried only after
the next lifecycle intent (which resets the budget and the supervision
phase in the same upsert); a connected channel resets it. The composition
is a durable create/recreate record (`agent_runtime.chat_composed`) and is
never reset by an intent, so a Start on an existing chat sandbox keeps
supervision armed; the resettable phase (`channel_state`) decides only the
schedule. A fresh absence on an image-started sandbox (`host_start =
'image'`, migration 044: the create composed the harness image's canonical
main process that starts the host with the sandbox) spends a 5 s settle,
and every other absence — a dropped channel, or a pre-#505 `'exec'`
sandbox — spends a 20 s grace before its first ensure (which is the
fallback). A row without a recorded chat composition — a
restore, a refused create, or a seeded legacy row whose catalog declaration
is missing, disabled or terminal-only — never execs, and
terminal-only agents are not supervised.

Freshness: the reconciler observes due rows every ~1 s poll and re-observes
converged/transitional rows every ~5 s / ~1 s, so a listed status is at most
roughly one poll + batch latency old; lifecycle mutations write the intent
immediately and signal the loop (0 ms wait, ADR-018). A failed projection
read degrades the list to `error` per agent (200); an enforced read (the
running cap, `GET /api/quotas`) fails 500. A message's 202 `agentStatus` is
the status the route acted on; the projection remains the read-path truth,
so a message to a projection that is up to one observation interval stale is
stored and queued and the wake either no-ops or retries it.

The observed phase bucket is the gateway mapping below (`observedStateOf`,
`agents/runtime.ts`) — the same five words, one sandbox read:

| Gateway-observed sandbox | observed state |
|---|---|
| no sandbox (never created, or removed) | `off` |
| exists, labels don't match this agent's id | `error` |
| exists, phase `stopped`, `completed` or `suspended` | `off` |
| exists, phase `provisioning` or `starting` | `starting` |
| exists, phase `ready` | `running` |
| exists, phase `stopping`, `deleting` or `suspending` | `stopping` |
| exists, any other phase (e.g. `failed`) | `error` |
| the status read itself throws | the row keeps its last observed state |

`suspending`/`suspended` are OpenShell 0.1.10 phases (#265): a sandbox
suspended out of band is frozen, not failed, so the in-flight phase
projects like `stopping` and the resting one like `stopped`. `start` on
a `suspended` sandbox calls `StartSandbox`, which discards the retained
memory state — the console has no resume operation, and the alternative
would have been a silent `error` with no gateway call.

### Idle-stop projection (#374)

Three additive, optional `AgentSummary` fields carry the idle rule
(`StopReason` is a closed vocabulary):

- `stopReason: 'idle' | null` — `'idle'` after a platform idle stop (any
  user intent, a wake, a recreate or a delete clears it). The UI renders an
  `off` agent with `'idle'` as **Sleeping** and the page copy
  **"Sleeping — wakes on a message."**
- `idleStopAt: ISO | null` — the warning deadline; present only while the
  desired state is `running` (a stale deadline on a stopped row never rides
  the wire) and recomputed by the sweep every 30 s.
- `keepRunningUntil: ISO | null` — the owner switch's expiry; `null` = off.

The detail, list and lifecycle responses carry them; create and the terminal
ticket omit them (a fresh agent has no state row). A failed lifecycle read
degrades a detail/list row to `status: 'error'` with no extras (200).

#### The idle rule

Idle stop is the reconciler's third path (ADR-018 amendment): every 30 s the
loop evaluates the agents whose durable row is desired `running`, observed
`running`, applied at the current generation and not at the attempt bound.
The rule is on by default (chat 30 min, terminal-only 120 min — administrator
settings; `0` disables a class). Web-only agents never stop.

| Input | Source | Effect |
|---|---|---|
| class | one catalog read: chat when the row passes `isChatCatalogDeclared` and the channel is wired; terminal when it declares `terminal` and is not chat; else web | web = never |
| period | `quotas.idleStopMinutes` (chat) / `idleStopTerminalMinutes` (terminal), shortened only by `agents.offering_idle_stop_minutes` | `min(admin, offering)`; an offering can never disable, extend or outlive policy |
| idle evidence | chat: the session tier — `idle` and `error` count (a failed turn is idle from its error stamp), a `working`/`blocked` word with no live turn marker blocks only while fresh, past the two-sweep stale-word grace it counts from its stamp; with no live session word the clock runs from the later of `running_since` and `last_activity_at`, so a never-prompted chat agent still warns and stops; terminal: the session tier (same aging), else the reported tier, else the manifest tier — `idle` counts, `working`/`blocked` blocks, no aging; a null terminal tier is not evidence | no evidence at all = no stop |
| turn evidence | the newest `turn_started` in any session in this run is not closed by a later `turn_ended` carrying the same host incarnation (`hostId`), regardless of age | any live turn = no stop — a long turn is never stopped, even when a reconnect ACK already marked its prompt delivered; a failed turn ends with `turn_ended` at the source, a harness exit ends it with `harness_exited`, a booted host ends the turns another incarnation left open (`turn_ended`, reason `host_restart`, stamped with that incarnation's id, fix r5/r6), a stale boot end cannot close a newer live turn, and a marker from a previous sandbox run is ignored |
| idle-since | `agent_status.last_activity_at`, max'd with the last terminal detach | a lower bound on the true idle age (late, never early) |
| terminal attached | the in-process attachment registry (one console replica) | any socket = no stop |
| pending permission | `session_permission_requests.state = 'requested'` | any = no stop |
| queued prompt | `session_outbox` `kind = 'prompt'` with `delivered_at IS NULL` | any = no stop |
| delivered prompt | `session_outbox` `kind = 'prompt'` the host acked (`delivered_at`) within two sweeps of the commit (60 s at the current 30 s cadence) | any = no stop — the turn's first `working` status event may still be in flight |
| keep-running | `agents.keep_running_until > now()` | suppresses the stop until the expiry |
| hold | `$HOME/.jukebox/idle-hold` in the sandbox, read by ONE bounded exec only when the deadline is due (`aj-hold`, 24 h cap; a missing/expired/unparsable value is no hold; a read failure defers) | suppresses the stop |

`running_since` is the last durable observed → `running` transition (cleared
when the row leaves running; the upgrade seed and migration 031 backfill it,
`updated_at` as a lower bound). Chat with no live session word counts from
the later of it and `last_activity_at`, so a wake does not inherit a stale
idle age and a never-prompted agent still stops.

The stop is the guarded system form of `setDesiredState`: under the `agents`
row lock it re-checks the intent, the keep-running expiry, the queued
prompt, a prompt the host acked inside the delivered-prompt grace, the
requested permission, a live `turn_started` in any session (never aged — a
long turn is never stopped) and the activity stamp, and re-reads the
in-process terminal attachment registry immediately before the write (a
socket attached during the sweep's hold exec aborts the stop); it then writes
`desired_state = 'stopped'`, `stop_reason = 'idle'`, clears `idle_stop_at`
and zeroes the failure budget. Exactly one audit line follows a commit:
`agent.stop` `{ agentId, status, reason: 'idle' }` with `actor: 'system'`
(ADR-015 amendment). The normal lifecycle step stops the sandbox; the agent
volume and session history are untouched, and the next message wakes the
agent (#375).

The warning deadline is `idleSince + period` while waiting, the keep-running
expiry while the switch is on, the hold expiry while held, and `null`
otherwise. The sweep cadence makes the wall-clock stop up to 30 s later than
the deadline; the guard re-reads the activity stamp, the delivered-prompt
ack and the attachment registry under the lock, so a warning that is up to
30 s stale cannot cause a stop during a just-started turn or a just-attached
terminal.

### Telegram channel (#390)

A per-agent notifications channel (M28 28.5; ADR-019). A link binds
`(telegram_user_id, user_sub, agent_id)`: one agent may be followed by
several Telegram accounts and one account may follow several agents of the
same owner. Every cookie route below resolves the agent first with
`requireOwner: true`, answers that decision's 404/403 body unchanged, and
then refuses an administrator who is not the owner with `403
admin_metadata_only`: link actions are identity management, the owner's
only (the session family's one owner-only route precedent).

| Method + path | Success | Errors | Rate |
|---|---|---|---|
| `POST /api/agents/:id/channels/telegram/link-codes` | 201 `TelegramLinkCode` `{code, expiresAt, botUsername}` | 403 `agent_owner_required` / `admin_metadata_only`, 404 `agent_not_found` | 5 / 10 min |
| `GET /api/agents/:id/channels/telegram` | 200 `TelegramChannelState` | 403 / 404 as above | 30 / min |
| `POST /api/agents/:id/channels/telegram/claims/:claimId/confirm` | 200 `{link: TelegramChannelLink}` | 403 as above, 404 `agent_not_found` / `claim_not_found`, 409 `telegram_link_exists` | 30 / min |
| `POST /api/agents/:id/channels/telegram/claims/:claimId/deny` | 204 | 403 as above, 404 `agent_not_found` / `claim_not_found` | 30 / min |
| `DELETE /api/agents/:id/channels/telegram/links/:linkId` | 204 | 403 as above, 404 `agent_not_found` / `link_not_found` | 30 / min |

The three service routes (the `Jukebox-Channel` credential above):

| Method + path | Body/query | Success | Errors | Rate |
|---|---|---|---|---|
| `POST /api/channels/telegram/service/link-claims` | `{telegramUserId, telegramUsername?, code}` | 200 `{claimId}` | 400 `invalid_body` / `invalid_telegram_user`, 404 `link_code_not_found`, 409 `telegram_link_exists` / `telegram_claim_limit` | 10 / min |
| `GET /api/channels/telegram/service/link-status` | `?telegramUserId=` | 200 `{pending, linked}` | 400 `invalid_telegram_user` | 30 / min |
| `GET /api/channels/telegram/service/feed` | `?limit=` (1..100, default 20) | 200 `TelegramFeedResponse` | 400 `invalid_limit` | 60 / min |

`TelegramChannelState` is `{mode: 'notifications', botUsername: string |
null, links: TelegramChannelLink[], pendingClaims: TelegramPendingClaim[]}`
(links newest first; at most three unexpired pending claims).
`TelegramChannelLink` is `{id, telegramUserId, telegramUsername,
createdAt}`; `TelegramPendingClaim` adds `expiresAt`.

**The link state machine.** The owner mints a 10-character Crockford base32
code (50 bits; `sha256` at rest only) valid 600 s; a second mint replaces it.
The user sends the code to the bot in a direct message (never a URL); the
bot claims it with the service credential, which creates a *pending claim*
(900 s, one per account per agent, at most three per agent) after the
backend re-decides the code's agent owner with `admin: false`. The console
shows the exact Telegram account and the owner confirms or denies it — the
second identity proof and the anti-forwarding control. Confirming inserts
the link; denying marks the claim `denied`; unlinking is an immediate
DELETE. The claim answer is one body for unknown/expired/already-consumed
codes (`link_code_not_found`), never an oracle.

**The feed** is content-free by construction:
`{chats: [{telegramUserId, cursor, items: [{kind, notificationId,
agentId, agentName, sessionId, requestId?, consoleUrl}]}]}` where `kind` is
`permission_requested` or `turn_finished` and `requestId` is present exactly
for a permission. A permission whose request row is no longer `requested`
is filtered out; every link's cursor advances past everything the read
considered, so delivery is at-most-once (the console is the truth — a crash
after the cursor advance loses one notification, never duplicates it). The
projection table has no column that could hold message text, thinking, a
tool name/input/output, a file path, a session title or a permission
description. `mode: full` (conversation in and out, approvals over
Telegram) is not implemented; the chart accepts only `notifications` and the
bot refuses to boot otherwise. The service credential, its threats and its
residual risks are ADR-019.

**Retention and attempts.** `channel_notifications` rows past
`TELEGRAM_CHANNEL_NOTIFICATIONS_RETENTION_DAYS` (1..365, default 7) are
purged by every feed read and again by the console's hourly retention
sweep — the latter runs with the channel off and the bot gone, so leftover
rows never accumulate while links can no longer be removed. The bot refuses
a sixth code-shaped DM from one Telegram account inside a rolling 10-minute
window locally (the fixed throttled reply, no console call); that window is
in-memory and pod-local (the bot is the chart's singleton), so a restart
forgets it early and the service route's own 10/min bucket remains the
cross-restart bound. The link-status read re-asserts
`agents.owner_sub = channel_links.user_sub` exactly as the feed does, so an
ownership transfer turns both booleans false immediately.
