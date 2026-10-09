# S6 — Template-vs-inline composition

Status: open · gates: console create-request composition

## Question

Can a create request express template values + caller PVC mounts + policy +
providers without inline flags, given that `--template` cannot combine with
inline `--driver-config-json`?

## Method

- Check the `@nvidia/openshell-sdk` create surface: does it accept template
  + driver config + attachments in one request?
- If not, verify that inlining template values (image, cpu, memory) plus
  driver config in one request behaves identically to create-from-template.

## Success criteria

A written answer: the exact composition shape the console backend will use
(ADR-006 backend-owned composition), recorded here.

## Findings

(to be filled after running)
