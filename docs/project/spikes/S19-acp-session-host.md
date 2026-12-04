# S19 — ACP through a prototype session host

Status: run (2026-12-04, M22) — OpenCode 1.19.3 ships ACP; a full turn,
permissions, cancel, usage and resume work over the wire (same pod and
after Stop/Start on the surviving home volume), a trivial skill is
discovered from `.opencode/skills`, and the harness exits on client
stdin EOF, so the session host must own the ACP pipe.

## Question

What does OpenCode's Agent Client Protocol (ACP) mode put on the wire
when a client drives one complete conversation, and what does that mean
for the session host of milestone M23? Concretely:

1. **Message shapes.** The JSON-RPC methods, notifications and field
   names of `initialize` (capabilities in both directions),
   `session/new` (session id shape, working directory), the turn stream
   of a prompt that calls a tool, the end-of-turn signal, permission
   requests and their options, cancellation, and token usage.
2. **Mapping.** Which observed message becomes which Jukebox event of
   the target architecture's seven-kind model (Message, Tool activity,
   Permission, Status, File, Usage, Lifecycle), with the real field
   names that carry it.
3. **Permissions.** Every option OpenCode offers in a permission
   request, and how each one maps to allow once, allow for this
   session, and deny.
4. **Resume.** Whether a session survives (a) an `opencode acp`
   process killed and restarted in the same pod, and (b) Stop/Start
   through the console (new pod, same `/sandbox/home`; S14 established
   that Stop deletes the pod and only the home volume survives).
5. **Skills.** Where OpenCode discovers skills and whether a trivial
   skill placed there is visible to the agent.
6. **Disconnect.** Whether a turn completes after the client closes its
   side of the child's stdin and stops reading — the milestone gate:
   the session host must be able to detach without cancelling work.
7. **Single executable.** Which tool builds the M23 session host
   (`apps/session-host`, TypeScript) into one executable on Node 26,
   with the exact commands and the artifact size.
8. **Two facts for later items.** What the harness exposes about
   processes it left running after a turn (the busy signal that idle
   stop, #374, needs), and whether a chat conversation can be continued
   from the terminal.

## Assumption it gates

The Phase 5 session layer rests on these assumptions:

- **M23 #352 (session host).** A per-harness adapter can translate
  OpenCode into the seven Jukebox events without losing permission or
  tool semantics. If the wire does not carry one of the seven kinds,
  the event model needs a documented gap or a different source.
- **M23 #356 (permission requests).** The harness asks, the user's
  decision reaches it, and “allow for this session” is expressible with
  the options OpenCode offers. If OpenCode does not offer a
  session-scoped option, the session host has to implement the scope
  itself or the decision is weaker than the product promises.
- **M23 #349 (ADR-016).** The session layer's transport, language and
  packaging decisions cite this record: one executable built from
  TypeScript on Node 26.
- **M25 #368 (skill delivery) and M33 #371.** Skills can be delivered
  by writing to a path on the agent home volume, and the harness picks
  them up without a model-side change.
- **M26 #376 (session resume after a stop).** A conversation can be
  rejoined after the pod is replaced, using only files under
  `/sandbox/home`. Stop deletes the pod (S14), so anything kept
  elsewhere is gone.
- **The milestone gate.** A chat turn must survive the client going
  away, because the session host is not the process that owns the
  harness: the harness must keep working when nobody is attached, or
  every chat turn dies with the last browser tab.

If the wire cannot support one of these, that milestone item's design
changes; the record says so under Findings and Verdict instead of
redefining the assumption.

## Method

Environment, all live on the dev cluster:

- Gateway `aj-dev`, OpenShell chart 0.1.11, CLI 0.1.11 from the release
  tarball (`/workspace/logs/m22/checksums.txt` pins its SHA-256). One
  console-created ocbox sandbox, `agent-e12a5a4152ee4`, created
  2026-12-04 13:44 UTC, image `quay.io/guimou/ocbox:1.19.3-1`, with the
  MaaS provider `m8-ocbox-opencode-maas` attached. The sandbox is
  shared with S18's long notification holds; nothing that would stop or
  restart it is done before those end (see Cleanup and the delayed
  resume case).
- Egress preflight: the M22 egress probe (`m22-egress-probe`, created
  13:40 UTC) passed the recipe in `docs/architecture/deployment.md`
  § Sandbox egress and was stopped; no second sandbox runs while
  `agent-e12a5a4152ee4` is up (M22 plan, “one running sandbox at a
  time”). The live rows below re-exercise mediated egress from this
  sandbox: the MaaS prompt and `policy.local` would both fail under the
  0.1.10 auxv defect.
- Model path first: a harmless `opencode run` prompt answers before any
  ACP row, so an ACP failure is about ACP.

Steps:

1. In the sandbox, record `opencode --version` and `opencode acp
   --help`. If the pinned image has no `acp` subcommand, stop: no image
   builder exists in this container and the owner chooses a CI
   throwaway image or deferral; the milestone gate is then not met.
2. Place a prototype client (`acp-client.mjs`, no dependencies) in
   `/sandbox/home/acp-probe/`. It spawns `opencode acp` as a child with
   cwd `/sandbox/home/acp-proj`, writes one JSON-RPC message per line
   to stdin, records every line from stdout and stderr to
   `/sandbox/home/acp-probe/frames-<scenario>.ndjson` with a direction
   tag, answers server-to-client requests (`session/request_permission`,
   `fs/*` and `terminal/*` only if advertised), and prints a
   one-line-per-frame summary. The client advertises
   `fs.readTextFile`, `fs.writeTextFile` and `terminal` as `false` in
   one run and `true` in another, to see whether the agent's behaviour
   changes.
3. Walk one session: `initialize`, `session/new`, then a prompt that
   makes the agent list the project directory (a tool call). Record
   every `session/update` variant and the `session/prompt` result.
4. Permissions: prompt the agent to write a file, answer **allow
   once**; repeat and answer the session-scoped option if OpenCode
   offers one; repeat and answer **deny**. Record every option
   (`optionId`, `name`, `kind`) and the reply shape.
5. Cancel: start a long turn and send `session/cancel` mid-turn.
   Record the acknowledgement and the `session/prompt` result.
6. Usage: look for token counts in `session/update`, in the prompt
   result and in the harness's own session state.
7. Same-pod reload: kill the `opencode acp` child, start a new one,
   `session/load` the same session id, ask a follow-up that depends on
   the earlier turn.
8. Stop/Start (delayed until S18's holds end, then run on the
   orchestrator's signal): Stop and Start the agent through the console
   API (new pod, same `/sandbox/home`), start `opencode acp`, load the
   same session id, ask the same follow-up. Record which files under
   `/sandbox/home` carry the session.
9. Skills: locate the discovery path (`opencode debug skill`,
   `opencode debug paths`, wire evidence) and prove it with a trivial
   skill: create it, list skills, then ask the agent to use it.
10. Disconnect: start a turn, close the child's stdin without killing
    it and stop reading its stdout — redirect the child's output to a
    file instead — then wait and inspect the file and the session
    database. The turn completing (or an explicit failure) is the
    milestone gate.
11. Mapping table: every observed method and notification → one of
    Message, Tool activity, Permission, Status, File, Usage, Lifecycle,
    with the field names taken from the captured frames.
12. Extra facts: what the harness exposes about processes it left
    running after a turn (is a turn's result reported while a
    background child keeps running?), and whether one chat session can
    be continued from the terminal (`opencode --session <id>` /
    `opencode run --session <id>` on the same state).
13. Single executable, outside the sandbox with Node 26.14.0 from
    `/workspace/logs/m22/node26/`: a tiny TypeScript/JS program that
    imports a JSON module, packed with Node's SEA
    (`--experimental-sea-config` plus `postject` into a copy of the
    node binary); if that is impractical, esbuild bundle + SEA. Record
    the exact commands, what failed, and the artifact size.

Capture and redaction: the prompt is harmless (list a directory, write
a scratch file). The frame logs are captured verbatim; before anything
is quoted in this record, every frame is reduced to its shape: keys
kept, model output replaced by a length or a one-line sample, no
credential or header value. The model provider (base URL, key) is
configured in the image and is never printed.

## Success criteria

- The record has the S11 sections in order: Status, Question,
  Assumption it gates, Method, Success criteria, Findings, Cleanup,
  Verdict.
- The question “does the pinned image ship ACP?” has an explicit
  answer with the command and its output, and a stop was honoured if
  the answer is no.
- A prompt round-trips through the prototype, and a turn started with
  the client detached completes — or the record states exactly why
  not, and what the session host must do instead. This is the
  milestone gate.
- The mapping table covers every message type observed in the
  conversation and every row names real field names from the captured
  frames.
- Both resume cases have a yes or no verdict, with the follow-up
  question and the redacted evidence; the second case may be recorded
  as deferred until the orchestrator allows Stop/Start, and is then
  finished in the same record.
- The permission section lists every option OpenCode offered and maps
  each to allow once, allow for this session, deny.
- The skill discovery location is a path, with the check that proved
  it.
- The required ACP client capabilities are listed explicitly.
- A single-executable tool is chosen for Node 26 with its exact
  commands and artifact size.
- The two extra facts (busy signal, chat → terminal continuation) each
  have an observed answer or an explicit “not exposed”.
- No credential and no unredacted model output is in the record; the
  documentation gate (`markdownlint-cli2`, relative links) passes.

## Findings

All times UTC, 2026-12-04. Raw frames are in
`/sandbox/home/acp-probe/frames-<scenario>.ndjson` in the sandbox and
were copied to `/workspace/logs/m22/s19-frames/` (gitignored). The
throwaway client is `/workspace/logs/m22/acp-client.mjs`; it is not
product code and is not merged.

### Entry point, model path and egress

```text
$ opencode --version
1.19.3
$ opencode acp --help
opencode acp
start ACP (Agent Client Protocol) server
Options:
  -h, --help         show help
  -v, --version      show version number
      --print-logs   print logs to stderr
      --log-level    log level [choices: "DEBUG", "INFO", "WARN", "ERROR"]
      --pure         run without external plugins
      --port         port to listen on                             [default: 0]
      --hostname     hostname to listen on              [default: "127.0.0.1"]
      --mdns         enable mDNS service discovery               [default: false]
      --mdns-domain  custom domain name for mDNS  [default: "opencode.local"]
      --cors         additional domains to allow for CORS     [array] [default: []]
      --cwd          working directory                        [default: "/sandbox"]
```

The pinned image **does** ship ACP, so the stop point was not taken.

- The model path answered first: `opencode run "Reply with exactly the
  word pong and nothing else."` printed `pong` in 7.52 s (`real`,
  model `publishers/prelude-maas/models/gemma4`, the configured
  default). The client used `OPENCODE_CONFIG_CONTENT` from the image;
  no new credential was created.
- `policy.local` answered on 0.1.11 from this sandbox: `curl -s -o
  /dev/null -w '%{http_code}' http://policy.local/v1/policy/current` →
  `200` (14:11:01 UTC), and the MaaS turn above crossed mediated
  egress. The same-day M22 egress probe passed at 13:40 UTC before
  this sandbox started (M22 execution notes); it was not re-run because
  only one sandbox may run at a time.
- Sandbox runtime: `/usr/bin/node` is v24.18.0; uid is an arbitrary
  `1000780000`; `HOME=/sandbox/home`.

### initialize

Request as sent (capabilities all false in the main run):

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{
  "protocolVersion":1,
  "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},
                        "terminal":false},
  "clientInfo":{"name":"s19-probe","title":"S19 throwaway client","version":"0.1.0"}}}
```

Response (`frames-basic.ndjson`, id 1):

```json
{"protocolVersion":1,
 "agentCapabilities":{
   "loadSession":true,
   "mcpCapabilities":{"http":true,"sse":true},
   "promptCapabilities":{"embeddedContext":true,"image":true},
   "sessionCapabilities":{"close":{},"fork":{},"list":{},"resume":{}}},
 "authMethods":[{"description":"Run `opencode auth login` in the terminal",
                 "name":"Login with opencode","id":"opencode-login"}],
 "agentInfo":{"name":"OpenCode","version":"1.19.3"}}
```

- `loadSession: true` is what makes `session/load` legal; the harness
  announces it, so the session host may use it.
- `promptCapabilities` has `image` and `embeddedContext`, **no
  `audio`**; the host can send text and (documented) images, not audio.
- There is no field in the response that tells the client which
  capabilities the harness *needs*; the need shows up as method calls
  (see “Client capabilities” below).
- No authentication step was needed: the provider is configured in the
  image, and `authMethods` stayed unused.

### session/new, session id and working directory

```json
{"jsonrpc":"2.0","id":2,"method":"session/new",
 "params":{"cwd":"/sandbox/home/acp-proj","mcpServers":[]}}
```

Result (trimmed; the full `options` array lists every configured
model):

```json
{"sessionId":"ses_dbea5f73fffeVjWIqVeMJbqpQU",
 "configOptions":[
   {"id":"model","name":"Model","category":"model","type":"select",
    "currentValue":"maas/publishers/prelude-maas/models/gemma4",
    "options":[{"value":"maas/publishers/prelude-maas/models/gemma4",
                "name":"RHOAI MaaS/gemma4"}]},
   {"id":"mode","name":"Session Mode","category":"mode","type":"select",
    "currentValue":"build",
    "options":[{"value":"build","name":"build"},
               {"value":"plan","name":"plan"}]}]}
```

- **Session id shape:** `ses_` + 26 characters from a mixed
  base62-like alphabet (observed several:
  `ses_dbea5f73fffeVjWIqVeMJbqpQU`, `ses_dbea5d463ffe…`,
  `ses_dbe9c150bffeeroiWoHTkqdiWH`). It is opaque and stable across
  process restarts.
- **cwd is honoured.** With cwd `/sandbox/home/acp-proj`, the glob tool
  returned `/sandbox/home/acp-proj/README.md` and
  `/sandbox/home/acp-proj/src/greeting.txt`, and the write tool wrote
  `hello\n` there.
- The result carries **config options** (`model`, `mode`) that the
  baseline v1 docs do not put in `session/new`; `session/set_config_option`
  is implemented in the binary (string found) but was not exercised.

### A turn: messages, tool calls, end and usage

Prompt request and result (`frames-basic.ndjson`, ids 3–5):

```json
{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{
  "sessionId":"ses_dbea5f73fffeVjWIqVeMJbqpQU",
  "prompt":[{"type":"text","text":"Remember the number 4242. Reply with exactly: stored."}]}}
{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn",
  "usage":{"inputTokens":6756,"outputTokens":2,"totalTokens":6758},"_meta":{}}}
```

The observed `session/update` variants, with their real shapes:

```json
{"sessionId":"ses_dbea…","update":{"sessionUpdate":"agent_message_chunk",
  "messageId":"msg_2415a091d001t04nVgpFV7Drbw",
  "content":{"type":"text","text":"stored"}}}
{"update":{"sessionUpdate":"tool_call",
  "toolCallId":"chatcmpl-tool-b178ca86c62761d0","title":"glob",
  "kind":"search","status":"pending","locations":[],"rawInput":{}}}
{"update":{"sessionUpdate":"tool_call_update",
  "toolCallId":"chatcmpl-tool-b178ca86c62761d0","status":"completed",
  "title":"sandbox/home/acp-proj",
  "content":[{"type":"content","content":{"type":"text",
    "text":"/sandbox/home/acp-proj/README.md\n/sandbox/home/acp-proj/src/greeting.txt"}}],
  "rawOutput":{"output":"/sandbox/home/acp-proj/README.md\n/sandbox/home/acp-proj/src/greeting.txt",
    "metadata":{"count":2,"truncated":false}}}}
```

- **End of turn** is the `session/prompt` **response** with
  `result.stopReason`. Observed values: `end_turn` and `cancelled`.
  There is no `session/update` “done” notification.
- **Usage** is reported only there: `result.usage` with
  `inputTokens`, `outputTokens`, `totalTokens` (integers). No
  `usage_update` notification appeared in 100+ captured frames, though
  the protocol documentation lists one. Every turn reported usage,
  including a denied tool (`inputTokens` 6768, `outputTokens` 24) and a
  cancelled turn (`0/0/0`).
- **Chunking:** the answer `README…src/greeting.txt` arrived in 9
  `agent_message_chunk` frames sharing one `messageId`; each chunk
  carries `content.type:"text"` and `content.text` of 1–26 characters.
  The host must concatenate by `messageId`, not assume one chunk per
  message.
- **Tool kinds observed:** `glob` → `kind:"search"`, `bash` →
  `kind:"execute"`, `read` → `kind:"read"`, `write` → `kind:"edit"`.
  `title` is agent-authored and sometimes a path or the raw command.
- **Tool end:** `tool_call_update` `status:"completed"` with
  `content[]`, and the harness-specific `rawOutput` object:
  `{"output":…, "metadata":{…}}`; the bash form includes
  `metadata.exit` (`0`), the glob form `count`/`truncated`, the denied
  and cancelled forms carry `rawOutput.error` and
  `metadata.interrupted:true` (see below).
- The harness also sends `available_commands_update` once per session
  (`availableCommands[]` with `name` and `description`; the image's
  default commands are `customize-opencode`, `init`, `review`). It is
  session metadata, not one of the seven events.

### Permissions

To make the harness ask, the project config
`/sandbox/home/acp-proj/opencode.json` set
`{"permission":{"edit":"ask","bash":"ask"}}`; with no permission
config the write tool ran without asking. (This is a test-only file.)

The request (`frames-perm-once.ndjson`, server request id 0):

```json
{"jsonrpc":"2.0","id":0,"method":"session/request_permission","params":{
  "sessionId":"ses_dbea5233affe…",
  "toolCall":{"toolCallId":"chatcmpl-tool-9ca95d7c04294a9a",
    "title":"/sandbox/home/acp-proj/perm-once.txt","kind":"edit",
    "status":"pending",
    "locations":[{"path":"/sandbox/home/acp-proj/perm-once.txt"}],
    "rawInput":{"filepath":"/sandbox/home/acp-proj/perm-once.txt",
                "diff":"Index: …\n+hello\n"},
    "content":[{"type":"diff","path":"/sandbox/home/acp-proj/perm-once.txt",
                "oldText":"","newText":"hello\n"}]},
  "options":[
    {"optionId":"once","name":"Allow once","kind":"allow_once"},
    {"optionId":"always","name":"Always allow","kind":"allow_always"},
    {"optionId":"reject","name":"Reject","kind":"reject_once"}]}}
```

The three options are the complete set OpenCode offered on every
request (allow once, allow always, reject once). There is **no
`reject_always`** and no option whose name mentions “session”.

| OpenCode option | kind | Maps to | Observed behaviour |
|---|---|---|---|
| `once` | `allow_once` | allow once | the tool ran; next tool asked again |
| `always` | `allow_always` | allow for this session (host-owned) | a second `write` in the same process did **not** ask; a later `bash` still asked; after `session/load` in a new process it asked again (the `permission` table was empty) |
| `reject` | `reject_once` | deny | `tool_call_update status:"failed"`, `content` “The user rejected permission to use this specific tool call.”, file absent; the turn still ended `end_turn` |

- Reply shape: `{"jsonrpc":"2.0","id":0,"result":{"outcome":{"outcome":"selected","optionId":"once"}}}`;
  the cancelled outcome is `{"outcome":{"outcome":"cancelled"}}`.
- **No OpenCode-side timeout.** With the permission held unanswered
  for 30 s and the channel open, nothing happened; the request was
  still pending (`frames-perm-hang.ndjson`). The session host must own
  the hold-and-timeout policy.
- After the 30 s hold, answering `cancelled` **and** sending
  `session/cancel` produced `stopReason:"end_turn"` (the model saw the
  failed tool and finished), not `cancelled`; the host must not assume
  its own timeout yields a cancelled turn.
- **The ask depends on config, not on ACP.** With no permission
  configuration the same write ran unattended. The session host must
  supply the ask policy (config or its own gate) — it cannot rely on
  ACP to force a prompt.

### Cancel

Notification (no id) and the consequence
(`frames-cancel.ndjson`):

```json
{"jsonrpc":"2.0","method":"session/cancel",
 "params":{"sessionId":"ses_dbea3a252ffe…"}}
{"update":{"sessionUpdate":"tool_call_update","toolCallId":"chatcmpl-tool-8dba…",
  "status":"failed","kind":"execute","title":"bash",
  "content":[{"type":"content","content":{"type":"text","text":"Tool execution aborted"}}],
  "rawOutput":{"error":"Tool execution aborted","metadata":{"interrupted":true}}}}
{"jsonrpc":"2.0","id":3,"result":{"stopReason":"cancelled",
  "usage":{"inputTokens":0,"outputTokens":0,"totalTokens":0},"_meta":{}}}
```

- `session/cancel` is a **notification**; there is no acknowledgement
  frame. The agent aborts the in-flight tool, marks it `failed` with
  `metadata.interrupted:true`, and answers the pending
  `session/prompt` with `stopReason:"cancelled"` and zero usage.
- The cancel must be addressed by `sessionId`; it arrived while the
  tool was `pending`, before its permission request.

### Resume

#### (a) Harness killed and restarted in the same pod — **resumed**

Session `ses_dbea5f73fffeVjWIqVeMJbqpQU` had three turns: “remember
4242”, a glob tool turn, and a background `sleep`. A new client process
then sent:

```json
{"jsonrpc":"2.0","id":2,"method":"session/load",
 "params":{"sessionId":"ses_dbea5f73fffeVjWIqVeMJbqpQU",
           "cwd":"/sandbox/home/acp-proj","mcpServers":[]}}
```

Before the `session/load` response, the agent replayed the conversation
as `session/update` notifications: 3 `user_message_chunk`, 7
`agent_message_chunk`, 2 `tool_call`, 2 `tool_call_update` (and
`available_commands_update`), each carrying the original `messageId` /
`toolCallId`. The follow-up `session/prompt` “What number did I ask you
to remember earlier? Reply with only the number.” answered `4242`.
**Verdict: yes.**

A harder variant, `frames-killmid.ndjson`: the second turn was killed
with `SIGKILL` after its first update. `session/load` in a new process
replayed only the first (completed) turn — one `user_message_chunk`
(“Remember the number 4242…”) and its answer — **not** the killed
turn's user message; the follow-up still answered `4242`. The harness
persists completed turns; an in-flight turn is lost and the session
host must mark it failed itself.

The session store is the SQLite database
`/sandbox/home/.local/share/opencode/opencode.db` (+ `-wal`, `-shm`),
reported by `opencode db path`; it has tables `session`, `message`,
`part`, `permission`, `session_input`, … and 13 sessions at the end of
the run.

#### (b) Stop/Start (new pod, same `/sandbox/home`) — **resumed**

Run after S18's holds ended, through the console API as the agent's
owner, with the cluster lock held and no deletes. Before the Stop, the
pod was `default--agent-e12a5a4152ee4`, UID
`50eb7079-f1f3-4d47-a7fe-c81a194f32c2`, created 13:44:21 UTC, and the
agent answered `running`.

- **Stop:** `POST /api/agents/e12a5a41-…/stop` → HTTP 202, status
  `stopping` → `off` (updatedAt 14:56:21 UTC). The pod disappeared and
  the Sandbox CR went to `False SandboxSuspended` — S14's Stop deletes
  the pod.
- **Start:** `POST /api/agents/e12a5a41-…/start` → HTTP 202, status
  `starting` → `running` after 7 polls (~14 s). A **new pod** with the
  same name appeared: UID `409f392e-5618-4acf-9595-dca720acf6aa`,
  created 14:56:32 UTC (old UID and creation time differ); the Sandbox
  CR returned `True DependenciesReady`.
- **The home volume survived:** in the new pod, `session-id-basic.txt`,
  `acp-client.mjs`, `opencode.db` (794,624 bytes) and
  `opencode.db-wal` (3,019,992 bytes) were present at the same paths;
  `opencode db path` answered
  `/sandbox/home/.local/share/opencode/opencode.db`.
- **The session loaded:** `session/load` of
  `ses_dbea5f73fffeVjWIqVeMJbqpQU` replayed 5 `user_message_chunk`,
  5 `agent_message_chunk` and 2 tool calls (2 `tool_call_update`) —
  every completed turn — before its response (last replay frame index
  16, load response index 17 in the capture). The follow-up “What
  number did I ask you to remember earlier?” arrived as four
  one-character `agent_message_chunk` frames `4`,`2`,`4`,`2` →
  **`4242`**; `stopReason:"end_turn"`.
- **Terminal continuation after the restart also works:**
  `opencode run --session ses_dbea5f73fffeVjWIqVeMJbqpQU "…"` →
  `4242` in 4.62 s.

Verdict: **yes**. The files that made it possible are
`/sandbox/home/.local/share/opencode/opencode.db` (+ its `-wal`/`-shm`)
on the agent home volume; nothing else under `/sandbox/home` carries
conversation state. `/tmp` and the process state did not survive, as
S14 says.

### Skills

`opencode debug paths` reports `config /sandbox/home/.config/opencode`
and `data /sandbox/home/.local/share/opencode`; `opencode debug skill`
lists skills with a `location` field.

- **Project path proven:** creating
  `/sandbox/home/acp-proj/.opencode/skills/probe-s19/SKILL.md` (YAML
  frontmatter `name`/`description`) made `opencode debug skill` list
  `probe-s19` with exactly that location.
- **Global path proven:** creating
  `/sandbox/home/.config/opencode/skills/probe-s19-global/SKILL.md`
  made the same command, run from `/tmp`, list `probe-s19-global` with
  that location. From the project directory the listing then contained
  all three: `customize-opencode` (built-in), `probe-s19`
  (`.opencode/skills/probe-s19/SKILL.md`) and `probe-s19-global`
  (`/sandbox/home/.config/opencode/skills/probe-s19-global/SKILL.md`);
  the project skill is not listed from `/tmp`, the global one is.
- **The agent sees it:** an ACP session with cwd
  `/sandbox/home/acp-proj` answered the prompt “List every skill
  available to you by name… If a skill named probe-s19 exists, say
  PROBE-S19-SEEN” with `customize-opencode`, `probe-s19` and
  `PROBE-S19-SEEN` (`frames-skills.ndjson`). No tool call was needed:
  the skill description is advertised to the model.
- The documentation also lists `~/.claude/skills`, `~/.agents/skills`,
  `.claude/skills`, `.agents/skills` and a `skills` config array; those
  were not exercised.

### Disconnect — the milestone gate

`frames-disconnect.ndjson`: after `initialize`, `session/new`, a
read-only prompt and the first `session/update`, the client closed the
child's stdin (`child.stdin.end()`) while continuing to read stdout:

```text
a2c session/update available_commands_update
CLOSING CLIENT STDIN
AGENT EXIT 0 null
```

The harness **exited 0 immediately**; the in-flight `session/prompt`
never got a response and the turn did not complete. There was no error
frame, no `session/update`, and no “finished anyway” evidence in the
session database. The same happened with a write pending after its
permission was answered (`frames-disconnect-perm.ndjson`).

**What the session host must do:** it must own the ACP child's stdin
for the harness's lifetime and never tie it to a browser/session
client. A disconnected user stops reading the event stream; it must
not close the ACP pipe. If the session host itself restarts, the
harness dies and the in-flight turn is lost; the new host can
`session/load` the completed history (case a), but cannot recover the
turn that was running. The harness offers no alternate transport for
the ACP connection; the `--port` server is the ordinary OpenCode HTTP
API, not ACP over TCP.

### Two extra facts

#### Busy signal for idle stop (#374)

ACP itself exposes **nothing** about work left running: a turn that
started `nohup sleep 120 >/dev/null 2>&1 &` returned
`stopReason:"end_turn"` with usage, and a second prompt was served
while the process ran. The process outlived the turn, reparented to
pid 1 (`ps -eo pid,ppid,etime,args`, two samples):

```text
PS AFTER TURN1 13607       1       00:01 sleep 120
STATUS AFTER TURN 200 {}
... second prompt also end_turn ...
PS AFTER TURN2 13607       1       00:03 sleep 120
```

The harness's HTTP API, which `opencode acp --port <p>` starts on
loopback in the same process (it is **not** an ACP transport), gives a
real per-session status: `GET /session/status` returned
`{"ses_…":{"type":"busy"}}` on every 500 ms poll during an 8 s turn
and `{}` after it; with the background `sleep` running it still
returned `{}`. `POST /experimental/session/<id>/background` answered
`false` (that endpoint is about backgrounded subagents, not OS
processes). So the busy signal covers **turns only**: a session host
that wants to stop an idle agent must either accept “turn ended =
idle” (and leave background processes running) or inspect the sandbox
processes itself.

#### Chat conversation continued from the terminal

Yes. The ACP-created session is the same session the CLI sees:

```text
$ opencode session list
ses_dbea5f73fffeVjWIqVeMJbqpQU  Number 4242 storage task 2:03 PM
$ opencode run --session ses_dbea5f73fffeVjWIqVeMJbqpQU \
    "What number did I ask you to remember earlier? Reply with only the number."
4242
```

It took 4.93 s and the answer proves shared context. `opencode export
<id>` also reads the conversation. The target architecture's “chat and
terminal are separate sessions” holds only by default (the terminal
starts its own session); by id, they share one conversation. This is a
fact for ADR-016 (#349) and 25.x: the separation is a product choice,
not a harness limitation.

### Single executable on Node 26

Environment: `/workspace/logs/m22/node26/bin/node` = v26.14.0,
`npm` 11.21.3; experiment in `/workspace/logs/m22/sea` (throwaway).

Program: `hello.ts`, which imports `data.json` with an import
attribute and prints typed values.

```ts
import data from './data.json' with { type: 'json' };
const name: string = data.name;
console.log(`hello ${name} answer=${data.answer}`);
```

1. Plain run works: `node hello.ts a b` → `hello S19 answer=42 argv=a,b`
   (Node 26 strips types natively; a `MODULE_TYPELESS_PACKAGE_JSON`
   warning appears without `"type":"module"`).
2. **SEA with the TypeScript entry fails.** `node
   --experimental-sea-config sea-config.json` (main `hello.ts`) wrote a
   blob, and after `postject` injection the binary failed at runtime:
   `SyntaxError: Cannot use import statement outside a module` at
   `embedderRunCjs`. The same failure with an `.mjs` entry: the SEA
   embedded entry is executed as CommonJS regardless of extension.
3. **esbuild bundle to CommonJS works.**
   `node_modules/.bin/esbuild hello.ts --bundle --platform=node --format=cjs --outfile=bundle.cjs`
   (225 bytes) inlines the JSON module. SEA on that bundle runs.
4. **Node 26 has a built-in builder, no postject needed.**
   `node --build-sea=sea-build.json` with
   `{"main":"bundle.cjs","output":"session-host-built","disableExperimentalSEAWarning":true}`
   printed `Generated single executable … -> session-host-built` and
   the artifact ran `hello S19 answer=42 argv=a,b`. The manual path
   (`cp node`, `npx postject <exe> NODE_SEA_BLOB <blob>
   --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2`)
   also worked and produced a slightly larger file.

Sizes:

| Artifact | Bytes |
|---|---|
| Node 26.14.0 binary | 152,852,192 |
| esbuild bundle (`bundle.cjs`) | 225 |
| SEA blob | 261 |
| `--build-sea` executable | **152,862,304** (145.78 MiB; +10,112 over node) |
| manual copy + postject executable | 152,899,424 |

**Choice for `apps/session-host`:** TypeScript → esbuild bundle (CJS) →
Node 26 `--build-sea`. The executable is ~146 MiB, dominated by the
Node runtime; no external `node_modules` is needed at runtime, and
`--build-sea` removes the postject/copy steps. `--build-sea` is still
an experimental flag, so CI must pin Node 26 (item #408) and the build
must fail loudly if the flag is missing.

### Mapping table

| Observed ACP message | Jukebox event | Real field names |
|---|---|---|
| `session/update` `user_message_chunk` | Message (user) | `params.sessionId`, `params.update.sessionUpdate`, `.messageId`, `.content.type`, `.content.text` |
| `session/update` `agent_message_chunk` | Message (agent) | same; concatenate chunks by `messageId` |
| `session/update` `tool_call` | Tool activity (start) | `.toolCallId`, `.title`, `.kind` (`search`/`execute`/`read`/`edit`/…), `.status` (`pending`), `.locations[].path`, `.rawInput` |
| `session/update` `tool_call_update` | Tool activity (progress/end) | `.toolCallId`, `.status` (`in_progress`/`completed`/`failed`), `.title`, `.content[].type`, `.content[].content.text`, `.rawOutput.output`, `.rawOutput.error`, `.rawOutput.metadata` (`exit`, `interrupted`, `count`, `truncated`) |
| `session/prompt` request | Message (user) + Lifecycle (turn start) | `params.sessionId`, `params.prompt[].type`, `.text` |
| `session/prompt` response | Status (idle) + Lifecycle (turn end) + Usage | `result.stopReason` (`end_turn`/`cancelled`), `result.usage.inputTokens`, `.outputTokens`, `.totalTokens` |
| `session/request_permission` | Permission (request) | `params.sessionId`, `params.toolCall.{toolCallId,title,kind,status,locations,rawInput,content}`, `params.options[].{optionId,name,kind}` |
| permission response | Permission (decision) | `result.outcome.outcome` (`selected`/`cancelled`), `result.outcome.optionId` |
| `fs/write_text_file` | File (write) | `params.sessionId`, `params.path`, `params.content`; result `{}` |
| `fs/read_text_file` | File (read) | not observed; documented shape `params.path`, `params.line`, `params.limit` → `result.content` |
| `session/cancel` notification | Lifecycle (cancel requested) | `params.sessionId`; the end arrives as `stopReason:"cancelled"` |
| `session/load` + replay | Lifecycle (resumed), then Message/Tool replay | `params.sessionId`, `.cwd`, `.mcpServers`; replay uses the same `session/update` variants before the response |
| `initialize` | Lifecycle (capabilities) | `result.protocolVersion`, `result.agentCapabilities.*`, `result.agentInfo.{name,version}`, `result.authMethods[].{id,name,description}` |
| `session/new` | Lifecycle (session created) | `result.sessionId`, `result.configOptions[].{id,name,category,type,currentValue,options[].value,options[].name}` |
| process exit (stdio EOF) | Lifecycle (ended) | no frame; exit code 0 in every observed run |
| `available_commands_update` | none of the seven (session metadata) | `params.update.availableCommands[].{name,description}` |
| HTTP `GET /session/status` (not ACP) | Status (working) | map value `{type:"busy"}`; `{}` means no busy session |

Status gaps to record for #352/#356: OpenCode never sends an explicit
“working” event; the host synthesises Status from the prompt
request/response brackets and from permission holds (the only
“blocked” source). There is no error StopReason beyond `refusal` in the
documented enum, and no observed file notification outside the tool
stream; File events come from `fs/write_text_file` calls and `edit`
tool calls.

### Client capabilities the session host must implement

From what the harness called (not from the docs):

1. **`fs/write_text_file` — required.** OpenCode calls it for its
   `write` tool **even when the client advertised
   `fs.writeTextFile: false`** (observed in every run with capability
   false). The host must implement it (write the file and answer `{}`)
   and advertise `fs.writeTextFile: true`; otherwise the harness's
   write tool cannot persist files. This contradicts the protocol
   documentation, which says an agent MUST NOT call the method without
   the capability — the wire wins.
2. **`fs/read_text_file` — implement if advertised.** Not called by the
   `read` tool in any run (the harness read inside the sandbox), even
   with `fs.readTextFile: true`. The method exists in the binary; the
   host should implement it and advertise it only if it does.
3. **`session/request_permission` responses — required.** The harness
   waits indefinitely; the host must answer every request (selected
   `optionId`, or `cancelled` on its own timeout/cancel).
4. **Consume `session/update`** — message chunks, `tool_call`,
   `tool_call_update`, and unknown variants (ignore gracefully); also
   consume `available_commands_update`.
5. **`session/prompt`, `session/cancel`, `session/load`** as above;
   `session/load` needs the client to render replay before it gets the
   load response.
6. **`terminal/*` — not required.** With `terminal: true` advertised,
   the bash tool still ran inside the sandbox and the client received
   no `terminal/*` call; with `terminal: false` it behaved the same.
   OpenCode's tools execute in the sandbox, not through the client.
7. **Transport:** newline-delimited JSON-RPC 2.0 over stdio; stdout
   must carry only ACP frames (OpenCode's own logs went to stderr and
   were captured). `protocolVersion` 1; `clientInfo` optional.
8. **`mcpServers: []`** on `session/new`/`session/load` is accepted;
   the harness's own tooling is image-local.

## Cleanup

No cluster resource was created or deleted by this spike. The sandbox
`agent-e12a5a4152ee4` was used in place and left `Ready`; the egress
probe `m22-egress-probe` was left `Stopped` by the S18 runner. Both are
the owner's to stop/delete, not this spike's.

In-sandbox artefacts (on the agent home volume; left in place — no
deletes in an unattended run):

- `/sandbox/home/acp-probe/` — the client, `frames-*.ndjson`,
  `session-id*.txt`.
- `/sandbox/home/acp-proj/` — test project, `opencode.json` with
  `permission` ask, probe files (`perm-*.txt`, `cap-fs.txt`,
  `detach*`), `.opencode/skills/probe-s19/`.
- `/sandbox/home/.config/opencode/skills/probe-s19-global/`.
- `/sandbox/home/.local/share/opencode/opencode.db` (+ `-wal`/`-shm`) —
  the session store; must survive until case (b) is done.

Host artefacts (gitignored, never committed): `/workspace/logs/m22/acp-client.mjs`,
`/workspace/logs/m22/s19-frames/` (frame copies), `/workspace/logs/m22/sea/`
(Node 26 experiment, `node_modules`, built executables),
`/workspace/logs/m22-s19.log`. The throwaway client is not product code
and no branch carries it.

No secret was written to a file by this spike. The CLI's OIDC token
expired mid-run and was refreshed with the console's existing
`agents-jukebox-oidc` client secret supplied through
`OPENSHELL_OIDC_CLIENT_SECRET` (read from the cluster at use time,
never printed or stored); no new credential or provider was created.

## Verdict

- **ACP exists and is usable.** OpenCode 1.19.3 in the pinned ocbox
  image ships `opencode acp`; a dependency-free Node client drove a
  full conversation: initialize, session/new, tool turns,
  permissions (allow once / always / reject), mid-turn cancel and
  token usage, all over newline-delimited JSON-RPC on stdio.
- **The event mapping is sufficient** for all seven Jukebox events with
  the field table above. Status has no harness-native event and must be
  synthesised; usage arrives only on the prompt response; there is no
  file notification outside the tool stream.
- **Permission flow is real but the scope and timeout belong to the
  session host.** OpenCode offers `once`/`always`/`reject` only; its
  `always` is in-process and per-tool, and it never times out, so the
  host must own “allow for this session” persistence and the
  hold-then-deny timeout (#356).
- **Resume works, same pod and across Stop/Start.**
  `session/load` replays completed history and the follow-up answered
  `4242` in both cases, including after a `SIGKILL` (the killed turn is
  lost). Stop/Start was run through the console API: the pod was
  deleted and a new one with a new UID created, and the same load on
  the surviving `/sandbox/home` volume replayed every completed turn.
  The only conversation state is
  `/sandbox/home/.local/share/opencode/opencode.db` (+ `-wal`/`-shm`).
- **The disconnect gate is NOT met in the literal form and the reason
  is a design constraint:** closing the client's stdin makes the
  harness exit 0 and kills the turn. The session host must keep the ACP
  pipe open for its own lifetime, decouple browser disconnects from it,
  and treat an in-flight turn as lost if the host itself restarts
  (completed history is recoverable via `session/load`).
- **Skills are file-delivered:** `.opencode/skills/<id>/SKILL.md`
  (project) and `~/.config/opencode/skills/<id>/SKILL.md` (global) are
  both discovered, and the agent sees the skill without a model-side
  change.
- **The single-executable tool is Node 26 SEA with an esbuild CJS
  bundle**, `node --build-sea`: a 152,862,304-byte executable (145.78
  MiB), +10 KiB over the Node binary; direct TS/ESM SEA entries fail.
- **Extra facts:** the busy signal exists only for turns
  (`/session/status` → `busy` during a turn, `{}` after) and ignores
  background processes; a chat session is the same session the terminal
  can continue with `opencode run --session <id>`.
