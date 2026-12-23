# Architecture overview — agents-jukebox

System description for a competent engineer who has never seen the code.
Decisions and their rationale live in [`adrs/`](adrs/); verified facts
about the platform in [`../project/lessons.md`](../project/lessons.md);
open verification work in [`../project/spikes/`](../project/spikes/).

This describes the system as shipped on `dev`
([`../project/status.md`](../project/status.md) tracks what is live);
decisions carry their history in the ADRs — including the retired
Phase 0–2 mechanisms the record keeps for reference. Where the system is
going next is a separate, proposed document:
[`target-architecture.md`](target-architecture.md).

## Problem

Anyone in an organization should be able to log in to a portal, pick or
create an AI agent, and work with it in the browser, without knowing
harness names, models or API keys. The agents run as NVIDIA OpenShell
sandboxes on an OpenShift cluster: each one a harness image (Claude Code,
OpenCode, Qwen Code, Codex CLI, Oh My Pi and Hermes, all built in this
repository under `images/<key>`; Hermes is the general-purpose harness,
added in #378), its own persistent volume, a governed network allowlist, and
credentials substituted by the OpenShell supervisor so the agent never sees
them.
agents-jukebox is the console and backend that make this a product;
scenario helpers come later.

## System description

One container (Fastify backend serving the React + PatternFly 6 SPA,
ADR-013) is deployed by a Helm chart into the gateway's sandbox
namespace with a PostgreSQL database. Users authenticate with the
organization's Keycloak realm (OIDC code flow run by the backend,
ADR-011); every authenticated API route and the `/term` websocket upgrade
require the session (`/api/health`, `/api/ready` and `/api/auth/*` are
exempt), and the backend authorizes each agent operation against owner,
shared-with principals and the admin group.

An **agent** (ADR-010) is a PostgreSQL row owned by a user: name,
harness, storage, configuration, shares. Its runtime is one OpenShell
sandbox named `agent-<13 hex>` (the generated `sandbox_name` column —
short, not the agent's own id, because the gateway caps a routable
sandbox name at 19 characters, ADR-010 #80 amendment), created through
`@ai-openshell/sdk` from the inline spec — never a template, which
the gateway rejects for a per-create `environment` — image and
resources from the harness catalog (the admin-curated `harnesses`
table; a missing row falls back to the compiled defaults; an agent created
from an offering pins the release it recorded — image, CPU/memory and
volume size — and every start/recreate uses it even after the catalog row
changed, with the recorded image gated by `offerings.approvedRegistries`
and the recorded policy baseline checked against the platform composer,
never replacing it, #366),
the agent's PVC mounted at `/sandbox/home` (OpenShell 0.1.10 rejects a
mount at `/sandbox` itself — `crates/openshell-core/src/driver_mounts.rs`
is byte-identical at v0.1.5/v0.1.10, `lessons.md`; ADR-010 amendment
[#79]) with the inline spec pointing `environment.HOME` there, an
optional admin-registered shared PVC at `/sandbox/shared/<name>`,
a filesystem policy granting exactly those paths under `hard_requirement`
(invariant 2), a network policy composed from the harness baseline, the
agent's allowed websites, the pending rules its owner or an admin
approved, and the admin global ceiling (ADR-012 as amended; #91 moved
it into DB-backed administration: the saved policy, else the deployment
default),
the merged environment — admin shared env → agent env (wins key-for-key
except #85's reserved names) → derived inference env → `HOME` forced last,
then `HERMES_HOME` forced for hmbox and dropped for every harness when a
caller set it (ADR-012; #378) — and the agent's state and recreated
(generation bump) when a startup-only setting changes. Host policy changes (the allowed websites, approved pending
rules) apply live — the supervisor settings poll reloads them, no
restart needed (S11 Q2, 2026-11-02); an `env` change marks the agent
restart required, cleared by a restart/recreate plus
`markConfigApplied` — a create/recreate marks the current config
version applied in `createSandbox`, in one place; on `already_exists`
the marker is left untouched (restart required stays true).

A harness whose catalog row declares `chat` (with its `sessionCommand`
argv and `sessionResume` flag) additionally gets the `aj-channel-<agentId>`
provider, the five non-secret session values (including `JUKEBOX_HARNESS`)
and one platform
network rule for the console's own host — `/agent-channel/**` on the
session-host binary only. Every other source naming that host is refused at
write time (`400 console_host_reserved`) and dropped at compose time, so
endpoint-scoped credential substitution can never be reached from user
policy. The session host runs in its own tmux server
(`jukebox-session-host`) and starts with the sandbox from the harness image
(#505, ADR-016 §7): a chat-composed create spec carries the fixed
`SandboxSpec.command` wrapper (`/usr/local/bin/jukebox-session-host-main`,
contract entry 16) that starts the same tmux host and then holds the
sandbox, so the reconciler's exec is only the fallback. The create/recreate
step records what it composed in the durable `agent_runtime.chat_composed`
marker (true for a chat-composed sandbox, false for a terminal-only or
unknown one) and, since #505, the durable `agent_runtime.host_start`
(`'image'` = the image wrapper is the composed main process, `'exec'` = the
pre-#505 empty command) beside the resettable supervision phase: the step
first marks the row fail-closed before its gateway create and then records
what it composed in the same statement as the accepted create's runtime
status, so a replacement whose record did not commit can
only under-claim chat — it never inherits the previous sandbox's `true` and
is never exec'd. Supervision decides from that record — never from the live
catalog row, so an admin enabling Chat later applies to the next
create/recreate only. A fresh absence on an `'image'` sandbox — a
fresh create/recreate or a lifecycle intent — spends a 5 s settle, then one
idempotent `has-session || new-session` literal is executed as the
fallback; every other absence — a channel that dropped (either value) or a
pre-#505 `'exec'` sandbox — first spends one 20 s grace (absorbing the
host's own reconnect backoff). The pre-exec check is re-sampled after the
lease renewal, so a hello that lands during that await suppresses the exec;
the same check compares the intent marker and phase, so a Start that
commits during that renewal is requeued for its fresh absence window
instead of exec'ing. A connected channel is proof and executes nothing, and the
create/start/recreate paths never exec the host.
Lifecycle intents reset the phase only, never the composition, so a Start
on an existing chat sandbox whose host is gone resumes supervision instead
of projecting `running` with no host. Ensures share the lifecycle 8-attempt
budget; at the bound the row records the server-side
`session_channel_unavailable` and the agent projects `error` until a
lifecycle intent resets it (the code also reaches the agent read wire as
`errorCode`). A row without a recorded chat composition — a restore, a
refused create, or a seeded legacy row whose catalog declaration is missing,
disabled or terminal-only — is never exec'd (fail-closed); a
terminal-only composition is never touched, whatever the live catalog now
says.

Inside the sandbox the session host owns the harness over ACP in structured
mode, translates its traffic into the seven-kind event model, journals the
unacked events and dials the console over the channel; assistant text is
streamed — chunks are coalesced per console session and flushed at most every
250 ms and at each tool, permission, message-id and turn boundary, split at the
payload bound (#438); ACP `agent_thought_chunk` rides the same pipeline as a
`message` with the additive `kind: 'thinking'` (older consoles render it as
normal agent text); a failed prompt or harness exit finalizes the held tail
first and a chunk after the turn ended is dropped; the console assigns
the per-session `seq`, stores every event in the session tables and relays
it over an authenticated SSE stream. The host reconnects and replays after a
provider or policy attach cuts the channel (ADR-016). At the channel hello the
host warms one empty ACP session and the console's first session adopts it, so
the first "Start session" no longer pays the harness spawn and ACP
`initialize` (S23 measured 7.03 s; #506); skill delivery discards an unclaimed
warm-up so a first-generation harness still starts after its files are on
disk. The hmbox adapter maps
approval options by **id**, not kind — Hermes's `allow_session` carries the
kind `allow_always` and its real `allow_always` is a permanent grant — and
offers only allow once, allow for this session and deny; a permanent allow is
never offered or selected (`lessons.md` § hmbox). The browser never
speaks the channel protocol and the console never parses ACP.

Inside the sandbox the harness runs in a tmux session: the term
bootstrap starts the harness CLI in the session on first attach, cwd'd
into the agent's `HOME` (`/sandbox/home`), through a fixed wrapper
script keyed by harness (ADR-004 as amended by #69, #81); the tmux
session is named from the agent's stored sandbox name, so it is stable
across Stop/Start and recreate, and on harness exit the pane drops to a
login shell, with no auto-restart. A window or pane opened later without
a command of its own starts through the same CLI shim (tmux
`default-command`, #154). The backend bridges the gRPC
interactive exec stream to a browser websocket (`/term/<agentId>`,
xterm.js, resize forwarding, reconnect replays history; ADR-004); the
owner and every shared principal attach to the same session
(a non-owner administrator does not — the terminal is content, #581;
one `tmux attach`; tmux's default `window-size latest`, not observed live). Stop/Start gives a fresh
harness session — `HOME` persists across it, so the CLI's own state
(history, config) survives even though the tmux session itself does
not.
Since #201 the wrapper also installs a per-pane tmux `pipe-pane` tap
under `/tmp` (`jukebox-presence-<sandbox>-<pane>.tap`) before the
harness execs — a full session recording that carries the harness's
OSC 7501 status frames; the tap is never logged raw and is read out of
band by the presence collector (`agents/presence/`), which derives the
`agent_status` row the API projects as `presence`. A separate reconciler
loop (`reconciler/`, #372, ADR-018) runs beside it: it claims due
`agent_runtime` rows with PostgreSQL leases, observes each sandbox and runs
one step toward the agent's desired state — the loop that makes start/stop
answer before the gateway converges. Start, stop and recreate only write the
intent (`agents.desired_state`) and answer the durable projection; every
lifecycle gateway call is the loop's. It also keeps a chat agent's session
host running (#373: one ensure exec when the durable composition the create
recorded is chat and the channel is absent — every absence (a fresh create,
an intent reset, a dropped channel) gets its grace first, and a row without
a recorded chat composition never execs) and never starts or stops a
sandbox for it. Its third path is the idle stop (#374): every 30 s it sweeps
running agents and writes the stopped intent as a system actor once the
class period has elapsed with no in-progress turn in any session (the newest
`turn_started` in this run, not closed by a `turn_ended` of the same host
incarnation, blocks regardless of age — a long turn is never stopped, a
recoverable prompt failure or a harness exit ends the turn on the host, and a
booted host ends the turns another incarnation left open with an end stamped
with that incarnation's id, so a stale replay cannot close a newer turn), no terminal socket (re-checked under the row lock), pending
permission, queued or freshly delivered prompt, keep-running switch or
`aj-hold` hold. The chat clock is the session tier's idle word or terminal
error stamp (a failed turn is idle from the failure; a recent working/blocked
word still blocks, and a word with no live turn marker ages past the
two-sweep stale-word grace), or — before any session activity — the observed →
running transition, so a never-prompted agent still sleeps; an offering's
provisioned interfaces refine the catalog class (a web-only provisioning on a
terminal-capable harness is exempt). The visible `idle_stop_at` warning is
always published and allowed to arrive before the stop commits (a period
shortened while idle therefore grants one grace window first). The sandbox
stops, the agent volume and session history stay, and the next message wakes
the agent (#375). A fresh channel then continues the agent's most recently
active session (#376): the console asks the host to load it when the catalog
declares `sessionResume`, else starts a new harness session carrying a
`continuesFrom` marker; a load the adapter cannot do, or the harness refuses,
falls back to a new session, and the chat draws the restart boundary while
the stored conversation above it stays.

When the OSC tier is stale or absent, the collector falls back to a
screen-manifest capture (one `sh -c` exec: pane titles + the bottom 25
lines of every live pane) classified against herdr-derived per-harness
rule packs (`agents/presence/manifests/`; hmbox's pack is a repo-local
fallback manifest, not a herdr port) — a fallback that writes
`idle|working|blocked` from herdr's rules (plus, for a harness whose tap
has no state frames, the pack's explicitly heuristic `done`/`error` —
see #229) and never `unknown`, and never logs the captured screen (#202).
ccbox is manifest-only: claude 2.1.303 emits no OSC 7501 even with its
startup probe answered (S16 V2 negative, live 2026-11-11), so its
presence comes from this tier alone — the `✻`/`✶` title spinner class and
the bottom-line rules (#216), and since #229 two `heuristic_*` rules that
INFER `done`/`error` from claude's own end-of-turn screen (a
`· done <time>` status line; a `● API Error: <code>` block). A heuristic
word is inferred, never proven, and is not sticky: it refreshes while the
line stays on screen and ages at the volatile window like every manifest
verdict; a live turn or a prompt always outranks it. The error rule looks
at the bottom 15 non-empty lines, so a stale `● API Error:` block can keep
`error` projected until it scrolls out even after a later success — a
settled-state word only, because the next turn's `working` (and any prompt)
outranks it. An `error` verdict surfaces the terminal-tab danger Alert
like any reported error. The tier
ages read-time at the volatile
window (a manifest verdict describes the screen at `manifest_at`; past
the window it resolves to nothing) and is cleared at session end (a
screen verdict never outlives the tmux server it was captured from).
Panes are voted severity-max across panes; tmux's pane-title fallback
to the pod name (`<workspace>--<sandbox>`, the chart's workspace value)
is presented to the packs as "no title" — herdr's `osc_title` rules are
authored for an absent title and
abstain on it, so a titleless shell pane can never out-vote an
unclassified harness pane (the r1 `pane_current_command` exclusion was
reverted: every agent pane reports `bash` under the multi-command
wrapper), and the bottom slice fed to the packs is capped at 1 KiB per
line.

Since #361 the resolver reads a third and highest tier: while a session
channel is connected, the session host's stored `status` events write
`session_state`/`session_kind` onto the same `agent_status` row (migration
024), and that tier outranks both screen-derived tiers. It is not aged —
its lifetime is the channel, not the clock, so a long turn or a long held
approval stays `working`/`blocked` instead of ageing to idle. The channel
clears it on an identity-checked close (a replaced socket's close never
clears its successor's tier) and the console clears every row before
`listen`, because a killed process cannot; absent a live channel the OSC
and manifest tiers apply again. A held permission request maps to `blocked`
with kind `permission`. The session writer follows the same 12.5 rule as
the other two: `last_activity_at` moves only on a state-word change.

### Inference wiring (#70)

Two non-secret ADR-006 channel 1 shared-env keys, `JUKEBOX_LLM_BASE_URL`
(the MaaS OpenAI-compatible base, ending `/v1`) and `JUKEBOX_LLM_MODEL`
(the full served model id, e.g. `publishers/prelude-maas/models/gemma4`),
drive the LLM wiring for every harness. The backend derives each
harness's own native env var names from these two generic keys
(`apps/backend/src/launch/inference-env.ts`), because inline spec env
cannot alias one variable to another (spike S-C) and every CLI reads a
different name:

- ccbox, qcbox, ompbox: derived inline spec env
  (`ANTHROPIC_BASE_URL`/`ANTHROPIC_MODEL`/…, `OPENAI_BASE_URL`/
  `OPENAI_MODEL`, `AIAND_BASE_URL`).
- ocbox: a single `OPENCODE_CONFIG_CONTENT` JSON blob (non-secret; its
  API key field is opencode's own `{env:…}` runtime reference, resolved
  by opencode itself, not baked by the backend), including the
  `permission` block (`edit`/`bash`: `ask`) that makes the harness request
  approval instead of auto-approving — the console's approval UI needs
  those requests (#356, M23).
- cxbox: codex ignores base-URL env entirely, so its wiring is a fixed
  CLI shim in the term bootstrap's wrapper script
  (`apps/backend/src/term/bootstrap.ts`), not inline spec env — see below.
- hmbox: `OPENAI_BASE_URL`/`OPENAI_MODEL` derived from the two generic
  keys, but the image's `$HERMES_HOME/config.yaml` is authoritative on the
  ACP path (spike S24): the config holds `${OPENAI_BASE_URL}`,
  `${OPENAI_MODEL}` and `${OPENAI_API_KEY}` and Hermes expands them from
  the sandbox environment at load. `OPENAI_BASE_URL`/`OPENAI_MODEL` env
  alone is not enough, and `config.yaml` is written once, idempotently, by
  the image's `hmbox-init` wrapper; `OPENAI_API_KEY` rides the credential
  profile. `HERMES_HOME=/sandbox/home/.hermes` is platform-set —
  `HERMES_HOME` is reserved, `composeAgentEnvironment` forces it for hmbox
  and the Terminal shim forces it per invocation — and it is inside the
  agent volume, so config, skills and state survive a recreate.

Neither key set is the "inference wiring off" state (today's behaviour,
unchanged); setting exactly one, or a value that fails validation, or a
shared env that collides with a key the derivation would set, fails the
inline spec composition loud, naming the offending key only (never its value,
invariant 3).

An optional third channel 1 key, `JUKEBOX_ANTHROPIC_BASE_URL` (https,
ending `/v1`), routes **ccbox and cxbox**: `deriveInferenceEnv` uses it for
ccbox's `ANTHROPIC_BASE_URL` with the trailing `/v1` stripped, exactly as
`JUKEBOX_LLM_BASE_URL` is used today, and the cxbox term shim prefers it
for codex's `base_url` (codex appends `/responses`, #125); the other three
harnesses ignore it. It is an **input** key, not a derived one (it adds no
reservation), but setting it without the
`JUKEBOX_LLM_BASE_URL`/`JUKEBOX_LLM_MODEL` pair — which still supply the
model ids — fails the create loud, naming the key; unset or empty is
today's behaviour byte-for-byte (#230).

The chart's opt-in `maasProxy` workload (`maasProxy.enabled: false` by
default; [deployment.md § MaaS translating
proxy](deployment.md#maas-translating-proxy-230-125)) is a second Deployment
of the console image whose entrypoint is
`apps/backend/dist/maas-proxy.js`. It serves exactly `GET /health`,
`POST /maas/v1/messages` and `POST /maas/v1/responses`. The messages path
hoists every inline `role:"system"` message entry into the top-level
`system` field (the shape vLLM's Anthropic-compatible route accepts, #227)
and forwards the original bytes unchanged when nothing is hoisted, so the
no-op path is byte-identical. The responses path translates a Responses
request into one `/v1/chat/completions` request and the chat SSE stream back
into Responses SSE events (text, `output_item.done` items, exactly one
terminal event), with no state and no second upstream (#125). Two upstream
limitations are recorded in [deployment.md § Responses
path](deployment.md#responses-path-125): codex's `developer` messages become
separate `system` messages and are not merged, and tool calling is the MaaS
model's capability — the proxy forwards `tools` and reassembles any
`tool_calls` that arrive. The bearer the
OpenShell supervisor substitutes is forwarded verbatim after a single
inspection for the `Bearer` scheme prefix (any other scheme answers a local
401) — never decoded, logged, stored or cached — and no other path is
proxied, so it cannot grow into a general gateway. The Route renders
`spec.host` from `maasProxy.host` (edge TLS; the cluster wildcard
certificate covers a host under the apps domain only) with `spec.path:
/maas`; the same value computes the ConfigMap's
`JUKEBOX_ANTHROPIC_BASE_URL`, and the ccbox and cxbox provider profiles must
name that host with `/maas/v1/**`. Status: **code + unit evidence only** —
the live matrix is deferred on the sandbox egress preflight (#295); the
cxbox translator row (#125) is explicitly deferred on the same
prerequisite.

Relayed credentials follow the same base (#302): the console composes a
ccbox or cxbox credential's endpoint path from
`JUKEBOX_ANTHROPIC_BASE_URL` — `/maas/v1/**` when the proxy is on,
`/v1/**` otherwise — reading the shared-env ConfigMap once at boot; every
other harness keeps `/v1/**` and a catalog profile template's endpoint path
still wins.

The MaaS credential rides channel 2 (an OpenShell provider), named per
profile to match the env var the CLI reads natively: `ANTHROPIC_AUTH_TOKEN`
(ccbox), `OPENCODE_API_KEY`, `OPENAI_API_KEY` (qcbox, hmbox),
`CODEX_API_KEY`, `AIAND_API_KEY` (ompbox) — `infra/openshell/profiles/*.yaml`.

For qcbox, cxbox and ompbox, the CLI also needs flags the inline spec env
alone cannot provide (`qwen --auth-type openai`, codex's `-c
model_provider=…`, `omp --model`). `harnessWrapperScript` prepends a
compile-time-literal shell function of the CLI's own name
(`export -f`'d) that reads the sandbox's actual inference env at run
time and falls back to the bare CLI when it is unset; the bootstrap also
sets it as the tmux server's `default-command`, so a later window or pane
opened without a command of its own gets it too (#154) — never a config
coupling in `term.ts`. hmbox needs no CLI flag shim: its shim runs
`hmbox-init` (the template writer) and then `hermes` with
`HERMES_HOME="$HOME/.hermes"` forced, so the CLI reads the same
agent-volume `config.yaml` as the ACP session.

ccbox is wired (derived env, profile credential, binary) and its prompt
works, but no turn completes: Claude Code 2.1.303 sends
`role:"system"` **inside** `messages`, which vLLM's
Anthropic-compatible route rejects with 400 `literal_error` (#227,
filed upstream with an ETA of weeks; #230 is the translating-proxy
fallback). The former stream-hang premise (#124) did not reproduce on
the 2026-11 MaaS build — `/v1/messages` answers 200 in 0.56 s and a
streamed call ends with `event: message_stop` — so the blocker is
request-shape validation, not transport
([`lessons.md`](../project/lessons.md) § MaaS, spike S-C in
[`S15-maas-first-call.md`](../project/spikes/S15-maas-first-call.md)).
cxbox has a separate gap on `/v1/responses`: a plain prompt answers,
but a tool-call turn never returns (#125, not re-probed); the translating
proxy's `/maas/v1/responses` path now answers it by translating to chat,
and its live row is **deferred** on the same egress preflight plus a proxy
enabled deployment and a cxbox agent with a relayed credential. ompbox and
ocbox, which use `/v1/chat/completions`, answer and run tool calls, and
so does qcbox once its provider carries `OPENAI_API_KEY`.

Credentials (ADR-012) never rest in the console: the user enters a
value in the agent's configuration, the backend creates an OpenShell
provider with a harness-adapted profile in the same request and keeps
only the reference. The sandbox env carries placeholders; the supervisor
substitutes the real value only on requests to the profile's authorized
hosts from the profile's binaries. Admins may register shared providers
and shared volumes for users to pick from (#92: the two registries;
users attach by display name in the UI — the wire carries the registry
key). A shared provider is metadata over a platform provider that
already exists on the gateway — registration validates the live
profile's endpoint hosts and credential env-var names, and the console
never sees, stores or relays a value (ADR-012); attaching one is a
launch-composition input (it bumps the config version) whose declared
hosts join the composer as source `shared-provider`, still subject to
the admin ceiling.

When the harness tries a host it was not given, the gateway drafts a
pending rule (binary, host, port, prover risk findings) and the console
shows it beside the typed allowlist for the owner or an admin to approve
or reject within the admin's ceiling; an approved chunk becomes
a live rule without a restart (S11, 2026-11-02, gateway 0.1.5: network
changes apply live and established connections survive a removal; the
live-apply half re-probed on 0.1.11, #249 live rows). **On 0.1.11 the
advisor works**: inside a console-created agent sandbox `policy.local`
answers `GET /v1/policy/current` 200, a plain `POST /v1/proposals` lands
as a pending L4 chunk carrying the agent's justification, and a denied
egress drafts a pending L4 chunk —
`manual` approval holds every one until a user decides (probe
2026-12-03, #112). The install `settings` step enables the advisor
gateway-wide and pins `proposal_approval_mode=manual`, so no sandbox can
disable it or change the mode, and nothing is ever auto-approved. The
in-sandbox guide files (`/etc/openshell/skills/…`, `/AGENTS.md`) are not
installed on this gateway in any mode (upstream #3698) — tracked as #335.
Harnesses
that serve a web UI can be exposed through the gateway and opened from
the console at `/apps/<agentId>/` behind the Keycloak session (spike S12
settled on the console reverse-proxy; § Console authentication). The
proxied app runs on the console origin: agent-controlled app code can call
`/api/*` with the viewing user's session and read `localStorage` — accepted
as a known limitation by the owner decision of 2026-11-30 (ADR-012
amendment), with the mitigations listed there. In-cluster service names are
DNS-ineligible from a sandbox (0.1.5; not re-verified on 0.1.10 — the
policy DNS does not forward `*.svc` upstream), so in-cluster model
endpoints need plain HTTP with an L4 rule and an upstream-resolvable
name, or a public-CA Route (S11).

```mermaid
flowchart LR
    U["Browser · PatternFly SPA<br/>Keycloak session"] -->|"/api · /term"| C["Console (one image)<br/>Fastify API + static SPA"]
    C --> DB[("PostgreSQL<br/>agents · shares · config · catalog")]
    C -- "SDK: create/start/stop/exec<br/>(inline spec: image, mounts, policy,<br/>env, providers)" --> G["OpenShell gateway<br/>kubernetes driver"]
    C -- "K8s API: PVC per agent" --> K8S["OpenShift"]
    G --> AS["Agent Sandbox controller"]
    AS --> A1["agent-1 · ccbox<br/>tmux + claude"]
    AS --> A2["agent-2 · ompbox<br/>tmux + omp"]
    A1 -.-> V1[("agent-1 PVC<br/>/sandbox/home")]
    A2 -.-> V2[("agent-2 PVC<br/>/sandbox/home")]
    A2 -.-> VS[("shared PVC<br/>/sandbox/shared/team")]
    KC["Keycloak (RHBK)"] -.-> U
    KC -.-> C
```

## Layout on an agent volume

| Path | Purpose |
|---|---|
| `/sandbox/home` | The agent volume's mount point AND `HOME` (inline spec `environment.HOME`); harness state (`.claude`, `.config/opencode`, `.hermes`, ...) |
| `/sandbox/home/work` (convention) | Repositories and files the agent works on; the agent fetches its repositories here itself |
| `/sandbox/shared/<name>` | Optional admin-registered shared volume, read-write |
| `/sandbox` itself | The image's own directory (not a mount); ephemeral — anything a harness writes outside `HOME` here does not persist, where it is even writable (see below) |

The per-sandbox policy's `read_write` list has `/sandbox`, not just
`/sandbox/home` (ADR-010 amendment): Landlock rules are hierarchical, so
this grants the whole tree under `/sandbox` — the agent-home mount, the
shared mount, and the image's own (ephemeral) directories — not only
"the agent's volumes". The broad grant is deliberate (the container is
the agent's own, and the bare directory stays unwritable regardless —
see below); tightening it to just the mounts remains unimplemented.

**The policy grant does not make `/sandbox` itself writable.** Landlock
is a ceiling, not a floor: it can only permit what the filesystem's own
Unix permissions also allow, and `/sandbox` the directory is root-owned
`0:0 755` (verified live) while only `/sandbox/home` is group-writable
(`0:<fsGroup> 2775`, #79). So a non-root harness process can write under
`/sandbox/home` and `/sandbox/shared/<name>` (its own mount points, each
with group-write perms) but gets `EACCES` writing into the `/sandbox`
root directly — `touch /sandbox/x` fails live even though the policy's
`read_write` list covers it. The policy-level grant on `/sandbox` only
matters for anything that *does* have Unix write permission under it
(the mount points above); it does not open up the bare directory.

## Backend modules

| Module | Role |
|---|---|
| `gateway/` | The only SDK **runtime connection** (client construction + RPCs); the `SdkError` class may be imported where a facade error is classified (no connection, ADR-008 item 3); facade where the caller supplies every stop/start `requestId` (#144, the `agent\n<workspace>\n<agentId>\n<generation>\n<op>` recipe stays), the chunk-decision ids remain deterministic, and the bump-once retry is unchanged (ADR-009); every facade call carries a per-call deadline (`GATEWAY_RPC_TIMEOUT_MS`/`_CREATE_TIMEOUT_MS`, #181 — connect `CallOptions.timeoutMs` → the wire `Grpc-Timeout`); an aborted mutating RPC classifies as 409 `agent_busy` (outcome uncertain, no auto-retry), an aborted read as the route's sanitized 5xx; the two interactive exec streams stay unbounded by design; DELETE scopes its own sandbox-removal uncertainty as 409 `lifecycle_outcome_unknown` (#224), and a create meeting a not-yet-reaped workload Pod from a previous sandbox classifies as 409 `agent_busy` (#224) |
| `db/` | `pg` pool + env loader (`connection.ts`), advisory-locked runner (`migrate.ts`) applying `migrations/NNN-name.sql` at startup, one store module per aggregate under `stores/` (agents, shares, config, credentials refs, users, catalog, kept volumes — `kept-volume-store.ts` over `agent_kept_volumes`, #143; the lifecycle projection and its lease — `agent-runtime-store.ts` over `026-agent-runtime.sql`, with `028-agent-runtime-intent-version.sql` (`chat_composed`, `intent_version`), `029-idle-stop.sql` (`stop_reason`, `idle_stop_at` and the three quota defaults), `031-idle-baseline.sql` (`running_since`) and `044-agent-runtime-host-start.sql` (`host_start`), plus `idle-store.ts`'s candidate/evidence read and deadline write; usage — `usage-store.ts` over `agent_usage_daily` + `usage_ingest_batches` (migration `045-agent-usage.sql`, #388: the in-transaction session rollup and the batch-idempotent proxy ingest); sessions — `session-store.ts`, `session-event-store.ts` and `session-outbox-store.ts` over `018-sessions.sql`/`019-session-events.sql`/`020-session-outbox.sql`, #351: `appendSessionEvent` bumps `sessions.next_seq` and inserts in one transaction, `seq` is gap-free per session and idempotent on `host_event_id`, and the outbox row is delivered only on `command_ack` and rejoins the replay in per-session acceptance order — `session_outbox.accept_seq` over `030-session-outbox-accept-seq.sql` (#375): the accepting event's `seq`, or the next number of the session's own `outbox_seq` counter for a command without an event, assigned under the session row lock the accepting transaction already holds, so the sequence is the commit order (the `202` follows it), the write adds no second lock, and the transaction-start `created_at` never decides delivery; `deleteSessionContent` (#362) keeps the row and `next_seq` while deleting events, outbox and permission rows and clearing the title, and `deleteSession` is the owner-only agent-scoped row delete (the schema's cascade removes the content); channel keys — `channel-key-store.ts` over `021-agent-channel-keys.sql`, #353: one hash-only row per agent, keyed to the sandbox generation) and M33 — `skill-install-store.ts` over `032-agent-skill-installs.sql` (#368: one confirmation row per agent, generation and skill) and `first-task-store.ts` over `033-first-tasks.sql` (#369: the request's first task written once at provisioning and delivered exactly once from the channel's executable welcome after the skills confirm and the setup is ready — the user message plus `session_new`/`prompt`, dispatched on the live socket, never logged or audited, its text cleared by the originating session's content retention or owner delete under `034-first-tasks-content-deletion.sql`/`035-first-tasks-session.sql`, both taking the session row first) |
| `kube/` | The single Kubernetes REST seam (#185): `request.ts` on `node:https` (no client library) with a 4 MiB response cap, a 10 s timeout, the pod-lifetime CA cache and a per-request ServiceAccount-token re-read; used by `shared-env.ts` (one ConfigMap GET) and `agents/volumes.ts` (the PVC lifecycle). `db/connection.ts` keeps its own `withResolvers` — the documented DB-boundary exception |
| `auth/` | OIDC code flow (`oidc.ts`, `routes.ts`), session JWT cookie (`session.ts`), the global gate and `authenticate` / `requireAdmin` (`plugin.ts`), `/term` tickets (`tickets.ts` over the shared `term_tickets` table — `db/stores/term-ticket-store.ts`, migration `016`: only `sha256(ticket)` is stored and single use is one atomic `DELETE … RETURNING`) — a single-variant `kind: 'agent'` binding, minted only at `POST /api/agents/:id/term/ticket` — see § Console authentication |
| `channels/telegram/` | #390 (M28 28.5, ADR-019) — the Telegram notifications channel's console side: the five owner-only link routes (mint a one-time code, read state, confirm/deny a pending claim, unlink), the three service routes the bot reaches with `Authorization: Jukebox-Channel`, the hash-only link store and the console env loader. The content-free `channel_notifications` projection is written in the session event's transaction (`sessions/index.ts`); the feed joins the permission row and drops a non-`requested` ask, advancing each link's cursor (at-most-once). |
| `telegram-bot/` | #390 — the bot's second entrypoint (`node apps/backend/dist/telegram-bot.js`): its own env loader (token files by PATH only), a plain-`fetch` Bot API client, the console service client, the fixed message vocabulary and the two loops (long-poll `getUpdates`, feed sends with one `retry_after` retry). No DB, no gateway, no listener, no ServiceAccount token; the `telegram-bot.ts` entrypoint runs it as one singleton Deployment. |
| `audit.ts` | The audit seam (#194, ADR-015): the 44-event vocabulary, the reserved-key `auditWrite` emitter and `auditSystem` (#374's request-less system actor, written last as the literal `system`); the request actor is bound by the gate (§ Console authentication). |
| `apps/` | #113 (10.7) — the proxied-app surface: `prefix.ts` (the `/apps` path vocabulary + the raw target split), `exposure.ts` (the catalog → cached-status → endpoint decision, the per-agent decision cache, and the create/start warm-up adoption), `proxy.ts` (`node:https` + `ws` forwarding: session-cookie filtering, `Set-Cookie` path forcing, bare-hostname SNI/`Host`, Host-authority always `config.gateway`, no redirect following, no body rewriting) and `routes.ts` (the encapsulated `/apps/:agentId/*` plugin: streaming catch-all parser, per-request authorization, the 308 slash redirect, the per-agent in-flight cap and the websocket caps). |
| `upgrade.ts` | #113 — the ONE raw `'upgrade'` listener (moved out of `term/`): socket error handler, URL parse, decoded pathname, GET-only, table match, destroy for unknown prefixes, then the shared Origin rule; `/term/`, `/apps/` and (since #353) `/agent-channel/` push their entries; installed once by `registerRoutes` after every surface. Also the raw rejection helper (401/403/404/409/500/502/503), `REASON_PHRASES` and the bounded fresh-row lookup. |
| `security-headers.ts` | The console's security headers (#266): one app-wide `onSend` hook (registered in `createApp` before any route) sets the CSP, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY` on every reply — API, SPA document, `/assets` and the unified 404; the CSP is console-scoped so #113's proxied harness UI can get its own per-path policy; HSTS is the Route's (edge TLS). |
| `agents/` | Agent API, authorization matrix, lifecycle intents (the routes write `desired_state` and answer the durable projection; the `reconciler/` row owns the steps, #372), volume management, per-user agent caps (the count cap `limits.ts`/`createAgentWithinLimit`, #139; the DB `quotas` singleton + the running cap, #94; the kept-volume bound + the `agent_kept_volumes` ledger and its three routes `GET /api/kept-volumes`, `DELETE /api/kept-volumes/:pvcName`, `GET /api/admin/kept-volumes`, `kept-volume-routes.ts`/`limits.ts`, #143), the owner keep-running switch (`PUT /api/agents/:id/keep-running`, #374: clamped to `quotas.max_keep_running_minutes`, audited once), the pending network-request review (`network-requests.ts`, #111), its badge counts (`network-request-counts.ts`, a bounded 4-worker pool with eviction + DELETE-hook invalidate, #183) and the single-flight 3 s TTL `statusMap()` cache shared by the presence collector and the apps proxy (generation-gated lifecycle invalidation, warm-failure last-known stale-serve, #183 — the list route, the running cap and `GET /api/quotas` read the durable projection since #372); the per-agent config/delete mutex (`agent-lock.ts`, #179 — FIFO keyed lock, bounded `AGENT_LOCK_WAIT_TIMEOUT_MS` wait, holder-callees never re-acquire; lifecycle no longer takes it, #372); the DELETE path releases each credential's relay provider and profile before the volume and the row, and the credential POST joins the same lock (#176, ADR-012 amendment); a `deleteData=false` delete checks the owner's kept-volume bound before destroying anything, then orphan-labels the PVC, writes the ledger row and deletes the agent row (#143); #135 adds the owner/admin `GET /api/agents/:id/user-lookup` (exact, case-sensitive, no listing) and the batched `ownerName`/`principalName` decoration of principals the caller already reads (groups stay full paths) |
| `agents/presence/` | OSC 7501 tap parser, per-agent poll collector, read-time presence resolver (#201), the herdr-derived screen-manifest rule packs + evaluator as the fallback tier when the OSC tier is stale (#202); both tier writers CASE-guard the shared `agent_status.last_activity_at` state-word-change stamp the resolver projects (#204); #361 adds the session tier (`agent_status.session_state`/`session_kind`, migration 024): written from the session host's stored `status` events while its channel is connected, highest read-time precedence and never aged, cleared on an identity-checked channel close and for every row at console boot |
| `reconciler/` | #372 — the declarative lifecycle loop (ADR-018): `lease.ts` (the `FOR UPDATE SKIP LOCKED` claim, the boot-derived time lease sized above the full supported step envelope, its heartbeat for pathological scheduling, the holder-checked renew/finish — PostgreSQL is the cross-replica mutex), `steps.ts` (the pure desired-vs-observed action table, `converged`/`pending`/`start`/`stop`/`recreate`, over the existing runtime operations, plus #373's pure session-host supervision table) and `loop.ts` (1 s poll since #507 + route signal, 4-worker pool, the attempt bound 8 with a 2 s → 128 s exponential backoff then one hour, the upgrade seed that sweeps until its durable completion marker (`reconciler_state`) and inserts every agent that still lacks a runtime row). #373 adds the supervision path: a converged, observed-running row with no live channel waits a 20 s grace (`RECONCILE_CHANNEL_GRACE_MS`) and then gets one 5 s-bounded ensure exec, rechecked every 10 s (`RECONCILE_CHANNEL_RECHECK_MS`); the durable phase (`agent_runtime.channel_state`: `connecting`/`disconnected`/`connected`/`none`/`unavailable`) plus `next_attempt_at` carry the schedule across restarts, a connected channel suppresses the exec and resets the shared budget, and the bound records `session_channel_unavailable`. #374 adds the third path: `idle.ts` (the pure class/evidence/timing rule + the 30 s sweep) runs after the seed and before the claim, writes the warning deadline (`agent_runtime.idle_stop_at`) and, when due and unheld, the guarded system `setDesiredState` stop — the routes audit the committed intent, the loop's retries emit nothing, and a committed idle stop writes the one `actor: 'system'` line. Migrations `026-agent-runtime.sql`, `028-agent-runtime-intent-version.sql`, `029-idle-stop.sql` and `031-idle-baseline.sql` back the row. |
| `policy/` | Filesystem and network policy composition (pure functions, unit-tested); `offering-baseline.ts` (#366) validates an offering's declared OpenShell baseline against the platform composer — every mandatory grant retained, no added write path, `landlock.compatibility` at `hard_requirement`, and an empty `networkPolicies` map — refusing with `offering_unsupported`, never replacing the composed policy |
| `offerings/` | #365 (25.2) — Record Store offering resolution and validation: approved sources + the trusted discovery location from platform configuration (`sources.ts`), a bounded HTTPS fetch at a pinned 40-character commit with a mounted-Secret token, no redirects, a size cap/timeout and a repository+commit+path cache (`fetch.ts`), and definition validation against the vendored v0.2 schemas plus the contract's cross-field rules (`validate.ts`/`schemas.ts`, refusal rules only, never the offending values). #366 adds the deployment-dependent acceptance checks (`accept.ts`: a digest-pinned image on `offerings.approvedRegistries`, an enabled harness key) and the recorded release (`agentOfferingRelease` in the shared package: identity, source, image pin, resources/interface, baseline, skill revisions). No route yet; #367 serves `POST /api/agents/from-offering` |
| `credentials/` | Relay to providers, per-harness platform-profile composition (`profiles.ts`, pure), its regeneration (`refresh.ts`, #191 — the admin catalog-template PUT hook and the `credential-profiles` ops converge, content-compared against the live profile with its live `resourceVersion`) and the derived `needsReEntry` marker on the credential list, log scrubbing; the admin network ceiling enforced on credential hosts — create-time validation + compose-time all-or-nothing attach (#177; live-probe verdict on 0.1.5, not re-verified on 0.1.10: the provider profile governs connect-time egress, so these console-side checks ARE the ceiling enforcement, ADR-012) |
| `sessions/` | #353/#355 — the session layer. `channel.ts` owns `/agent-channel/<agentId>` (bearer verified as `sha256` against `agent_channel_keys` before the handshake; hello protocol 1, one live channel per agent (4414), a foreign agent `hello` closes 4413, an event for a session this agent does not have or whose content retention deleted answers a per-session `revoked` frame (#362), 256 KiB frame and token-bucket caps (4411/4412), resume acks and the at-least-once outbox flush; `command_ack` is agent-scoped), `channel-credential.ts` mints/rotates the `aj-channel-<agentId>` provider (console host + port, `/agent-channel/**`, `SESSION_CHANNEL_BINARIES`, `inference_capable: false`; hash-only row, migration `021`), `registry.ts` tracks live channels and (#373) the connected-since stamp supervision reads. #355 adds `routes.ts` (the eight-route authenticated session API: list/create/events/stream/messages/cancel/permission decision plus #362's owner-only session DELETE — 204, one `session.delete` audit line with ids only, per-session stream revocation and the per-session channel `revoked` frame; the list blanks `title` for non-owner admins and every content route answers `403 admin_metadata_only`; ADR-011 404s), `service.ts` (the exactly-once message flow: event + prompt command in one transaction, publish-before-202, flush on a live channel, delivered only on `command_ack`; #375: it reads the durable projection, wakes a stopped agent on a message through the idempotent running intent (`ensureRunning`), and keeps a cap-refused message as an undelivered outbox row), `bus.ts` (the in-process per-session publish/subscribe seam behind `SessionBus`, replaced by #271 behind the same interface) and `stream.ts` (the SSE stream: subscribe-before-backlog, `seq` de-duplication, `Last-Event-ID`/`?after=` resume, 15 s keep-alive, per-agent/per-user caps, revocation/shutdown final `revoked` frame). `index.ts` binds the stores and the API slice. The chat view (#359, `apps/frontend/src/chat/`) drives these routes and is mounted by `AgentPage` (#361); the sessions list and history UI is #362; #362 adds `retention.ts` (the hourly bounded content-expiry sweep: `deleteSessionContent` per session under the `'ajrt'` advisory lock, the cutoff re-checked in the delete transaction, a failed id excluded for the rest of the tick, counts-only log; the same tick also runs the #390 `channel_notifications` retention purge, independent of the bot and of the session setting) and the first-user-message title write, which rides the message transaction and never overwrites a supplied title. #376 adds the connect-time resume: after the resume acks, one synthesized `session_load` (catalog `sessionResume`) or `session_new` with `continuesFrom` continues the most recently active session, the outbox drain waits for that command's ack (30 s, then fail-open), and a `started` carrying `continuesFrom` replaces the stored harness id through `replaceHarnessSession`. #379 adds `files.ts` (the file-transfer broker: one transfer at a time per agent, chunked frames over the live channel with a 4-chunk download window and per-frame socket flush, capability from `hello.features`, one `file.upload` audit line per committed upload with sizes and counts only) and the three `/files` routes (list, download, raw-body upload) in `routes.ts`. |
| `term/` | The `/term/:agentId` surface on the one raw `'upgrade'` listener (Origin → ticket → binding, rejected before the handshake; the ticket consume is bounded at 2 s and fails closed with the raw 401, #101; #374's in-process attachment registry feeds the per-agent cap and the idle evidence) (re-authorizes the agent access decision at upgrade, #81); tmux + websocket bridge, starts the harness's effective catalog `defaultCommand` — else the compiled `HARNESS_CLI` word — on first attach (#69, in the agent's `HOME`, #81; #198), re-asserting the stored words and falling back (one warning per bootstrap; the presence tier never reads the row — its manifest logs carry counts and the `shell_panes` diagnostic only) on an unusable value (the shared `agents/presence/shell-commands.ts` tables also name the words the read path refuses); the live-revocation registry (`revocation.ts`, #150) |
| `admin/` | Catalog — the four CRUD routes (create only for a key the boot seed does not own, delete refused while agents reference it, #90/#199), the admin-only `updatedBy` provenance (#194) and a `profileTemplate` change that regenerates that harness's existing credential profiles in the same PUT (#191) — global network policy, the per-agent advanced policy panel (report + override), shared providers and volumes, quotas (the six per-user limits/settings, #94/#143/#374: the three caps plus the chat/terminal idle periods and the keep-running cap), and the Administration page's cross-owner *Kept volumes* panel (its routes live in `agents/`, #143) |
| `usage/` | #388 — usage metering: the route-facing store seam, the date/body validation and the two read routes plus the internal ingest route; SQL in `db/stores/usage-store.ts`. Counts only (invariant 9). |
| `shutdown.ts` | Cross-cutting: the SIGTERM/SIGINT handler (bounded drain, force-exit on overrun, #180) and `SHUTDOWN_GRACE_MS` — registered by `index.ts` after the listener is up |
| `maas-proxy/` | The translating proxy's own entrypoint (#230, #125): `maas-proxy.ts` boots a second Fastify instance (no DB, gateway, auth plugin or SPA) that serves `GET /health`, `POST /maas/v1/messages` and `POST /maas/v1/responses` only. `transform.ts` hoists inline `role:"system"` entries into the top-level `system` field (original bytes when nothing is hoisted); `responses-request.ts` translates a Responses request into one chat request; `responses-stream.ts` translates chat SSE into Responses SSE with exactly one terminal event; `server.ts` owns both routes' gates, the shared in-flight counter and the responses path's 60 s stream-idle bound, and #388's counts-only usage sniffing (messages JSON/SSE, the translator's captured usage) with a bounded in-memory day/model aggregate flushed every 15 s to the console's internal route. Bearer pass-through, no credential persisted; see § Inference wiring and deployment.md § MaaS translating proxy |
| `token-service/` | #389/#637 — the GitHub App token service (ADR-020, ADR-021): a second entrypoint of the console image (`token-service.ts`) that mints installation tokens from an App key mounted in one Kubernetes Secret. Connection loop (chart-listed, installation-wide) plus the per-agent repository-scoped path (#637, opt-in behind `tokenService.consoleUrl`): one token per agent narrowed to its granted repositories, polled from the console's `GET /internal/github-grants`, delivered into the `aj-github-<agentId>` provider slot with `updateProvider`. The sandbox only ever holds the provider placeholder. |

Implemented today (M7 + M6 onward; the current phase lives in
`docs/project/status.md`): `gateway/`, `db/`
(stores
`user-store` (the login snapshot, also the #135 exact username lookup and
the one-batch display-name read for principals already in a response), `oauth-state-store`, `agent-store`, `agent-config-store`,
`agent-credential-store` —
the `agent_config` + `agent_credentials` reference rows, #85; #77: `agents`
and `agent_shares` (group principals are exact full Keycloak paths —
`015` rewrites `name` → `/name` and CHECKs the leading `/`, #196),
visibility query, share replacement, admin listing
`listAllAgents`, `listOwnedAgents` (#94), the approved pending-rule rows #111 writes — `approved-rules-store` over `agent_approved_rules`; #90: `harness-store` over the
`harnesses` catalog table; #94: `quotas-store` over the `quotas` singleton; #91:
`global-network-policy-store` over the `global_network_policy` singleton;
and #92: `shared-registry-store` over `shared_providers` +
`shared_volumes` + `agent_shared_providers`; #201:
`agent-status-store` over `agent_status`; #143: `kept-volume-store` over
`agent_kept_volumes`; #101: `term-ticket-store` over `term_tickets`;
migrations
`001`–`017` (`008` the harness catalog, `009` the quotas singleton,
`010` the global network policy, `011` the policy overrides,
`012` the shared registries, `014` the kept-volume ledger, `015` the
full-path group-share rewrite, `016` the term-ticket table, `017` the
harness `updated_by` column)), `admin/` (#90: the
harness catalog — `GET /api/harnesses` (enabled only, the create modal's
read) plus the four `/api/admin/harnesses` CRUD routes behind
`requireAdmin`; #94: `GET /api/quotas` (any session, the caller's own
usage) and `PUT /api/admin/quotas` over the `quotas` singleton — the DB
supersession of the deploy-time `AGENT_MAX_PER_USER`, whose env stays the
seed/fallback while the row is unedited; the table is seeded at boot from `DEFAULT_HARNESS_CATALOG`
(`ON CONFLICT DO NOTHING`, so an admin edit survives a restart); deleting a
referenced row is refused (`harness_in_use`), disabling gates new creates
only — the create path refuses a disabled row (`400 harness_disabled`) and
the runtime keeps starting existing agents; the credential relay uses a
non-NULL `profile_template` as its provider profile's base, 9.4; #91: the
global network policy — `GET`/`PUT /api/admin/network-policy` over the
`global_network_policy` singleton behind `requireAdmin`, and
`policy/network-ceiling.ts`'s TTL provider (15 s, `invalidate()` on the
admin write) that feeds all four ceiling consumers: the effective-policy
report, the PUT-config live apply, create/recreate and the pending-review
projection — so an admin edit needs no redeploy, while the deployment
default (`AGENT_NETWORK_GLOBAL_ALLOW`, the chart's
`networkPolicy.globalAllow`) stays the fallback until the first save), `auth/`, `agents/` (#78: the
agent API and its authorization helper `loadAgentForUser`, routes in
[`api.md`](api.md) — #85 adds `GET`/`PUT /api/agents/:id/config`;
issue #79: `agents/volumes.ts` — the per-agent PVC
lifecycle over a `node:https` Kubernetes REST seam), `policy/`
(#79: the per-agent filesystem policy composer `filesystem.ts`; #86
(9.3): the network composition + ceiling `network.ts`, the effective-policy
route `GET /api/agents/:id/effective-policy`, and the live apply on the
PUT config path; #111 (9.8): the pending network-request review
`agents/network-requests.ts` (GET + approve/reject over the gateway
drafts — endpoint hosts normalized with `normalizeAgentHost` before the
ceiling check and the record, hosts the composer refuses (IP literals,
wildcards) listed as `unsupportedHosts` and refused 400 for every caller,
the CALLER's admin flag as the ceiling bypass, a decided-meanwhile
`FAILED_PRECONDITION` mapped to 409, `decided` on the decision
response (chunk id, rule name, ceiling verdict and blocked hosts, and the
chunk's `origin` — a denial approval is live, an advisor approval is
recorded but does not take effect), and #178's every-caller 400
`network_request_unapproved_field`
when a proposed endpoint carries any field outside the composer's
emitted shape (the ALLOWLIST verdict — the composer's shape is
`{host, port(s), protocol '', tls UNSPECIFIED, enforcement ENFORCE,
access UNSPECIFIED, no rules, no allowedIps, advisorProposed}` — except
one correlated L4 shape: a plain host:port endpoint (`protocol ''`) may
carry `enforcement UNSPECIFIED`, the gateway's own draft shape, accepted
after the #249 live probe showed the approved rule still blocks other
egress (`lessons.md` § OpenShell 0.1.11; ADR-012 § Amendment
2026-12-02))), the badge counts
`agents/network-request-counts.ts` (TTL cache over `getDraftPolicy`, one
warn per failing read per sweep), #93 (10.4): the admin advanced policy
panel — `admin/policy.ts`'s `GET /api/admin/agents/:id/policy` (the
composed fs/landlock + `network_policies` report in one proto-camelCase
dialect, per-host origins incl. the advisor source, the #91 ceiling-
provenance block, the gateway-history + console-row audit join, the
prover verdicts verbatim) and `PUT /api/admin/agents/:id/policy-override`
(raw YAML validated by the pure `policy/override.ts` against the proto
shape + the S2 constraints; a `network_policies` section refused — the
override replaces filesystem/landlock/process only and applies at the
next recreate; migration `011-agent-policy-overrides.sql` plus the
additive `agent_approved_rules.origin` column; `gateway/client.ts` gains
the raw workspace-scoped `getDraftHistory` — no requestId, the proto
request has none),
and `agent_approved_rules` (migration `007`, the
`approved-rules-store.ts`) — the rows #86's composer reads at the
create compose, the effective-policy report and the PUT live apply;
issue #171 hardens that read side: an approved row the composer cannot
represent (an IP literal, a `*.` wildcard, a port outside 1–65535) is
dropped and reported through a caller-supplied callback — a warn naming
the agent and host at each composition site, log-only — instead of
failing the composition, while the baseline/agent fail-loud throws stay,
and the approve route refuses with 409
`network_request_rule_budget_exceeded` any approval whose ceiling-blind
projected composition would exceed the 512-rule budget, for every caller,
nothing recorded), `term/` (with the harness bootstrap in
`term/bootstrap.ts`, #69), `credentials/` (#87: the credential relay —
`profiles.ts` per-harness provider-profile generation from the shared
`HARNESS_BINARIES` table, `validation.ts`, `scrub.ts` (the pino log
scrubber), `routes.ts` (`GET`/`POST`/`DELETE
/api/agents/:id/credentials`), `store.ts`), and
`launch/inference-env.ts` (#70), which derives the per-harness MaaS
env, composed into the inline create spec by `agents/runtime.ts` (#80).
Agent ids are caller-generated UUIDs, names unique per owner, strangers'
visibility resolved by `listVisibleAgents` / `resolveAgentAccess`
(owner / shared; the API overlays admin and answers strangers 404,
ADR-011 amendment of 2026-10-23). `ops/` (#118) is
not a server module: `node dist/ops/cli.js
<profiles|status|orphans|credential-profiles|settings [--check]>` is a
one-shot operator tool run inside the console pod by `infra/dev-install`,
converging the platform provider profiles (and, since #112, the two
gateway-global advisor settings) through the same `gateway/` facade.
`orphans [--delete]` (#176) lists leaked relay providers/profiles against
`agent_credentials` and `shared_providers`, dry-run by default (§
deployment.md "Operator runbook: orphaned relay providers");
`credential-profiles` (#191) also reads the database, converging relayed
credentials' `aj-*` platform profiles; sandbox templates no longer exist (#80, ADR-014 amended);
`templates` is not a CLI subcommand.

## Offering provisioning (#367)

`POST /api/agents/from-offering` is the one provisioning entry point: a
Record Store v0.2 offering document (or a reference to one in an approved
repository at a full commit) plus a name, task inputs, an optional first
task and a per-owner idempotency key. The request hash covers the offering
form, name, inputs and first task and excludes the key; migration 027's
`provision_requests` row (unique per owner + key) is the only cross-request
gate, and the per-agent lifecycle lock is taken later by the runtime. The
route validates and accepts the offering (enabled harness, approved
digest-pinned image, supported interface, baseline checked against the
platform policy, every required organization binding resolvable), creates
the agent with its recorded release (the document's SHA-256 and
`source: unverified` for a supplied form, the verified repository/revision/
path for a reference), provisions the PVC, attaches the offering's shared
providers through the same #342 attachment guard the shared-providers PUT
uses, writes the offering's allowed hosts under the admin ceiling (a
ceiling-refused host is never written; the gateway's draft flow surfaces it
as a pending network request when the sandbox needs it) and starts the
agent when no required connection is missing (the auto-start runs the same
`checkRunningCap` as the start route; a cap refusal is that route's 409
with the agent created and stopped, and a runtime start failure is recorded
and reported as a `start` setup entry). Hosts the admin ceiling refused are
recorded on the agent (`offering_pending_openings`) and reported as
`network-opening` entries: the console has no API to create a gateway
draft, so the existing denial/advisor draft flow is the request path when
the sandbox needs one, and the composer never grants a refused host.
`GET /api/agents/:id/setup` reports the missing entries by connection id,
kind, binding ref and refused host — never a value. The offering's display
name and role are recorded on the agent at provisioning (`offering_name`/
`offering_role`, migration `037-agent-offering-labels.sql`, #380) and ride the
release object as `offering.name`/`offering.role`; a pre-037 agent carries
neither and is never backfilled — the Agents home falls back to the harness key
and the description. Both routes are on the
delegated-bearer allow-list; an unsupported offering answers 422 with every
refused requirement named. The idempotency ledger row is `pending`,
`created` or `failed`: the winner publishes `created` with the agent id only
after every durable step and the start attempt, so a concurrent duplicate
waits (bounded) and then answers `provisioning_in_progress`, never a read of
a half-provisioned agent; a `created` replay is a pure read; a deleted
agent's key answers "use a new key"; a failed pre-create attempt may be
taken over by exactly one retry; a `pending` row whose heartbeat is older
than the lease is a crashed winner and may be taken over the same way, while
a fresh `pending` answers in-progress. A `holder` fencing token makes publish
and rollback compare-and-set on the attempt, so a stalled original cannot
publish or delete over a takeover; adopted agents are allowed only on the
same ledger row; a provider attach or runtime start failure after the commit
keeps the published agent with `provider`/`binding` or `start` setup entries
(the same key resumes that step), every mutating step re-verifies the attempt holder (a lost lease aborts with
no side effects), a consistency failure first claims its rollback (holder
CAS that keeps the row/hash; a lost lease never deletes), a host-write
failure keeps `created` plus a `hosts` entry and its resumed write starts
the agent while keeping the re-derived `network-opening` marker,
adoption uses the row's recorded intended agent id (never a name lookup), and
a cap refusal keeps `created` plus a `start` setup entry. The provider attach takes the per-agent
lock (the shared-providers PUT's discipline), saving the last required
credential restarts a ready stopped offering agent (cap-aware), and an
unresolved required binding answers the spec's `binding_unresolved` code.

The first real, non-coding example lives in the repository:
`examples/offerings/data-analysis/agent.yaml` (#382). It is a chat-only
data-analysis assistant on `hmbox` with no network opening (empty
`networkPolicies`, empty `allowedHosts`, no additional-host requests) and one
required organization binding, `org-model-default`, so the user is never asked
for a key. Its behaviour ships as two commit-pinned skills (CSV/XLSX profiling
and a self-contained HTML report with a matplotlib chart); the hmbox image
carries the matching pinned data software behind `/usr/local/bin/data-python`
(`images/hmbox/software.lock.yaml`). The offline
`apps/backend/src/__tests__/example-offering.test.ts` validates the document,
its paths, its skill pins and the manifest/Containerfile agreement, and
`provision-routes.test.ts` creates it through `POST /api/agents/from-offering`
against the existing fake gateway. The live row is owned by the M27 gate and
requires the deployment to approve the private repository as an offering
source with a mounted read-only token (`offerings.sources` /
`offerings.sourceToken`) and to register `org-model-default` as a shared
provider.

## Save points and the memory remote (#381)

The hmbox image runs the Hermes agent with `$HERMES_HOME=/sandbox/home/.hermes`
on the agent volume; `hmbox-init` makes that directory one git repository
(idempotently: `git init`, the fixed `.gitignore`, `memories/`). The catalog
row's `memoryDir` (migration `038-harness-memory-dir.sql`, `.hermes` for
hmbox, `null` for every other harness) selects that directory; no remote
storage, snapshot resource or second volume is introduced. The session
host (`apps/session-host/src/memory.ts`) commits after each turn that changed
the tree — subject `turn <sessionId> <n>`, fixed committer identity, no
content — and stages only `memories/`, `SOUL.md` and real marker-less
directories under `skills/`; the managed offering-skill store lives inside
that tree (#368) and is never versioned. `list`, `revert` and `tag` run as
serialised git commands in the host; `revert` restores the tree and adds one
commit (history kept, nothing rewritten). The backend broker
(`sessions/memory.ts`) carries the frames; `agent_memory_remote` (migration
039) stores only `{url, credential_name, last_push_at, last_error_code}` —
never a credential value (invariant 3). A push hands the relayed value to the
git child through its environment only.

`apps/session-host/src/archive.ts` is the tar codec behind the archive
routes: a hand-rolled ustar writer/reader with no new dependency, regular
files and directories only (links, devices and PAX/GNU extension headers are
refused), a size cap in both directions and a temp-directory + rename import
through the verified target descriptor. There are no storage snapshots, no
`VolumeSnapshotClass` and no ReadWriteMany volume in this path.

## GitHub access from the agent (#389, #637–#639, M43)

An agent that works around the clock cannot use a static token whose owner
must rotate it: a GitHub App installation token expires within an hour by
GitHub's own rule. The token service (`token-service/`, ADR-020) is the
**only** holder of the Apps' private keys: a second Deployment of the console
image, one replica, no database, no Kubernetes API access, no Service, no
Route, whose one existing Secret is mounted at `tokenService.keyDir` and read
into memory at boot. The keys and every minted token are registered with the
credential log scrubber; neither ever reaches a chart value, an env value, the
database, a sandbox spec or a log line.

The connection loop is per **connection** (one GitHub App installation): mint
an RS256 App JWT, exchange it at `POST /app/installations/{id}/access_tokens`,
deliver the ≤1 h token into one OpenShell provider instance under the configured
credential-key names with `credentialExpirationTimes` = GitHub's `expires_at`
(`createProvider` the first time, `updateProvider` in place afterwards), then
re-mint when at most `tokenService.renewBeforeMs` remain; each connection has
its own wake-up shortened to its renewal point and the loader refuses a lead
below twice the poll. Each connection is isolated: one failure is logged with
its fixed code and retried on the next poll without touching the others, and a
slow delivery for one never delays another.

Ownership is split by design (ADR-012): the token service owns the credential
value, the console owns the **binding** — an admin registers the instance
(`POST /api/admin/shared-providers`) and an owner attaches it
(`PUT /api/agents/:id/shared-providers`), unchanged. The sandbox only ever
holds the provider placeholder (`openshell:resolve:env:<NAME>`).
`tokenService.profile` selects the OpenShell profile id (default
`github-https`) and each connection's `credentialKeys` (default
`["GIT_TOKEN"]`) can deliver the same token under up to four env-var names, so
`git` and the API can use different names without a second credential.

Since M43 (ADR-021) the service ALSO runs a **per-agent, repository-scoped
path**, opt-in behind `tokenService.consoleUrl` (empty renders the pre-#637
object set byte-identically). One token per agent, narrowed to the
repositories that agent was granted, renewed on its own schedule with no
operator step after the App is installed:

- the console records which installations belong to which signed-in user
  (`github_installations`, after an App OAuth round-trip proves ownership via
  `GET /user/installations`; the one-time user token is dropped immediately),
  and grants `(agentId, installationId, repository)` triples
  (`github_repo_grants`; invariant 8 owner-or-admin, one audit line per
  write with ids only);
- the token service polls the console's internal `GET /internal/github-grants`
  projection (OIDC client-credentials bearer; `AUTH_DELEGATED_AUDIENCE` /
  `AUTH_DELEGATED_CLIENTS`; no new unauthenticated route) and mints with
  `repositories: [{id}]` — GitHub refuses repositories outside the
  installation at mint time with a fixed code, never a token that overreaches;
- delivery is into the `aj-github-<agentId>` provider slot the console composed
  at sandbox create (sentinel credential, injected under `GITHUB_TOKEN` by
  the profile's `env_vars`, value never in the spec). After a grant the next
  mint lands on the same slot via `updateProvider`; removing the last
  App-mode grant stops renewals and deletes the provider instance after two
  consecutive empty polls;
- `git` inside the sandbox runs a credential helper
  (`/usr/local/bin/git-credential-jukebox`) that asks the session host over a
  unix socket; the host relays `github_access_request` (`owner/repo` only —
  invariant 9) over the channel. The console resolves the request to
  `allowed` / `needs_grant` / `not_in_installation` / `app_not_installed` /
  `waiting_for_org_owner` / `not_possible` and pushes `github_access_reply`;
  `pending` keeps the helper waiting (bounded). A PAT, once relayed through
  the card (#641), rides the same slot and provider path.
- the agent acts as the App bot; the harness's commit hook adds the user as
  `Co-authored-by` on App commits and stays silent in PAT mode.

The deployment's App is separate from the orchestra Apps (ADR-021 § 6). The
end-to-end operator guide (create the App, Secrets from files, chart values,
gateway prerequisites) lives in
[`deployment.md`](deployment.md#the-deployments-github-app-for-interactive-access-642-m43-438);
[`user-github-access.md`](../user-github-access.md) covers the user-facing
card. Revocation is expiry for App tokens; removal of a grant shortens the
next token; GitHub's `expires_at` bounds the live one. Live verification of
the interactive path is owner-gated and OWED (deployment.md § The deployment's
GitHub App for interactive access); the orchestra connection loop likewise
remains OWED.

## Audit logging

Every audited route writes exactly one structured `audit` line after its
commit — on the success path, or on a committed-then-error path (502 or
500, below; ADR-015, #194, #275). A post-commit failure that pre-empts the
line is a bug (#275), not a sanctioned exception:
`{ audit: true, event, …target fields }` at `info` with `msg: 'audit'`. The
actor rides the auth gate's child-logger binding (§ Console authentication
below): every line a
handler writes — and Fastify's own completion line — carries `actor` (the
Keycloak `sub`), `actorName` (the session username) and `admin`; a
delegated bearer request adds `via` (the calling client's `azp`, #364) and
always binds `admin: false`. A refusal
that committed nothing emits nothing: its answer and its existing warn/error
lines stand.
The Telegram channel adds five audited events (#390): `channel.link_code`
`{agentId}`, `channel.link_claim` `{claimId, agentId, userSub,
telegramUserId}`, `channel.link_confirm` `{agentId, claimId,
telegramUserId}`, `channel.link_deny` `{agentId, claimId}` and
`channel.unlink` `{agentId, linkId}` (only when the DELETE removed a row).
The service claim's line carries the gate's service actor binding
(`actor: 'service:telegram-channel'`, `admin: false`, `via:
'telegram-channel'`). The code, the bot token, the service token, the
Telegram username and every message never enter a line (invariants 3 and 9).

A **committed** mutation whose live half failed still audits — the durable
write is the thing being recorded: `network.revoke` (the stored row is
deleted before the apply, so the revocation is durable even when the sandbox
still holds the rule; `applied` names the outcome) and `agent.config` with
`outcome: 'live-apply-failed'` and the committed host count. The
`agent.recreate` route audits the committed intent only (its
`outcome: 'create-failed'` variant is retired — ADR-015 amendment, #372):
the generation bump is the durable fact, and a failed delete, a lock-wait
expiry, an ownership conflict or a vanished row emits nothing. Two
post-commit steps that could pre-empt a line are ordered or guarded so they
cannot (#275): the config PUT's applied branch (the re-read and stamp) and
its final response read run inside one guard that emits `agent.config` with
the committed host count before rethrowing (the answer stays today's 500),
while the pending `config_version` bump keeps its log-and-continue and
cannot lose the line; and the shared-providers PUT writes
`agent.shared-providers` immediately after the committed replace, before the
`config_version` bump whose failure is likewise an unchanged 500.

| Event | Route | Target fields |
|---|---|---|
| `harness.create` | `POST /api/admin/harnesses` | `harness` |
| `harness.update` | `PUT /api/admin/harnesses/:key` | `harness`, `fields` (submitted field names; includes `interfaces`, `sessionCommand` and `sessionResume` when submitted) |
| `harness.delete` | `DELETE /api/admin/harnesses/:key` | `harness` |
| `quotas.update` | `PUT /api/admin/quotas` | `fields` (submitted field names) |
| `global-policy.update` | `PUT /api/admin/network-policy` | `mode`, `allowedHosts`, `blockedHosts`, `pushStatus`, `pushCandidates`, `pushApplied`, `pushNotApplied` (counts/outcomes) |
| `policy-override.update` | `PUT /api/admin/agents/:id/policy-override` | `agentId` |
| `shared-provider.create` | `POST /api/admin/shared-providers` | `provider` |
| `shared-provider.delete` | `DELETE /api/admin/shared-providers/:providerName` | `provider` |
| `shared-volume.create` | `POST /api/admin/shared-volumes` | `pvc` |
| `shared-volume.delete` | `DELETE /api/admin/shared-volumes/:pvcName` | `pvc` |
| `agent.create` | `POST /api/agents` | `agentId`, `harness` |
| `agent.provision` | `POST /api/agents/from-offering` | `agentId`, `offeringId`, `offeringVersion`, `outcome` (never the document, inputs or task text) |
| `agent.update` | `PATCH /api/agents/:id` | `agentId`, `fields` (submitted field names) |
| `agent.config` | `PUT /api/agents/:id/config` | `agentId`, `allowedHosts` (count), `outcome` (committed-then-502 path only) |
| `agent.delete` | `DELETE /api/agents/:id` | `agentId`, `deleteData`, `credentialProviders` |
| `agent.shares` | `PUT /api/agents/:id/shares` | `agentId`, `userShares`, `groupShares` (counts) |
| `agent.start` | `POST /api/agents/:id/start` | `agentId`, `status` |
| `agent.stop` | `POST /api/agents/:id/stop` | `agentId`, `status` (`reason: 'idle'` and `actor: 'system'` for the idle-stop emitter, #374) |
| `agent.keep-running` | `PUT /api/agents/:id/keep-running` | `agentId`, `minutes` (effective), `enabled` |
| `agent.recreate` | `POST /api/agents/:id/recreate` | `agentId`, `generation`, `status` |
| `agent.shared-providers` | `PUT /api/agents/:id/shared-providers` | `agentId`, `count` |
| `credential.create` | `POST /api/agents/:id/credentials` | `agentId`, `credentialName`, `providerName`, `envVar`, `hostCount` |
| `credential.delete` | `DELETE /api/agents/:id/credentials/:credId` | `agentId`, `credentialName`, `providerName` |
| `network.approve` | `POST /api/agents/:id/network-requests/:chunkId/approve` | `agentId`, `chunkId`, `ruleName` |
| `network.reject` | `POST /api/agents/:id/network-requests/:chunkId/reject` | `agentId`, `chunkId`, `ruleName` (never the reason text) |
| `network.revoke` | `DELETE /api/agents/:id/approved-rules/:host/:port` | `agentId`, `host`, `port`, `removedRows`, `applied` |
| `volume.purge` | `DELETE /api/kept-volumes/:pvcName` | `pvcName`, `ownerSub` |
| `session.create` | `POST /api/agents/:id/sessions` | `agentId`, `sessionId` |
| `session.message` | `POST /api/agents/:id/sessions/:sid/messages` | `agentId`, `sessionId`, `textBytes` (never the text), `woke` (present only when this message committed the wake intent) |
| `session.cancel` | `POST /api/agents/:id/sessions/:sid/cancel` | `agentId`, `sessionId` |
| `session.delete` | `DELETE /api/agents/:id/sessions/:sid` | `agentId`, `sessionId` |
| `session.permission` | `POST /api/agents/:id/sessions/:sid/permissions/:requestId` | `agentId`, `sessionId`, `requestId`, `option` (the decision, or `expired` for the timeout sweep) |
| `file.upload` | `POST /api/agents/:id/files` | `agentId`, `sessionId`, `bytes`, `count` (never the path, the file name, the digest or the content) |
| `file.export` | `GET /api/agents/:id/files/export` | `agentId`, `bytes` (a read, emitted once the stream completed; never a path) |
| `file.import` | `POST /api/agents/:id/files/import` | `agentId`, `bytes`, `entries` (never a path or content) |
| `save_point.revert` | `POST /api/agents/:id/save-points/:commit/revert` | `agentId`, `commit` (12-char), `outcome` |
| `save_point.tag` | `POST /api/agents/:id/save-points/:commit/tag` | `agentId`, `commit` (12-char), `tag`, `outcome` |
| `memory.remote.set` | `PUT /api/agents/:id/memory-remote` | `agentId`, `haveUrl`, `haveCredential`, `outcome` (never the URL) |
| `memory.remote.push` | `POST /api/agents/:id/memory-remote/push` | `agentId`, `haveUrl`, `haveCredential`, `outcome` |
| `github.grant` | `POST /api/agents/:id/github-grants` | `agentId`, `installationId`, `repositoryId` |
| `github.grant-remove` | `DELETE /api/agents/:id/github-grants/:repositoryId` | `agentId`, `repositoryId` |
| `github.resolve` | `POST /internal/github-grants/resolve` | `agentId`, `resolved` (count of open requests the delivery landed; never the repository name) |

Seven unsafe routes are deliberately **not** audited (three route exemptions
plus the four-row transport class of #113):

| Route | Why |
|---|---|
| `POST /api/auth/logout` | Session teardown with no target and no durable change; a public route, so it carries no actor binding. |
| `POST /api/agents/:id/term/ticket` | Not a write: a bounded (30/min/user) single-use ticket whose attach re-authorizes at the upgrade. |
| `POST /internal/usage/maas` | #388 internal metering ingest: a system-to-system caller outside `/api` with no user actor; counts and ids only, idempotent on the batch id. The proxy's own `maas-proxy usage flush` line (counts/status only) is the trail. |
| the four unsafe `/apps/:agentId/*` methods | #113 transport pass-through: a body the console never parses is forwarded to agent-controlled code; there is no console state to name without interpreting it, and its path/query/body are free text. The gateway's own endpoint/request lines are the trail (ADR-015 amendment 2026-11-30). |

The fourth exemption class (the internal usage ingest) is a system-to-system
caller with no user actor and no content: counts and ids only, idempotent on
the batch id. The proxy's `maas-proxy usage flush` line carries counts and a
status, never a body, a bearer or upstream text; it is named in
`__tests__/audit-coverage.test.ts` like the transport class.

**Never in an audit line** (invariant 3): credential or env values, tokens,
cookies, session tickets, request bodies, headers, free-text rejection
reasons or whole `Agent`/config objects — names, keys, ids, counts, booleans
and outcomes only (`AuditValue` makes an object literal a compile error).
`__tests__/audit-coverage.test.ts` asserts that every unsafe route
registered on the console app instance maps to exactly one event or one
exemption (47 + 7 = 54 today), so a new write route cannot ship silent.
`session.permission` has one documented non-route emitter: the permission
timeout sweeper writes one line per expiry (`option: 'expired'`, no actor
binding — the sweep has no actor). The reconciler (`reconciler/`, #372) is
the other background loop and deliberately emits **no** audit lines: the
route audits the committed lifecycle intent once, and the loop's retries are
not commits (ADR-015 amendment 2026-12-06). #374 adds the one documented
request-less emitter: a committed idle stop writes `agent.stop`
`{ agentId, status, reason: 'idle' }` with `actor: 'system'` via
`auditSystem` (ADR-015 amendment 2026-12-06); observations, retries and
failed guarded writes emit nothing. Neither loop is a route, so the
route↔event bijection is unchanged.

Reads are outside the contract: `GET /api/agents/:id/user-lookup` (#135) is
a rate-limited, exact-match principal read that commits nothing and writes
no audit line (`api.md` owns its contract).

## Usage metering (#388)

Admins-first metering (owner decision 2026-12-03): two feeds write ONE
rollup, `agent_usage_daily` (migration `045-agent-usage.sql`), and the
Administration page reads it. Counts only (invariant 9): the columns are
the UTC day, source, agent key/id, owner sub, harness, model, input/output/
total tokens and turns — no prompt, answer, tool payload, file path or
request body can land there (the DB integration test pins the exact column
list).

- **Primary feed (session).** A stored `usage` session event upserts the
  rollup inside the SAME transaction as the event, in `appendSessionEventTo`'s
  new-row branch only: a duplicate `host_event_id` rolls the whole
  transaction back and never reaches the upsert, so replay is exactly-once
  with no cursor, dedup table or worker. The attribution (`agent_key`,
  `agent_id`, `owner_sub`, `harness`) comes from a `sessions JOIN agents`
  read, never from the event payload; the payload contributes only the token
  counts and the model id (`unknown` when absent). Fractional/negative wire
  values are truncated and every count is clamped to the bigint-safe maximum
  (`USAGE_MAX_COUNT`, `Number.MAX_SAFE_INTEGER`) in TypeScript, and the
  upsert SATURATES every stored accumulation — `LEAST(column +
  EXCLUDED.column, bound)`, tokens at the safe maximum, `turns` at the
  PostgreSQL `integer` maximum — so neither a malformed or hostile count (a
  finite `1e21`, say) nor two individually valid contributions can fail the
  insert, roll back the event that carried it, or push a stored counter past
  the documented range; `turns` is the literal 1 (one event = one turn).
- **Secondary feed (MaaS proxy).** The translating proxy sniffs the upstream
  body it already relays (messages path: non-streaming JSON and SSE, a
  passive read that never alters the bytes; responses path: the translator's
  already-captured usage via a callback — never a second parse), meters only
  2xx turns, and keeps a bounded in-memory aggregate keyed UTC day + model.
  Every 15 s and on shutdown it POSTs `{ batchId, counts }` to the console's
  internal `POST /internal/usage/maas`, authenticated by the mounted file
  secret. A drained aggregate is split into POST-sized chunks first — at most
  65,536 bytes of UTF-8 JSON each (`USAGE_INGEST_MAX_BATCH_BYTES`, half the
  console's 128 KiB parser limit) and each with its own batch id — so a batch
  can never exceed the body limit and be retried forever; the 256-count cap
  stays the second bound. Every count is clamped to `USAGE_MAX_COUNT` at the
  sniffer, the responses callback and the aggregate (a sum included), and the
  ingest upsert saturates the stored sums the same way (`LEAST`; `turns` at
  the `integer` maximum), so a hostile finite `1e21` cannot serialize as
  `1e+21` and be rejected by the parser with a 400, and two individually
  valid batches cannot overflow a row; the batch id is the retry key: a
  failed flush is retried unchanged and a duplicate id commits nothing
  (`{ accepted: 0 }`), so a lost HTTP response cannot double-count.
  Completion is model-level and
  **unattributed** (D1: `agent_key = ''`, no agent/owner/harness) — per-agent
  proxy attribution needs a per-agent proxy URL and is a follow-up.
- **History after deletion.** `agent_id` is `ON DELETE SET NULL`;
  `agent_key`/`owner_sub`/`harness` are snapshots, so deleting an agent (or
  its sessions/events) keeps the metered history. Rollups are NOT subject to
  session-event content retention.
- **Reads.** `GET /api/usage` returns the caller's own rows
  (`owner_sub = session sub`, grouped by day+agent+model) to any session;
  `GET /api/admin/usage` (administrator) aggregates by user, agent, harness,
  model or day over at most 366 inclusive days, and includes the
  unattributed proxy rows only for the model and day groupings where they
  are meaningful. Both reads are saturation-safe: the admin groupings sum
  `turns` as `bigint` (never back to `int`) and token sums as `numeric`, and
  every returned count — own rows included — goes through ONE saturating
  `Number(text)`-then-clamp converter, so a large durable row or aggregate
  can never throw a read. The Administration page's *Usage* panel renders
  the admin read (both themes), with a totals line, a compact proportional
  bar chart beside the row list (decorative, `aria-hidden`; the list is the
  accessible rendering), a client-side CSV export and an "unattributed
  (MaaS proxy)" hint.
- **Audit.** The internal ingest is the fourth ADR-015 exemption class (a
  system caller, no user actor, counts only, idempotent): no `audit` line,
  and the proxy's counts/status-only flush line is the trail.
- **Residual surface.** The console Service is the edge the public Route
  terminates, so `POST /internal/usage/maas` is reachable from outside the
  cluster. The only control is the bearer: at least 32 random bytes, read
  from the mounted file, compared in constant time; a constant 404 when
  unconfigured; and a counts/ids-only body with no read primitive, so a
  leaked secret can forge token counts but can neither read nor write
  content. Limiting the path to the proxy pod with a NetworkPolicy is the
  deployment-level hardening, not a code gate.
- **Configuration.** `usage.ingestSecret.secretName`/`.secretKey` +
  `usage.mountPath` mount an existing Secret by name into both pods; the
  env carries only the file PATH (`USAGE_INGEST_SECRET_PATH`, and the
  proxy's `USAGE_INGEST_URL`). Empty `secretName` (the default) is OFF: the
  console route answers a constant 404 and the proxy starts no flusher.
  `USAGE_FLUSH_INTERVAL_MS` is the proxy's compiled 15 s default, not a
  chart key.

Budgets, caps, alerts, per-agent model allowlists and anything in the users'
chat UI are explicitly out of scope.

## Console authentication

Implemented in M7 (#74; decisions in ADR-011 and its 2026-10-22
amendment; realm setup in
[`keycloak-configuration.md`](keycloak-configuration.md)).

- **Login** — `GET /api/auth/login` stores a one-time `state` row
  (PKCE verifier + nonce) in `oauth_states`, sets the same `state` in
  an HttpOnly cookie scoped to the callback path and redirects to
  Keycloak; the table is hard-capped at 1000 rows by an insert-and-trim
  (soonest-to-expire dropped first, #105 — a row is cross-pod state, so the
  bound has to live in the table), and the login also sweeps expired
  `oauth_states` and `term_tickets` rows (fire-and-forget).
  `GET /api/auth/callback` compares the two, consumes
  the row, exchanges the code (public
  client, or `client_secret_basic` when `AUTH_CLIENT_SECRET_PATH` is
  set), verifies the ID token against the realm JWKS, upserts the
  `users` row and sets the session cookie. Errors land the browser on
  `/?auth_error=<code>` (the SPA shows it on the login page); a repeated
  query parameter (`?code=a&code=b`, same for `state`/`error`) is a
  malformed request and answers the unified 400 `invalid_callback` body
  instead — no redirect, no cookie change (#105).
- **Session** — a stateless HS256 JWT (`iss=agents-jukebox`,
  `aud=agents-jukebox-session`, `AUTH_SESSION_HOURS`, default 8) in the
  HttpOnly, `SameSite=Lax` cookie `aj_session` (`Secure` behind TLS),
  carrying `sub`, username, email and groups. No refresh, no
  server-side revocation; the SPA never sees the token. Admin = member
  of `AUTH_ADMIN_GROUP` **as a full path**
  (`/agents-jukebox-admins`) in the ID token's `groups` claim, an exact
  match — a nested `/teamX/agents-jukebox-admins` matches nothing
  (#196); a warning is logged when the claim is missing and another (a
  count only) when the entries are short names. After a realm mapper
  flip every existing cookie keeps its login-time short names until
  re-login (bounded by the session lifetime), which the #196 cutover
  makes immediate by rotating the session secret
  (`deployment.md` § Full-path group claims cutover). `POST
  /api/auth/logout` clears the
  cookie and returns Keycloak's end-session URL (no `id_token_hint`, so
  Keycloak ≥ 18 asks for confirmation).
- **Allowed groups (#627)** — optional `AUTH_ALLOWED_GROUPS` (full group
  paths, exact match; administrators always allowed; absent = everyone the
  realm authenticates). One pure check, `mayUseConsole`, runs where a person
  becomes a principal: the sign-in callback (before the `users` upsert; the
  refusal lands on `/?auth_error=group_required` and clears an older
  `aj_session` cookie, #632), the `authenticate`
  decorator (every cookie request, including `/apps` HTTP), the delegated
  bearer branch (before its upsert) and the `/apps` WebSocket upgrade. The
  code is `group_required` everywhere. Exempt: the Telegram channel service
  credential (a service), `/term` tickets (minted only through a gated
  route; a ticket minted just before a restart that turns the setting on
  lives at most 30 s), `/agent-channel` and the usage ingest. A refusal does
  not stop the person's running agents or Telegram link (see the
  configuration page). console-next's sign-in popup lands on the classic
  `/?auth_error=group_required`; that page posts the code on a same-origin
  `BroadcastChannel` so the console-next tab shows the refusal. Configuration:
  [`keycloak-configuration.md`](keycloak-configuration.md#who-may-sign-in-627).
- **Gate** — one global `onRequest` hook, fail-closed: a request is
  `/api` if its raw path, its percent-decoded path or its matched route
  is under `/api`; only six exact routes are public (`/api/health`,
  `/api/ready`, `/api/auth/{info,login,callback,logout}`), and only when
  all three forms equal the route. Without auth configured every protected
  route answers 401 (the backend also refuses to start without a complete
  `AUTH_*` block). Unsafe methods additionally need an `Origin` equal to
  `AUTH_PUBLIC_URL` (or `Sec-Fetch-Site: same-origin`), else 403
  `origin_mismatch`. Every refusal (the gate, `authenticate`, `requireAdmin`,
  the bearer and channel branches, the `/apps` handlers) returns the reply, so
  the request stops there even if an `onSend` hook waits; a session cookie
  without a `groups` array is not a session (401) (#632). After
  `authenticate` succeeds the gate rebinds
  `request.log` and `reply.log` to one child logger carrying `{ actor,
  actorName, admin }` (#194, § Audit logging), so every handler line and
  Fastify's own completion lines name the acting user; public routes carry
  no actor.
  With `AUTH_DELEGATED_AUDIENCE` + `AUTH_DELEGATED_CLIENTS` set, a second,
  separate verification path accepts `Authorization: Bearer` on a fixed,
  reviewed route allow-list (`BEARER_API_ROUTES`): the token is verified
  against the realm JWKS with the exact Jukebox audience and an `azp`
  allow-list, the `users` row is upserted, and the request principal is the
  token's `sub` with `admin: false` — a delegated caller is never an
  administrator and the cookie is ignored when both credentials are
  present. The Origin rule does not apply to a bearer request (no ambient
  credential); off-list routes answer 403 `route_not_delegable` and an
  invalid token 401. With the settings unset the header is ignored exactly
  as before (`api.md` § Authentication).
  A **third principal** exists for the Telegram channel (#390): the bot
  presents `Authorization: Jukebox-Channel <token>` (≥43 characters from a
  mounted Secret, `sha256`-compared with `timingSafeEqual`) and may reach
  only the three service routes whose registration carries
  `config.channelService` — matched by route identity, never path text, so
  a percent-encoded alias is the same route; Fastify's auto HEAD sibling
  inherits the flag, so the gate refuses HEAD 405 and it cannot advance the
  feed cursor. Its
  principal is `service:telegram-channel` with `via: 'telegram-channel'`,
  it is never an administrator, never upserted into `users`, and the
  backend resolves the acting user from the link row on every request. An
  off-list route answers 403 `route_not_delegable`; a wrong token 401.
  ADR-019 records the threats and residuals.
- **Websocket** — a shared, single-use, 30 s ticket store: PostgreSQL
  `term_tickets` (migration `016`, `db/stores/term-ticket-store.ts` behind
  `auth/tickets.ts`), so a mint on any replica is consumed on any other and
  stays single-use under concurrency. The ticket stays an opaque 43-char
  base64url value and only its `sha256` hex is stored — never the ticket
  (invariant 4). The store has **no entry cap** (`TICKET_MAX_ENTRIES` and
  the evict-oldest loop are gone, #184 → #101): expired rows are purged on
  every mint (the actual bound — the 30 s TTL alone bounds nothing) plus
  the fire-and-forget sweep on `GET /api/auth/login` (a secondary net for a
  deployment whose minting stopped). The binding is the single-variant
  `kind: 'agent'`, minted only by `POST /api/agents/:id/term/ticket`
  (`requireOwner: false` — owner, shared principal or admin; 404 for a
  stranger or a missing agent, 409 `agent_not_running` unless the agent
  is `running`, both at mint time; a store write failure answers 503
  `auth_unavailable`) which opens `/term/<agentId>?ticket=…` (#81). The
  `/term` upgrade runs on the raw `http.Server 'upgrade'` event, outside
  Fastify's gate: it checks Origin and consumes the ticket with one atomic
  `DELETE … RETURNING` before `handleUpgrade`, answering the same raw
  401/403 on a bad Origin, a missing/expired/reused ticket, a path that
  does not match the ticket's agent, a consume rejection or a consume that
  has not settled within 2 s (`TICKET_LOOKUP_TIMEOUT_MS` — the socket's
  answer is bounded, the `DELETE` is not cancelled; never a hang). The
  upgrade re-runs the access decision against the current agent row
  (`decideAgentAccess`) before attaching — closing the #74 TOCTOU gap
  between mint and connect for this path: a stranger or a deleted agent
  now gets 404 at upgrade too, a re-check that has not finished within
  5 s answers a raw 503 instead (§ Terminal frame protocol), and an
  agent that stopped running between mint and connect gets 4409 after
  the handshake instead of a bootstrap failure. An attached socket is
  registered for live revocation: a later share replacement or agent
  deletion closes it `4403` when the fresh row no longer authorizes it
  (#150, § Terminal frame protocol). Residual (Decision 2026-11-25,
  residual A): every upgrade carrying a ticket is one indexed `DELETE`
  outside the gate and the rate limits; the bound is the 2 s socket answer
  plus the pool's `statement_timeout`/`query_timeout`. Tickets are shared;
  the locks, revocation and session delivery are shared too (#271,
  deployment.md § Console topology — the per-pod socket caps remain, and a
  second replica doubles their total).
- **Session channel (#353)** — `/agent-channel/<agentId>` is a second raw
  upgrade on the same single listener, outside Fastify's gate. The host's
  `Authorization: Bearer` value is hashed with SHA-256 and compared with
  `agent_channel_keys` (only the hash is stored) before `handleUpgrade`; the
  agent/row lookup uses the same bounded fresh-row lookup (5 s → raw 503).
  Missing or wrong bearer → 401; unknown agent or no key row, and a
  malformed id → 404. The OpenShell provider substitutes the secret only on
  the console host and `/agent-channel/**` for the session-host binary
  (ADR-016 § 3); the shared Origin rule is unchanged (an absent Origin is
  accepted for the non-browser host). One channel per agent: a second valid
  `hello` replaces the first (4414), a `hello` naming another agent closes
  4413, and protocol/oversize/rate failures close 4410-4412. An `event` for
  a session this agent does not have (the owner deleted it, or it belongs to
  another agent) is never stored, acked or published: the console answers a
  per-session `revoked` frame and keeps the channel open, so a host replay
  after a reconnect is terminal for that session and the agent's other
  sessions are unaffected (#362). Before any queued prompt is released, a
  fresh channel delivers the agent's recorded offering skills as chunked
  `install_skills` commands and waits for one `skill_installed` per skill
  (#368); the first frame carries the console's effective per-skill bounds
  (the host enforces them under a compiled 64 MB / 1000 / 32 ceiling), and a
  protocol-1 host is refused at hello for such an agent with
  `skill_install_unsupported` before anything is sent. Until the last
  confirmation the registry marks the channel non-executable, so the session
  service queues prompts and `session_new` in the outbox instead of sending
  them, and the host's per-chunk install ACKs are ignored by the outbox path.
  The host publishes each skill at `<skillDir>/<id>` as a symlink swapped by
  one rename(2) into a versioned read-only directory, so the discovery path
  is present at every instant. A start answers `starting` (never `running`)
  until the `agent_skill_installs` row for the current generation exists; the
  start path's clear is one conditional UPDATE that can never remove a typed
  skill error. A failure fails the start with `skill_install_failed` /
  `skill_install_unsupported` (`agent_skill_installs`, migration `032`) and
  releases nothing. A fresh channel also continues the conversation (#376):
  after the resume acks the console picks the most recently active session
  that still has a stored harness id and content, sends one synthesized
  `session_load` (catalog `sessionResume`) or `session_new` with
  `continuesFrom`, and holds the outbox drain until that command's ack — a
  30 s code constant, then fail-open. A live host ignores either command (a
  reconnect is not a restart); a load the adapter cannot do, or the harness
  refuses, falls back to a new harness session whose `started` event carries
  `continuesFrom`. Because
  substitution is endpoint-scoped rather than binary-scoped (S18), the
  console host is a platform rule for the session-host binary only and every
  other rule source naming it is refused at write time
  (`400 console_host_reserved`) or dropped fail-closed at compose, so the
  channel endpoint is unreachable from user policy. The channel carries the
  sandbox's own events, not a user's request; the SSE stream and the `/term`
  socket are the revocation-closed surfaces. #379 adds file transfer: the
  host's `hello` carries `features: ['files']` (additive; protocol stays 2 and
  a pre-#379 host answers `409 files_unsupported`), the console sends
  `file_put_begin`/`file_chunk`/`file_put_end` or `file_get` and the host
  answers `file_chunk`/`file_result`/`file_end` plus the `file_list` pair.
  One 128 KiB chunk per frame, one transfer at a time per agent, downloads
  keep at most four unacked chunks (the console acks each dequeued chunk) and
  the upload route awaits the socket flush before reading the next slice. The
  host stages into `.jukebox-upload-<id>.part` beside the target, verifies the
  console-declared SHA-256, then renames (atomic, never following a link);
  every path is resolved against the agent home with `realpath` and refused
  outside it. An accepted upload journals one `file` event (`change:
  'uploaded'`) into its session; inbound `file_chunk` frames are refunded from
  the token bucket ONLY while a matching transfer is active, so a 100 MB
  download cannot trip 4412. File frames are transient: never an outbox
  command, never persisted. A `ws` write callback reports success as `null`
  (Node's `socket.write` convention), never `undefined`; the registry reads
  success that way (#488 — `err === undefined` made every healthy file send
  report failure). A host file result the console has no pending request for
  (a late answer after the route timed out, or a transfer the previous
  console incarnation no longer owned) is **consumed**, logged as
  `file_frame_stale` (type only) and never closes the channel: one stale
  frame must not take the chat, the terminal session tier and every file
  route down with it. The close line names the last inbound frame type, so a
  genuine `4410 unexpected_frame` is diagnosable. #638 (M43) bumps the channel
  protocol to 3: the host's `hello` may carry `features: ['github-access']` and
  the host may send `github_access_request` (`repository` names `owner/repo` and
  nothing else — invariant 9; the agent's identity rides the channel), answered by
  `github_access_reply` (`pending` while the console polls the installation, then
  one of `allowed`, `needs_grant`, `not_in_installation`, `app_not_installed`,
  `waiting_for_org_owner`, `not_possible`). `GITHUB_TOKEN` is the env name the
  supervisor substitutes into the (never value-carrying) placeholder the
  image-side helper echoes for git; `JUKEBOX_GITHUB_AUTH` (`app`/`pat`) is the
  non-secret mode fact the harness hook reads for co-author attribution. A host
  still at protocol 2 is refused at hello on the existing path (#638 keeps that
  close working).
- **Proxied app** — `/apps/:agentId/*` (#113) is outside `/api` and the
  gate's path test, so the encapsulated plugin owns its authorization:
  `authenticate` per request (a document navigation answers 302 to login),
  the same Origin rule for unsafe methods, then `loadAgentForUser` (owner,
  shared user/group and admin served; a stranger gets the indistinguishable
  404), then the exposure decision (the recorded offering interface, else
  the catalog row — #366; cached status sweep, endpoint ownership) before
  any gateway read or dial. A recorded interface without `web` declares no
  exposure; it never falls back to the catalog pair. Websockets upgrade on
  the shared raw listener against the session cookie (re-authorized on a
  fresh row), with per-agent/per-user caps and the shared revocation
  registry. The proxied app runs on the console origin: agent-controlled
  app code can call `/api/*` with the viewing user's session, read
  `localStorage`, and can overwrite (not read) the httpOnly `aj_session`
  cookie — accepted as a known limitation by the owner decision
  2026-11-30 (ADR-012 amendment; the session cookie is never forwarded
  upstream, app cookies are confined to the agent prefix, and the app opens
  in a new tab with `rel="noopener noreferrer"`, which reduce neither
  grant).

### Terminal frame protocol

Once the ticket is consumed and the handshake completes, the bridge
target (`/term/<agentId>`) speaks the JSON-over-websocket frame
protocol. The `ticket` query param is the only authentication input read;
everything else needed for routing comes from the path and the consumed
ticket's binding. Two legacy geometry params (`cols`, `rows`) are also
parsed for the initial PTY size (`parseGeometryParam`,
`term/term.ts:671-672`; absent → `0`, the SDK's "server default"), but
the shipped SPA sends only `ticket` and sizes the PTY with its first
`resize` frame, so they add no routing or authorization input. Presence
evidence rides the tap file, never the term socket — the frame protocol
is unchanged (#201).

Before the first frame flows, the bridge bootstraps the session (the
tmux-ensure steps, then the interactive attach). That phase is abortable
(#105): a client that leaves during it — a `close`/`error` before the
attach settles — gets **no** in-band `error` frame and leaves **no**
error record; the abort seam stops the gateway calls it already started
and skips the ones it has not, and the abandonment shows up only as
`debug` lines (`term attach abandoned: …`). Nothing is retried
server-side; the client's next attempt mints a fresh ticket. A session
that fails *after* it attached keeps the ordinary contract (in-band
`error`, then `1011`) and emits exactly **one** error record: the `done`
observer and the output pump both see the same failure and a per-session
latch logs it once (#105).

Client → server frames:

- `{ type: 'input', data }` — `data` is a UTF-8 string written to the
  harness's stdin; the supervisor enforces a pending-stdin watermark
  (`TERM_STDIN_WATERMARK_BYTES`, default 4 MiB) — breaching it is an
  in-band protocol error, closed 4400.
- `{ type: 'resize', cols, rows }` — both integers in `1..500`; anything
  outside that range is 4400.
- `{ type: 'detach' }` — closes the socket (1000) without touching the
  tmux session.
- `{ type: 'session', name }` — `name` equal to the target's own name is
  a no-op; any other value answers an in-band `{ type: 'error', code:
  'session_unsupported' }` frame (one session per target, #81: one
  session per agent, shared by every authorized principal).

Server → client frames:

- `{ type: 'output', data }` — `data` is base64-encoded bytes from the
  harness's stdout/stderr.
- `{ type: 'exit', code, reason? }` — the harness process exited;
  `reason: 'stdin-overflow'` when the exit was the supervisor's
  watermark kill. Followed by a close with code 1000.
- `{ type: 'closed', reason: 'idle' }` — no peer activity for
  `TERM_IDLE_CLOSE_MS` (default 55 s, under the supervisor's 60 s idle
  bound). Followed by a close with code 1000.
- `{ type: 'error', code, message }` — an unrecoverable bridge error,
  followed by a close with code 1011 — except `code:
  'session_unsupported'` (the `session` frame's reply above), which is
  purely informational and does not close the socket.

Close codes: `1000` normal (detach, exit, idle); `1009` a frame exceeded
`TERM_MAX_FRAME_BYTES` (default 64 KiB); `1011` an in-band `error` frame
(other than `session_unsupported`) preceded it; `4400`
`TERM_CLOSE_INVALID_FRAME` — malformed JSON, an unknown `type`, or a
value out of range; `4403` `TERM_CLOSE_REVOKED` — the principal's
authorization was revoked while the socket was open (a share
replacement or an agent deletion, #150 — see *Live revocation* below);
the client renders an access-removed notice naming both causes (the
frame carries no reason) and offers no Reconnect, because a re-mint
answers the raw 404 (#225); `4404` `TERM_CLOSE_NOT_FOUND` — the gateway
reports the sandbox missing after the handshake (the shared
`handleSocket` catch, `term/term.ts`); `4409` `TERM_CLOSE_AGENT_NOT_RUNNING` —
agent path only, authorized at mint but not `running` when the upgrade
re-checks after the handshake completes (#81). `1001` (RFC 6455 Going
Away) closes every attached socket at pod shutdown (#180) — the client's
retryable close branch reconnects automatically. Pre-upgrade HTTP-level
rejections never complete the handshake, carry no close code, and never
include a raw 409 (there is no raw "not running" — that case is only
ever the post-handshake `4409` above, per F1: the browser cannot read a
failed handshake's status, so the mint route, which does answer a plain
409, is the only HTTP-readable gate for it): a bad Origin or a
missing/expired/reused/mismatched ticket answer a raw 401/403; a
stranger, an unknown id, or an agent deleted or unshared since the mint
(re-checked against a fresh row at upgrade) answer a raw 404; a full
connection cap answers a raw 503 `terminal_limit_reached` (#184 —
per-agent and per-user socket caps, the admin exempt from the per-user
bound only, ADR-011); an
unexpected failure during that re-check answers a raw 500; a re-check
still pending 5 s after the upgrade reached it (`AGENT_LOOKUP_TIMEOUT_MS`,
`term/term.ts`, #152) answers a raw 503 `agent_lookup_timeout` and closes
the socket. A socket that closes meanwhile is just destroyed, and a late
lookup result is ignored. The deadline bounds only this socket's wait:
it does not cancel the store call. A lookup still waiting for a pool
client is bounded by the pool's own connection-acquire timeout (default
10 s), and a query that got a client by the workload pool's
`statement_timeout` (default 10 s) or the client `query_timeout`
(default 30 s) — `db/connection.ts` `createPool`. The ticket consume has
its own, shorter bound (`TICKET_LOOKUP_TIMEOUT_MS`, 2 s, #101): it runs
ahead of this re-check, so it must not stack a second long wait; a
consume that rejects or does not settle by then answers the same raw 401
(no new code), and its late rejection is absorbed. A peer that only
half-closes (FIN without RST) is not noticed before the deadline. The
ticket stays consumed; the client's retry mints a fresh one.

#### Live revocation (#150)

Every socket that completes its upgrade is registered in memory under
`(agentId, sub)` with the principal snapshot its ticket bound, and each
registration is re-checked once against a fresh agent row (the upgrade's
own decision is one store read earlier; the re-check is what keeps the
bound below true for a socket whose upgrade raced a revocation). When
`PUT /api/agents/:id/shares` replaces the share list, or `DELETE
/api/agents/:id` removes the agent, the route re-decides that agent's
registered sockets with `decideAgentAccess` — the connect-time table,
unchanged — and closes every socket it no longer authorizes with `4403`
before the response. Bound: the revoking request itself, one fresh-row
read after the write; a later socket cannot slip behind it (its
registration re-check reads after its own registration). A re-check whose
store read fails closes nothing and logs one `warn` record — fail-open:
the socket then stays attached until the next shares-changing request on
that agent or its own close (there is no timer), while the connect-time
re-check still governs every new attach. Only an OPEN socket may write:
frames a peer sends after the bridge's `4403` close frame are dropped
before the PTY, so ignoring the close grants no extra shell access. The
registry is in memory per pod: tickets are shared (#101) and a revocation
now reaches every pod (#271, `access:<agentId>`), but the per-agent/
per-user socket caps are still per pod, so two replicas double the
effective cap (deployment.md § Console topology).

The re-check uses the ticket's principal snapshot, so it is live exactly
for DB-derived entitlements and not for session-derived ones: a removed
user or group share stops a live socket at once, an agent deletion
re-decides every socket of the agent (in the usual ordering the sandbox
removal has already ended the exec, so the exit path closes the socket
first; the `4403` cut applies to any socket still open), while a
`groups` membership change reaches the
console at the next login and an admin whose ticket snapshot carries the
flag keeps the bypass for as long as that socket stays open — the
snapshot is never refreshed, and a reconnect re-mints from the session
token, which itself reflects a Keycloak group change only after the next
login (the ADR-011 precedent,
`docs/architecture/adrs/ADR-011-users-ownership-sharing-admin.md`). The
snapshot's `groups` entries are full Keycloak paths since #196; the
snapshot semantics are unchanged (the site that recorded them still
holds). An
admin socket on an agent it does not own is therefore never closed by a
shares replacement — intended, pinned by a test. Agent stop is not a
revocation event: the exec dies with the sandbox and the existing
exit/error paths close the socket.

The frontend's retry rule (`term/Terminal.tsx`, D9, condensed): a 1000
close with reason `idle` or a client-initiated detach shows a banner
with no automatic retry; `4409` shows a "not running" banner with no
automatic retry (manual Reconnect only); `4404`, `4400` and `1009` show
a terminal error banner, same rule (manual Reconnect only); `4403` shows
the access-removed notice — warning, naming both causes (unshared or
deleted), no Reconnect, since a re-mint answers the raw 404 with the
generic copy (#225) — also with no automatic retry; the branch is keyed
on the close code alone (checked before the "in-band frame first" rule
below, which only exit/closed/error frames set) and must never fall
through to the retry fallback; any other close
without an in-band frame first (1006, 1011, or any other abnormal code —
covering every raw pre-upgrade rejection above, which the browser only
ever sees as 1006) schedules a reconnect with exponential backoff (1 s
base, doubling, capped at 15 s, up to 5 attempts) before giving up with
a manual Reconnect button; the attempt counter resets only once a
socket has stayed open for 15 s (`RECONNECT_STABLE_MS`, measured from
that socket's own `open`). Output, redraws, resizes and keystrokes do not
count, so an attach that redraws and drops keeps spending the budget
and gives up after five retries (#152). A manual Reconnect click also
starts a fresh budget. The displayed banner is a separate concern
(#159): the first output frame of the current socket generation clears
a `reconnecting` banner — output proves a usable attach — while the
budget still resets only on the 15 s window; a redraw proves usability,
never stability.

The close codes live in `packages/shared/src/term.ts`; the server side
of the protocol lives in `term/term.ts`, the client side in
`term/Terminal.tsx` — change both sides together.

## Frontend modules

| Module | Role |
|---|---|
| `App.tsx` | Connection/auth gating, the sardeenz-pattern shell (masthead, sidebar nav, notification drawer) and the top-level route tree |
| `contexts/ConnectionContext.tsx` | Polls backend reachability with backoff before anything else renders |
| `contexts/AuthContext.tsx` | Fetches `/api/auth/info` + `/api/auth/me`, tracks session expiry, exposes `login`/`logout`/`hasRole`; also listens for the `auth:unauthorized` window event (any `lib/api.ts` 401) and ends the session with a `session_expired` notice |
| `contexts/NotificationContext.tsx` | In-memory notification list and toast queue, deduped |
| `pages/Login.tsx`, `AccessDenied.tsx`, `Agents.tsx`, `Administration.tsx`, `NotFound.tsx`, `AgentSetup.tsx` (`/agents/:id/setup`, #369: every required connection by state, the fixed-name credential form, Start/Finish later) | Routed pages (`Administration.tsx` hosts the harness catalog with its create/delete flow #90/#199, the shared provider and volume registries #92, the global network policy #91/#186, the six-setting quotas form #94/#143/#374 and the cross-owner kept-volume list #143 — the policy, quota and kept-volume blocks in one gutter `Stack` #189); `routes.tsx` holds the route table. `pages/AgentPage.tsx` (`/agents/:id`) is registered directly in `App.tsx` inside the shell but outside the route table, so it has no nav entry (the sidebar's "Agents" link stays highlighted by prefix match) |
| `pages/Agents.tsx` + `components/AgentCard.tsx`, `AgentStatusLabel.tsx`, `AgentPresenceLabel.tsx`, `AgentLifecycleActions.tsx` | Agent list as a PF `Gallery` of cards, not a table: no `@patternfly/react-table` dependency (ADR-013), each card carries multi-line content and several actions, and a user has a handful of agents, not hundreds, so a table's sorting/density benefits do not apply (sardeenz card pattern). Start/Stop reflect the projected status (ADR-018: desired vs observed; 8.4: off/starting/running/stopping/error); #374 renders an `off` agent with `stopReason: 'idle'` as **Sleeping** (title "Sleeping — wakes on a message"); Open is enabled only while `running` and navigates to `pages/AgentPage.tsx`, which hosts the terminal (#81). `AgentCard` also renders the pending network-requests badge (#111) when the list response carries `pendingNetworkRequests` > 0. #203: `AgentPresenceLabel` renders the live presence beside the pod phase (Working / Needs you / Done / Error / Idle; absent/null = neutral "—"; `stale: true` = the state's text in the neutral grey presentation; a `done` report newer than the principal's last view carries the "Done, unseen" marker — computed from `lib/presenceSeen.ts`'s per-principal last-viewed map with the card's `currentSub`; `blocked` carries its kind in the label's `title` + accessible name via the shared `PRESENCE_KIND_TEXT`). #204: the card also shows the state's age — `lib/stateAge.ts`'s pure `formatStateAge` renders `lastActivityAt` (the state-word-change stamp) as `just now`/`Nm`/`Nh` muted beside the chip (null on missing/invalid stamps, future stamps clamp), and the label's Working chip gains PF's token-driven `pf-v6-m-thinking` pulse modifier once the `working` turn has held ≥ 5 min (`isLongWorkingTurn`, reduced-motion-safe by construction). #183: the page also renders a PF info notice while the list response says `truncated` (`AGENTS_LIST_MAX = 500` caps the list; beyond-cap agents stay reachable via their detail pages — api.md § `GET /api/agents`). #195: an admin gets an exact-Keycloak-`sub` owner filter (the store carries the query, the page clears it on unmount, and a filtered empty state/truncation notice names the sub); #143 mounts the owner's *Kept volumes* panel below the gallery. #189: for a non-admin the header shows `X of Y agents · R of N running` from `GET /api/quotas` — refetched on a 30 s timer (skipped while the tab is hidden), after a lifecycle transition and on an owned-count change; a `0` limit is "no cap", so that half renders the used count alone — and Create is `aria-disabled` with a keyboard-reachable cap tooltip once the owned count reaches the agent cap (the backend's 409 stays the gate) |
| `pages/Agents.tsx` home view (#380, M27) | Non-admins default to a *Home* view with `Mine` / `Shared with me` groups (admins default to the dense *All agents* view and can toggle Home, which also sees `Other users' agents`; switching to Home clears the owner filter). A home card shows the recorded offering name/role (harness key and description fallbacks for pre-037 rows), a presence-first status (or the pod phase when presence is not fresh) and last activity (presence stamp, else `updatedAt`), and its `Open` follows the list route's server-computed `primaryInterface`: chat/terminal link to the agent page at their explicit `?tab=chat`/`?tab=terminal`, a running web primary opens the proxy path in a new tab (`noopener noreferrer`, aria-disabled with a tooltip while stopped). The secondary `AgentCardMenu` offers Start/Stop (the lifecycle-actions contract), Share/Configure (`?tab=` deep links; AgentPage clamps Sharing to Terminal for a shared caller) and Delete for non-shared rows. `AgentCreateActions` is shared by the header and the empty state: `console.recordStoreUrl` configured and an absolute http(s) URL renders the primary `New agent` as an external anchor with `Create manually`/`Create from file` beside it, otherwise today's `Create agent` stays |
| `pages/AgentPage.tsx` | `/agents/:id`. Terminal tab: the live per-agent terminal (`term/Terminal.tsx`) while the store reports `running`, a status-matched `EmptyState` otherwise (off/starting/stopping/error, #81 D10) — shared users get the terminal too, no role gate (ADR-011: the UI is never the only gate, the backend already enforced it at mint and at upgrade). #361: a Chat tab before Terminal renders #359's streamed view, shown only when the agent's enabled catalog row positively passes `isChatDeclared` (a missing, disabled or unfetched row leaves the page exactly as before) and the default tab is the agent's primary interface — the list route's `primaryInterface` when present, else the catalog declaration (Chat when declared, Terminal otherwise); a valid `?tab=` wins, an unknown literal is ignored, and a Chat tab the row does not offer falls back to Terminal (the catalog-only Chat default waits for the list so a recorded Terminal primary never wakes a stopped agent); #375 mounts the streamed view for every status: opening a stopped agent's chat writes the running intent (wake) once, and a message wakes it, carries the decided note that chat and terminal are separate processes sharing files but not the conversation, mounts the stream only while the tab is selected (switching away unmounts it and closes its EventSource), and #359's temporary `/agents/:id/chat` route is gone. #203: a Terminal-tab presence banner (module-private `TerminalPresenceBanner` — `blocked` → warning `Alert` titled `Needs you: <kind>` carrying the harness `msg` as text children, `error` → danger `Alert`, every other state/null → nothing) plus a mount-time write of the principal's last-viewed timestamp (`lib/presenceSeen.ts`, so a visited `done` stops counting as unseen on the card list); the presence chip stays card-list-only except for a chat-declared agent, whose header also carries it so the page follows session status outside the selected conversation (#361).  The pane's OSC 0/2 title (#205) renders next to the static `Terminal` tab label only while the tab body shows the live terminal (store status `running`; cleared by an effect when the agent leaves running, so a stop or same-id restart falls back to the static label) — untrusted sandbox output, so control characters are stripped, React escapes the rest, PF `Truncate` bounds it by character count (`maxCharsDisplayed`; its width-based truncation never fires inside the auto-sized header span) plus `tabIndex={-1}` so no focusable node sits in the `aria-hidden` span, and the span is `aria-hidden` so the accessible tab name stays "Terminal"; reset in the per-agent reset block on id change. Sharing tab stays owner/admin only. Configuration tab (#89): third tab, all roles — the allowed-hosts/env single draft + Save, the restart banner from `restartRequired`, the credentials list and the shared-provider attachment chips (#92) — plus #189: the terminal pane's geometry is one page-local class (`pages/AgentPage.css` `.aj-agent-terminal-pane`, 60vh / min 20rem); the terminal follows the console theme (#260). #187: the polling store is the authority on existence and `name`/`role` — once the list has loaded clean, an id absent from it (deleted, unshared, or beyond the #183 cap) or a drifted value earns exactly one detail re-read, keyed on primitives so it is one request per store transition, never per poll: a 404 lands on "Agent not found", a 200 on the missing-id path writes nothing while the name/role drift path applies the fresh detail, and a transient list error or a failed probe never blanks it |
| `components/CreateAgentModal.tsx`, `CreateFromOfferingModal.tsx` (#370: file picker, JSON-only summary, browser idempotency key, 422 rules), `EditAgentModal.tsx`, `DeleteAgentModal.tsx`, `AgentSharingTab.tsx`, `AgentIdentityFields.tsx`, `AgentConfigTab.tsx`, `AgentKeepRunningSection.tsx`, `AgentAllowedHostsSection.tsx`, `AgentEnvSection.tsx`, `AgentCredentialsSection.tsx`, `NetworkRequestsList.tsx`, `CredentialModal.tsx`, `HarnessCatalogSection.tsx`, `HarnessEditModal.tsx`, `SharedProvidersSection.tsx`, `SharedProviderModal.tsx`, `SharedVolumesSection.tsx`, `SharedVolumeModal.tsx`, `AgentSharedProvidersSection.tsx`, `KeptVolumesSection.tsx` | Create/edit/delete, sharing and configuration UI for `pages/Agents.tsx` and `pages/AgentPage.tsx`; `KeptVolumesSection` (#143) is the kept-volume list + purge panel, mounted in owner mode on the Agents page and in admin mode (every owner's rows) on the Administration page; `HarnessCatalogSection`/`HarnessEditModal` (#90) are the Administration page's catalog cards (a PF `Gallery`, ADR-013, each card carrying its `updatedBy` provenance line #194) and the one modal that both edits a row and creates one — #199: the create mode offers only the fixed five keys with no catalog row (POST `CreateHarnessRequest`), the per-row delete asks a warning confirm and keeps the dialog open on `harness_in_use`, and the empty state names the boot seed while Add harness re-creates one key on demand — every column except the immutable `key` and the reserved #113 pair. Role gating (owner/admin vs. shared) only hides these actions in `AgentCard.tsx`/`AgentPage.tsx`; the backend enforces authorization on every request (ADR-011). The Configuration tab is visible read-only to shared users; the backend enforces every write (ADR-011). `NetworkRequestsList` (#111) is the Configuration tab's pending network-request review list: one direct `Stack` sibling visible to every role (ADR-012 — shared users decide), host:port labels, the prover text verbatim, the red blocked-by-policy label with a disabled Approve + sibling-ref Tooltip for non-admins, the red unsupported-host label whose Approve is disabled for every caller, the `applyNote` info alert and the approved-but-ceiling-blocked note, Approve/Reject through the bounded-reason `TextArea` modal (its own failure surfaces inside it), and a 15 s refetch interval guarded against an in-flight decision — `admin` is the session's flag from `AuthContext`, never the projected agent role. #92: `SharedProvidersSection`/`SharedProviderModal` and `SharedVolumesSection`/`SharedVolumeModal` are the Administration page's registry cards + registration modals (the provider modal picks from live unregistered profiles only — hosts and env-var choices come from the picked profile), `AgentSharedProvidersSection` is the Configuration tab's attach/detach chips (the PUT bumps `configVersion`, so `onChanged` re-renders the restart banner), and the create modal's storage radios reveal a shared-volume select fed by `GET /api/shared-volumes` (display-name label, `pvcName` value). `AgentCredentialsSection` (#191) renders the derived *Profile out of date* label with a focusable-tooltip wrapper when the list says `needsReEntry`; `HarnessEditModal` (#191) is where a `profileTemplate` change fires the in-request credential-profile refresh; since #354 it also edits `interfaces`, `sessionCommand` and `sessionResume`, with the chat↔command cross-field rule mirrored from `lib/adminValidation.ts`; `AgentSharingTab` re-seeds its saved grants and a *clean* draft whenever the server's share list changes content, so Save cannot overwrite a change made elsewhere, while an unsaved draft survives as-is and two concurrent writers are not reconciled (#137); since #135 a grant can be entered as an exact Keycloak username or an existing sub — the username is resolved once through the bounded `user-lookup` route, never a listing — and the never-signed-in case is named; the owner and user shares show their display names, a group its full path |
| `lib/api.ts` | Fetch wrapper (`apiFetch`/`apiJson`) used by every agent API call, including the per-agent terminal ticket mint (#81); any 401 dispatches the `auth:unauthorized` window event, which `AuthContext` listens for to end the session |
| `lib/agentApi.ts`, `lib/agentStore.ts`, `lib/agentValidation.ts`, `lib/agentNotifications.ts`, `lib/presenceSeen.ts`, `lib/stateAge.ts`, `lib/adminApi.ts`, `lib/adminValidation.ts` | `agentApi.ts` wraps the agent REST endpoints, including `getAgentTermTicket` (#81) and the pending network-request read + approve/reject calls (#111); `agentStore.ts` polls `GET /api/agents` every 500 ms (#361's ≤1 s presence criterion, the page/cards transport; the route answers the durable projection — no gateway sweep since #372) with no overlapping requests and resets on teardown, and (#203) runs `detectPresenceTransitions` beside the status detector with its own listener set (`subscribePresenceTransitions`) fed from the same poll; `agentValidation.ts` mirrors the backend's name/description/principal limits client-side, plus #85's config and #87's credential bounds; `adminApi.ts` wraps the harness catalog routes (list/create/update/delete) and classifies a failed save with `mapHarnessFormError` — the backend's `invalid_*` codes route to their own form fields for both modal modes, while `harness_exists`, `harness_in_use` and anything unclassified land on a fixed form sentence, never the server's detail — and `adminValidation.ts` mirrors #90's catalog bounds (the shared patterns and the profile-template parser) plus the shared `GLOBAL_NETWORK_HOSTS_MAX` (#186); `agentNotifications.ts` toasts on agent status transitions detected by the store and (#203) on presence transitions — `blocked` → warning toast with `waiting for you: <msg>`, `done` → success toast, rate-limited per agent+state to one per 60 s by a module-level map; `presenceSeen.ts` (#203) is the per-principal client-side last-viewed map (`localStorage` under `agents-jukebox-presence-viewed-<sub>`, throw-safe like `theme.ts` — the documented second consumer) that the card's "Done, unseen" marker reads and `AgentPage`'s mount writes; `stateAge.ts` (#204) is the pure state-age helper (`formatStateAge` + the 5-min `isLongWorkingTurn` pulse predicate, injectable clock) the card's age text and pulse read; #195: `agentStore.ts` also owns the list's `owner` query state (`setOwnerFilter`), so a filtered poll is the store's request, not a page-local one |
| `lib/sessionApi.ts` | Typed wrappers for the session routes (list, create, events, message, cancel; the SSE stream URL), all through `apiJson`/`jsonRequest` so a 401 still ends the SPA session, plus the single `mapSessionError` (#359): every documented session code maps to fixed copy (`admin_metadata_only`, `session_ended`, `rate_limited`, the three permission codes #360 adds), and an unknown `ApiError` surfaces the backend's fixed message; `decidePermission` (#360) answers one permission request — the outcome is read from the stream's `decided` event, never rendered optimistically. #379 adds the Files wrappers: `listFiles` (JSON), `downloadFileUrl` (a same-origin anchor so the browser streams the body to disk) and `uploadFile` (the app's one XHR, `application/octet-stream`, `upload.onprogress`, 401 → `auth:unauthorized`, errors through the shared `errorFromJson`) |
| `lib/useNetworkRequests.ts` | The pending network-request data + decision path shared by the Configuration tab (`components/NetworkRequestsList.tsx`) and the chat (`chat/ApprovalPrompt.tsx`, #360): the 15 s poll with an in-flight guard, the request-sequence/decision-epoch guard so a pre-decision GET cannot resurrect a decided row, the queued reload, approve/reject through `lib/agentApi.ts`, and the one post-decision note (`policyNote`) — a denial approval of a ceiling-blocked host, or an advisor approval that was recorded but does not take effect |
| `term/Terminal.tsx` | xterm.js host for the agent bridge via `TerminalProps` (`agentId`/`label` + optional `onTitleChange`, #81/#205): mints the per-agent ticket, opens the websocket, forwards keystrokes/resize, and runs an exponential-backoff reconnect state machine on an unexpected close (1 s base, doubling, capped at 15 s, 5 attempts — see § Terminal frame protocol). Fonts (#205): the Herdr stack `'JetBrains Mono', 'Geist Mono', 'Symbols Nerd Font', monospace` (JetBrains Mono primary — DECIDED 2026-11-06), self-hosted woff2 + OFL licences in `assets/fonts/`, loaded via `fonts.css` (imported in `main.tsx` after `patternfly.css`; the #204-round addons import before it made the previously inert `pf-v6-u-*` utilities render); xterm 6.0.0 measures cell metrics at `open()` and never re-measures on its own when webfonts land (`refresh()` repaints with cached dimensions), so the client awaits both metric faces via `document.fonts.load` and then toggles the `fontFamily` option (generic fallback → stack, each value-changing write re-reaches the measurement) followed by a re-fit so the bridge receives corrected geometry — without those webfonts (or before they land) the pane keeps fallback metrics; the OSC 0/2 pane title is forwarded raw to the parent (which sanitizes it). Presentation (#260): the palette is an xterm `ITheme` resolved from PatternFly tokens (`lib/theme.ts` `readTerminalTheme()`, one `var()` chain per slot; an unresolvable slot is omitted so xterm keeps its built-in value) for the applied `pf-v6-theme-dark` class; `App` keeps the single theme state and mounts `ThemeContext`, a flip rewrites `term.options.theme` in place so the emulator, its scrollback and the socket are never recreated, and `useTheme` applies the class in a layout effect so a child's first token read already sees the new theme. A recovered automatic attach clears the `reconnecting` banner on the first output frame of the current socket generation (#159), while the retry budget still resets only on the 15 s window. Limitation: no ligatures — `@xterm/addon-ligatures` parses font files from disk via Node APIs and cannot read bundled woff2 in a Vite SPA (plan review H5/r2 F4), so this build renders no ligatures |
| `chat/` (`Chat`, `MessageList`, `Message`, `ToolActivity`, `Composer`, `FilesPanel`, `useSessionStream`, `viewModel`, `ApprovalPrompt`) | The chat view (#359): an `EventSource` stream client with a `seq` cursor (dedupe by `seq`, `?after=` on every deliberate reconnect, 1 s→15 s backoff with five attempts, one source per mounted view), the pure fold of the seven shared event kinds into messages, in-place tool activity, a collapsible reasoning row for `kind: 'thinking'` messages, the inline approval prompts (#360): one button per offered permission option, the folded outcome with the deciding user's name (subject fallback) and expiry, and pending network rules through the shared `lib/useNetworkRequests.ts` poll with the same gating and post-decision note as the Configuration tab; a 409 already-answered answer reconnects the stream from the last seq, agent Markdown through `react-markdown` + `remark-gfm` + `rehype-sanitize` (raw HTML dropped, links `target="_blank"` with `rel="noopener noreferrer"`, and a chat-local schema that drops images so agent output cannot beacon a viewer's IP), a keyboard- and screen-reader-usable composer with Cancel, the empty/connecting/waking/error/closed states, a polite live region and pinned autoscroll; no message text in browser storage, the URL or logs. #360 adds the inline approvals, #361 mounts the view in `AgentPage`, #362 adds the session sidebar (`SessionList`: the list, New session, and Delete with a PatternFly confirmation), the stale-list merge guard (a snapshot taken before a create/delete can neither hide a new row nor resurrect a deleted one), and documents the limitation that a reload opens the newest created session (selection is not persisted). #375: a message answered `starting` renders the waking state until the first agent event, the projected error, or the deploy-time wait, with a Retry that starts the agent (the message is already queued, never re-sent); opening the chat on a stopped agent wakes it with one start call. #376 folds a `started` lifecycle event carrying `continuesFrom` into a fixed restart divider at its `seq` ("The agent was restarted here and may not remember the conversation above."); the stored conversation above it is untouched. #379 adds `FilesPanel`: collapsed by default (no request until expanded), uploads `uploads/` sequentially with per-file progress and the effective limits read from `GET /files/list`, lists `uploads/` and `outputs/` with anchor downloads, and refetches when the conversation stores a `file` event. |

| `packages/client-logic/` (#522) | The PatternFly-free client logic both frontends import through subpath exports: `api`, `agentApi`, `agentStore`, `agentValidation`, `sessionApi`, `useNetworkRequests`, `useSessionStream`, `viewModel` and the test fakes (`testing/`). Extracted with `git mv` from `apps/frontend/src/lib` + `chat/`; the classic console imports the package, and the classic chat and terminal UI are frozen at parity. |

**console-next** (#522, M36/S25) is an optional second frontend: a React 19 +
Vite workspace without PatternFly (ADR-013 exemption scoped to
`apps/console-next/AGENTS.md`), served at `https://<console host>/next/` from
its own static nginx image behind a same-host path Route. It is a pure client
of the existing API — no backend or session-host change — with data themes
(`public/themes/*.json`, a third mountable from a ConfigMap), a persistent
sidebar with the *By agent* / *Recent* grouping, chat on the live session
API, a xterm 6 terminal with its own palette, a Files dock on `uploads/` and
`outputs/`, a sandboxed HTML preview (`public/sandbox.html`, opaque origin,
its own CSP) and the bundled examples gallery. Off by default in the chart
(`consoleNext.*`); the runbook is
[`../development/console-next-demo.md`](../development/console-next-demo.md).

Login is a single redirect to `/api/auth/login`; the Keycloak code-flow
callback is handled entirely by the backend (ADR-011), so there is no
SPA-side OAuth callback route. The SPA never reads or writes the
session: it lives only in the HttpOnly `aj_session` cookie, sent with
`credentials: 'same-origin'` on every API call.

## Deployment topology

- OpenShell gateway via Helm (0.1.11): `compute_driver = "kubernetes"`, `allow_driver_config = true`,
  resource admission on, OIDC
  mode with Keycloak as issuer (ADR-007); the console talks to it with a
  service credential (client credentials) over mTLS gRPC on 8080. The
  policy-advisor settings default off; the install `settings` step
  enables `agent_policy_proposals_enabled` globally and pins
  `proposal_approval_mode=manual` before profiles/verify, so every
  proposal waits for a user decision and no sandbox can override the
  scope. The in-sandbox guide files are absent on 0.1.11 (#335, upstream
  #3698), though `policy.local` answers inside a console-created sandbox.
- Agent Sandbox controller (upstream v1.0.6; the Red Hat build of Agent
  Sandbox on OpenShift AI is the recorded alternative, `deployment.md`)
  installed once per cluster; OVN-Kubernetes enforces `NetworkPolicy`
  (S5).
- Console release in the same namespace as the gateway (its sandbox
  namespace): one Deployment, one Service, one edge-TLS Route,
  PostgreSQL (in-cluster StatefulSet or external URL), the shared-env
  ConfigMap, RBAC for PVC management, and — with the in-cluster database —
  the default-on `agents-jukebox-postgresql` Ingress NetworkPolicy
  admitting 5432/TCP from the console pod only (#100).
- With `channels.telegram.enabled`, ONE more dial-out Deployment of the
  console image runs `apps/backend/dist/telegram-bot.js`: a hard-coded
  singleton (`replicas: 1`, `strategy: Recreate` — Telegram's `getUpdates`
  is exclusive) with no Service, no Route, no database, no gateway and no
  ServiceAccount token. Both channel tokens live in one existing Secret;
  the console projects ONLY the service key, the bot both. The channel is
  off by default and the rendered object set is byte-identical then
  (`deployment.md` § Telegram notifications channel).
- Per-agent PVCs created by the console with the admission labels
  (`openshell.ai/sandbox-attachable=true` + workspace label), on the
  configured class and access mode (`agentVolumes.storageClass`,
  `agentVolumes.accessMode` — `ReadWriteOnce` by default; the development
  instance keeps its CephFS `ReadWriteMany` + `Immediate` pairing
  explicitly). An Immediate class is waited for `Bound` in the create step
  before `POST /api/agents` answers; a `WaitForFirstConsumer` claim stays
  `Pending` until the first start's sandbox exists, and that step waits for
  `Bound`; a timeout fails with `volume_provision_failed` and leaves the
  sandbox for a Recreate (the pinned gateway deletes by name only;
  non-destructive recovery, ADR-010 amendment, #401). Deleting an agent with
  `deleteData=false` labels
  its PVC `agents-jukebox.io/orphaned=true`, strips the attachable label
  and records it in the `agent_kept_volumes` ledger instead of deleting
  it (#143): the owner lists and purges their own kept volumes on the
  Agents page, an administrator lists and purges any on the
  Administration page, and a cluster admin can still reclaim one
  directly. Bounded by a per-user agent cap (#94: the DB `quotas`
  singleton, seeded from `agentLimits.maxPerUser`, default 5,
  admins exempt), a per-user kept-volume bound (#143: the same
  singleton, `maxKeptVolumesPerUser`, default 5, 0 = no bound — a
  keep-data delete at the bound answers 409 and touches nothing) and,
  optionally, a namespace storage `ResourceQuota`
  (`storageQuota.*`, off by default in the chart, turned on by
  dev-install) — #139. A kept volume is not counted by the agent cap and
  holds its `storageQuota.*` usage until purged; volumes kept before
  this version have no ledger row and are neither listed nor counted.
- Legacy Phase 0–2 sandboxes: since #83 the console has no route to
  them (no repository, git-fetch, sandbox or legacy terminal endpoints, and no
  shared `repos-pvc` mount). They are neither migrated nor deleted
  (ADR-010); an operator removes them with the `openshell` CLI.
- Harness images: the shipped defaults for all six harnesses are
  `quay.io/rh-aiservices-bu/agents-jukebox-images/<key>:<version>-<run>@sha256:<digest>`,
  built in this repository (`images/<key>`, #398, #357, #378) on the shared
  base (#397); ocbox, hmbox, cxbox (#384), ccbox (#385), qcbox (#386) and
  ompbox (#387) also carry the session host and its main-process wrapper
  (contract entry 16, #505); cxbox additionally carries the pinned Codex
  ACP adapter its `cxbox-session` wrapper execs, ccbox the pinned Claude
  Code ACP adapter whose Agent SDK child runs the image CLI
  (`CLAUDE_CODE_EXECUTABLE`; both declare chat), qcbox's qwen
  speaks ACP itself (`qwen --acp`, no separate adapter), and ompbox's omp
  speaks ACP itself (`omp acp`) behind the `ompbox-session` wrapper that
  supplies the model flag a bare `omp acp` lacks — all six declare chat. All are seeded
  from `config.ts` `DEFAULT_HARNESS_CATALOG` (#90) and run as an arbitrary
  uid (#68): per-harness state dirs pre-created 0777 under `/sandbox`
  (hmbox's under the mounted `/sandbox/home`; manifest
  `/etc/codebox/sandbox-state-dirs`, matching `HARNESS_STATE_DIRS`) and
  `claude` and omp natives relocated under `/usr/local` (Landlock needs
  `/home` ungranted). The rule is one catalog entry per harness key,
  always a full digest pin; the registry is the administrator's choice,
  so a private mirror is legitimate (invariant 5, #197). An optional
  `<name>-browser` tag of the same repository adds Chromium and
  Playwright for the Phase 5 browser rows; the defaults stay
  browser-free, and an administrator selects a variant by pinning the
  harness's catalog row.

Install runbook (prerequisites, install order, fresh-namespace walk-through): [`deployment.md`](deployment.md).
Keycloak realm and clients: [`keycloak-configuration.md`](keycloak-configuration.md).

## Relation to ccbox

The owner's ccbox images were the recipe the first Jukebox harness images
were adapted from (#68: pre-created 0777 state dirs under `/sandbox`,
binaries and natives relocated under `/usr/local`, a `profile.d` script
restoring the env exec sessions drop). The four coding harness images and
ocbox are now built in this repository (`images/<key>`, #398, #357) on their
own base, and Hermes followed as the sixth in #378. The ccbox per-harness
firewall domain lists remain the egress baseline per harness. Egress
control moves from namespace `EgressFirewall` scripts to the OpenShell
per-sandbox network policy. The baseline itself is data in `packages/shared`
(`HARNESS_NETWORK_BASELINE`, `HARNESS_NETWORK_BASELINE_COMMON`,
`harnessNetworkBaseline()`), refreshed from a local ccbox checkout via
`packages/shared/scripts/refresh-network-baselines.mjs`; M9 (9.3) composes
it with agent hosts and the admin allowlist.

## Relation to sardeenz

The UI skeleton (masthead, theme toggle, notifications, user menu, nav,
auth and connection contexts) and the backend auth and migration
patterns follow `rh-aiservices-bu/sardeenz` (ADR-013), ported to this
project's toolchain (React 19, Biome, pnpm).
