# Deployment — agents-jukebox

This is the install runbook. One install = one namespace holding the
OpenShell gateway release and the console release. Following
[§ Install order](#install-order) top to bottom in a fresh namespace
reaches a working login. Cluster-wide prerequisites below are installed
once per cluster, not per namespace. See the [architecture overview's
Deployment topology](overview.md) section for the conceptual picture.

## Console topology

The optional Telegram bot is one more dial-out Deployment, not part of the
console Service (#390): nothing connects to it, it polls `api.telegram.org`
and calls the console Service. See § Telegram notifications channel below.

One namespace `$NS` holds:

- the gateway release `openshell` (StatefulSet/Service `openshell`, gRPC
  on 8080 h2+TLS; the certgen hook creates `openshell-client-tls` in this
  namespace; sandboxes run in the same namespace);
- the console release `agents-jukebox` (ServiceAccount, Role,
  RoleBinding `agents-jukebox-console`; ConfigMap
  `agents-jukebox-shared-env`; Services
  `agents-jukebox-console` (3000) and `agents-jukebox-postgresql` (5432);
  Deployment `agents-jukebox-console` (container `console`, readiness
  probe `/api/ready`, liveness probe `/api/health`); StatefulSet
  `agents-jukebox-postgresql`; NetworkPolicy
  `agents-jukebox-postgresql` (ingress 5432/TCP from the console pod only,
  default on — `postgresql.networkPolicy.enabled`, #100); Route
  `agents-jukebox`; ResourceQuota `agents-jukebox-storage` (optional,
  off by default in the chart, turned on by dev-install —
  `storageQuota.*`, #139) — one image
  `quay.io/rh-aiservices-bu/agents-jukebox:<tag>` serving `/api/*`, the
  `/term/:agentId` websocket and the built SPA (SPA fallback for other GET
  paths, hashed `/assets/*` cached immutable, `index.html` `no-cache`).
  Values live under `console.*`; a stale `backend.*`/`frontend.*` overlay
  fails the render.

The optional console-next demo (#522, M36/S25) adds, only when
`consoleNext.enabled=true`, one static Deployment
`<release>-console-next` (nginx, port 8080, `/next/healthz` probes,
read-only root, no ServiceAccount token), one ClusterIP Service and one
Route on the **console Route's host** at path `/next`. The console Route
stays hostless and pathless; OpenShift serves the most specific path, so
`/next` and `/next/*` reach the static image and everything else stays on
the console. The app therefore shares the console's origin: the session
cookie, the Origin checks, `/api` and `/term` work unchanged, and the
static container never sees an API request (its fallback is a 404). The
image is built from `apps/console-next/Containerfile`; the live runbook
is [`../development/console-next-demo.md`](../development/console-next-demo.md).

Harness images: the six catalog rows start from `DEFAULT_HARNESS_CATALOG`
(`apps/backend/src/config.ts`). All six harnesses are built and
published by `.github/workflows/harness-images.yml` from `images/<key>/`
to `quay.io/rh-aiservices-bu/agents-jukebox-images/<key>` only after the
contract check passes; ocbox, hmbox, cxbox (#384), ccbox (#385), qcbox
(#386) and ompbox (#387) additionally carry the session host from #352's
digest-pinned image and the entry-16 main-process wrapper; cxbox and ccbox
also carry their pinned ACP adapters (Codex and Claude Code respectively;
ccbox's adapter runs the image CLI as its SDK child via
`CLAUDE_CODE_EXECUTABLE`), qcbox's qwen is its own ACP server, and ompbox's
omp is its own ACP server behind the `ompbox-session` wrapper that carries
the required model flag. All six catalog rows declare chat. The console consumes them
through the full
`tag@sha256:<digest>` pin, and a deploy does not re-seed catalog rows (the
seed is `ON CONFLICT DO NOTHING`), so an existing install switches a row
through `PUT /api/admin/harnesses/:key`. See
[`harness-image-contract.md`](harness-image-contract.md) and
[`../../images/README.md`](../../images/README.md).

### Pre-pulling the catalog pins (#509)

A pin change or a fresh node otherwise pays the image pull inside the user's
first start; the warm path never touches it (spike S23). The chart carries an
OPT-IN pre-pull — `prepull.enabled` (default `false`) and `prepull.images` (an
operator list of full digest-pinned refs) — so the default render's object set
stays unchanged. With `prepull.enabled=true` the chart renders one DaemonSet
`<release>-prepull` on every node; the `operator: Exists` toleration covers a
single-node cluster whose only node is the control plane. Each listed pin is an
initContainer with `imagePullPolicy: IfNotPresent` and a no-op command (the
kubelet pulls it before running it), and one hold container keeps the pod
Running on the first pin, so no image beyond the pins is introduced. The pod
mounts no volumes, uses no host namespaces, has no privileges and no
ServiceAccount token, and requests 10m CPU / 16Mi memory per node. A ref
without `@sha256:<64 hex>` fails the render: the digest is the supply-chain
guarantee (invariant 5).

The pins to pre-pull are the release's **live catalog** — the `harnesses`
table, which an administrator updates (audited, #194). The compiled shipped
defaults in `DEFAULT_HARNESS_CATALOG` are only the startup seed and may differ.
The live pins on `aj-dev` (read 2026-12-09):

- `ccbox` — `quay.io/rh-aiservices-bu/agents-jukebox-images/ccbox:2.1.303-49@sha256:ad3edea6c3c61d617eb895aab583fd46ca3f0f6f6ebb2d0ce6fc224eec04046a`
- `cxbox` — `quay.io/rh-aiservices-bu/agents-jukebox-images/cxbox:0.163.0-44@sha256:a6ee6fd0a7929b25005168b5448f975eba23983b2b257c1bad0d9505aa5fb63e`
- `hmbox` — `quay.io/rh-aiservices-bu/agents-jukebox-images/hmbox:0.19.0-53@sha256:57f53a4f046c04fb9e3ac429ac9445f734b0ecb9f8777dd70e52034ecbc5fe0e`
- `ocbox` — `quay.io/rh-aiservices-bu/agents-jukebox-images/ocbox:1.19.3-50@sha256:12ae8e3e4d2388426eb5d139b2fcde0ad56a93358a0632e09e5f01c610b9ed5d`
- `ompbox` — `quay.io/rh-aiservices-bu/agents-jukebox-images/ompbox:18.12.2-48@sha256:193f112a80191e76e4b37b23de101f4783b501707614704601f51b2fc7c8dad6`
- `qcbox` — `quay.io/rh-aiservices-bu/agents-jukebox-images/qcbox:0.29.6-47@sha256:5c81b1434e24fc57b3b3b97279a1c6b5888a1ddf3019507ccc4c0a1ed9bb45aa`

A catalog change moves these, so re-read the live list before rendering (the
DB read needs an enabled row per key; the `config.ts` grep shows the shipped
defaults, which are NOT the live catalog):

```bash
kubectl -n aj-dev exec agents-jukebox-postgresql-0 -- \
  psql -U agents_jukebox -d agents_jukebox -tAc \
  "select key, image from harnesses where enabled order by key"
grep -oE "quay\.io/rh-aiservices-bu/agents-jukebox-images/[^']+" apps/backend/src/config.ts
```

Owner-run steps (Helm is owner-run; `infra/dev-install` never writes these
values):

1. Put the pins in a values overlay of your own, e.g.
   `prepull-values.yaml` (the digest-pinned refs from the live list above):

   ```yaml
   prepull:
     enabled: true
     images:
       - quay.io/rh-aiservices-bu/agents-jukebox-images/ccbox:2.1.303-49@sha256:ad3edea6c3c61d617eb895aab583fd46ca3f0f6f6ebb2d0ce6fc224eec04046a
       # ...the other five live pins...
   ```

2. Install or upgrade the release with that overlay. Capture the live values
   first and pass BOTH files with `--reset-values` (never `--reuse-values`:
   it resurrects a previous deploy's stale values); `--force-conflicts` covers
   a console-next image field that was set with `kubectl set image`:

   ```bash
   helm -n "$NS" get values agents-jukebox -o yaml > values-before-prepull.yaml
   helm -n "$NS" upgrade agents-jukebox infra/helm/agents-jukebox \
     --reset-values -f values-before-prepull.yaml -f prepull-values.yaml \
     --force-conflicts
   ```

3. Verify: `kubectl -n "$NS" rollout status ds/agents-jukebox-prepull`, then
   `kubectl -n "$NS" get pods -l app.kubernetes.io/component=prepull` shows
   one Running pod per node.

Rollback is `helm -n "$NS" rollback agents-jukebox <previous-revision>`. A
later `install.sh console` (a `--reset-values` upgrade) drops this manual
overlay; re-apply it with `--reuse-values -f prepull-values.yaml` or repeat
step 2.

A changed pin means re-rendering with the new list: the DaemonSet rolls and the
kubelet pulls the new ref on every node. Dropping a pin, or setting
`prepull.enabled=false`, stops caching it — the chart never prunes an image
that is already on a node. Node disk budget: the six shipped pins are 321–471
MiB compressed each (~2.5 GiB resident on every node). The live S23 cold-node
rows stay OWED until a fresh, image-less node exists; a rendered DaemonSet
listing every catalog pin is #509's merge bar.

Cluster-scoped, installed by the charts but not held in `$NS`:

- the gateway chart's `ClusterRole`/`ClusterRoleBinding`
  `openshell-node-reader-$NS` (creating them needs the cluster-admin
  grant in § Prerequisites);
- the console chart's `ValidatingAdmissionPolicy` +
  `ValidatingAdmissionPolicyBinding`
  `<release>-<namespace>-console-pvc-guard` (the console's PVC write
  boundary, #256; the name carries the namespace because a cluster-scoped
  object cannot be per-namespace, so two releases in two namespaces never
  collide).

Traffic:

- browser → Route → console;
- browser **and** console pod → Keycloak issuer (discovery, token
  exchange, JWKS) — the issuer host must resolve and be reachable both
  from a browser and from inside the cluster;
- console → gateway gRPC with the mTLS client cert **and** the OIDC
  bearer (client credentials of `agents-jukebox-gateway`);
- console → PostgreSQL 5432 (the only admitted ingress to the database, #100);
- `console`-owned `maasProxy` (only when `maasProxy.enabled=true`) →
  `sharedEnv.data.JUKEBOX_LLM_BASE_URL` (MaaS) over HTTPS; and a sandbox →
  the proxy Route → the proxy (the proxy itself never calls the gateway);
- console → Kubernetes API (`get` on the shared-env ConfigMap;
  `get`/`create`/`delete`/`patch` on `persistentvolumeclaims` in the
  release namespace for the per-agent volumes, #79 — see
  `console-role.yaml`). The PVC **writes** are bounded by admission, not by
  RBAC: the cluster-scoped ValidatingAdmissionPolicy +
  ValidatingAdmissionPolicyBinding `<release>-<namespace>-console-pvc-guard`
  (#256), bound to the release namespace and matching exactly this release's
  console ServiceAccount, denies every create/update/delete
  (`failurePolicy: Fail`, action `Deny`) unless the claim is named `agent-*`
  and carries the `agents-jukebox.io/agent` label — on DELETE the existing
  object is checked, so the agent and kept-volume deletes are unaffected,
  while `data-<release>-postgresql-0` and the gateway's `openshell-data-*`
  claims are out of reach. What it does not close: `get` stays
  namespace-wide (agent names are dynamic and the admin shared-volume
  registration reads an arbitrary claim name; RBAC cannot name-scope
  either), so a compromised console can still READ PVC metadata; and
  `create` cannot be name-scoped in RBAC, which is why the Role's verbs are
  unchanged.

Mounted Secrets (file paths, invariant 3 — never a value):

| Secret | Mounted at |
|---|---|
| `openshell-client-tls` | `/etc/openshell-client/*` |
| `agents-jukebox-oidc` | `/etc/openshell-oidc/client-secret` |
| `agents-jukebox-postgresql` (or `agents-jukebox-db-url`) | `/etc/agents-jukebox-db/*` |
| `agents-jukebox-session` | `/etc/agents-jukebox-auth/session-secret` |
| `agents-jukebox-console-client` (confidential mode only; the console **web** client's secret) | `/etc/agents-jukebox-auth/client-secret` |

**Multi-replica (#271).** The chart's `replicaCount` defaults to `1`, but
the console supports `2` replicas: the session is an HttpOnly signed cookie
with no server-side state, `/term` tickets are shared (#101, PostgreSQL
`term_tickets`), lifecycle is a PostgreSQL-leased reconciler (#372,
ADR-018), and the three per-pod facts that used to forbid it are now
shared:

- **configuration/delete/credential/approval locks** (`#179`) — a
  PostgreSQL session advisory lock on `hashtext(key)` once the bootstrap
  calls `configureAgentLockPool` (the in-process FIFO chain stays the
  DB-free test path). Two pods cannot both hold one agent's write lock;
  cross-pod acquisition order is not FIFO, which the invariant does not
  need;
- **session channel delivery** — the channel lives on one pod; another
  pod's `requestDrain` announces `drain:<agentId>` on `jukebox_channel`,
  the holding pod runs its ordered outbox walk, and the one one-way frame
  safe for every host generation (`revoked`; never one carrying a
  credential) is written to `channel_frames` (migration `042`) and drained
  by the holding pod in id order. A permission decision is an outbox row: the deciding pod announces
  the agent and the holding pod's walk delivers it. A lost notice is repaired by the 30 s poll;
- **session events** — `jukebox_session_events` carries the session id, its
  seq and a pod id (the pod id stops the publisher re-reading its own
  write); every other pod loads that row and delivers it to its local
  streams, and a lost notice is repaired by the stream's backlog read;
- **revocation** — a share replacement closes this pod's sockets and
  streams, then announces `access:<agentId>`; every other pod re-decides
  its own attachments within the same bound.

**Rolling upgrade.** During a rollout an old pod (pre-#271) and a new one run
side by side: the old pod neither announces nor listens, so a command it
accepts for a channel on the new pod, and a revocation it performs, are
reconciled by the NEW pod's 30 s outbox and revocation polls; the reverse (a
new pod accepting while the channel reconnects to the old one) follows the
same polls. No mixed-version pod pair loses a stored event — the stream's
backlog and its heartbeat max-seq check repair a notice the old pod never
sent.

Remaining per-pod facts, documented rather than hidden: the terminal and
stream **caps** (`socketsByAgent`/`socketsBySub`, `term/term.ts`,
`sessionMaxStreams*`) are per pod, so `replicaCount: 2` doubles the
effective total (2× the chart's value); the **file-transfer** chunk path
(`sendAsync`) and the **save-point / memory request-reply** path are
local-pod only — the host's reply frame lands on the pod holding the
channel, where that pod's broker has the waiter, so both must start on the
channel pod and another pod answers their typed refusal (a file 502, a
memory operation `io`) instead of a hang or a partial stream — a memory
**remote** change is saved on any pod but reaches a live host only from the
channel pod (another pod's host reads it at its next hello; the frame is
never relayed, because a host built before #381 closes on it); the
**reconciler's #373 live-channel proof** (`has`/`connectedSince`) is per pod
— the lease holder may not hold the agent's channel, so a redundant exec is
possible in that window (the DB presence tier the idle rules read is the
cross-pod signal); the **boot-time session tier clear** runs once per pod and
can transiently clear a tier another pod wrote until that agent's next
status event; and the terminal-attachment registry stays in-process (the DB
guard is the cross-replica safety — ADR-018's residual). The gateway's admission
ceiling (#145) applies per service principal, shared by both pods.
Kubernetes' default RollingUpdate runs old and new pods side by side
during a rollout; that window is now safe for the four shared facts
above.

`repos-pvc`: the Phase 0–2 shared claim is no longer rendered (removed in
M8 item 8.7, #83); an upgraded install keeps it orphaned until an
operator deletes it, see
[§ Upgrading a release that rendered `repos-pvc`](#upgrading-a-release-that-rendered-repos-pvc).

## Console security headers (#266)

Two layers, each owning what only it can set:

| Layer | Header(s) | Where |
|---|---|---|
| Router (edge TLS) | `Strict-Transport-Security: max-age=31536000` | Route annotation `haproxy.router.openshift.io/hsts_header`, `templates/route.yaml` |
| Console backend | `Content-Security-Policy`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` | one app-wide Fastify `onSend` hook (`apps/backend/src/security-headers.ts`) on every reply: `/api/*`, the SPA document, `/assets/*` and the unified 404 |
| console-next image | the same four headers, with `frame-src 'self'` instead of `'none'` (it embeds the sandbox shell) | `apps/console-next/security-headers.conf`, included by every `/next/*` location; hashed assets immutable, documents/themes/examples `no-cache` |
| console-next sandbox page | `sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; frame-ancestors 'self'` | `location = /next/sandbox.html` in `apps/console-next/nginx.conf` |

The console-next sandbox policy is the preview boundary (#522): the app
embeds `/next/sandbox.html` with `sandbox="allow-scripts"` (no
`allow-same-origin`, so the document runs in an opaque origin), and the
served page's own CSP allows inline report scripts and data/blob images
only — every external origin is blocked. The app posts documents only to its
own frame's `contentWindow`; the shell accepts messages only from its
parent and never forwards a blocked URL (invariant 9).

HSTS belongs to the router because the Route terminates TLS and the console
serves plain HTTP behind it — a browser ignores HSTS received over HTTP.
`max-age=31536000` only: the Route host is router-assigned under the cluster's
shared `*.apps` wildcard (`spec.host` stays omitted for the Keycloak redirect
pattern), so `includeSubDomains` would push the policy onto sub-hosts of a
cluster-assigned name this chart does not own, and `preload` is an effectively
irreversible submission to the browsers' preload lists that would outlive the
release. Neither is a value: like `spec.tls.termination`, this is a fixed
policy, not an operator knob.

The CSP is console-scoped, not a generic one:

`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
img-src 'self' data:; font-src 'self' data:; connect-src 'self';
object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none';
form-action 'self'`

- `script-src 'self'`: the Vite build emits one external module script; the
  app has no inline script and no `eval`/`new Function`.
- `style-src 'unsafe-inline'`: xterm injects `<style>` elements at runtime and
  both xterm and PatternFly set inline style attributes. There is no nonce —
  the document is a static file, and a style nonce would make `'unsafe-inline'`
  ignored, breaking the terminal.
- `connect-src 'self'`: every API call is a same-origin `fetch`; the terminal
  socket is `wss://<route-host>/term/<id>`, i.e. the same origin.
- `frame-ancestors 'none'` with `X-Frame-Options: DENY` as the legacy
  companion; `base-uri 'none'` (no `<base>`), `form-action 'self'` (no forms;
  login is a top-level navigation), `object-src`/`frame-src 'none'`.
- No `report-uri`/`report-to` and no collector; violations are read from the
  browser devtools console in the #266 browser row.

Issue #113 (a harness web UI proxied under the console origin) must ship its own
per-path policy for that surface; do not widen this console policy for it.

Development is unaffected: `pnpm dev` serves the SPA from Vite (5173, no CSP
header) and proxies `/api` and `/term/` to the backend (`apps/frontend/vite.config.ts`);
the header ships with the single image that serves `apps/frontend/dist`.

## MaaS translating proxy (#230, #125)

OPT-IN, default OFF. Two independent request/response mismatches between a
harness and MaaS's vLLM build are answered here: vLLM's
Anthropic-compatible route rejects Claude Code 2.1.303's inline
`role:"system"` message entry with a 400 `literal_error` (#227), and codex
0.172 speaks the OpenAI **Responses** wire API, whose tool-call turn never
completes against MaaS's `/v1/responses` (#125) while
`/v1/chat/completions` is reliable (qcbox/ocbox/ompbox). The proxy is the
request-shape fallback that keeps both harnesses working independently of
the MaaS release schedule. It is two transforms (a hoist and a
Requests↔chat translator), one fixed upstream and three routes — never a
general API gateway.

What it is: a second Deployment of the console image whose entrypoint is
`node apps/backend/dist/maas-proxy.js` (shipped by the image's wholesale
`COPY apps/backend/dist`, so no Dockerfile change). It serves exactly
`GET /health` (unauthenticated on purpose — the kubelet probes it, and the
Route's `/maas` path prefix keeps it off the internet),
`POST /maas/v1/messages` (#230) and `POST /maas/v1/responses` (#125) — both
bearer required; any other method on those paths is 405 `Allow: POST`, any
other path 404. The messages body is held as exact bytes: the proxy hoists
every inline `role:"system"` entry into the top-level `system` field (an
existing `system` first, hoisted content after it, message order preserved)
and forwards the original bytes unchanged when nothing is hoisted; a
malformed body answers 400 locally with no upstream call. The
`Authorization` header is inspected only for the `Bearer` scheme prefix —
any other scheme is answered with a local 401 and no upstream call — and is
then forwarded verbatim: never decoded, logged, stored or cached. The proxy
validates no key (a wrong bearer is MaaS's own 401, relayed). One structured
`maas-proxy request` line per request carries method, the route template
(never the caller's URL), status, duration, byte counts and — on the
messages path — whether the body was transformed; the responses path logs
its own fixed set (`toolCalls`, `textBytes`, `droppedItems`, `streamed`,
`upstreamStatus`) instead. A 502/504 adds a status-only warning. The
upstream status and an allowlist of response headers (`content-type`,
`cache-control`, `retry-after`, and `request-id`/`x-request-id` only when
the value is a plain id — a CR/LF-bearing value is dropped on both paths)
reach the client, the body is streamed so SSE survives, and an upstream 3xx
is refused with the proxy's own 502 (no `Location`, no redirect following).

### Usage metering hand-off (#388)

`usage.ingestSecret.secretName` + `.secretKey` (an existing Secret in the
release namespace) and `usage.mountPath` mount that Secret, by name only,
into both the console and (with `maasProxy.enabled`) the proxy; the env
carries the file PATH only — `USAGE_INGEST_SECRET_PATH` for both, and
`USAGE_INGEST_URL=http://<release>-console:<port>/internal/usage/maas` for
the proxy. With `secretName` empty (the default) both env vars are absent:
the console's ingest route answers a constant 404 and the proxy starts no
flusher. When set, the proxy meters only 2xx turns, aggregates per UTC
day/model in memory (bounded: 256 keys and 8 pending batches, dropping the
oldest with a count-only log) and flushes every 15 s
(`USAGE_FLUSH_INTERVAL_MS`, the compiled default — not a chart key) and on
shutdown; a failed flush retries the SAME batch id, so a lost HTTP response
counts once, and repeated failures back off (1, 2, 4, 8 … skipped ticks,
capped at 20 ticks ≈ 5 min) so a permanent 401/404 does not warn every
tick. A crash loses at most the unflushed window. Create the Secret once,
e.g.:

```sh
oc create secret generic agents-jukebox-usage \
  --from-literal=ingest-secret="$(openssl rand -base64 48)"
```

### Responses path (#125)

`POST /maas/v1/responses` translates one **Responses** request into one
`/v1/chat/completions` request against the same fixed upstream and
translates the chat SSE stream back into Responses SSE events. It is
stateless: codex replays the whole conversation in `input` every turn, there
is no `previous_response_id` support (a non-null value answers 400 locally),
no response store and no second upstream. `stream:false` is also a local 400
— codex always streams, and a non-streamed response is a second contract
nobody uses.

Request translation (local 400 for a malformed body, no upstream call):

| Responses input | chat request |
|---|---|
| `model` (required, non-empty string) | `model` |
| `input` string | one `user` message |
| `message` with `role` `developer`/`system` | `system` (never mislabelled) |
| `message` with `role` `user`/`assistant` | same role; text parts joined into one string, or chat content parts when an `input_image` URL rides along |
| `instructions` (older clients) | one `system` message ahead of the input |
| `function_call` / `custom_tool_call` | assistant `tool_calls` entry, coalesced into the immediately preceding assistant message or a new one; a custom call's `input` becomes `{"input": …}` (a history call is always replayed as a function call) |
| `function_call_output` / `custom_tool_call_output` | `role:"tool"` message with the text (array form joined by newlines) |
| `reasoning`, `local_shell_call`, `agent_message`, `additional_tools`, `tool_search_call`, unknown items | dropped and counted |
| `tools[]` `function` | `{type:"function", function:{name, description, parameters}}` (`strict` omitted) |
| `tools[]` `custom` (freeform) | a function with one `input:string` parameter — the grammar does not survive |
| `tools[]` `web_search`/`namespace`/`tool_search` | dropped and counted; one malformed entry never kills the turn |
| `tool_choice` string / `{type:"function", name}` | copied / `{type:"function", function:{name}}` |
| `parallel_tool_calls`, `max_output_tokens`, `temperature`, `top_p` | copied (`max_tokens` for the token cap) |
| `text.format` json-schema | `response_format:{type:"json_schema", json_schema:{name, schema, strict?}}` |
| `store`, `include`, `reasoning`, `prompt_cache_key`, `prompt_cache_options`, `client_metadata`, `service_tier`, `stream_options`, `access_programs`, `request_country`, anything else | not forwarded |

The chat request always sets `stream:true` and
`stream_options:{include_usage:true}`. The caller's query string rides onto
the fixed `/v1/chat/completions` path (it can select MaaS-side options but
cannot change the origin), and `accept: text/event-stream` is forced.

Two limitations are recorded rather than worked around. First, codex's
`developer` messages become separate `system` messages, in order and never
merged; a model whose chat template honours only the first system message
sees only that one, and the deferred live row decides whether a
`mergeSystemMessages` follow-up is needed. Second, tool calling is the MaaS
model's capability, not the proxy's: the translator forwards `tools` and
reassembles whatever `tool_calls` arrive, so a model that emits none simply
ends the turn as text — the live row is the only proof of a model's
support.

Response translation: `response.created` after the upstream headers, then
`response.output_item.added` / `response.output_text.delta` for text and,
per tool call, an item added on the first fragment that carries both its
`id` and `name` followed by
`response.function_call_arguments.delta` (or
`response.custom_tool_call_input.delta`); the translator buffers a
name-less fragment instead of emitting an item codex would silently
discard. `finish()` emits one `response.output_item.done` per item (message
first, then tool calls in chat index order, each with an `output_index` and
a monotonic `sequence_number`) and exactly one terminal event:
`response.completed`, `response.incomplete`
(`max_output_tokens`/`content_filter`), or `response.failed` with a constant
`error:{code, message}` — never upstream error text. A stream that closes
with no content at all is a `response.failed`, unless the upstream sent an
explicit terminator (`[DONE]` or a `finish_reason`) — then the empty
assistant turn completes with one empty message item, because failing an
explicitly finished turn would be wrong. A stream that closes **without** a
finish reason and without `[DONE]` still terminates as
`response.completed` when content was seen: the missing terminal event is
exactly the #125 hang. A terminal is emitted at most once — a cap breach or
an upstream `error` event sets it, and `finish()` then emits nothing.
`usage` is mapped from the upstream's usage chunk when present
(`input_tokens`/`output_tokens`/`total_tokens`, plus
`input_tokens_details.cached_tokens` forwarded from the upstream when it
carries one and 0 otherwise, and `output_tokens_details.reasoning_tokens = 0`;
the shape codex requires).

Stream caps and bounds live in the translator, not in the chart: 4 MiB of
assistant text, 128 tool calls and 1 MiB of tool arguments per turn (all
three are overridable only through a test-only construction option).
Exceeding one emits `response.failed` and stops the read. The upstream body
also has a **60 s idle bound** (`STREAM_IDLE_TIMEOUT_MS` in
`maas-proxy/server.ts`): each chunk resets it, and on expiry the body is
cancelled and the client gets the proxy's own `response.failed` frame. It
sits well under the Route's 300 s `haproxy.router.openshift.io/timeout` so a
stalled upstream ends with a Responses terminal event instead of an edge 504
with none — the same reason the client-side idle timeout exists in codex.

A non-2xx upstream answer is relayed **verbatim** (status, allowlisted
headers, body streamed unchanged) so MaaS's own error envelope reaches
codex; it is never translated or hijacked as SSE. A 2xx that is not
`text/event-stream` is a proxy 502. Client aborts are absorbed: every frame
write is guarded (never a write after destroy), the upstream body is
cancelled and the in-flight slot is released.

The `Authorization` boundary is unchanged: the same bearer pass-through,
the same fixed upstream, the same constant local envelopes. The responses
request is the only place the translated chat body is built; no credential
or upstream text is logged on either path.

cxbox reaches this path through the term shim: codex appends `/responses`
to its `base_url`, and the shim prefers `JUKEBOX_ANTHROPIC_BASE_URL` (the
Route's `/maas/v1` base) over `JUKEBOX_LLM_BASE_URL`. The cxbox provider
profile therefore names the proxy host with `path: /maas/v1/**` when the
proxy is enabled, exactly like ccbox's.

Enabled objects (exactly three, named `<release>-maas-proxy`): a Deployment
(same image, `automountServiceAccountToken: false`, the console's
`containerSecurityContext` plus `readOnlyRootFilesystem: true`, `/health`
probes, `resources {}`), a ClusterIP Service (the Route's backend only — a
sandbox cannot resolve `*.svc` DNS) and an edge-TLS Route with
`spec.path: /maas` and `spec.host` rendered from `maasProxy.host`. With
`maasProxy.enabled=false` the rendered object set is byte-identical
(1 Deployment, 1 StatefulSet, 2 Services, 1 Route).

Exposure and trust boundary (by design): the Route is internet-reachable —
that is the sandbox egress path — and its only authentication is the
pass-through MaaS bearer. The `Bearer` scheme prefix is enforced locally
(any other scheme answers a 401 with no upstream call) while the token
itself is not validated locally: any `Bearer x` reaches MaaS (from the
proxy pod's egress identity) and gets MaaS's own answer. Three local bounds
keep the endpoint self-healing: `maasProxy.maxInflight` caps the memory a
client can make the proxy buffer (the responses path holds the received
body plus the translated chat object, so roughly 2× `bodyLimitBytes` per
request), `maasProxy.requestTimeoutMs` caps how long one request may hold a
slot — a stalled upload is closed and its slot freed, so it cannot park
every slot forever — and the responses path's 60 s stream-idle bound closes
a stalled upstream body; MaaS's own per-client quota bounds what gets
through. TLS terminates at the cluster router (edge
termination, the console Route's pattern), so the bearer is decrypted there
and crosses the router→Service→pod network in plaintext and is re-encrypted
by the proxy only on its hop to MaaS: the cluster network is the trust
boundary, and reencrypt/passthrough is not available for a sandbox (a
sandbox trusts public CAs only). The caller's query string is forwarded
unchanged onto the fixed upstream path (`/v1/messages` or
`/v1/chat/completions`) — it can select MaaS-side parameters but cannot
change the origin (no SSRF).

Values (`maasProxy.*`):

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Opt-in switch: false renders nothing new. |
| `host` | `""` | REQUIRED when enabled. One source of truth: the Route's `spec.host` and the computed shared-env URL. Bare hostname; the cluster's wildcard certificate covers it only when it is under the cluster's apps domain — a custom host needs its own certificate coverage. |
| `port` | `8080` | The proxy's listen port (Service/Route target). |
| `timeoutSeconds` | `300` | The Route's `haproxy.router.openshift.io/timeout`, an upstream-**inactivity** bound: an actively streaming SSE turn continues past it, a stalled upstream is closed after that much silence. The responses path's own 60 s idle bound fires first, with a Responses terminal event. |
| `bodyLimitBytes` | `16777216` | `MAAS_PROXY_MAX_BODY_BYTES` (accepted 1024–67108864). |
| `upstreamTimeoutMs` | `120000` | `MAAS_PROXY_UPSTREAM_TIMEOUT_MS` — the response-header wait only (accepted 1000–600000); a streaming body is never cut. |
| `requestTimeoutMs` | `120000` | `MAAS_PROXY_REQUEST_TIMEOUT_MS` (accepted 1000–600000): the whole-request receive deadline (Node's `requestTimeout`, with `headersTimeout` kept equal so the value is not silently clamped). A request whose headers and body have not fully arrived within it is closed, and the aborted upload releases its in-flight slot — a stalled upload cannot hold a slot forever. The deadline covers receiving the request only: a fully received message leaves Node's tracking list, so a long streaming response is never cut. |
| `maxInflight` | `32` | `MAAS_PROXY_MAX_INFLIGHT` (accepted 1–256): the concurrent-request bound. Above it the proxy answers 429 `rate_limit_error` with `retry-after: 1` before reading the body, and no upstream call is made. `maxInflight × bodyLimitBytes` bounds the buffered request bytes (512 MiB at the defaults; the responses path holds the body plus the translated chat object, ≈2× that per slot) plus one upstream socket per slot — size `resources` accordingly. |
| `resources` | `{}` | The container's resources; see the `maxInflight × bodyLimitBytes` sizing rule above (≈2× on the responses path). |

The Deployment's fixed upstream is `sharedEnv.data.JUKEBOX_LLM_BASE_URL`
(`required` when enabled) and its paths are `/v1/messages` and
`/v1/chat/completions` on that base; the shared-env ConfigMap gains
`JUKEBOX_ANTHROPIC_BASE_URL=https://<maasProxy.host>/maas/v1`, which the
backend derives into ccbox's `ANTHROPIC_BASE_URL` (trailing `/v1` stripped)
and which the cxbox shim prefers over `JUKEBOX_LLM_BASE_URL` (codex appends
`/responses`) — see
[overview.md § Inference wiring](overview.md#inference-wiring-70). A
hand-set `sharedEnv.data.JUKEBOX_ANTHROPIC_BASE_URL` fails the render — the
chart computes it from `maasProxy.host`, so the two can never disagree.

Requirements and consequences:

- The ccbox **and cxbox** provider profiles must name the proxy host with
  `path: /maas/v1/**` (the profile governs connect-time egress and value
  substitution, ADR-012 #177). dev-install's `profiles` step substitutes it
  when `MAAS_PROXY_ENABLED=true`; re-run `install.sh profiles` after
  flipping the flag. A deployment whose admin network ceiling is not open
  must admit the proxy host — the console's create-time and compose-time
  checks are load-bearing.
- `JUKEBOX_ANTHROPIC_BASE_URL` takes effect on **new or recreated**
  sandboxes only (the same ADR-006 consequence as the other shared-env
  keys: the env is an inline create-spec snapshot, with no re-seed step).
- The console's relayed-credential path follows the deployment's MaaS
  Anthropic base (#302): a ccbox **or cxbox** credential created through the
  console composes `port 443` on the requested host with the base's path —
  `/maas/v1/**` with the proxy on, `/v1/**` without — because the profile
  governs connect-time egress and value substitution (ADR-012 #177). The
  console snapshots the shared-env ConfigMap **once, at boot**: a Helm
  upgrade rolls the Deployment, so the chart-computed value is always the
  one in force. A hand-edited key changes sandbox env immediately (the
  runtime reads the ConfigMap per create) but not this process
  generation's credential path until the next console start — a
  connect-time deny, never a wider grant. A ConfigMap that is absent or
  unreadable at boot fails the console start (a miswired read must not
  silently compose `/v1/**`); `ops/cli.js credential-profiles` applies the
  same rule. The other three harnesses keep `/v1/**`, and a catalog profile
  template's own endpoint path still wins. A ccbox credential created
  before the proxy was enabled shows `needsReEntry` until it is re-entered,
  or converged with
  `node apps/backend/dist/ops/cli.js credential-profiles`. The platform
  providers `m8-ccbox-claude-maas` and `m8-cxbox-codex-maas`
  ([`infra/dev-install/providers.md` § 4](../../infra/dev-install/providers.md#4-maas-providers-six-inference-profiles))
  remain the operator-created routes; neither path is live-verified yet
  (#295).
- Read the route host back with
  `oc -n "$NS" get route agents-jukebox-maas-proxy -o jsonpath='{.spec.host}'`
  — it always equals `maasProxy.host`.
- dev-install: `MAAS_PROXY_ENABLED` (default `false`) and `MAAS_PROXY_HOST`
  (empty = `agents-jukebox-maas-proxy-${NS}.${APPS_DOMAIN}`). With the
  proxy on, `cluster.sh step_console` also waits for
  `deploy/agents-jukebox-maas-proxy` and dies unless the Route reports
  `Admitted=True`. That check proves the router admitted the host, not that
  the certificate the router presents covers it: a host outside the
  wildcard's coverage can still be admitted, and the sandbox will then
  reject its TLS. A custom host must therefore be covered by a certificate
  the sandbox trusts (the `host` row above).
- Live status: **not live-verified** — code + unit evidence only. A live row
  inside a sandbox additionally needs the egress preflight in § Sandbox
  egress below. The #125 row is explicitly **deferred** on that preflight
  plus a console image carrying the translator, a proxy-enabled deployment
  and a cxbox agent with a relayed credential.

## GitHub App token service (#389, M29 28.4)

Agents that work for hours need GitHub access that expires within the hour: a
GitHub App **installation token** lives ≤60 min and is minted from the App's
private key. The token service is a second Deployment of the **same console
image** (`node apps/backend/dist/token-service.js`) that owns the minting
loop, so the console never sees the key and no sandbox ever holds the token
(ADR-020, ADR-012).

It is opt-in and off by default (`tokenService.enabled=false` renders
nothing new). When enabled it runs **one replica** (`strategy: Recreate`) in
the release namespace with no database, no Kubernetes API access, no
ServiceAccount token, no Service and no Route; its only surface is the
kubelet's `GET /health`. It reads each App key **once at boot** from one
existing Kubernetes Secret mounted at `tokenService.keyDir` (the env carries
the directory PATH only — invariant 6), registers the keys and every minted
token with the log scrubber, mints an RS256 App JWT, exchanges it at
`POST {apiBaseUrl}/app/installations/{id}/access_tokens`, and delivers the
token into one OpenShell **provider instance** per connection
(`createProvider` the first time, `updateProvider` in place afterwards) with
`credentialExpirationTimes` = GitHub's `expires_at`. It re-mints when at most
`tokenService.renewBeforeMs` remain; each connection has its own wake-up, at
most `tokenService.pollMs` apart and shortened to land on its renewal point,
so its renewal starts no later than the instant the lead remains and a slow
delivery for one connection never delays another (the service refuses to boot
when the lead is shorter than two polls, and at most one renewal per
connection is in flight).

Values (`tokenService.*`):

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Opt-in switch: false renders nothing new. |
| `port` | `8090` | `PORT`: the container port the `/health` probes use. |
| `profile` | `github-https` | `TOKEN_SERVICE_PROVIDER_PROFILE`: the OpenShell profile id of every instance the service creates. Must be imported platform-scoped (below). |
| `apiBaseUrl` | `https://api.github.com` | `GITHUB_API_BASE_URL`: https only, no query/fragment. A GHES path (`https://ghe.example/api/v3`) is preserved; the service refuses to boot otherwise. |
| `pollMs` | `60000` | `TOKEN_SERVICE_POLL_MS` (1000–600000): the maximum wait between renewal passes, and at most half `renewBeforeMs` (the service refuses to boot otherwise). |
| `renewBeforeMs` | `1200000` | `TOKEN_SERVICE_RENEW_BEFORE_MS` (60000–3540000, strictly below one hour, and at least twice `pollMs`): re-mint when this much remains. A shorter lead could pass the renewal point between two passes and renew only at expiry, so the loader fails loud naming both keys. |
| `mintTimeoutMs` | `10000` | `TOKEN_SERVICE_MINT_TIMEOUT_MS` (1000–60000): the GitHub mint request timeout. |
| `githubAppSecretName` | `""` | REQUIRED when enabled: the existing Secret holding the Apps' private keys, one key per connection `keyFile`. Mounted by name only, read-only, `defaultMode: 0400`; the value never enters the chart or env. |
| `keyDir` | `/etc/agents-jukebox-github-apps` | `GITHUB_APP_KEY_DIR`: the mount path of that Secret (the env carries this path only). |
| `connections` | `[]` | `GITHUB_APP_CONNECTIONS`: one entry per GitHub App installation (0–16 when enabled; 0 refused at boot). `name` (`^[a-z][a-z0-9-]{0,30}$`, unique), `appId` and `installationId` (non-secret decimal **strings**), `provider` (unique OpenShell instance name), optional `keyFile` (default `<name>.pem`), optional `credentialKeys` (1–4 unique env-var names, default `["GIT_TOKEN"]`), and optional `renew` (`true` default — an installation-wide token is minted into `provider`; `false` = registry-only: the per-agent path still needs this entry to hold the App key, but no installation-wide token is minted). |
| `consoleUrl` | `""` | #637 (OPT-IN; empty = the per-agent path never starts, rendering the pre-#637 object set byte-identically): the base URL the per-agent path polls for the `(agent, installation, repositories)` projection. Set `http://<release>-console:<console.port>` (the in-cluster Service) to enable it. The bearer is the OIDC client-credentials grant this pod already carries for the gateway (the console verifies the AUTH_DELEGATED_AUDIENCE audience and the AUTH_DELEGATED_CLIENTS azp allow-list; the operator configures the console to admit this pod's client). |
| `consoleTokenScope` | `""` | #637: the Keycloak scope whose audience mapper emits the delegated API audience (`agents-jukebox-api-audience` in the shipped realm). Set only when the operator renamed it. |
| `dualHostProfile` | `""` | #637/S26-Q3 (documented alternative, off until the owed live row clears): a profile id carrying both `github.com:443` and `api.github.com:443` on ONE token. Empty = the configured `profile` (one provider per agent, github.com only; REST via the owner-run profile). The shape is switchable, never hard-coded. |
| `resources` | `{}` | The container's resources; the service mints on a timer and writes one provider per slot (one per connection, one per (agent, installation) for the per-agent path). |

The Deployment's other env is shared with the console — `OPENSHELL_GATEWAY`,
`OPENSHELL_WORKSPACE`, the `OPENSHELL_CLIENT_CERT`/`KEY`/`CA_CERT` **paths**,
the `OIDC_*` non-secret values plus `OIDC_CLIENT_SECRET_PATH` (only when
`console.openshell.oidc.secretName` is set), and `GATEWAY_RPC_TIMEOUT_MS` /
`GATEWAY_RPC_CREATE_TIMEOUT_MS` from `agentGateway` — and its volumes are the
chart's `openshell-client` Secret, the console's `openshell-oidc` Secret when
configured, and the `github-apps` Secret projected to exactly the configured
`keyFile`s.

Create the key Secret from **files only** (never `--from-literal`, never a
value on a command line):

```bash
oc -n "$NS" create secret generic agents-jukebox-github-apps \
  --from-file=pilot.pem=/secure/pilot.pem \
  --from-file=implementers.pem=/secure/implementers.pem
```

Prerequisites (operator):

- the chosen profile (`github-https` by default; the owner-run `github-api`
  for the REST leg, below) is imported
  **platform-scoped** (`.install.sh profiles`,
  [§ 11. Provider profiles](#11-provider-profiles--profiles)); provider
  creation itself stays the user-only step § 10 points at
  ([`infra/dev-install/providers.md`](../../infra/dev-install/providers.md));
- the gateway admits the App's credentialed host(s) — `github.com` and, for
  the REST leg, `api.github.com`, per the
  [#212 amendment](#credentialed-hosts-and-l4-only-rules-212): without
  it every start that attaches the provider answers
  `502 credential_rule_l4_only`, and the live rows are BLOCKED on the
  prerequisite, not a code defect.

Binding an agent is the **existing** shared-provider flow (the token service
owns credentials, the console owns bindings):

1. wait for the first
   `token-service: installation token delivered` line (connection, provider,
   expiry, target count);
2. as admin, register the instance:
   `POST /api/admin/shared-providers` with the `provider` name;
3. as the agent owner, attach it:
   `PUT /api/agents/:id/shared-providers`;
4. start (or recreate) the agent — the attach lands on the next create.

## Per-agent, repository-scoped mint (#637, M43 43.3)

The connection loop above stays the orchestra's path (two Apps, one installation each, boot-fixed
config). Since M43 43.3 the service ALSO runs a **per-agent path** (OPT-IN behind `tokenService.consoleUrl` —
empty renders the pre-#637 object set):
one token per agent, scoped to exactly the repositories that agent was granted, renewed on its own
schedule, with no operator step after the App is installed.

What it does:

- polls the console's `GET /internal/github-grants` (the in-cluster Service — plain HTTP inside
  the namespace; the bearer is the OIDC client-credentials grant this pod already carries) for
  the `(agent, installation, repository ids)` projection; the console answers ids only and never
  a token;
- skips slots whose grant is PAT-mode (#641's relay owns that slot) and slots whose agent is
  `stopped`/`absent` (`agents.desired_state`);
- mints with `repositories: [{id}]` (S26 Q5's narrowing — GitHub refuses repositories outside the
  installation, so a grant outside the installation arrives as a mint error with a fixed code,
  never as a token that overreaches);
- delivers into ONE provider instance per agent — the `aj-github-<agentId>` slot the console
  composed at sandbox create (the same slot the empty sentinel rides). One slot per (agent,
  installation) is the cap; grants spanning two installations are logged (fixed code) and the
  first installation's grants ride the shared slot. Removing EVERY App-mode grant for an agent
  deletes the provider instance after two consecutive empty polls, which is the
  supervisor-snapshot-safe immediate cut; GitHub's own expiry is the bound otherwise;
  a stopped agent's grants pause its slot (no mint, no deletion);
- renews with ADR-020's discipline: per-slot wake-up shortened to land on the renewal point, at
  most one in-flight renewal per (agent, installation), `credentialExpirationTimes` = GitHub's
  `expires_at`, at most ≤1 h tokens; removing any grant narrows the NEXT token's `repositories`;
- after each delivery posts the delivery-done signal to the console
  (`POST /internal/github-grants/resolve`) naming the delivered repository names; the console
  resolves matching open pending requests to `allowed` and pushes the reply to the holding pod
  (multi-replica safe through the channel relay). A missed delivery-done leaves the waiting helper
  to expire on its own bounded wait (never a silent eternal block).

The App keys for the per-agent path come from the SAME `tokenService.connections` list — a registry-only
connection (`renew: false`) registers the App without minting an installation-wide token; the per-agent
path looks up `installationId → appId + keyFile` there and nothing else. Zero connections refuses the
boot (no key source); every connection `renew: false` without `consoleUrl` also refuses it.

Prerequisites beyond the connection path:

- the operator configures the console's delegated bearer to admit this pod's OIDC
  client — `AUTH_DELEGATED_CLIENTS` must include the gateway client id (the shipped realm maps
  `agents-jukebox-api-audience` onto the gateway client as an OPTIONAL scope; the chart renders
  `TOKEN_SERVICE_CONSOLE_TOKEN_SCOPE` from `tokenService.consoleTokenScope` when renamed), and
  `AUTH_DELEGATED_AUDIENCE` must equal the value this service presents;
- the dual-host alternative (S26-Q3) is documented and switchable via `tokenService.dualHostProfile`;
  the one-`github-https`-per-agent shape composes github.com only and keeps REST on the owner-run
  `github-api` profile.

Removing a connection or dropping `enabled` stops the connection loop; the per-agent path's slots
survive until the last grant is removed (the console's grant store is the truth). Deleting the agent
STOP-deletes its provider (`aj-github-<agentId>` joins the teardown list) and its grant rows cascade.

The sandbox only ever holds the **placeholder**: the profile substitutes the
token at the endpoint, and the sandbox env carries
`openshell:resolve:env:<NAME>` (never the value). A git client must present
the placeholder in the authorized header — e.g. a credential helper that
echoes it, with `username=x-access-token`:

```bash
git config --global credential.helper \
  '!f() { echo username=x-access-token; echo "password=$GIT_TOKEN"; }; f'
```

**`gh` and the REST API (bearer) — owner-run profile.** The shipped
`github-https` profile substitutes the token as HTTPS **basic** auth on
`github.com:443` only (git clone/push). A harness that calls the GitHub REST
API needs its own profile for `api.github.com:443` with
`auth_style: bearer`; the same installation token then rides
`Authorization: Bearer <token>`, which is what `gh` sends for `GH_TOKEN`.
This profile is **not shipped**: it is owner-run material, imported
platform-scoped exactly like `github-https`
(`.install.sh profiles`,
[§ 11. Provider profiles](#11-provider-profiles--profiles)), and its live
behaviour is OWED with live row B. Exact content:

```yaml
id: github-api
display_name: GitHub REST API (installation token)
description: "GitHub REST API bearer credential for gh/curl; scoped to api.github.com:443"
category: source_control
credentials:
- name: token
  description: GitHub App installation token (minted by the token service)
  env_vars:
  - GH_TOKEN
  required: true
  auth_style: bearer
  header_name: authorization
discovery:
  credentials:
  - token
endpoints:
- host: api.github.com
  port: 443
  path: /**
  protocol: rest
  access: read-write
  enforcement: enforce
  allow_uninspected_credentials: true
binaries:
- /usr/bin/curl
- /usr/local/bin/curl
- /usr/bin/gh
- /usr/local/bin/gh
```

Two constraints on that snippet:

- **One profile for every instance.** `tokenService.profile` is one value
  for all connections, so a deployment picks one leg: `github-https` (git on
  `github.com`, basic) **or** `github-api` (REST, bearer). The connection
  that uses this profile must deliver the token under its env name:
  `credentialKeys: ["GH_TOKEN"]` (`gh` reads `GH_TOKEN`/`GITHUB_TOKEN`; the
  git-over-HTTPS helper above stays on `github-https`). Serving both legs
  from one token service would need a second profile and a second
  deployment — not supported here; live row B records which recipe worked.
- **`binaries` name the processes that open the connection**, and they are
  checked against the sandbox image: the `curl` paths above are the ones the
  shipped `github-https` already lists; if the API leg runs through `gh`,
  list the harness image's real `gh` path (confirm it in a sandbox with
  `readlink -f "$(command -v gh)"`) — a profile is binary-, host- and
  path-scoped, so a glob on an entry-point script never matches. The gateway
  must also admit the credentialed `api.github.com:443` rule (the #212
  amendment above).

Removal and revocation: drop the connection from `tokenService.connections`
and roll the Deployment (the config is boot-fixed). Renewals stop; the last
token dies at GitHub's own `expires_at`, within one renewal period (≤60 min),
enforced by GitHub rather than the gateway. Removing a connection does **not**
delete the provider instance (documented cleanup:
`openshell provider delete <name>`, or the admin's provider delete). The
immediate cut is deleting the provider, but the supervisor snapshot's live-cut
behaviour is unverified — do not overclaim it; record what the sandbox sees.

Live status: **not live-verified** — code + unit evidence only. Every live
row (first delivery, an agent working >2 h across ≥3 renewals,
removal-within-one-period, the no-value-surfaces check and a mid-window pod
restart) is owner-gated and OWED; each starts with the § Sandbox egress
preflight below, and a failed preflight invalidates the row.

## The deployment's GitHub App for interactive access (#642, M43 43.8)

A deployment that wants users to give a running agent GitHub access — a `git
push` that asks mid-flight, the owner approving from the console — needs
one GitHub App, created once by the operator. This is different from the
installation-wide orchestra Apps described in
[§ GitHub App token service](#github-app-token-service-389-m29-284): the
deployment App is the one the console registers on behalf of a signed-in
user, and the token service mints one token per agent narrowed to that
agent's granted repositories. Interactive access is **not live-verified —
code + unit evidence only**: every live row is owner-gated and OWED on the
stable cluster (see [§ GitHub App token service](#github-app-token-service-389-m29-284)
§ Live status and [`../project/spikes/S26-mid-session-github-access.md`](../project/spikes/S26-mid-session-github-access.md);
the verdicts quoted there are desk verdicts, not live results).
End-user guidance lives in [GitHub access for your agent](../user-github-access.md).

### 1. Create the App on GitHub

Register the App under the account that owns the repositories the team will
use (a personal account or an organization). Choices that are fixed by what
the console implements:

- **Installed on any account** — under "Where can this GitHub App be
  installed?", choose **Any account**. The deployment App is not tied to one
  owner; each user installs it on the accounts/repositories they grant an
  agent.
- **Webhook off** — deselect **Active** under the App's webhook settings.
  The console never receives a GitHub webhook; it polls the installation
  while a request is pending (invariant 4). No webhook URL, no webhook
  secret, subscribed to no events.
- **Two URLs, two different things** (GitHub's form has both fields; they
  are not interchangeable):
  - **Callback URL** (user authorization callback) —
    `https://<console-host>/api/github/access/callback`. This is the App's
    OAuth round-trip target. The console route (`apps/backend/src/github-access/routes.ts`)
    consumes the OAuth state, exchanges the code, proves the installation
    belongs to the signed-in user and redirects the browser to
    `/agents?github=connected` (or `…?github=error`). It must match exactly:
    no trailing slash, no fragment, same scheme and host as the console
    Route. Enable **Request user authorization (OAuth) during installation**,
    or at minimum keep the web application flow available — the console's
    connect flow starts at `GET /api/github/access/connect`, which
    redirects to the App's `authorize` URL with an empty scope; the
    one-time user token from that exchange proves installation ownership
    (`GET /user/installations`) and is dropped immediately — never stored,
    never logged.
  - **Setup URL** (post-install redirect) — `https://<console-host>/agents`,
    with **Redirect on update** checked if the form allows it. GitHub visits
    the Setup URL after an install **and after an installation update**
    (adding/removing repositories on the installation). The console sends
    the user back to its own `/agents` page; the page shows the outcome of
    the connect flow. The console never uses the Setup URL to authorize
    anything — the ownership proof happens only in the callback.
- **Permissions** — the smallest set that works (the App acts on the
  repositories an installation covers):

  | Permission | Access | Why |
  |---|---|---|
  | Contents | Read & write | `git clone`/`git push` over HTTPS |
  | Pull requests | Read & write | open/update PRs and read PR refs |
  | Issues | Read & write | read/act on issues agents are asked to touch |
  | Actions | Read-only | read workflow state/logs when asked |
  | Checks | Read-only | read check runs for PR follow-up |
  | Commit statuses | Read-only | read commit status for PR follow-up |
  | Workflows | **No access** | never edit workflow files |
  | Administration | **No access** | never administer the repository |
  | Secrets | **No access** | never read/write repository secrets |

  No other permissions are needed and none should be granted. There is no
  "subscribe to events" choice because the webhook is off.
- **Private key** — generate it in the App settings and download the PEM.
  This is the token service's credential, not the console's (§ 2).
- **Client id / client secret** — the App settings show an OAuth client id
  (`Iv1…`/`Iv23…`) and a client secret. The client id is non-secret and goes
  in chart values (§ 3); the client secret goes in a Secret (§ 2).

The installation URL pattern the console uses for its "install" link is
`https://github.com/apps/<appSlug>/installations/new`; the chart value
`console.auth.githubApp.appSlug` is the App's public slug.

### 2. Create the Secrets — from files only

Two Secrets, both in the **release namespace**. Neither value may ever
appear in a chart value, an env var, a command line or a log; create both
from files (never `--from-literal`):

```bash
# The App's private key — for the token service only.
oc -n "$NS" create secret generic agents-jukebox-github-apps \
  --from-file=deployment.pem=/secure/deployment-app-key.pem

# The App's OAuth client secret — for the console only.
oc -n "$NS" create secret generic agents-jukebox-github-app-client \
  --from-file=client-secret=/secure/client-secret.txt
```

`/secure/…` is wherever the PEM and the secret were downloaded (a path only
you can read); `$NS` is the release namespace. The token service Secret
carries one key per connection listed in `tokenService.connections[]`
(`keyFile`, default `<name>.pem`); the console Secret carries exactly one
key, `client-secret` (or the name set in
`console.auth.githubApp.clientSecretSecretKey`). The console's Secret is
mounted at `console.auth.githubApp.clientSecretMountPath` (default
`/etc/agents-jukebox-github-apps`) as `<mountPath>/<clientSecretSecretKey>`;
the token service's Secret is mounted at `tokenService.keyDir` (default
`/etc/agents-jukebox-github-apps`) and read once at boot. Use different
Secret names (as above) when the App's PEM and its client secret share the
mount path — they are mounted by different pods.

The App key never enters the console's env; the client secret never enters
the token service. Both pods read the value at boot from the mounted file
only (invariant 6). Neither Secret is checked into the repository; the PEM
file at `/secure/deployment-app-key.pem` is the only copy you keep.

### 3. Chart values

All values below are in `infra/helm/agents-jukebox/values.yaml` /
`values.schema.json`; the exact names are as written — anything the chart
refuses at render when inconsistent is listed in § 4.

**The console** (off by default — with `appId` empty nothing new renders and
`/api/github/*` answers 404):

| Key | Default | Meaning |
|---|---|---|
| `console.auth.githubApp.appId` | `""` | The App's numeric id (non-secret decimal string). |
| `console.auth.githubApp.appSlug` | `""` | The App's public slug (`github.com/apps/<slug>`); used for the install URL. |
| `console.auth.githubApp.clientId` | `""` | The App's OAuth client id (`Iv1…`/`Iv23…`). |
| `console.auth.githubApp.clientSecretSecretName` | `""` | Existing Secret (name only) with the OAuth client secret. Empty = feature off. |
| `console.auth.githubApp.clientSecretSecretKey` | `client-secret` | The key in that Secret holding the client secret. |
| `console.auth.githubApp.clientSecretMountPath` | `/etc/agents-jukebox-github-apps` | Mount path; the backend reads `<mountPath>/<clientSecretSecretKey>` at boot. |
| `console.auth.githubApp.pending.waitSeconds` | `120` | Seconds a waiting `git`/`gh` may block before the console answers `not_possible` (15–600). |
| `console.auth.githubApp.pending.maxPendingPerAgent` | `5` | Maximum unresolved pending requests per agent (1–32). |
| `console.auth.githubApp.pending.pollMs` | `2000` | The sweeper's poll cadence while a request is open (500–10000). |

Example:

```yaml
console:
  auth:
    githubApp:
      appId: "1234567"
      appSlug: agents-jukebox-console
      clientId: Iv23abcdefghijklmn
      clientSecretSecretName: agents-jukebox-github-app-client
      clientSecretSecretKey: client-secret
      clientSecretMountPath: /etc/agents-jukebox-github-apps
      pending:
        waitSeconds: 120
        maxPendingPerAgent: 5
        pollMs: 2000
```

**Delegated bearer (required for the per-agent token path)** — the token
service polls the console's internal grants route with the OIDC
client-credentials bearer this pod already carries; the console verifies
`AUTH_DELEGATED_AUDIENCE` and the `AUTH_DELEGATED_CLIENTS` azp allow-list:

| Key | Default | Meaning |
|---|---|---|
| `console.auth.delegatedAudience` | `""` | The ONE audience the delegated bearer must carry (e.g. `agents-jukebox-api`). Must be set together with `delegatedClients`; the render fails on a lone setting. |
| `console.auth.delegatedClients` | `""` | Comma-separated `azp` allow-list; must include the token service pod's client id (the shipped realm maps `agents-jukebox-api-audience` onto the gateway client as an OPTIONAL scope). |

Example: `delegatedAudience: agents-jukebox-api`,
`delegatedClients: agents-jukebox-gateway` (or the client id this pod's
OIDC connection uses).

**The token service** (off by default — `enabled=false` renders nothing):

| Key | Default | Meaning |
|---|---|---|
| `tokenService.enabled` | `false` | Render the token-service Deployment (singleton, no DB, no Service, no Route). |
| `tokenService.port` | `8090` | `/health` probe port. |
| `tokenService.profile` | `github-https` | TOKEN_SERVICE_PROVIDER_PROFILE: the OpenShell profile id for every provider instance it creates. |
| `tokenService.apiBaseUrl` | `https://api.github.com` | GitHub (or GHES) API base; https only, no query/fragment. |
| `tokenService.pollMs` | `60000` | Max wait between renewal passes (1000–600000). |
| `tokenService.renewBeforeMs` | `1200000` | Re-mint when this much remains (60000–3540000). |
| `tokenService.mintTimeoutMs` | `10000` | GitHub mint request timeout (1000–60000). |
| `tokenService.githubAppSecretName` | `""` | REQUIRED when `enabled=true`: the existing Secret with the App PEM(s), mounted name-only at `keyDir` (`defaultMode: 0400`). |
| `tokenService.keyDir` | `/etc/agents-jukebox-github-apps` | `GITHUB_APP_KEY_DIR`: the Secret mount path. |
| `tokenService.connections` | `[]` | One entry per App installation (1–16; zero refuses the render/boot). Per entry: `name` (`^[a-z][a-z0-9-]{0,30}$`), `appId` and `installationId` (non-secret decimal strings), `provider` (unique instance name), optional `keyFile` (default `<name>.pem`; no path separator), optional `credentialKeys` (1–4 unique env-var names; default `["GIT_TOKEN"]`), optional `renew` (default `true`). `renew: false` = the per-agent path only: the connection registers the installation→key mapping and mints nothing installation-wide. Use `renew: false` for a registry-only deployment App. |
| `tokenService.consoleUrl` | `""` | **The per-agent path switch** (empty = off, and the rendered object set is byte-identical to pre-#637). Set `http://<release>-console:<console.port>` (the in-cluster Service, e.g. `http://release-name-console:3000`) to let the token service poll the console's `GET /internal/github-grants` with the OIDC client-credentials bearer. Any path/query/fragment refuses the boot. |
| `tokenService.consoleTokenScope` | `""` | The Keycloak scope emitting the delegated API audience; set only when renamed (the shipped default is `agents-jukebox-api-audience`). |
| `tokenService.dualHostProfile` | `""` | Optional: a profile id carrying both `github.com:443` and `api.github.com:443` on one token. Leave empty until the owed live row clears. |

Example — registry-only deployment App (per #642's deployment App; the
orchestra's renewing connections keep their own `renew: true` entries):

```yaml
tokenService:
  enabled: true
  githubAppSecretName: agents-jukebox-github-apps
  keyDir: /etc/agents-jukebox-github-apps
  consoleUrl: http://release-name-console:3000
  connections:
    - name: deployment
      appId: "1234567"
      installationId: "89101112"
      provider: github-app-deployment   # required by the chart; not composed when renew:false
      keyFile: deployment.pem
      credentialKeys: ["GIT_TOKEN"]      # must match the profile's env_vars — see § 5
      renew: false
```

With `console.auth.delegatedAudience`/`delegatedClients` set as above.
`credentialKeys` must repeat the env names the profile's `env_vars` declare
(see § 5): the shipped `github-https` declares `GIT_TOKEN` today. The
per-agent slot injects `GITHUB_TOKEN`, so the token service delivers the App
token under the profile's declared name and the supervisor substitutes the
value at the handshake; the profile's `env_vars` name must therefore match
the name the provider was created with. Do not guess — read the profile you
imported (§ 5) and set `credentialKeys` to the same list.

### 4. What the chart refuses to render

`console-deployment.yaml` fails the render when the App is half-configured:

- `console.auth.githubApp.clientSecretSecretName` set while
  `console.auth.githubApp.appId` is empty →
  `console.auth.githubApp.clientSecretSecretName is set but console.auth.githubApp.appId is empty: the feature requires appId/appSlug/clientId too`
- `…clientSecretSecretName` set while `appSlug` is empty →
  `console.auth.githubApp.clientSecretSecretName is set but console.auth.githubApp.appSlug is empty: the install URL needs the slug`
- `…clientSecretSecretName` set while `clientId` is empty →
  `console.auth.githubApp.clientSecretSecretName is set but console.auth.githubApp.clientId is empty: the OAuth round-trip needs the client id`
- only one of `console.auth.delegatedAudience` / `delegatedClients` set →
  `console.auth.delegatedAudience and console.auth.delegatedClients must be set together or both left empty (#364)`

`token-service-deployment.yaml` fails the render when:

- `tokenService.enabled=true` and `tokenService.githubAppSecretName` empty →
  `tokenService.githubAppSecretName is required when tokenService.enabled=true (the existing Secret holding the Apps' private keys)`
- `tokenService.apiBaseUrl` does not start with `https://` →
  `tokenService.apiBaseUrl must start with https:// (the token service refuses a plaintext API base at boot)`
- `tokenService.consoleUrl` is set and `console.auth.delegatedAudience` is
  empty →
  `console.auth.delegatedAudience is required when tokenService.consoleUrl is set: the per-agent path polls the console's internal grants route with this audience (#637, ADR-017) — set console.auth.delegatedAudience and delegatedClients together`
- `tokenService.consoleUrl` is set and `console.auth.delegatedClients` is
  empty →
  `console.auth.delegatedClients is required when tokenService.consoleUrl is set: the console must admit this pod's OIDC client azp on the internal grants route (#637) — set console.auth.delegatedAudience and delegatedClients together (the clients list must include this service's client id)`
- every connection is `renew: false` and `tokenService.consoleUrl` is empty →
  `tokenService.connections lists only renew:false entries and tokenService.consoleUrl is empty — nothing would ever mint (enable the per-agent path with tokenService.consoleUrl, or mark at least one connection renew:true)`
- `tokenService.consoleUrl` is set and `tokenService.connections` is empty →
  `tokenService.connections must register at least one App (use renew:false for a registry-only entry that feeds the per-agent path) — the per-agent path reads the installation→key registry from it; an empty registry mints nothing, forever`
- a connection misses `name`, `appId`, `installationId` or `provider` →
  `tokenService.connections[<n>].<field> is required when tokenService.enabled=true`
- a connection duplicates `name` or `provider` →
  `tokenService.connections[<n>].name duplicates another connection` /
  `tokenService.connections[<n>].provider duplicates another connection`

The backend additionally refuses to start when `GITHUB_ACCESS_APP_ID` is
set but `GITHUB_ACCESS_CLIENT_SECRET_PATH` is not (a client id without a
secret file aborts boot naming the env var), when the App id is not a
decimal string, when the slug fails `^[a-z0-9][a-z0-9-]{0,63}$`, and when a
`GITHUB_ACCESS_PENDING_*` bound is out of range.

### 5. The gateway prerequisite and the profiles

Credentialed `github.com:443` (and `api.github.com:443` for the REST leg)
must be admitted at the gateway as an inspected (L7) or explicitly
uninspected rule — see
[§ Credentialed hosts and L4-only rules (#212)](#credentialed-hosts-and-l4-only-rules-212).
Without it, a create that attaches the provider answers
`502 credential_rule_l4_only` — the live rows are BLOCKED on this
prerequisite, not a code defect.

Two profiles matter:

- **`github-https`** (shipped, `infra/openshell/profiles/github-https.yaml`):
  HTTPS **basic** auth against `github.com:443`, `binaries: git + curl`. As
  shipped on this branch it declares `env_vars: [GIT_TOKEN]`; the per-agent
  slot delivers the token under `GITHUB_TOKEN` (the env name the console
  injects the placeholder into, and the name the image-side helper reads).
  These names must match for the supervisor's substitution to work: if the
  profile declares `GIT_TOKEN` while the provider delivers `GITHUB_TOKEN`,
  the placeholder is injected under one name and the profile authorizes the
  other — nothing substitutes and GitHub answers its ordinary 401. The
  image-side helper's message names the missing `GITHUB_TOKEN` in the
  sandbox in that case. The fix to the profile's `env_vars` is landing in
  the card PR for #640 (one line), and the gateway must re-import the
  profile after it lands (§ 11 Provider profiles,
  [§ Re-seeding profiles](#re-seeding-profiles-after-an-image-bump)) — an
  `env_vars` rename does not migrate an existing provider's injected name.
  Until the re-import, declare `credentialKeys: ["GIT_TOKEN"]` on a
  renewing connection and leave the per-agent path's profile on the shipped
  file; do not hand-edit the imported profile on the gateway.
- **`github-api`** (owner-run, not shipped): the REST leg for `gh`/curl on
  `api.github.com:443` with `auth_style: bearer` — exact snippet in
  [§ GitHub App token service](#github-app-token-service-389-m29-284). A
  harness image whose `binaries` list does not match the real `gh` path
  will not match — list the sandbox image's actual paths (confirm with
  `readlink -f "$(command -v gh)"` in a sandbox).

The per-agent provider slot (`aj-github-<agentId>`) is composed at sandbox
create with the **`github-https` profile**, a non-functional random sentinel
and the env name `GITHUB_TOKEN`; its value never enters the create spec.
After a grant (App or PAT) the token service — or the PAT relay (#641, not
yet landed) — calls `updateProvider` on that same slot. If the profile the
slot uses does not authorize `api.github.com:443`, the REST leg needs the
owner-run `github-api` profile bound to the slot as a second provider
instance or a dual-host profile (`tokenService.dualHostProfile`).

### 6. What lands in the sandbox

Nothing secret. The sandbox env carries only non-secret names and the
`openshell:resolve:env:<NAME>` placeholder
(`openshell:resolve:env:…_GITHUB_TOKEN` shape — the supervisor substitutes
at the authorized host + path + binaries). The console composes
`JUKEBOX_GITHUB_AUTH=app|pat` (non-secret mode fact; the harness co-author
hook reads it) and never `GITHUB_TOKEN` itself. The App key, the client
secret, the installation token and the PAT are never in the sandbox env, a
log line or the database — the database holds grants as
`(agentId, installationId, repositoryId)` triples and pending requests as
ephemeral rows with no token column. `git log` output the agent sees shows
`Co-authored-by: <user> <email>` for App-bot commits when the harness
co-author hook finds a trailer source (`JUKEBOX_GIT_COAUTHOR_NAME` /
`JUKEBOX_GIT_COAUTHOR_EMAIL`, or `git config user.name`/`user.email` in the
sandbox) and stays silent in PAT mode.

### 7. Revoking access

Removing a grant (`DELETE /api/agents/:id/github-grants/:repositoryId`)
narrows the **next** minted token; the live token dies at GitHub's
`expires_at`. Removing the last App-mode grant stops the slot's renewals and
deletes the provider instance after two consecutive empty polls. Removing a
connection and rolling the token service stops the connection loop; the slot
survives until the last grant is removed. The App's PEM or the client
secret can be rotated at any time: update the file behind the same Secret
key and restart the pod that mounts it.

Removing the App (uninstalling from GitHub, or deleting it) leaves every
recorded installation and grant in place; the console's next ownership
check fails closed (an installation the user cannot see is not recorded).
Grants for an uninstalled App mint nothing.

## Exposed app services (#113)

A harness whose catalog row carries both `exposedPort` and `serviceName` —
or an offering agent whose recorded interface declares `web` (the recorded
pair wins, #366) — gets that port exposed through the gateway
(`ExposeService`, `STRIP` authorization) at create/recreate (inline
`serviceExposures`, re-adopted on start) and served to the browser under the
**console origin** at
`/apps/<agentId>/` (HTTP and websocket) behind the Keycloak session, with the
agent authorization matrix (owner / shared / admin; a stranger gets the
indistinguishable 404). For an agent created the old way the admin sets the
pair in the harness catalog; the backend rejects a pair that is only half set,
and a `serviceName` must be an RFC 1123 label (it becomes part of the service
hostname). An offering agent's recorded interface list is authoritative: one
without `web` (chat/terminal only) declares NO exposure and never inherits the
catalog row's pair.

Gateway requirements and facts:

- The console dials the **gateway Service** on its 8080 listener and selects
  the endpoint by TLS SNI + `Host` (both the bare service hostname), so the
  console needs its existing gateway CA and nothing new.
- **Gateway-mediated service routing must be on.** The `openshell-0.1.10`
  chart ships `gatewayConfig."openshell.gateway".enable_gateway_service_routing:
  false` for Kubernetes, and with it off an exposed service has **no routed
  address** at all (the console answers `503 app_unavailable` and never
  dials; the gateway itself says "No public URL is configured for this
  service"). `infra/dev-install` sets it to `true` in both gateway-values
  branches; an install created before that setting must converge the gateway
  release once (`install.sh oidc-enable`). The chart's other documented
  path (`[openshell.supervisor.app_listener]`) needs its own ingress and
  does not match this dial.
- The default service domain (`*.openshell.localhost`) is covered by the
  gateway's server certificate (verified live on `aj-dev` from
  `openshell-server-tls`), and the console reaches it through the gateway
  Service — no DNS or SAN change is needed.
- **Service-name grammar (#322).** `serviceName` becomes the gateway routing
  label (`<workspace>--<sandbox>--<name>`). The 0.1.10 gateway accepts only a
  lowercase DNS label of **at most 19 characters** with sandbox service
  routing on (`[invalid_config] service must be at most 19 characters for
  sandbox service routing`); the console enforces the same 1–19 bound at
  catalog PUT/POST, so a value it accepts cannot fail later at the agent's
  first start. A catalog row that predates the bound (20–63 characters)
  declares no exposure — the agent page simply offers no app — instead of a
  start that fails with a constant `502`.
- **Address resolution (#321).** With routing on, the service host is taken
  from `applicationUrl` when the gateway has a public application address,
  else from `url`, else from `gatewayUrl` — the proto's documented
  preference order. On gateway 0.1.10 with `enable_gateway_service_routing`
  and no public application address configured, `applicationUrl` is **empty
  by design** and the routed host (e.g.
  `default--<sandbox>--<service>.openshell.localhost`) arrives in
  `url`/`gatewayUrl`; reading only `applicationUrl` made every exposure
  unusable (`503 app_unavailable`). A candidate whose hostname is the
  console's configured gateway address (the `domain: false` shape) is never
  used — dialling it would loop back into the gateway. The console always
  dials the gateway's own port; the resolved address's port is informational
  only.
- A deployment that **changes the gateway service domain** must add that
  domain to the gateway server certificate's SANs (the chart's
  `pkiInitJob.serverDnsNames`, and the same wildcard shape); otherwise every
  proxied app answers 502 with a certificate-name error. The gateway's own
  config is the source of truth for the domain; no console or chart value
  changes.
- The exposed endpoint is **ingress to the gateway**, not sandbox egress: it
  needs no sandbox network-policy rule, so #295 does not gate it. The backing
  process must be running inside the sandbox — endpoints persist across
  stop/start, but the process does not, which is why a stopped agent answers
  `409 agent_not_running` from the console (a stop that races the cached
  status sweep can still relay the gateway's 412/502).
- A failure decision (expose/list failed, endpoint unusable) is cached for up
  to `APP_PROXY_ENDPOINT_CACHE_MS` (default 30 s) before the proxy retries,
  and a failed warm-up is retried at the next start/recreate — an exposed
  harness whose first expose failed shows "app unavailable" until then.

The proxied app shares the console origin: its JavaScript can call `/api/*`
as the viewing user. That is the **accepted known limitation** recorded in
ADR-012 (2026-11-30 decision) and `overview.md`; the console never forwards
the session cookie upstream and forces app cookies into the agent's prefix.
Live rows (code-server, both themes, stop/recreate, revocation, `deleteService`
and the two gateway probes) are owner-run; the feature is **not live-verified**
yet.

## OLM operators

Operators installed through OpenShift OperatorHub/OLM (cluster built-in
OLM/package-server is listed for completeness):

| Operator | Version (observed) | Purpose |
| --- | --- | --- |
| cert-manager operator | `v1.20.1` | Installed on the dev cluster; not required by either chart's defaults (the console Route is edge TLS with the router certificate; the gateway's certgen hook issues its mTLS Secrets) |
| Red Hat Build of Keycloak operator | `v26.4.16-opr.1` | The Keycloak IdP (namespace `keycloak`) — configuration companion: the [Keycloak configuration guide](keycloak-configuration.md) |
| OpenShift Data Foundation operator suite | `v4.20.19-rhodf` | Optional since #401: agent homes run on ordinary single-attach storage; the shared CephFS class is only needed for administrator-registered shared volumes (see [Storage classes](#storage-classes)) |
| OpenShift OLM/package-server | cluster built-in | Operator lifecycle for the above |

## Not OLM operators

These components are NOT OLM operators — they install via a kubectl
manifest or a Helm chart and are documented separately from the list
above. Versions observed 2026-10-10 (spike
[S5](../project/spikes/S5-openshift-admission.md)); OpenShell upgraded to
0.1.10 on 2026-11-28 (#265) and to 0.1.11 on 2026-12-01:

| Component | Version (observed) | Install method |
| --- | --- | --- |
| Agent Sandbox controller | `registry.k8s.io/agent-sandbox/agent-sandbox-controller:v1.0.6` (CRD `sandboxes.agents.x-k8s.io/v1beta1`) | `oc apply --server-side -f sandbox.yaml` from the release — `install.sh controller` (#118) downloads and verifies [`sandbox.yaml`](https://github.com/kubernetes-sigs/agent-sandbox/releases/download/v1.0.6/sandbox.yaml) (sha256 `b995db5839f2bdca3a24b8bbefdec405df662d6dd223eec8f5dc74098c974231`) before applying it. **Alternative, not validated here:** on OpenShift AI 3.5 the Red Hat build of Agent Sandbox is an OLM Subscription (`agent-sandbox-operator`, channel `preview-0.9`, same CRD group); the AgentOps workshop runs the gateway on it. Install one or the other, never both |
| OpenShell gateway | `openshell-0.1.11` (OCI `quay.io/ai-openshell/charts/openshell`, tgz sha256 `d1a1694e8e5b34a43588f69710a67f64ad3ab26ddacc3f5ef4aeb4a9c644d4a6`; live upgrade 2026-12-01: pod image `quay.io/ai-openshell/gateway:0.1.11`, rendered supervisor `quay.io/ai-openshell/supervisor:0.1.11`); Kubernetes ≥ 1.33 is upstream's minimum tested version; the chart's `agentSandbox.preflight` requires the Agent Sandbox CRD to be served (it is) | Helm chart, one release per namespace — § Install order step 3 |
| `openshell` CLI | 0.1.11 (installed from the verified release tarball; `status` reports 0.1.11) | Linux x86_64 musl tarball from the GitHub release, verified against its `openshell-checksums-sha256.txt` |

The **sandbox runtime image** is not part of the observed row: the chart
does not render `sandbox_runtime_image` under default values, so the
gateway's built-in default (`quay.io/ai-openshell/sandbox:<appVersion>`,
i.e. `0.1.11`) applies. That tag is the chart's appVersion-derived
default, not a recorded observation — see `lessons.md` § OpenShell
0.1.11.

Network prerequisite: OVN-Kubernetes is the CNI — it enforces the
per-sandbox `NetworkPolicy`, a hard OpenShell requirement (verified by
spike S5).

## Optional: Kata runtime class (OpenShift sandboxed containers)

The OpenShift sandboxed containers operator (Kata runtime class) is
**OPTIONAL** — only if the S9/#11 defense-in-depth hardening path is
wanted. Spike [S9](../project/spikes/S9-kata-runtime-class.md) recorded a
no-go on the current cluster (KubeVirt node, not bare metal — the
operator's own CSV requirements exclude it), while the
`pod.runtime_class_name` driver plumbing verified go: a sandbox template
may carry the class per-create once a target cluster exposes a Kata
`RuntimeClass`. Do not install the operator on a cluster where it would
breach node etiquette (see S9 §1).

## Storage classes

Agent home volumes are only ever mounted by their own pod, so they need no
shared storage (#401, 29.3). Two class shapes work:

| Class type | `volumeBindingMode` | What it gives |
| --- | --- | --- |
| Single-attach block (`ReadWriteOnce`) | `WaitForFirstConsumer` or `Immediate` | The normal case: one pod per agent home. `WaitForFirstConsumer` binds the claim when the first pod schedules — `POST /api/agents` creates the claim without waiting and the first start waits, after the sandbox exists, for `agentVolumes.bindTimeoutMs` (a claim that never binds is the named `volume_provision_failed` step failure; the pod scheduling is what binds it). `Immediate` keeps #79's create-time Bound wait. |
| Shared filesystem (`ReadWriteMany`, e.g. `ocs-external-storagecluster-cephfs`) | must be `Immediate` for the create-time wait | Needed only by administrator-registered **shared volumes** (`/sandbox/shared/<name>`), which several agents mount at once. Agent home volumes keep working on it. |

The class and its binding mode are deployment settings because the
console's namespaced Role cannot read the cluster-scoped `StorageClass`
object (owner decision 2026-12-03: a Helm setting, no ClusterRole):
`agentVolumes.storageClass` plus `agentVolumes.bindingMode`, and
`agentVolumes.accessMode` for the claim's mode. The backend validates both
at boot. The dev cluster's default class
(`ocs-external-storagecluster-ceph-rbd`) is single-attach and
`WaitForFirstConsumer`, so a default-class install sets
`storageClass: ""`, `accessMode: ReadWriteOnce`,
`bindingMode: WaitForFirstConsumer`. Every path that replaces a pod waits
for the old one first: recreate deletes the sandbox and waits for it to be
gone, a create retries (bounded by `agentRuntime.deleteTimeoutMs`) while the
gateway reports the previous workload Pod still holds the volume, and the
reconciler never starts a sandbox the stop step has not observed gone.

### `agentVolumes.*` (#79, #401)

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `agentVolumes.storageClass` | `AGENT_VOLUME_STORAGE_CLASS` | `ocs-external-storagecluster-cephfs` in the chart; `''` in the backend (omit `storageClassName`, i.e. the cluster's own default class) | The class for per-agent claims. Must match `agentVolumes.bindingMode`: an `Immediate` class with `bindingMode: Immediate`, a `WaitForFirstConsumer` class with `bindingMode: WaitForFirstConsumer`. dev-install writes it (`AGENT_VOLUME_STORAGE_CLASS`, defaulting to the legacy `STORAGE_CLASS_RWX` when a params file still sets it). |
| `agentVolumes.accessMode` | `AGENT_VOLUME_ACCESS_MODE` | `ReadWriteOnce` | The claim's access mode (#401): one pod mounts an agent's home, so single-attach is the default. `ReadWriteMany` stays reachable for an installation on a shared class; existing claims keep the mode they were created with. The backend fails at boot on any other value. |
| `agentVolumes.bindingMode` | `AGENT_VOLUME_BINDING_MODE` | `Immediate` | The configured class's `volumeBindingMode` (#401; the console cannot read StorageClass). `Immediate`: `POST /api/agents` waits for Bound and rolls back with `502 volume_provision_failed`. `WaitForFirstConsumer`: the create answers with the claim Pending and the first start waits for Bound after the sandbox exists, recording the named `volume_provision_failed` on a timeout and leaving the sandbox for a Recreate (the pinned gateway deletes by name only). The backend fails at boot on any other value. |
| `agentVolumes.size` | `AGENT_VOLUME_SIZE` | `10Gi` | The fallback size for an agent volume: a harness catalog row's `volume_size` (Administration → Harness catalog, #94) overrides it for that harness's new agents and kept volumes, exactly as a saved DB quota row overrides its env seed — except that an agent created from an offering uses its recorded release's `volumeSize` first (#366), on both the create and the start-time re-provision. A running or kept volume keeps the size it was created with. |
| `agentVolumes.bindTimeoutMs` | `AGENT_VOLUME_BIND_TIMEOUT_MS` | `60000` | How long a bind wait runs: `POST /api/agents` for an `Immediate` class (which rolls back and answers `502 volume_provision_failed`), or the first start for `WaitForFirstConsumer` (after the sandbox exists). For the Immediate case the Route's `route.timeoutSeconds` (`haproxy.router.openshift.io/timeout`) must exceed this plus margin, or a slow bind can return a client-visible timeout for a create that actually succeeded; the chart fails the render when `route.timeoutSeconds × 1000` is below this value. The reconciler's lease envelope prices the WaitForFirstConsumer wait, so the Route timeout does not cover it. |

There is also an `AGENT_VOLUME_NAMESPACE` env var with no chart value: it
must equal the gateway's sandbox namespace (both the RBAC Role and the
gateway's admission check assume it), which in practice is always the
console's own ServiceAccount namespace — leave it unset.

### `agentRuntime.*` (#80)

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `agentRuntime.deleteTimeoutMs` | `AGENT_SANDBOX_DELETE_TIMEOUT_MS` | `45000` | The delete bound used by the synchronous `DELETE /api/agents/:id` (it waits for the gateway to confirm the sandbox is gone before clearing the row and the volume; a timeout answers `504 agent_runtime_timeout`) and by the reconciler's `recreate` step (`deleteAndWait` in `agents/runtime.ts`). Start/Stop/Recreate routes do not wait for the gateway: they write the desired state and answer `200` with the projected status, and the reconciler owns the gateway calls under its PostgreSQL lease (#372, ADR-018) — the lease TTL envelope covers both delete legs. Accepted range 1000–80000 (integer, pattern `^[1-9][0-9]{3,4}$`); the backend refuses to start on an out-of-range value. `agentRuntime: null` (the chart's nil-safe default) renders nothing, falling back to the backend's compiled-in `45000`. Raising it past roughly 70 s needs `route.timeoutSeconds` raised too (below): both DELETE legs — the admission RPC and the `waitDeleted` poll — use this value, so DELETE's sandbox leg is up to `2 ×` it plus the volume step; the #236 credential teardown is budget-bounded rather than unbounded: the DELETE derives one budget of `lockWaitMs + 2 × deleteTimeoutMs + 10 s − 5 s` (`agents/delete-budget.ts`, 125 s at these defaults) and starts a credential row only while the remaining budget funds both of its gateway calls (`2 × agentGateway.rpcTimeoutMs`) plus the volume step's own 10 s reserve — 40 s at the defaults. A step the budget cannot fund answers the fixed `502 credential_teardown_failed` with the row, the volume and the credential rows kept, so a retry converges; at the pathological bound (every gateway delete hitting its 15 s deadline) a 20-credential agent can need ~7 converging attempts. Raising `agentGateway.rpcTimeoutMs` widens that per-credential worst case and shrinks how many rows fit per attempt. |
| `agentRuntime.lockWaitMs` | `AGENT_LOCK_WAIT_TIMEOUT_MS` | `30000` | How long an operation that still takes the in-process per-agent lock — a configuration write (config PUT — #179 — or the credential POST/DELETE — #176/#235, the same lock), a synchronous `DELETE /api/agents/:id`, or a network-request approval (#175, its OWN per-agent `network-approval:` key space, so an approval never queues behind a lifecycle holder) — waits for it before answering `409 agent_busy`. Start/Stop/Recreate no longer take this lock: the routes write the desired state and answer `200` with the projected status, and the reconciler's PostgreSQL lease serializes the gateway steps across replicas (#372, ADR-018). The 409'd operation is CANCELLED, not deferred — it never runs after the 409. Accepted range 1000–80000 (integer, pattern `^[1-9][0-9]{3,4}$`); the backend refuses to start on an out-of-range value. 30 s is the chosen wait bound, not an RPC deadline: a config-write holder is bounded by one mutating RPC (`GATEWAY_RPC_CREATE_TIMEOUT_MS`), but a credential POST's holder spans a profile import and a provider create (each up to that deadline) plus database and ceiling work, so a single holder can exceed 30 s and an operation queued behind it answers `409` — correct (the agent IS busy). A credential DELETE's holder span is its three teardown RPCs — the provider detach from the agent's sandbox (#248), then the provider delete and the profile delete, each bounded by `GATEWAY_RPC_TIMEOUT_MS` — so its wait plus that span is at most `lockWaitMs + 3 × 15 s` = 30 s + 45 s = ≤ 75 s at the defaults, inside `route.timeoutSeconds` (130 s) (#235, #248). Raising `GATEWAY_RPC_TIMEOUT_MS` re-prices that worst case, so it must be re-checked against `route.timeoutSeconds`. Chart-reachable through `agentRuntime.lockWaitMs` (nil-safe like `deleteTimeoutMs`). Route-timeout interaction (#179, #236): a contended config write or DELETE adds its full wait in front of its own steps; a contended DELETE is roughly `lockWaitMs + 2×deleteTimeoutMs + volume` (~130 s, covered by the 130 s default). Start/Stop/Recreate add nothing to `route.timeoutSeconds`: no gateway call runs inside the request — the reconciler's step runs under its lease after the route has answered (the `route.timeoutSeconds` paragraph in the values block below carries the same arithmetic). |

### `agentGateway.*` (#181)

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `agentGateway.rpcTimeoutMs` | `GATEWAY_RPC_TIMEOUT_MS` | `15000` | The per-call deadline on the console→gateway facade's read/list calls and the start/stop admission legs (connect `CallOptions.timeoutMs` → the wire `Grpc-Timeout` header, which the gateway can enforce server-side). DELETE's sandbox-removal admission is NOT bounded here: it uses `agentRuntime.deleteTimeoutMs` (#236, so a slow controller admission is not misclassified), and a deadline abort on it scopes as 409 `lifecycle_outcome_unknown` while keeping the row and volume (#224). A deadline abort on the other mutating RPCs classifies as 409 `agent_busy` (outcome uncertain, no automatic second attempt); on a read it maps to the route's sanitized 5xx. The credential teardown prices one credential row at `2 ×` this value and the DELETE's budget admits only rows it can fund (#236). The two interactive exec streams stay unbounded by design. Accepted range: any positive integer — the backend fails loud at boot on `0` or an unparsable value. Nil-safe chart key: a release predating it renders nothing (backend default 15000). |
| `agentGateway.rpcCreateTimeoutMs` | `GATEWAY_RPC_CREATE_TIMEOUT_MS` | `30000` | The per-call deadline on the facade's create/import/update calls (a provider import carries a profile body; a create provisions). Same contract, fail-loud and nil-safety as `rpcTimeoutMs` (backend default 30000). `deleteAndWait`'s admission and wait legs are both bounded by `agentRuntime.deleteTimeoutMs`; `route.timeoutSeconds` (130 s) covers `2 ×` that plus the volume/lock legs (#236). The reconciler's lease TTL is derived from this bound at boot (#372, ADR-018), so raising it also lengthens the crash-recovery window — the time a crashed worker's agent stays leased. |

### `agentLimits.*` (#139, #143)

Both values are integers `0..10000` (`0` = no bound), as is the DB-only
`maxRunningAgentsPerUser` in the same singleton. The chart's
`infra/helm/agents-jukebox/values.schema.json` validates both keys at
render (#253): a non-integer, negative or above-`10000` value fails
`helm template`/`helm upgrade` naming the key and the range before anything
is applied. The backend's env loader and dev-install still reject an
out-of-range value at boot — the schema just fails the deploy earlier.

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `agentLimits.maxPerUser` | `AGENT_MAX_PER_USER` | `5` | `POST /api/agents` answers `409 agent_limit_reached` once a non-admin caller owns this many agents. `0` = no cap. Members of `console.auth.adminGroup` are exempt (the namespace storage quota below still bounds them). A `deleteData=false` volume is orphaned: its agent row — and this cap slot — is gone, so the kept volume is **not** counted here (the kept-volume bound below owns it), while its PVC still consumes `storageQuota.*` until it is purged. Since #94 this value is the **boot seed/fallback** of the DB `quotas` singleton, not the enforcement source: an administrator adjusts the live value at runtime in Administration → Quotas and the edit survives restarts (a restart with an unchanged env writes nothing). The Agents page shows `X of Y agents · R of N running` and disables Create at the cap with the reason (#189); the `409` remains the gate. |
| `agentLimits.maxKeptVolumesPerUser` | `AGENT_MAX_KEPT_VOLUMES_PER_USER` | `5` | #143 — `DELETE /api/agents/:id?deleteData=false` answers `409 kept_volume_limit_reached` — BEFORE anything is destroyed — once the agent OWNER's kept-volume ledger holds this many volumes. `0` = no bound. Admins are exempt for their OWN agents only: an admin deleting another user's agent is refused against that user's bound. `deleteData=true` is never refused. A kept volume is **not** counted by `maxPerUser` (a separate bound, by design). Pre-existing orphans (kept before this release, or purged outside the console) are not counted. Seed/fallback of the same `quotas` singleton (`updated_by IS NULL`), runtime-adjustable in Administration → Quotas — never deploy-time only. Nil-safe chart key: a release predating it renders nothing and the backend uses its compiled default `5`. |

### `networkPolicy.*` (#86, 9.3)

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `networkPolicy.globalAllow` | `AGENT_NETWORK_GLOBAL_ALLOW` | `["*"]` | The seed/fallback admin ceiling for agent egress, a JSON array. Since M10 10.2 (#91) the effective ceiling is the DB-backed global policy an administrator saves under Administration (`/api/admin/network-policy`); precedence is **saved DB row > this value > the compiled-in `["*"]`**, and with no saved row the deployment behaves exactly as before. `["*"]` = open ceiling (no host blocked by the admin); a list of hosts = allowlist — entries may be hostnames or `*.domain` patterns (the ceiling matcher admits a wildcard's subdomains only; the apex must be listed explicitly). The saved policy also carries a blocklist (deny precedence: a host in both lists is blocked). A bare `*` must be ALONE; an empty list is refused at backend boot (it would silently deny every host). The composer never emits wildcard rules for the sandbox (S11 Q1 probes 4/5 — a wildcard never matched through the supervisor DNS-mapping path on 0.1.5; not re-verified on 0.1.10), so ceiling wildcards only widen what the admin admits. Read through a 15 s TTL cache (invalidated immediately on the writing replica), so an admin edit reaches the effective-policy report, the PUT-config live apply, create/recreate and the pending-review projection within ~15 s — never a redeploy; since #192 an admin save also pushes the new ceiling to every running agent before its PUT answers (see `networkPolicy.push.*` below), and non-running agents pick the change up at their next create, recreate or configuration save. Applied at create/recreate and live on the PUT config path (a failed live apply always bumps `configVersion` so `restartRequired` stays the honest pending signal; a `PUT` whose status projection degrades to `error` — the running state is unproven — bumps when the request's hosts changed, an unchanged-hosts write has nothing to apply and does not bump; an `env` change is never live and also keeps it pending until the next recreate). Nil-safe in the chart: a release predating the key renders nothing and the backend's compiled-in `["*"]` applies. The Administration page's first save over this deployment default asks for confirmation first, naming this value and `AGENT_NETWORK_GLOBAL_ALLOW` (#186): from that save on the DB row wins and this value stops applying. There is no in-product revert: the admin route is `GET`/`PUT` only (no `DELETE`, no UI control), and re-saving the deployment values does not help while the row exists — the read keeps answering `source: 'database'`. To revert, delete the singleton row (`DELETE FROM global_network_policy;`) over the PostgreSQL port-forward documented in § PostgreSQL; the admin read then reports `source: 'env'` again and every ceiling consumer converges within the 15 s cache TTL. |
| `networkPolicy.push.maxAgents` | `AGENT_NETWORK_POLICY_PUSH_MAX_AGENTS` | `100` | #192 — how many running agents one admin save of the global policy pushes the new ceiling to (candidates in agent-id order; the rest are reported `skipped` / `code: 'cap'` in the PUT's `push` report). Accepted range 1–1000 (integer, pattern `^[1-9][0-9]{0,3}$`); the backend fails loud at boot on anything else. Deploy-time only (no runtime admin surface). Raising it does not add a time term to `route.timeoutSeconds` (the budget bounds starts) — see the `budgetMs` row for the arithmetic. Nil-safe chart key: a release predating it renders nothing (backend default 100). |
| `networkPolicy.push.budgetMs` | `AGENT_NETWORK_POLICY_PUSH_BUDGET_MS` | `45000` | #192 — the wall-clock budget for STARTING new pushes during one admin save (measured from the status sweep; a started push runs to completion). Agents past it are reported `skipped` / `code: 'budget'` — never silently dropped — and no retry is scheduled. Accepted range 1000–80000 (integer, pattern `^[1-9][0-9]{3,4}$`); the backend fails loud at boot on anything else. `route.timeoutSeconds` (130 s) must cover the sweep (`GATEWAY_RPC_TIMEOUT_MS`, 15 s per page) + this budget + the last attempt (≈ 47 s common case: 2 s lock wait + 15 s `statusOf` + 30 s `applyNetworkPolicy`; up to ≈ 107 s when both approval-drift re-apply rounds fire, 2 × 30 s more) + DB/serialization ≈ 1 s: ≈ 108 s at the default 45000, so the safe budget ceiling is ≈ 67 s with a single-page sweep (each additional sweep page adds 15 s), and the pathological-drift attempt can exceed 130 s even at the default. When the Route timeout fires the admin gets a 504 while the push keeps running server-side — the save already landed, so no data is lost. Neither knob is scaled automatically. Nil-safe chart key: a release predating it renders nothing (backend default 45000). |

### `presence.*` (#201)

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `presence.pollMs` | `PRESENCE_POLL_MS` | `5000` | Per-agent OSC 7501 tap poll interval (one-shot exec per pane per tick). `0` = off. Nil-safe chart key: a release predating it renders nothing (backend default 5000). The backend fails loud on a non-integer or a value above 1000000. |

### `ready.*` (#182)

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `ready.dbTimeoutMs` | `READY_DB_TIMEOUT_MS` | `2000` | How long `GET /api/ready` waits for its `SELECT 1` before answering `503 not_ready`. Must stay below the readiness probe's `timeoutSeconds` (5 s, hardcoded in `console-deployment.yaml`): the backend fails loud at boot on `0`, a non-integer, or a value ≥ 5000. Nil-safe chart key: a release predating it renders nothing (backend default 2000). The 503 body is constant (`database check failed` — the route is unauthenticated); the driver detail goes to the server log. The readiness probe needs a console image that registers `/api/ready` — an older image pinned against this chart stalls the rollout on 401/404 probes. |

### `shutdown.*` (#180)

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `shutdown.graceMs` | `SHUTDOWN_GRACE_MS` | `30000` | How long the backend drains after `SIGTERM`/`SIGINT` before force-exiting. On signal: new requests answer `503` (Fastify `return503OnClosing`), live terminal sockets close `1001` (the frontend's retryable close branch auto-reconnects to the replacement pod), the reconciler stops **first** (its timer is cleared: no new tick starts, though a tick already in flight can still claim one more batch before it observes the stop; its current step is not canceled and its lease heartbeat stops when the process does — a step cut at pool close leaves its lease to expire and the next pod/boot retries, idempotent by design, #372/ADR-018), then the presence collector, the permission and retention sweeps, then the Fastify `onClose` hooks run (DB pool `end()`, `wss.close()`); clean drain exits 0, an overrun force-exits 1. Accepted range 1000–120000 (integer); the backend refuses to start on an out-of-range value. Nil-safe chart key: a release predating it renders nothing (backend default 30000). |

The chart's console container adds `lifecycle.preStop` (`sleep 5` — the
OpenShift Route/Service stops sending new connections to the pod before
SIGTERM arrives) and `terminationGracePeriodSeconds: 45` (5 s preStop + the
30 s default grace + margin; raise it when `shutdown.graceMs` rises). Note
the #179 interplay: an in-flight agent DELETE can legally run longer than
the grace (`agentRuntime.deleteTimeoutMs`, 45 s default) — a shutdown cut
past the bound leaves it outcome-uncertain, and #179's per-agent lock/
replay semantics own the retry.

### `consoleLimits.*` (#184)

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `consoleLimits.credentialMaxPerAgent` | `CREDENTIAL_MAX_PER_AGENT` | `20` | The per-agent credential cap: the counted insert answers `409 credential_limit_reached` (api.md § credential create) once an agent owns this many credentials. `0` = the cap is disabled — the ONLY knob here where 0 is valid. Accepted range 0–1000000 (integer, pattern `^(0&#124;[1-9][0-9]{0,6})$`); the backend fails loud at boot on anything else (a typoed value never silently disables the cap: the chart renders the raw string and the loader pattern-matches it). Nil-safe chart key: a release predating it renders nothing (backend default 20). |
| `consoleLimits.termMaxSocketsPerAgent` | `TERM_MAX_SOCKETS_PER_AGENT` | `3` | The per-agent terminal websocket cap: the `/term` upgrade answers a raw `503 terminal_limit_reached` once this many live sockets exist on one agent. Accepted range: any positive integer — the backend fails loud at boot on `0` or a non-integer (`positiveIntEnv`). Nil-safe chart key: a release predating it renders nothing (backend default 3). |
| `consoleLimits.termMaxSocketsPerUser` | `TERM_MAX_SOCKETS_PER_USER` | `8` | The per-user terminal websocket cap across all of a caller's agents; members of `console.auth.adminGroup` are exempt from THIS bound only (the per-agent cap above still stops an admin on a single agent — ADR-011). Same fail-loud contract and nil-safe chart key as `termMaxSocketsPerAgent` (backend default 8). |
| `consoleLimits.sessionMaxStreamsPerAgent` | `SESSION_MAX_STREAMS_PER_AGENT` | `3` | The per-agent session SSE stream cap (#355): admission happens before any header and answers `429 stream_limit_reached`. Accepted range: any positive integer — the backend fails loud at boot on `0` or a non-integer (`positiveIntEnv`). Nil-safe chart key: a release predating it renders nothing (backend default 3). |
| `consoleLimits.sessionMaxStreamsPerUser` | `SESSION_MAX_STREAMS_PER_USER` | `8` | The per-user session SSE stream cap across all of a caller's agents (#355); members of `console.auth.adminGroup` are exempt from THIS bound only (the per-agent cap above still applies). Same fail-loud contract and nil-safe chart key as `sessionMaxStreamsPerAgent` (backend default 8). |

The lifecycle/ticket rate limits (start/stop/recreate 10/min, ticket mint
30/min) and the `/term` ticket TTL (30 s, purge on every mint plus the login
sweep, no entry cap — the `term_tickets` table is bounded only by those
sweeps) are compiled-in, NOT tunable here; the tickets themselves are
database rows.

### `sessions.permissionTimeoutSeconds` (#356)

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `sessions.permissionTimeoutSeconds` | `SESSION_PERMISSION_TIMEOUT_S` | `300` | How long a pending session permission request may stay unanswered before the console's sweeper expires it (`expired` event + `deny` command + one `session.permission` audit line). Positive integer; the backend fails loud at boot on `0` or a non-integer (`positiveIntEnv`), and `values.schema.json` rejects `< 1` before render. Nil-safe chart key: a release predating it renders nothing and the compiled-in default (300) applies. Two consumers from the one loaded value: the console's row `expires_at` + sweep cadence (`clamp(timeout/4, 1 s, 30 s)`), and the sandbox's `JUKEBOX_PERMISSION_TIMEOUT_S` (#354's runtime composition) for the host's own backstop at **setting + 30 s**. Both sides deny; whichever fires first wins and the other is a no-op. Deploy-time only — no per-agent, per-session or per-request override. |

### `sessions.wakeTimeoutSeconds` (#375)

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `sessions.wakeTimeoutSeconds` | `SESSION_WAKE_TIMEOUT_S` | `300` | How long the chat shows the waking state after a message to a stopped agent before reporting the failure (#375). Served to the client in the message 202 and in the cap refusal's 409 (so the retried start is bounded the same way); the stored message is never expired or dropped. Positive integer; the backend fails loud at boot on `0`/non-integers (`positiveIntEnv`) and `values.schema.json` rejects `< 1`. Nil-safe chart key: a release predating it renders nothing and the compiled default (300) applies. |

### `sessions.retentionDays` (#362)

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `sessions.retentionDays` | `SESSION_RETENTION_DAYS` | `90` | How long conversation content is kept after a session's last activity; `0` = keep everything (valid here, unlike the positive-only session values). Expiry deletes the session's `session_events`, `session_outbox` and `session_permission_requests` rows and sets `content_deleted_at` + `state = 'ended'` in one transaction per session, keeping the row and `next_seq` (never reset — a stale resume cursor must not reuse a seq) and clearing its title. The session then lists as ended with an empty history. The sweep runs ~60 s after boot and hourly, at most 20 batches of 500 ids per tick, one replica at a time via the `'ajrt'` advisory lock (a replica that cannot take it skips the tick); its log line carries counts only. Accepted range 0–3650, fail-loud at boot, schema rejects outside; nil-safe chart key (backend default 90). No new table, index or migration — `018`'s `sessions_retention_idx` serves the candidate scan (the query uses `COALESCE(last_event_at, created_at)`, so PostgreSQL may filter rows after the partial-index scan; that residual is bounded to one hourly batch scan per deployment). No per-agent or per-session knob. An administrator still sees metadata only (D1) with `title: ''` in the list; no admin content view exists. The agent's owner may delete a session row at any time (`DELETE /api/agents/:id/sessions/:sid`, `204`, one `session.delete` audit line with ids only). |

The advisory lock holds one pool client for the tick, so the console's
`DATABASE_POOL_MAX` must be at least 2 (default 10); the backend refuses to
start when retention is enabled (any non-zero value) with a smaller pool, and
`0` (keep everything) never locks a client. A session's event rows are deleted
in bounded chunks per statement inside the one transaction, so an
unusually long history cannot trip `DATABASE_STATEMENT_TIMEOUT_MS`; the
cutoff is re-checked inside that transaction (a message accepted after the
candidate selection keeps the content), and one session's failure is
counted, its id excluded for the rest of the tick (retried next tick), never
an aborted tick.

### `sessions.eventLimitBytes` (#607)

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `sessions.eventLimitBytes` | `SESSION_EVENT_LIMIT_BYTES` | `52428800` (50 MiB) | Per-agent byte cap for stored session events (sum of `payload::text` bytes across all sessions of one agent). Reaching it refuses new turns with `409 session_limit_reached` — existing history stays readable, deleting a session frees its share, other agents are unaffected. `0` = no cap. Accepted range 0–1 GiB (`1073741824`); the backend fails loud outside it (`loadSessionEventLimitBytes` pattern `^(0&#124;[1-9][0-9]{0,9})$` + max check) and `values.schema.json` rejects it before render. Nil-safe chart key: a release predating it renders nothing and the compiled default applies. Operator sizing: `postgresql.persistence.size` must cover `2Gi infra + agents*eventLimitBytes + headroom`; the shipped `1Gi` fits the 50 MiB default (e.g. 5 agents × 50 MiB ≈ 250 MiB + infra). |

### `sessions.filesMaxBytes`, `sessions.filesMaxPerRequest`, `sessions.filesRatePerMinute` (#379)

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `sessions.filesMaxBytes` | `SESSION_FILES_MAX_BYTES` | `104857600` | Per-file upload/download cap (100 MiB). An upload whose declared `Content-Length` exceeds it answers `413 file_too_large` before the body is read, and a stream crossing it is aborted the same way; a download above it answers `413`. Integer `1..536870912` (the shared `SESSION_FILE_MAX_BYTES_CEILING` the host refuses above — never clamped); the backend fails loud at boot (`positiveIntEnv` + the ceiling) and `values.schema.json` rejects the range before render. Nil-safe: a release predating the key renders nothing and the compiled default applies. |
| `sessions.filesMaxPerRequest` | `SESSION_FILES_MAX_PER_REQUEST` | `20` | The declared `count` cap of one upload request (`413 too_many_files`); the panel refuses a larger selection before sending. Integer `1..100`; the backend loader fails loud outside it and the schema rejects it. Nil-safe like every session key. |
| `sessions.filesRatePerMinute` | `SESSION_FILES_RATE_PER_MINUTE` | `60` | Per-user `POST /api/agents/:id/files` rate in a 60 s bucket (`429 rate_limited`); the per-request `count` cap plus this rate bound the cross-request volume of the one-file-per-request raw-body form. Integer `1..600`; the backend loader fails loud outside it and the schema rejects it. Nil-safe. |

The download route is an unlimited GET like every other read (it streams from
the channel, holds no console memory for the body, and the per-transfer
window is the flow control), and the panel reads the effective limits back
from `GET /files/list` rather than hardcoding them.

The archive export/import routes (#381) reuse the same `sessions.filesMaxBytes`
cap in both directions (the `Content-Length` of an import is checked before
the body is read; an export above the cap is refused before the first chunk).
The entry count (10,000) and archive directory depth (8) are code constants
(`SESSION_ARCHIVE_MAX_ENTRIES`, `SESSION_ARCHIVE_DIR_MAX_DEPTH`) — no chart
key. Save points require `git` in the image: the hmbox Containerfile installs
it, and the memory directory is a plain directory on the existing agent
volume (no new storage class or snapshot resource). The directory is the
catalog row's `memoryDir` (`038-harness-memory-dir.sql`; `.hermes` on hmbox,
`null` elsewhere), seeded from the compiled default.

### Offerings (#365, M25)

The console validates every Record Store offering definition itself, whether
the caller supplies the document or a reference to an approved repository at
a pinned commit. The approved repositories and the discovery location are
platform configuration; **nothing in a request can add a repository, change
the fetch host or name a credential**. The contract is v0.2
(`record-store/v1alpha2`); the four schemas are vendored at commit
`df1085a36595f14b98504a726b39d13dceebbc75` (see
`apps/backend/src/offerings/schemas/README.md` for provenance and the
rule-to-refusal checklist).

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `offerings.sources` | `OFFERING_SOURCES` | `[]` | Approved source repositories as JSON `[{"repository":"https://github.com/<owner>/<repo>","tokenPath":"/mounted/file"}]`; `tokenPath` is optional. Only `https://github.com/<owner>/<repo>` is accepted; the backend canonicalises it (lower-case host/path, no `.git`, slash, port, query, credentials) and refuses any other host at boot. An empty list means every reference answers `source_not_approved`; a directly supplied document still validates. |
| `offerings.approvedRegistries` | `OFFERING_APPROVED_REGISTRIES` | `["quay.io/rh-aiservices-bu/agents-jukebox-images"]` | #366 — the registry/repository prefixes (`host[:port]` plus optional path segments) an offering's digest-pinned runtime image must extend (the image starts with `<prefix>/`). Entries are trimmed, lower-cased and must be a bare prefix (no tag); an invalid shape or a duplicate fails at boot. Three states: a list is the allow-list; omitting the key (or `null`) renders no env and the backend applies the compiled default, that same shipped registry; an explicit `[]` is a deliberate lockdown (every offering image refused `offering_unsupported`), never a fallback to the default. The digest pin is invariant 5's supply-chain guarantee; the list is the operator's registry choice (a mirror is legitimate). |
| `offerings.discovery.repository` / `.path` | `OFFERING_DISCOVERY` | unset | The trusted discovery location (repository + repository-relative catalogue path), published as configuration. M25 reads no catalogue (owner decision 2026-12-03); both keys must be set for the env entry to render. |
| `offerings.sourceToken.secretName` / `.secretKey` / `.mountPath` | `OFFERING_SOURCE_TOKEN_PATH` | unset | The optional private-source token. An existing Secret in the release namespace is mounted read-only at `mountPath`, and the backend env carries the **file PATH only** (the `console.auth.clientSecret` pattern; invariant 3). The token is read per fetch, registered with the credential log scrubber for the request's lifetime and never logged. A source entry's own `tokenPath` overrides the deployment-wide path. |
| `offerings.fetchTimeoutMs` | `OFFERING_FETCH_TIMEOUT_MS` | `10000` | Wall-clock bound of one fetch; a timeout is `offering_source_unavailable` (retryable). Accepted 1000-120000; the backend fails loud outside it. |
| `offerings.maxDocumentBytes` | `OFFERING_MAX_DOCUMENT_BYTES` | `262144` | Size cap applied before parsing a supplied document and to a fetched response (streamed and declared `content-length`). A larger document is `offering_invalid` with rule `document_too_large`. Accepted 1024-4194304 (the `kube/request.ts` 4 MiB ceiling); the backend fails loud outside it. |
| `offerings.cacheEntries` | `OFFERING_CACHE_ENTRIES` | `64` | Bound of the in-memory cache keyed by repository, commit and path. A pinned commit is immutable, so entries never expire; the least recently used is evicted past the bound. Accepted 1-1024. |
| `offerings.cacheMaxBytes` | `OFFERING_CACHE_MAX_BYTES` | `8388608` (8 MiB) | The total retained document bytes — the cache's real memory bound; the coldest entries are evicted when either this or `cacheEntries` is exceeded, and a single document larger than the budget is served but never retained. Accepted 65536-67108864; the backend fails loud outside it. |
| `offerings.skills.maxBytesPerSkill` | `OFFERING_SKILL_MAX_BYTES` | `5242880` (5 MiB) | #368 — per-skill byte bound of a delivered skill directory. Over it is `skill_too_large`, never a truncation. Accepted 1024-67108864. |
| `offerings.skills.maxFilesPerSkill` | `OFFERING_SKILL_MAX_FILES` | `200` | Per-skill file-count bound (`skill_too_many_files`). Accepted 1-1000. |
| `offerings.skills.maxDepthPerSkill` | `OFFERING_SKILL_MAX_DEPTH` | `8` | Per-skill path-depth bound (`skill_path_too_deep`). Accepted 1-32. |
| `offerings.skills.maxSkills` | `OFFERING_SKILLS_MAX` | `20` | Skills an offering may declare (`skill_limit_exceeded`). Accepted 1-200. |
| `offerings.skills.maxBytesTotal` | `OFFERING_SKILLS_MAX_BYTES` | `26214400` (25 MiB) | Total bytes across one offering's skills (`skill_too_large`). Accepted 1024-268435456. |

**Skill delivery (#368).** A start for an agent that records
`skill_revisions` fetches every pinned skill directory in the console before
any prompt is released. The transport is the owner's Q4 decision: ONE pinned
commit tarball per skill directory (`codeload.github.com/<repo>/tar.gz/<40-hex>`),
decompressed with `node:zlib` and parsed as ustar in the console (the
workspace has no tar package); only regular files under the pinned directory
are extracted, pax extended-header paths are honoured (Git's long names),
links and unknown entry types are refused, every path is checked (`..`,
absolute, backslash, NUL, depth), a directory without a root `SKILL.md` is
`skill_path_invalid`, and modes are normalized to 0644. Content is never logged. Once a channel is live, the session service
queues prompts and `session_new` until every skill for the current generation
is confirmed (`canExecute`); the host's per-chunk `command_ack` ids
(`<install uuid>:<sequence>`) never touch the UUID-only outbox. The
console then sends chunked `install_skills` commands over the session
channel, carrying the console's effective per-skill bounds on the first frame
of each skill; the session host enforces those values against a compiled
ceiling (64 MB / 1000 files / depth 32 — the maxima this config accepts) and
names the bound it refused. The session channel protocol is version 2 for an
agent that records skills: a version-1 host is refused at hello with
`skill_install_unsupported`, because it would close on the first
`install_skills` frame. The host writes each skill atomically under the
adapter's skill directory, which must resolve inside the agent home (real
paths, checked before staging) — `<home>/.config/opencode/skills/<id>` is a
symlink into a versioned read-only directory (0444 files, 0555 directories),
never over a directory it did not mark; a different revision of a marked
directory is swapped in by one atomic rename so a pin change converges on the
volume that survives recreate, and only a 40-hex revision in a parseable
marker is trusted. Every managed path is `lstat`ed before a mkdir/rm/rename/
chmod: a foreign symlink at the skill root, at `skillDir/<id>` or at
`.jukebox/<id>` is refused, and nothing is ever chmod'd or written through a
link. A version leaf is replaced only when it is a real directory carrying
the installer's own marker for that skill and revision: an ordinary file, an
unmarked directory, a foreign link or a marker naming another revision at
that path is refused untouched, a marker must match its leaf's own name
before a link is followed or an old leaf cleaned, and the real-root check
runs before a same-revision no-op. A
confirmation is recorded per (agent, generation, skill) in
`032-agent-skill-installs.sql`, so a reconnect at the same generation does
not reinstall. Any fetch or install failure fails the start with
`skill_install_failed` (an adapter or host without skill support:
`skill_install_unsupported`), recorded on the agent's setup status; no
prompt is released and there is no fallback to another revision.

The cache for skill directories is keyed by repository, revision and
directory and bounded by the same `offerings.cacheEntries` /
`offerings.cacheMaxBytes` settings. An operator who restricts console egress
must allow **both** `codeload.github.com` (skills) and
`raw.githubusercontent.com` (offering documents).

**Recorded release and pinned runtime (#366).** An agent created from an
offering records that release on its row (`025-agent-offering.sql`): the
offering id and version, the verified (`{repository, revision, path}`) or
unverified (`{source: "unverified", sha256}`) source, the exact image pin,
CPU/memory and the volume size, the interface declaration, the declared
policy baseline and the skill revisions. Every start and recreate creates
the sandbox with the recorded image and resources, so a catalog row that
later moved on never substitutes another release; the recorded image must
still be digest-pinned and on `offerings.approvedRegistries`, and the
recorded baseline is re-checked against the platform composer — it may keep
every mandatory grant, add no write path, keep
`landlock.compatibility: hard_requirement` and carry no network policies,
or the create is refused `offering_unsupported`. Upgrading an existing
agent to a newer offering release is not supported in this surface (the
contract forbids silently substituting a release). Migration `025` is
additive: an agent created the old way carries seven NULLs and composes
exactly as before.

Fetch behaviour: one HTTPS GET to `raw.githubusercontent.com` (the fixed raw
host mapped from an approved `github.com` repository — the caller never names
a host), no redirects followed, a branch or tag is refused before any network
call (`revision_pin`), a path with `..` or a leading slash is refused
(`source_path`), and a 404 is `offering_not_found`. The configured timeout
bounds both socket inactivity and the whole request (an `AbortController`
deadline, so a slow-drip response cannot hold the socket), and at most four
fetches run at once — a fifth is `offering_source_unavailable` (retryable).
Upstream status text and response bodies never reach an error body or a log
line. A task-input `pattern` inside a supplied document is run against its
declared default, so the validator accepts only a backtracking-free subset
(no alternation, lookarounds, backreferences, named/atomic groups, repeat
bounds over 1000, or a quantified group that contains a quantifier), bounds
the pattern's independent choice points at 16 (`?`/`*`/`+` count one,
`{m,n}` counts n-m), caps a pattern-matched default at 256 characters (2048
without a pattern), and caps the summed `2^choicePoints × length` matching
work at 1,000,000 per document. Anything outside that is refused as
`unsafe_pattern` / `input_schema_default` before compiling or matching — the
contract examples' `^https://` passes.

**Console egress (decision 2026-12-06).** M25 adds **no** console egress
restriction and no NetworkPolicy: the console pod carries none on the dev
cluster, and an offering fetch from an approved source works without one. An
operator who restricts console egress must allow the approved source hosts —
today, `raw.githubusercontent.com` for documents and `codeload.github.com`
for skill directories (#368) — or every reference answers
`offering_source_unavailable`.

### Reconciler and lease (#372)

The declarative lifecycle has **no chart value**: the loop's cadence and
bounds are compiled constants (`reconciler/loop.ts`, `lease.ts`) with test
seams, and the projection and lease live in `agent_runtime` (the intent is
`agents.desired_state`; migration `026`, with `028`'s
`chat_composed`/`intent_version`, `029`'s idle fields, `031`'s
`running_since` and `044`'s `host_start`). One loop runs per console
replica,
and every replica is safe on the lifecycle path: a due row is claimed with
`FOR UPDATE SKIP LOCKED` plus a time lease and every finish is
holder-checked. Configuration writes, revocation and session delivery are
shared across replicas (#271, § Console topology); the socket caps stay
per pod (the effective total doubles with two replicas). The chart's
`replicaCount` defaults to `1`.

| Constant | Value | Meaning |
| --- | --- | --- |
| poll | `1 s` | cadence, not a latency bound: the next tick starts 1 s after the previous one finishes (a busy tick awaits its workers first); a route's intent signals the loop immediately. #507 — 1 s makes the transitional re-observe below real (a 2 s interval under a 3 s tick was tick-bounded), and adds claim queries only: the claim gates on `next_attempt_at`, so each due row is still observed once per due interval |
| re-observe | `5 s` / `1 s` | converged / transitional rows |
| observation retry | `10 s` | a failed gateway read burns no attempt |
| step bound | `8` | attempts 1–7 back off 2 s → 128 s; the 8th parks the row one hour and projects `error` |
| lease TTL | derived | the next whole minute strictly above the full supported step envelope; 2 940 000 ms (49 min) at the shipped 45 s delete default, 3 000 000 ms (50 min) only at the compiled fallback bounds |

The TTL is derived at boot from the deployment's own deadlines
(`deriveReconcileLeaseTtlMs`): both delete legs
(`agentRuntime.deleteTimeoutMs`, the `waitDeleted` leg ceiled to whole
seconds), seven create-class calls (`agentGateway.rpcCreateTimeoutMs`), six
read-class calls plus the paginated profile list
(`agentGateway.rpcTimeoutMs`), the awaited shared-env ConfigMap GET (the
Kubernetes client's 10 s wall-clock deadline), 19 database statements under
both `DATABASE_STATEMENT_TIMEOUT_MS` and `DATABASE_QUERY_TIMEOUT_MS`, 16
pool checkouts under `DATABASE_CONNECT_TIMEOUT_MS`, and one minute of slack.
With the shipped defaults (45 s delete, 15 s read, 30 s create; 10 s
statement, 30 s query, 10 s connect) the envelope is 2 880 000 ms and the
TTL 2 940 000 ms (49 min); the 50 min figure belongs to the compiled
fallback used only by a loop built without the deployment values (80 s
delete maximum).
No renewal is needed for a supported step; the heartbeat only covers a
pathological process pause. **A configurable deadline added to a step must
be added to `ReconcileStepBounds`**, or the lease no longer covers it.
Raising any of those values lengthens the crash-recovery window: a crashed
worker's row is claimable only after its lease expires.

The upgrade seed is what makes an upgrade restart nothing: until
`reconciler_state.seed_completed_at` is set, every tick reads one gateway
status sweep and inserts a baseline row (`observed = desired = the current
phase`, `applied_generation = generation`) for each agent that still lacks
one; a failed sweep or failed catalog read retries the seed, and the marker
is written only after both the sweep and the insert succeed. The loop starts
and stops nothing for a seeded row — the next action is `converged` or
`pending`. Shutdown stops the reconciler first (`shutdown.graceMs`); a step
cut by pool close leaves its lease to expire and the next pod or boot retries
it, idempotent by design.

### Idle stop (#374)

Idle stop is **DB-backed, not a chart value** (ADR-018 amendment
2026-12-06): the periods and the keep-running cap live in the `quotas`
singleton (migration `029`), editable in Administration → Quotas, so a
deployment cannot pin them and an administrator changes them without a
restart.

| Setting | Default | Meaning |
| --- | --- | --- |
| `idleStopMinutes` | `30` | idle stop for chat agents, minutes; `0` disables the class |
| `idleStopTerminalMinutes` | `120` | idle stop for terminal-only agents, minutes; `0` disables the class |
| `maxKeepRunningMinutes` | `480` | the most an owner can suspend the idle stop; `0` forbids the switch |

**On by default after upgrade**: an agent idle longer than its class period
stops on the first sweeps, and its volume and session history remain. The
rule is the reconciler's third path (a 30 s compiled cadence, no cron, no
second scheduler); web-only agents never stop, and a missing catalog row, an
unknown interface list or a chat-declared row without the channel wire
degrades to web. Only an administrator's `0` disables a class. A live turn —
a `turn_started` with no `turn_ended` in the current run — blocks the stop
regardless of age, so a long turn is never stopped; turns end at the source:
a recoverable prompt failure emits `turn_ended`, and a booted host emits
`turn_ended` reason `host_restart` for every turn its predecessor left in the
journal. Only a bare `working`/`blocked` session word with no live marker
ages, past the two-sweep stale-word grace. A chat agent that was never
prompted still sleeps: with no live session word the clock runs from the
later of `running_since` (the observed → `running` transition) and
`last_activity_at`.

The agent-side hold ships in the **ocbox** image: `aj-hold [<n><s|m|h|d>]`
writes `$HOME/.jukebox/idle-hold` (one epoch-seconds expiry, capped at 24 h)
and `aj-hold release` removes it; the console reads it with one fixed-literal,
5 s-bounded exec only when the deadline is due, and a read failure defers the
stop. **Image chain (deploy-only).** Two changes of this milestone ride the
sandbox images: `aj-hold` is added under `images/ocbox/`, and #374's
turn-ending fixes (a recoverable prompt failure, and the boot-time
`turn_ended` reason `host_restart` for a turn a crashed incarnation left in
the journal) are in `apps/session-host/src/host.ts`, which ocbox copies
from `images/ocbox/session-host.pin`. A live gate therefore needs the full
chain — session-host image build → `session-host.pin` → harness-images
`ocbox` build → `DEFAULT_HARNESS_CATALOG.ocbox` in
`apps/backend/src/config.ts` → console image — and the live `harnesses.ocbox`
row must be saved with the new pin (the compiled catalog default is a
seed/fallback, not an override — the boot seed is `ON CONFLICT (key) DO
NOTHING`). The tree carries pins for the harness chain (session-host
`0.1.0-12`, ocbox `1.19.3-19`); the console image
`milestone-m26-declarative-lifecycle-c4e813d` was a historical deploy for
the boot evidence, not a committed pin. Each was built from an earlier
tree (session-host and ocbox from the `a75093181`/`2e0a1cee2` era, console
from `c4e813db5`) and they therefore **predate** the boot-time
`host_restart` fix (`79ff3c379`) and the later idle guards: they prove the
chain and the deploy, not the final behaviour. A final live pass must
rebuild session-host and ocbox from the final milestone tip, re-pin,
rebuild the console and save the live `harnesses.ocbox` row; deploying and
saving that row are the owner's gate step, and neither is a chart value.

A committed stop writes exactly one `agent.stop` line with `reason: 'idle'`
and `actor: 'system'` (ADR-015 amendment). The terminal-attachment registry
is in-process: the attachment registry is in-process, so an attachment
on another replica is invisible to the idle sweep (the DB guard is the only
cross-replica safety) — a documented residual, ADR-018.

### Session channel bound (#353)

`SESSION_CHANNEL_FRAME_RATE` (default `100`) is the session channel's
per-agent token bucket: `frameRate` inbound frames/s with a 2× burst, and a
burst over it closes the channel with 4412. It is an environment value, not a
chart key in M23 — a deployment that needs another bound sets it on the
console Deployment env (the `APP_PROXY_*` precedent); the backend fails loud
at boot on `0` or a non-integer (`positiveIntEnv`). The hello deadline (5 s),
the 20 s ping and the two-miss termination are protocol constants, not values.
The #376 connect gate is one too: `RESUME_GATE_TIMEOUT_MS` = 30 s is the
longest a hello holds the outbox drain for the synthesized
`session_load`/`session_new` ack, after which it fails open to the drain.
Install chunk ACKs have their own bounded budget (#368 r7): an ACK naming a
chunk this channel sent is refunded to the bucket, up to the number of
chunks sent, so a 300-file skill at the configured file bound cannot close
4412 with zero confirmations; every other frame — and any ACK beyond the
sent count — spends a token normally.

### Session stream bounds (#355)

The session event stream (`GET /api/agents/:id/sessions/:sid/stream`,
api.md § Session API) is `no-store`, never compressed and never buffered;
it writes one raw frame per event behind `reply.hijack()`. The heartbeat is
the code constant `SESSION_STREAM_HEARTBEAT_MS = 15000` (a `: keep-alive`
comment while idle) — deliberately NOT a chart knob in M23. The two
`consoleLimits.sessionMaxStreams*` values above are the only stream knobs;
the 1 MiB pending-frame bound and the 500-row backlog page are code
constants (a slow consumer is disconnected and resumes from
`Last-Event-ID`). Revocation and shutdown end a stream with the final
`event: revoked` frame and FIN, so a draining pod never waits on a
keep-alive SSE connection.

### console-next (consoleNext.*) (#522)

`consoleNext.enabled` (default `false`) renders exactly three extra objects:
the static Deployment, its Service and the same-host `/next` Route. With the
switch off the chart renders the pre-#522 object set byte for byte (the
`chart-console-next.test.sh` leg asserts it); uninstall the demo by setting
it back to `false` and upgrading (or by deleting the workspace, the workflow
and the three templates).

| Key | Meaning |
|---|---|
| `consoleNext.image.repository` | `quay.io/rh-aiservices-bu/agents-jukebox-console-next` (the image workflow's image). |
| `consoleNext.image.tag`, `.digest` | Both required when enabled; the image ref is always `repo:tag@sha256:…`. The schema's digest pattern rejects a non-digest value even while the demo is off. |
| `consoleNext.host` | Required when enabled: the console Route's host **verbatim** (`oc get route agents-jukebox -o jsonpath='{.spec.host}'`). A different host is cross-origin and breaks the session cookie and the Origin checks; the render fails on a URL, a path or a port. |
| `consoleNext.extraThemes` | Optional existing ConfigMap in the release namespace, mounted read-only at `/usr/share/nginx/html/next/themes/extra` — the directory nginx serves as `/next/themes/extra/` (`optional: true`, so deleting it leaves the pod running). Its keys are theme files; `index.json` adds themes to the picker without a rebuild. |
| `consoleNext.resources` | Container resources; default `{}`. |

The render fails loud when the demo is enabled without `route.enabled`
(there is no origin to share), without the host, without the tag or without
the digest.

### Telegram notifications channel (channels.telegram.*) (#390)

The channel is OFF by default: with `channels.telegram.enabled=false` the
render is byte-identical to the pre-#390 set (no object, no `TELEGRAM_`
env, no new mount). Enabling it adds ONE dial-out Deployment of the console
image (`<release>-telegram-bot`, entrypoint
`apps/backend/dist/telegram-bot.js`) — no Service, no Route, no probes, no
database, no gateway and no ServiceAccount token — plus the console's
channel env and service-credential mount.

| Value | Env | Default | Notes |
| --- | --- | --- | --- |
| `channels.telegram.enabled` | — | `false` | The switch; off renders nothing. |
| `channels.telegram.mode` | `TELEGRAM_CHANNEL_MODE` | `notifications` | The only implemented mode; `full` fails the render and the backend/bot refuse to boot. |
| `channels.telegram.existingSecret` | — | `agents-jukebox-telegram` | A Secret NAME; the chart never templates a value. |
| `channels.telegram.botTokenKey` | `TELEGRAM_BOT_TOKEN_PATH` (bot) | `bot-token` | The bot token's key; the console never mounts it. |
| `channels.telegram.serviceTokenKey` | `TELEGRAM_CHANNEL_SERVICE_TOKEN_PATH` (console) / `TELEGRAM_SERVICE_TOKEN_PATH` (bot) | `service-token` | The shared service credential (>=43 chars); both pods mount it. |
| `channels.telegram.botUsername` | `TELEGRAM_BOT_USERNAME` | `""` | Non-secret; shown in the console; empty = no t.me link. |
| `channels.telegram.pollTimeoutSeconds` | `TELEGRAM_POLL_TIMEOUT_SECONDS` | `25` | getUpdates long poll, 1..50. |
| `channels.telegram.feedIntervalSeconds` | `TELEGRAM_FEED_INTERVAL_SECONDS` | `3` | Feed read cadence, 1..60. |
| `channels.telegram.notificationsRetentionDays` | `TELEGRAM_CHANNEL_NOTIFICATIONS_RETENTION_DAYS` | `7` | The notification retention bound, 1..365: the console's hourly retention sweep purges `channel_notifications` past it (independent of the bot and of session retention), and every feed read purges too. With the channel off the sweep uses this default. |
| `channels.telegram.resources` | — | `{}` | The bot container's requests/limits. |

Create the Secret before the upgrade (never echoed to a log):

```sh
oc create secret generic agents-jukebox-telegram \
  --from-literal=bot-token=<the BotFather token> \
  --from-literal=service-token="$(openssl rand -base64 48)"
```

The console's volume projects exactly `serviceTokenKey`; the bot's volume
projects both keys. Both files are read at boot; a rotation needs both pods
restarted. The bot is a hard-coded singleton (`replicas: 1`,
`strategy: Recreate`) because Telegram's `getUpdates` is exclusive — two
pollers on one token must never race. egress: the bot needs
`api.telegram.org:443` outbound plus the console Service in-cluster; the
console itself needs no new egress (it never calls Telegram). Setting
`enabled=false` and upgrading removes the bot Deployment and the console
env/mount; the Secret and the database rows stay (an inert pair of tokens
and four tables nothing reads). The console's hourly retention sweep still
purges `channel_notifications` past the retention bound (the default 7 days
while the channel is off), so a switch-off cannot grow the table while the
links — now unremovable — remain. The `mode: full` conversation channel is a
separately reviewed follow-up, not a value this chart accepts.

### `storageQuota.*` (#139)

| Value | Env var | Default | Notes |
| --- | --- | --- | --- |
| `storageQuota.enabled` | — (dev-install `STORAGE_QUOTA_ENABLED`) | `false` in the chart, `true` in dev-install | Renders a namespace `ResourceQuota` named `agents-jukebox-storage` capping PVC count and total requested storage. Off by default in the chart (a platform-admin opt-in — writing a `ResourceQuota` needs more than the namespace `admin` role; the console's own Role never requests `resourcequotas`, see `console-role.yaml`); dev-install turns it on by default. |
| `storageQuota.persistentVolumeClaims` | — (dev-install `STORAGE_QUOTA_PVCS`) | `30` | Counts **every** PVC in the namespace, not just agent volumes — the PostgreSQL data PVC and the gateway's own data PVC count too (2 "infra" PVCs with the chart's current topology; an install upgraded from a release that still rendered `repos-pvc` also counts the orphaned claim), plus any PVC kept by `deleteData=false` (its agent row — and the agent cap slot — is gone, and #143 gives it a ledger row and a purge surface, but the PVC and its quota usage remain until its owner or an admin purges it; see `agentLimits.*` above and ADR-010's 2026-11-24 amendment). Formula: `2 + (maxPerUser + maxKeptVolumesPerUser) × expected concurrent users + headroom` — a user may hold `maxPerUser` live PVCs **plus** up to `maxKeptVolumesPerUser` kept ones. Required when `storageQuota.enabled` is true — `helm template`/`install` fails loud if unset. |
| `storageQuota.requestsStorage` | — (dev-install `STORAGE_QUOTA_STORAGE`) | `300Gi` | Same accounting, by requested storage: ~2Gi of infra PVCs (PostgreSQL 1Gi + gateway data 1Gi at their current sizes; an upgraded install also counts the orphaned `repos-pvc` 10Gi until it is deleted) plus `(maxPerUser + maxKeptVolumesPerUser) × expected concurrent users × the per-harness effective size` (the catalog row's `volume_size` when set, else `agentVolumes.size`; kept volumes included — a kept PVC holds its storage until purged). Required when `storageQuota.enabled` is true. Must be a positive whole number with a Kubernetes quantity suffix — the chart accepts `Ki`/`Mi`/`Gi`/`Ti`/`Pi`/`Ei` and `k`/`M`/`G`/`T`/`P`/`E`, and `storage-quota.yaml` `fail`s the render on a zero or fractional mantissa (`0Gi`, `0.5Gi`) as well as on a missing suffix; a bare number such as `300` is bytes, not gigabytes, and every subsequent agent-volume create would then fail. dev-install's own validator (`infra/dev-install/lib/common.sh`) accepts whole `Mi`/`Gi`/`Ti` only — deliberately narrower: the params file is not a Kubernetes manifest. |

This object is chart-owned: `helm upgrade` re-renders it (shrinking or
growing the quota), setting `storageQuota.enabled: false` and
upgrading removes it, and `helm uninstall` removes it along with the
rest of the release — there is nothing here for an operator to clean
up by hand.

A newly created `ResourceQuota` counts PVCs that already exist in the
namespace immediately — `status.used` includes the PostgreSQL, gateway
PVCs from the first `helm upgrade` that enables it, before any
agent is created (verified live, `verify-139-r1`). If usage already
meets or exceeds `hard` — a quota sized too small, or infra PVCs alone
filling it — nothing already bound is evicted, but **every** new PVC
create is denied, including a legitimate re-creation of
`data-agents-jukebox-postgresql-0` or `openshell-data-openshell-0` after
a manual delete (their `persistentVolumeClaimRetentionPolicy` is
`Retain`, so this only happens by hand or on a same-name re-install).
Size the quota generously, or disable it while reclaiming space.

For a short window right after the quota is created, the Kubernetes API
server may not yet have computed `status.used`; a PVC `create` in that
window is denied with a `403 Forbidden` whose message says `status
unknown for quota` instead of `exceeded quota`. `isQuotaExceeded`
(`apps/backend/src/agents/volumes.ts`) does not match that phrase, so
the console answers its usual `502 volume_provision_failed` (with a
harmless rollback `DELETE`) rather than `507 storage_quota_exceeded`
for this specific transient case; it clears itself within a few seconds
and a retry succeeds.

## Prerequisites

- **Access**: cluster-admin (or an equivalent cluster-scoped grant) on
  the target cluster — `install.sh check` verifies this
  (`oc auth can-i '*' '*' --all-namespaces`) before anything else runs.
  The gateway chart creates a ClusterRole/ClusterRoleBinding
  (`openshell-node-reader-$NS`, see
  [§ Fresh-cluster gotchas](#fresh-cluster-gotchas)); a project-admin
  alone fails that step with `Forbidden`.
- **Kubernetes ≥ 1.30** (OpenShift 4.17 or newer): the chart ships a
  cluster-scoped `ValidatingAdmissionPolicy` +
  `ValidatingAdmissionPolicyBinding` (the console's PVC write boundary,
  #256), which need the GA `admissionregistration.k8s.io/v1` API
  (ValidatingAdmissionPolicy is stable since Kubernetes 1.30). They are
  cluster-scoped, so the cluster-admin grant above covers creating,
  updating and deleting them; a namespace `admin` alone does not. On an
  older API server the render still succeeds and the install fails when
  the objects are submitted (`no matches for kind`). Everything else in
  the chart is namespace-scoped.
- **CLI tools**, on whichever machine runs `install.sh`: `oc`, `helm`
  ≥ 3.14, `jq`, `yq` (v4), `curl`, `base64`, `sha256sum`.
  `install.sh check` lists anything missing. `shellcheck` is a CI-only
  requirement (the quality gate lints `install.sh` itself) — the
  operator running the recipe doesn't need it installed.
- **One recipe, one script.** `infra/dev-install/install.sh` (#118) now
  owns every step below — see
  [`infra/dev-install/README.md`](../../infra/dev-install/README.md)
  for the params file and the full walk-through. This section states,
  per step, *what* it does and *why*; it does not reproduce the
  mechanics the script already owns. Two steps stay outside the
  script by design: building/pushing the console image (`CONTRIBUTING.md`
  § Versioning — a GitHub Actions dispatch or a release tag, never a
  step `install.sh` runs) and supplying provider credentials
  ([`infra/dev-install/providers.md`](../../infra/dev-install/providers.md),
  invariant 3/ADR-012) — the script never takes a secret as an
  argument or creates one on the operator's behalf, and `all` always
  prints a pointer to `providers.md` at the end to say so.

## Install order

Each step below names the `install.sh` step that performs it
(`./install.sh <step>`, or `./install.sh all` to run every step in
order, top to bottom, with a provider-credentials reminder printed at
the end). Every step converges: re-running it with nothing changed
prints `unchanged` and makes no API call that would show up as a new
Helm revision or a Keycloak write. A Helm step prints `unchanged` only
when the release's **deployed** revision carries the same values and
chart; a failed latest revision always re-runs the converge, so a retry
can never report success while the release still runs the previous image
(#323, `lib/helm-converge.test.sh`).

### 0. Preflight — `check`

Read-only. Confirms the CLI tools above are present and at a
compatible version, that the current `oc` session has cluster-admin,
that both storage classes exist, that the `keycloak-initial-admin`
Secret exists in `KEYCLOAK_NAMESPACE` (checked for presence only, never
read here), that `CONSOLE_TAG` actually exists in the image repository
(replaces a past silent failure when the tag didn't exist), and
warns on node disk pressure before a cold multi-image pull. Lists every
failure it finds and exits non-zero rather than letting a later step
fail confusingly.

### 1. Namespace — `namespace`

Creates `$NS` if it doesn't exist yet and reads back its
`openshift.io/sa.scc.uid-range` annotation — every later step that
needs the namespace's first uid (the console's `podSecurityContext.fsGroup`)
depends on this having run.

### 2. Agent Sandbox controller — `controller`

Downloads and sha256-verifies the pinned `sandbox.yaml` release (see
[§ Not OLM operators](#not-olm-operators) for the URL/hash) and applies
it server-side with a named field manager, then waits for the
controller Deployment to roll out. This is cluster-scoped, not
per-namespace — a second install on the same cluster finds it already
reconciled and converges to `unchanged`. A server-side apply over
objects a previous web-console edit touched can conflict with that
edit's "Mozilla" field manager (`docs/project/lessons.md`); the step
retries once with `--force-conflicts` only on that specific conflict.

### 3. OpenShell gateway — `gateway`

Installs/upgrades the `openshell` release with no OIDC block yet (mTLS
only), `podSecurityContext.fsGroup`/`securityContext.runAsUser` nulled
so `restricted-v2` assigns the namespace's own uid range (see
[§ Fresh-cluster gotchas](#fresh-cluster-gotchas)), `allowDriverConfig`
on, and `resourceAdmission.enabled` explicit (the chart's own default is
already `true`; the recipe sets it explicitly rather than relying on
the default holding). OIDC is deliberately a separate step — see
below — so that a gateway with a typo'd issuer never comes up
auth-enabled on the first try: `gateway` only converges to the no-OIDC
block on a release that hasn't had `oidc-enable` run against it yet.
Once it has, re-running `gateway` (directly, or every time `all` runs)
converges to the SAME OIDC-enabled values already live, so it prints
`unchanged` instead of reverting the gateway and restarting it, then
having `oidc-enable` immediately re-apply OIDC and restart it a second
time.

0.1.11 keeps the chart name, ref and values shape of 0.1.10 (the tgz
moves to `d1a1694e…`); it adds an `agentSandbox.preflight` template that
fails the render when neither `agents.x-k8s.io/v1beta1` nor `v1alpha1` is
served — the dev cluster serves `v1beta1`. For offline renders declare it
(`helm template --api-versions agents.x-k8s.io/v1beta1`).

0.1.10 **renamed the chart** to `openshell` and moved it to Quay
(`oci://quay.io/ai-openshell/charts/openshell`); the **release name stays
`openshell`**, so `helm list`, `openshell-config` and the converge check
are unchanged. The images moved to `quay.io/ai-openshell/*` (names in the
version table above), and the chart now defaults
`gatewayConfig."openshell.gateway".enable_gateway_service_routing` to
`false`. `infra/dev-install` sets it to `true`: since #113 the console
resolves an exposed harness UI through a gateway service URL, and with
routing off the endpoint has no `applicationUrl` (see § `#113` —
`/apps/:agentId/*` above).
Every values key this step sets still renders on 0.1.10, and the
`--reset-values -f` rule is unchanged.

Credentialed shared-provider hosts additionally need an inspected (L7)
or explicitly uninspected rule at the gateway — see
[§ Credentialed hosts and L4-only rules (#212)](#credentialed-hosts-and-l4-only-rules-212).

The policy advisor's two settings are **not** chart values —
`gatewayConfig` has no key for them and this step seeds neither. The
gateway-global [`settings`](#9-gateway-settings--settings) step (§ 9)
owns them once the console is up.

### Policy advisor — in-sandbox guide files are not installed (#335, #283)

**Status (2026-12-02, gateway 0.1.11):** the advisor's API half works;
only the in-sandbox guide is missing, and no configuration closes it.

- **Works:** `policy.local` resolves and `GET /v1/policy/current`
  answers 200 inside a sandbox (a console-created agent sandbox too,
  M21 W0.5 2026-12-03); a denied egress produces pending L4 plain
  host:port draft chunks with `enforcement: UNSPECIFIED`, which
  `proposal_approval_mode=manual` holds for review
  ([ADR-012 § Amendment 2026-12-02](adrs/ADR-012-credential-relay-and-curated-exposure.md#amendment-2026-12-02--one-correlated-approvability-exception-an-l4-plain-hostport-draft-may-carry-enforcement-unspecified-249),
  #249). Approving a **denial draft** in the console merges its rule and the
  host becomes reachable after the supervisor poll; rejecting it leaves the
  host denied.
- **API proposals are advisory (upstream
  [ai-openshell/openshell#6212](https://github.com/ai-openshell/openshell/issues/6212)).**
  A proposal submitted through `POST http://policy.local/v1/proposals` lands
  as a pending chunk, but it carries no requesting binary, so approving it
  merges a rule with neither `binaries` nor `any_binary` and the host stays
  denied. Denied egress (the denial-draft path above) is the effective way to
  ask for a host until upstream fixes the chunk shape.
- **Does not work:** `/etc/openshell/skills/policy_advisor.md`,
  `/etc/openshell/skills/policy-advisor/SKILL.md` and `/AGENTS.md` are
  absent both on create with `agent_policy_proposals_enabled=true` and
  after a `false → true` toggle. Cause: `install_static_skills()` writes
  the supervisor process's own read-only, distroless `/etc`
  (`crates/openshell-supervisor/src/config_runtime.rs:1606`); upstream
  [ai-openshell/openshell#3698](https://github.com/ai-openshell/openshell/issues/3698)
  is closed `not_planned`.
- **What to do instead:** point agents at
  `http://policy.local/v1/policy/current` and the console's pending
  network requests; do not expect a guide file. The install `settings`
  step enables and pins the settings, and the Administration copy states
  this limitation (#112, #335).

[ADR-012 § Amendment 2026-12-03](adrs/ADR-012-credential-relay-and-curated-exposure.md#amendment-2026-12-03--the-in-sandbox-policy-advisor-guide-is-never-installed-335-283-s17)
records the decision; [#335](https://github.com/rh-aiservices-bu/agents-jukebox/issues/335)
tracks the limitation.

### Sandbox egress — known limit on 0.1.10 + kernel < 6.4 (#295)

**Status (2026-12-01): fixed upstream in `v0.1.11`, probed PASS on this
cluster, and `aj-dev` now runs 0.1.11 — sandbox egress works here.** The probe (scratch namespace
`openshell-fix`, node kernel `5.14.0-570.154.1.el9_6`, CLI 0.1.11 over
mTLS + OIDC) got `CONNECTED` to an allowed `example.com:443`,
`POLICY_LOCAL` on `policy.local`, a **real denial**
(`NET:OPEN DENIED … transparent_tcp_policy_denied`) for a host outside the
policy, the supervisor's own
`NET:OPEN [INFO] ALLOWED … [policy:allow_cloudflare engine:opa]`, and zero
`auxv` panics. Upstream PR #6076 dropped `rustix` from
`openshell-binary-identity` and resolves clock ticks via
`libc::sysconf(_SC_CLK_TCK)` with the `USER_HZ` fallback. Evidence:
the spike-283 fix-release evidence. The dev cluster moved to 0.1.11 on
2026-12-01 (chart pin + tgz sha256 + `@ai-openshell/sdk` in
`infra/dev-install`, owner-run Helm); the preflight below stays the gate
for any live row that claims network works.

**OpenShell 0.1.10 cannot serve sandbox egress on a node kernel below
6.4** — RHEL/RHCOS 9.x nodes are 5.14, so this is the dev cluster's
current state. Every mediated `connect()`, **allowed or denied**, panics
the workload's network broker and is answered `EIO`:

```text
thread 'openshell-network-broker' panicked at rustix-1.1.6/…/auxv.rs:269:
called `Result::unwrap()` on an `Err` value: ()
ERROR openshell_sandbox::network_broker: sandbox network notification handler panicked (…, syscall=42)
```

Because the connection never reaches the supervisor, there is no
`NET:*` event, no denial and no draft chunk: `policy.local`, allowed
egress and drafted policy chunks are all unreachable. Root cause:
0.1.10's identity resolver converts `/proc/<pid>/stat` start time to
epoch ms and calls `rustix::param::clock_ticks_per_second()`
(`crates/openshell-binary-identity/src/lib.rs` `start_time_ms`, added by
upstream c944adf5 / #5251, absent through 0.1.9) on the broker thread;
rustix's `init_auxv` panics when `PR_GET_AUXV` (Linux ≥ 6.4) is missing
and `/proc/self/auxv` cannot be opened, and the static stays unset so
every connect panics again. 0.1.5 served egress on the same node
([S11](../project/spikes/S11-network-policy.md)) — this is an
isolation-backend regression, not a policy or values problem. #5231
moves identity work off the broker thread but keeps the call, and
`v0.1.11-pre.2` ships identical broker and identity code — a scratch
probe of it on the same 5.14 kernel failed **identically** on 2026-11-29
(issue #295: same `auxv.rs:269` panic, `EIO` on an allowed host and on
`policy.local`), so it is not the fix. Filed upstream as
[ai-openshell/openshell#6069](https://github.com/ai-openshell/openshell/issues/6069);
track [#295](https://github.com/rh-aiservices-bu/agents-jukebox/issues/295)
until a kernel ≥ 6.4 or an upstream fix, do not describe a 0.1.10
sandbox as network-ready, and any milestone whose live rows need egress
is gated on this.

**Egress preflight — mandatory before any live row that claims network
works** (a milestone's four legs can pass without exercising egress,
which is how this surfaced only at #283). One allowed host, plus the
local policy API:

```bash
cat > /tmp/policy-allow-tcp.yaml <<'YAML'
version: 1
filesystem_policy:
  include_workdir: true
  read_only: [/usr, /bin, /lib, /lib64, /etc, /proc, /dev/urandom, /var/log]
  read_write: [/sandbox, /tmp, /dev/null]
landlock:
  compatibility: best_effort
network_policies:
  allow_cloudflare:
    name: allow-cloudflare
    endpoints:
      - { host: example.com, port: 443, protocol: tcp }
    binaries:
      # The real path matters: on images whose /bin is a symlink to usr/bin
      # the binary identity is /usr/bin/bash, and a /bin/bash-only rule
      # denies the allowed host (spike S18, #345).
      - { path: /bin/bash }
      - { path: /usr/bin/bash }
YAML
openshell sandbox create --name egress-probe --policy /tmp/policy-allow-tcp.yaml \
  --no-auto-providers --no-tty --detach -- bash -c 'exec sleep infinity'
openshell sandbox exec --name egress-probe -- bash -lc \
  'exec 3<>/dev/tcp/example.com/443 && echo CONNECTED; \
   exec 3<>/dev/tcp/policy.local/80 && echo POLICY_LOCAL'
kubectl -n <release-ns> logs default--egress-probe --tail=40 | grep -i panicked
openshell sandbox delete egress-probe
```

Both bash paths are listed because on the 0.1.11 sandbox image the exec
shell resolves to `/usr/bin/bash`; a policy naming only `/bin/bash`
denies the allowed host (verified 2026-12-04: `example.com:443`
`Permission denied` with `policy.local` connected; with both paths
`CONNECTED` + `POLICY_LOCAL`, no panic).

Pass = `CONNECTED` and no `panicked` line. Any `Input/output error`
with the auxv panic means #295 is still live: stop, do not record the
leg as passed.

### DNS resolution and the console Route (#423, decided 2026-12-08)

The supervisor's resolver maps **every hostname** to a synthetic
`198.18.0.x` address; DNS is not policy-filtered. Inside a live 0.9.0
hmbox sandbox on 0.1.11 (2026-12-08):

```text
getent hosts <console Route>  -> 198.18.0.2 <console Route>
getent hosts example.com      -> 198.18.0.5 example.com
curl https://<console Route>/api/health -> curl (7), Could not connect
curl https://example.com                -> curl (7), Could not connect
```

The denial is the transparent proxy's **host + resolved binary** check,
not name resolution: a host is reachable only through a rule that names
both. The console Route has one platform rule, composed for the
session-host binary only (endpoint exclusivity, ADR-016 §3), so a browser
process in a sandbox is denied — and adding it would let any page reach
`/agent-channel/**` with the channel bearer substituted (the provider's
substitution is endpoint-scoped, not binary-scoped: S18). Not widened.
Browser rows that load the console URL run on the workstation browser
(the `test-ui` seat); the sandbox-local `data:` browser smoke stays the
sandbox check. Reopen #423 if upstream adds path/binary-scoped
substitution isolation for the channel endpoint.

### Gateway admission limit (#145)

The console authenticates to the gateway as ONE service principal
(mTLS), so every user's create/start/stop spends the same **per-caller**
mutation admission bucket — the bucket key is a hash of the
authenticated identity, not the end user. Since OpenShell 0.1.9 the
ceiling is the gateway config key
`[openshell.gateway] mutation_admission_limit_per_caller`: upstream-
documented default `1000`, range `1..=1_000_000`, and an out-of-range
value is **clamped at gateway startup** rather than rejected (startup is
not a guard — the dev-install shell test is; neither default has been
read back from the live gateway, so treat them as upstream documentation
until `helm get values` / the ConfigMap read below shows the actual
values). It counts durable mutation admission **rows
per caller across every replica sharing the gateway database**: replicas
must use the same value, and it is not a per-process limit. This dev
install runs one StatefulSet replica on the chart's per-pod SQLite, so
it is one bucket; a multi-replica gateway needs a shared external
database and the same value on every replica (#271, out of scope here).
A resolved success frees its slot after
`mutation_replay_window_seconds` (upstream-documented default `86400`;
the dev-install does not set it) plus the sweep;
unresolved admissions are never swept and need reconciliation
(`docs/project/lessons.md`, ADR-009).

`infra/dev-install` sets `10_000` in both gateway values branches (the
base mTLS-only block and the OIDC-enabled one). Read it back from the
release's values and from the rendered gateway config:

```sh
helm get values openshell -n "$NS" -o json \
  | jq -e '."gatewayConfig"."openshell.gateway".mutation_admission_limit_per_caller == 10000'
oc -n "$NS" get configmap openshell-config -o json \
  | jq -er '.data["gateway.toml"]' \
  | grep -n 'mutation_admission_limit_per_caller'
```

Expect exactly one `mutation_admission_limit_per_caller = 10000` line
under the `[openshell.gateway]` header (the chart renders
`gatewayConfig` keys as TOML tables; `openshell-config` is the
release's `<fullname>-config` ConfigMap, the same read the operator
runbook uses for `gateway.toml`). The console
chart does not install the gateway: a non-dev deployment sets this key
on its own OpenShell release and reads it back the same way. The value
is a fixed dev-install constant, not a params/env knob.

### 4. Realm — `realm`

`install.sh realm` reconciles the Keycloak realm, the client scopes, all
five clients, their mappers, the two groups and the optional test user
against
`infra/dev-install/keycloak/realm-agents-jukebox.json`, per resource
(GET → merge → PUT) through the Keycloak admin API — never
`partialImport`, which regenerates client UUIDs and secrets on every
run (`docs/project/lessons.md`). The console client's groups mapper is
reconciled with Full group path **on** (#196) and its group list stays
bare leaf names (they are the root-group *creation* list): after this
step a login's ID token carries `/agents-jukebox-admins`,
`/agents-jukebox-users`. Because this step is the only writer of the
mapper, it must run **before** the console step for #196 — see
[§ Full-path group claims cutover](#full-path-group-claims-cutover-196-m16).
See
[`keycloak-configuration.md`](keycloak-configuration.md) for what the
realm and clients actually contain; that document stays the UI
reference, the recipe is just another way to reach the same end state.
Redirect URIs, web origins and the post-logout URI attribute are
unioned with whatever another install on the same realm already added,
never pruned. With `CONSOLE_CLIENT_CONFIDENTIAL=true` this step reads the secret
Keycloak generated for the confidential `agents-jukebox-console-web`
client (reconciled from the template on every run, flag or no flag) —
`GET /clients/{id}/client-secret` — and writes the value into Secret
`agents-jukebox-console-client` key `client-secret` — create, or patch
only when it differs, restarting the console when the value changes.
`agents-jukebox-console` is never flipped: the template's
`publicClient: true` keeps it public — and heals a realm an earlier
flag-on run left confidential — because the
`openshell` CLI's device grant needs a public client. Keycloak owns the
value: the step never pushes one into it (a `PUT` on the secret endpoint
404s on RHBK, and a `secret` field in the client representation is
ignored — `docs/project/lessons.md`). That is why `realm` must run
**before** `console` when the flag is on, and why the two are run
together (`realm console`) — between them a running console can pair the
old client id with the new Secret until the rollout completes.

### 5. Gateway service credential — `oidc-secret`

Reads the `agents-jukebox-gateway` client's current secret from the
admin API and relays it straight into the `agents-jukebox-oidc` Secret
— the value only ever exists as pipe bytes between two processes, never
a shell variable or an argument (`infra/dev-install/lib/keycloak.sh`).
Restarts the console Deployment on an actual change only, since its
OIDC token cache would otherwise keep replaying the old credential.

### 6. Enable gateway OIDC — `oidc-enable`

Re-converges the same gateway release with the OIDC block added
(issuer, audience `agents-jukebox-gateway`, and all three role keys set
to an explicit empty string — the chart's TOML serializer drops a bare
empty value entirely, which would silently re-enable the compiled
`openshell-admin`/`openshell-user` role defaults; see
[`keycloak-configuration.md` § Enabling the gateway's OIDC mode](keycloak-configuration.md#enabling-the-gateways-oidc-mode)).
Confirms the gateway's own log line announcing OIDC is on before
returning.

### 7. Console secrets — `console-secrets`

Generates the PostgreSQL password and the session-signing secret only
if they don't already exist, from `/dev/urandom` (not `openssl`, which
the operator's host doesn't have). An existing secret is left alone and
checked only by byte length and the absence of a trailing newline
(`tail -c1 | wc -l` = 0) — never decoded and printed (`od -c`, used by
older hand-run installs, prints the value and is no longer used
anywhere in this repo). This step **never rotates** an existing secret;
a deliberate rotation (e.g. the #196 cutover) is the operator command in
[§ Full-path group claims cutover](#full-path-group-claims-cutover-196-m16).

The console OIDC client Secret is not this step's: with
`CONSOLE_CLIENT_CONFIDENTIAL=true`, `realm` owns it and copies the
**web client's** Keycloak-generated value into it (previous section),
so running `console-secrets` adds nothing for the flag.

### 8. Console release — `console`

Installs/upgrades the `agents-jukebox` release: the image tag (and
digest, when pinned),
`console.openshell.gatewayUrl` pointed at the in-cluster
`openshell.$NS.svc.cluster.local:8080` Service (the chart's own default
hardcodes the `openshell` namespace, which is wrong whenever `$NS`
isn't literally `openshell`), the namespace's uid for
`podSecurityContext.fsGroup`, both storage classes, and the Keycloak
issuer/client id/public URL. Waits for the Deployment to roll out.

With `CONSOLE_CLIENT_CONFIDENTIAL=true` it also renders
`console.auth.clientId: agents-jukebox-console-web` and the conditional
`console.auth.clientSecret.{secretName,secretKey}` block pointing at
Secret `agents-jukebox-console-client` key `client-secret`, which must
exist first — hence the `realm`-before-`console` order above. The chart
default stays the public `agents-jukebox-console` (flag off renders it
with no `clientSecret`). The chart already mounts the Secret at
`/etc/agents-jukebox-auth/client-secret` and sets
`AUTH_CLIENT_SECRET_PATH`.

#### PVC write boundary — read back the type check

The chart's console PVC write boundary (§ Console topology) is a
cluster-scoped `ValidatingAdmissionPolicy` +
`ValidatingAdmissionPolicyBinding` named
`<release>-<namespace>-console-pvc-guard` (the chart's `fullname` is the
release name, so the documented install renders
`agents-jukebox-$NS-console-pvc-guard` and `…-binding`). The API server
type-checks the policy's CEL when it stores the object; a type error does
**not** fail the install — the policy is stored and enforced
(`failurePolicy: Fail`), so a broken expression denies every console PVC
write, agent and kept-volume deletes included. After every
install/upgrade read the warnings back:

```sh
kubectl get validatingadmissionpolicy \
  "agents-jukebox-$NS-console-pvc-guard" \
  -o jsonpath='{.status.typeChecking.expressionWarnings}{"\n"}'
```

An empty result means the expression typed cleanly and the policy
enforces the intended shape. Any warning means the policy may deny every
console PVC write: immediately correct the expression and — to restore
console PVC writes without waiting for a fixed chart — remove the guard's
two objects, which the next install renders again:

```sh
kubectl delete validatingadmissionpolicybinding \
  "agents-jukebox-$NS-console-pvc-guard-binding"
kubectl delete validatingadmissionpolicy \
  "agents-jukebox-$NS-console-pvc-guard"
```

Then re-install the fixed chart (`install.sh console`). Removing and
recreating these objects is an admin cluster-scoped action (the
cluster-admin grant in § Prerequisites); a namespace `admin` cannot do
it.

### 9. Gateway settings — `settings`

Converges the two gateway-global policy-advisor settings through the
console pod's own ops CLI — the same service-credential path as
`profiles`/`verify`; the recipe never talks to the gateway's SDK
directly (invariant 4):

| Key | Desired value | Scope |
|---|---|---|
| `agent_policy_proposals_enabled` | `true` | gateway-global |
| `proposal_approval_mode` | `manual` | gateway-global |

The step reads both keys (`GetGatewayConfig`), writes only the
missing/drifted ones as a settings-only `UpdateConfig` with
`global: true` (no workspace scope, no sandbox, no policy), and reads
back. The enablement relies on gateway-global scope: a sandbox's
effective settings resolve both keys from the global scope
(`openshell settings get <sandbox>` printed both as `(global)` in the
0.1.11 re-probe of #283, 2026-12-02), and the console writes only that
scope — nothing in the repo writes either key at sandbox scope (no
create spec, chart key, route or ops path). That absence, not a probed
precedence rule, is what the console relies on; a future sandbox-scope
writer would need its own probe before any resolution order is claimed.
No other setting is written. There is no chart `gatewayConfig` key and no
agent-create field for either value — this step is the only enablement
path. The step runs after `console` (the command execs inside that
Deployment as its service principal) and before `profiles`/`verify`.

Output is key names, counts and the settings revision — never a value:

```text
settings: updated 2 (2/2 in sync) revision 8->10
  updated: agent_policy_proposals_enabled
  updated: proposal_approval_mode
```

A second run with nothing to do prints
`settings: unchanged (2/2 in sync) revision 10` and issues no write; the
revision is equal before and after (the ADR-014 twice test). Residual
drift after a write prints `settings: drifted (N/2 in sync) revision <R>`
and exits 1. The read-only mode never writes and exits 1 on drift:

```text
settings: in sync (2/2) revision 10
settings: drifted (1/2 in sync) revision 10
  drifted: proposal_approval_mode
```

The step requires OpenShell 0.1.11. Nothing skips it automatically: on
a 0.1.5 rollback the runbook excludes `settings` from the run, because
the step's behaviour on 0.1.5 is not proven — S11 recorded both setting
keys as real on 0.1.5 while the in-sandbox surface was absent, so the
step must not be described as failing loudly; a failed RPC would abort
the run through `set -e` (see the sandbox-egress known-limit note in § 3
for the section format). The in-sandbox **guide files** are a separate,
still-open limitation (#335); this step does not install them and the
copy in Administration says so.

The console service principal is authorized for the gateway-global write
on 0.1.11 (probed 2026-12-03, issue #112 P1: `settingsRevision` 8 → 9 →
10). If a deployment answers `403`, do not broaden the service
credential: run the owner command and switch the step to the read-only
check.

```sh
openshell settings set --global --key agent_policy_proposals_enabled --value true --yes
openshell settings set --global --key proposal_approval_mode --value manual --yes
openshell settings get --global

oc -n "$NS" exec -i deploy/agents-jukebox-console -c console -- \
  node apps/backend/dist/ops/cli.js settings --check
```

### 10. Providers (user-only, never scripted)

Provider credentials are never created, read or relayed by
`install.sh` (invariant 3, ADR-012) — only a human, in their own shell,
runs [`infra/dev-install/providers.md`](../../infra/dev-install/providers.md):
add the gateway via device-code login, then create the `github`
provider and the five MaaS providers. Neither of the remaining steps
(`profiles`/`verify`) needs a provider to exist, so `install.sh all`
runs straight through them and prints this pointer only at the very
end, as a reminder.

### 11. Provider profiles — `profiles`

Converges the seven platform provider profiles
(`infra/openshell/profiles/*.yaml`, MaaS host substituted from
`MAAS_HOST`) against the gateway, through the console pod's own ops CLI
— the recipe never talks to the gateway's SDK directly, since only the
console pod holds the service credential (invariant 4). See
[§ Re-seeding profiles](#re-seeding-profiles-after-an-image-bump).

### 12. Verify — `verify`

Automated checks; the browser login and the checks
[§ Fresh-namespace walk-through](#fresh-namespace-walk-through) lists
stay manual.

## Two instances — stable on its own cluster (#400/M39, replaces "on one cluster" M29 29.2)

The **stable instance** is the release running on its **own cluster** with
its **own Keycloak** — 2026-12-16 decision (own cluster + 0.10.1), which
replaces the original "second instance on the same cluster, same realm"
design. The orchestra's home (M29) will also live there eventually, but
M39's job is to get 0.10.1 running there at all. Work on the development
cluster (a console redeploy, a gateway upgrade, a broken namespace) can
never reach a different cluster.

> Historical note — the original 29.2 text described a second instance
> on the same cluster behind a `CLIENT_ID_SUFFIX` in one shared realm.
> The mechanism (`CLIENT_ID_SUFFIX`, the suffixed client ids and the
> `included.client.audience` mapper) is still in the recipe and in
> `params.stable.env.example`; on a single cluster it still works. The
> 2026-12-16 decision chose separate clusters and separate realms instead,
> so on the stable cluster the suffix is now optional (keep `-stable` for
> continuity or leave it empty) and the `controller` step is required
> (see install, below).

**Owned by each instance** (its namespace): the console release
(`agents-jukebox`) and its Deployment/Route/Secrets, the OpenShell gateway
release (`openshell`) and its StatefulSet/Service, PostgreSQL and its PVC,
the console and session Secrets, the storage `ResourceQuota`, the
provider-profile settings, and the three OIDC clients it reconciles in **its
own realm** (own Keycloak — see `docs/operations/stable-keycloak-runbook.md`
for the install that must happen first):

| Client | Purpose |
|---|---|
| `agents-jukebox-console<SUFFIX>` | public console client + openshell CLI device grant |
| `agents-jukebox-console-web<SUFFIX>` | confidential console client (flag on) |
| `agents-jukebox-gateway<SUFFIX>` | gateway resource-server client (audience + secret) |

On a shared realm `CLIENT_ID_SUFFIX` must be a distinct lowercase label
starting with a dash (e.g. `-stable`) for the second instance; the recipe
refuses ambiguity there. On separate clusters the suffix is optional —
keep `-stable` or leave it empty; either way the realm is not shared,
so no clash exists. Two namespaces on one cluster that pick the same
suffix share all three clients (the recipe never deletes a client; remove
them through the Keycloak admin API when retiring an instance).

**What is shared (same-cluster era) vs what is separate (now):**

| Aspect | Same cluster (original 29.2) | Separate clusters (M39) |
|---|---|---|
| Keycloak / realm | One instance, one realm; clients suffixed by `CLIENT_ID_SUFFIX` | Each cluster has its own Keycloak and its own realm — see `stable-keycloak-runbook.md` |
| Agent Sandbox controller + CRD | One cluster-scoped controller in `agent-sandbox-system`, owner-owned; stable never ran `controller` | Each cluster installs its own controller — stable **does** run `install.sh controller` |
| Cluster-scoped helper objects (PVC-guard Policy/Binding, gateway ClusterRole/Binding) | Four per instance, namespace-suffixed, owner-managed | Same shape per cluster, but on different clusters — no naming collision |
| Nodes, storage class | Shared | Independent per cluster (agent volumes are single-attach; shared CephFS only for admin shared volumes) |

The console Route omits `spec.host`: the router assigns
`https://agents-jukebox-<namespace>.<apps-domain>`, which is exactly the
recipe's derived `PUBLIC_URL` and what the OIDC redirect URIs and the check
use. Do not set a custom `PUBLIC_URL` host — the Route would not serve it.

**Install (owner-run).** On the **stable cluster**:

1. Deploy Keycloak per `docs/operations/stable-keycloak-runbook.md`.
   The result must satisfy `install.sh check` — a `keycloak-initial-admin`
   Secret in `KEYCLOAK_NAMESPACE` and a `KEYCLOAK_URL` reachable from the
   shell and from the cluster.
2. Copy `infra/dev-install/params.stable.env.example` to
   `params.<NS>.env` (or any path you keep locally), fill the values, and pin `CONSOLE_DIGEST`
   to the release tag's console image digest (0.10.1, #610 — 0.10.0 is not
   eligible because it lacks #581).
3. `stable-commands.sh -p <file>` prints the ordered `install.sh`
   invocations — on a separate cluster it **includes** `controller`
   (see above) and refuses only a missing `CONSOLE_DIGEST`.
4. `check-stable.sh -p <file>` runs the recipe's `verify` against the
   instance — console health/ready, the login redirect to the realm, the
   gateway's OIDC log line, the six provider profiles, and the three
   (optionally suffixed) clients — then prints the live rows only a human
   can run (see live rows, below).

`params.stable.env.example` sets
`CONSOLE_ALLOWED_GROUPS=/agents-jukebox-users` (#627).

**Storage.** Stable agent volumes run on ordinary single-attach storage;
PostgreSQL keeps its RWO class. No shared (RWX) class is needed; point
`AGENT_VOLUME_STORAGE_CLASS` at a single-attach class. Admin shared volumes
(`ReadWriteMany`) still need CephFS where offered.

**Isolation.** With separate clusters, "work on dev must not reach stable
(and vice versa)" is structural: each instance lives on a different cluster.
The live-row check becomes: the stable instance uses nothing from the dev
cluster (different `KUBECONFIG`, different Keycloak, different gateway and
storage).

**Live rows** (owner; a row without quoted output is owed, not passed —
see `docs/operations/stable-live-rows.md` for the full #613 ledger):

1. On the stable cluster — **before creating any other agent** — run the
   cold-start rows of #613 (cold image pull / pre-pull DaemonSet #509 and
   spike S23 rows E and F). These need nodes that have never pulled the
   images, so this chance exists once.
2. Create an agent in the stable instance, wait Ready, then run the
   sandbox egress preflight (`§ Sandbox egress`) — a `connect()` failure
   invalidates the row.
3. Run `scripts/smoke-check.sh` against the stable console (`CONSOLE_URL`,
   `KEYCLOAK_URL`, `TEST_PASSWORD` read from the dev-install recipe's
   generated gitignored 0600 test-user password files — see the recipe's
   README and `params.env.example` for their naming and rotation); it must
   pass 11/11.

## Upgrading from a 0.3.x install

`install.sh console` always runs `helm upgrade --install --reset-values`
(never `--reuse-values`), so two things that a pre-#118 install may
have been relying on now need to be explicit in the params file rather
than inherited from a previous release:

- **`console.image.tag` has no chart default any more** — a
  render or upgrade with no tag set fails loudly instead of resolving
  to the stale `"0.3.3"` default that pointed at an image that doesn't
  exist. Set `CONSOLE_TAG` in the params file.
- **The shared-claim values and the git provider name value are gone**
  from the chart (#83); an old overlay still carrying them is ignored,
  not rejected.

## PostgreSQL

For the default in-cluster database, `install.sh console-secrets`
(#118) generates and applies the password Secret for you (see
[§ Install order step 7](#7-console-secrets--console-secrets)) — the
manual form below is only needed for a database outside this recipe's
scope, or when installing by hand. Pre-create the password Secret
before `helm install`/`upgrade` either way — the chart never templates
a password value (invariant 3):

```sh
openssl rand -hex 24 | tr -d '\n' | oc -n "$NS" create secret generic agents-jukebox-postgresql \
  --from-file=password=/dev/stdin
```

Values (all under `postgresql.*` unless noted; the last row is console keys):

| Key | Meaning |
|---|---|
| `postgresql.enabled` | `true` = in-cluster StatefulSet; `false` = external database via `externalUrlSecret` |
| `postgresql.image.{repository,tag,digest}` | Red Hat sclorg `rhel9/postgresql-16`, pinned by digest |
| `postgresql.database` / `postgresql.username` | Non-secret identifiers |
| `postgresql.existingSecret` / `existingSecretPasswordKey` | Pre-created Secret NAME + key holding the password |
| `postgresql.persistence.{size,storageClass}` | PVC size/class (`volumeClaimTemplate data`) |
| `postgresql.externalUrlSecret.{name,key}` | Pre-created Secret holding the full `postgresql://` URL (external case only) |
| `postgresql.caSecret.{name,key}` | Pre-created Secret NAME + key holding a private CA for an external PostgreSQL; mounted read-only at `/etc/agents-jukebox-postgresql-ca` and exported as `NODE_EXTRA_CA_CERTS` (process-global: it also anchors the console's Keycloak token/JWKS HTTPS — the gateway connection pins its own CA — and rotation needs a console rollout restart; quote both values in a values file, Helm's loader is YAML 1.1). Empty = off (#107; dev-install `POSTGRESQL_CA_SECRET` / `POSTGRESQL_CA_SECRET_KEY`) |
| `postgresql.networkPolicy.enabled` | `true` = render the `agents-jukebox-postgresql` Ingress NetworkPolicy: 5432/TCP admitted only from this release's console pod (same namespace, `podSelector` on `app.kubernetes.io/component: console` + `name`/`instance`), no egress rule, PostgreSQL pods only (#100). `false` = no policy (an operator needs `psql`/jobs from another pod). Not the agent-egress ceiling — that is the top-level `networkPolicy.*`. Dev-install key `POSTGRESQL_NETWORK_POLICY_ENABLED`; set it in the params file, because `--reset-values` erases a manual `--set` |
| `console.database.{mountPath,poolMax}` | Where the console mounts the DB Secret; `DATABASE_POOL_MAX` |
| `console.database.{statementTimeoutMs,idleTxTimeoutMs,queryTimeoutMs}` | The workload pool's timeouts (#181, `DATABASE_STATEMENT_TIMEOUT_MS` 10000 / `DATABASE_IDLE_TX_TIMEOUT_MS` 5000 / `DATABASE_QUERY_TIMEOUT_MS` 30000): `statement_timeout`/`idle_in_transaction_session_timeout` ride the startup packet as server GUCs (`statement_timeout` also bounds the per-user create lock's `FOR NO KEY UPDATE` wait), `query_timeout` is a client-side read timer — safe because the backend never pipelines queries. Migrations are exempt: the backend runs them on a dedicated pool with `statement_timeout=0` (startup `options` GUC, no client query timer) so the advisory-lock wait and migration DDL stay unbounded. All three fail loud on a non-positive-integer; nil-safe chart keys (absent → the backend defaults). These are the pool's EFFECTIVE deadlines (#372): the backend drops a `statement_timeout`/`query_timeout` query parameter from the external `DATABASE_URL` before pg sees it, so a URL cannot override them (the reconciler lease is priced from these values). |

External alternative: set `postgresql.enabled=false` and
`postgresql.externalUrlSecret.name` to a Secret whose `key` (default
`url`) holds the full URL — append `?sslmode=verify-full` to the URL
itself for a database reachable over the network. The console passes
the URL to node-postgres (`pg`), which verifies the server certificate
and hostname against Node's bundled CA store by default; the
connection-string parser (`pg-connection-string`) only maps `sslmode`
onto the TLS options and leaves `rejectUnauthorized` at its default
(`require` and `verify-ca` behave the same today but print a
deprecation warning — use `verify-full`). Do not use
`sslmode=no-verify` or `uselibpqcompat=true&sslmode=require`.
The chart has no separate `sslmode` value — it is part of the URL.
The URL's `statement_timeout`/`query_timeout` query parameters are dropped
by the backend (#372): the pool deadlines come from
`console.database.statementTimeoutMs`/`queryTimeoutMs` and are authoritative
(pg parses URI parameters over explicit options, and the reconciler lease is
priced from the effective values).

### Private CA for an external PostgreSQL (#107)

When the database's server certificate is signed by a private CA, create
that CA as a Secret before install (the chart references it by name and key
only — the material is never read or templated):

```sh
oc -n "$NS" create secret generic agents-jukebox-postgresql-ca \
  --from-file=ca.crt=/path/to/ca.crt
```

Set `postgresql.caSecret.name` to that Secret and `postgresql.caSecret.key`
to the key holding the CA (default `ca.crt`); quote both in a values
overlay — Helm's values loader is YAML 1.1 and reads an unquoted `no`/`on`/`y`
as a boolean. The console mounts exactly that one key read-only at
`/etc/agents-jukebox-postgresql-ca` and starts with
`NODE_EXTRA_CA_CERTS=/etc/agents-jukebox-postgresql-ca/<key>`, so the URL
above can keep `sslmode=verify-full`.

**Trust widening.** `NODE_EXTRA_CA_CERTS` is process-global: while
`postgresql.caSecret.name` is set, the env — and the widening — is always
active, so the CA also anchors the console's HTTPS calls to Keycloak (token,
JWKS). Only add a CA you trust for that; the OpenShell gateway connection is
unaffected because it pins its own CA (`console.openshell.caCrtPath`,
default `ca.crt`). Adding
`sslrootcert=/etc/agents-jukebox-postgresql-ca/<key>` to the URL does not
undo it: the connection-string parser then narrows only the database
connection's own verification to that file, never the process store. A
truly PostgreSQL-only posture means leaving `postgresql.caSecret` unset — no
env, no widening — and mounting the CA out-of-band (e.g. patching the
Deployment outside the chart) with `sslrootcert=` in the URL. The chart has
no PostgreSQL-only switch; the widening is the accepted cost of the one
managed mechanism.

**Rotation.** Node reads `NODE_EXTRA_CA_CERTS` once at process start. The
kubelet refreshes the mounted file within about a minute, so after replacing
the CA in the Secret restart the console to load it:
`oc -n "$NS" rollout restart deploy/agents-jukebox-console`. There is no
checksum annotation or restart hook — the chart has no `lookup`, so it
cannot hash a Secret it does not own.

**Failure modes.** A CA that does not sign the server certificate surfaces
in the console log as `database unreachable … UNABLE_TO_VERIFY_LEAF_SIGNATURE`
or `SELF_SIGNED_CERT_IN_CHAIN`, with `/api/ready` returning 503 and the
rollout stalled. A missing Secret or key is the `FailedMount` /
`CreateContainerConfigError` class described below. `NODE_EXTRA_CA_CERTS`
naming a file that does not exist is only a Node warning
(`Warning: Ignoring extra certs from …`), but the chart's render guards
refuse a `postgresql.caSecret.name` without a `key` and a non-default `key`
without a `name` (the default `ca.crt` is the off state), and the volume
projects exactly the configured key, so that can only happen when an
operator overrides the container environment by hand.

The in-cluster database stays TLS-less: setting `postgresql.caSecret` there
only widens the console's trust store (harmless, usually pointless). TLS to
PostgreSQL beyond a publicly-trusted server certificate is out of scope for
the default in-cluster install.

```sh
read -rsp 'PostgreSQL URL: ' DB_URL; echo
tr -d '\n' <<< "$DB_URL" | oc -n "$NS" create secret generic agents-jukebox-db-url \
  --from-file=url=/dev/stdin
unset DB_URL
```

Setting both `postgresql.enabled=true` and `externalUrlSecret.name`, or
neither, fails the render loudly. The chart has no `lookup`, so `helm
install` succeeds even when a referenced Secret is missing: a missing
volume Secret leaves the console pod in `ContainerCreating` (`FailedMount`
event); a missing PG password leaves `agents-jukebox-postgresql-0` in
`CreateContainerConfigError`. `oc -n "$NS" get events` names the Secret.

The in-cluster image needs the `registry.redhat.io` pull secret present
in the release namespace; the OpenShift global pull secret normally
covers this (confirm in [§ Fresh-namespace walk-through](#fresh-namespace-walk-through)
if the PostgreSQL pod shows `ImagePullBackOff`). The `data-<release>-postgresql-0`
PVC is **retained on uninstall** (no `volumeClaimTemplates` cleanup) —
delete it manually to fully tear down a release. The migration step
alone is safe under multiple pods: the migration runner serialises on
a Postgres advisory lock, so the first console pod to reach
`runMigrations` wins and the rest no-op. `replicaCount: 2` is supported
([§ Console topology](#console-topology)); the remaining per-pod facts are
the socket caps and the local-pod file-transfer path, not migrations;
`/term` tickets are shared (`#101`, `016`). The first console pod may restart a few times
until PostgreSQL's readiness probe passes — this is expected, not a
failure.

### Ingress NetworkPolicy (#100)

With the in-cluster database the chart renders one `networking.k8s.io/v1`
NetworkPolicy, `agents-jukebox-postgresql` (`postgresql.networkPolicy.enabled`,
default `true`; absent when `postgresql.enabled=false` — an external
database's network posture is the operator's). It admits `5432/TCP` only from
pods carrying this release's `app.kubernetes.io/component: console` plus
`app.kubernetes.io/name`/`instance` labels, in the release namespace; it adds
**no** egress rule (`policyTypes: [Ingress]`), so PostgreSQL's own outbound
traffic is untouched. It selects only the PostgreSQL pods, and
NetworkPolicies are additive per pod, so OpenShell's sandbox policies (which
select `openshell.ai/boundary-role`) are not narrowed by it. Write the gate as
`true`/`false`: Helm's values loader is YAML 1.1 and reads an unquoted
`no`/`off`/`n` as false (a quoted `"no"` fails the render with the guard's
named message), and the dev-install params path cannot hit this —
`POSTGRESQL_NETWORK_POLICY_ENABLED` accepts only `true|false`.

- Sandboxes lose nothing: their arbitrary egress was already denied by the
  OpenShell workload policy (S5), and this policy cannot see their pods.
- A supervisor pod, a debug pod or an operator's `psql` pod in the same
  namespace is now denied — the point of the change: the supervisor pair has
  allow-all egress at the Kubernetes level (S11).
- The console's path is unchanged: Service → pod, startup migrations,
  `/api/ready`.

Operator access: `oc -n "$NS" port-forward svc/agents-jukebox-postgresql
5432:5432` is the documented route — Kubernetes NetworkPolicy does not
evaluate node-originated traffic as pod ingress, and the kubelet injects
port-forward traffic straight into the pod's network namespace; live row
R7a confirms it on the deploy cluster (OVN-Kubernetes). If a CNI
implementation blocks it, or for **pods/jobs** (a migration job, an admin
container), set `postgresql.networkPolicy.enabled=false` — in the
dev-install recipe, `POSTGRESQL_NETWORK_POLICY_ENABLED=false` in the params
file — and re-run `install.sh console`; a manual `--set` is erased by
`--reset-values` on the next install. Flip it back to `true` and re-install
to restore the policy.

If R7a comes back blocked on a cluster, the five operator-route surfaces
flip to the blocked variant together — this paragraph, the `values.yaml`
comment, `params.env.example`, `NOTES.txt` and the CHANGELOG
`Changed`/`Upgrade notes` entries: port-forward is denied there, and the
`false` + re-install above is the only route.

Enforcement is the CNI's: on OpenShift that is OVN-Kubernetes, the same engine
that enforces the OpenShell sandbox policies.

## Re-seeding profiles after an image bump

The seven platform provider profiles are baked at install time and do not
pick up a later profile YAML edit on their own. Re-converge an
already-deployed console to the repo's current desired state with the
backend's own ops CLI (`apps/backend/src/ops/`, #118), run inside the
console pod exactly as `install.sh` runs it:

```sh
./infra/dev-install/install.sh -p <params> profiles
```

or, equivalently, `oc -n "$NS" exec -i deploy/agents-jukebox-console -c
console -- node apps/backend/dist/ops/cli.js profiles`, fed the six
repo YAMLs as a JSON array on stdin (see `infra/dev-install/lib/ops.sh`)
if you'd rather not touch the params file. It is safe to re-run any
number of times: it converges per-resource (create/update/leave alone)
rather than deleting and re-creating everything on every call.

This is deliberately **operator-invoked, never wired into console
startup** — provider profiles and templates are not seeded by
`apps/backend/src/index.ts` on boot (the harness CATALOG is the one
exception: its five rows are inserted INSERT-ONLY at boot from
`DEFAULT_HARNESS_CATALOG`, never updating an existing row). An
automatic reseed on every pod start would mean a profile edit
mid-rollout silently changes what's live for in-flight sandboxes with
no operator in the loop; re-seeding stays a decision someone makes, not
a side effect of a deploy.

## Re-converging relayed credential profiles (#191)

A console upgrade that changes the compiled `HARNESS_BINARIES` table
(`packages/shared/src/harness-binaries.ts`) drifts every existing relayed
credential's `aj-<uuid>` platform profile: the profile was composed at
credential creation and nothing re-pushes it on its own. The same is true
after a failed refresh. An admin harness `profileTemplate` PUT refreshes its
harness's credential profiles automatically in the same request; the bulk
repair is the ops command:

```sh
oc -n "$NS" exec -i deploy/agents-jukebox-console -c console -- \
  node apps/backend/dist/ops/cli.js credential-profiles
```

It re-composes each credential profile from the stored row (`env_var`,
`hosts`, the `aj-<uuid>` identity), the harness catalog's current template
and the compiled binaries, then converges the gateway — content compare,
`updatePlatformProfile` with the live `resourceVersion`, import only when a
profile is missing. It prints
`credential-profiles: updated N, imported N, unchanged N, failed N` plus the
profile ids (never a body, a template or a value), warns on stderr with the
harness, profile id and a short code for each failed row and for a
`config_version` bump it could not write, exits 1 when any profile failed
(re-running converges the remainder), takes no stdin and no flags, and
is **never wired into startup** (the operator-invoked doctrine above applies).
It never touches `m8-*`, `github-https` or the six committed profiles — only
the credentials' own `aj-*` ids are in scope.

A `profileTemplate`'s scalar fields **and `binaries` replace** the generated
values when present (`credentials/profiles.ts`): an "addition-only" template
edit must list the generated paths too, or the harness loses them from its
allowlist (verified live 2026-11-25).

A successful refresh bumps the owning agents' `config_version`, so the
restart banner prompts a recreate: per the sandbox-create snapshot (W0
probe, 2026-11-24) a refreshed profile applies to a running sandbox only at
its next create/recreate. A credential whose refresh failed stays on the
agent's credential list with `needsReEntry: true` (see
[`api.md`](api.md#get-apiagentsidcredentials)); the user repairs it with the
section's Replace action (delete + create re-enters the value).

### Credential env-var collision guard (#334)

A relayed credential whose `envVar` the agent harness's platform provider
already supplies can never attach: the gateway refuses the sandbox create
with `credential env key '<NAME>' is provided by both provider ...`. The
create therefore rejects it before any row, secret registration or
provider write — `400 credential_env_var_conflict`, naming the variable
and the conflicting platform provider. The env-key authority is the
committed table `HARNESS_PLATFORM_ENV`
(`packages/shared/src/harness-credentials.ts`), derived from
`infra/openshell/profiles/*.yaml` and pinned by
`profiles-consistency.test.ts`; the live profile that matches the
configured provider name (`LAUNCH_PROVIDER_<HARNESS>`) contributes its
declared env vars additively. The create first refuses a variable already
held by an existing relayed credential, naming that credential and
without any gateway call; otherwise, when a platform provider is attached,
it performs one paginated platform-profile list before the row insert and
refuses a collision with the committed table or the matching live profile.
An unreadable list fails closed (`502 credential_env_check_unavailable`,
retry, nothing written), and an empty `LAUNCH_PROVIDER_<HARNESS>`
disables both the platform check and the read (no platform provider is
attached).

Harness-consumed names (#394): the same guard has a second source that is
harness behaviour, not a profile declaration — `HARNESS_CONSUMED_ENV` in
the same module. For ccbox it is `ANTHROPIC_API_KEY`, which Claude Code
presents as `x-api-key` and which overrides the platform provider's bearer
`ANTHROPIC_AUTH_TOKEN`; the create refuses it with the same `400
credential_env_var_conflict` and a message naming the harness behaviour,
inside the platform check (after the fail-closed live read, before any
row, secret registration or provider write). It is
deliberately not pinned to `infra/openshell/profiles/*.yaml`. A row created
before this guard is not auto-detected at runtime: its turn fails with the
model provider's `403 ... Credential is not authorized for this request
endpoint`, and the remedy is delete + recreate with a name the harness does
not consume — there is no typed runtime path for that row.

Shared providers (#342): an admin-registered shared provider also
attaches its own env-var NAME at the sandbox create, so the same
collision class exists outside the relay. The attachment is refused
before anything is stored: `PUT /api/agents/:id/shared-providers`
answers `400 shared_provider_env_var_conflict` when a candidate's
`envVar` is already taken on the agent — the agent harness's committed
platform/consumed keys, any extra key the live configured platform
provider instance injects (read from its profile: `listProviders` +
`listPlatformProfiles`, name → type → profile), the session channel's
reserved variable, an existing relayed credential's variable, or another
candidate in the same set — naming the provider, the variable and the
non-secret source. The registry row records the SELECTED `envVar` and a
multi-credential profile is legal; the attach judges the UNION of the
recorded key and the live
instance's keys — the instance's STORED credential names (the gateway
keeps the key names and redacts the values; the console reads the names
only, never a value) plus its current profile's declared keys — never a
substitution, so a profile edited after
registration cannot drop the recorded key even when the old instance
keeps injecting it; an unresolved instance contributes the recorded key
only. An EMPTY replace (pure detach) has no candidate to check and
performs no gateway read, so it succeeds during a gateway outage. The
live read fails closed: `502 shared_provider_env_check_unavailable`,
retry, nothing
written. The credential create's second pass reads the same live-aware
shared-provider key sets (registry row key ∪ live instance keys; a failed
read fails closed with `502 credential_env_check_unavailable`), so a
credential can never take a variable the attached instance already
injects. The whole validate→replace→audit→bump span holds the per-agent
lock, so two replace-sets cannot interleave their DELETE-then-INSERT
transactions and leave two colliding providers (the credential create
joins the same lock); a lock wait past `AGENT_LOCK_WAIT_TIMEOUT_MS`
answers `409 agent_busy` with nothing written.
Registration is not refused: the admin list and the registration
response carry a computed `platformEnvConflicts` (the harnesses whose
committed tables contain the variable), and the registration modal shows
the warning inline. A provider registered for, say, ccbox's
`ANTHROPIC_AUTH_TOKEN` is therefore legal metadata — it simply cannot be
attached to a ccbox agent. A pre-existing colliding attachment is not
migrated: its next create/recreate answers the runtime's `502
credential_env_var_conflict` with the delete-and-recreate remedy below.

Residual: the standalone #334 credential guard is profile-based and does
not read a live provider instance's stored credential names, so a platform
provider created before a committed profile rename keeps injecting the old
name (see `infra/dev-install/providers.md` § 4b). The #342 shared-provider
guards do read them (`listProviders` returns the stored key names with the
values redacted; the console never reads a value). A collision that still
reaches
the sandbox create — that residual, or a pre-existing row — answers
`502 credential_env_var_conflict` on start/recreate with a fixed
delete-and-recreate remedy, never the opaque `agent_runtime_failed`; the
gateway's own text stays in the request log. Re-create the platform
provider (§ 4b) when it lags a profile rename, then delete and re-create
the relayed credential with a different env-var name. Shared providers
are covered by the attachment guard above (#342); a pre-existing
colliding attachment reaches the same runtime 502.

There is no equivalent step for agent sandboxes (#80, ADR-010
amendment): an agent's create request is composed inline, from the
harness catalog — or, for an agent created from an offering, its recorded
release (#366) — and the shared-env ConfigMap, at the moment the sandbox
is created or recreated (`agents/runtime.ts`'s `createSandbox`) — never
from a baked template. The catalog rows are seeded INSERT-ONLY at boot
(never clobbering an admin edit), so a release that bumps
`DEFAULT_HARNESS_CATALOG` does not change an existing deployment's rows:
apply the new image/resources with `PUT /api/admin/harnesses/:key` (or
delete the row and restart to re-seed); the pod log warns once per
divergent key at boot. A harness-catalog image pin bump therefore needs
the admin PUT above (a rollout alone does not apply it — the insert-only
seed never updates an existing row), and it only affects *new* or
*recreated* sandboxes of agents created the old way: an agent created from
an offering composes its recorded release (#366), so a catalog pin bump
never moves it. A shared-env change (the optional MaaS inference
keys `JUKEBOX_LLM_BASE_URL`/`JUKEBOX_LLM_MODEL` — #70 — and
`JUKEBOX_ANTHROPIC_BASE_URL` — #230; `overview.md` § Inference wiring;
filled in by dev-install's `cluster.sh step_console` from
`MAAS_HOST`/`MAAS_MODEL`, and by the chart when the MaaS proxy is enabled)
takes effect on the next console rollout with no re-seed step at all, and
only affects *new* or *recreated* sandboxes — ADR-006's existing
consequence, unchanged.

## Credentialed hosts and L4-only rules (#212)

The console composes every composed sandbox host (baseline, typed, shared-provider, approved) as
an L4-only endpoint in the `agent-allow` rules
(`protocol: ''`, `apps/backend/src/gateway/client.ts:90-124`); a typed credential source's hosts
are collected for provenance but never composed into a rule (#177). The gateway refuses
credential-bearing traffic on a rule it cannot inspect unless the endpoint explicitly sets
`allow_uninspected_credentials: true` — a security-sensitive escape hatch the gateway requires to be
explicitly approved (`@ai-openshell/sdk@0.1.10` `sandbox_pb.d.ts`, field 25).

Consequence: a shared provider whose declared host is also credentialed (a registered provider
attaches credentials for it) fails on the **create leg** — a start of an absent sandbox, and every
recreate — with `502 credential_rule_l4_only`. Attaching the provider still answers 200; the refusal
arrives with the next start or recreate.

Remedy: configure the gateway to inspect that host's rule (L7) or to allow uninspected credentials
for it, per the gateway's own policy reference — the console cannot see or change that configuration
and cannot pre-flight it. If neither is possible in this deployment, do not attach that shared
provider. A gateway that rewords its refusal degrades the answer to the generic
`502 agent_runtime_failed` (still sanitized).

The `github-https` profile's own `allow_uninspected_credentials: true`
(`infra/openshell/profiles/github-https.yaml:22`) governs the **provider profile's** endpoint, not the
composed sandbox rule — it does not make an L4-only `agent-allow` entry admissible.

The console matches the refusal on its own SDK error object, never on a gateway log line:
`@ai-openshell/sdk@0.1.10` formats every error as `[code] <gateway message>` and its default
`rpc` branch carries the gateway's raw message (`dist/errors.js:21,68`, the code `runtime.ts`
classifies).

## Console login (Keycloak)

The console is an OIDC relying party of the same Keycloak realm the
gateway uses (`docs/architecture/keycloak-configuration.md` covers the
realm/client/mapper setup — the console client's redirect URI,
post-logout redirect URI and web origin all key off the Route host).
Pre-create the session-signing Secret before `helm install`/`upgrade` —
the chart never templates a secret value (invariant 3):

```sh
openssl rand -base64 48 | tr -d '\n' | oc -n "$NS" create secret generic agents-jukebox-session \
  --from-file=session-secret=/dev/stdin
```

Values (all under `console.auth.*` unless noted):

| Key | Meaning |
|---|---|
| `console.auth.issuer` | Keycloak realm issuer URL (`AUTH_ISSUER`) — no safe default; empty fails the console at startup |
| `console.auth.publicUrl` | Console origin, no path (`AUTH_PUBLIC_URL`) — no safe default; empty fails the console at startup |
| `console.auth.clientId` | Console client id (`AUTH_CLIENT_ID`), default `agents-jukebox-console`; dev-install overrides it with `agents-jukebox-console-web` when `CONSOLE_CLIENT_CONFIDENTIAL=true` |
| `console.auth.allowedGroups` | Comma-separated full Keycloak group paths whose members may use the console (`AUTH_ALLOWED_GROUPS`, #627), default empty = everyone the realm authenticates; administrators are always allowed. The backend refuses to start on a malformed path. dev-install parameter `CONSOLE_ALLOWED_GROUPS` |
| `console.auth.adminGroup` | Full Keycloak group path granting the console's `admin` role (`AUTH_ADMIN_GROUP`), default `/agents-jukebox-admins` — must start with `/`; the backend refuses to start otherwise (#196) |
| `console.auth.sessionHours` | Session cookie lifetime in hours (`AUTH_SESSION_HOURS`), default `8`, range 1..24 |
| `console.auth.sessionSecret.{secretName,secretKey}` | Pre-created Secret NAME + key holding the HS256 session-signing secret (≥32 chars) |
| `console.auth.clientSecret.{secretName,secretKey}` | Pre-created Secret NAME + key holding the IdP client secret — empty `secretName` = public client (PKCE, no secret) |
| `console.auth.mountPath` | Where the console mounts the auth Secret(s), default `/etc/agents-jukebox-auth` |
| `console.auth.delegatedAudience` | `AUTH_DELEGATED_AUDIENCE` (#364): the ONE audience a delegated bearer token must carry, e.g. `agents-jukebox-api`. Empty = the bearer path is off. Must be set together with `delegatedClients`: the chart fails the render on a lone key and the backend refuses to start |
| `console.auth.delegatedClients` | `AUTH_DELEGATED_CLIENTS` (#364): comma-separated `azp` allow-list of clients allowed to call the reviewed bearer route list on a user's behalf, e.g. `record-store-artie`. Empty = off; each approved client is a deliberate configuration change (`keycloak-configuration.md` § Delegated API clients) |
| `console.logLevel` | Backend pino log level (`LOG_LEVEL`), default `info`; cookie/authorization headers are redacted at every level. Keep it at `info` or lower: the structured `audit` trail (`overview.md` § Audit logging, ADR-015) is emitted at `info`, so a higher level silently disables it |
| `console.recordStoreUrl` | `RECORD_STORE_URL` (#380): the public Record Store address the Agents page links `New agent` to. Empty = off (manual creation only). Absolute `https` (`http` only on loopback), no credentials/query/fragment; the backend validates it and refuses to start on an invalid value (`values.schema.json` still accepts the string — the backend is the validator). Served publicly by `GET /api/auth/info`; never a secret |

**Public vs confidential client.** Public is the default: no Secret,
Keycloak *Client authentication* off, the backend sends `client_id` in
the token request, and the backend always sends PKCE S256 — but the
Keycloak client must also be set to *require* it (Client details →
Advanced → Proof Key for Code Exchange Code Challenge Method = `S256`,
see `keycloak-configuration.md` § Console clients); do not rely on an
unverified "enforced by default" assumption. Confidential is the
two-client model: the console authenticates as the dedicated
`agents-jukebox-console-web` client (*Client authentication* on), whose
secret Keycloak owns; copy it into Secret
`agents-jukebox-console-client` key `client-secret` and set **both**
`console.auth.clientId: agents-jukebox-console-web` and
`console.auth.clientSecret.secretName`. The backend then authenticates
with HTTP Basic (`client_secret_basic`), unit-covered for reserved
characters (RFC 6749 §2.3.1); the live RHBK row for this path is the
M19-a checkpoint (#255). `infra/dev-install` drives that row with
`CONSOLE_CLIENT_CONFIDENTIAL=true` and `install.sh realm console`: the
`realm` step reconciles the web client from the template and copies the
secret Keycloak generated for it — `GET /clients/{id}/client-secret` —
into the Secret, rotating once with `POST` if that read is empty, while
`agents-jukebox-console` stays public for the CLI device grant.
Keycloak is the source of the value; the recipe never pushes a secret
into it (a `PUT` on the secret endpoint 404s on RHBK and the client
representation's `secret` field is ignored — `docs/project/lessons.md`).
The value is never printed and never stored outside the Secret.

```sh
read -rsp 'agents-jukebox-console-web client secret: ' CONSOLE_SECRET; echo
tr -d '\n' <<< "$CONSOLE_SECRET" | oc -n "$NS" create secret generic agents-jukebox-console-client \
  --from-file=client-secret=/dev/stdin
unset CONSOLE_SECRET
```

For a hand-run install, copy the value Keycloak shows on the **web**
client's Credentials tab into that Secret (the snippet above) and set
**both** `console.auth.clientId: agents-jukebox-console-web` and
`console.auth.clientSecret.secretName` — the chart default id is the
public client, so setting only the Secret would authenticate as the
public client with a secret. The recipe instead copies it automatically
on every `realm` run: a Credentials-tab *Regenerate* is picked up there
— the Secret is patched and the console restarts, since the backend
reads its secret file once at startup — and re-running `realm` also
recreates a deleted Secret from Keycloak's current value.

`console.auth.publicUrl` must equal the browser origin = the Route host
(`https://`): it is the redirect URI base, the post-login/post-logout
target and the CSRF Origin check. A port-forward cannot log in (`NOTES`
says so).

`helm template`/`install` without `console.auth.issuer` and
`console.auth.publicUrl` set still renders (the chart does not `fail`
on them — unlike the PostgreSQL exactly-one-of guard above), but
`NOTES.txt` prints a warning and the console container fails fast at
startup (`loadAuthConfig` requires both). The session is a stateless
signed cookie (ADR-011 as amended by issue #74) — no server-side
revocation, no refresh; expiry forces re-login. See
[§ Console topology](#console-topology): the session stays a
stateless signed cookie; with `replicaCount: 2` the locks, revocation and
session delivery are shared (#271), and the socket caps stay per pod —
`/term` tickets are shared (#101).

**Logout.** See
[`keycloak-configuration.md` § Logout](keycloak-configuration.md#logout)
for the flow; cancelling the Keycloak confirmation leaves the SSO
session alive, so the next "Log in with SSO" signs in without a
password prompt.

### Login symptoms

| Symptom | Cause / fix |
|---|---|
| Pod log `ERR: required environment variable AUTH_ISSUER is missing or empty` (or `AUTH_PUBLIC_URL`) | `console.auth.issuer` / `publicUrl` unset |
| Pod log `ERR: AUTH_SESSION_SECRET_PATH must contain at least 32 characters` | session Secret value too short |
| Pod `ContainerCreating`, event `FailedMount … secret "…" not found` | a pre-created Secret is missing |
| Keycloak page "Invalid parameter: redirect_uri" | `$PUBLIC_URL/api/auth/callback` not in the client's Valid redirect URIs |
| Back on the login page with "The identity provider is unavailable" (`?auth_error=idp_unavailable`) | discovery failed from the pod: issuer unreachable from the cluster or discovery `issuer` ≠ `console.auth.issuer` |
| "Sign-in failed" (`login_failed`) | token exchange or ID-token check failed: client type mismatch (confidential client without `clientSecret`, or the reverse), ID token not RS256; console log names the step |
| "The sign-in request could not be verified" (`state_mismatch`) | browser origin ≠ `console.auth.publicUrl` (state cookie not returned) |
| Logged in but no admin | groups mapper *Add to ID token* off (log line: `id token carries no groups claim — check the console client groups mapper "Add to ID token" and "Full group path"`), *Full group path* off (log line: `id token groups carry short names — enable "Full group path" on the console client groups mapper`), or user not in `/agents-jukebox-admins`; groups refresh at next login |
| Pod log `ERR: AUTH_ADMIN_GROUP must be a full Keycloak group path …` | `console.auth.adminGroup` set to a bare name or a malformed path — use the group's full path (`/agents-jukebox-admins`) |
| Pod log `ERR: AUTH_ALLOWED_GROUPS must …` | `console.auth.allowedGroups` is malformed: use comma-separated full group paths (`/agents-jukebox-users`) |
| Login page: "Your account is not in a group allowed…" (`?auth_error=group_required`) | the user is in no listed group, or the groups mapper is off (see the missing-claim warning); join the user to the group in Keycloak |
| Logout ends on Keycloak "Invalid redirect uri" | `$PUBLIC_URL/` missing from Valid post-logout redirect URIs |
| `403 origin_mismatch` on log out / terminal | page loaded from an origin other than `console.auth.publicUrl` |

## Full-path group claims cutover (#196, M16)

The console compares the session's `groups` entries against
`AUTH_ADMIN_GROUP` and against stored group shares **as exact full
Keycloak paths** (#196, ADR-011 amendment 2026-11-25). Three surfaces
move in lock-step: the realm mapper (`full.path` on), the console image
(`AUTH_ADMIN_GROUP=/agents-jukebox-admins` plus migration `015`, which
rewrites stored group shares to `/name` and adds the full-path CHECK)
and the chart default. This section is the only place the cutover
order and the rotation command are documented; § 7 and the offboarding
hard stop point here.

### Order

`install.sh realm` **first**, then rotate the session-signing Secret,
then `install.sh console`:

```sh
AJ_NS=<ns> ./infra/dev-install/install.sh realm
# rotate the session secret (command below)
AJ_NS=<ns> ./infra/dev-install/install.sh console
```

`install.sh all` runs the same order (`realm` before
`console-secrets`/`console`) but cannot perform the session-secret
rotation: when using `all`, run the rotation command between the `realm`
and `console` steps (i.e. run those steps separately) or accept the
bounded ≤`AUTH_SESSION_HOURS` de-privileged stale-session window.
`step_realm` is the only writer of the mapper; `step_console` never
touches Keycloak (it rewrites `console-values.yaml` and runs
`helm upgrade --install` — that values file carries no `adminGroup`
key, so the new chart default applies).

The pair is **not atomic**, so one mixed state exists between the two
commands:

- **realm flipped, old console** (the accepted window): claims arrive
  as `/agents-jukebox-admins`, the old image compares
  `agents-jukebox-admins` → no admin; stored bare group shares do not
  match path claims → no group-share access. Agents, sandboxes,
  terminals and sockets are untouched (terminal authorization is by
  ticket, not by re-reading `groups`).
- **new console, old realm**: the pod starts (the env is the new path)
  but claims are bare → no admin, and `015` has rewritten shares to
  paths the bare claims cannot match.

Back-to-back on a dev namespace this is minutes; on a shared realm,
prefer a maintenance window. Never leave the last row below in place.

| Realm mapper | Console image | Chart `adminGroup` | State |
|---|---|---|---|
| `false` | old | `agents-jukebox-admins` | shipped |
| `true` | new | `/agents-jukebox-admins` | target |
| `true` | old | old value | no admin until the console rolls |
| `false` | new | `/agents-jukebox-admins` | no admin — never leave it here |

### Pre-check before the console step

The mapper must really be `"true"` before the new image rolls. This
uses the recipe's own admin-API helper, which reads the admin password
from the `keycloak-initial-admin` Secret via `oc` (never argv):

```bash
cd /workspace && KUBECONFIG=/workspace/.kubeconfig bash -c '
set -euo pipefail
source infra/dev-install/lib/common.sh
source infra/dev-install/lib/keycloak.sh
load_params <params>
kc_token
cid=$(kc_api GET "/clients?clientId=agents-jukebox-console" | jq -r ".[0].id")
kc_api GET "/clients/$cid/protocol-mappers/models" |
  jq -e ".[] | select(.name==\"agents-jukebox-groups\") | .config[\"full.path\"] == \"true\" and .config[\"full.group.path\"] == \"true\""
'
```

### Session-secret rotation

Existing sessions are stateless JWTs carrying the login-time `groups`,
so a cookie minted before the flip still holds short names until its
expiry (bounded by `AUTH_SESSION_HOURS`, default 8 h). The cutover
rotates the session-signing Secret so no short-name token survives
(Decision Q6). `step_console_secrets` never rotates an existing Secret
(`_ensure_console_secret` keeps it), so this is a deliberate operator
command naming the chart keys `console.auth.sessionSecret.secretName`
/ `secretKey` (defaults `agents-jukebox-session` / `session-secret`):

```sh
# once, at the cutover: replaces the value (step 7 never rotates an existing Secret)
openssl rand -base64 48 | tr -d '\n' |
  oc -n "$NS" create secret generic agents-jukebox-session \
    --from-file=session-secret=/dev/stdin --dry-run=client -o yaml |
  oc -n "$NS" apply -f -
```

The console reads the secret once at process start, so the
`install.sh console` rollout applies it; if the release content is
unchanged, run `oc -n "$NS" rollout restart deploy/agents-jukebox-console`.
A non-default `console.auth.sessionSecret.{secretName,secretKey}` must
be substituted. Every session is invalidated — every user (including
`console-user`) signs in again.

### Re-login and post-deploy assertions

Everyone signs in again after the rotation. Then assert:

```sql
SELECT count(*) FROM agent_shares WHERE principal_type = 'group' AND principal NOT LIKE '/%';
```

→ `0`. A share that genuinely meant a nested group is not recoverable
from the old row (`name` → `/name` is the least-privilege reading) and
must be re-shared. A member of a nested
`…/agents-jukebox-admins` is not an admin, and a share to `/devs`
matches only the exact claim `/devs`. The assertion cannot see
everything, though: pre-existing *path-shaped but invalid* group
principals (`//devs`, `/devs/`, …) survive `015` as dead shares — the
`LIKE '/%'` CHECK passes them, no Keycloak claim is ever equal to them,
and because they start with `/` the `NOT LIKE '/%'` count above still
returns `0` with the rows in place — so re-share them too.

### Revert

A rollback is the realm flip **back** as a pair with the image/chart
value: revert `infra/dev-install/keycloak/realm-agents-jukebox.json`
(`"full.path": "false"`) and run `install.sh realm`, then roll the
console back with the old `adminGroup` value. An image rollback alone
leaves the realm flipped (old console + path claims = no admin).

The `agent_shares` rows also stay `/devs`, which the old code cannot
match. Migration `015` is forward-only and its CHECK makes the naive
leaf-name `UPDATE` fail (`23514`), so the documented two-step is:

```sql
ALTER TABLE agent_shares DROP CONSTRAINT agent_shares_group_full_path_ck;
UPDATE agent_shares SET principal = substring(principal from 2)
 WHERE principal_type = 'group' AND principal LIKE '/%';
```

Run it only after checking the reverse leaf-name collisions (a group
named `/a/b` would collide with one named `a/b` — impossible under the
new API, possible under the old); otherwise re-share instead. There is
no down-migration in `apps/backend/src/db/migrations/`.

## Gateway service credential

| Key | Meaning |
|---|---|
| `console.openshell.gatewayUrl` | Gateway gRPC URL (`OPENSHELL_GATEWAY`); default `https://openshell.openshell.svc.cluster.local:8080`, set `https://openshell.$NS.svc.cluster.local:8080` in any other namespace |
| `console.openshell.clientTlsSecretName` | mTLS client cert Secret (`openshell-client-tls`, certgen-created) |
| `console.openshell.oidc.{issuer,clientId,audience}` | `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_AUDIENCE` |
| `console.openshell.oidc.{secretName,secretKey}` | Secret `agents-jukebox-oidc`, key `client-secret` → `OIDC_CLIENT_SECRET_PATH`, mounted under `console.openshell.oidc.mountPath` (`/etc/openshell-oidc`) |

The OIDC env renders only when `secretName` is set; issuer, client id
and secret path must be set together or the console refuses to start.
An OIDC-mode gateway rejects mTLS-only calls (see the keycloak doc
§ Gateway client).

## Fresh-namespace walk-through

Follow [`infra/dev-install/README.md`](../../infra/dev-install/README.md):
`./infra/dev-install/install.sh all`, then the providers (step 10), then
its § Manual acceptance. `install.sh verify` covers the automated checks
(pods Ready, Route admitted, gateway OIDC log line, `/api/health` 200,
`/api/ready` 200 (readiness: the DB answers, #182), `/api/auth/me` 401,
`/api/auth/login` 302 to the realm, profiles
7/7). With `CONSOLE_CLIENT_CONFIDENTIAL=true` it also asserts, secret-free,
that `agents-jukebox-console-web` is confidential (`publicClient=false`),
that Secret `agents-jukebox-console-client` has its `client-secret` key and
holds the web client's **current** Keycloak secret — compared byte-for-byte
through pipes and never printed, so a Secret left behind by an earlier
install fails the step naming `install.sh realm console` (the step that owns
the value) — and that `agents-jukebox-console` is still public for the
`openshell` CLI device grant. The recipe was trialled end to end on a fresh
namespace in 2026-10 (#118, PR #127; `docs/project/status.md`).

Checks the README does not list, worth doing on a new cluster:

- the console reaches the issuer from inside the pod:
  `oc -n "$NS" exec deploy/agents-jukebox-console -- node -e
  "fetch(process.env.AUTH_ISSUER + '/.well-known/openid-configuration').then((r) => console.log(r.status))"`
  → 200;
- `curl -fsS "$PUBLIC_URL/api/auth/info"` →
  `{"mode":"oauth","oauthLoginUrl":"/api/auth/login"}`;
- in the browser, after the SSO login: the username is in the masthead,
  the Administration page opens, `$PUBLIC_URL/api/agents` returns
  200 JSON (console → gateway over mTLS + bearer), and user menu → Log
  out passes through Keycloak's logout confirmation page back to the
  login page.

### Record the run

Record the result in `docs/project/status.md` § Dev cluster state (date,
namespace, image, gateway version, login user and roles, doc gaps fixed
or filed), and fix every doc gap found in the README or this file.

### Teardown

```sh
helm -n "$NS" uninstall agents-jukebox
helm -n "$NS" uninstall openshell   # removes its cluster-scoped openshell-node-reader-$NS objects
oc delete project "$NS"             # also deletes the retained data-agents-jukebox-postgresql-0 PVC
```

Also see
[§ Upgrading a release that rendered `repos-pvc`](#upgrading-a-release-that-rendered-repos-pvc)
for the `repos-pvc` claim an upgraded namespace still holds.

Also remove the three `$PUBLIC_URL` entries from the console client.

## Upgrading a release that rendered `repos-pvc`

The `repos-pvc` template is gone (#83). The live claim carries
`helm.sh/resource-policy: keep`, so `helm upgrade` does not delete it:
Helm simply stops tracking it, and it keeps counting against
`storageQuota`. Deleting it destroys the shared repositories, so it is a
separate data decision that needs the data owner's approval for the
claim itself; no sandbox cleanup implies it.

A pod listing cannot clear the claim: a stopped sandbox has no pod, but
its `Sandbox` custom resource keeps its volumes and its next Start
mounts them again. Keep the claim unless all three hold:

1. [§ Storage check](#storage-check) reads both kinds successfully and
   no row lists `repos-pvc` under `claims`;
2. every sandbox the gateway lists in **every** workspace has exactly
   one `Sandbox` row with its `id`, and that row has `selectable: true`.
   The gateway must be the one the runbook's Prerequisites tie to
   `$NS`; otherwise the inventory is **unknown**.
   List them with the [§ Discovery](#discovery-read-only) command after
   adding `--all-workspaces` to the `sandbox list` options (after
   `sandbox list`, next to `--page-size`: it belongs to that subcommand,
   not to the global options before it), and follow every page. It
   overrides the `--workspace` that stays on the line and needs gateway
   platform-admin rights (an operator principal or the gateway's admin
   role): `PermissionDenied` or any other failed page leaves the
   inventory **unknown**, never partial or empty. The CLI cannot show
   what any other sandbox would mount, so it counts as still
   referencing the claim: resolve it first (an agent's through the
   console, anything else through
   [§ Operator runbook](#operator-runbook-foreign-or-legacy-gateway-sandboxes));
3. the data owner approves deleting the claim.

```sh
oc -n "$NS" delete pvc repos-pvc
```

`helm rollback` to a revision that still rendered it re-adopts the same
claim: verified live on 2026-10-26 (rev 29 upgrade, rev 30 rollback to 28),
the UID and creationTimestamp were unchanged and Helm logged
`resource exists on cluster but not in original release, using cluster state as baseline`
(see `docs/project/lessons.md`, "A chart upgrade that drops a PVC template
carrying `helm.sh/resource-policy: keep`"). `oc delete project "$NS"` removes
it with everything else.

## Operator runbook: foreign or legacy gateway sandboxes

The console reaches gateway sandboxes only through the agent routes;
the #83 cutover retired every generic sandbox route. Two cases need the
`openshell` CLI: a **foreign-name conflict** (an agent start, stop,
recreate or delete answers 409 `sandbox_name_conflict`: another
gateway resource holds the agent's stored sandbox name) and
**pre-agent legacy sandboxes** (worker/clone sandboxes from before the
agent console, invisible to it). Everything here is read-only except
one manual, separately approved single-name delete. Contracts are
pinned to OpenShell 0.1.10: the CLI's
<https://docs.nvidia.com/openshell/v0.1.10/how-it-works/sandboxes/overview.md>
and the Kubernetes driver's storage model,
<https://github.com/ai-openshell/openshell/blob/v0.1.10/crates/openshell-driver-kubernetes/README.md#workspace-persistence>.

### Prerequisites

- An `openshell` CLI matching the gateway, and an explicitly chosen
  **registered gateway name** and **workspace** (the console's
  `console.openshell.workspace`, default `default`): every command
  passes both, because `--workspace` otherwise silently defaults.
- Proof that this registered gateway is the release in `$NS`: the
  endpoint `openshell gateway list` shows for that name must reach
  `svc/openshell` in `$NS`, through a port-forward to that service you
  started yourself (dev install: the port-forward in providers.md
  below) or a Route or other forwarding you have verified ends there.
  Equal gateway ids prove nothing here: every default install uses the
  id `openshell`. If you cannot confirm it, every result below is
  **unknown** and every claim stays.
- Normal operator/admin gateway credentials; for the dev install only,
  the login and port-forward steps are in
  [infra/dev-install/providers.md](../../infra/dev-install/providers.md).
  Do not weaken TLS verification: never pass `--gateway-endpoint` or
  `--gateway-insecure`.
- A shell without the CLI's endpoint and TLS overrides: run
  `unset OPENSHELL_GATEWAY_ENDPOINT OPENSHELL_GATEWAY_INSECURE` first
  (do not print the environment to check). An exported endpoint
  replaces the registered gateway's stored address while the CLI still
  presents that gateway's credentials, and the second variable turns
  certificate verification off.
- `oc` read access to `$NS`, where the gateway keeps its `Sandbox`
  custom resources, pods and non-secret config (§ Console topology).
- A console admin session for the inventory below. The console cookie
  authenticates `/api/*` on the console only; it is never a gateway
  credential.
- A maintenance window: no competing create, recreate or rename while
  you work, because discovery pages and the delete are not one
  transaction.

### Discovery (read-only)

List the chosen gateway and workspace one page at a time. The `jq`
program projects inside the pipe, so the raw CLI JSON (annotations,
diagnostics) never reaches a terminal or a file; it keeps `id`, `name`,
`workspace`, `phase`, the two ownership labels (`kind` =
`agents-jukebox.io/kind`, `agent` = `agents-jukebox.io/agent`, `null` =
absent; gateway labels, not Kubernetes labels) and `next_page_token`.

```sh
GATEWAY='REPLACE-ME'     # registered gateway NAME, not its URL
WORKSPACE='REPLACE-ME'   # the console's workspace
PAGE_TOKEN=''            # empty for page 1, then the previous page's next_page_token
openshell --gateway "$GATEWAY" --workspace "$WORKSPACE" sandbox list \
  -o json --page-size 100 --page-token "$PAGE_TOKEN" \
  | jq -en 'input
      | if (.sandboxes | type) == "array" and (.next_page_token | type) == "string"
           and all(.sandboxes[]; (.id | type) == "string" and (.name | type) == "string")
        then {next_page_token, sandboxes: [.sandboxes[] | {id, name, workspace, phase,
               kind: .labels["agents-jukebox.io/kind"], agent: .labels["agents-jukebox.io/agent"]}]}
        else error("not a sandbox list response") end' \
  || echo 'list FAILED or malformed: NOT an empty inventory' >&2
```

Repeat with `PAGE_TOKEN` set to the printed `next_page_token` until it
is empty; the first page is not the inventory. Empty, invalid or
wrongly shaped input makes `jq` exit non-zero, so a failed login or CLI
error prints the warning, never an empty list. `"sandboxes": []` means
an empty workspace only when `WORKSPACE` is the console's workspace and
every row carries that `workspace`.

Then read the console's complete inventory, signed in as an admin:
`$PUBLIC_URL/api/auth/me` must list `admin` in `roles` (a non-admin
session also gets a valid array, but only the agents it can see), then
`$PUBLIC_URL/api/agents` returns a plain array (no pagination) of agent
summaries with `id` and `sandboxName`. An error object, a login page or
a non-admin session is not "no agents". Scripted, use an existing
protected cookie jar (`curl -b`; never a token, cookie value or password
on argv) and require `jq -e 'type == "array"'`.

### Candidate rules (advisory, not authorization)

A row carrying `agents-jukebox.io/kind=agent` or any
`agents-jukebox.io/agent` binding is console-managed: normal agent
lifecycle, never generic cleanup. Match rows to console rows: `agent`
equal to a console `id` is that agent's own sandbox; a row named like a
console `sandboxName` but with another or no `agent` binding is the
conflict case; a row with neither label and a name no console row has
is a legacy candidate. A missing label, a missing name prefix or
absence from one list never proves a sandbox is orphaned. On ambiguous
metadata, such as an ownership label matching no console row or `kind`
without `agent`, stop and escalate to the owners.

### Foreign-name conflict (409 `sandbox_name_conflict`)

The console's label guard (`assertOwnedByAgent` in
`apps/backend/src/agents/runtime.ts`) answers 409 when the resource
holding the agent's stored name does not carry this agent's binding.
Record the agent's `id` and `sandboxName` from the current console row,
then read that exact resource with the same projection (the raw detail
JSON also carries the full sandbox policy):

```sh
AGENT_SANDBOX='REPLACE-ME'   # sandboxName from the console row (agent-<13 hex>)
openshell --gateway "$GATEWAY" --workspace "$WORKSPACE" sandbox get "$AGENT_SANDBOX" -o json \
  | jq -en 'input
      | if (.id | type) == "string" and (.name | type) == "string"
        then {id, name, workspace, phase,
              kind: .labels["agents-jukebox.io/kind"], agent: .labels["agents-jukebox.io/agent"]}
        else error("not a sandbox response") end' \
  || echo 'get FAILED or malformed: not proof the name is free' >&2
```

`agent` equal to the console row's `id` (the agent id, not the gateway
`id` above) is this agent's own sandbox: normal lifecycle, not a
foreign remedy. `agent` and `kind` both `null` is a
foreign resource: run [§ Storage check](#storage-check) for it and
propose it for § Remedy. Any other combination is ambiguous: stop and
escalate. Once § Remedy confirms the resource is gone, retry the
original console action.

### Pre-agent legacy sandboxes

Legacy candidates are discovery rows with neither ownership label whose
name no console row has; they never appear in `GET /api/agents`.
Record each one's `id`, `name`, `workspace` and `phase`, run
[§ Storage check](#storage-check) for it, and confirm each exact
candidate individually with its owner before § Remedy. Never select
candidates by name prefix or selector.

### Storage check

The CLI cannot show a sandbox's volumes (0.1.5; not re-verified on
0.1.10: `sandbox get -o json` has no volume list), and a stopped sandbox
has no pod. Its `Sandbox` custom resource holds them: Start reuses that
resource's saved pod volume list (and refuses a resource without one),
and delete removes the resource together with the storage it owns (driver
README above).

First fix the gateway's own id and where its driver looks: the driver
starts or deletes only a resource labelled with that id
(`openshell.ai/gateway-id`), and in `shared` mode looks only in its
configured namespace. Take both from the OpenShell release's
non-secret config, never from a `Sandbox` resource, a token or a
credential file:

```sh
oc -n "$NS" get configmap openshell-config -o json \
  | jq -enr 'input
      | if .kind == "ConfigMap" and (.data["gateway.toml"] | type) == "string"
           and .data["gateway.toml"] != ""
        then .data["gateway.toml"] else error("no gateway.toml") end' \
  | grep -nE '^\[|^(gateway_id|namespace|workspace_mode) = ' \
  || echo 'config read FAILED or malformed: every row unknown' >&2
```

`openshell-config` is `<release full name>-config`; the release
`openshell` has the full name `openshell` through the 0.1.10 chart's
default `nameOverride` (a renamed release finds nothing: unknown). The
filter prints only TOML table headers and lines starting with those
three keys: a line filter over the chart's rendered TOML, not a TOML
parser, so read each key under the nearest header above it. Expect,
under `[openshell.drivers.kubernetes]`, exactly one `gateway_id`, one
`namespace` equal to `$NS` and `workspace_mode = "shared"`, and under
`[openshell.gateway.gateway_jwt]` one `gateway_id` with the same value
(the chart defaults both to the release's full name). Another mode or
namespace, a missing or repeated key, a key you cannot place under its
header, the warning, or an id you cannot confirm with the gateway's
administrator leaves every row below **unknown**. The id pins the
driver's labels, not the server the CLI reaches: that is the endpoint
check in Prerequisites.

Then read the resources (stopped ones included) and the pods in `$NS`.
The program reports claims only from the fields the driver uses: the
`persistentVolumeClaim.claimName` of each saved pod volume (a pod's own
volumes for pods) and the names in `volumeClaimTemplates`. A resource
whose `metadata` is not an object with a non-empty string `name`, a
`Sandbox` without a saved volume list, or a malformed label,
annotation, volume or template entry fails the read of that whole
kind. Missing labels or annotations only make a row unselectable, and
a pod without volumes is valid and lists none.

```sh
GATEWAY_ID='REPLACE-ME'   # the single value confirmed above
for KIND in sandboxes.agents.x-k8s.io pods; do
  oc -n "$NS" get "$KIND" -o json \
    | jq -en --arg gw "$GATEWAY_ID" '
        def obj: if . == null then {} elif type == "object" then . else error("bad metadata") end;
        def meta: if type == "object" and (.name | type) == "string" and .name != ""
            then . else error("no resource name") end;
        def claims: map(if type != "object" then error("bad volume")
            elif .persistentVolumeClaim == null then empty
            elif (.persistentVolumeClaim | type) == "object"
                 and (.persistentVolumeClaim.claimName | type) == "string"
            then .persistentVolumeClaim.claimName
            else error("bad volume claim") end) | unique;
        input
        | if (.items | type) == "array" then . else error("not a list") end
        | [.items[] | (.metadata | meta) as $m
           | if .kind == "Sandbox" then
               ($m.labels | obj) as $l | ($m.annotations | obj) as $a
               | {kind, name: $m.name, id: $l["openshell.ai/sandbox-id"],
                  selectable: (($l["openshell.ai/sandbox-id"] | type) == "string"
                    and $a["openshell.ai/sandbox-id"] == $l["openshell.ai/sandbox-id"]
                    and $l["openshell.ai/managed-by"] == "openshell"
                    and $l["openshell.ai/gateway-id"] == $gw),
                  claims: (.spec.podTemplate.spec.volumes
                    | if type == "array" then claims else error("no saved volume list") end),
                  claim_templates: (.spec.volumeClaimTemplates
                    | if . == null then []
                      elif type == "array" then map(.metadata.name
                        | if type == "string" then . else error("bad claim template") end)
                      else error("bad claim templates") end)}
             elif .kind == "Pod" then
               {kind, name: $m.name, claims: (.spec.volumes
                 | if . == null then [] elif type == "array" then claims
                   else error("bad pod volumes") end)}
             else error("unexpected kind") end]' \
    || echo "$KIND read FAILED or malformed: references unknown" >&2
done
```

The candidate's retained storage is the one `Sandbox` row whose `id`
(its `openshell.ai/sandbox-id` label) equals the candidate's gateway
`id`, and only if that row has `selectable: true`: the labels the
driver's own lookup needs (`managed-by=openshell` and this gateway's
`gateway-id`) plus a `sandbox-id` annotation equal to the label. Its
`claims` are claims it mounts but does not own (the delete leaves
them); each `claim_templates` entry is a claim it owns, which the
delete removes (spike S5 saw `workspace-<workspace>--<name>`; match it
in `oc -n "$NS" get pvc`). No such row, more than one row with that
`id`, `selectable: false`, or a failed or malformed read means its
references are **unknown**, never "no volumes". The driver also checks
the resource's namespace and UID against the gateway's record, which
the CLI does not show: one selectable row in `$NS` is the closest check
available here. Put the row, or "unknown", in the approval record and
take every owned or unknown claim to its data owner first. This
runbook never deletes a PVC; `repos-pvc` has its own decision in
[§ Upgrading a release that rendered `repos-pvc`](#upgrading-a-release-that-rendered-repos-pvc).

### Remedy (manual, per-resource approval)

One resource at a time, inside the maintenance window, only after the
checks above and an explicit approval that names the resource's gateway,
workspace, `name` and `id` and settles its storage question. The block
starts from `unset`, which also drops the CLI's endpoint and TLS
overrides, and takes all four from that approval record, never from
earlier shell state, then re-reads the live resource: it deletes only
if `id`, `name` and `workspace` still match **and** it carries neither
ownership label (labels that are not an object stop it too), so a
stale value fails the check instead of deleting. The CLI deletes by
name alone: another actor could re-take the name between the check and
the delete, so this narrows the race but never closes it.

```sh
unset GATEWAY WORKSPACE SANDBOX SANDBOX_ID OPENSHELL_GATEWAY_ENDPOINT OPENSHELL_GATEWAY_INSECURE
GATEWAY='REPLACE-ME'      # all four from the approval record
WORKSPACE='REPLACE-ME'
SANDBOX='REPLACE-ME'      # exact sandbox name
SANDBOX_ID='REPLACE-ME'   # its gateway id
openshell --gateway "$GATEWAY" --workspace "$WORKSPACE" sandbox get "$SANDBOX" -o json \
  | jq -en --arg id "$SANDBOX_ID" --arg name "$SANDBOX" --arg ws "$WORKSPACE" \
      'input
       | (.labels | if . == null then {} elif type == "object" then .
                    else error("labels not an object") end) as $l
       | .id == $id and .name == $name and .workspace == $ws
         and ($l | has("agents-jukebox.io/agent") or has("agents-jukebox.io/kind") | not)' \
  && openshell --gateway "$GATEWAY" --workspace "$WORKSPACE" sandbox delete "$SANDBOX"
```

Documenting this command does not grant or exercise it. Never use
`--all`, several names, piped or looped deletes, `kubectl delete` as a
bypass, quota changes or provider deletion. A returned delete is not
completion (`deletion accepted; cleanup is pending`), and an
already-absent name also reports success: confirm absence with an
exact-name `sandbox get` until the CLI reports the sandbox as not found
(a connection or authorization error is not absence), then repeat
§ Storage check if a claim decision depends on it.

## Operator runbook: orphaned relay providers (#176)

An **orphan** is a gateway provider or provider profile named
`aj-<uuid>` — the relay's generated name for one `agent_credentials` row
(`credentials/profiles.ts`) — with no `agent_credentials` row left **and
no `shared_providers` row** (a relay-shaped provider adopted into the
admin registry is operator state, not an orphan).
Deleting an agent before #176 cascaded the rows but never released the
gateway state, so each orphan still holds the user's relayed secret, is
invisible to the console and cannot be reached by any route (invariant
3: the provider is the value's only home and it must not outlive its
row; no Secret or ConfigMap exists to clean up instead).

The sweep is `ops/cli.js orphans`, running inside the console pod with
the pod's own gateway credential and a short-lived database pool. It is
dry-run by default: it prints the candidates and exits 1 when any exist,
0 when the gateway is clean.

```sh
oc -n "$NS" exec -i deploy/agents-jukebox-console -c console -- \
  node apps/backend/dist/ops/cli.js orphans
# orphans: 2 candidate(s)
#   candidate: aj-<uuid>
#   candidate: aj-<uuid>
```

`--delete` performs the provider → profile pair per candidate (both
deletes are `allowMissing`, so a name already gone is a no-op), prints
one line per step and an `orphans: deleted N, failed M` summary. It exits
1 when any candidate failed; a failed step does not abort the others, so
diagnose the gateway first, then re-run the dry run and this command
again — a converged second run prints `deleted 0, failed 0`.

```sh
oc -n "$NS" exec -i deploy/agents-jukebox-console -c console -- \
  node apps/backend/dist/ops/cli.js orphans --delete
# deleted provider: aj-<uuid>
# deleted profile: aj-<uuid>
# orphans: deleted 1, failed 0
```

Only `aj-<uuid>`-shaped names are ever candidates: a `github` provider,
a seeded `m8-*` provider or profile, and any name with an
`agent_credentials` or `shared_providers` row are never selected, so
operator state cannot be touched (a relay-shaped provider adopted into
the admin registry is live state, not an orphan). Output is
provider/profile names and counts only — never a value or a payload
(invariant 3).

Run it in a maintenance window with no competing credential create or
delete, no agent delete, and no shared-provider registration. The sweep
reads the gateway's lists before the database row set, which biases it to
false negatives: a name created after the lists is never a candidate, and
a row already present excludes its provider. The residual races are (a) a
row deleted between the two reads (an in-flight credential or agent
delete) — its provider becomes a candidate and the sweep repeats deletes
the route is already doing, both sides `allowMissing`, so they converge;
and (b) a shared-provider **registration** landing between the row read
and the delete of an adopted pre-#176 leak — that provider's gateway
instance predates its registry row, so the window, not the read order,
is the control. The dev-install wrapper is `ops_orphans` in
`infra/dev-install/lib/ops.sh`; it is deliberately not part of
`install.sh` or `verify`.

## Operator runbook: kept volumes (#143)

A **kept volume** is an agent PVC that survived its agent: `DELETE
/api/agents/:id?deleteData=false` relabels the claim
`agents-jukebox.io/orphaned=true` and strips the attachable label instead
of deleting it, and records a row in the `agent_kept_volumes` ledger
(migration `014`) — `pvc_name` (globally unique, `agent-<uuid>`),
`owner_sub`, `agent_id`, `agent_name`, `kept_at`. The ledger row is what
the console lists and what the per-user bound counts; it has **no foreign
keys**, by design: it outlives the agent row written in the same request
and must not cascade with a departed user's account.

**The bound.** `DELETE …?deleteData=false` is refused with `409
kept_volume_limit_reached` when the agent owner already keeps
`maxKeptVolumesPerUser` volumes (default 5, `0` = no bound). The check runs
inside the delete's per-agent lock and BEFORE anything is destroyed, so a
refusal leaves the agent, its sandbox, its credentials and its PVC exactly
as they were. `deleteData=true` is never refused — it is the in-modal
remedy, besides purging a kept volume. The bound is the `quotas`
singleton's third column, so an administrator changes it at runtime in
Administration → Quotas (no Helm run; the chart/env value is only the boot
seed).

**Owner purge.** Agents → *Kept volumes* lists the caller's own ledger
rows; the row's *Purge* button confirms, deletes that one PVC by name and
removes the row. **Admin purge.** Administration → *Kept volumes* lists
every owner's rows (with the raw `ownerSub` — look it up in Keycloak) and
purges the same way. Purging is always one PVC by name through the
backend's `agent-<uuid>` guard; the console Role has **no PVC `list`** and
no route ever enumerates the namespace.

**What the console cannot see.** PVCs kept before this release, or purged
by hand, have no ledger row: they are neither listed nor counted. To find
them, ask the cluster read-only:

```sh
kubectl get pvc -n <namespace> -l agents-jukebox.io/orphaned=true
```

**Stale rows.** If an operator deletes a kept PVC out of band
(`kubectl delete pvc`), its ledger row survives and keeps holding a slot.
That is conservative by design: the owner or an admin purges the row from
the console (the purge treats the already-gone PVC as success, 404-as-OK)
and the slot is freed. Never delete the row directly: purging is the
supported path and it converges.

**Ledger-insert failure.** The order is K8s-first: orphan PATCH → ledger
INSERT (`ON CONFLICT (pvc_name) DO NOTHING`) → agent-row delete. If the
INSERT fails (DB unavailable), the route answers `500 internal` with the
agent row intact and the PVC already orphan-labelled; a retried delete
re-runs the idempotent PATCH, the INSERT now succeeds, and exactly one
ledger row exists. Do not "fix" it by deleting the row.

**Concurrency residual.** The preflight count and the INSERT are separate
statements and the lock is per agent (and per console process, #179), so
*k* concurrent keep-data deletes of one owner's different agents can
overshoot the bound by *k − 1* (the pair case: by one). This is documented
and accepted (ADR-010 amendment 2026-11-24): a serializing per-owner lock
cannot be held across a gateway teardown. It never affects the agent cap.

**Cleanup expectations.** Kept volumes consume the namespace
`storageQuota.*` until purged — a namespace approaching its PVC or storage
limit should be triaged by purging kept volumes (owner or admin) before an
operator deletes anything by hand. An admin's `deleteData=false` delete is
exempt only for the admin's OWN agents; another user's kept volumes always
count against that user.

## Operator runbook: offboarding a departed user (#195)

Disabling a Keycloak account stops new logins but does **not** stop a
console session that has already been issued, and it never touches the
departed user's agents. This runbook is the complete procedure:
inventory by `sub`, stop and delete each agent (which is also the
credential teardown), tidy the share rows that matter, and verify.
There is **no owner transfer**: a departed user's agents are deleted, not
re-homed (user decision 2026-11-06); re-creating one under a colleague is
a create + share, never a transfer (no transfer path exists in this
phase, `004-agents.sql:18`).

**What disabling the user does and does not stop.** New logins stop; an
already-issued console session does not. The session is a stateless
signed JWT (HS256, `iss=agents-jukebox`, `aud=agents-jukebox-session`),
default lifetime 8 h (`AUTH_SESSION_HOURS`, range 1..24), with no refresh
and no server-side revocation list — expiry forces re-login
(`adrs/ADR-011-users-ownership-sharing-admin.md:82-86`;
`apps/backend/src/auth/session.ts:6-7`;
`apps/backend/src/auth/config.ts:96-99`; `deployment.md` § Console login,
`console.auth.sessionHours`). The
claims carry the user's `sub` and `groups`
(`apps/backend/src/auth/session.ts:16-24`), and admin is computed per
request from the `groups` claim (`isAdmin` `:30-32`; `callerFromRequest`
`apps/backend/src/agents/access.ts:286-295`). So a departed **admin**
keeps admin rights — including the Agents page's owner filter and every
agent — until the session expires, and an ordinary departed user can
still create agents in their own name. Remove the user from the admin
group in Keycloak **and** disable the account, then either wait out the
session window or use the hard stop below.

**Hard stop (every session re-logs in).** Rotate the console's
session-signing Secret (`console.auth.sessionSecret.{secretName,secretKey}`,
the `AUTH_SESSION_SECRET_PATH` key — `apps/backend/src/auth/config.ts:90-94`;
mount `infra/helm/agents-jukebox/templates/console-deployment.yaml:376-384`,
volume mount `:317-319`).
The canonical rotation command is in
[§ Full-path group claims cutover](#session-secret-rotation) (one
command in this file, not two). It is read once at process start
(`apps/backend/src/index.ts:64`), so the
rotation takes effect on the next console rollout/restart; **every**
console session in the realm becomes invalid at that moment and everyone
logs in again. Rotate only when the window cannot be waited out.

### Step 1 — inventory the departed user's agents

Console → **Agents** as an admin → enter the departed user's Keycloak
`sub` in **Filter by owner sub** → **Filter**. The `sub` is in the
Keycloak admin console under Users → the user → ID; the cards also print
`Owner: <sub>` (`apps/frontend/src/components/AgentCard.tsx:89-91`). The
filter is an exact match and applies to the `total`/truncation notice
(`docs/architecture/api.md` § `GET /api/agents`), so the filtered count is
the inventory. A truncated notice means more than `AGENTS_LIST_MAX` (500,
`packages/shared/src/agents.ts:131`) are owned: delete the batch shown,
then re-apply the filter — deleted agents drop out of the next filtered
read.

### Step 2 — stop, then delete each agent with its data

Stop each agent first (Start/Stop on the card): the harness pod goes
away and any open terminal session ends with it. Then **Delete** with
**Also delete the agent's data** checked
(`apps/frontend/src/components/DeleteAgentModal.tsx:57`) —
`DELETE /api/agents/:id?deleteData=true`. One request, under the
per-agent lock: removes the sandbox
(`apps/backend/src/agents/routes.ts:1386`) → releases each relayed
credential's provider and profile at the gateway (#176/#224, both
`allowMissing` so a retry converges, `routes.ts:1397-1426`) → removes the
PVC (`:1460`) → deletes the row, cascading `agent_credentials`
(`006-agent-config.sql:31`) and `agent_shares` (`004-agents.sql:31`) →
closes the agent's registered terminal sockets (#150, `routes.ts:1527`)
→ `204` (`:1535`).

`deleteData=false` is wrong here: it keeps the PVC as an
`orphaned`-labelled volume (`routes.ts:1461-1466`, with a ledger row at
`:1494-1510`) that occupies one of the departed owner's kept-volume slots
and then needs an administrator to purge it (Administration → *Kept
volumes*) — data left behind with no user to claim it. **Do not delete
credentials by hand first** — the agent DELETE converges sandbox +
provider + row in one request. A credential DELETE on an agent that still
has a sandbox is no longer broken (#248 detaches the provider first), but
it clears that one credential only and leaves the sandbox and the row in
place — an extra step and an extra window, never a shortcut.

### Step 3 — group shares

Each of the departed user's agents' share rows cascade away with its
delete (`004-agents.sql:31`), so colleagues who reached an agent through
a user or group share lose it at that moment. The reverse direction —
other users' agents shared **with** the departed `sub` — goes inert on
its own; tidy it only if they were the sole recipient, via the agent's
Sharing tab (an owner or admin may replace shares,
`apps/backend/src/agents/routes.ts:1549`). A share granted to a
Keycloak **group** is not the user's: no action while the group exists;
if the whole group is leaving, remove it in Keycloak and each share row
naming it becomes inert (their removal is per-agent cleanup).

### Step 4 — shared volumes are not theirs

A shared-mode agent's registered PVC is never deleted or relabelled by an
agent delete (`routes.ts:1455`; ADR-010): other agents use it.
Leave the registry alone; an admin removes an entry only when the volume
itself is going away.

### Step 5 — verify

Re-run the orphan sweep dry run from the console pod (the command and
output shape are in
[§ Operator runbook: orphaned relay providers](#operator-runbook-orphaned-relay-providers-176);
dry run prints candidates and exits 1 when any exist, 0 when clean):

```sh
oc -n "$NS" exec -i deploy/agents-jukebox-console -c console -- \
  node apps/backend/dist/ops/cli.js orphans
```

A non-empty result means a delete failed midway — fix the gateway,
re-run the agent delete (both sides are `allowMissing` and converge), then
the dry run again. Finally re-apply the filter after the session window
(or after the rotation): it must answer an empty list. A new agent there
means the departed user's session was still alive and created one.

### Step 6 — the `users` row stays

The `users` row is a login stub and `agents.owner_sub` references it
(`004-agents.sql:10,18`); nothing in the console deletes users, and a
manual delete before the agents would fail the FK. A re-hire reuses the
same `sub` — do not touch it.

**Not in this runbook:** owner transfer. A departed user's agents are
deleted, not re-homed (user decision 2026-11-06); re-creating one under a
colleague is a create + share, never a transfer — there is no transfer
path and none is planned.

## Fresh-cluster gotchas

**SCC uid range is per namespace.** The OpenShell chart's default uid
1000 is rejected by `restricted-v2` (`unable to validate against any
security context constraint`). Step 3 (`gateway`) sets the gateway's
`podSecurityContext.fsGroup` and `securityContext.runAsUser` to `null`
so `restricted-v2` assigns the namespace's first uid (verified in a fresh
namespace on 2026-10-22, #109; the 0.1.10 chart still defaults
`podSecurityContext.fsGroup` / `securityContext.runAsUser` to 1000, and
the [0.1.10 OpenShift install
doc](https://github.com/ai-openshell/openshell/blob/v0.1.10/docs/kubernetes/openshift.mdx)
still documents `fsGroup=null`/`runAsUser=null` to "let OpenShift's SCC
admission assign UIDs").
Pinning that uid explicitly also works — the dev `openshell` release
still does. The
console's `console.podSecurityContext.fsGroup` takes the first uid
step 1 (`namespace`) reads; its values default `1000790000` is the dev
`openshell` range only. Sandbox pods and PostgreSQL need no override.

**fsGroup makes CephFS RWX shareable** across pods without per-file
chmod; a shared mount showed `0:1000790000`. `kubectl cp` cannot write
into a `restricted-v2` CephFS mount — write through a shell in a pod
instead.

**Pre-created Secrets are not checked at install.** `helm install`
succeeds even when a referenced Secret is missing (see § PostgreSQL /
§ Console login above for the resulting pod states); `oc -n "$NS" get
events` names the Secret.

**Profiles: `openshell profile import --global`.** Without `--global` a
profile lands workspace-scoped and the console's platform-scoped
lookups miss it (`lessons.md`).

**Providers before the create that references them.** A create naming
a missing provider fails and consumes its requestId for 24 h
(`lessons.md`).

**A bad issuer crashes the gateway at boot.** See
[`keycloak-configuration.md` § Operational gotchas](keycloak-configuration.md#operational-gotchas).

**Cluster rebuilds are total.** A deleted cluster means reinstalling per
[§ Install order](#install-order) and re-importing profiles/providers.
