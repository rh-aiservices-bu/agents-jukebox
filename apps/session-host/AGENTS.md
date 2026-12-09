# Session host — agents-jukebox

## Context

- One process inside the agent sandbox that owns the harness over ACP and
  dials out to the console (`wss://…/agent-channel/<agentId>`). ADR-016;
  #352. It is **not** started in the console image and has no route.
- Node 26 + TypeScript ESM (`module: NodeNext`, `.js` extensions on relative
  imports). Built as one executable: `esbuild` to CommonJS, then
  `node --build-sea` (CI only — the container's Node 22 cannot build it).
- Files: `src/index.ts` (env + entry), `src/host.ts` (wiring, commands,
  permission backstop), `src/acp/client.ts` (stdio JSON-RPC), `src/adapters/`
  (ACP → shared session events; `hermes.ts` (hmbox), `codex.ts` (cxbox),
  `claude.ts` (ccbox), `qwen.ts` (qcbox) and `omp.ts` (ompbox) are the
  harness subclasses and `factory.ts` selects them), `src/channel/client.ts` (ws, hello, ack,
  heartbeat, backoff), `src/journal.ts` (NDJSON journal + command dedupe),
  `src/log.ts`.
- Env comes only from `SESSION_ENV_NAMES` in `@agents-jukebox/shared`:

  | env | meaning |
  |---|---|
  | `JUKEBOX_CHANNEL_URL` | console channel endpoint (host + port from `AUTH_PUBLIC_URL`) |
  | `JUKEBOX_AGENT_ID` | agent uuid; must match the URL path |
  | `JUKEBOX_SESSION_COMMAND` | JSON argv for the harness (`["opencode","acp"]`) |
  | `JUKEBOX_PERMISSION_TIMEOUT_S` | console setting; the host backstop is +30 s |
  | `JUKEBOX_HARNESS` | harness key; selects the ACP adapter (ocbox → OpenCode, hmbox → Hermes, cxbox → Codex, ccbox → Claude Code, qcbox → Qwen Code, ompbox → Oh My Pi); absent on a pre-#378 console = ocbox |
  | `JUKEBOX_JOURNAL_MAX_BYTES` | optional, default 64 MiB |
  | `HOME` | journal root `$HOME/.jukebox/session-host/` |
  | `JUKEBOX_CHANNEL_TOKEN` | `openshell:resolve:env:` placeholder; sent as `Authorization: Bearer`, substituted by the egress proxy (S18). The real secret never reaches the host. |

## Hard rules

- **Invariant 9:** no conversation content in logs, error messages or journal
  metadata. `src/log.ts` has no free-text field; the child's stderr is drained
  and discarded; journal lines carry events (which are the content store) and
  command ids only.
- **Invariant 3/6:** the channel secret exists only in the provider. The host
  reads only the `openshell:resolve:env:` placeholder and sends it as the
  handshake bearer; never log an `authorization` value or any token.
- The journal appends **before** a frame is sent and never drops an unacked
  event — the one exception is a console `revoked` frame (#362): the session
  is terminal (the owner deleted its row, or a connect/replay found it
  gone), so the host drops that session's journal events, forgets its state
  and suppresses later events for that id. The channel stays open; every
  other session is unaffected. A full journal pauses the child's stdout
  instead.
- A `revoked` frame is the only per-session terminal signal; the console also
  sends it proactively when the owner deletes the session, so the host never
  replays a deleted session after a reconnect (no 4413 reconnect loop).
- Commands are at-least-once: the row id is recorded before execution and
  every executed command answers `command_ack`. A replayed id is acked, never
  re-executed.
- `session/load` replay is suppressed: exactly one `lifecycle resumed`, no
  replayed message/tool events.
- The ACP warm session (#506) is in-memory only, one per host incarnation:
  created at the first channel hello, claimed once by the first `session_new`,
  never journaled or emitted, and discarded by `install_skills`, a harness
  exit or `stop()`. A failed warm-up is a code-only `acp_warm_failed` log —
  the first console open retries the normal `session/new`.
- ACP `agent_thought_chunk` is a `message` event with the additive
  `kind: 'thinking'` payload field; it has its own buffer key (so a thought
  and the following answer never merge) and the same 250 ms/payload-bound
  pipeline. Keep the field additive: a console that predates it still
  validates the event as ordinary agent text.

## Build and test

- `pnpm -C apps/session-host typecheck && pnpm -C apps/session-host test`
  (Node ≥26.14 on the host/CI; tests spawn `src/__tests__/fake-acp-agent.mjs`
  and a local `ws` server).
- Image: `.github/workflows/session-host.yml` bundles, builds the SEA, checks
  it, and publishes `quay.io/rh-aiservices-bu/agents-jukebox-images/session-host:<version>-<run>@sha256:<digest>`
  with `/jukebox-session-host` and its `.sha256`. The temporary
  `milestone/m23-*` push trigger exists only during M23.
