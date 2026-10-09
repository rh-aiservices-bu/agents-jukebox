# S9 — Kata runtime class under OpenShell on OpenShift

Status: open · gates: Kata hardening path (optional per-create choice)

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

(to be filled after running)
