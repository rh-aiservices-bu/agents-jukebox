# S5 — OpenShift admission of Agent Sandbox pods

Status: open · gates: everything cluster-side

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

(to be filled after running)
