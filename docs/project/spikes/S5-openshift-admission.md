# S5 — OpenShift admission of Agent Sandbox pods

Status: done (2026-10-10) · decision: **go**

## Question

Do the Agent Sandbox controller and the OpenShell supervisor/workload pods
pass OpenShift SCCs without privileged settings, and does OVN-Kubernetes
actually enforce the per-sandbox `NetworkPolicy`?

## Method

- Install the Agent Sandbox controller and CRDs on the cluster.
- Install the OpenShell gateway via Helm; create a sandbox.
- Observe SCC assignment on supervisor/workload pods; confirm no privileged
  settings required.
- Verify `NetworkPolicy` enforcement (OVN) — a hard OpenShell requirement
  for OpenShell; without enforcement sandbox pods bypass network policy.

## Success criteria

A sandbox running in the sandbox namespace with non-privileged SCCs, plus
a verified NetworkPolicy denial test (a blocked egress actually blocked),
recorded here.

## Findings

**Date:** 2026-10-10

**Cluster:** OpenShift 4.21.35 (Q12 decision, `clusterversion` 4.21.35),
Kubernetes v1.34.9, single-node control-plane+worker
(`control-plane-cluster-bhdmn-1`), RHCOS 9.6.20260917-0, kernel
5.14.0-570.142.1.el9_6, CRI-O 1.34.14, cluster-admin.

**CNI:** OVN-Kubernetes — `ovnkube-node` DaemonSet 1/1 desired/ready on the
single SNO node (its single pod runs 8/8 containers) and
`ovnkube-control-plane` 1/1 (its single pod runs 2/2 containers) in
`openshift-ovn-kubernetes`; NetworkPolicy-enforcing, observed as a hard
OpenShell prerequisite.

**Versions:**

| Component | Version |
| --- | --- |
| Agent Sandbox controller | `registry.k8s.io/agent-sandbox/agent-sandbox-controller:v1.0.6` |
| Agent Sandbox CRD | `sandboxes.agents.x-k8s.io/v1beta1` |
| OpenShell Helm chart | `helm-chart-0.1.3` (OCI `ghcr.io/nvidia/openshell/helm-chart`) |
| OpenShell gateway image | `ghcr.io/nvidia/openshell/gateway:0.1.3` |
| Supervisor image | `ghcr.io/nvidia/openshell/supervisor:0.1.3` |
| Sandbox runtime image | `ghcr.io/nvidia/openshell/sandbox:0.1.3` |
| `openshell` CLI | 0.1.3 (Linux musl tarball from GitHub release v0.1.3) |

**Gateway values snapshot** (`helm get values -n openshell openshell --all`,
release `openshell` rev 2, namespace `openshell`, `workspace_mode=shared`):

```yaml
compute_driver: kubernetes            # gatewayConfig + top-level
server:
  drivers:
    kubernetes:
      allowDriverConfig: true         # BINDING (groundwork 3): #2 needs, #11 assumes
      resourceAdmission:
        enabled: true                 # label admission stays ON (not disabled)
workspaceResources:
  enabled: true                       # sandbox SA/Role/RoleBinding/NetPols from gateway chart
gatewayConfig:
  openshell.drivers.kubernetes:
    allow_driver_config: true         # rendered into gateway.toml
  openshell.gateway:
    compute_driver: kubernetes
podSecurityContext:
  fsGroup: 1000790000                 # SCC override — see gotcha below
securityContext:
  runAsUser: 1000790000               # SCC override — see gotcha below
```

Rendered `gateway.toml` additionally confirmed: `resource_admission.enabled =
true`, `policy_validation_failure_mode = "fail_closed"`, `sandbox_runtime =
{ boundary_port = 5500 }`, supervisor/sandbox-runtime images pinned to 0.1.3.

**OpenShift SCC gotcha (record for #2/#11):** the chart's default gateway pod
`fsGroup: 1000` / `runAsUser: 1000` is **rejected** by `restricted-v2` on this
cluster — the namespace SCC range is `1000790000/10000`
(`openshift.io/sa.scc.uid-range`), and the `openshell` SA holds no extra SCC
(`anyuid` grant not needed and not granted). Install fails with
`unable to validate against any security context constraint` until
`podSecurityContext.fsGroup` and `securityContext.runAsUser` are set to a UID
from the namespace range (1000790000 used). The OpenShift docs' alternative
(`podSecurityContext.fsGroup=null`, `securityContext.runAsUser=null`) requires
the e2e-TLS/Route path; over plain port-forward the explicit UID is the working
value. Sandbox pods need no override: the driver reads the namespace annotation
itself (`sandboxUid`/`sandboxGid` left empty).

**SCCs per pod** (annotation `openshift.io/scc` on every pod):

| Pod | SCC | Key securityContext |
| --- | --- | --- |
| `openshell-0` (gateway) | `restricted-v2` | runAsUser/fsGroup 1000790000, runAsNonRoot, allowPrivilegeEscalation=false, drop ALL |
| `os-supervisor-f3b76b8a…` (supervisor) | `restricted-v2` | runAs 1000790000, readOnlyRootFilesystem, allowPrivilegeEscalation=false, drop ALL |
| `default--s5-probe` (workload) | `restricted-v2` | runAs/fsGroup 1000790000, seccomp `RuntimeDefault`, SELinux `s0:c28,c17`, allowPrivilegeEscalation=false, drop ALL (agent container + `openshell-sandbox-bootstrap` and `workspace-init` init containers) |

No pod uses hostNetwork/hostPID/hostIPC (unset) and `hostUsers` is unset — no
privileged settings or host namespaces required. All three reach Ready.

**Sandbox s5-probe status:** Ready. `Sandbox` CR
`sandboxes.agents.x-k8s.io/default--s5-probe` reports
`Ready=True (DependenciesReady)`, workload pod `default--s5-probe` 1/1 Running,
supervisor pod `os-supervisor-f3b76b8a-fbcd-4d1d-846b-d147f176c17b` 1/1 Running,
paired by label `openshell.ai/boundary-pair`. Default image
`nvcr.io/nvidia/base/ubuntu:24.04`. `openshell sandbox exec s5-probe` works
end-to-end through the gateway (mTLS transport auth via the chart-generated
client bundle; OIDC deliberately left unconfigured for #6/S1).

CLI note: for a Kubernetes gateway the mTLS bundle must exist at
`~/.config/openshell/gateways/<gateway-name>/mtls/{ca.crt,tls.crt,tls.key}`
(`ca.crt`/`tls.crt`/`tls.key` from the `openshell-client-tls` Secret) — the
gateway *name* directory, not the `k8s` subpath shown in the setup docs.

**NetworkPolicy denial test** (OVN-Kubernetes enforcement):

Policies created in `openshell`:

- `openshell-sandbox-workloads` — selects `boundary-role: workload`;
  `policyTypes: [Ingress, Egress]`; ingress only from supervisor on TCP 5500;
  **no egress rules → all workload egress denied**.
- `openshell-sandbox-supervisors` — selects `boundary-role: supervisor`;
  egress `{}` (allow-all at K8s level; OpenShell policy governs above it).
- `openshell-sandbox-ssh` — ingress from gateway pods on 2222.

| # | Command (from workload `default--s5-probe`) | Outcome |
| --- | --- | --- |
| Denied | `perl -MIO::Socket::INET -e 'IO::Socket::INET->new(PeerAddr=>"8.8.8.8:53",Proto=>"tcp") or die "DENIED"'` | **DENIED: Permission denied** — supervisor audit: `OCSF NET:OPEN [MED] DENIED /usr/bin/perl(0) -> 8.8.8.8:53 [reason:transparent_tcp_policy_denied]` |
| Denied (also observed) | connects to `example.com:80`, gateway svc `172.231.114.150:8080`, supervisor `10.232.1.14:5501`, fake-IP `198.18.0.2:8080` | all denied; 21 `DENIED` events in supervisor log; bash `/dev/tcp` gets `Permission denied` |
| Control | same targets from a plain pod in the same namespace (`np-control`, curlimages/curl): `nc -zv 8.8.8.8 53` → *open*; `curl https://example.com` → **200** | **succeeds** — proves OVN (not a broken network) enforces the workload policy |

The one allowed workload-side flow is the established supervisor↔gateway
channel (`OCSF NET:OPEN [INFO] openshell.openshell.svc.cluster.local:8080`),
and DNS resolves through the gateway-side resolver (fake-IP 198.18.x.x;
connections to those IPs are denied — DNS is metadata, not egress). Admission
or resource settings were never disabled to make anything pass.

**Decision: go.** Agent Sandbox controller v1.0.6 + OpenShell 0.1.3 Kubernetes
driver admit sandbox pod pairs under `restricted-v2` with zero privileged
settings, and OVN-Kubernetes enforces the per-sandbox NetworkPolicy (verified
denial + control). ADR-001's OpenShell-native topology stands.
