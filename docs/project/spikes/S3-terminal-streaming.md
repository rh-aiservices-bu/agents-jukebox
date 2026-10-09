# S3 — Terminal streaming from the SDK

Status: open · gates: ADR-004 (tmux/xterm sessions), console terminal UI

## Question

Is `ExecSandboxInteractive` (PTY, resize, binary streams) usable from
`@nvidia/openshell-sdk` behind a Node websocket bridge to xterm.js?

## Method

- Confirm the SDK exposes the interactive exec stream (PTY resize, binary
  frames).
- Prototype the bridge: SDK stream ⇄ websocket ⇄ xterm.js, including resize
  events.
- Measure latency; observe reconnect behavior (supervisor keepalives,
  60 s peer-byte timeout, 4 MiB pending-stdin limit).

## Success criteria

A working prototype with an interactive shell in a browser tab, resize
working, plus measured latency and reconnect findings recorded here.

## Findings

(to be filled after running)
