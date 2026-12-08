# ADR-016 — Session layer: a session host in the sandbox, dial-out over a WebSocket, SSE to the browser

Status: decided (2026-12-04, M22) · implements #349 · builds on ADR-004
(terminal bridge), ADR-011 (authorization) and ADR-012 (credential relay) ·
evidence: spike S18 (#345) and spike S19 (#346)

## Context

Phase 5 makes chat the default interface, and the harness must keep working
when nobody is attached: a turn started in the browser has to finish after the
tab closes, and a stopped agent has to resume its history. The terminal model
(ADR-004) cannot carry that: the backend holds one exec stream per attached
client, so the conversation's owner is the socket, not the agent.

The [target architecture](../../architecture/target-architecture.md) asks for a
process in the sandbox that owns the harness in structured mode and talks to
the console, with the console and the browser speaking an internal event model
rather than a harness protocol. Two
spikes were run before writing this record: S18 (session channel transport,
`docs/project/spikes/S18-session-channel.md`) and S19 (ACP through a prototype
host, `docs/project/spikes/S19-acp-session-host.md`). Every decision below
cites one of them, a `docs/project/lessons.md` line, or a dated owner decision
in `docs/project/plans/phase-5.md` § Decisions.

## Options

1. **Backend holds one harness stream per conversation (the terminal model
   extended).** Rejected: the exec stream round-trips small frames at ~58 ms
   median and is scoped to one exec session (S18 (d)); the conversation would
   die with the console pod, a replica change or the last socket, and the
   backend would carry model/tool traffic it must never parse or store.
2. **Dial-out WebSocket from a session host in the sandbox (chosen).**
   S18 (a)/(b) passed: the supervisor forwards a `wss://` upgrade to an
   edge-TLS Route, and a provider substitutes the bearer credential in the
   handshake. The host can reconnect and replay.
3. **Frames over the exec stream only.** Kept as the fallback for control
   frames and bootstrap, not for the channel: ~58 ms per frame and the
   exec-session lifetime make it unusable for streaming (S18 (d)).
4. **A ticketed WebSocket for the browser instead of SSE.** Kept as the
   noted fallback (owner decision D7, 2026-12-03); SSE is simpler. The dev
   Route's 130 s timeout is measured on the Route (S18); the SSE stream itself
   was not spiked, so the 15 s heartbeat is the design margin.

## Decision

1. **Session host.** A process inside the sandbox owns the harness in
   structured mode (ACP for OpenCode, S19), translates its messages into the
   internal event model, journals unacknowledged events under the agent home
   and reconnects. It is not the backend: the backend must not hold a stream
   per conversation (Option 1) and never speaks a harness protocol. It stores
   the host's events in the session tables (invariant 9 permits that) and never
   logs or forwards their content.
2. **Transport: dial-out.** The session host dials the console's Route over
   `wss://` and keeps one channel per agent. The edge-TLS certificate is
   public (S18 (a): Google Trust Services), which the egress proxy trusts; an
   internal certificate authority is a documented limitation. S18 (a)
   measured both shapes: a 60-minute hold with a 20 s ping stayed open (still
   open at 62 min 41 s, when the sandbox was stopped for the S19 row), and a
   35-minute hold with no traffic at all stayed open until its own client
   timer. The exec stream is used only for small control frames and to
   start/inspect the host (S18 (d)), never for bulk data (#36).
3. **Channel credential.** One per-agent secret, relayed once into an
   OpenShell provider: `auth_style: bearer`, `header_name: authorization`,
   endpoint = console Route host, port 443, path = the channel path,
   `protocol: websocket`, `binaries` = the session-host executable. The
   sandbox environment holds only the `openshell:resolve:env:` placeholder;
   the console stores a SHA-256 of the secret (migration `021`), rotates it on
   recreate and releases it on delete with the other relay providers.
   **Two constraints from S18 (c) and the attach probe:** substitution is
   scoped to the endpoint (host + path), **not** to `binaries` — another
   binary allowed to the same host by any other rule receives the secret — so
   the channel host and path must be unreachable through **every** rule
   source: user `allowedHosts`, approved and advisor draft chunks,
   shared-provider hosts, and the default `['*']` ceiling (which grants
   nothing specific and protects nothing). 23.4 adds the channel as a
   platform rule for the session-host binary only **and** refuses any of
   those inputs when it names the channel host. And a provider attach or
   policy change cuts established connections about 10 s later, so the host
   must reconnect.
4. **Event model.** Seven kinds — message, tool activity, permission, status,
   file, usage, lifecycle — as in the target architecture. The API and the UI
   never speak ACP; S19's mapping table is the adapter's contract. Status is
   synthesised by the host (OpenCode emits no status event); usage arrives on
   the prompt response; permissions are the harness's `once`/`always`/`reject`
   options, with the host owning session scope and the timeout.
5. **Client stream.** Server-sent events from server to browser and ordinary
   POST from browser to server, under the normal authentication gate (owner
   decision D7, 2026-12-03). A comment heartbeat about every 15 s, resume by
   event sequence number, one thin delivery layer. The dev console Route
   carries `haproxy.router.openshift.io/timeout: 130s` (S18) — measured on
   the Route, while the SSE stream itself was not spiked (D7 decided it
   without one); 15 s is the design margin, not a measured limit. A ticketed
   WebSocket on the `/term` pattern is the fallback if SSE problems appear; it
   is not built now.
6. **Language and packaging.** TypeScript workspace `apps/session-host`,
   sharing the event types of `packages/shared` (D2, 2026-12-03), built as one
   executable. S19's recipe is TypeScript bundled to CommonJS by esbuild, then
   embedded with **Node 26's `--build-sea`**: a 152,862,304-byte binary (145.78 MiB, ~10 KiB over the Node
   binary); direct TypeScript or ESM SEA entries fail because the embedded
   entry runs as CommonJS.
7. **Start-up.** The host is started by the harness image's own entrypoint
   where the image is ours (23.7), so its lifetime is the sandbox's, not an
   exec session's. M23's 23.4 starts it with one detached, idempotent exec
   (the plan's wording); images that do not start it themselves use that path.
   S18 (d) showed that a bare `setsid nohup` from a one-shot exec is not a
   stable home (one client died with its socket); a tmux-style supervisor is.
   When 23.7 lands the ocbox image, the entrypoint owns the start and the exec
   path stays only for older images. The host is idempotent: a second start detects
   the running host and exits.
8. **Distribution.** CI builds the executable on Node 26 and publishes it with
   its SHA-256 with each stable step; the harness-image pipeline (23.9, 23.7)
   bakes it in and verifies the checksum at build time. A release asset or an
   OCI artifact both satisfy this; the ADR does not choose the registry.
9. **Versioning.** The channel hello carries a protocol version; a session
   host older than the console's minimum is refused with a named error and
   the agent's chat shows an upgrade state. The console never guesses.
   Evidence: S19's `initialize` exchange carried `protocolVersion: 1` and no
   other version was seen on the wire; the minimum-per-release rule is this
   record's, needed because S19 also showed no negotiation beyond the field.
10. **Relation to ADR-004 and presence.** The terminal bridge stays exactly as
    it is; this ADR complements it and does not supersede it. For chat-capable
    agents, presence comes from session events and outranks the OSC and
    manifest tiers; the OSC presence collector stays for terminal-only
    sessions. Evidence: ADR-004 (the terminal bridge and its OSC presence),
    the target architecture § presence, and S19's finding that the harness
    emits no status event — the host synthesises status, so it is the only
    source a chat agent's presence can use.

## Invariants

- **Invariant 3 (no credentials at rest in the console):** the channel secret
  exists only in the OpenShell provider and as a SHA-256 in the database; the
  sandbox holds a placeholder; no token, message or tool output is logged.
- **Invariant 4 (nothing unauthenticated):** the channel is a new `/term`-class
  upgrade on the console's own raw `upgrade` listener (`upgrade.ts`), not at
  the gateway; the per-agent channel credential is verified there before a
  frame is read, and the gateway mediates only sandbox lifecycle. The SSE
  route requires the console session and carries the normal authorization
  matrix.
- **Invariant 6 (no secrets in sandbox specs):** the channel credential is
  relayed through a provider, never placed in the create spec or an env value.
- **Invariant 9 (accepted 2026-12-03):** no conversation content — message
  text, tool inputs/outputs, file names/content, first-task text — appears in
  a log line, an audit line or the database outside the session event tables.
  Ids, event types, sizes, sequence numbers and the audit actor are allowed.

## Consequences

- M23 implements one channel per agent, one session host per sandbox, and the
  SSE stream; the backend becomes an event store and a relay, not a harness
  client.
- Chat history is replayable from PostgreSQL; a reconnect resumes from the
  last acknowledged sequence; a host restart loses an in-flight turn but
  reloads completed history (`session/load`, S19).
- The channel's security depends on the endpoint being exclusive: 23.3/23.4
  must add the console host as a platform rule for the host binary only, and
  the composer must reject any user rule that names it.
- Provider and policy changes interrupt the channel; the reconnect/journal
  path is load-bearing, not an optimisation.
- The session host adds ~146 MiB to every harness image that carries it
  (S19); M23's image work accounts for it.

## Residual risks

- **The channel secret has no expiry of its own.** It is rotated on recreate
  and released on delete; 23.3 should add a rotation/TTL policy rather than
  rely on the agent's lifetime.
- **Reconnect replay is at-least-once.** The journal plus the resume cursor
  can resend an event; 23.2/23.5 must make delivery idempotent by event id.
- **Path scoping is a host-side boundary, not a sandbox one.** The session
  host runs as the sandbox's own uid, so another process in the sandbox can
  read its files or signal it; the protection is that the *credential* is
  substituted only on the channel endpoint, not that the host is isolated.
- **Protocol downgrade.** The hello version check refuses an old host by
  name; there is no negotiated downgrade, and the console must keep a minimum
  version per release.

## Amendment (2026-12-06, #373 — supervised start)

§7's image-entrypoint start remains unimplemented (audit 2026-12-06: the
ocbox image has no CMD/entrypoint for the host). The console's fixed literal
is the only start path and is owned by the reconciler (ADR-018): the
create/recreate step records the sandbox's composition in the durable
`agent_runtime.chat_composed` marker (`true` = chat env composed, `false` =
terminal-only or unknown) beside the resettable supervision phase
(`channel_state`), and supervision decides from that record, never from the
live catalog row — a catalog edit applies to the next create/recreate. The
step brackets its gateway create with a fail-closed pre-create marker and
the accepted record (written in the same statement as that create's runtime
status), so a replacement whose record did not commit can only under-claim
chat and is never exec'd. Only a create ACCEPTED for the sandbox the name
now resolves to records a composition: a replayed success naming a
different sandbox id, or a fresh-id retry that collides with a sandbox this
operation did not create, leaves the fail-closed marker
(non-chat/unsupervised) for the next create/recreate to recompute. The
lifecycle intents reset the phase only, never the composition, so a Start
on an existing chat sandbox keeps supervision armed. Every absence on a
composed sandbox — a fresh create/recreate, an
intent reset or a dropped channel — first spends a 20 s grace, then one
idempotent `has-session || new-session` exec runs; a connected channel is
proof and executes nothing, and the pre-exec check is re-sampled after the
lease renewal so a hello landing during that await suppresses the exec and
the same check compares the intent marker and phase, so a same-state Start
that commits during that renewal is requeued for its fresh grace instead of
exec'ing. A row without a recorded chat composition (a restore, a refused
create, or a seeded legacy row whose catalog declaration is missing,
disabled or terminal-only) is never exec'd — fail-closed. A seeded legacy
row's composition is derived once from the catalog declaration at upgrade
time; later edits apply only to the next create/recreate. The shared
8-attempt budget names `session_channel_unavailable` at its bound; there is
no readiness poll inside the step (the loop's observation is the readiness
signal), and the create/start/recreate paths never exec the host.

## Amendment (2026-12-06, M33 — the command set and the skill gate)

The command set is the typed `SessionCommand` union — `prompt`,
`session_new`, `session_load`, `cancel` and `permission_decision`
(`packages/shared/src/sessions.ts`); anything else is refused by name.
With offering skills present, `canExecute` is false from hello until every
recorded skill confirms for the current generation, so `prompt` and
`session_new` queue in the outbox (202, undelivered) and flush only after
confirmation; `cancel`/`permission_decision` are accepted and act on the
current session. Install
traffic — `install_skills`, its chunk frames and the `skill_installed`
ACKs (`<uuid>:<sequence>`) — is channel-internal: it never enters the
session outbox, never becomes an event and never reaches a sandbox log.
Channel protocol version 2 adds the install frames; a v1 host is refused
at hello with `skill_install_unsupported` for a skills agent and still
accepted for a no-skill agent. The first task is delivered as an ordinary
`prompt` after the same confirmation (ADR-017 § 7), never as a new
command.

## Amendment (2026-12-08, #505 — the image owns the start; §7 implemented)

§7's image-entrypoint start is implemented through the platform's actual
hook: `SandboxSpec.command`, the canonical main process the sandbox
supervisor launches once (the pod's PID 1 stays OpenShell's runtime, so an
image `ENTRYPOINT`/`CMD` could never own it). For a chat-composed sandbox
the create/recreate spec now carries the frozen argv
`['/bin/sh', '-c', SESSION_HOST_MAIN_SCRIPT]`, whose script runs
`/usr/local/bin/jukebox-session-host-main` — a shared file
(`images/session-host-main`) installed by ocbox and hmbox as contract entry
16. The wrapper starts the same `jukebox-session-host` tmux host (same
socket, session and log path) as the supervision literal, so whichever runs
first, the other's `has-session` is a no-op, and then holds the sandbox
(`exec sleep`). It is fail-open: a broken start never exits the main
process, so it surfaces through the reconciler's `session_channel_unavailable`
bound instead of completing the sandbox. The `sh -c` form is the guard: an
image that predates the wrapper (or a swapped third-party image) holds the
sandbox instead of failing provisioning, and the reconciler's existing
idempotent exec is the fallback — so new console + old image is slower, not
broken. Terminal-only sandboxes keep `command: []` and pay nothing.
`restartPolicy` stays `NEVER` (ADR-018): a host crash is healed by the
reconciler's ensure, never by the gateway replacing the sandbox runtime.

The console records what the CREATE composed in the durable
`agent_runtime.host_start` (`'image'` = the image wrapper is the composed
main process, `'exec'` = the pre-#505 empty command; migration 044, written
only by the accepted composition record and the fail-closed pre-create
marker, never by an intent/claim/finish/seed/restore). Supervision reads it
at claim time: a FRESH absence (an exact NULL phase: a fresh composition or
an intent reset) on an `'image'` row spends a 5 s settle, then one
idempotent ensure as the fallback; everything else is unchanged — a dropped
channel (`'connected'`), an unknown phase word and every `'exec'` row keep
the 20 s grace. The spec is immutable per sandbox and re-executed on wake,
so a sandbox created by the pre-#505 console keeps `command: []` and the
`'exec'` marker (grace + exec, unchanged) until an owner recreate composes
the replacement. No env knob and no chart value: the settle is a compiled
constant beside the grace.

## Amendment (2026-12-08, #506 — the warm ACP session at hello)

S23 measured 7.033 s from the console's session row to the host's
`lifecycle started` on ocbox — the harness spawn, ACP `initialize` and
`session/new`. The host now moves that cost to its channel hello: the first
`onReady` of an incarnation opens **one** empty ACP session (`initialize` +
`session/new` with the console path's exact parameters) and the console's
first `session_new` adopts it instead of paying a second round trip. The
adoption is host-internal and needs no new frame, feature or protocol
version: the console still sends the ordinary `session_new`, and the
ordinary `lifecycle started` event — journaled and sent exactly as today —
is what binds the console row to the harness session id (`bindHarnessSession`
is first-wins). A resumed session loads the stored id and leaves the warm
untouched for the next fresh session; `bindHarness` drops the slot when any
binding names the warm id, so two console sessions can never share one
harness session.

Bounds. The warm is an optimisation, never a precondition: one attempt per
host incarnation (`warmAttempted`; a reconnect is not evidence the harness
can start), one synchronous claim (two concurrent first opens have exactly
one winner; the loser issues a normal `session/new`), and an in-flight
warm-up is awaited, never duplicated. A failed `initialize` or `session/new`
emits no event, writes no journal line and creates no outbox row — one
code-only `acp_warm_failed` log, and the console's open falls through to its
ordinary `session/new` (that is the retry). A harness exit clears the slot
(`onAcpExit`); a claim additionally requires the creating client and a
running child, so a stale id is never adopted. `warm` is in memory only and
is cleared by the claim, the skill discard, a harness exit and `stop()`.

Skills. Before this change the harness process could only start after the
console's skill gate put every skill file on disk. A warm at hello would
break that order for a first-generation skills agent, so an `install_skills`
command received while the warm slot is unclaimed discards it
(`acp_warm_cancelled`) and stops its client when no console session is bound;
the first real session then starts a fresh harness exactly as before. The
discard spends the incarnation's one attempt, so later sessions in that
incarnation reuse the running harness (no second `initialize`) and the next
incarnation — with no installs to deliver — warms normally.

Accepted cost: one empty harness session per incarnation when the warm is
never adopted (no chat, a resume wins and no new session follows, or the
skill discard). It carries no content, no console row and no event, and ACP
v1 has no delete request to reap it; the idle sweep and presence are
untouched because the warm writes no activity. The `started` event for an
adopted session is indistinguishable from a cold one by design; no console,
protocol, migration or chart value changes.
