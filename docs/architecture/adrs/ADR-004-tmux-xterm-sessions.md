# ADR-004 — Sessions: tmux inside the sandbox, xterm.js in the browser

Status: decided (2026-10-09)

## Context

Coding harnesses are terminal applications. The browser needs a way to
render them, with sessions surviving disconnects and sandbox restarts.

## Options considered

1. **tmux inside the sandbox; backend bridges the interactive exec stream
   to xterm.js websockets** (with resize forwarding).
2. **Native OpenShell `connect`** to the main process (1 MiB replay).
3. **ttyd-style direct websocket** to the harness.

## Decision

Option 1. Worker sandboxes run a tmux server; the harness runs inside
tmux. The console backend proxies
`openshell sandbox exec --tty -- tmux attach` (interactive exec stream) to
browser websockets (xterm.js), forwarding resize events.

## Why

- Sessions survive disconnects and gateway-driven sandbox restarts;
  reattach replays the pane — ccbox parity (long-lived tmux sessions).
- Option 2 is less plumbing, but history is bounded (1 MiB replay) and the
  session ties to process lifetime.
- Option 3 bypasses the OpenShell TLS/policy boundary — weakest security,
  rejected.

## Consequences

- Depends on `ExecSandboxInteractive` (PTY, resize, binary streams) being
  usable from `@nvidia/openshell-sdk` behind a Node websocket bridge
  (spike S3).
- A tmux server bootstrap is needed inside the sandbox before first attach
  (ccbox images already carry tmux support; exact bootstrap under an
  OpenShell sandbox untested).
