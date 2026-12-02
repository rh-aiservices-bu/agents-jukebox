# ADR-007 — OIDC source: Keycloak (platform-side RHBK), not the OpenShift OAuth server

Status: decided (spike S1 verified go, 2026-10-10)

**Amended 2026-10-22 (#118):** realm configuration as code via the
Keycloak admin API (`infra/dev-install/keycloak/`) is in scope for the
dev-install recipe; deploying, upgrading or operating Keycloak itself
stays out of scope — this is not a reversal, Keycloak remains
platform-side/external.

## Context

Invariant #4 requires the gateway to never be exposed unauthenticated:
the browser session authenticates via OIDC, and the backend→gateway path
carries a service credential. Both consumers need one issuer. The
founding ADR-005 left the IdP choice open: the OpenShift OAuth server
(OAuthClient CRs, no extra component) or a separate IdP (Keycloak).

The OpenShell gateway's OIDC mode validates `Authorization: Bearer <JWT>`
against the issuer's JWKS over HTTPS — it needs an issuer with a
discoverable `jwks_uri` and controllable audiences.

## Options considered

1. **OpenShift OAuth server** — OAuthClient CRs, no extra component.
2. **Separate IdP (Keycloak)** — new component at founding time.

## Decision

**Keycloak — the existing platform-side RHBK instance — is the OIDC
source for both consumers.** agents-jukebox documents configuration only
(#13: realm, clients, redirect URIs, group mapping); it does not deploy
or manage Keycloak.

- **Console client:** public (PKCE S256, no secret), authorization-code +
  device grant for headless, with an **audience mapper** injecting
  `agents-jukebox-gateway` into access tokens and a groups mapper for
  ADR-005's group→role path.
- **Gateway client:** confidential service account, `client_credentials`;
  its name is the gateway's `oidc.audience`.
- Gateway config: `gatewayConfig.openshell.gateway.oidc.{issuer,audience}`
  in **auth-only mode** (roles empty — explicit `--set-string` empties;
  the chart omits empty-string values from the rendered TOML).

**Amended 2026-11-28 (#255):** the console client is public by default
(PKCE, no secret) and the dev-install recipe can make it confidential
with `CONSOLE_CLIENT_CONFIDENTIAL=true` (default `false`): `realm` flips
`agents-jukebox-console` to `publicClient: false` and syncs a generated
64-character reserved-character secret from the
`agents-jukebox-console-client` Secret, `console` renders
`console.auth.clientSecret` (the chart mounts it and sets
`AUTH_CLIENT_SECRET_PATH`), and `verify` asserts the confidential state
secret-free. The public path remains the product default; the
confidential mode exists to exercise the backend's `client_secret_basic`
handling against a real RHBK. `serviceAccountsEnabled` stays `false`, so
the client still cannot run client-credentials in either mode (the
gateway client remains the service account).

**Corrected 2026-11-29 (#255, live dev-install):** the sync direction is
reversed. RHBK answers `PUT /clients/{id}/client-secret` with 404 and
ignores a `secret` field in `PUT /clients/{id}`, so Keycloak owns the
value: `realm` reads the secret Keycloak generated for the confidential
client (`GET /clients/{id}/client-secret`, rotating once with `POST` if
the read is empty) into the `agents-jukebox-console-client` Secret and
never pushes one into Keycloak. The rest of the 2026-11-28 amendment
stands; `lessons.md` records the verified endpoint behavior.

**Amended 2026-11-29 (#285, live dev-install):** the opt-in confidential console mode no longer makes the shared console client confidential (that refused the CLI's device grant with 401 unauthorized_client on the live RHBK). It adds a dedicated confidential agents-jukebox-console-web client (standard flow, no service account, no device grant, groups mapper) that the console authenticates as; agents-jukebox-console stays public with its device-grant attribute and audience mapper for openshell gateway login. Keycloak still owns the web client's secret, which realm reads into agents-jukebox-console-client. The rest of the #255 amendments stands.

## Why

- **The fallback trigger fired on OpenShift OAuth** (spike S1, verified
  live): it serves no `jwks_uri` (`/.well-known/oauth-authorization-server`
  has issuer + token endpoints only; the route 404s both
  `/.well-known/openid-configuration` and `/.well-known/jwks.json`) and
  issues opaque tokens (`sha256~…`). An OAuthClient can neither mint a
  JWT with controllable `aud` nor expose a JWKS for offline verification
  — the must-satisfy item "gateway OIDC auth mode (issuer, client ID,
  audiences)" fails.
- **Keycloak's cost column changed on the platform side**: the RHBK
  operator (`v26.4.16-opr.1`) already runs it (`keycloak-0` + PostgreSQL,
  HTTPS route) — zero extra deployment work for this repo.
- The audience mapper is load-bearing: without it, Keycloak's device
  flow mints `aud: "account"` and the gateway rejects
  `InvalidAudience` (verified live, spike S1 §4).
- Group→role mapping needs no IdP rework: tokens carry a top-level
  `groups` claim (membership mapper); future team mode uses the gateway
  RBAC mode with `roles_claim=groups` (ADR-005 consequence).

## Consequences

- The full authenticated flow (browser → console PKCE → token → gateway
  API; CLI device-flow login) is verified against a throwaway realm —
  M5 wires the production realm using the recorded commands.
- Operational gotchas for M5 (spike S1 §7): a bad issuer crashes the
  gateway at boot (CrashLoopBackOff; `oc delete pod --force` before
  `helm rollback` succeeds); auth-only mode needs `--set-string` with
  explicit empties.
- Configuration documentation is #13's deliverable
  (`docs/architecture/keycloak-configuration.md`).
- Evidence: [`../../project/spikes/S1-oidc-source.md`](../../project/spikes/S1-oidc-source.md).
