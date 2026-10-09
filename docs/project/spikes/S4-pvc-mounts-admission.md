# S4 — Caller PVC mounts + admission labels on OpenShift

Status: open · gates: ADR-002 (shared PVC model), all launch surfaces

## Question

Do caller-selected PVC mounts (`--driver-config-json`, `volumes[]` +
`volume_mounts[]` with `sub_path`) work end-to-end on OpenShift, with the
repos PVC labeled for external resource admission?

## Method

- Label the repos PVC (`openshell.ai/sandbox-attachable=true` + workspace
  label); create a sandbox with the mount; confirm the workspace PVC is
  replaced.
- Run two concurrent workers on one PVC; confirm correct UID (OpenShift SCC
  namespace annotations vs `sandbox_uid`).
- Exercise an RWX backend (CephFS/ODF vs EFS fsGroup caveat from ccbox
  docs: EFS needs uid/gid 1000 access points).

## Success criteria

Two concurrent workers on one labeled PVC, both reading/writing their own
repos, correct file ownership, findings recorded here.

## Findings

(to be filled after running)
