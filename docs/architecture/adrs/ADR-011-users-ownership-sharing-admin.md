# ADR-011 — Users: Keycloak login on the console, owner + shared-with on every agent, one admin group

Status: decided (2026-10-22, Phase 3 redirection) · supersedes the
single-user scope of ADR-005 · builds on ADR-007 (Keycloak as issuer) ·
live-verified 2026-10-23 (real Keycloak logins and a full agent
lifecycle on the dev cluster; `.omp/reports/verify-80-r3.md`,
`.omp/reports/verify-81-r1.md`) · amended 2026-12-06 (#417): the
delegated bearer path (ADR-017)

## Context

ADR-005 scoped v1 to a single user and left the console API
unauthenticated (only the gateway leg was to be secured). The portal
goal needs real users: a person logs in, sees their agents, shares one
with colleagues, and an administrator curates the catalog. Full tenancy
(namespace per user, per-user gateway workspaces) is more than the
foundation needs now.

## Options considered

1. Gateway-side identity only (the console forwards the user's token to
   the gateway; the gateway's workspaces and RBAC do the rest).
2. **Console-side identity and authorization: Keycloak OIDC login, agent
   records with owner and shared-with principals, one admin group; one
   gateway workspace and one service credential.**
3. Namespace-per-user tenancy from the start.

## Decision

Option 2.

- **Login:** OIDC Authorization Code flow with PKCE against the Keycloak
  realm's console client, run by the backend. The backend issues its own
  session JWT (sub, username, email, groups) and keeps it out of
  `localStorage` (sessionStorage or cookie; sardeenz pattern). Websocket
  routes authenticate with a short-lived ticket minted from the session.
- **Every** `/api/*` route except health and auth, and every `/term`
  upgrade, requires authentication (invariant 4 now covers the console).
- **Authorization** lives in the backend: an agent is visible and
  operable to its owner, to any principal in its shared-with list (a
  user `sub` or a Keycloak group), and to admins. The UI never is the
  only gate (invariant 8).
- **Admin** = membership of one configured Keycloak group
  (`groups` claim, matched as a **full path** since the #196 amendment;
  mapper documented in `keycloak-configuration.md`).
- **Users table** is upserted at login for display names and the last
  groups snapshot; it is not an identity store.
- One gateway workspace; the backend talks to the gateway with its own
  service credential (M5 #51). Gateway-side RBAC is not used for
  per-user isolation in this phase.

## Why

- Option 1 makes every console feature a gateway feature and pushes
  sharing into gateway workspace management the user never sees.
- Option 3 multiplies namespaces, PVC admission labels and provider
  scopes before there is a product to protect.
- The sardeenz project already runs this shape (JWT plugin, decorators,
  role check, login/callback pages) and is the mandated UI pattern.

## Consequences

- Threat model: the backend is the policy enforcement point for agent
  access; a backend bug is a cross-user leak. Route tests must cover the
  stranger / shared / owner / admin matrix for every agent route.
- Shared agents share storage, credentials and the live session; the
  UI says so when sharing.
- Groups are read at login; a group change takes effect at the next
  login (session lifetime bounded to hours).
- The Keycloak console client needs the console's redirect URI and a
  groups mapper; the gateway client (ADR-007) is unchanged.
- Later tenancy can map Keycloak groups to gateway workspaces without
  changing the agent model.

## Amendment (2026-10-22, issue #74 — login implemented)

This ADR left "sessionStorage or cookie" open. Implementing #74 settled
the three choices this decision deferred:

- **Session transport is an HttpOnly cookie**, not sessionStorage + a
  `#token=` URL fragment — it keeps the token out of JS and out of
  URLs/logs. CSRF is handled with `SameSite=Lax` plus an Origin check
  on unsafe `/api/*` methods, not a double-submit token. The session
  itself is a stateless signed JWT (HS256, `iss=agents-jukebox`,
  `aud=agents-jukebox-session`), default lifetime 8h (range 1..24,
  `AUTH_SESSION_HOURS`) — no refresh and no server-side revocation list
  in this phase; expiry forces re-login.
- **Admin is computed from the `groups` claim** on the verified ID
  token, checked against one configured group
  (`AUTH_ADMIN_GROUP`, default `/agents-jukebox-admins` — a full
  Keycloak group path since the #196 amendment) at request
  time — never trusted from the client, matching the `admin_role`
  shape this ADR already named.
- **Websocket (`/term`) tickets are single-use and short-lived**, held
  in an in-memory per-pod store at #74 and PostgreSQL-backed since #101
  (see the store note at the end of the #81 amendment below), minted by
  an authenticated
  `POST /api/term/ticket` and bound to the sandbox name; the ticket
  also records the minting session's `sub`, but the upgrade handler
  does not re-verify it against anything (there is no per-agent
  ownership model yet — any authenticated user may mint a ticket for
  any sandbox name, same as every other route today). The recorded
  `sub` is for the per-agent authorization work in M8 (8.2/8.5), not a
  guarantee enforced by #74. The store is shared now (#101), but
  `replicaCount: 1` still stands
  (`docs/architecture/deployment.md` § Console login): a multi-replica
  console still needs the per-agent lock guard, the revocation registry
  and the socket caps shared, and none of those is built.

No option considered above changes; this records the transport/storage
details the original decision left to the implementation.

## Amendment (2026-10-23, issue #78 — agent authorization responses)

The decision makes an agent "visible and operable" to its owner, its
shared-with principals and admins, but did not say what everyone else
sees or which actions sharing leaves to the owner. The agent API (#78)
settles both:

- **One resolution point.** Every agent route resolves the agent and the
  caller's role through `loadAgentForUser(req, id, { requireOwner })`
  (`apps/backend/src/agents/access.ts`) before it reads the request
  body. Roles, in precedence order: `owner` (the agent's `owner_sub`),
  `admin` (member of `AUTH_ADMIN_GROUP`, computed per request), `shared`
  (a `user` share on the caller's `sub` or a `group` share matching one
  of the session's groups **exactly as a full path** — #196). Admins may
  do everything.
- **Strangers get 404.** A caller with no role receives
  `404 agent_not_found` on every agent route, with the same body as an
  unknown or malformed id: the API never confirms that an agent exists.
  403 for strangers was rejected because it turns any leaked id (URL,
  log, screenshot) into an existence oracle. The list returns only the
  agents the caller may see; for an admin that is every agent.
- **Owner-only actions get 403 for shared principals.** Renaming or
  re-describing (`PATCH`), deleting and replacing the shares of an agent
  answer `403 agent_owner_required` to a shared principal. "Operable"
  means the runtime (start, stop, terminal, and the pending network
  requests of 9.8), not the agent's identity. `PATCH` is owner-only also
  because names are unique per owner: a shared user's rename could hit a
  409 that reveals another of the owner's agents.
- **Authorization before validation.** A stranger or shared user never
  gets a 400 that depends on the agent.
- Later agent routes (8.4 lifecycle, 8.5 terminal ticket, M9
  configuration and network requests) call the same helper and state
  `requireOwner` explicitly; a new owner-only action is listed here.

The options and the decision above are unchanged; this records the
response contract the decision left open.

## Amendment (2026-10-23, #80 — agent lifecycle routes and legacy admin-only)

`POST /api/agents/:id/start`, `.../stop` and `.../recreate` (8.4) join
the "operable" set from the amendment above: all three call
`loadAgentForUser(req, id, { requireOwner: false })`, so owner, shared
(`user` or `group`) and admin callers may all trigger them — recreate
included, since it replaces the runtime without changing the agent's
identity, shares or configuration. A stranger gets `404 agent_not_found`
like every other agent route.

The legacy `/api/sandboxes*` routes (list, get, logs, stop, start,
delete) and `POST /api/term/ticket` are the opposite case: they operate
on a raw sandbox name with no agent-level ownership or share model
behind them at all (F5 — before #80 no agent sandbox existed, so this
was latent). Making them admin-only (`AUTH_ADMIN_GROUP` — now a full
group path, #196 — 403 `forbidden` otherwise) closes that gap without
building a second ownership model for a surface the product no longer
calls (no frontend code reaches these routes since the #75 shell
change). This is a ratified decision, not a known bug.

## Amendment (2026-10-23, #81 — per-agent terminal)

`POST /api/agents/:id/term/ticket` joins the "operable" set too
(`requireOwner: false`): owner, shared and admin callers may all open a
terminal. The ticket it mints is a discriminated `kind: 'agent'`
binding — the agent id plus a snapshot of the caller's principal
(`sub`, groups, admin flag) at mint time — distinct from the legacy
`kind: 'sandbox'` ticket the #80 amendment above made admin-only. A
stranger or an unknown/malformed agent id gets `404 agent_not_found` at
mint, same as every other agent route; an agent that is not `running`
gets `409 agent_not_running`.

Unlike every other agent route, this one has a second enforcement
point: the `/term` websocket upgrade re-runs `decideAgentAccess`
against the agent's *current* row before attaching, using the
principal snapshot recorded in the ticket. This supersedes the #74
amendment's "the upgrade handler does not re-verify it against
anything" for the agent path specifically — that gap is closed here: a
shared principal whose share was revoked between mint and connect, or
an agent deleted in that window, gets 404 at upgrade too, not just at
mint; an agent that stopped running in that window gets `4409` after
the handshake instead of a bootstrap failure against a sandbox that no
longer exists. The legacy sandbox-name ticket is unchanged by this —
it still has no per-agent model to re-check against, which is exactly
why it stays admin-only until 8.7 (#83) retires it.

The re-check above is against a fresh *agent* row (shares, owner), not
a fresh *caller*: `principal.groups`/`principal.admin` are the snapshot
taken at mint, not re-read from the session at upgrade, so a group or
admin-flag change inside the ≤30 s mint→connect window is not reflected
until the next ticket. This matches the Keycloak session token's own
"group change takes effect at the next login" precedent above, and is
bounded by the ticket TTL; recorded here, not as a separate gap.

**Closed (2026-11-04, #150) — was: known gap, tracked as a follow-up
(D12, #150).** Revoking a share (`PUT /api/agents/:id/shares`) no longer
leaves a terminal connection already open under the old grant: every
socket that completes its upgrade registers in memory under
`(agentId, sub)` with the principal snapshot its ticket bound, and the
shares-replacement and agent-deletion routes re-decide that agent's
sockets against a fresh row (`decideAgentAccess`, unchanged), closing the
ones that no longer pass with `4403` `TERM_CLOSE_REVOKED` before the
request returns. The re-check inherits the honesty boundary of the
paragraph above: it is live for DB-derived entitlements (owner, user
shares, group share rows) and stays at the mint snapshot for
session-derived ones (`principal.groups` content and `principal.admin`),
which therefore bind a live socket until it closes — a reconnect
re-mints from the session token, which itself reflects a Keycloak change
only at the next login. The mechanism, its bound (the revoking request
itself) and the frontend rule are documented in
`overview.md` § Terminal frame protocol, § Live revocation; the original
gap is recorded in this ADR's history rather than deleted.

> **Closing note (2026-10-26, #83).** The legacy routes this
> ADR kept alive until M8 item 8.7 are gone: `/api/repos*`, and the
> admin-only `/api/sandboxes*`, `POST /api/term/ticket` and the `/term/<name>`
> upgrade no longer exist, so the only terminal path is the per-agent
> ticket and `/term/:agentId`, authorized by the owner/shared/admin rule.

**Store (2026-11-25, #101).** The ticket store moved from a per-pod
in-memory `Map` to the shared PostgreSQL `term_tickets` table (migration
`016`): only `sha256(ticket)` is stored and the upgrade consumes a row
with one atomic `DELETE … RETURNING`. A ticket minted on one console pod
is therefore consumable on another and single-use under concurrency. The
principal semantics above are unchanged — the upgrade still uses the
mint-time snapshot, not a fresh read of the caller — so a shared store
does **not** make session-derived entitlements (`groups` content, `admin`)
live.

## Amendment (2026-11-25, #196 — full-path Keycloak groups)

The decision above compares the session's `groups` entries against a
configured admin group and against stored group shares, but the dev
realm's mapper ran with `full.path=false`: every membership arrived as a
leaf name (`agents-jukebox-admins`, `devs`). In a shared realm that is a
privilege-escalation hole — anyone who can manage the group `/teamX` can
create `/teamX/agents-jukebox-admins` or `/teamX/devs`, whose leaf name
matches the configured admin group or a group share. The console now
consumes **full group paths** end to end.

- **Decision.** Admin and group shares are exact full paths. The mapper
  emits `/agents-jukebox-admins`, `/agents-jukebox-users` and nested
  memberships as `/teamX/...`; `AUTH_ADMIN_GROUP` is a full path
  (`/agents-jukebox-admins` default) and `isAdmin` stays a plain exact
  `includes` — one mechanism, no client-role fallback, no
  "accept short names too" mode, no normalization anywhere.
- **Boot validation.** `loadAuthConfig` rejects an `AUTH_ADMIN_GROUP`
  that is not a full path (leading `/`, not `/` alone, no trailing `/`,
  no `//`, no control characters, no surrounding spaces) with an error
  naming the variable; the console pod crash-loops instead of silently
  denying every admin. The value is never rewritten.
- **Share API.** A `group` share must pass the same shape predicate
  (`isFullGroupPath`, plus the existing 255-character and
  control-character bounds); a bare or malformed name is
  `400 invalid_shares`, never silently prefixed. The sharing UI mirrors
  the rule as feedback only (invariant 8).
- **Migration rule and information-loss bound.** Migration `015`
  rewrites existing `agent_shares` group principals `name` → `/name` —
  the least-privilege reading of an old ambiguous row — dedupes the
  `(agent_id, principal_type, principal)` collision in favour of the
  full-path row, drops a stored `/`, and adds
  `CHECK (principal_type <> 'group' OR principal LIKE '/%')` as the
  fail-closed guard. A share that genuinely meant a nested group cannot
  be recovered from the old row and must be re-shared; the runbook says
  so. `users.groups` is not rewritten (a display snapshot, refreshed at
  the next login, never an authorization input).
- **Old pods fail closed.** During the rolling-update window a pre-#196
  console writing a short-name share hits the CHECK (SQLSTATE 23514 →
  HTTP 500 on that request) instead of storing a row that could never
  match. The migration is forward-only: a full rollback reverts the
  realm mapper and the image as a pair, and the documented leaf-name
  `UPDATE` must drop the constraint first.
- **Ticket snapshots.** The per-agent terminal ticket still snapshots
  the mint-time principal (`sub`, `groups`, `admin`) with unchanged
  semantics; the `groups` entries inside it are now full paths, so the
  upgrade-time re-check compares like with like.
- **Cutover.** `install.sh realm` (the only writer of the mapper) must
  run before `install.sh console`; existing sessions carry the
  login-time short names until re-login, which the deploy makes
  immediate by rotating the session-signing Secret. The order, the
  realm/console consistency matrix, the live pre-check and the rotation
  command live in `deployment.md` § Full-path group claims cutover
  (#196, M16).

This records the comparison contract the original decision left to the
mapper; the options and the decision above are unchanged.

## Amendment (2026-11-30, issue #133 — owner-scoped agent mutation writes)

The decision above resolves a caller's role and then acts on the agent. The
three owner mutations now carry the owner they authorized into the write
itself — defense in depth for the #78 review's low finding, not a new
ownership feature.

- **Scoped writes.** `PATCH /api/agents/:id`, `DELETE /api/agents/:id` and
  `PUT /api/agents/:id/shares` pass the loaded row's `ownerSub` to
  `updateAgent`, `deleteAgent` and `replaceShares`
  (`apps/backend/src/db/stores/agent-store.ts`), and each mutating statement
  carries `owner_sub` in its own predicate (`UPDATE … WHERE id = $1 AND
  owner_sub = $4`; `DELETE … WHERE id = $1 AND owner_sub = $2`;
  `replaceShares`' `owned` CTE gates both the share DELETE and the INSERT).
  The parameter is required — a caller cannot omit the owner.
- **Same contract on a miss.** A row whose `owner_sub` no longer matches the
  authorized value is a zero-row write and answers exactly what a vanished
  row answers today: `404 agent_not_found` (`AgentNotFoundError` for the
  share list). One sub-case tightens deliberately: an empty share list on a
  row the caller no longer owns moves from `200 []` to `404` — defense in
  depth, unreachable today (a non-owner is refused before the store) and
  disclosure-reducing. No new status, code or body; the owner-load 403
  above is unchanged, so a shared principal still gets
  `403 agent_owner_required` before any write, and the audit records are
  unchanged.
- **What this is not.** It is not a concurrency guarantee and it adds no
  transaction or lock: the expected owner is read before the write under
  READ COMMITTED, so an ownership change committed after the write
  statement's snapshot can still land. It removes the check-then-act gap
  for every change visible to the write's snapshot — the case an
  ownership-transfer feature would create. `#179`'s in-lock existence
  re-checks are unchanged.

This records the defense-in-depth write scope; the options and the decision
above are unchanged.

## Amendment (2026-11-30, #113 — the proxied-app surface joins the matrix)

`/apps/:agentId/*` (the console reverse proxy for a harness web UI) is not
under `/api` and not a Fastify route family governed by `isApiPath`, but it
authorizes exactly like every agent route: per request through
`loadAgentForUser(req, id, { requireOwner: false })` (its websocket leg
re-decides through `decideAgentAccess` against a fresh row), so owner,
shared user/group and admin are served and a stranger gets the same
indistinguishable `404 agent_not_found` — never 403. The trailing-slash 308
carries no agent data and needs only a session. The UI is never the gate.

## Amendment (2026-12-06, #417 — the delegated bearer path)

Item 25.9 writes the record M25's code made (ADR-017 § 1). A Keycloak
access token from an allow-listed client, on an explicit route list, is
the **second accepted credential** here; it adds a caller class and
weakens nothing above.

- **The route list is the surface.** `BEARER_API_ROUTES`
  (`apps/backend/src/auth/plugin.ts`) keys `"METHOD <matched route
  pattern>"`; only a reviewed code change adds one. Shipped: `GET
  /api/agents`, `GET /api/agents/:id`, `POST /api/agents/:id/start`,
  `POST /api/agents/from-offering`, `GET /api/agents/:id/setup`. A valid
  token on any other non-public route answers 403 `route_not_delegable`.
- **Exact audience and allow-listed `azp`.** The token verifies against
  the realm JWKS, with `iss = AUTH_ISSUER`, an audience of exactly one
  entry equal to `AUTH_DELEGATED_AUDIENCE` (the fallback login token's
  `account` audience is refused) and an `azp` in
  `AUTH_DELEGATED_CLIENTS` (`auth/oidc.ts` `verifyDelegatedToken`;
  S20 §5–§6).
- **The owner is the token's `sub`; the caller is never an
  administrator.** `via` is set only by the bearer branch and `isAdmin`
  returns false whenever it is present, whatever groups the token carries
  (`auth/session.ts`); a body carrying `owner`/`ownerSub` on a delegable
  unsafe route is `400 owner_not_allowed`. The cookie matrix, the admin
  group and `onlyCookie` are unchanged.
- **Origin and precedence are cookie rules.** A request carrying both the
  session cookie and a bearer header is treated as bearer (the cookie is
  ignored, no ambient credential), so the unsafe-method Origin rule keeps
  applying only to cookie callers. Audit lines from a bearer caller carry
  `via: <client>` (ADR-015).

ADR-017 § 1 is the decision record; `auth-gate.test.ts` is the matrix and
Negative-row evidence.

## Amendment 2026-12-07 (#135) — usernames are a lookup key, not an identity key

`users.username` (the Keycloak `preferred_username` snapshot written at each
successful login) backs an **exact-match, case-sensitive** username→`sub`
lookup for the sharing form (`GET /api/agents/:id/user-lookup`, owner or
administrator of the agent only, 10 requests/min per caller sub). There is
no listing, prefix, substring or wildcard search and no `/api/users`
collection: zero or multiple matches answer ONE identical `404
user_not_found`, and an empty value is a non-match. Display names are
expanded on agent reads (`ownerName` on summaries, `principalName` on user
shares) only for subs already present in an owner field or share list the
caller can read, in one batch per response; a group share is never expanded
(its full Keycloak path is the display form), `grantedBy` is not expanded,
and a failed names read degrades to name-less, never to an error.
`username` stays non-unique and `sub` stays the only identity key; raw-sub
sharing remains unchanged.

## Amendment 2026-12-08 (#390) — a third principal: the Telegram channel service credential

Beside the cookie principal and the delegated bearer principal, the console
recognizes one service principal: the Telegram bot's
`Authorization: Jukebox-Channel` credential (ADR-019), admitted only on the
routes whose registration carries `config.channelService` (the service
allow-list, matched by route identity rather than path text). It is never
an administrator
(`via` is set, exactly as for a delegated caller), it is never written to
`users`, and it resolves the acting user from the owner-confirmed link row
on every request. The cookie matrix above is unchanged: the channel's own
routes are `requireOwner` agent routes, so an administrator passes them as
on every other agent route, while the service claim re-decides the code's
agent owner with `admin: false`.

## Amendment 2026-12-09 (#581) — an administrator never reads agent content

The #355 decision (D1) made a non-owner administrator metadata-only on the
session API. The owner reviewed the resulting split on 2026-12-09 and found
two content doors still open: the #81 amendment treats a **terminal** as
"operable", and the #113 decision serves `/apps`. A terminal is a shell in
the sandbox and `/apps` proxies the harness UI; both expose content by the
reading #355 used. The rule is now one rule:

- **Operating, never content.** A non-owner administrator keeps start,
  stop, recreate, keep-running, configuration, credentials, effective
  policy, network decisions, sharing visibility and session **metadata**
  (the list and each `SessionSummary`). Every content surface refuses them
  with `403 admin_metadata_only`: session events/stream/messages/files/
  memory/permissions (unchanged), `GET /api/agents/:id/save-points` (its
  tags and file counts are the owner's own content — the #381
  metadata ruling is narrowed), plus `POST /api/agents/:id/term/ticket`,
  the `/term/:agentId` upgrade (a raw pre-handshake 403) and
  `/apps/:agentId/*` on both legs (HTTP 403 and a raw upgrade 403).
- **One predicate.** `contentDeniedFor(role)` in
  `apps/backend/src/agents/access.ts` is the single spelling; the role
  matrix itself is unchanged (an admin who is also shared still resolves to
  `admin`).
- **What this supersedes.** The sentence in the #81 amendment above that
  lets "owner, shared and admin callers" open a terminal, and the #113
  amendment's "owner, shared user/group and admin are served" for `/apps`;
  both are amended, not deleted, so the record shows what changed and why.
- **The connection caps are unchanged.** The per-user terminal and
  app-socket bounds still exempt the admin flag; #581 makes that exemption
  reachable only by an administrator who **owns** the agent (the refusal
  keys on the resolved role, and an owner resolves to `owner`). The
  per-agent cap is unchanged. The two frontends stop offering Chat,
  Terminal and Open app for a non-owner admin, with a note — the backend
  remains the gate (invariant 8).

Why not the other direction (grant admins every content surface): the
owner's 2026-12-09 decision keeps conversation content owner/shared only,
consistent with D1 and with the M29 "never read someone else's
conversation" stance; an administrator who needs to read an agent's
conversation must be given a share or the ownership.

## Amendment 2026-12-16 (#627) — sign-in can require an allowed group

Who may use the console was "anyone the realm authenticates". It can now be
restricted by `AUTH_ALLOWED_GROUPS` (full paths, exact match; administrators
are always allowed). The check is computed per request from the session's
groups, like the admin role, so turning it on refuses existing sessions at
their next request. It also applies to the delegated bearer subject (ADR-017
unchanged: still never an administrator). The Telegram channel principal is
not a person and is exempt. A refused sign-in creates no user row.
