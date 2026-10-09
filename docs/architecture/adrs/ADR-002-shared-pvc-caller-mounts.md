# ADR-002 — The n:m model: shared PVC via caller mounts, one template per harness

Status: decided (2026-10-09)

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
  OpenShell runtimes doc (v0.1.3).
- Sandbox templates store image + resources per harness
  (`quay.io/guimou/<box>:<tag>`); upgrades are template updates,
  independent per harness. No bundling, ever (hard invariant).
- RWX is exactly "many pods mount this volume concurrently": `ompbox` on
  repo A and `ccbox` on repo B run concurrently as separate pods on the
  same PVC.

## Consequences

- `--template` cannot combine with inline `--driver-config-json`, so the
  console backend composes the full create request itself (ADR-006 covers
  composition details; spike S6).
- Requires `allow_driver_config = true` on the gateway and admission-labeled
  PVCs (spike S4).
- Per-repo isolation is NOT provided by mounts — it is provided by policy
  (ADR-003).
