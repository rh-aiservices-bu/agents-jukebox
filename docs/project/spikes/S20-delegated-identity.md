# S20 — Delegated identity: exchanging a user's Keycloak token for a Jukebox audience

Status: run (2026-12-04) — standard token exchange works on the dev
Keycloak (RHBK 26.4.18) with no preview feature: a confidential client
exchanges a user's access token for a token whose only audience is
`agents-jukebox-api`, with the same `sub` and full-path `groups`, and the
console's `jose` verification accepts it. The fallback (an audience mapper
on the login client) also works, but every login token then is a Jukebox
credential and `azp` is the only distinguishing claim.

## Question

Can Artie's backend — a confidential client that has obtained a signed-in
user's Keycloak access token — exchange that token at the token endpoint
(RFC 8693, Keycloak's standard token exchange V2) for an access token whose
audience is the Jukebox API, and can the Jukebox console then accept the
result as a bearer token for that user? Concretely:

1. **Version and feature state.** Which Keycloak build does the dev install
   run, and is standard token exchange (`token-exchange-standard:v2`)
   enabled without a preview feature?
2. **The exchange.** Does a `grant_type=urn:ietf:params:oauth:grant-type:
   token-exchange` request authenticated as Artie's client, with the user's
   access token as `subject_token` and `audience=agents-jukebox-api`,
   return a token? What are its `iss`, `sub`, `aud`, `azp`, `groups`,
   `exp - iat` and `scope`?
3. **Verification the backend does.** Does the issued token verify against
   the realm JWKS with `jose` (`createRemoteJWKSet` + `jwtVerify`) under the
   issuer and audience checks, exactly as `apps/backend/src/auth/oidc.ts`
   verifies tokens? Is `sub` the same Keycloak user id the console stores
   in its `users` table, and are `groups` full paths (`/agents-jukebox-
   users`), as #196 requires?
4. **Refusals.** Which error does Keycloak return when the requester is a
   public client, when the requested audience is not available to the
   requester, when the subject token's `aud` does not contain the
   requester, and when the subject token has expired?
5. **Fallback.** If an audience mapper is put on Artie's login client (so
   the user's own access token already carries `agents-jukebox-api`), what
   does the token look like, and what does the console lose compared with a
   delegated exchange — can it tell a delegated call from a direct one at
   all, beyond `azp`?
6. **Realm representation.** What is the exact realm change, as a JSON diff
   against `infra/dev-install/keycloak/realm-agents-jukebox.json`, for the
   option the record recommends?

## Assumption it gates

Item 25.1 (#364) designs a bearer path into the console API for Artie:
Artie authenticates the user and calls Jukebox on that user's behalf. The
whole shape of that path rests on what Keycloak can mint:

- If **standard token exchange works**, #364 can require it: the console
  receives a token minted by an exchange, scoped to the Jukebox audience,
  with the user's `sub` and groups, and the exchange itself (not a mapper
  on a login client) is the point where Artie's authority to act is
  checked. The measurement does **not** show a shorter lifetime: the
  exchanged token lives for the realm-wide `accessTokenLifespan` (900 s
  here, the same as the login token it came from), and the only narrowing
  observed is the audience (`aud` filtered to `agents-jukebox-api`; §4 and
  §7), not a per-exchange lifetime or scope reduction. #364 must not
  assume a shorter-than-realm lifetime.
- If it **does not work**, #364 must accept the fallback: the token the
  user received when logging in to Artie already carries the Jukebox
  audience, so every such login token is a Jukebox credential. The console
  can then distinguish a delegated call from a direct one only by `azp`,
  and there is no server-side exchange event gating the use.

The verdict also becomes the requirement any future client (Artie, a
Record Store page, the reference client of 25.7/#370) must meet, and it
fixes the claim names the console's bearer path may rely on.

## Method

**Environment.** Dev cluster (`aj-dev`), the live Keycloak at
`https://sso.apps.cluster-98hl9.dyn.redhatworkshops.io`, admin REST API
with the one-shot admin token from Secret `keycloak-initial-admin` (ns
`keycloak`) read by pipe, never printed or put in argv (the
`infra/dev-install/lib/keycloak.sh` pattern). The live `agents-jukebox`
realm is not touched (ADR-014): the realm template
`infra/dev-install/keycloak/realm-agents-jukebox.json` is imported under
the scratch name `agents-jukebox-s20` (`POST /admin/realms`), which gives
the same realm settings, the three template clients and the two template
groups. Every cluster-mutating command runs under
`flock -w 1800 /workspace/logs/cluster.lock`; token exchanges and reads do
not. Scratch scripts live in `/workspace/logs/m22-s20/` (gitignored, never
committed); no token, secret, password or cookie is written to the record,
and decoded claims are shown with `sub` shortened and the signature
removed.

1. **Version and features.** `GET /admin/serverinfo` for
   `systemInfo.version` and the `features` list; `GET /realms/<realm>/
   .well-known/openid-configuration` for the issuer and token endpoint;
   confirm whether `TOKEN_EXCHANGE` (preview) or `TOKEN_EXCHANGE_STANDARD_
   V2` (default) is the enabled one and which `oauth2-token-exchange`
   provider is registered.
2. **Scratch realm.** Build the import body with `jq` from the template
   (`{realm: "agents-jukebox-s20", enabled: true} * template.realm +
   clients + groups`) and `POST` it. Verify the realm's issuer and its
   clients/groups through the admin API.
3. **Test user.** Create `s20-user` in the scratch realm with
   `firstName`/`lastName`/`emailVerified`/`requiredActions: []` as
   `keycloak.sh` does (otherwise Keycloak forces the update-account
   action), add it to `agents-jukebox-users` (so the group path is
   `/agents-jukebox-users`), and set its password from
   `/workspace/logs/credentials/dev-install/aj-dev-test-user.password`
   read with `--rawfile` (never in argv).
4. **Clients.** In the scratch realm:
   - `record-store-artie` — confidential, authorization code + PKCE S256,
     client secret generated by Keycloak and held only in a process
     variable; client attribute `standard.token.exchange.enabled=true`;
     the same full-path `groups` mapper the console client carries; no
     direct grants, no service account.
   - `agents-jukebox-api` — confidential, all browser and grant flows off;
     it exists as the audience name only.
   - A client scope `agents-jukebox-api-audience` with an
     `oidc-audience-mapper` adding `agents-jukebox-api` to access tokens,
     assigned to `record-store-artie` as an **optional** scope, so it
     applies to the exchanged token when requested with `scope=` and not
     to the login token.
5. **Subject token, authorization code flow.** The scripted flow mirrors
   the console's own: authorization request with `client_id=record-store-
   artie`, `redirect_uri=http://localhost:8765/callback`, `response_type=
   code`, PKCE S256, `scope=openid profile email`; POST the login form with
   a cookie jar; stop at the redirect to the loopback URI and take `code`;
   POST the token endpoint with `grant_type=authorization_code`, the
   `code_verifier` and Basic client authentication. Record the flow used
   and the login token's `azp`, `aud` and `sub`.
6. **The exchange.** `POST /realms/agents-jukebox-s20/protocol/openid-
   connect/token` with `grant_type=urn:ietf:params:oauth:grant-type:
   token-exchange`, `subject_token=<login access token>`,
   `subject_token_type=urn:ietf:params:oauth:token-type:access_token`,
   `requested_token_type=urn:ietf:params:oauth:token-type:access_token`,
   `audience=agents-jukebox-api`,
   `scope=agents-jukebox-api-audience`, authenticated as
   `record-store-artie` with HTTP Basic. Record the HTTP status and the
   response fields (`access_token` redacted, `expires_in`, `token_type`,
   `issued_token_type`, `scope`, `refresh_expires_in`), then decode the
   access token payload (header and payload only, signature dropped) and
   list `iss`, `sub`, `aud`, `azp`, `groups`, `scope`, `exp - iat`.
7. **JWKS verification.** A Node script using `jose` from the workspace's
   `node_modules` (the library `oidc.ts` uses): discover the scratch
   realm's `jwks_uri`, `createRemoteJWKSet`, then `jwtVerify` with
   `issuer=<scratch issuer>`, `audience="agents-jukebox-api"`,
   `algorithms: ["RS256"]`. Record that issuer and audience checks pass
   and that `sub` equals the scratch realm user id read from the admin
   API.
8. **Refusals.**
   - *Public requester*: the template's public `agents-jukebox-console`
     client sends the exchange request.
   - *Wrong audience*: `audience=agents-jukebox-gateway` (a client that
     exists and is enabled but is not available to Artie's scopes).
   - *Subject token without the requester in `aud`*: a user token obtained
     by a different client (the public console client), exchanged by
     Artie. The console client's token carries
     `agents-jukebox-gateway`/`account`, not `record-store-artie`.
   - *Expired subject token*: set the scratch realm's
     `accessTokenLifespan` to 5 s, obtain a login token, wait out the
     lifetime, exchange it, then restore 900 s.
   Each refusal is recorded as HTTP status plus Keycloak's `error` and
   `error_description`.
9. **Fallback.** In the scratch realm, give Artie's login client an
   audience mapper that is active on the login token (the same mapper in
   its default scopes, i.e. directly on the client), obtain a fresh login
   token with no exchange, and record the same claims. Compare with the
   exchanged token and state what the console can and cannot distinguish
   (the `azp` limit) and what it loses (no exchange gate, full login
   lifetime and the login token's other audiences).
10. **Realm diff.** Render the recommended realm change as a unified diff
    against `infra/dev-install/keycloak/realm-agents-jukebox.json`, verify
    it applies to a copy of that file (`git apply --check`), and verify the
    result parses with `jq` and contains the expected client, scope and
    assignment.

## Success criteria

- The version and feature row states the running build, whether
  `TOKEN_EXCHANGE_STANDARD_V2` is enabled by default, and whether any
  preview feature had to be turned on.
- The exchange returns HTTP 200; the decoded access token has
  `aud` containing `agents-jukebox-api` (and, after filtering, no other
  client the design does not want), `azp=record-store-artie`, `sub` equal
  to the test user's Keycloak id, `groups` as `["/agents-jukebox-users"]`,
  `iss` equal to the scratch realm issuer, and a positive, recorded
  `exp - iat`.
- `jwtVerify` against the realm JWKS passes with the issuer and audience
  checks, so the console's existing verification primitives accept the
  token.
- Each of the four refusals is an HTTP 4xx whose Keycloak `error`/
  `error_description` names the rule (public client, audience not
  available, requester not in the subject token's audience, token not
  active/expired).
- The fallback is recorded to the same depth, and the record states
  explicitly what the console loses: it can distinguish a delegated call
  from a direct one only by `azp`, and the fallback token is valid at
  Jukebox from login time without any exchange.
- The realm diff is included, applies cleanly to the current realm file,
  and the resulting JSON parses.
- No token, secret, password or cookie appears in the record; every claim
  is backed by the command and output next to it.

## Findings

**Date:** 2026-12-04 · **Keycloak:** RHBK `26.4.18.redhat-00001`, operator
CSV `rhbk-operator.v26.4.18-opr.2` · **Cluster:** the dev cluster, realm
`keycloak` · **Realm:** scratch `agents-jukebox-s20`, imported from the
template · **Requester client:** `record-store-artie` (confidential) ·
**User:** `s20-user`, group `/agents-jukebox-users` · **Flow:** authorization
code + PKCE S256.

**Verdict: go — standard token exchange V2 works on this build with no
preview feature and issues a token the console's existing `jose`
verification accepts (`aud=agents-jukebox-api`, `azp=record-store-artie`,
`sub` = the console `users.sub`, full-path `groups`, 900 s lifetime).**

### 1. Version and feature state

```bash
$ oc get csv -n keycloak
rhbk-operator.v26.4.18-opr.2   Red Hat build of Keycloak Operator   26.4.18-opr.2   rhbk-operator.v26.4.18-opr.1   Succeeded

$ curl -sSf -H @<(printf 'Authorization: Bearer %s\n' "$KC_TOKEN") \
    "$KC_URL/admin/serverinfo" | jq -r '.systemInfo.version'
26.4.18.redhat-00001

$ ... | jq -c '.features[] | select(.name|test("TOKEN_EXCHANGE")) | {name,type,enabled}'
{"name":"TOKEN_EXCHANGE","type":"PREVIEW","enabled":false}
{"name":"TOKEN_EXCHANGE_EXTERNAL_INTERNAL_V2","type":"EXPERIMENTAL","enabled":false}
{"name":"TOKEN_EXCHANGE_STANDARD_V2","type":"DEFAULT","enabled":true}

$ ... | jq '.providers["oauth2-token-exchange"]'
{"internal":true,"providers":{"standard":{"order":10}}}
```

Standard token exchange is a **DEFAULT** feature, enabled on the running
server; the preview `TOKEN_EXCHANGE` (V1) stays off. The registered
`oauth2-token-exchange` provider is `standard`. **No preview feature flag
was needed, and none was enabled.**

The realm issuer and token endpoint (scratch realm; the live realm's issuer
has the same shape with `agents-jukebox`):

```bash
$ curl -sS "$KC_URL/realms/agents-jukebox-s20/.well-known/openid-configuration" \
    | jq -c '{issuer, token_endpoint, jwks_uri}'
{"issuer":"https://sso.apps.cluster-98hl9.dyn.redhatworkshops.io/realms/agents-jukebox-s20",
 "token_endpoint":"https://sso.apps.cluster-98hl9.dyn.redhatworkshops.io/realms/agents-jukebox-s20/protocol/openid-connect/token",
 "jwks_uri":"https://sso.apps.cluster-98hl9.dyn.redhatworkshops.io/realms/agents-jukebox-s20/protocol/openid-connect/certs"}
```

### 2. Scratch realm import — the template's group shorthand is not importable

The import body was built from the template and posted to `/admin/realms`:

```bash
$ jq -c '(.realm as $r | {realm:"agents-jukebox-s20", enabled:true} + $r)
         + {clients:.clients, groups:(.groups|map({name:.}))}' \
    infra/dev-install/keycloak/realm-agents-jukebox.json > /tmp/s20-realm-import.json
$ curl -sS -o /tmp/body -w '%{http_code}' -X POST \
    -H @<(printf 'Authorization: Bearer %s\n' "$KC_TOKEN") \
    -H 'Content-Type: application/json' \
    "$KC_URL/admin/realms" --data-binary @/tmp/s20-realm-import.json
201
```

**Finding:** posting the template's `"groups": ["agents-jukebox-admins",
"agents-jukebox-users"]` verbatim (an array of strings) fails with HTTP
400 `{"errorMessage":"unable to read contents from stream"}`. The same body
with `groups: [{"name":"agents-jukebox-admins"}, {"name":"agents-jukebox-
users"}]` imports with 201 and creates both groups. The template's
bare-string group list is an install-script shorthand, not a
`RealmRepresentation` that the import endpoint accepts. This matters for
the realm diff below: it applies to the file, but a direct
`POST /admin/realms` of the file needs the group conversion; the install
recipe creates groups per resource anyway (`keycloak.sh`).

The resulting scratch realm carried the template realm settings
(`accessTokenLifespan: 900`, `sslRequired: external`), the three template
clients plus Keycloak's built-ins, and `/agents-jukebox-admins` +
`/agents-jukebox-users`. The test user and the two clients were created
through the admin API:

```bash
$ jq -n '{username:"s20-user", email:"s20-user@agents-jukebox.local",
         firstName:"s20-user", lastName:"dev-install", enabled:true,
         emailVerified:true, requiredActions:[]}' |
    kc_api POST '/users' --data-binary @-            # 201
$ kc_api PUT "/users/$UID/groups/$USERS_GROUP" --data-binary '{}'   # 204
$ jq -n --rawfile v "$PW_FILE" '{type:"password", value:$v, temporary:false}' |
    kc_api PUT "/users/$UID/reset-password" --data-binary @-        # 204
$ jq -n '{clientId:"record-store-artie", enabled:true,
         clientAuthenticatorType:"client-secret", publicClient:false,
         standardFlowEnabled:true, implicitFlowEnabled:false,
         directAccessGrantsEnabled:false, serviceAccountsEnabled:false,
         protocol:"openid-connect",
         redirectUris:["http://localhost:8765/callback"],
         attributes:{"standard.token.exchange.enabled":"true",
                     "pkce.code.challenge.method":"S256"}, ...}' |
    kc_api POST '/clients' --data-binary @-          # 201
$ ... agents-jukebox-api (all flows off) | kc_api POST '/clients'   # 201
```

(The run wrapped `curl` the way `lib/keycloak.sh` does — bearer token on a
process substitution, never argv — with `REALM` set to the scratch realm;
the calls above are the helper's `kc_api` form.) The admin API id
`3e1da0ce…` is the `sub` in every token below, which is the primary key of
the console's `users` table (`apps/backend/src/db/migrations/002-users.sql`:
`sub text PRIMARY KEY`). The full-value comparison, run against the same
scratch configuration (no console `users` row exists for `s20-user`: the
live console never saw this scratch-realm user), printed:

```bash
$ curl -sS -H @<(printf 'Authorization: Bearer %s\n' "$KC_TOKEN") \
    "$KC_URL/admin/realms/agents-jukebox-s20/users?username=s20-user&exact=true" \
    | jq -r '.[0].id'
3e1da0ce…                              # shortened here; full value kept in-process
$ python3 - <<'PY'                     # excerpt; token files never printed
print('sub_equals_admin_user_id=', exchanged['sub'] == admin_user_id)
PY
sub_equals_admin_user_id= True
```

The console's `users.sub` is written from the verified token's `sub`, so
this equality is the identity link #364 needs.

### 3. Subject token — authorization code + PKCE, as Artie would run it

Flow used: **authorization code with PKCE S256**, confidential client
`record-store-artie` authenticating the token request with HTTP Basic
(the user never types a password into Artie; the redirect target was a
loopback URI that the script did not run). The login token:

```text
azp=record-store-artie   aud="account"   sub=3e1da0ce…   exp - iat=900
groups=["/agents-jukebox-users"]   scope="openid email profile"
```

So the subject token's `aud` is only `account`: Artie is its holder
(`azp`) but not in its audience. That is allowed because a client may
exchange a token it obtained itself (Keycloak's documented exception);
the exchange of *another* client's token is refused (finding 6).

### 4. The exchange works

Request (redacted transcript; the run used a scratch Python helper, this is
the request it sent):

```http
POST /realms/agents-jukebox-s20/protocol/openid-connect/token
Authorization: Basic <record-store-artie:redacted>
Content-Type: application/x-www-form-urlencoded

grant_type=urn:ietf:params:oauth:grant-type:token-exchange
&subject_token=<redacted JWT>
&subject_token_type=urn:ietf:params:oauth:token-type:access_token
&requested_token_type=urn:ietf:params:oauth:token-type:access_token
&audience=agents-jukebox-api
&scope=agents-jukebox-api-audience
```

```json
HTTP/1.1 200
{"access_token":"<redacted>","expires_in":900,"refresh_expires_in":0,
 "token_type":"Bearer",
 "issued_token_type":"urn:ietf:params:oauth:token-type:access_token",
 "scope":"agents-jukebox-api-audience email profile","not-before-policy":0}
```

Decoded claims (header `{"alg":"RS256","typ":"JWT","kid":"qU4Y8J08…"}`;
signature removed):

| Claim | Value | Note |
| --- | --- | --- |
| `iss` | `https://sso.apps.cluster-98hl9.dyn.redhatworkshops.io/realms/agents-jukebox-s20` | the realm issuer |
| `sub` | `3e1da0ce…` | equals the Keycloak user id and `users.sub` |
| `aud` | `"agents-jukebox-api"` | **a JSON string when there is one audience**, not an array |
| `azp` | `record-store-artie` | the requester client |
| `groups` | `["/agents-jukebox-users"]` | full path, #196 shape |
| `iat` / `exp` | `1796391773` / `1796392673` | issued at, and 900 s later |
| `exp - iat` | 900 s | same as the realm `accessTokenLifespan` |
| `scope` | `agents-jukebox-api-audience email profile` | the optional scope was requested |
| `typ` | `Bearer` | |
| `acr` | `1` | |
| `sid` | `601af15b…` | the **same** session id as the login token: no new user session |
| `refresh_expires_in` | `0` | no refresh token is issued by default |

The `sid` equality was checked in full on the same configuration (both
decoded tokens printed the same shortened prefix, `601af15b…`, in the
original run and `8bf1d301…` in the repeat; full values compared
in-process):

```bash
$ python3 - <<'PY'                     # excerpt; token files never printed
print('subject_and_exchanged_sid_equal=', login['sid'] == exchanged['sid'])
PY
subject_and_exchanged_sid_equal= True
```

Two request details are load-bearing and were measured:

- **The requester switch.** Without the client attribute
  `standard.token.exchange.enabled=true`, the grant is refused before any
  other check: `400 invalid_request` — `Standard token exchange is not
  enabled for the requested client`.
- **The audience must be made available by a scope, and requested.**
  `audience=` only *filters* audiences; it does not add one. With the
  audience mapper on an optional client scope, an exchange that passes
  `audience=agents-jukebox-api` but omits
  `scope=agents-jukebox-api-audience` is refused:
  `400 invalid_request` — `Requested audience not available:
  agents-jukebox-api`. With both, `aud` is exactly `agents-jukebox-api`
  (the login token's `account` audience is filtered out).

### 5. Verification the backend does

A Node script using the same `jose` package as `apps/backend/src/auth/
oidc.ts` (`createRemoteJWKSet` + `jwtVerify`, discovery through
`/.well-known/openid-configuration`, same `issuer`/`audience`/`RS256`
checks — `oidc.ts` `getJwks` at :104 and `verifyIdToken` at :177):

```bash
$ node verify.mjs artie-exchanged.json "$ISSUER" agents-jukebox-api
{
  "verified": true,
  "alg": "RS256",
  "kid": "qU4Y8J084nCZM-vvuOTlhUVYpzt23bqYsI3r5irQM6I",
  "issuer_ok": true,
  "audience_ok": true,
  "sub": "3e1da0ce…",
  "azp": "record-store-artie",
  "aud": "agents-jukebox-api",
  "groups": ["/agents-jukebox-users"],
  "scope": "agents-jukebox-api-audience email profile",
  "exp_minus_iat": 900,
  "jwks_keys": 2
}
```

The realm JWKS has two keys — `RS256`/`use: sig` (the one used) and
`RSA-OAEP`/`use: enc` — and `jose` resolves the signing key from the set
without extra filtering. A verification with the wrong audience fails as
it should: `JWTClaimValidationFailed: unexpected "aud" claim value`. The
console's `verifyIdToken` is ID-token-specific (it also requires `nonce`
and `audience=cfg.clientId`); the bearer path of #364 uses the same
`createRemoteJWKSet`/`jwtVerify` primitives with `audience=agents-jukebox-
api`, no nonce, and then reads `sub`/`groups` exactly as `verifyIdToken`
does today.

### 6. Refusals

All four requested refusals were observed, plus two informative neighbours.
Each is an HTTP 4xx; the `error`/`error_description` pair names the rule.

| Case | Request | Status | `error` / `error_description` |
| --- | --- | --- | --- |
| Public requester, switch off | public `agents-jukebox-console`, no secret | 400 | `invalid_request` / `Standard token exchange is not enabled for the requested client` |
| Public requester, switch on | same client, attribute enabled in the scratch realm | 400 | `invalid_client` / `Public client is not allowed to exchange token` |
| Wrong audience | `record-store-artie`, `audience=agents-jukebox-gateway` | 400 | `invalid_request` / `Requested audience not available: agents-jukebox-gateway` |
| Nonexistent audience | `record-store-artie`, `audience=no-such-api` | 400 | `invalid_client` / `Audience not found` |
| Subject token without requester in `aud` | a user token issued to `agents-jukebox-console` (`aud: ["agents-jukebox-gateway","account"]`), exchanged by Artie | 403 | `access_denied` / `Client is not within the token audience` |
| Expired subject token | Artie token with 5 s lifespan, used 14 s later | 400 | `invalid_request` / `Invalid token` |

The invocations behind the rows (scratch helper; the request body is the
§4 one with the listed change, and the login token is the §3 subject
token):

```bash
$ printf '' | python3 exchange.py --public agents-jukebox-console \
    artie-login.json out.json agents-jukebox-api agents-jukebox-api-audience
token exchange -> 400   # invalid_request: switch not enabled (before the realm tweak)
token exchange -> 400   # invalid_client: Public client is not allowed to exchange token
$ cat "$ARTIE_SECRET_FILE" | python3 exchange.py record-store-artie \
    artie-login.json out.json agents-jukebox-gateway
token exchange -> 400   # invalid_request: Requested audience not available
$ cat "$ARTIE_SECRET_FILE" | python3 exchange.py record-store-artie \
    console-login.json out.json
token exchange -> 403   # access_denied: Client is not within the token audience
$ cat "$ARTIE_SECRET_FILE" | python3 exchange.py record-store-artie \
    artie-short.json out.json agents-jukebox-api agents-jukebox-api-audience
token exchange -> 400   # invalid_request: Invalid token (subject expired)
$ cat "$ARTIE_SECRET_FILE" | python3 exchange.py record-store-artie \
    artie-login.json out.json agents-jukebox-api
token exchange -> 400   # invalid_request: Requested audience not available
```

Two notes for #364:

- The public-client rule is the second gate: a public client first hits the
  "switch not enabled" check if the attribute is off. With the switch on,
  the real rule fires: public requesters can never exchange (RFC 8693
  standard V2 has no public-client flow).
- The "requester must be in the subject token's `aud`" rule is only
  waived when the requester is the token's holder (`azp`). Artie's own
  login token (`aud: "account"`) is therefore exchangeable by Artie; the
  console's token is not. This is the security property #364 can rely on:
  a token lifted from another client cannot be exchanged by Artie.

The expired-token test temporarily set the **scratch** realm's
`accessTokenLifespan` to 5 (login token `exp - iat = 5 s`) and restored it
to 900 afterwards; the live realm was never changed.

### 7. Fallback — audience mapper on Artie's login client

With the same audience mapper added directly to `record-store-artie`'s
scopes (so it is active on login tokens), a fresh login with **no
exchange** produced a user token that is already a Jukebox credential:

```text
azp=record-store-artie   aud=["agents-jukebox-api","account"]   sub=3e1da0ce…
groups=["/agents-jukebox-users"]   exp - iat=900   scope="openid email profile"
```

The run was one login and no exchange:

```bash
$ printf '%s' "$ARTIE_SECRET" | python3 oidc_login.py record-store-artie \
    s20-user "$PW_FILE" artie-fallback.json
token endpoint -> 200
$ python3 claims.py artie-fallback.json    # aud=["agents-jukebox-api","account"]
```

`jwtVerify` against the same JWKS with `audience=agents-jukebox-api` passes
(`verified: true`, `issuer_ok: true`, `audience_ok: true`). Comparison:

| | Exchanged token | Fallback login token | Direct console login token |
| --- | --- | --- | --- |
| `aud` | `"agents-jukebox-api"` (single, filtered) | `["agents-jukebox-api","account"]` | `["agents-jukebox-gateway","account"]` |
| `azp` | `record-store-artie` | `record-store-artie` | `agents-jukebox-console` |
| `sub` / `groups` | same user / full path | same user / full path | same user / full path |
| lifetime (`exp - iat`) | 900 s | 900 s | 900 s |
| refresh token | none (`refresh_expires_in: 0`) | normal login refresh token (1800 s) | normal login refresh token |
| issue event | a token exchange (an explicit server-side grant) | the user's login to Artie | the user's login to the console |
| Jukebox sees it as | delegated token for the API | a token already minted for the API | the console's own token |

**What the console loses with the fallback.** It sees a token with
`azp=record-store-artie` and `aud` containing `agents-jukebox-api`; that is
the same shape as a delegated token and the only distinguishing claim is
`azp` (which names the client, not the act). There is no exchange event to
gate or audit, no audience filtering (the token also carries `account`),
the token lives for the full login lifetime (900 s, inherited from the
realm rather than chosen per call), and it can be used at Jukebox from the
moment Artie's login completes — a token copied out of Artie's front
channel is directly usable. With the exchange, Jukebox receives a token
minted by an explicit grant, with only its own audience, and the
`subject_token` rules above mean the token had to be issued to the
exchange requester in the first place.

### 8. Realm diff for the recommended option

The recommended configuration is the exchange: a new confidential client
`record-store-artie` (standard flow + PKCE S256, the exchange switch, the
full-path groups mapper), an audience-only client `agents-jukebox-api`,
and the optional client scope `agents-jukebox-api-audience` assigned to
Artie. Against the current template:

```diff
--- a/infra/dev-install/keycloak/realm-agents-jukebox.json
+++ b/infra/dev-install/keycloak/realm-agents-jukebox.json
@@ -95,7 +95,73 @@
           }
         }
       ]
+    },
+    {
+      "clientId": "record-store-artie",
+      "enabled": true,
+      "clientAuthenticatorType": "client-secret",
+      "publicClient": false,
+      "standardFlowEnabled": true,
+      "implicitFlowEnabled": false,
+      "directAccessGrantsEnabled": false,
+      "serviceAccountsEnabled": false,
+      "protocol": "openid-connect",
+      "attributes": {
+        "standard.token.exchange.enabled": "true",
+        "pkce.code.challenge.method": "S256"
+      },
+      "optionalClientScopes": [
+        "agents-jukebox-api-audience"
+      ],
+      "protocolMappers": [
+        {
+          "name": "agents-jukebox-groups",
+          "protocol": "openid-connect",
+          "protocolMapper": "oidc-group-membership-mapper",
+          "config": {
+            "full.path": "true",
+            "full.group.path": "true",
+            "id.token.claim": "true",
+            "access.token.claim": "true",
+            "userinfo.token.claim": "true",
+            "introspection.token.claim": "true",
+            "claim.name": "groups"
+          }
+        }
+      ]
+    },
+    {
+      "clientId": "agents-jukebox-api",
+      "enabled": true,
+      "clientAuthenticatorType": "client-secret",
+      "publicClient": false,
+      "standardFlowEnabled": false,
+      "implicitFlowEnabled": false,
+      "directAccessGrantsEnabled": false,
+      "serviceAccountsEnabled": false,
+      "protocol": "openid-connect"
     }
   ],
-  "groups": ["agents-jukebox-admins", "agents-jukebox-users"]
+  "groups": ["agents-jukebox-admins", "agents-jukebox-users"],
+  "clientScopes": [
+    {
+      "name": "agents-jukebox-api-audience",
+      "protocol": "openid-connect",
+      "attributes": {
+        "include.in.token.scope": "true",
+        "display.on.consent.screen": "false"
+      },
+      "protocolMappers": [
+        {
+          "name": "agents-jukebox-api-audience",
+          "protocol": "openid-connect",
+          "protocolMapper": "oidc-audience-mapper",
+          "config": {
+            "included.client.audience": "agents-jukebox-api",
+            "access.token.claim": "true"
+          }
+        }
+      ]
+    }
+  ]
 }
```

```bash
$ git apply --check /workspace/logs/m22-s20/s20-realm.diff && echo OK
OK
$ cp infra/dev-install/keycloak/realm-agents-jukebox.json /tmp/s20-apply-test.json
$ patch -s /tmp/s20-apply-test.json < /workspace/logs/m22-s20/s20-realm.diff
$ jq -e '(.clients|length)==5 and (.clientScopes|length)==1 and
         ([.clients[]|select(.clientId=="record-store-artie")|.optionalClientScopes[]]
          |index("agents-jukebox-api-audience"))!=null' /tmp/s20-apply-test.json
true
```

**Note for the implementation of #364.** `infra/dev-install/lib/keycloak.sh`
reconciles the realm, each client, each client's `protocolMappers`, the
groups and the test user — it has **no client-scope reconciliation** (no
`/client-scopes` call) and cannot currently apply the `clientScopes` /
`optionalClientScopes` part of this diff. The Artie client, the API client
and the optional assignment were created through the admin API in the
scratch realm; shipping the recommendation needs a new per-scope reconcile
step in the recipe. That is a follow-up for the issue that adds Artie
(#364), not part of this spike.

### 9. What #364 can rely on

- The realm must carry a confidential client for Artie with
  `standard.token.exchange.enabled=true`, standard flow + PKCE S256, and
  the full-path `groups` mapper; a public client can never exchange.
- The exchange request is
  `grant_type=urn:ietf:params:oauth:grant-type:token-exchange` with
  `subject_token_type=urn:ietf:params:oauth:token-type:access_token`,
  `audience=agents-jukebox-api`, and the optional scope requested by name.
  Without the scope, Keycloak refuses with "audience not available".
- The resulting access token carries `iss` = realm issuer, `sub` = the
  `users.sub` value, `azp=record-store-artie`, `groups` as full paths, a
  single-string `aud` (parse string-or-array), 900 s lifetime, no refresh
  token, and the same `sid` as the subject token.
- **The console must not accept a token on `aud` alone.** #364 must:
  (a) normalize `aud` to an array and require it to be exactly
  `["agents-jukebox-api"]` (no extra audiences) — the exchanged token has
  that single audience (§4), while the fallback login token carries
  `["agents-jukebox-api","account"]` (§7), so the exact check rejects the
  fallback token as measured; (b) check `azp` against an allow-list of
  approved clients (`record-store-artie` today, each future client added
  deliberately), because a login token minted by a client with the
  fallback mapper passes the same `jwtVerify` audience check (§7);
  (c) treat the fallback as acceptable only if (a) still holds — the
  login token must carry no audience other than `agents-jukebox-api`,
  which as measured it does not (`account` rides along) — and (b) is
  enforced. With the fallback, `azp` is then the only claim separating a
  delegated token from a plain Artie login token (same `sub`, `groups`,
  audience and lifetime).
- With those checks, the console verifies the token with the existing
  `jose` primitives (issuer + audience + RS256), authorizes on `sub`/
  `groups` exactly as for a session user, and uses `azp` as the
  allowed-client gate.
- Artie must keep the subject token's audience clean: the exchange accepts
  only a token Artie itself obtained (holder) or one whose `aud` contains
  Artie; an arbitrary client's user token is refused with 403.

## Cleanup

The scratch realm **`agents-jukebox-s20` is left in place** (no deletes in
an unattended run). It contains: the test user `s20-user`, the clients
`record-store-artie` and `agents-jukebox-api`, the client scope
`agents-jukebox-api-audience` (assigned optional to Artie), the fallback
audience mapper on Artie, and two scratch-only tweaks to the template's
console client (`standard.token.exchange.enabled=true` and the loopback
redirect URI) used by the refusals. The live `agents-jukebox` realm was
verified unchanged afterwards with read-only admin API reads (token on a
process substitution, never printed):

```bash
$ curl -sS -H @<(printf 'Authorization: Bearer %s\n' "$KC_TOKEN") \
    "$KC_URL/admin/realms" | jq -c '[.[].realm]'
["master","agents-jukebox-s20","sso","agents-jukebox"]
$ curl -sS -H @<(printf 'Authorization: Bearer %s\n' "$KC_TOKEN") \
    "$KC_URL/admin/realms/agents-jukebox/clients?briefRepresentation=true" \
    | jq -r '[.[].clientId]|sort|join(",")'
account,account-console,admin-cli,agents-jukebox-console,agents-jukebox-console-web,agents-jukebox-gateway,broker,realm-management,security-admin-console
$ curl -sS -H @<(printf 'Authorization: Bearer %s\n' "$KC_TOKEN") \
    "$KC_URL/admin/realms/agents-jukebox/groups" | jq -r '[.[].path]|sort|join(",")'
/agents-jukebox-admins,/agents-jukebox-users
$ curl -sS -H @<(printf 'Authorization: Bearer %s\n' "$KC_TOKEN") \
    "$KC_URL/admin/realms/agents-jukebox/clients?briefRepresentation=true" \
    | jq '[.[].clientId]|map(select(.=="record-store-artie" or .=="agents-jukebox-api"))|length'
0
```

The live realm's client list contains neither `record-store-artie` nor
`agents-jukebox-api`, while the scratch realm's own list contains both, so
the two realms are separate. No other cluster object was created, modified
or deleted.

Owner-run deletion (the scratch realm goes away with everything in it):

```bash
KC_TOKEN=$(oc -n keycloak get secret keycloak-initial-admin -o jsonpath='{.data.password}' |
  base64 -d | curl -sSf --data-urlencode password@- -d grant_type=password \
  -d client_id=admin-cli \
  --data-urlencode "username=$(oc -n keycloak get secret keycloak-initial-admin -o jsonpath='{.data.username}' | base64 -d)" \
  "https://sso.apps.cluster-98hl9.dyn.redhatworkshops.io/realms/master/protocol/openid-connect/token" |
  jq -r '.access_token')
curl -sS -X DELETE -H @<(printf 'Authorization: Bearer %s\n' "$KC_TOKEN") \
  https://sso.apps.cluster-98hl9.dyn.redhatworkshops.io/admin/realms/agents-jukebox-s20
```

Scratch helpers and token files lived under `/workspace/logs/m22-s20/`
(gitignored; never committed). Every token-response file and the temporary
client-secret file were removed after the run; the helper scripts
(`oidc_login.py`, `exchange.py`, `claims.py`, `verify.mjs`, `kcenv.sh`) and
the diff remain there as throwaway material. No secret, token or cookie is
in this record, the branch, or any tracked file.

## Verdict

| Question | Answer | Evidence |
| --- | --- | --- |
| Version / feature | RHBK `26.4.18.redhat-00001`; `TOKEN_EXCHANGE_STANDARD_V2` DEFAULT and enabled; preview `TOKEN_EXCHANGE` off — no preview flag needed | §1 `serverinfo` |
| Exchange | **works**: 200, `issued_token_type` access token, no refresh token | §4 transcript |
| Claims | `iss` scratch issuer; `sub` = user id (`users.sub`); `aud="agents-jukebox-api"`; `azp=record-store-artie`; `groups=["/agents-jukebox-users"]`; `exp-iat=900`; same `sid` | §4 table, exact `sub` comparison |
| Backend verification | `jose` `createRemoteJWKSet` + `jwtVerify` passes issuer/audience/RS256; wrong audience fails | §5 |
| Refusals | public client 400 `invalid_client`; wrong audience 400 `invalid_request`; foreign subject token 403 `access_denied`; expired token 400 `invalid_request` | §6 table |
| Fallback | works at the same depth (`aud` includes `agents-jukebox-api` at login), but only `azp` distinguishes it and there is no exchange gate or audience filtering | §7 |
| Realm diff | included, `git apply --check` OK, result parses; client-scope reconciliation is a follow-up in `keycloak.sh` | §8 |

**Verdict: standard token exchange works on our Keycloak build
(RHBK 26.4.18, no preview feature) and is the recommended path for #364.
The fallback also works and is recorded as the degraded option: it makes
every Artie login token a Jukebox credential and leaves `azp` as the only
distinguishing claim.**
