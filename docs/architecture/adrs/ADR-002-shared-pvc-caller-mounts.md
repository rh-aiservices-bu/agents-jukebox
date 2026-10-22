# ADR-002 — The n:m model: shared PVC via caller mounts, one template per harness

> **Superseded by [ADR-010](ADR-010-agent-entity-and-storage.md) (2026-10-22).** The shared repos PVC and the one-template-per-harness composition are retired; each agent gets its own volume, created from the inline spec. The caller-mount mechanism and admission-label facts remain valid and are recorded in `docs/project/lessons.md`.

Status: decided (2026-10-09) · verified **go** (spike S4, 2026-10-10) ·
create composition settled (spike S6, 2026-10-10, verified live)

## Context

The founding objection to OpenShell-native workers (ADR-001) was that
topology B "binds a single container image to a PVC": one image per sandbox
looked like one repo per PVC, and growing harness count looked like it
forced bundling all harnesses into one image (hard upgrades).

## Options considered

- **Default OpenShell workspace behavior**: each sandbox gets its own
  private workspace PVC.
- **Caller-selected PVC mounts + per-harness templates.**

## Decision

One RWX repos PVC in the sandbox namespace, mounted into every worker
sandbox via Kubernetes-driver caller PVC mounts; one sandbox template per
harness image.

## Why

- The Kubernetes driver admits caller-selected PVC mounts via
  `--driver-config-json` — `volumes[]` (`claim_name`, `read_only`) +
  `volume_mounts[]` (`mount_path`, `sub_path`). Any mount under `/sandbox`
  replaces the default workspace PVC for that sandbox. Verified against the
  OpenShell runtimes doc (v0.1.3) **and on the cluster (spike S4,
  2026-10-10 — go)**: a labeled CephFS RWX PVC mounted at `/sandbox/repos`
  replaced the per-sandbox workspace PVC, persisted across stop/start, and
  served two concurrent workers with no cross-writes and correct
  SCC-range ownership.
- Sandbox templates store image + resources per harness
  (`quay.io/guimou/<box>:<tag>`); upgrades are template updates,
  independent per harness. No bundling, ever (hard invariant).
- RWX is exactly "many pods mount this volume concurrently": `ompbox` on
  repo A and `ccbox` on repo B run concurrently as separate pods on the
  same PVC.

## Consequences

- `--template` cannot combine with inline `--driver-config-json` (CLI
  arg conflict; the server also hard-rejects the mix with
  `invalid_argument` when a template is set — spike S6). Settled
  composition (spike S6, 2026-10-10, verified live): the console backend
  composes **template-reference + per-create attachments** — one named
  `SandboxWorkloadTemplate` per harness image owning image + resources +
  driver_config (the repos PVC mounts), and the single
  `CreateSandboxRequest` carries the per-create governance overlay
  (`policy`, `providers` by name, labels, command) on top via
  `createFromTemplate`. Template and inline workload fields are mutually
  exclusive by design; the inline path (image + `--driver-config-json`)
  is the verified equivalent fallback (template-created vs inline sandbox
  produced identical pod spec, resources, PVC mount, effective policy and
  enforcement — only the provenance annotation differs). ADR-006 covers
  composition details; `docs/project/spikes/S6-template-composition.md`
  records the evidence.
- Requires `allow_driver_config = true` on the gateway and admission-labeled
  PVCs. Spike S4 verified both on OpenShift 0.1.3: `allow_driver_config=true`
  with `resource_admission.enabled=true` rejects unlabeled PVCs
  (`external resource not admitted by required labels`) while admitting the
  labeled repos PVC. Fall-back (if a future driver/build drops caller
  mounts): per-sandbox private workspace PVCs with git-provider-based
  repo sync — weaker isolation story, one workspace PVC per sandbox.
  Residual: the `sub_path` variant (ADR-003's per-repo fallback) has not
  been exercised on the cluster yet.
- Per-repo isolation is NOT provided by mounts — it is provided by policy
  (ADR-003).
