# S2 — Filesystem policy viability (load-bearing)

Status: open · gates: ADR-003 (repo isolation), all worker-sandbox surfaces

## Question

Can a per-sandbox OpenShell filesystem policy realistically pin one
repository under `/sandbox/repos` (a shared RWX PVC mounted read-write into
every sandbox) while leaving tmux/harness state writable?

## What it gates

This is the load-bearing assumption of the project: if no, ADR-003 falls
back to per-repo subPath mounts and clone-via-UI-only.

## Method

- Read the OpenShell policy docs (filesystem rules, per-endpoint policy,
  prover/advisor).
- Build a sandbox against a labeled PVC with a policy restricting to
  `/sandbox/repos/<name>`.
- Confirm the prover/advisor accept the shape; confirm writes outside the
  pinned repo are denied; confirm harness state dirs are writable.

## Success criteria

A policy file that (a) denies reads outside the pinned repo, (b) allows
writes to the pinned repo and harness state, (c) passes the prover, plus
findings recorded here and a go/fall-back decision on ADR-003.

## Findings

(to be filled after running)
