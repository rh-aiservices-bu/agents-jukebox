# S12 — Exposing a web UI served by an agent (`service expose`)

Status: **in progress (2026-11-04, #110)** — added 2026-10-22 after the
AgentOps workshop review (plan § Amendment 2026-10-22); planned as Phase
3 item 9.7; gates item 10.7. Partial run on `cluster-mbml9` / ns
`aj-fresh` (gateway 0.1.5): P0, P1 (knob + failure mode), P2, P3, P5,
P7 and P8 done; **Q2 answered — the raw service URL is unauthenticated
in both modes, so hypothesis B fails invariant 4 as-is**. The verdict
waits for two user-side actions (wildcard-SAN Helm upgrade; code-server
scratch image) and the Route / proxy probes that follow them.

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

### P0 — preconditions (2026-11-04, `cluster-mbml9`)

- Gateway release `openshell` lives in ns **`aj-fresh`** (not
  `openshell`), chart `helm-chart-0.1.5`; pod `openshell-0`, image
  `ghcr.io/nvidia/openshell/gateway:0.1.5`. The Service publishes only
  `8080` (grpc) and `9090` (metrics); `openshell-peer` is headless
  8080.
- Console `deploy/agents-jukebox-console`, revision 7, image
  `quay.io/rh-aiservices-bu/agents-jukebox:feat-m9-agent-configuration-d4af1ba`.
- `helm -n aj-fresh get values openshell -o json` (before): only
  `gatewayConfig["openshell.gateway.oidc"]` (issuer realm
  `agents-jukebox`, audience/`client_id` `agents-jukebox-gateway`),
  the two `null` security context fields and
  `server.drivers.kubernetes.{allowDriverConfig,resourceAdmission}`.
  **No service-domain value exists yet.**
- Server cert SANs (`openshell-server-tls`, read with python3
  `cryptography` — no `openssl` in the container): `openshell`,
  `openshell.openshell.svc(.cluster.local)`, `localhost`,
  `openshell.localhost`, `*.openshell.localhost`,
  `host.docker.internal`, `host.containers.internal`,
  `openshell.aj-fresh.svc(.cluster.local)`. **No `*.apps.<domain>`
  SAN.**
- Cluster apps domain `apps.cluster-mbml9.dyn.redhatworkshops.io`;
  any `<host>.apps.<domain>` resolves (to the router, 52.118.50.64).
- NetworkPolicies in `aj-fresh`: `openshell-sandbox-ssh`,
  `openshell-sandbox-supervisors`,
  `openshell-sandbox-workloads` (unchanged from S11).
- Routes: only the console's edge Route (`wildcardPolicy: None`); no
  gateway Route.
- Gateway config (`openshell-config`): bind `0.0.0.0:8080`,
  `enable_loopback_service_http = true`,
  `enable_websocket_tunnel = false`, `disable_tls = false`, OIDC
  audience `agents-jukebox-gateway`.

### P1 — gateway prerequisites (Q1)

- Chart knobs (`helm show values oci://ghcr.io/nvidia/openshell/helm-chart
  --version 0.1.5`): the only service-domain knob is
  `pkiInitJob.serverDnsNames` — "Extra DNS SANs to append to the server
  certificate", with the comment "Wildcard DNS SANs also enable
  sandbox service URLs under that domain, for example
  `*.apps.example.com` enables `<sandbox>--<service>.apps.example.com`".
  `server.enableLoopbackServiceHttp: true` is already the default.
  `openshiftRoute.enabled: false` (passthrough Route; `host` must
  match a SAN; `wildcardPolicy: None`).
- The certgen template passes each SAN as `--server-san=<name>`; the
  hook is documented idempotent ("existing secrets are left untouched
  on upgrade"), so the upgrade may NOT reissue `openshell-server-tls`.
  The live SANs must be re-read after the upgrade; forcing a reissue
  means deleting that Secret (user decision, not this run).
- Prepared for the user (owner-run, single line):
  `logs/spike-s12/values-s12.yaml` = today's live values plus
  `pkiInitJob.serverDnsNames: ["*.openshell.localhost",
  "*.apps.cluster-mbml9.dyn.redhatworkshops.io"]`, and
  `logs/spike-s12/user-helm-command.txt` =
  `helm upgrade openshell oci://ghcr.io/nvidia/openshell/helm-chart
  --version 0.1.5 -n aj-fresh -f
  /workspace/logs/spike-s12/values-s12.yaml --reset-values`.
- **Failure mode without the SAN** (measured today): from the
  container, `curl https://default--s12-http--web.apps.<domain>:8080/`
  → connection refused (curl exit 7); through the router,
  `curl https://default--s12-http--web.apps.<domain>/` → **HTTP 503**
  (router default backend, no Route). So the returned URL is only
  reachable where `*.openshell.localhost` resolves to the gateway
  (127.0.0.1 on the host, `::1` in-cluster).
- **Routing model observed** (matters for the Route design): the
  service listener is TLS on the same `8080`; the endpoint is selected
  by the **`Host` header** — `Host` for endpoint A with TLS SNI for
  endpoint B routes to A (body from A's port). A connection whose TLS
  handshake carries no SNI (`https://<gateway-ip>:8080` with a service
  `Host`) answers **502**; plaintext HTTP on 8080 is refused. A
  **wildcard passthrough** Route (`wildcardPolicy: Subdomain`) is the
  only Route shape that preserves both the client-validated TLS (which
  needs the wildcard SAN) and the Host/SNI the gateway routes on — an
  edge/reencrypt Route terminates TLS and cannot talk to the gateway's
  TLS port. Not admitted yet (needs cluster-admin writes + the SAN;
  resumed run).

### P2 — exposure and the URL (Q1/Q2)

- `s12-http` created through the SDK raw `createSandbox` (default
  image `nvcr.io/nvidia/base/ubuntu:24.04`, command `sleep infinity`)
  — Ready in ~2 s. The default image has **no `python3`** (perl is
  present), so the loopback server is a perl `IO::Socket::INET` one
  -shot on `8081`, started through the SDK `exec` channel (the
  product's path, not `kubectl exec`).
- `exposeService {workspaceScope: {workspace: default}, sandbox:
  "s12-http", name: "web", targetPort: 8081, domain: true,
  authorizationMode: STRIP, requestId: <uuid>}` returned
  `url: https://default--s12-http--web.openshell.localhost:8080/`
  and the endpoint stored `{sandbox: s12-http, name: web,
  targetPort: 8081, domain: true, authorizationMode: 1}`.
- `BEARER_PASSTHROUGH` (second name `webbp`, mode 2) returned
  `url: https://default--s12-http--webbp.openshell.localhost:8080/`,
  stored mode 2.
- **SDK trap**: the package-root `ServiceAuthorizationMode` is the
  *string* enum (`strip` / `bearer_passthrough`); the raw RPC wants
  the numeric proto enum (`@nvidia/openshell-sdk/raw`: STRIP=1,
  BEARER_PASSTHROUGH=2). A string yields
  `[rpc] serialize binary: cannot encode field
  ...ExposeServiceRequest.authorization_mode ... invalid int32: NaN`;
  `undefined` silently stores STRIP.
- Error shapes: no `workspaceScope` → `invalid_config:
  workspace_scope is required`; mTLS-only (no OIDC bearer) →
  `auth: missing authorization header`; unknown sandbox → `not_found:
  sandbox not found`.
- **Console service credential leg (P2b): OK.** From inside the
  console pod, using its own env (`OPENSHELL_GATEWAY`, cert paths,
  `OIDC_CLIENT_SECRET_PATH`), `exposeService` succeeded —
  `https://default--s12-http--podcred.openshell.localhost:8080/`,
  mode 1. The console's credential carries the required role.
- **CLI leg: blocked.** `openshell service list -g k8s-ajfresh` →
  `list services failed: authentication required`; `whoami` →
  `missing authorization header`. The CLI's stored gateway metadata is
  `auth_mode: mtls` and the gateway is in OIDC mode (mTLS-only calls
  are rejected), and the CLI exposes no token/edge-token flag. Use the
  SDK with client credentials.
- `listServices` returns the entries under the `services` key (each
  `{endpoint: {name, sandbox, targetPort, domain, authorizationMode},
  url}`), 5 at this point, `nextPageToken` empty.

### P3 — reachability matrix (Q2) — the invariant-4 evidence

All cells measured with `curl -sk` from ns `aj-fresh`, 2026-11-04;
"body" = the sandbox's own payload (`s12-ok` / `s12-echo`).

| caller | STRIP (`web`) | BEARER_PASSTHROUGH (`webbp`) |
| --- | --- | --- |
| cluster pod, no client cert, no bearer | 200, sandbox body | 200, sandbox body |
| cluster pod, no cert, bogus bearer | 200 | 200 |
| cluster pod, client cert, correct SNI | 200 | 200 |
| console pod (service credential), no extra cert | 200 | 200 |
| container via `kubectl port-forward`, no cert | 200 | 200 |
| router `https://<svc-host>.apps.<domain>/` | 503 (no Route) | 503 (no Route) |
| direct `<svc-host>.apps.<domain>:8080` | connection refused | connection refused |

- Header handling, measured with a header-echo server inside the
  sandbox: **STRIP removes `Authorization`** (absent even when a real
  realm bearer was sent); **BEARER_PASSTHROUGH forwards it verbatim**
  (a 17-char bogus bearer and a real 1407-char realm bearer both
  reached the sandbox). The gateway validates neither, requires
  neither, and does not demand a client cert on the service listener.
- Gateway log lines: `OCSF CONFIG:SERVICE_ENDPOINT_CREATED ...
  Service endpoint exposed s12-http/web -> 127.0.0.1:8081`, and a
  `INFO request{method=GET path="/" request_id=...}` line per service
  request on the 8080 listener (no payloads).
- **Conclusion (Q2):** with either mode, anyone who can reach the
  gateway's 8080 Service port — any pod in the cluster, and any
  bearer, or none — fetches the exposed UI. Network access is the only
  gate; there is no session, bearer or mTLS check. Invariant 4 is not
  satisfied by the raw URL.

### P5 — hypothesis B (Q4) — discarded

- The gateway never inspects the bearer (BP forwards; STRIP removes);
  there is no per-user authorization on service URLs. The gateway's
  OIDC checks apply to gRPC RPCs only (audience
  `agents-jukebox-gateway`; mTLS-only rejected). A gateway-gated URL
  would therefore be a *network-reachable* URL for every cluster
  workload and, once a Route fronts it, for every cluster user with
  the hostname — not a per-user gate. B is dropped unless the console
  is in front, which is hypothesis A.

### P4 / P6 — hypothesis A (Q3) — NOT RUN (blocked)

- Blocked on the user-built scratch image carrying `code-server`
  (decision 2026-11-03): the sandbox egress policy is deny-all, so the
  binary cannot be installed at runtime.
- The raw-URL half of A is proven: the console's service credential
  can expose/list, the exposed URL is reachable from the console pod
  and from any cluster pod, and the gateway routes by `Host` — so a
  reverse proxy in the console backend has everything it needs.
- Still to prove (resumed run): a session-gated proxied route
  (`isApiPath` covers `/api/*` only, `static.ts` reserves
  `/api`/`/term`/`/assets`), websocket upgrade survival ≥60 s through
  the proxy, cookie/path rewriting behaviour, 403 for a non-shared
  user, 401 for an absent session.

### P7 — lifecycle (Q5)

- Stop (`stopSandbox`): CR `SandboxSuspended`; `listServices` still
  returns all 5 endpoints with the same URLs; `curl` → **412**.
- Start (`startSandbox`): endpoints remain; before the workload's
  server is up → **502**; after the server starts in the new pod →
  200. The exposure re-adopts automatically; no re-expose needed.
- **Create-time exposure works**: `createSandbox {..., serviceExposures:
  [{service: "web", targetPort: 8081, authorizationMode: STRIP}]}`
  returned `serviceUrls: {"web":
  "https://default--s12-cre--web.openshell.localhost:8080/"}` and the
  endpoint routed (200) once ready. The raw wire field is
  `CreateSandboxRequest.service_exposures` (proto field 9); the
  curated client maps its `SandboxSpec.serviceExposures` onto it
  (`client.js`). This is the catalog→create path #113 needs.
- Recreate (delete + create) NOT run: sandbox deletion needs explicit
  user permission, and stop/start already answers the re-adoption
  question.

### P8 — network policy (Q6)

- No NetworkPolicy change was needed. `openshell-sandbox-workloads`
  is unchanged (ingress from `openshell.ai/boundary-role=supervisor`
  pods on `5500`; egress `[]`). The gateway reaches the exposed port
  by dialing **`127.0.0.1:<targetPort>` inside the sandbox** — the
  OCSF line records `-> 127.0.0.1:8081`, the app receives
  `Host: 127.0.0.1:8082`, and the gateway log shows `supervisor
  session: relay opened successfully sandbox_id=...` immediately
  before each service GET. Listening is not egress, so no egress rule
  is involved.

### P9 — cleanup state

- Sandboxes `s12-http` and `s12-cre` **stopped** (not deleted); the 5
  service endpoints persist (P7 shows they survive stop).
- Gateway values and server-cert SANs unchanged (no upgrade ran).
- Left behind in `aj-fresh`: pods `s12-curl` (Completed) and
  `s12-curl2` (Running, `sleep 3600`) created for the caller matrix —
  this run forbids `kubectl delete`, so the user removes them.
- Scratch under `logs/spike-s12/` (gitignored): probe scripts, chart
  values and extracted chart, the values file and
  `user-helm-command.txt`; client cert/key copies at mode 600 kept for
  the resumed run and to be removed at spike end.

### What did not work / open

- CLI auth against an OIDC-mode gateway (no token flag; `auth_mode:
  mtls` metadata) — use the SDK.
- The returned URL's default domain is the loopback
  `*.openshell.localhost`, unusable from a browser except on the
  gateway host; a browser-facing URL needs the wildcard SAN plus a
  wildcard passthrough Route (or the console proxy).
- Hypothesis B (gateway-gated URL) is discarded (see P5).
- Pending: wildcard-SAN upgrade + SAN re-read + Route admission (Q1
  completion), URL format under the apps domain, router-leg matrix
  cells, the A prototype incl. websockets (P4/P6).

### Commands used (re-runnable; secrets live in gitignored paths)

Run from `/workspace/apps/backend` (so the SDK resolves), with
`KUBECONFIG=/workspace/.kubeconfig`; the gateway is reached through
`kubectl -n aj-fresh port-forward svc/openshell 18080:8080`
(`https://127.0.0.1:18080`).

- Probe client: `OpenShellClient.connect({gateway, caCert, clientCert,
  clientKey, oidcTokenProvider: clientCredentials({issuer: <realm URL>,
  clientId: 'agents-jukebox-gateway', audience:
  'agents-jukebox-gateway', clientSecret: () => readFileSync(<secret
  path>)})})`, then `client.raw.exposeService({workspaceScope:
  {selection: {case: 'workspace', value: 'default'}}, sandbox,
  name, targetPort, domain: true, authorizationMode: <1|2>,
  requestId: crypto.randomUUID()})`. Cert material from
  `openshell-client-tls` and `agents-jukebox-oidc` was extracted to
  `logs/spike-s12/certs/` (mode 600, gitignored, never printed).
- Service request (cluster pod): `curl -sk --max-time 6 -H
  'Host: <svc-host>' https://<gateway-svc-ip>:8080/ -w
  '%{http_code}'`; bearer variants add `-H 'Authorization: Bearer
  <token>'` (bogus vs a Keycloak client-credentials token); the cert
  variant adds `--cert/--key`.
- Server in the sandbox: a perl `IO::Socket::INET` one-shot written
  through the SDK `exec` channel (`client.sandbox.exec(name, ['sh',
  '-c', <script>])`), logging the received `Authorization`/`Host`.
- Reads: `helm -n aj-fresh get values openshell -o json`; `helm show
  values oci://ghcr.io/nvidia/openshell/helm-chart --version 0.1.5`;
  `kubectl -n aj-fresh get secret openshell-server-tls -o
  jsonpath='{.data.tls\.crt}'` → python3 `cryptography` for the SANs;
  `kubectl -n aj-fresh get networkpolicy ... -o json`; `kubectl -n
  aj-fresh logs openshell-0` (OCSF + request lines).

## Design impact

Pending verdict; the evidence so far fixes the shape of #113 (10.7):

- **The raw URL must never reach a browser.** Both modes are
  network-gated only (P3 matrix). #113's "Open app" is therefore a
  console-proxied route under the session gate (hypothesis A), or 10.7
  is removed if the proxy cannot be proven.
- Reusable gateway facts for #113: the exposure is per sandbox + name
  with a numeric `authorizationMode` on the raw path; `SandboxRef.
  serviceUrls` and `ListServices` survive stop/start (412 while
  stopped, 502 while the workload is down); create-time
  `serviceExposures` publishes without a second RPC; routing is by
  `Host`, TLS is mandatory, and an SNI-less connection answers 502.
- Console changes still to be named by the verdict: the proxied route
  and its session gate (`auth/plugin.ts` `isApiPath` covers `/api/*`
  only; `static.ts` `RESERVED_PREFIXES` would swallow a new prefix),
  the websocket upgrade path (the single `term.ts` listener destroys
  non-`/term/` upgrades), and the harness-catalog fields
  (`exposedPort` + `serviceName`) that #90's migration must carry as
  nullable.

### P10 — resumed run (2026-11-08, gateway still 0.1.5; verdict completed)

Resumed after the cluster came back. The wildcard-SAN pkiInit upgrade was
**not applied** (server cert still lacks `*.apps.cluster-mbml9...`; the
user's helm run was the console release, not the openshell chart), so the
Q1 browser-URL leg stays closed pending that upgrade. What this run added:

- **P7b lifecycle re-run**: `stopSandbox` → `listServices` still returns
  all 5 endpoints (they persist); `startSandbox` → in-sandbox server
  restarted → `GET https://default--s12-http--web.openshell.localhost:8080/`
  via Host routing through the gateway svc → **200**. A post-restart 502
  wall was **root-caused as not-a-gateway-bug**: the relay dials
  `127.0.0.1:<targetPort>` inside the sandbox through the supervisor
  session, and the in-sandbox process had died with the stop (processes do
  not survive; the endpoint does). "Service endpoint is not reachable" =
  dead backing process, always.
- **P7c caller matrix re-confirmed**: `web` (STRIP) answers 200 with no
  bearer AND with a bogus bearer; `webbp` (BEARER_PASSTHROUGH) answers 200
  with no bearer — the gateway does not validate the bearer in either
  mode, which keeps invariant 4's failure for hypothesis B and makes the
  console session the only real gate (hypothesis A).
- **P4/P6 hypothesis A prototype built and leg-tested** (scratch, Node
  built-ins — `@fastify/http-proxy` is not installable in-container; the
  routing/auth shape is what the spike tests, the library choice belongs
  to 10.7):
  - no session → **401** (login required);
  - authorized console session (aj_session) → **200**, proxied
    container→gateway svc→relay→sandbox:8081 with Host rewriting;
  - stranger JWT (decodable, different sub) → **403** (the agent
    authorization gate, invariant 8);
  - websocket upgrade pass-through: the handler forwards `Upgrade`
    requests; an end-to-end 101 needs a ws-capable server on the sandbox
    port — the code-server sandbox (tomorrow) is the real target. The
    console's own `/term` bridge (ws through Node, session-gated,
    ticket-authed) already proves the mechanics in production code.

**Verdict (final): hypothesis A — the console reverse-proxies the exposed
service under the Keycloak session.** B is dead (invariant 4); A works for
HTTP with all three auth gates behaving. 10.7 stays in the phase.
Implementation notes for 10.7 (#113): map sandbox→agent id for the auth
check (the prototype hardcodes it), verify the session JWT with the real
`AUTH_SESSION_SECRET` instead of decode-only, `@fastify/http-proxy` with
`websocket: true` for the ws case, and re-run the ws leg against
code-server. The wildcard-SAN upgrade remains a **deployment nicety for a
direct browser URL** but is NOT required for A (the proxy terminates at
the console's own Route/origin).

### P11 — cleanup (2026-11-08, user-approved)

- Probe agent `probe92-a` deleted through the console API (`deleteData=true`
  → 204; its per-agent PVC removed, `team-data`/`rwo-claim` PVCs deleted).
- `s12-curl`/`s12-curl2` pods deleted; `workspace-default--s12-*` PVCs
  deleted; `s12-http`/`s12-cre` sandboxes stopped (gateway records only).
- The three old M9-era per-agent PVCs (`agent-25c29230…`, `agent-e0bba9d1…`,
  `agent-fe415477…`) are NOT probe artifacts — they belong to the deleted
  M9 agents; deletion left to the user (they predate this run).
- Scratch `logs/spike-s12/` (gitignored) retained: `proto-a.mjs` is the
  10.7 reference implementation sketch; certs at mode 600.
