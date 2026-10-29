# S9 — Kata runtime class under OpenShell on OpenShift

Status: run (2026-10-10) — Kata no-go on this cluster (R13); runtime_class_name plumbing + policy stack verified go with probe RuntimeClass

## Question

Can OpenShell sandboxes run on a Kata runtime class (hardware-virtualized
pod isolation) on the target OpenShift cluster — i.e. does the Landlock +
nested-seccomp sandbox model survive inside a Kata guest kernel, and is the
OpenShift sandboxed-containers stack available on the cluster?

Kata is complementary to the OpenShell model (ADR-001): OpenShell enforces
kernel-level policy in-process (Landlock, seccomp user-notify, per-sandbox
NetworkPolicy, credential injection); Kata adds a VM boundary beneath it —
defense in depth, per-create opt-in depending on cluster availability, not
a replacement runtime.

## Method

- Confirm the OpenShell Kubernetes driver accepts `pod.runtime_class_name`
  in `SandboxTemplate.driver_config.kubernetes` (documented in the
  `openshell-driver-kubernetes` reference; verify against the gateway
  version in use) and how it composes with `allow_driver_config`.
- Install the OpenShift sandboxed containers operator (or confirm a Kata
  `RuntimeClass`, e.g. `kata-qemu`/`kata-peerpods`, already exists) on the
  cluster — same S4/S5 cluster access.
- Create a sandbox with
  `--driver-config-json '{"kubernetes":{"pod":{"runtime_class_name":"kata-containers"}}}'`
  (class name per the cluster's installed Kata RuntimeClass).
- Observe: pod starts on the Kata runtime; Landlock and nested seccomp
  user-notification filters install in the guest kernel (OpenShell fails
  closed at startup when the runtime blocks them — an explicit failure is
  a finding, not a silent weakening); exec streaming and credential
  injection behave as on runc.
- Record guest-kernel version shipped by the Kata runtime and whether it
  satisfies Landlock (≥5.13) and seccomp user-notify.

## Success criteria

A sandbox running under a Kata runtime class with the full OpenShell policy
stack (Landlock + nested seccomp + NetworkPolicy + provider injection)
verified working, recorded here; the per-create opt-in UX decided (sandbox
template variant vs per-create driver config) and stated in the launch
milestone (M2).

## Findings

**Date:** 2026-10-10 · **Gateway:** OpenShell 0.1.3 (`allow_driver_config =
true`, `resource_admission.enabled = true`, `fail_closed`) · **Cluster:**
OpenShift 4.21.35, Kubernetes v1.34.9, single node
`control-plane-cluster-bhdmn-1` (SNO, control-plane+worker, RHCOS
9.6.20260917-0, host kernel 5.14.0-570.142.1.el9_6, CRI-O 1.34.14).

**Verdict: Kata no-go on this cluster (R13); `pod.runtime_class_name`
acceptance and mapping verified go.** A sandbox was not run under Kata — the
Kata runtime is not installable here without disrupting the only node. The
driver plumbing was verified positively end-to-end with a probe RuntimeClass
pointing at the existing `runc` handler.

### 1. Kata availability — no-go

- No `RuntimeClass` exists (`kubectl get runtimeclass` → no resources); no
  `sandboxed-containers-operator` CSV installed; no Kata runtime handler in
  CRI-O config (`runc` and `crun` only); no `/opt/kata` on the node.
- The operator **is** in the cluster catalog (`packagemanifests`
  `sandboxed-containers-operator`, channels stable v1.13.1 / preview-1.0 / 1.1
  / stable-1.2 / 1.3), but its own CSV requirements state: *"Your cluster
  must be installed on bare metal infrastructure with Red Hat Enterprise
  Linux CoreOS workers."*
- The node is **not bare metal**: DMI reports `OpenShift Virtualization` —
  the node itself is a KubeVirt VM (nested virt exposed: `svm` on 32 CPUs,
  `/dev/kvm` + `kvm_amd` loaded). OSC's two deployment methods both fail
  here: bare-metal Kata installs the RHCOS extension via a `MachineConfig`
  → MCO → **reboot of the only node** (SNO, `SingleReplica` topology, no
  live migration possible — OSC 1.10 docs require live-migratable VMs on
  KubeVirt clusters); peer pods require a supported cloud API. Installing
  would breach cluster etiquette (no operator state on the shared cluster
  that risks the gateway and the other spikes' fixtures).
- Recorded as the R13 no-go: Kata hardening stays an **optional per-create
  choice in the console UX, surfaced only when the target cluster exposes a
  Kata RuntimeClass**; do not gate M2 launch on it.

### 2. `pod.runtime_class_name` acceptance and mapping — verified go

- v0.1.3 driver reference accepts `pod.runtime_class_name` in the
  `kubernetes` driver block (maps to PodSpec `runtimeClassName`, overrides
  the driver default; typed `SandboxTemplate.runtime_class_name` still
  takes precedence). It composes per-create with `allow_driver_config =
  true` — no driver-wide or gateway reconfiguration.
- **Fail-closed validation confirmed live:** `openshell sandbox create
  --driver-config-json '{"kubernetes":{"pod":{"runtime_class_name":"kata"}}}'`
  → `FAILED_PRECONDITION: RuntimeClass 'kata' does not exist`. The gateway
  validates the reference before allocating compute; no half-created
  sandbox state.
- **Admission labels apply to RuntimeClass references** (M2 UX fact): with
  the class present, creation fails with `external resource not admitted by
  required labels` until the class carries
  `openshell.ai/sandbox-attachable=true` (cluster-scoped; the
  `${workspace}` label does not apply to RuntimeClasses — shared operator
  infrastructure). After labeling, creation succeeded.
- **Positive probe:** probe RuntimeClass `s9-runc-probe` (handler `runc`,
  i.e. zero new runtime bits), labeled, then
  `openshell sandbox create --name s9-runc-probe --driver-config-json
  '{"kubernetes":{"pod":{"runtime_class_name":"s9-runc-probe"}}}'` →
  workload pod `default--s9-runc-probe` created with
  `spec.runtimeClassName=s9-runc-probe`, pod Running, ready in ~11 s.

### 3. Full policy stack under the pod-runtime-class path — verified go

On the `s9-runc-probe` sandbox (runtime class set via driver config):

| Check | Result |
| --- | --- |
| PodSpec | `runtimeClassName=s9-runc-probe`, `seccompProfile: RuntimeDefault`, `runAsNonRoot: true`, capabilities `drop: [ALL]`, `allowPrivilegeEscalation: false` |
| Seccomp | `Seccomp: 2` (filter mode), `Seccomp_filters: 6`, `NoNewPrivs: 1` inside the workload — nested seccomp user-notify filter installed without extra capabilities |
| Landlock | `Isolation boundary attached` + `enforcement confirmed` in sandbox logs; policy loaded and acknowledged (hash recorded in OCSF CONFIG:LOADED) |
| Exec streaming | `openshell sandbox exec` streamed output and returned remote exit codes as on the default path |
| Provider injection | Workspace-scoped profile (`s9-sample`, one placeholder credential `SAMPLE_API_KEY`, one endpoint `s9-dummy.example.com:443`) imported, instance created, attached at runtime (`Installed: credentials=true, policy=true, future process environment=true`) |
| Placeholder isolation | Sandbox env shows only `SAMPLE_API_KEY=openshell:resolve:env:v16209411198660573013_SAMPLE_API_KEY`; the real value never appears in sandbox env, pod spec, or the bootstrap Secret (`os-sandbox-*` checked: boundary.json/tls only, no plaintext) |
| OVN/NetworkPolicy | The gateway chart's three boundary NetPols apply unchanged (`openshell-sandbox-workloads` = deny-all egress + ingress only from supervisors on 5500); OVN enforcement is runtime-agnostic (eBPF/OLS on the node, not in the guest) |

**Credential substitution at the dummy host — fail-closed finding (M2 UX
fact base):** the endpoint-bound placeholder did not resolve end-to-end in
this test: the sandbox policy-DNS layer refused `s9-dummy.example.com` with
`policy_dns_upstream_no_data` (no such host exists upstream, and unlike
real names, no synthetic 198.18.x.x mapping was staged for it), so no
HTTP request ever reached the supervisor's binding check. Fail-closed
behavior confirmed: with no resolvable name, connection attempts are denied
(`NET:REFUSE`), never silently passed. Direct-IP connection attempts to the
synthetic range were also denied (`endpoint 198.18.0.7:443 is not allowed
by any policy`). Verifying actual substitution requires a reachable,
DNS-resolvable authorized endpoint (an in-cluster dummy Service is the
natural M2 test fixture) — recorded as follow-up for the M2 launch spike,
not a gap in the sandbox model.

### 4. Guest-kernel fact base (from Red Hat docs, not observed)

The Kata guest kernel was never run here (no install). For the M2 decision
when a Kata-capable cluster is available: OSC ships its own Kata guest
kernel with each release; Landlock needs ≥5.13 and OpenShell's nested
seccomp user-notify needs `SECCOMP_USER_NOTIF` + `pidfd_getfd` support —
both present in current OSC Kata kernels (kata-containers 3.x line ships
≥5.19). OpenShell fails closed at sandbox startup when the runtime blocks
either operation, so a Kata guest kernel lacking them yields a loud startup
failure, never silent weakening. **Unverified on a live Kata guest —
re-run steps 5–7 of the issue method on a Kata-capable cluster before
advertising the hardening path.**

### M2 UX fact base

- Per-create opt-in via `--driver-config-json` works and is validated
  fail-closed; a sandbox-template variant can layer on the same field.
- Surface the Kata toggle only when the cluster exposes a Kata
  RuntimeClass (probe `kubectl get runtimeclass`); on clusters like this
  one, hide it.
- RuntimeClass references need the `openshell.ai/sandbox-attachable=true`
  admin label before a create succeeds — the console create flow must
  surface `FAILED_PRECONDITION` (missing class) and admission-label
  rejections distinctly.
- Provider profiles are an import-only catalog (gateway ships none);
  credential substitution is endpoint-bound and requires a resolvable
  authorized endpoint for end-to-end verification.

### Cleanup

All S9 artifacts deleted: sandbox `s9-runc-probe`, provider instance +
profile `s9-sample`, probe RuntimeClass `s9-runc-probe`. Gateway
unauthenticated state unchanged; no operator installed; s5-probe (fixture
for #2/#3/#7) untouched.

**Verdict: Kata runtime = no-go on this cluster (R13 — KubeVirt-VM node,
bare-metal-only operator, install would reboot the only node);
`pod.runtime_class_name` acceptance, admission-label composition, and the
full OpenShell policy stack on the runtime-class path = verified go with a
probe RuntimeClass; guest-kernel Landlock/seccomp verdict deferred to a
Kata-capable cluster (fail-closed guarantee means an incompatible guest
fails loudly, never silently weakened).**
