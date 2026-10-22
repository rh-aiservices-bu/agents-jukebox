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
   the gateway, so everything above must be in place.

## Storage classes

| Class | Provisioner | Required for |
| --- | --- | --- |
| `ocs-external-storagecluster-cephfs` | ODF (CephFS) | The shared repos PVC — the RWX class both the S4 repos-PVC mount and the chart's `reposPvc.storageClass` require (`infra/helm/agents-jukebox/values.yaml`) |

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
tier; plus the repos PVC, the shared-env ConfigMap and the console
ServiceAccount/Role/RoleBinding; probes on `/api/health`. Chart values
live under `console.*` (renamed from `backend.*` in #72; `frontend.*`
removed — a stale overlay fails the render). The full picture — gateway,
controller, PVC, templates, relation to ccbox — lives in the
[architecture overview's Deployment topology](overview.md) section.
