# Cluster prerequisites — agents-jukebox

The platform-side components a cluster admin deploys before any
agents-jukebox work: which operators, in which order, with which observed
versions. The cluster work itself is platform-side (user/cluster-admin);
this document is the prerequisites checklist the spikes and the console
deployment consume — not a deployment task. Versions marked **observed**
were recorded 2026-10-10 on the target cluster (OpenShift 4.21.35, single
node, OVN-Kubernetes, ODF CephFS RWX) and are the verified baseline,
updated after each spike. The runtime topology (what talks to what, where
the console lands) lives in the [architecture overview's Deployment
topology](overview.md) section and is not duplicated here.

## OLM operators

Operators installed through OpenShift OperatorHub/OLM (cluster built-in
OLM/package-server is listed for completeness):

| Operator | Version (observed) | Purpose |
| --- | --- | --- |
| cert-manager operator | `v1.20.1` | Route/re-encrypt TLS for the console Route and gateway endpoints |
| Red Hat Build of Keycloak operator | `v26.4.16-opr.1` | The Keycloak IdP (namespace `keycloak`) — configuration companion: the [Keycloak configuration guide](keycloak-configuration.md) (issue #13) |
| OpenShift Data Foundation operator suite | `v4.20.19-rhodf` | The RWX CephFS storage class the repos PVC requires (see [Storage classes](#storage-classes)) |
| OpenShift OLM/package-server | cluster built-in | Operator lifecycle for the above |

## Not OLM operators

These components are NOT OLM operators — they install via a kubectl
manifest or a Helm chart and are documented separately from the list
above. Versions observed 2026-10-10 (spike
[S5](../project/spikes/S5-openshift-admission.md)):

| Component | Version (observed) | Install method |
| --- | --- | --- |
| Agent Sandbox controller | `registry.k8s.io/agent-sandbox/agent-sandbox-controller:v1.0.6` (CRD `sandboxes.agents.x-k8s.io/v1beta1`) | `kubectl apply -f sandbox.yaml` from the release — the one-time install spike #1 (S5) does |
| OpenShell gateway | `helm-chart-0.1.3` (OCI `ghcr.io/nvidia/openshell/helm-chart`; gateway/supervisor/sandbox-runtime images 0.1.3) | Helm chart — `compute_driver = "kubernetes"`, `allow_driver_config = true` |
| `openshell` CLI | 0.1.3 | Linux musl tarball from the GitHub release |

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

## Install order and dependencies

The order below is the one the fresh-cluster session reconstructed
([status.md](../project/status.md), M3): each step depends on the ones
before it.

1. **Storage first (ODF operator suite)** — the RWX storage class must
   exist before any PVC work (the repos PVC and every sandbox mount
   depend on it).
2. **cert-manager** — before any Route/re-encrypt TLS work (the console
   Route depends on it).
3. **Agent Sandbox controller** — `kubectl apply` from the release; the
   `Sandbox` CRD must exist before the gateway creates sandboxes.
4. **OpenShell gateway (Helm)** — with the SCC overrides below; the
   gateway is the control plane every create/exec call goes through.
5. **Keycloak (RHBK operator) realm + clients** — before OIDC
   registration; the Keycloak configuration guide (issue #13) is the
   checklist, and the gateway's OIDC enable (M5 wave 2) requires the
   realm and both clients to exist.
6. **The console Helm release last** — one release into the `openshell`
   sandbox namespace (M3-a topology); it mounts the repos PVC and calls
   the gateway, so everything above must be in place. Create the
   PostgreSQL password Secret (`postgresql.existingSecret`, below) and
   the console login session Secret (`console.auth.sessionSecret`,
   `## Console login (Keycloak)` below) before this step — the chart
   never templates either and `helm install` fails loud without the
   PostgreSQL one; the console pod itself fails to start without a
   readable session secret.

## Storage classes

| Class | Provisioner | Required for |
| --- | --- | --- |
| `ocs-external-storagecluster-cephfs` | ODF (CephFS) | The shared repos PVC — the RWX class both the S4 repos-PVC mount and the chart's `reposPvc.storageClass` require (`infra/helm/agents-jukebox/values.yaml`) |

## PostgreSQL

Pre-create the password Secret before `helm install`/`upgrade` — the chart
never templates a password value (invariant 6):

```sh
oc -n openshell create secret generic agents-jukebox-postgresql \
  --from-literal=password="$(openssl rand -hex 24)"
```

Values (all under `postgresql.*` unless noted):

| Key | Meaning |
|---|---|
| `postgresql.enabled` | `true` = in-cluster StatefulSet; `false` = external database via `externalUrlSecret` |
| `postgresql.image.{repository,tag,digest}` | Red Hat sclorg `rhel9/postgresql-16`, pinned by digest |
| `postgresql.database` / `postgresql.username` | Non-secret identifiers |
| `postgresql.existingSecret` / `existingSecretPasswordKey` | Pre-created Secret NAME + key holding the password |
| `postgresql.persistence.{size,storageClass}` | PVC size/class (`volumeClaimTemplate data`) |
| `postgresql.externalUrlSecret.{name,key}` | Pre-created Secret holding the full `postgresql://` URL (external case only) |
| `console.database.{mountPath,poolMax}` | Where the console mounts the DB Secret; `DATABASE_POOL_MAX` |

External alternative: set `postgresql.enabled=false` and
`postgresql.externalUrlSecret.name` to a Secret whose `key` (default `url`)
holds the full URL — append `?sslmode=require` (or similar) to the URL
itself if the external database needs it; the chart has no separate
`sslmode` value. Setting both `postgresql.enabled=true` and
`externalUrlSecret.name`, or neither, fails the render loudly.

The in-cluster image needs the `registry.redhat.io` pull secret present in
the release namespace (the OpenShift global pull secret normally covers
this — verify on cluster). The `data-<release>-postgresql-0` PVC is
**retained on uninstall** (no `volumeClaimTemplates` cleanup) — delete it
manually to fully tear down a release. Replicas are safe: the migration
runner serialises on a Postgres advisory lock, so the first console pod to
reach `runMigrations` wins and the rest no-op. The first console pod may
restart a few times until PostgreSQL's readiness probe passes — this is
expected, not a failure.

## Console login (Keycloak)

Issue #74: the console is an OIDC relying party of the same Keycloak
realm the gateway uses (`docs/architecture/keycloak-configuration.md`
covers the realm/client/mapper setup — the console client's redirect
URI, post-logout redirect URI and web origin all key off the Route
host). Pre-create the session-signing Secret before `helm
install`/`upgrade` — the chart never templates a secret value
(invariant 6):

```sh
oc -n openshell create secret generic agents-jukebox-session \
  --from-literal=session-secret="$(openssl rand -base64 48)"
```

Values (all under `console.auth.*` unless noted):

| Key | Meaning |
|---|---|
| `console.auth.issuer` | Keycloak realm issuer URL (`AUTH_ISSUER`) — no safe default; empty fails the console at startup |
| `console.auth.publicUrl` | Console origin, no path (`AUTH_PUBLIC_URL`) — no safe default; empty fails the console at startup |
| `console.auth.clientId` | Console client id (`AUTH_CLIENT_ID`), default `agents-jukebox-console` |
| `console.auth.adminGroup` | Group granting the console's `admin` role (`AUTH_ADMIN_GROUP`), default `agents-jukebox-admins` |
| `console.auth.sessionHours` | Session cookie lifetime in hours (`AUTH_SESSION_HOURS`), default `8`, range 1..24 |
| `console.auth.sessionSecret.{secretName,secretKey}` | Pre-created Secret NAME + key holding the HS256 session-signing secret (≥32 chars) |
| `console.auth.clientSecret.{secretName,secretKey}` | Pre-created Secret NAME + key holding the IdP client secret — empty `secretName` = public client (PKCE, no secret) |
| `console.auth.mountPath` | Where the console mounts the auth Secret(s), default `/etc/agents-jukebox-auth` |
| `console.logLevel` | Backend pino log level (`LOG_LEVEL`), default `info`; cookie/authorization headers are redacted at every level |

`helm template`/`install` without `console.auth.issuer` and
`console.auth.publicUrl` set still renders (the chart does not `fail`
on them — unlike the PostgreSQL exactly-one-of guard above), but
`NOTES.txt` prints a warning and the console container fails fast at
startup (`loadAuthConfig` requires both). The session is a stateless
signed cookie (ASSUMPTION A1/A2 in issue #74's blueprint) — no
server-side revocation, no refresh; expiry forces re-login. `/term`
upgrade tickets are minted in-memory per console pod (ASSUMPTION A4) —
safe only because `replicaCount: 1` (the single-image console runs one
replica; a multi-replica ticket store is tracked as a follow-up, not
built here).

## Fresh-cluster gotchas

**OpenShift SCC gotcha.** The OpenShell chart's default gateway pod
`fsGroup: 1000` / `runAsUser: 1000` is **rejected** by `restricted-v2` —
the `openshell` namespace SCC range is `1000790000/10000`
(`openshift.io/sa.scc.uid-range`), and the namespace ServiceAccount holds
no extra SCC. Install fails with `unable to validate against any security
context constraint` until `podSecurityContext.fsGroup` and
`securityContext.runAsUser` are set to a UID from the namespace range
(`1000790000` used). Sandbox pods need no override: the driver reads the
namespace annotation itself.

**Console release into `openshell`.** On a fresh cluster the chart
creates `repos-pvc` (no pre-existing claim to adopt). On a cluster with a
data-bearing bound claim, adoption is
`helm upgrade --install --take-ownership` — PVC specs are immutable
except size, so the rendered spec (class/modes/size) must match the live
claim or the upgrade fails loudly.

**fsGroup matters for CephFS.** Sandbox processes run uid=gid=1000790000
and CephFS honors fsGroup, so files either pod creates are
readable/writable by both (the console backend and the sandboxes share
the repos PVC).

**Cluster rebuilds are safe but total.** A deleted cluster means
reinstalling the full stack and re-seeding the six templates + profiles +
providers from scratch (the M3 fresh-cluster session did exactly this).

## Console topology

The console is one Helm release co-located with the sandboxes it drives
in the `openshell` sandbox namespace (M3-a topology): the console reads
the same `repos-pvc` the sandboxes mount (the namespace-scoped PVC
finding). It runs ONE image `quay.io/rh-aiservices-bu/agents-jukebox:<version>`
in one Deployment `<release>-console`: Fastify serves `/api/*`, the
`/term/<name>` websocket and the built SPA (SPA fallback for other GET
paths, hashed `/assets/*` cached immutable, `index.html` `no-cache`); one
ClusterIP Service on `console.port` (3000); one edge-TLS Route
(`route.name`, host auto-assigned) straight to that Service — no proxy
tier; plus the repos PVC, the shared-env ConfigMap, the console
ServiceAccount/Role/RoleBinding and the PostgreSQL StatefulSet/Service
(issue #73, `## PostgreSQL` above); probes on `/api/health`. Chart values
live under `console.*` (renamed from `backend.*` in #72; `frontend.*`
removed — a stale overlay fails the render). The full picture — gateway,
controller, PVC, templates, relation to ccbox — lives in the
[architecture overview's Deployment topology](overview.md) section.

Login (issue #74) rides the same single Deployment: the session is an
HttpOnly signed cookie (not server-side state) and `/term` upgrade
tickets live in an in-memory, per-pod store — both are safe only
because the console is ONE replica (`replicaCount: 1`). Scaling the
console to more than one replica would need a shared ticket store (and
likely a shared or sticky-routed session verification path); that is
explicitly out of scope here and tracked as a follow-up, not built.
