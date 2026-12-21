# Keycloak (RHBK) configuration — the `agents-jukebox` realm

Platform-side configuration for the Keycloak instance that issues the
browser session and the gateway's OIDC credentials. Keycloak is a
platform-side component ([ADR-007 — OIDC source: Keycloak](adrs/ADR-007-oidc-source-keycloak.md)):
the realm and clients below are created on the existing Red Hat Build of
Keycloak instance — never deployed, templated or managed by this repo
(no Keycloak CR/Deployment YAML lives here). Every fact is verified go
on a throwaway realm in [spike S1](../project/spikes/S1-oidc-source.md);
the realm and clients below are created fresh (the spike's throwaway
realm was deleted on revert).

The `infra/dev-install/` recipe (#118) configures this realm
reproducibly through the Keycloak admin API
(`infra/dev-install/keycloak/`, reconciled per resource — see
`install.sh realm`) rather than through these UI steps every time.
That stays configuration, same as the manual path below: deploying,
upgrading or operating Keycloak itself remains out of scope for this
repo (ADR-007, amended).

Consumers: the console (authorization code + PKCE run by the backend,
ADR-011), the OpenShell gateway (OIDC mode,
[ADR-007](adrs/ADR-007-oidc-source-keycloak.md)), and — when delegated
bearer authentication is enabled — approved API clients acting for a
signed-in user (#364).

## Realm `agents-jukebox`

Create the realm on the existing RHBK instance (admin console:
Manage realms → Create realm) and set the token lifetimes + TLS
requirement:

| Setting | Value | Why |
|---|---|---|
| Realm name | `agents-jukebox` | the issuer URL embeds it; the gateway's `oidc.issuer` points here |
| Access token lifespan | `900` seconds | verified `exp − iat` in spike S1 §1; short-lived access + refresh flow |
| Refresh token max reuse / SSO session idle | refresh tokens last **1800 s** | settled by spike S1 §2 — do not invent other values |
| SSO session max (`ssoSessionMaxLifespan`) | `36000` seconds | the realm's hard cap on a session's total lifetime regardless of idle refreshes (captured value, `infra/dev-install/keycloak/realm-agents-jukebox.json`) |
| SSL Required | `external` | external HTTPS via the RHBK route; internal calls stay plain |

The realm is created fresh — the spike's throwaway realm was deleted on
revert (S1 §8), nothing carries over.

## Groups

Two groups:

- `agents-jukebox-users` — console users (also the CLI device-grant
  user), enforced when `allowedGroups` names it (below);
- `agents-jukebox-admins` — members get the console `admin` role
  (`console.auth.adminGroup` / `AUTH_ADMIN_GROUP` default
  `/agents-jukebox-admins`).

UI paths: Groups → Create group; Users → *user* → Groups → Join group.
The created root-group *names* are the leaves above; the `groups` claim
carries their **full paths** — `/agents-jukebox-users`,
`/agents-jukebox-admins` — because the console client's groups mapper
has Full group path **on** (below). Admin detection and group shares
compare those exact paths: a nested group such as
`/teamX/agents-jukebox-admins` (creatable by a delegated manager of
`/teamX`) matches nothing configured, which is what closes the
nested-group spoofing hole (#196). Membership is read at login (changes
apply at the next login, not live). A fresh realm has no users:
Users → Add user → set a username, then Credentials → Set password
(temporary off) before joining it to `agents-jukebox-users` and, for
an admin test login, `agents-jukebox-admins`.

### Who may sign in (#627)

By default anyone the realm authenticates can sign in. To restrict the
console, set `console.auth.allowedGroups` (`AUTH_ALLOWED_GROUPS`; dev-install
`CONSOLE_ALLOWED_GROUPS`) to a comma-separated list of **full** group paths,
for example `/agents-jukebox-users`. A group name containing a comma cannot
be listed.

dev-install (`CONSOLE_ALLOWED_GROUPS`) accepts only letters, digits, `.`, `_`
and `-` in the names; for any other character set the chart value directly.
In Helm a comma inside `--set` must be escaped (`\,`), so prefer a values
file for a list.

- Off by default (empty): existing installs are unchanged. The stable
  example parameters set `/agents-jukebox-users`.
- Matching is exact on full paths, like the admin group: a subgroup is not
  its parent. List `/agents-jukebox-users/team-a` explicitly; the `groups`
  claim carries direct memberships only.
- Members of the admin group are always allowed.
- A token without a `groups` claim is refused when the setting is on: check
  the console client groups mapper (above).
- How a person gets in: a federated (Google or OpenShift) account signs in
  once, Keycloak creates the user at first broker login, and the console
  refuses it. An administrator then joins the user to the group (Users →
  user → Groups → Join group) and the person signs in again. A local user is
  joined to the group when it is created. Do not add a "hardcoded group"
  mapper to the identity provider unless the owner decides so (#611).
- Timing: removing a person from the group applies at their next sign-in (the
  session carries its login-time groups, up to `AUTH_SESSION_HOURS`). A
  refused sign-in also ends the session the browser still held. Changing
  the setting applies to every session on its next request, once the console
  has restarted.
- Refusing a person does not stop what they already have. Their running
  agents keep using the model endpoint. An agent that is no longer in use
  stops by itself after its class's idle period (defaults: 30 minutes for
  chat, 120 for terminal; an administrator can change or turn it off; the
  keep-running switch or a hold delays it). A web-only agent does not stop
  by itself: an administrator must stop it. Telegram notifications continue
  until the link is revoked.
- The refusal page offers "log in with another account", which ends the
  Keycloak session. A Google account chooser may still pre-select the same
  Google account: sign out of Google or pick another account there.

## Clients

Five clients: the two console clients, the gateway, and the delegated-API
pair (#364).

| Client | Kind | Flows | Notes |
| --- | --- | --- | --- |
| `agents-jukebox-console` | public always; PKCE S256 | authorization code + PKCE (run by the console backend), device grant (CLI) | the console's client with the flag off/unset; audience mapper adds `agents-jukebox-gateway` to access tokens; groups mapper adds `groups` |
| `agents-jukebox-console-web` | confidential (`client-secret`); PKCE S256 sent by the backend | authorization code only (run by the console backend) | the console's client with `CONSOLE_CLIENT_CONFIDENTIAL=true`; groups mapper adds `groups`; no service account, no direct grants, no device grant. Present in the realm on every install; unused with the flag off |
| `agents-jukebox-gateway` | confidential, service account | `client_credentials` | resource-server client whose name is the gateway's `oidc.audience`; its OWN audience mapper is required (see below) |
| `record-store-artie` | confidential, PKCE S256 | authorization code | the delegated test caller (#364, S20): token-exchange switch on, full-path groups mapper, the audience scope as an optional client scope |
| `agents-jukebox-api` | confidential, every flow off | — | audience name only: the delegated access token's single `aud` |

### Console clients

The dev-install realm template declares both console clients on every
install; `CONSOLE_CLIENT_CONFIDENTIAL` only selects which one the
console authenticates as. Both carry the same `agents-jukebox-groups`
mapper (full group paths on, ID-token claim on), because the console
reads `groups` off the verified ID token and either client can be the
token source.

#### CLI client `agents-jukebox-console`

- **Client type**: public, always — *Client authentication* off, no
  secret; with the flag off the console uses this client too. The
  backend always sends `code_challenge`/`code_challenge_method=S256`
  (`oidc.ts:124-125`); spike S1 §5 only observed Keycloak *accept* those
  parameters, never a request without them. Explicitly require it on
  the client: Client details → Advanced → **Proof Key for Code Exchange
  Code Challenge Method** = `S256` (UI path only). This mitigates
  authorization-code interception (RFC 7636 §1) and injection
  (RFC 9700 §4.5.3) against the public client.
- **PKCE impact on the `openshell` CLI is unverified**: Keycloak's
  device endpoint enforces the client's PKCE method too (`DeviceEndpoint`
  → `AuthorizationEndpointChecker.checkPKCEParams`), so enforcing S256
  may also require a `code_challenge` on the headless device grant
  (`OPENSHELL_NO_BROWSER=1`), not only on the optional interactive
  browser flow; whether the installed CLI sends one on either path is
  unverified. Verify on cluster (`status.md` § Verify on cluster) before
  enforcing S256 in a namespace used for CLI login.
- **Standard flow** on, **Direct access grants** off.
- **ID token signature**: leave the realm default RS256 — the console
  accepts only RS256.
- **Scopes**: keep the default client scopes `profile` and `email`
  (username = `preferred_username`).
- **Device grant**: add the client attribute
  `oauth2.device.authorization.grant.enabled = true`. It is an
  *attribute* (Client details → Advanced), not a top-level field, on
  RHBK v26 — headless `openshell` login uses the Device Authorization
  Grant (RFC 8628) and fails without it (S1 §4). The client stays public
  in both flag states, so the device token poll needs no client secret
  and no `OPENSHELL_OIDC_CLIENT_SECRET` export.
- **Audience mapper** (load-bearing for the CLI): add a dedicated
  audience-mapper (Client scopes → dedicated scope → Mappers) putting
  `agents-jukebox-gateway` into the access token's `aud`. The device
  flow has no audience request parameter, so without the mapper the
  first login mints `aud: "account"` and the gateway rejects
  `invalid token: InvalidAudience` (S1 §4). Nothing consumes the
  console's access token, so this mapper is not copied to the web
  client.
- **Groups mapper** (both clients): add a group-membership mapper
  writing the top-level claim `groups` with Full group path **ON** and
  **Add to ID token** ON (the console's OIDC relying party reads
  `groups` off the verified ID token, never the access token), so tokens
  carry `groups: ["/agents-jukebox-users"]` — the group→role path below
  consumes those full paths (S1 §6, amended by #196). The admin group is
  `/agents-jukebox-admins` (`AUTH_ADMIN_GROUP` default, a full path — the
  backend refuses to start on a bare name) and membership is an exact
  `groups.includes(...)`, never a suffix match. The dev-install realm
  template (`infra/dev-install/keycloak/`) sets both `full.path` and the
  companion `full.group.path` mapper keys to the string `"true"`,
  because `_realm_reconcile_mapper` merges the template over the live
  mapper and never prunes: a key omitted from the template would stay
  absent on fresh realms but present on converged ones. The web client
  carries a byte-identical mapper; the requirement applies to whichever
  console client is in use. **Observed live 2026-11-28 (#282, gateway
  0.1.10):** an upgraded dev realm still carried `full.path=false` on
  the console client — every admin route answered `403 forbidden` with
  nothing pointing at the mapper — until `install.sh realm` ran again
  and converged it (fresh login → `roles:["admin"]`). A fresh realm gets
  the template's `true`; an upgraded one is correct only after a
  `realm` re-run. **Threat note:** with full paths on, a delegated
  manager of `/teamX` can create `/teamX/agents-jukebox-admins`, but
  that path matches neither the configured admin group nor any share to
  `/agents-jukebox-admins` — the spoofing route that leaf names allowed
  is closed. **This mapper is distinct from the gateway client's own
  mapper setup above and must be checked independently**: creating the
  claim WITHOUT "Add to ID token" (e.g. the access-token-only form some
  kcadm recipes default to) leaves the console's ID token with no
  `groups` claim at all — the backend then logs `id token carries no
  groups claim — check the console client groups mapper "Add to ID
  token" and "Full group path"` (claim name only, never a value) and
  silently grants every user zero roles, including members of
  `/agents-jukebox-admins`. A realm left with Full group path **off**
  instead logs `id token groups carry short names — enable "Full group
  path" on the console client groups mapper` (a count only) at every
  login, and no user matches the admin group or a full-path group share
  until the realm is reconciled and the user signs in again. If the
  console ever shows "admin detection not working" with no other error,
  check this setting first.

#### Console web client `agents-jukebox-console-web`

- **Client type**: confidential — *Client authentication* on
  (`client-secret`); the backend sends `client_secret_basic`, with both
  halves form-encoded before base64 (RFC 6749 §2.3.1), unit-covered for
  reserved characters (`apps/backend/src/__tests__/auth-oidc.test.ts:118-139`).
  The console uses this client when `CONSOLE_CLIENT_CONFIDENTIAL=true`.
- **Secret ownership**: Keycloak generates the secret; it is never chosen
  by the recipe. `realm` **reads it back**
  (`GET /clients/{id}/client-secret`) into Secret
  `agents-jukebox-console-client` key `client-secret`, rotating once
  with `POST` if that value is empty. It never writes a secret into
  Keycloak: a `PUT` on that endpoint answers 404 on RHBK, and the
  `secret` field of the client representation is ignored
  (`docs/project/lessons.md`). The mount path and the hand-run snippet
  are in `deployment.md` § Console login.
- **Flows**: standard flow on; implicit flow, direct access grants and
  service accounts off; **no device-grant attribute** (the CLI stays on
  the public client).
- **PKCE**: the backend sends `code_challenge`/`code_challenge_method=S256`
  for both clients; a confidential client does not require the setting,
  so no explicit challenge-method attribute is added.
- **Groups mapper**: identical `agents-jukebox-groups` mapper (full paths
  on, ID-token claim on); the requirement above applies because this
  client supplies the flag-on console's ID token.
- **No audience mapper**: nothing consumes the web client's access token.

#### Redirect/post-logout URIs and web origins

Both console clients carry these rows — the public one for the flag-off
console and the CLI, the web one for the flag-on console:

| Where the console runs | Valid redirect URIs | Valid post logout redirect URIs | Web origins |
|---|---|---|---|
| Release in namespace `<ns>` | `https://agents-jukebox-<ns>.<apps-domain>/api/auth/callback` | `https://agents-jukebox-<ns>.<apps-domain>/` | `https://agents-jukebox-<ns>.<apps-domain>` |
| Local dev (`CONTRIBUTING.md`) | `http://localhost:5173/api/auth/callback` | `http://localhost:5173/` | `http://localhost:5173` |
| `openshell` CLI browser flow (optional) | `http://127.0.0.1:*`, `http://localhost:*` | — | — |

Host = `<route.name>-<namespace>.<apps-domain>` (`route.name` default
`agents-jukebox`; edge termination, `spec.host` omitted). Each console
client serves every namespace — add a row's entries per install (the
`realm` step's reconcile unions them in, never prunes an existing
install's rows — see `install.sh` § `realm`). Web origin is defensive,
not load-bearing for the current flow: the authorization request is a
top-level browser redirect and the code exchange happens server-to-server
from the backend, so Keycloak's Web Origins CORS check (which only gates
direct browser XHR to Keycloak, e.g. a JS adapter's silent-SSO iframe or
a userinfo call) never runs against this design today. Set it anyway so
a future direct browser call to Keycloak from the console origin isn't
blocked by a missing entry. The CLI row applies to the public client
only and needs no redirect URI for the headless Device Authorization
Grant (`OPENSHELL_NO_BROWSER=1`, the working CLI path); the localhost
wildcard also covers local dev and is dev-realm only — not executed on
the dev realm, recorded so the gap is documented.

### Logout

User menu → Log out → the backend's `POST /api/auth/logout` clears
`aj_session` and returns the IdP's end-session URL with
`post_logout_redirect_uri` = the console origin followed by `/`
(`${publicUrl}/`, exactly matching the client's registered entry; no
`id_token_hint`, since the console keeps no ID token) → Keycloak ≥18
(RHBK 26) shows its
"Do you want to log out?" confirmation page, then redirects back. Passing
`id_token_hint` would require keeping the ID token server-side, which
ADR-011's stateless session rules out
(`docs/architecture/adrs/ADR-011-users-ownership-sharing-admin.md:75-90`);
the confirmation click is the accepted cost. A post-logout URI missing
from the client's Valid post logout redirect URIs makes Keycloak show
"Invalid redirect uri" instead.

### Gateway client `agents-jukebox-gateway`

- **Confidential service-account client** — enable Service accounts,
  flows = `client_credentials` only.
- **Its OWN audience mapper is required (observed live, 2026-10-21)**:
  a service-account token minted for a client with NO mappers carries
  only Keycloak's default `aud: "account"` — the gateway rejects it
  `[auth] invalid token: InvalidAudience` (rpc status 16). Add an
  audience mapper ON THE GATEWAY CLIENT (Client scopes → dedicated
  scope → Mappers → oidc-audience-mapper, access-token claim,
  included client audience = `agents-jukebox-gateway`; named
  `agents-jukebox-gateway-self-audience` on the dev realm), then
  RESTART the console pod (Deployment `<release>-console` since #72) —
  the SDK's `clientCredentials` provider
  caches the minted token, so the old pod keeps replaying the bad
  token within its TTL.
- Its **name is the gateway's `oidc.audience`**: with the self-audience
  mapper above, tokens minted for it carry `aud` including
  `agents-jukebox-gateway`, and the gateway only checks that its
  configured audience is present. Keycloak's default `account` audience
  rides along on every token and is harmless (S1 §2, verified
  accepted). The S1 §2 record `aud: ["agents-jukebox-gateway",
  "account"]` came from the CONSOLE client's mapper — service-account
  tokens never ride the console client's scopes.
- Its **client-id + client-secret seed the `agents-jukebox-oidc`
  Secret**, created **per install namespace**
  (`deployment.md` § Install order step 5, keys `client-id` +
  `client-secret`) and consumed by the backend's mounted-Secret
  credential (invariants 3/6: no secret value lives in this repo, the
  chart, or any env value).

### Delegated API clients (#364, M25)

A trusted service may call the console's delegated bearer routes on a
signed-in user's behalf ([`api.md`](api.md#authentication); spike S20).
The realm template carries the three objects and `install.sh realm`
reconciles them:

| Object | Kind | Configuration |
|---|---|---|
| `record-store-artie` | confidential client | standard flow + PKCE S256; client attribute `standard.token.exchange.enabled=true`; the same full-path `agents-jukebox-groups` mapper as the console; `agents-jukebox-api-audience` as an OPTIONAL client scope |
| `agents-jukebox-api` | confidential client, audience name only | every flow off, no service account |
| `agents-jukebox-api-audience` | client scope | `oidc-audience-mapper` adding `agents-jukebox-api` to access tokens; `include.in.token.scope=true` |

The exchange is standard token exchange V2 (RFC 8693) — a DEFAULT feature
on RHBK 26.4, no preview flag. The caller POSTs the user's access token as
`subject_token` with `audience=agents-jukebox-api` and
`scope=agents-jukebox-api-audience`, authenticating as its confidential
client. The issued token carries `aud="agents-jukebox-api"` (a bare string
for a single audience), `azp` = the caller, the user's `sub` and full-path
`groups`, and the realm's `accessTokenLifespan` (900 s — the exchange does
not shorten it). The audience mapper must live on the optional client
scope, which the exchange requires by name: an audience mapper on the
login client would put the Jukebox audience on every login token, the
degraded fallback S20 §7 records and #364 refuses (the token's extra
`account` audience fails the exact-audience check).

`infra/dev-install/lib/keycloak.sh` reconciles the scope and its mappers by
name (`_realm_reconcile_client_scope`,
`_realm_reconcile_client_scope_mapper` — the client-scope twin of the
client reconcile, S20 §8) **before** the clients, and then attaches each
template client's `optionalClientScopes` through Keycloak's dedicated
`PUT /clients/{id}/optional-client-scopes/{scopeId}` endpoint
(`_realm_attach_optional_client_scopes`) — for a NEW client and an
EXISTING one alike. A fresh client is POSTed with **no** scope name
arrays: Keycloak 26.4 treats them as the complete set and would drop the
realm's inherited `basic`/`roles` scopes; on update it ignores them. The
attach is additive only — it never removes a scope the client already
carries. Like the client mappers, a re-run never prunes an admin-added
scope mapper.

The console accepts such a token only with both
`console.auth.delegatedAudience` and `console.auth.delegatedClients` set
(`deployment.md` § Console login). The allow-list names the approved `azp`
values; adding a client is a deliberate configuration change, and the route
list is a reviewed code change ([`api.md`](api.md#authentication)).

## Issuer and JWKS

Issuer = `https://<RHBK route host>/realms/agents-jukebox`
(`oc -n keycloak get routes`). It must be reachable from browsers
**and** from inside the cluster (the console pod fetches discovery,
token and JWKS); the discovery document's `issuer` must match
`console.auth.issuer` exactly.

The spike S1 cluster's example (`https://sso.apps.cluster-bhdmn.dyn.redhatworkshops.io`):

- **Issuer / discovery URL**:
  `https://sso.apps.cluster-bhdmn.dyn.redhatworkshops.io/realms/agents-jukebox`
  (the `/.well-known/openid-configuration` document hangs off it).
- **`jwks_uri` is same-origin HTTPS**:
  `…/realms/agents-jukebox/protocol/openid-connect/certs` — RS256
  `use: sig` signing key plus an `use: enc` key the gateway correctly
  skips (`Skipping encryption JWK (use: enc)`, S1 §1).
- **No private-CA config needed**: the route certificate is publicly
  trusted (Google Trust Services), so system trust suffices — do not
  set `server.oidc.caConfigMapName` on the gateway (S1 §1).

## Group-to-role mapping path

The tokens carry a top-level `groups` claim via the
`oidc-group-membership-mapper` with full group **paths** (`/devs`, not
`devs`, #196) — chosen over Keycloak's canonical
`realm_access.roles` path to match ADR-011's group-based model: the
console consumes paths directly, no role translation in between
(S1 §6). The gateway itself is in auth-only mode this phase (below)
and consumes no role claim at all.

- **Console**: `admin` = member of `AUTH_ADMIN_GROUP`
  (`/agents-jukebox-admins` default), an exact full-path match.
- **Gateway auth-only mode**: leave all three role keys empty
  (`roles_claim`, `admin_role`, `user_role` — ADR-011: gateway RBAC is
  not used for per-user isolation this phase) — see the enable command
  below.
- **Team mode (later)**: gateway RBAC mode with
  `gatewayConfig.openshell.gateway.oidc.roles_claim=groups` and
  `admin_role` / `user_role` set from **full group paths**
  (`/agents-jukebox-admins` / `/agents-jukebox-users`); both must be
  set together, and the gateway's **own** client mapper must emit
  full paths too (Full group path on) — the template mapper above
  belongs to the console client, so a realms-first deploy that flips
  only the console mapper leaves the gateway's names short.

## Enabling the gateway's OIDC mode

The gateway's `oidc.{issuer,audience}` values live on the **OpenShell
chart** (`gatewayConfig.openshell.gateway.oidc.*`), not on the
agents-jukebox chart — the two charts are separate releases.

Gotcha (S1 §7): the chart's TOML serializer **omits empty-string
values**. Leaving the role keys empty in values.yaml drops the keys
from the rendered `[openshell.gateway.oidc]` block entirely, and the
gateway binary applies its compiled defaults
(`roles_claim=realm_access.roles`, `user_role=openshell-user`,
`admin_role=openshell-admin`) — workspace operations then fail with
`role 'openshell-user' required` despite "auth-only" configuration.
The enable must pass **explicit `--set-string` empties**:

```sh
helm get values -n "$NS" openshell -o yaml > /tmp/openshell-values.yaml

helm upgrade openshell \
  oci://quay.io/ai-openshell/charts/openshell \
  --version 0.1.10 \
  --namespace "$NS" \
  --reset-values \
  -f /tmp/openshell-values.yaml \
  --set "gatewayConfig.openshell\.gateway\.oidc.issuer=$ISSUER" \
  --set 'gatewayConfig.openshell\.gateway\.oidc.audience=agents-jukebox-gateway' \
  --set-string 'gatewayConfig.openshell\.gateway\.oidc.roles_claim=' \
  --set-string 'gatewayConfig.openshell\.gateway\.oidc.admin_role=' \
  --set-string 'gatewayConfig.openshell\.gateway\.oidc.user_role='
oc -n "$NS" rollout status statefulset/openshell --timeout=5m
oc -n "$NS" logs statefulset/openshell | grep 'OIDC authentication enabled'
```

`$NS`/`$ISSUER` are `deployment.md` § Install order step 0. The issuer
is in **double** quotes so `$ISSUER` expands while the `\.` escapes
survive. The chart's `checksum/gateway-config` annotation rolls the
gateway pod when `gatewayConfig` changes. The dev `openshell` release
was enabled this way on 2026-10-20 (#52). Re-verified on chart 0.1.10
(2026-11-28, #265): the escaped `--set` form renders the same
`[openshell.gateway.oidc]` block as the values-file form (offline
`helm template`, preflight disabled).

- `--set server.tls.clientCaSecretName=""` from the OpenShell docs
  example is unnecessary here: the chart default already leaves the
  client-CA empty, and OIDC callers skip client certs (S1 §7). Keep it
  only when a client CA was configured at install.
- **Preflight**: run `helm get values -n "$NS" openshell` on the
  live release first (confirm the live chart version before relying on
  `--version 0.1.10`), and write it to the file the recipe's `-f` consumes
  (`/tmp/openshell-values.yaml`); `--reset-values -f` is used so a key the
  upstream chart has added since the release gets its default instead of
  being silently dropped.

## Operational gotchas

- **A bad issuer crashes the gateway at boot** (discovery 404 → the
  StatefulSet pod wedges in CrashLoopBackOff). Recovery: force-delete
  the failed pod (`oc delete pod --force`) BEFORE `helm rollback` —
  the rollback does not take while the wedged pod holds the slot (S1
  §7).
- **Checklist order**: realm, the client scopes (before their clients),
  all five clients, mappers, both groups,
  device-grant attribute, verify an `openshell` CLI login against this
  realm (both flows if used, since PKCE enforcement is unverified for
  either — § Console clients) before setting the console client's PKCE
  Code Challenge Method = `S256`, then the console origin's
  redirect/post-logout URIs, the `agents-jukebox-oidc` Secret in the
  namespace — then the enable (the enable is the last step). Or run
  `infra/dev-install/install.sh realm` (#118), which reconciles the
  realm, the client scopes, all five clients, their mappers and both
  groups in one step
  instead of walking the UI — the PKCE Code Challenge Method setting
  above is not part of that reconcile and still needs the UI step.
- The revert path (disable OIDC, export the previous values, delete
  the clients/realm) is recorded in spike S1 §8; execute it only to
  undo an enable.

## References

- [Spike S1 — OIDC source](../project/spikes/S1-oidc-source.md) —
  primary source; every fact above is verified go there
- [ADR-007 — OIDC source: Keycloak](adrs/ADR-007-oidc-source-keycloak.md) —
  the decision this guide documents
- [ADR-011 — users, ownership, sharing, admin group](adrs/ADR-011-users-ownership-sharing-admin.md) —
  the group model the `groups` claim serves
- [Architecture overview — Deployment topology](overview.md) — where
  the gateway and its OIDC mode sit in the deployment
- OpenShell access-control docs
  ([docs.nvidia.com/openshell](https://docs.nvidia.com/openshell)) —
  gateway OIDC mode + RBAC values
- Red Hat Build of Keycloak operator docs
  ([access.redhat.com](https://access.redhat.com/documentation/en-us/red_hat_build_of_keycloak)) —
  client/mapper configuration UI paths
