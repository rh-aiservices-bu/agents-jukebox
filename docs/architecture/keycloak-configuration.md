# Keycloak (RHBK) configuration — the `agents-jukebox` realm

Platform-side configuration for the Keycloak instance that issues the
browser session and the gateway's OIDC credentials. Keycloak is a
platform-side component ([ADR-007](ADR-007-oidc-source-keycloak.md)):
the realm and clients below are created on the existing Red Hat Build of
Keycloak instance — never deployed, templated or managed by this repo
(no Keycloak CR/Deployment YAML lives here). Every fact is verified go
on a throwaway realm in [spike S1](../project/spikes/S1-oidc-source.md);
the realm and clients below are created fresh (the spike's throwaway
realm was deleted on revert).

Consumers: the console (public PKCE login) and the OpenShell gateway
(oidc auth mode, [ADR-007](ADR-007-oidc-source-keycloak.md)).

## Realm `agents-jukebox`

Create the realm on the existing RHBK instance (admin console:
Manage realms → Create realm) and set the token lifetimes + TLS
requirement:

| Setting | Value | Why |
|---|---|---|
| Realm name | `agents-jukebox` | the issuer URL embeds it; the gateway's `oidc.issuer` points here |
| Access token lifespan | `900` seconds | verified `exp − iat` in spike S1 §1; short-lived access + refresh flow |
| Refresh token max reuse / SSO session idle | refresh tokens last **1800 s** | settled by spike S1 §2 — do not invent other values |
| SSL Required | `external` | external HTTPS via the RHBK route; internal calls stay plain |

The realm is created fresh — the spike's throwaway realm was deleted on
revert (S1 §8), nothing carries over.

## Clients

Two clients, one per consumer:

| Client | Kind | Flows | Notes |
| --- | --- | --- | --- |
| `agents-jukebox-console` | public (PKCE, no secret) | authorization-code + PKCE (S256), device grant | audience mapper adds `agents-jukebox-gateway` to access tokens; groups mapper adds `groups` |
| `agents-jukebox-gateway` | confidential, service account | `client_credentials` | resource-server client whose name is the gateway's `oidc.audience`; its OWN audience mapper is required (see below) |

### Console client `agents-jukebox-console`

- **Public client, no secret** — the browser SPA is a public PKCE
  client; S256 is the enforced default for public clients on modern
  RHBK and needs no extra configuration (S1 §5).
- **Device grant**: add the client attribute
  `oauth2.device.authorization.grant.enabled = true`. It is an
  *attribute* (Client details → Advanced), not a top-level field, on
  RHBK v26 — headless `openshell` login uses the Device Authorization
  Grant (RFC 8628) and fails without it (S1 §4).
- **Audience mapper** (load-bearing): add a dedicated
  audience-mapper (Client scopes → dedicated scope → Mappers) putting
  `agents-jukebox-gateway` into the access token's `aud`. The device
  flow has no audience request parameter, so without the mapper the
  first login mints `aud: "account"` and the gateway rejects
  `invalid token: InvalidAudience` (S1 §4).
- **Groups mapper**: add a group-membership mapper writing the
  top-level claim `groups` with Full group path **off** and
  **Add to ID token** ON (issue #74: the console's OIDC relying party
  reads `groups` off the verified ID token, never the access token),
  so tokens carry `groups: ["agents-jukebox-users"]` — the group→role
  path below consumes group names (S1 §6). The admin group is
  `agents-jukebox-admins` (`AUTH_ADMIN_GROUP` default, issue #74) —
  membership grants the console's `admin` role. **This mapper is
  distinct from the gateway client's own mapper setup above and must
  be checked independently**: creating the claim WITHOUT "Add to ID
  token" (e.g. the access-token-only form some kcadm recipes default
  to) leaves the console's ID token with no `groups` claim at all —
  the backend then logs `id token carries no groups claim — check the
  console client groups mapper "Add to ID token"` (claim name only,
  never a value) and silently grants every user zero roles, including
  members of `agents-jukebox-admins`. If the console ever shows "admin
  detection not working" with no other error, check this setting
  first.
- **Redirect URI**: Valid redirect URIs =
  `https://<route-host>/api/auth/callback` — the console Route
  auto-assigns the host `<route-name>-<namespace>.<apps-domain>` from
  the pinned route name `agents-jukebox` (edge termination,
  `spec.host` omitted; M5 wave-1 Route template, decision 6 of the
  M5 plan). Substitute the dev-cluster actual namespace + apps domain
  at enable time.
- **Post-logout redirect URI**: `https://<route-host>/` — the
  console's `POST /api/auth/logout` (issue #74) returns the IdP's
  end-session URL with this as `post_logout_redirect_uri`; it must be
  in the client's Valid post-logout redirect URIs or Keycloak rejects
  the redirect.
- **Web origin**: `https://<route-host>` — defensive, not load-bearing
  for the current flow (issue #74): the authorization request is a
  top-level browser redirect and the code exchange happens
  server-to-server from the backend, so Keycloak's Web Origins CORS
  check (which only gates direct browser XHR to Keycloak, e.g. a JS
  adapter's silent-SSO iframe or a userinfo call) never runs against
  this design today. Set it anyway so a future direct browser call to
  Keycloak from the console origin isn't blocked by a missing entry.
- **CLI browser flow needs localhost redirect URIs (observed live,
  2026-10-21)**: `openshell gateway add` opens Keycloak's
  authorization-code + PKCE flow with an EPHEMERAL localhost callback
  (`http://127.0.0.1:<random>/callback`) — with only the Route callback
  in Valid Redirect URIs, Keycloak rejects `Invalid parameter:
  redirect_uri`. Add `http://127.0.0.1:*` + `http://localhost:*` to the
  console client's Valid Redirect URIs for the browser flow (optional —
  the headless Device Authorization Grant, `OPENSHELL_NO_BROWSER=1`,
  needs no redirect URI and is the working CLI path). Not executed on
  the dev realm; recorded so the gap is documented.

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
  Secret** on the cluster (keys `client-id` + `client-secret`) — the
  Secret is created platform-side per the wave-2 checklist and
  consumed by the backend's mounted-Secret credential (invariants 3/6:
  no secret value lives in this repo, the chart, or any env value).

## Issuer and JWKS

With the RHBK route `https://sso.apps.cluster-bhdmn.dyn.redhatworkshops.io`
(the dev-cluster route from spike S1; pattern: `<RHBK route>/realms/<realm>`):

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
`oidc-group-membership-mapper` (group **names**, not full paths) —
chosen over Keycloak's canonical `realm_access.roles` path to match
ADR-005's group-based model: the gateway consumes group names
directly, no role translation in between (S1 §6).

- **Auth-only mode (M5 wave 2)**: leave all three role keys empty
  (`roles_claim`, `admin_role`, `user_role`) — see the enable command
  below.
- **Team mode (later)**: gateway RBAC mode with
  `gatewayConfig.openshell.gateway.oidc.roles_claim=groups` and
  `admin_role` / `user_role` set from group names (e.g.
  `agents-jukebox-admins` / `agents-jukebox-users`); both must be set
  together.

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

```shell
helm upgrade openshell \
  oci://ghcr.io/nvidia/openshell/helm-chart \
  --version 0.1.3 \
  --namespace openshell \
  --reuse-values \
  --set 'gatewayConfig.openshell\.gateway\.oidc.issuer=https://sso.apps.cluster-bhdmn.dyn.redhatworkshops.io/realms/agents-jukebox' \
  --set 'gatewayConfig.openshell\.gateway\.oidc.audience=agents-jukebox-gateway' \
  --set-string 'gatewayConfig.openshell\.gateway\.oidc.roles_claim=' \
  --set-string 'gatewayConfig.openshell\.gateway\.oidc.admin_role=' \
  --set-string 'gatewayConfig.openshell\.gateway\.oidc.user_role='
```

- `--set server.tls.clientCaSecretName=""` from the OpenShell docs
  example is unnecessary here: the chart default already leaves the
  client-CA empty, and OIDC callers skip client certs (S1 §7). Keep it
  only when a client CA was configured at install.
- **Preflight**: run `helm get values -n openshell openshell` on the
  live release first (confirm the live chart version before relying on
  `--version 0.1.3` and `--reuse-values`).

## Operational gotchas

- **A bad issuer crashes the gateway at boot** (discovery 404 → the
  StatefulSet pod wedges in CrashLoopBackOff). Recovery: force-delete
  the failed pod (`oc delete pod --force`) BEFORE `helm rollback` —
  the rollback does not take while the wedged pod holds the slot (S1
  §7).
- **Checklist order**: create the realm, both clients, both mappers, the
  device-grant attribute and the `agents-jukebox-oidc` Secret
  platform-side BEFORE the enable — the enable is the last step (M5
  wave-2 precondition).
- The revert path (disable OIDC, export the previous values, delete
  the clients/realm) is recorded in spike S1 §8; execute it only to
  undo an enable.

## References

- [Spike S1 — OIDC source](../project/spikes/S1-oidc-source.md) —
  primary source; every fact above is verified go there
- [ADR-007 — OIDC source: Keycloak](ADR-007-oidc-source-keycloak.md) —
  the decision this guide documents
- [ADR-005 — single-user v1, five harnesses](ADR-005-single-user-five-harnesses-stack.md) —
  the group-based model the `groups` claim serves; team mode later
- [Architecture overview — Deployment topology](overview.md) — where
  the gateway and its OIDC mode sit in the deployment
- OpenShell access-control docs
  ([docs.nvidia.com/openshell](https://docs.nvidia.com/openshell)) —
  gateway OIDC mode + RBAC values
- Red Hat Build of Keycloak operator docs
  ([access.redhat.com](https://access.redhat.com/documentation/en-us/red_hat_build_of_keycloak)) —
  client/mapper configuration UI paths
