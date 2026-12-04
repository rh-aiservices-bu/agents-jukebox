# S18 — Session channel transport

Status: run (2026-12-04, #345, M22) — verdict **dial-out**: a sandbox holds
an authenticated WebSocket to the edge-TLS Route through the supervisor proxy
and a provider substitutes the bearer credential in the handshake;
substitution is endpoint-scoped, not binary-scoped (the constraint for 23.4).
Exec stays for control frames only. Question, Assumption, Method and Success
criteria were committed before the run (cc7055ff).

## Question

Can a process inside an ocbox sandbox keep a long-lived, authenticated
outbound channel to the console, and if so in which shape? Four experiments,
all on OpenShell 0.1.11 on `aj-dev`:

1. **(a) Long-lived outbound WebSocket.** Does a `wss://<edge-TLS Route>/agent-channel/test`
   connection opened from inside a sandbox through the supervisor's egress
   proxy complete its TLS handshake (which certificate issuer does the Route
   present, and is it in the egress proxy's trust store), how long does it
   stay up with an application ping every 20 s, and after how long does the
   Route cut it when nothing is sent?
2. **(b) Credential substitution on the handshake.** When a provider profile
   declares `auth_style: bearer`, `header_name: authorization`, one endpoint
   on the Route host/443 with path `/agent-channel/**`, and `binaries` naming
   the client's executable, does the supervisor replace the
   `openshell:resolve:env:` placeholder in the sandbox with the real secret in
   the WebSocket upgrade's `Authorization` header? Which `protocol` value does
   the profile accept for a WebSocket upgrade (`websocket` per the SDK's
   `NetworkEndpoint` comment, or `rest` with `websocket_credential_rewrite`)?
3. **(c) Deny matrix.** With the same credential, what happens for another
   binary (`curl`), a path outside `/agent-channel/**`, and a second host —
   refused, or the placeholder sent unsubstituted?
4. **(d) Exec-stream fallback.** With the gateway's exec calls and no TTY, what
   is the round-trip latency of 100 small NDJSON frames, does the in-sandbox
   process die when the client side is killed, and does `setsid nohup` plus a
   Unix socket let a later exec re-attach?

## Assumption it gates

Milestone M23 builds the session layer on this answer: #353 (23.3, channel
endpoint and per-agent credential), #354 (23.4, sandbox composition and harness
catalog) and #379 (27.2, files). If dial-out works, the sandbox dials the
console with a per-agent credential held as an OpenShell provider; if it does
not, frames travel over the exec stream and bulk file transfer needs another
path (#36 forbids bulk data on exec).

## Method

Environment: OpenShell CLI 0.1.11 registered `--local` against
`https://127.0.0.1:18080` (port-forward `svc/openshell` in `aj-dev`, mTLS
trust anchor from Secret `openshell-client-tls`, OIDC client
`agents-jukebox-gateway`), one sandbox at a time, cluster lock around live
gateway commands, no cluster deletes.

0. **Egress preflight** (`docs/architecture/deployment.md` § Sandbox egress),
   mandatory before any network row: allowed `example.com:443` →
   `CONNECTED`, `policy.local:80` → `POLICY_LOCAL`, no `panicked` line. The
   recipe's `sandbox delete` is replaced by `sandbox stop` + a cleanup entry.
1. **Echo endpoint.** Namespace `m22-s18`; a Node 26 slim pod running a raw
   RFC6455 echo server (ConfigMap script) that logs one JSON line per upgrade
   with `sha256(Authorization)` and never the header value; Service; two
   edge-TLS Routes served by the same pod — one with a 70 m haproxy timeout
   for the long hold, one with no timeout annotation for the idle test.
   Record both Route hosts and the certificate issuer.
2. **Agent.** Create one ocbox agent through the console API as a test user
   (origin header `AUTH_PUBLIC_URL`), start it, and allow the Route host
   through `PUT /api/agents/:id/config` `allowedHosts`.
3. **(a)** Upload a raw-TLS WebSocket client (Node, no dependencies) to
   `/sandbox/home` and run it: 60 minutes, app ping every 20 s; then a second
   run without pings. Record the TLS protocol/authorization, the handshake
   status, and the close time.
4. **(b)** Write `m22-s18-channel` profile (`protocol: websocket`, endpoint
   Route host:443 `/agent-channel/**`, `binaries` = the sandbox's real `node`
   path, credential env `M22_CHANNEL_SECRET`), `profile import --global`,
   `provider create --type m22-s18-channel`, `sandbox provider attach` to the
   same sandbox. Connect with `Authorization: Bearer $M22_CHANNEL_SECRET`
   (the placeholder). Compare the digest the echo server logged with
   `sha256("Bearer " + secret)` computed locally; record the placeholder
   string the sandbox env holds. This absence of a console path to an
   arbitrary provider is itself a finding for #353/#354.
5. **(c)** Repeat with `curl` as the connecting binary, with a path outside
   `/agent-channel/**`, and with a second host.
6. **(d)** From a scratch script outside the product, use the gateway's
   `execStream` to start a no-TTY process that echoes NDJSON; measure 100
   frames; kill the client and record survival; retry with `setsid nohup` and
   a Unix socket in `/tmp`, then re-attach from a second exec.
7. Choose the transport and state its consequences for #353, #354, #379.

## Success criteria

- (a) a measured hold duration, the Route certificate issuer, and the idle
  cut-off time (or "no cut within N minutes").
- (b) two equal SHA-256 digests, or a clear negative result, plus the working
  `protocol` value and the exact placeholder seen in the sandbox env.
- (c) one row per denied case with the observed behaviour.
- (d) a latency figure and a clear answer on process survival and re-attach.
- A verdict naming one transport: dial-out, exec, or hybrid (with what uses
  which).
- `docs/project/lessons.md` gains a `## Session channel (S18, 2026-12-04)`
  section; markdownlint passes; every link resolves; no secret appears in the
  record.

## Findings

**Date:** 2026-12-04 · **Cluster:** `aj-dev` · **Gateway:** OpenShell 0.1.11
(CLI 0.1.11, tarball sha256 `2e967c253b3dcd1a2e8a46d1fba87204e47959c3afa4bea5bd53d48e57481c00`)
· **Sandbox:** console-created ocbox agent `m22-s18-channel`
(`agent-e12a5a4152ee4`, image `quay.io/guimou/ocbox:1.19.3-1@sha256:da104761…`,
node `/usr/bin/node` → `/usr/bin/node-24`, v24.18.0).

### Egress preflight (before every network row)

The recipe in `docs/architecture/deployment.md` § Sandbox egress was run with
the probe renamed `m22-egress-probe`; the recipe's final `sandbox delete` was
replaced by `sandbox stop` (this run deletes nothing). First attempt:
`example.com:443` → `Permission denied`, `policy.local:80` → `POLICY_LOCAL`,
no `panicked` line. The applied policy named `/bin/bash`; the probe image's
`/bin` is a symlink to `usr/bin`, so the **binary identity is
`/usr/bin/bash`** and the rule did not match. After adding
`--binary /usr/bin/bash` (`policy update`, live) the same exec returned
`CONNECTED` and `POLICY_LOCAL`. **Finding:** the published preflight recipe's
`binaries: [/bin/bash]` is wrong on this image; use the real path.

### (a) Outbound WebSocket

- TLS handshake from inside the sandbox: **TLSv1.3, `authorized: true`**. The
  Route certificate issuer is **Google Trust Services** (`commonName WR1`,
  `notAfter Feb 19 12:52:30 2027 GMT`) — a public root, so the egress proxy's
  trust store accepts it. The console Route itself presents the same issuer.
- The WebSocket upgrade returns `HTTP/1.1 101 Switching Protocols` through
  the supervisor proxy and frames echo both ways.
- The console's own Route (`agents-jukebox`) carries
  `haproxy.router.openshift.io/timeout: 130s`; the spike Route used a 70 m
  annotation for the long hold.
- **60-minute hold, application ping every 20 s.** The connection opened at
  13:52:37 UTC and was still open at `ms=3600663` (60 min 0.7 s), with every
  ping echoed; the last captured frame is `14:52:57.942Z`, and no close line
  appears in the 60-minute window; it was still open at `ms=3760690`
  (62 min 41 s) when the agent was stopped for S19's Stop/Start row. A TLS
  handshake, a `101` and every 20-second ping/echo went through the
  supervisor proxy with no disconnect.
- **Idle hold, no traffic at all**, on a second Route for the same service
  **without** the 70 m annotation (platform default): the connection stayed
  open for `ms=2100043` (35 min 0.04 s) and closed on the client's own
  duration timer (`duration-reached`), `idleSeconds=2100.043`. No Route or
  proxy cut inside 35 minutes. The console's own Route carries
  `haproxy.router.openshift.io/timeout: 130s`; a WebSocket is not an idle
  HTTP response, and this measurement says the 130 s value does not cap a
  silent channel inside 35 minutes on the default Route either.

### (b) Credential substitution on the WebSocket handshake

Profile `m22-s18-channel` (`auth_style: bearer`, `header_name:
authorization`, endpoint `<route host>:443` path `/agent-channel/**`,
`protocol: websocket`, `binaries: [/usr/bin/node-24, /usr/local/bin/node]`)
imported `--global`; the sandbox environment then held
`M22_CHANNEL_SECRET=openshell:resolve:env:v955283732613187375_M22_CHANNEL_SECRET`.

The client sent `Authorization: Bearer <placeholder>`; the echo server logged
`authSha256` `3db0219e3bf8e6f3a3d9abc460a4216325944485298a50a2fe74f810dec971fd`.
Locally, `sha256("Bearer " + secret)` is the same digest. **Substitution
works on the WebSocket upgrade**, scoped to the profile's host and
`/agent-channel/**`, with `protocol: websocket` accepted by the profile.

Two operational facts:

- `sandbox provider attach … --wait` installs credentials and environment for
  **future processes** on a running sandbox (`Installed: credentials=true,
  policy=true, future process environment=true`); no restart was needed.
- The CLI's `provider create --credential` key is the **environment-variable
  name** (`M22_CHANNEL_SECRET`), not the profile's credential name
  (`api_key`); the profile name is read from `--type`.

### (c) Deny matrix

| Case | Observed | Interpretation |
| --- | --- | --- |
| other binary: `curl` with the placeholder and a WebSocket upgrade | `101`, and the echo digest **equalled the secret digest** | **not refused; substitution still happened** — see below |
| path outside `/agent-channel/**`: node client to `/other` | `HTTP/1.1 403 Forbidden` at the handshake | path scope enforced |
| second host: node client to `example.com/agent-channel/test` | `EACCES 198.18.0.3:443` at connect | no rule for that binary+host; denied |

**Finding (security-relevant):** substitution is scoped to the provider's
host and path, **not to the profile's `binaries`**. `curl` is not in the
channel profile's binary list, yet it reached the same host through the
console's `agent-allow` rule (which lists `curl`) and its header was
substituted with the real secret. The `binaries` list governs *network
authorization*; any binary that can reach the endpoint through any rule
receives the credential. M23's channel design must therefore keep the channel
host+path unreachable by every other rule (or bind the credential to a host
no user rule can name); the console's user-supplied `allowedHosts` is enough
to expose it otherwise.

### (d) Exec-stream fallback

- **Latency, no TTY, 100 small NDJSON frames** through
  `execInteractive({tty:false})`: min 56.55 ms, median **57.95 ms**, p95
  59.26 ms, max 81.07 ms, mean 58.36 ms. Fine for control frames; far too
  slow and too chatty for message streaming or bulk data (as #36 already
  says).
- **Survival and re-attach:** a `setsid nohup` process survives the exec
  session that started it (a timestamp loop and a Unix-socket NDJSON echo
  server kept running); a later exec re-attached over `/tmp/s18.sock` and
  measured 10 frames at median **0.21 ms** (max 2.51 ms) — the exec RPC is
  the tunnel, not the per-frame cost. One detached WebSocket client did die
  with its socket ~4.5 s after the exec that started it ended (no close
  reason); a repeat stayed up past 12 s, and clients hosted by tmux (started
  at sandbox boot) survived. **Conclusion:** supervision matters — a bare
  `setsid nohup` from a one-shot exec is not a stable home for the session
  host; tmux (or the image entrypoint) is.
- **Established connections are cut by provider/policy changes:** the
  60-minute hold was closed ~9 s after a second provider was attached to the
  sandbox (policy/credentials update). The session host must reconnect after
  any provider or policy change; M23's reconnect/journal requirement covers
  this.

## Cleanup

Nothing was deleted on the cluster (the run rule). The echo endpoint's
Deployment was scaled to 0 after the holds, so nothing keeps answering; the
objects remain for the owner:

- Namespace `m22-s18`: Deployment `ws-echo` (replicas 0), Service `ws-echo`,
  Routes `ws-echo` (70 m timeout annotation) and `ws-echo-default` (platform
  default), ConfigMap `ws-echo-script`. Delete with
  `oc delete namespace m22-s18`.
- Gateway sandbox `m22-egress-probe` (the preflight probe, **stopped**, not
  deleted): `openshell sandbox delete m22-egress-probe`.
- Console agent `m22-s18-channel` / sandbox `agent-e12a5a4152ee4` (also used
  by S19): delete through the console API, then let the console clean the
  sandbox.
- OpenShell providers `m22-s18-channel`, `m22-s18-idle`:
  `openshell provider delete m22-s18-channel m22-s18-idle`.
- Global provider profiles `m22-s18-channel`, `m22-s18-idle`:
  `openshell profile delete m22-s18-channel m22-s18-idle`.
- Host-side scratch: `/workspace/logs/m22/` (scripts, cookies, the write-only
  scratch secret `.s18-secret`, the OIDC client secret file) is gitignored and
  ephemeral; remove it with the container.

No sandbox carrying `agents-jukebox.io/kind=agent` other than the spike's own
was created, started, stopped or modified; the gateway config was not edited.

## Verdict

**Dial-out.** A session host inside an ocbox sandbox can hold an
authenticated WebSocket to the console's Route through the supervisor proxy,
and the OpenShell provider substitutes the per-agent bearer credential in the
handshake. The exec stream is the fallback for control frames and bootstrap
only.

| Question | Answer | Evidence |
| --- | --- | --- |
| (a) long-lived outbound WebSocket | **yes** — TLSv1.3 with a public issuer, `101`, 60 min with pings, 35 min idle with no traffic | the two holds above; Route certificate issuer |
| (b) credential substitution on the handshake | **yes** — `protocol: websocket`, host+path scoped (`/agent-channel/**`), digest equality; provider attach applies live | digest `3db0219e…` equals `sha256("Bearer "+secret)`; env holds the `openshell:resolve:env:` placeholder |
| (c) deny matrix | path outside the glob → `403`; another host → `EACCES`; **another binary allowed by another rule still receives the substituted secret** | the three rows above |
| (d) exec fallback | works for small frames, median ~58 ms/frame; detached processes survive and a Unix socket re-attach is ~0.2 ms/frame; supervision matters | latency and re-attach measurements |

Consequences for the dependent items:

- **#353 (23.3, channel endpoint and credential).** The channel is a
  WebSocket on the console's raw upgrade listener with a per-agent provider
  credential, `protocol: websocket` and the endpoint path as the unit of
  scope. The credential is endpoint-scoped, so the endpoint must be exclusive
  (see #354); the console must verify the per-agent credential before any
  frame. A provider or policy change cuts the channel (~10 s), so reconnect is
  load-bearing.
- **#354 (23.4, sandbox composition).** The composer adds the console host
  and the channel path as a **platform rule for the session-host binary
  only**, and must refuse every other rule source naming that host: user
  `allowedHosts`, approved/advisor chunks, shared-provider hosts and the
  `['*']` ceiling. Otherwise any harness binary that can reach the endpoint
  receives the secret (the curl row).
- **#379 (27.2, files).** File transfer uses the channel, never the exec
  stream: ~58 ms per small frame and the exec-session lifetime make exec
  unusable for bulk data (#36).
