# S3 — Terminal streaming from the SDK

Status: done (2026-10-10) · decision: **go on the SDK path, with three conditions** · gates: ADR-004 (tmux/xterm sessions), console terminal UI (M2)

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

**Date:** 2026-10-10 · **Method:** docs landing of a validated experiment —
the prototype ran against the deployed gateway before this landing; the
spike agent was force-stopped before writing this record, so the findings
below are grounded in its recorded artifacts (bridge code, run logs, the
still-live bridge and sandbox) plus read-only re-verification on the
cluster. Nothing was re-prototyped.

**Environment (S5 release pin):** OpenShell 0.1.3 end to end — gateway
`ghcr.io/nvidia/openshell/gateway:0.1.3` (release `openshell`, reached via
`oc port-forward` at `https://127.0.0.1:18080` with the chart-generated
mTLS client bundle; OIDC deliberately unconfigured per plan D2), SDK
surface validated against the same release's TypeScript source and
protobufs. Sandbox `s3-term` (Ready, default workspace) on image
`quay.io/guimou/ccbox:2.1.289` — the ccbox family was chosen because
ADR-004 needs tmux and the image carries it (`tmux 3.7c`, `setsid`
present; verified live). Pre-auth boundary held (plan D5): the bridge
listened on `127.0.0.1:8079` only — no route, no cluster exposure — and
the gateway was reached solely by the bridge process.

### 1. API surface — confirmed from the v0.1.3 source

- `client.sandbox.execInteractive(name, command, options)` returns an
  `ExecInteractiveSessionControl` (extends `ExecInteractiveSession`):
  `write(Buffer)` for raw stdin, `resize(cols, rows)` for PTY resize,
  `output` — an async iterator of raw stdout/stderr chunks ending in an
  in-band terminal `{ type: 'exit', exitCode }` event, `closeInput()`
  (compatibility alias `close()`) and `cancel()` (both idempotent), plus
  `done` (resolves only after an exit event and successful RPC
  completion) and `exitCode` on the control object.
- `execStream` — the non-interactive sibling, yielding stdout/stderr
  chunks as they arrive plus the same in-band exit event; used for the
  one-shot tmux bootstrap.
- The RPC starts on session creation; a background receiver buffers up
  to 1 MiB of output in 64 KiB chunks (`ExecOutputQueue`: 16 × 64 KiB)
  and backpressures if the caller stops draining. The helper ships raw
  bytes only — raw mode, signal forwarding, and SIGWINCH are the
  caller's job; input closure is not a Ctrl-D keystroke.

### 2. Prototype — xterm bridge working

Throwaway Node bridge (`/tmp/s3probe/bridge/`, outside the repo — never
merged; container-ephemeral, so treat as lost on container recycle):
gRPC
transport (HTTP/2 + the chart mTLS bundle) → `execInteractive(grpc,
's3-term', ['bash','-l'], { tty: true })` ⇄ `ws` server ⇄ xterm.js +
fit addon served by the same process. Wiring: xterm `onData` →
`session.write`; xterm resize → `session.resize` (the SIGWINCH
equivalent); `session.output` → websocket binary frames → `term.write`;
websocket close → `closeInput()`. The interactive echo loop worked
end-to-end (typing echoed through browser → ws → gRPC → PTY → back), and
`execStream` bootstrapped and verified tmux sessions (`tmux new-session
-d`, `tmux ls`). An in-page latency probe (keystroke timestamp at
`onData`, echo-match on arrival) and a reconnect scenario (drop the ws,
reattach, observe the pane replay) are implemented in the prototype.
Resize propagation and `Ctrl-b` passthrough are wired (§2 wiring above;
the tmux test ships a `0x02` prefix probe) but were **not observed to
completion** — see the residual in §6.

### 3. npm package blocker — condition 1

`@nvidia/openshell-sdk` could not be installed: the available GitHub
Packages token lacks `read:packages` (install fails against
`npm.pkg.github.com`). The prototype therefore ported the confirmed SDK
surface (§1) against the same v0.1.3 protobufs — behavior-equivalent for
the transport, but the published package itself is unverified.
**Condition 1 on the GO:** grant `read:packages`, `npm install
@nvidia/openshell-sdk`, and re-point the M2 bridge import at the real
package before the terminal UI builds on it.

### 4. Transport — condition 2 (console backend, M2/M5)

Gateway 0.1.3 speaks gRPC only: the service protobuf defines gRPC
services (`ExecSandboxInteractive` is bearer-auth `sandbox:write`; the
supervisor's `ConnectSupervisor`/`RelayStream` ride the same
TCP+TLS+HTTP/2 connection), the SDK transport layer builds a gRPC
transport (`createGrpcTransport`), and the gateway configuration
reference exposes no Connect-protocol/WebSocket RPC endpoints —
`enable_websocket_tunnel` (default `false`) serves CLI clients behind an
authenticating edge proxy, not browser-facing RPC. **Condition 2 on the
GO:** the console backend proxies gRPC (HTTP/2) — no
Connect-over-HTTP/1.1 or WebSocket RPC endpoint exists to target. The
browser-facing side stays ordinary websockets from the bridge to
xterm.js.

### 5. tmux bootstrap gotcha + working recipe — condition 3

A tmux server started as a child of the exec channel dies with it — the
server is torn down when the exec channel closes (re-verified read-only
at landing: a leftover `[tmux: server] <defunct>` immediately after
channel teardown; `tmux ls` from a later exec finds no server). The
observation comes from the prior agent's run, whose final message was
not preserved in the run artifacts; the mechanism is corroborated at
landing either way. **Working recipe — durable setsid daemonization:** start the
server detached from the exec session, e.g. `setsid tmux -L <socket> -f
/dev/null new-session -d -s <session>`; the server re-parents to PID 1
in its own session and survives exec-channel teardown and later exec
sessions (the spike's detached server persisted across many later exec
sessions over ~11 minutes and created/listed sessions from them).
The backend bootstraps tmux through the SDK exec path (`execStream`)
with this recipe before the first attach; ADR-004's consequence is
amended accordingly. Daemonization, not the RPC choice, is what makes
the server durable.

### 6. Latency + reconnect — as recorded; residuals

- The interactive keystroke→echo loop through the full chain (browser →
  websocket → gRPC exec stream → PTY → back) was verified working by the
  spike agent; the prototype ships the measurement method (browser
  `performance.now()` at `onData`, echo-match on arrival; median/p95
  over a sample) and a disconnect→reattach scenario (drop the
  websocket, reattach, observe the pane replay).
- The supervisor-side bounds governing a bridged session are documented
  for v0.1.3 (OpenShell sandboxes overview): SSH keepalive probes after
  15 s without inbound traffic, connection close after 60 s without
  peer bytes, 4 MiB pending stdin per exec channel (overflow fails the
  exec with exit code 74). The relay open/close lifecycle in the
  supervisor log during the run matches short one-shot exec channels;
  the 4 MiB and idle-timeout bounds were confirmed against the docs, not
  driven to the limit. Reconnect resilience rides the tmux server (pane
  history replies on attach), not the exec channel — OpenShell's 1 MiB
  replay bound applies to the `sandbox connect` main-process path.
- **Residual (flagged):** the spec's scenario-specific checks were cut
  short when the spike agent was force-stopped and are **not recorded as
  observed** — the numeric latency sample (median/p95), the deliberate
  mid-session disconnect→reattach exercise, and the resize-propagation
  check (`stty size`/`tput cols` reflecting the new browser geometry; a
  TUI rendering after resize) plus the `Ctrl-b` passthrough check. No
  latency figure is recorded rather than an invented one. The prototype
  ships the methods for all of them; run the measurement pass (no
  re-prototyping) at the start of M2 and record the observations before
  the terminal UI builds on them.

**Decision: GO on the SDK path, with three conditions** — (1) grant
`read:packages` and install/verify the actual `@nvidia/openshell-sdk`
package; (2) the console backend proxies gRPC (no Connect/WebSocket RPC
endpoints on gateway 0.1.3); (3) ADR-004's bootstrap consequence is
amended to durable setsid daemonization of the tmux server. The
CLI-subprocess fallback (`openshell sandbox exec --tty` per connection)
is not needed; it stays documented as the manual fallback only.

**Fixtures:** sandbox `s3-term` (cluster fixture, persists) and the
running bridge (`/tmp/s3probe/bridge/` — container-ephemeral, likely
already lost on container recycle) are left in place for the M2
terminal-bridge work; delete the sandbox at M2 start or on re-run; if
the bridge survives, delete it too. Gateway/auth state unchanged
(pre-auth per plan D2); admission settings untouched.
