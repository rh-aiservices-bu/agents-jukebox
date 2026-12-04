# ADR-004 — Sessions: tmux inside the sandbox, xterm.js in the browser

Status: decided (2026-10-09) · S3 verified go with conditions (2026-10-10)
· amended by #69 (2026-10-22), #70 (2026-10-23), #81 (2026-10-23), #83
(2026-10-26) · and #154 (2026-10-26)

> **Amended by ADR-016 (2026-12-04) — the session layer.** The terminal
> bridge described here stays as it is. Chat-capable agents get a session
> host in the sandbox that owns the harness in structured mode and connects
> out to the console (ADR-016); the tmux session remains the developer view
> and the terminal-only path, and presence from OSC frames remains the
> terminal tier.
>
> **Amended by #81 (2026-10-23) — agent sessions.** For the per-agent
> terminal (`/term/:agentId`), `agentBootstrapRecipe` starts the
> harness named by the agent row, cwd'd into the agent's `HOME`
> (`/sandbox/home`), through the same `HARNESS_CLI`/`HARNESS_CLI_SHIM`
> wrapper as the #69/#70 amendments describe. One harness-specific
> catch, found live in #81 round 3: omp, started with its cwd equal to
> `$HOME`, switches itself to `/tmp` unless given `--allow-home`, so the
> omp shim always passes that flag (tmux's `-c /sandbox/home` itself
> works; see `lessons.md`). The tmux socket/session
> name is the agent's stored `sandboxName`, not a value derived from the
> connecting principal — stable across Stop/Start and recreate (same
> generation bump, same name), so every owner, shared principal and
> admin who attaches shares the exact same session (`tmux attach`,
> `window-size latest`: the pane follows whichever client last
> resized — tmux's documented default policy; the code sets no
> `window-size` option and the behaviour was not observed live). A reconnect (the frontend's backoff retry, or a second tab)
> re-attaches to the live session and xterm.js redraws the current pane
> from tmux's own buffer — there is no separate backend-side replay
> buffer for this path. A bootstrap race (two clients
> attaching at once both see `tmux ls` exit 1 and both run
> `new-session`; the loser fails with "duplicate session") pre-existed
> in the shared socket handler; #81's shared sessions made it likely, and
> #81 added one `tmux ls` re-check after a non-zero recipe exit, rather
> than failing straight to an error. The re-check runs inside the socket
> handler before the attach, i.e. after the WebSocket upgrade; if it
> also fails the client receives an in-band `error` frame with code
> `internal`, and the socket then closes with WebSocket code 1011. The legacy
> name-based path (`/term/<name>`) is unchanged and stays admin-only
> until 8.7 (#83) — this amendment only covers the agent path. Accepted
> edge until 8.7 (D11): the legacy path's bootstrap does not parse
> `agent-<13hex>` as `<harness>-<repo>` (it is not a `<harness>-`
> prefix), so it falls through to a bare login shell instead of the
> harness CLI. An admin who opens an agent's sandbox through
> `/terminal/<name>` *before* any agent-path attach therefore bootstraps
> that bare shell for the session; the agent page's own Terminal tab
> then attaches to it too (same tmux session, same name) and shows the
> shell, not the harness — not a D7 regression, just whichever side
> attached first. Gone with the legacy path in 8.7.
>
> **#83 (2026-10-26).** The legacy name-based path and the D11 edge no
> longer exist: 8.7 removed `/term/<name>`, so only the agent path remains.
>
> **Amended by #154 (2026-10-26) — later windows.** A window or pane
> opened later (`C-b c`, `C-b %`, `C-b "`) is started by the tmux
> server, not by the wrapper shell. Before #154 it had no shim: live on
> an ompbox agent, `type omp` in a `C-b c` window resolved to the
> binary, and a hand-started omp ran without `--allow-home`/`--model`,
> with its cwd in `/tmp`, outside the agent volume (`lessons.md`). The
> bootstrap recipe now sets the per-agent server's `default-command`
> (`set-option -g`, chained ahead of `new-session` in the same tmux
> invocation, so a failed option leaves no session and the attach cannot
> succeed; the recipe's exit status does not show it, see `lessons.md`) to
> `exec bash -c '<shim>exec bash -l'` for each CLI with a shim
> (`harnessNewWindowCommand`). claude and opencode keep tmux's default
> login shell. The value is built only from the same
> compile-time-literal shim (it may not contain a single quote,
> asserted), tmux does not format-expand it, and it carries no env value
> or secret. The first window still runs the explicit wrapper. A later
> window starts in the session's start directory (`/sandbox/home`).
> Scope: tmux runs `default-command` only for a window or pane created
> without a command of its own; `tmux new-window omp`,
> `split-window '<cmd>'` or a harness's own tmux integration runs
> `<default-shell> -c <cmd>` without the shim. The option lives on the
> tmux server, so a session bootstrapped before the change keeps the gap
> until its next Stop/Start.
>
> **Amended by #69 (2026-10-22).** The tmux bootstrap now starts the
> harness CLI for worker sandboxes, through a fixed backend wrapper
> (`apps/backend/src/term/bootstrap.ts`): cwd'd into the repo, and on
> harness exit it drops to a login shell — no auto-restart. On gateway
> 0.1.5, Stop deletes the pod, so a tmux session survives disconnects
> but not Stop/Start; the next attach after Start re-bootstraps a fresh
> harness session (continuity across Stop/Start is deferred to 8.3).
> The attach target is `=<name>:` (exact match, session only) — `-t
> <name>` breaks for a repo name containing `.` (tmux 3.7c parses it as
> a pane reference).
>
> **Amended by #70 (2026-10-23).** Some harness CLIs need flags that env
> alone cannot set (codex `-c model_provider=…`, qwen `--auth-type
> openai`, omp `--model`). The wrapper therefore defines, per CLI, a
> shell function of the same name and `export -f`s it ahead of the
> CLI call (`HARNESS_CLI_SHIM` in `term/bootstrap.ts`). Each shim is a
> **compile-time literal**: its flag values are double-quoted
> references to the inference env (`JUKEBOX_LLM_*` or the harness's
> derived variable), expanded by the sandbox shell at run time, and a
> guard falls back to the bare CLI (`command <cli> "$@"`) when that env
> is absent. The shim and its flag values stay **compile-time literals** —
> no env value is pasted into the script by this module.
> **Amended by #198 (2026-11-26):** the CLI call the wrapper runs is now the
> harness row's *effective argv* — the catalog `defaultCommand` when it
> passes the read-path re-assertion, else the compiled `HARNESS_CLI` word —
> so an administrator-authored value does reach the `bash -lc` script. The
> injection argument survives unchanged: each word must match `/^[a-z]+$/`,
> at most 16 words, each at most 64 characters, re-asserted on read and
> again by the script builder before the words are joined in; a bare
> lowercase word can carry no shell syntax, and the argv is never passed as
> a shell string. The post-exit login shell
> inherits the function, and every window or pane opened later without
> its own command gets it through tmux's `default-command` (#154
> amendment).

## Context

Coding harnesses are terminal applications. The browser needs a way to
render them, with sessions surviving disconnects and sandbox restarts.

## Options considered

1. **tmux inside the sandbox; backend bridges the interactive exec stream
   to xterm.js websockets** (with resize forwarding).
2. **Native OpenShell `connect`** to the main process (1 MiB replay).
3. **ttyd-style direct websocket** to the harness.

## Decision

Option 1 — verified **go** by spike S3 (2026-10-10), with three
conditions. Worker sandboxes run a tmux server (bootstrap: durable
setsid daemonization — see Consequences); the harness runs inside tmux.
The console backend proxies the SDK's interactive exec stream
(`ExecSandboxInteractive` from `@nvidia/openshell-sdk` over gRPC) to
browser websockets (xterm.js), forwarding resize events.
`openshell sandbox exec --tty -- tmux attach` stays the manual CLI
fallback. See
[`../../project/spikes/S3-terminal-streaming.md`](../../project/spikes/S3-terminal-streaming.md).

## Why

- Sessions survive disconnects and gateway-driven sandbox restarts;
  reattach replays the pane — ccbox parity (long-lived tmux sessions).
- Option 2 is less plumbing, but history is bounded (1 MiB replay) and the
  session ties to process lifetime.
- Option 3 bypasses the OpenShell TLS/policy boundary — weakest security,
  rejected.

## Consequences

- **Verified go (spike S3, 2026-10-10):** `ExecSandboxInteractive` (PTY,
  binary stdin/stdout streams) works end-to-end behind a Node websocket
  bridge to xterm.js against the deployed OpenShell 0.1.3 gateway — the
  interactive echo loop and the tmux bootstrap/attach path were
  exercised; **resize propagation and `Ctrl-b` passthrough are wired but
  were not observed to completion** (the force-stop cut the scenario
  pass short) — flagged as an M2 re-run residual in the spike record,
  not claimed as verified. Three conditions ride the GO:
  1. grant `read:packages` and install/verify the actual
     `@nvidia/openshell-sdk` package — the spike validated the confirmed
     surface from the v0.1.3 source against the same protobufs; the
     GitHub Packages token available to it lacked `read:packages`;
  2. the console backend (M2/M5) proxies **gRPC** — gateway 0.1.3
     exposes no Connect-protocol/WebSocket RPC endpoints
     (`enable_websocket_tunnel` serves CLI clients behind an
     authenticating edge, not browser-facing RPC); the browser-facing
     side stays ordinary websockets to xterm.js;
  3. the tmux server bootstrap daemonizes durably (below).
- A tmux server bootstrap is needed inside the sandbox before first
  attach (ccbox images already carry tmux support — verified `tmux
  3.7c`). Spike S3 gotcha: a tmux server started as a child of the exec
  channel dies with it (`[tmux: server] <defunct>` on channel teardown;
  `tmux ls` from a later exec finds no server). Working recipe: durable
  setsid daemonization — start the server detached from the exec session
  (e.g. `setsid tmux -L <socket> -f /dev/null new-session -d -s
  <session>`); the server re-parents to PID 1 in its own session and
  survives exec-channel teardown and later exec sessions (the spike's
  detached server persisted across many later exec sessions and served
  sessions from them). The backend bootstraps through the SDK exec path
  (`execStream`) with this recipe.
- An idle bridged session is subject to the supervisor's SSH relay
  bounds (keepalive probes after 15 s without inbound traffic; close
  after 60 s without peer bytes; 4 MiB pending stdin per exec channel) —
  the M2 bridge must handle idle keepalive traffic and
  reconnect-on-demand; session state itself rides the tmux server (pane
  history replays on attach), not the exec channel.
