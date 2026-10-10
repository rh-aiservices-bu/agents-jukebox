# ADR-001 — OpenShell-native workers, not Apptainer-in-a-pod

Status: decided (2026-10-09; spike S5 verified go, 2026-10-10)

## Context

The founding sketch ran one main container secured by OpenShell on a PVC,
with the ccbox harness environments as Apptainer SIFs inside it — a direct
port of the ccbox k8s mode. ccbox's own Kubernetes/Apptainer mode already
ships the substrate (long-lived pod, RWX PVC, SIF store, custom SCC) and
explicitly lists the missing layer as non-goals: "Multi-user control plane,
web UI, operator, pod-per-session orchestration."

## Options considered

- **A — OpenShell wraps the pod; Apptainer workers inside.** Reuses ccbox
  k8s mode as-is; minimal new dependencies.
- **B — OpenShell-native workers.** Workers are OpenShell sandboxes on its
  Kubernetes driver, harness image as main process; one supervisor +
  workload pod pair per sandbox via the Agent Sandbox controller.

## Decision

B (topology B).

## Why

- OpenShell is not a hardening wrapper around an arbitrary container; it is
  the sandbox runtime AND the control plane (kernel-level policy on every
  syscall/file access, per-sandbox `NetworkPolicy`, per-request credential
  injection). Running Apptainer inside it requires punching holes (userns,
  mount, FUSE syscalls) through the very policy it enforces — untested and
  against the design.
- All Apptainer workers inside one sandbox share one policy and one set of
  PVC-visible credentials; per-session boundaries — ccbox's whole point —
  are lost.
- B deletes the SIF pipeline, the custom SCC, the `/dev/fuse` annotation,
  and the egress-firewall scripts: sandbox images are plain OCI
  (`--from quay.io/guimou/<box>`).

## Consequences

- Two pods per sandbox (supervisor + workload) — higher pod count, accepted.
- Depends on OpenShell 0.1.x Kubernetes-driver maturity — **verified go** by
  spike S5 (2026-10-10): controller v1.0.6 + gateway 0.1.3 admit sandbox pod
  pairs under OpenShift `restricted-v2` with zero privileged settings, and
  OVN-Kubernetes enforces the per-sandbox `NetworkPolicy` (verified denial +
  control); see
  [`../../project/spikes/S5-openshift-admission.md`](../../project/spikes/S5-openshift-admission.md).
  Spike S4 (caller PVC mounts) runs against this same verified install.
  ([`../../project/spikes/`](../../project/spikes/))
- ccbox k8s mode stays the manual CLI fallback; this console is the
  productized layer.
- The workstation ccbox flow keeps working unchanged.
- The sandbox runtime class is orthogonal to this decision: OpenShell's
  policy stack (Landlock, nested seccomp, per-sandbox NetworkPolicy)
  lives in-process and is unchanged by the pod runtime. Kata Containers
  is the hardware-virtualization hardening path beneath it (defense in
  depth), opt-in per create via `pod.runtime_class_name` driver config
  depending on cluster availability — gated on spike S9
  ([`../../project/spikes/`](../../project/spikes/)), not a requirement
  of this ADR.
