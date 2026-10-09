# AGENTS.md — agents-jukebox

OpenShift-native web console for launching AI coding harnesses (the ccbox
images) as OpenShell sandboxes, replacing the workstation-only ccbox flow with
a browser UI. Read `docs/architecture.md` before designing anything — it
records every decision and rejected alternative from the founding brainstorm
(2026-10-09). Read `CONTRIBUTING.md` before any repo work — `main` is the
release branch, `dev` is the default integration branch, all development
happens on milestone branches cut from `dev` and lands via PR into `dev`.

## What this project does

- Authenticates the user via OIDC.
- Lists repositories on a shared RWX PVC and clones new ones via a one-shot
  OpenShell sandbox (git provider credentials injected per endpoint).
- Launches any ccbox harness (`ccbox`, `ocbox`, `qcbox`, `cxbox`, `ompbox`)
  as an OpenShell sandbox pinned to one repository.
- Renders the harness terminal (tmux inside the sandbox) in the browser via
  xterm.js.
- Manages sandbox lifecycle (status, logs, stop, delete) and deep-links
  editors (VS Code / Cursor) using OpenShell's SSH editor integration.

## Hard invariants — do not weaken

- Workers are OpenShell sandboxes via its Kubernetes driver. Never
  Apptainer-in-container, never plain pods bypassing OpenShell. No
  nested-container topology.
- Every worker sandbox mounts the repos PVC at `/sandbox/repos` AND carries a
  per-sandbox OpenShell filesystem policy pinning the working repository.
  No launch path may skip the policy.
- The console backend reads a ConfigMap of shared non-secret env vars (TZ,
  proxy, tool defaults) via its own ServiceAccount and injects them into
  every sandbox via `--env` at create time. Secrets never go through env:
  they attach per create via OpenShell providers only. The Kubernetes
  driver does not support caller-selected ConfigMap/Secret volume mounts —
  do not try to add them.
- Central per-harness instruction files (AGENTS.md/CLAUDE.md/...) live on
  the repos PVC at `/sandbox/repos/.config/`, maintained once, wired into
  each repo (mechanism: spike S7). Never redefine them per project.
- Two workers on the same repo are allowed; git worktrees are the intended
  conflict-avoidance mechanism. The console may warn on a second worker for
  a repo that already has one running.
- Harness/LLM credentials never live in the console backend or in sandbox
  environment. They attach per create via OpenShell providers (git,
  inference). The backend holds only its own service credential to the
  gateway.
- The gateway is never exposed unauthenticated: browser sessions
  authenticate via OIDC; the backend authenticates to the gateway with a
  service credential (client-credentials flow).
- One image per harness: harness images come from sandbox templates
  (`quay.io/guimou/<box>:<tag>`), never bundled into a single console image.

## Stack

- Frontend: React + **PatternFly** (not shadcn/ui), xterm.js for terminals.
- Backend: Node/TypeScript, `@nvidia/openshell-sdk` for every gateway call.
- Terminal bridging: the backend proxies
  `openshell sandbox exec --tty -- tmux attach` (interactive exec stream)
  to browser websockets, including resize events.
- Deployment target: OpenShift. OpenShell gateway via Helm
  (`compute_driver = "kubernetes"`, `allow_driver_config = true`), the
  [Agent Sandbox](https://agent-sandbox.sigs.k8s.io) controller installed
  once per cluster. OVN-Kubernetes enforces `NetworkPolicy` — a hard
  OpenShell requirement.

## Repo relationship

`guimou/ccbox` is a separate project and is NOT modified here. This project
consumes its published images. The ccbox k8s/Apptainer mode stays the manual
fallback path; this console is the productized layer on top.

## Verification

Run lint + typecheck + tests before completing work; verify UI changes in
the browser, not by tests alone. Sandbox behavior changes must be exercised
against a real gateway, not mocked only.

## Open questions / spikes

Tracked in `docs/architecture.md` § "Open questions". Do not build the
affected surfaces before the relevant spike lands.
