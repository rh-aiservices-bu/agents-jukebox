# S1 — OIDC source

Status: run (2026-10-10) — **Keycloak (RHBK, platform-side) chosen**; OpenShift OAuth fails the gateway's OIDC mode (opaque tokens, no JWKS); full browser → console → gateway authenticated flow verified go against a throwaway realm

## Question

Which IdP issues the browser session and the gateway's OIDC config: the
OpenShift OAuth server (OAuthClient CR, no extra component) or a separate
IdP (Keycloak)?

## What must be satisfied

- The gateway's OIDC auth mode (issuer, client ID, audiences).
- The console's session flow (login, redirect, token lifetime).
- Room to add group→role mapping later without rework (ADR-005).

## Method

Read OpenShift OAuth docs (OAuthClient, `oc adm` identity provider setup);
read OpenShell access-control docs; if OpenShift OAuth cannot satisfy both,
document why and fall back to Keycloak.

## Success criteria

A decision with a working login flow: browser → console → gateway, all
authenticated, plus a written answer in this file.

## Findings

**Date:** 2026-10-10 · **Gateway:** OpenShell 0.1.3 (release `openshell`,
rev 2 base, `compute_driver=kubernetes`, reached via `oc port-forward` at
`https://127.0.0.1:18080`) · **Cluster:** OpenShift 4.21.35 (Kubernetes
v1.34.9), single node, cluster-admin via `KUBECONFIG` · **RHBK operator**
`v26.4.16-opr.1`, `keycloak-0` 1/1 Running + PostgreSQL, route
`sso.apps.cluster-bhdmn.dyn.redhatworkshops.io` (HTTPS, publicly-trusted
Google Trust Services cert).

**Verdict: Keycloak (the existing platform-side RHBK instance) is the OIDC
source for both consumers; agents-jukebox documents configuration only
(#13).** The fallback trigger fired: OpenShift OAuth cannot satisfy the
gateway's OIDC auth mode. OpenShift OAuth's
`/.well-known/oauth-authorization-server` metadata has issuer + token
endpoints but **no `jwks_uri`** — its tokens are opaque (`sha256~…`,
verified with `oc whoami -t`; the route 404s both
`/.well-known/openid-configuration` and `/.well-known/jwks.json`) — and the
gateway's OIDC mode validates `Authorization: Bearer <JWT>` against the
issuer's JWKS (docs:
`docs.nvidia.com/openshell/latest/kubernetes/access-control`). An
`OAuthClient` can neither mint a JWT with a controllable `aud` nor expose a
JWKS for offline verification, so the must-satisfy item "gateway OIDC auth
mode (issuer, client ID, audiences)" fails on OpenShift OAuth. The
2026-10-10 decision (issue #6 comment) already resolves the cost side:
Keycloak is deployed platform-side via the RHBK operator — zero extra
deployment work; the cluster's own identity is Keycloak-backed (OpenShift
OAuth chains to realm `sso`; the `admin` user's identity is `rhbk:<uuid>`).

### 1. Issuer + JWKS — verified go

- Throwaway realm `aj-probe` created on the existing RHBK instance (realm
  `accessTokenLifespan=900`, `sslRequired=external`; deleted on revert).
- Discovery URL:
  `https://sso.apps.cluster-bhdmn.dyn.redhatworkshops.io/realms/aj-probe`
  (`/.well-known/openid-configuration`).
- `jwks_uri` same-origin HTTPS:
  `…/realms/aj-probe/protocol/openid-connect/certs` (RS256 `use:sig` key +
  an `use:enc` key the gateway correctly skips — observed in the gateway
  log: `Skipping encryption JWK (use: enc)`).
- Route TLS is publicly trusted (Google Trust Services WR1); system trust
  suffices — no private-CA ConfigMap (`server.oidc.caConfigMapName`) needed.

### 2. Client IDs + token lifetime — verified go

| Client | Kind | Flows | Notes |
| --- | --- | --- | --- |
| `agents-jukebox-console` | public (PKCE, no secret) | authorization-code + PKCE (S256), device grant for headless | audience mapper adds `agents-jukebox-gateway` to access tokens; groups mapper adds `groups` |
| `agents-jukebox-gateway` | confidential, service account | `client_credentials` | resource-server client whose name is the gateway's `oidc.audience` |

- Access-token lifetime: **900 s** (`exp − iat`; realm
  `accessTokenLifespan=900`), refresh 1800 s.
- Service token: `iss` = realm URL, `aud` =
  `["agents-jukebox-gateway", "account"]` (audience mapper), `typ: Bearer`.
- Console token: same `iss`, `aud` includes `agents-jukebox-gateway`,
  `groups: ["agents-jukebox-users"]` (group-membership mapper),
  `scope: "openid profile email"`.
- Keycloak's default `account` audience rides along on every token; the
  gateway only checks that the configured audience is **present**, so this
  is harmless (verified: tokens with
  `["agents-jukebox-gateway","account"]` accepted).

### 3. Gateway auth-mode probes — verified go

- **OIDC enable** (helm, D6 same chart 0.1.3): issuer + audience flipped
  the gateway into OIDC mode (`OIDC authentication enabled` in the startup
  log; discovery + JWKS URI fetched at boot).
- **Unauthenticated → rejected:** `openshell status -g k8s-s5` (mTLS
  handshake, no bearer) → `Authentication: Failed (missing authorization
  header)`. Public health RPC (`/healthz` on port 8081) stays open (200)
  per the documented public/protected split.
- **Token for `agents-jukebox-gateway` → accepted:** CLI calls with the
  client-credentials token pass JWT validation (`whoami` returns the
  validated identity, `Provider: oidc`).

### 4. CLI login — verified go

- `openshell gateway add https://127.0.0.1:18080 --name k8s-s1-oidc
  --oidc-issuer <realm URL> --oidc-client-id agents-jukebox-console
  --oidc-audience agents-jukebox-gateway` registers an OIDC gateway.
- Headless login (`OPENSHELL_NO_BROWSER=1`) uses the **Device Authorization
  Grant (RFC 8628)** — requires
  `oauth2.device.authorization.grant.enabled` on the Keycloak client (an
  attribute, not a top-level field, on RHBK v26).
- Interactive login (browser, device code submitted at
  `/realms/aj-probe/device`) → `✓ Authenticated to gateway 'k8s-s1-oidc' as
  s1-probe`; `openshell sandbox list` succeeds with the issued token.
- Gotcha: the stored `--oidc-audience` is metadata only — Keycloak's device
  flow has no audience request parameter, so the token's `aud` comes from
  mappers. Without the audience mapper the first login minted
  `aud: "account"` → gateway rejected `invalid token: InvalidAudience`.
  Fix: audience mapper on the console client, then re-login.

### 5. Console session flow (browser) — verified go

- Authorization-code + PKCE (S256) prototype: browser →
  `/realms/aj-probe/protocol/openid-connect/auth?...code_challenge=<S256>`
  → Keycloak login (existing session cookie auto-authenticated) → redirect
  to `http://127.0.0.1:8090/callback?code=…&state=…&iss=<realm URL>` (PKCE
  accepted; `iss` echoed in the callback) → code+`code_verifier` exchanged
  at the token endpoint (200, full token bundle).
- Decoded access token: `iss` = realm URL, `aud` =
  `["agents-jukebox-gateway", "account"]`, `exp − iat` = 900 s, `groups`
  present. Same token dropped into the CLI registration's credential slot
  also passed the gateway.
- Keycloak accepts the PKCE `code_challenge`/`code_challenge_method=S256`
  params without extra configuration (S256 is the enforced default for
  public clients on modern RHBK). The throwaway OpenShift `OAuthClient`
  probe also accepted PKCE params at `/oauth/authorize` (302), but the
  no-JWKS finding makes it moot for the gateway path.

### 6. Group mapping (ADR-005 consequence) — recorded

- Tokens carry a top-level `groups` claim (Keycloak
  `oidc-group-membership-mapper`, access-token claim, non-full-path) — the
  group→role path needs no IdP rework.
- Future team mode: gateway **RBAC mode** —
  `gatewayConfig.openshell.gateway.oidc.roles_claim=groups`,
  `admin_role`/`user_role` set from group names (e.g.
  `agents-jukebox-admins` / `agents-jukebox-users`); both must be set
  together (docs). The OpenShell docs' provider table names `groups` as the
  Okta path; for **Keycloak the canonical path is `realm_access.roles`** —
  either works because the mapper writes the claim, but the guide (#13)
  should pick `groups` via the membership mapper (group names, not realm
  roles) to match ADR-005's group-based model.

### 7. Auth-only mode gotcha — chart omits empty values (finding)

- Docs: leave both `admin_role` and `user_role` empty for auth-only mode.
  But the chart's TOML serializer **omits empty-string values** — the
  rendered `[openshell.gateway.oidc]` block then lacks the keys entirely
  and the gateway binary applies its compiled defaults
  (`roles_claim=realm_access.roles`, `user_role=openshell-user`,
  `admin_role=openshell-admin`), so workspace operations were denied with
  `role 'openshell-user' required` despite "auth-only" configuration.
- **Working enable command** (explicit empty rendering via
  `--set-string`, observed go — `sandbox list` succeeds with roles empty
  in `whoami`):

  ```shell
  helm upgrade openshell \
    oci://ghcr.io/nvidia/openshell/helm-chart \
    --version 0.1.3 \
    --namespace openshell \
    --reuse-values \
    --set 'gatewayConfig.openshell\.gateway\.oidc.issuer=https://sso.apps.cluster-bhdmn.dyn.redhatworkshops.io/realms/aj-probe' \
    --set 'gatewayConfig.openshell\.gateway\.oidc.audience=agents-jukebox-gateway' \
    --set-string 'gatewayConfig.openshell\.gateway\.oidc.roles_claim=' \
    --set-string 'gatewayConfig.openshell\.gateway\.oidc.admin_role=' \
    --set-string 'gatewayConfig.openshell\.gateway\.oidc.user_role=' \
    --set 'server.tls.clientCaSecretName=""'
  ```

- The `--set server.tls.clientCaSecretName=""` from the docs example is
  unnecessary here: the chart default already leaves the client-CA empty
  (`certManager.enabled=false`, chart-generated TLS), and OIDC callers skip
  client certs (TLS handshake observed to succeed with cert-optional
  verification). Keep it only when a client CA was configured at install.
- Separate operational gotchas recorded for M5: a bad issuer crashes the
  gateway at boot (`OIDC discovery request returned HTTP 404`) and the
  StatefulSet pod can wedge in CrashLoopBackOff until the failed pod is
  force-deleted (`oc delete pod --force`) before `helm rollback` succeeds.

### 8. Revert — executed and verified (H1/M6 default post-state)

```shell
# 1. export #1's values and upgrade back (OIDC disabled — empty issuer)
helm get values -n openshell openshell --revision 2 > rev2-user-values.yaml
helm upgrade openshell -f rev2-user-values.yaml \
  oci://ghcr.io/nvidia/openshell/helm-chart --version 0.1.3 --namespace openshell
#  (rev2-user-values.yaml content:
#   compute_driver: kubernetes
#   gatewayConfig:
#     openshell.drivers.kubernetes:
#       allow_driver_config: true
#     openshell.gateway:
#       compute_driver: kubernetes
#   podSecurityContext: {fsGroup: 1000790000}
#   securityContext: {runAsUser: 1000790000}
#   server: {drivers: {kubernetes: {allowDriverConfig: true}}}
# 2. oc delete oauthclient agents-jukebox-gateway agents-jukebox-console
# 3. delete the throwaway Keycloak realm aj-probe (admin API, HTTP 204)
```

- Revert verification (2026-10-10, executed):
  - Rendered `gateway.toml` again has **zero**
    `[openshell.gateway.oidc]` lines (unauthenticated mode as in #1).
  - Unauthenticated gateway request succeeds again: `openshell status -g
    k8s-s5` → `Status: Connected / Authentication: Authenticated (mTLS
    transport) / Version: 0.1.3`; `openshell sandbox list -g k8s-s5` lists
    sandboxes (mTLS, no bearer).
  - `oc get oauthclient` → neither `agents-jukebox-*` client remains;
    realm `aj-probe` discovery 404s; the throwaway CLI registration
    `k8s-s1-oidc` and its token bundle removed from local state.

### 9. Fallback record (Keycloak path per #13)

Keycloak is the decision, not a fallback bolt-on: the RHBK operator already
runs it platform-side. agents-jukebox documents configuration only — realm
(`agents-jukebox`, token lifetime, groups), the two clients above (PKCE
redirect URIs for the console callback, service account for the gateway),
issuer/JWKS, and the gateway's `gatewayConfig.openshell.gateway.oidc.*`
values — in `docs/architecture/keycloak-configuration.md` (#13). The realm
and clients used in this spike were throwaway (`aj-probe`), created via the
Keycloak admin API and deleted on revert; no Keycloak CR/YAML lives in the
repo (invariant: platform-side component).
