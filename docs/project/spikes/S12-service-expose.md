# S12 — Exposing a web UI served by an agent (`service expose`)

Status: **unrun** — added 2026-10-22 after the AgentOps workshop review
(plan § Amendment 2026-10-22); planned as Phase 3 item 9.7; gates item
10.7. To be run on OpenShell 0.1.5 after item 6.0.

## Question

Some agents will not be terminal-only: a tweaked VS Code harness, or a
harness with its own web chat, serves an HTTP UI on a port inside the
sandbox. OpenShell has `ExposeService` (`openshell service expose <sb>
<port> [name]`), which publishes the port as
`https://default--<sb>--<name>.<service-domain>:8080/` through the
gateway, with `ServiceAuthorizationMode` `STRIP` (default) or
`BEARER_PASSTHROUGH`. The workshop used it to reach an agent's HTTP API
from another pod in the same namespace, through an nginx relay that
presents the gateway's mTLS client certificate and a `Host` header.

Can the console offer "open this agent's web UI" to the agent's owner
and shared users, with the Keycloak session as the only gate
(invariant 4), and what does the gateway need for it?

1. **Gateway prerequisites.** Which `server.*` / ingress values turn on
   the service domain (0.1.5 docs: ingress + service-domain
   configuration), and whether an OpenShift Route or Gateway API route
   can front it. gRPC to the gateway already needs passthrough TLS
   (HAProxy strips gRPC trailers on edge/reencrypt); check whether the
   exposed-service path is plain HTTPS and can use an edge Route.
2. **Who may call the exposed URL.** With `STRIP`, is the URL reachable
   by anyone who can reach the gateway's port, by mTLS clients only, or
   by OIDC bearer holders? With `BEARER_PASSTHROUGH`, does the gateway
   authenticate the caller at all before forwarding the bearer?
3. **Console proxying under the Keycloak session (hypothesis A).** The
   console adds `/apps/:agentId/*`, authorizes owner / shared / admin
   like `/term/:agentId`, and reverse-proxies to the exposed URL with
   the gateway mTLS client cert and the service credential. Needs
   websocket upgrade forwarding for VS Code, cookie and path rewriting
   for apps that assume `/`, and a per-request authorization check.
4. **Gateway-gated URL (hypothesis B).** The console only shows the
   URL; the gateway itself checks a bearer from the console's Keycloak
   realm (`BEARER_PASSTHROUGH` with the gateway in OIDC mode, or a
   signed ticket). Simpler, but the user's browser must present a
   token the gateway accepts, and sharing semantics stay in the
   gateway, not the console.
5. **Lifecycle.** Does an exposure survive stop/start and recreate; is
   `ListServices` enough to re-adopt it; can the console expose at
   create time from the harness catalog (port + name per harness).
6. **Network policy side.** An exposed port is ingress; confirm it does
   not require any egress rule and that the chart's sandbox
   NetworkPolicy (ingress from the gateway only) still permits it.

## Assumption it gates

Item 10.7 (exposed services per harness, "Open app" on the agent page).
Until this spike lands, no UI or API for exposed services is built, and
the VS Code harness stays out of the catalog.

## Method

- Gateway 0.1.5 on the dev cluster with the service-domain values set
  per the 0.1.5 ingress docs; one sandbox running `python3 -m
  http.server 8081` and one running `code-server` (or the tweaked VS
  Code image if it exists by then) on its port.
- `openshell service expose <sb> 8081 web` → record the URL; `curl` it
  from outside the cluster, from a pod with the mTLS client cert, with
  and without an OIDC bearer, in `STRIP` and `BEARER_PASSTHROUGH`.
- Prototype hypothesis A in a scratch Fastify route with
  `@fastify/http-proxy` (websocket on) against the code-server
  sandbox; verify login-gated access, websocket terminal inside VS
  Code, and 403 for a non-shared user. Prototype B only if A fails on
  something structural.
- Stop/start and recreate the sandbox; re-list services.
- Check the OCSF log for the inbound connection and the sandbox
  NetworkPolicy for the exposed port.

## Success criteria

A verdict choosing A or B with the exact gateway values, the URL
format observed, who could reach the raw URL in each authorization
mode, and the console's required changes (routes, proxy, catalog
fields). Rejecting both is a valid outcome and removes 10.7 from the
phase.

## Findings

Not run yet.
