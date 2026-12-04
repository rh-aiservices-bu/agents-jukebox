# Phase 5 spikes — desk research before the live runs

Written on 2026-12-03 from documentation and from this repository.
**Nothing here was run.** These are not spike findings: a spike record
still needs its live rows, and an unrun spike still gates the surfaces
that depend on it ([`../../README.md`](../../README.md) § Rules). The
purpose is to start each live spike with the documented facts in hand,
the open rows narrowed, and the likely verdict named, so that the live
time goes to what only a cluster can answer.

Covered: S22 (#399), S18 (#345), S19 (#346), S20 (#347), and two
checks that other items wait on (Hermes for #378, and Oh My Pi in batch
for #403). Not covered: S23 (Telegram, #390) and the companion Git server,
which are far from the critical path.

Documentation ages. The OpenShell pages read are those of **v0.1.10**;
the dev cluster runs 0.1.11. Each section says what to confirm first.

## Headline

**S22 may already be solved by the gateway.** OpenShell documents a
credential refresh strategy named `github-app-installation`: the gateway
holds the App's private key, mints installation tokens scoped by
repository and permission, renews them before they expire, and the
sandbox only ever holds a placeholder. If the live spike confirms it on
0.1.11, item 28.4 (#389) is no longer "build a token service" but
"configure the gateway's refresh for two Apps", and the Secret that
issue #402 plans for the keys is replaced by the gateway's credential
backend.

## S22 — short-lived credentials for a running sandbox (#399)

### What the documentation says

Source: [OpenShell provider profiles, v0.1.10](https://docs.nvidia.com/openshell/v0.1.10/how-it-works/providers/profiles.md).

- `openshell provider refresh configure` takes a strategy. Five are
  listed: `oauth2-refresh-token`, `oauth2-client-credentials`,
  `google-service-account-jwt`, `aws-sts-assume-role` and
  **`github-app-installation`**.
- The GitHub strategy takes the material `client_id`,
  `installation_id`, `private_key`, `repository_ids` (a JSON array, 1 to
  500 ids) and `permissions` (a JSON object with `read`, `write` or
  `admin` per permission). An empty scope is rejected: it never asks
  for installation-wide access. The documented example:

  ```shell
  openshell provider refresh configure repo-reader \
    --credential-key GITHUB_TOKEN \
    --strategy github-app-installation \
    --material client_id=Iv1.example \
    --material installation_id=12345 \
    --material 'repository_ids=[123456789]' \
    --material 'permissions={"contents":"read"}' \
    --secret-material-env private_key=GITHUB_APP_PRIVATE_KEY
  ```

- The private key stays in the gateway's credential backend; the
  sandbox receives a placeholder for the token variable. The gateway
  honours the expiry GitHub returns, capped at one hour; the example
  refreshes five minutes before expiry and retries a failed refresh
  every 60 seconds.
- For gateway-managed refresh, a long-running process keeps working
  with new tokens without a restart.
- A second mechanism exists for an **external** updater:
  `stable_placeholder: true` on a profile credential keeps one
  placeholder valid across value-only `provider update` revisions. It
  cannot be combined with gateway-managed refresh or with a token
  grant, and it needs a gateway, supervisor and client that support it.
- A third: a profile `token_grant` makes the supervisor fetch a token
  on demand from a `token_endpoint`, authenticating with the sandbox's
  SPIFFE JWT-SVID. The result can only be injected as a bearer token or
  a custom header.
- Running sandboxes check periodically for provider changes; a process
  already running keeps the placeholder it started with. `--wait` on
  attach, detach and update reports when the sandbox has applied a
  change.

### What the repository already knows

- The gateway on the dev cluster has a provider-refresh worker: it logs
  `watched_count=0` because every provider there is static
  (`lessons.md`, § on the gateway install).
- Substitution is deny-closed and tied to host, path and binary; the
  sandbox environment holds only `openshell:resolve:env:<NAME>`
  placeholders (`lessons.md`, S8).
- `infra/openshell/profiles/github-https.yaml` already binds a token to
  `github.com:443` for `/usr/bin/git` and `/usr/bin/curl` with
  `auth_style: basic`, which is how git sends a token over HTTPS.
- A profile update lands in the next sandbox, not the running one
  (`lessons.md`, verified on 0.1.5). That is about profiles; credential
  values under refresh are the case S22 must observe.

### The four options of the spike, ranked on paper

| Option in #399 | On paper |
|---|---|
| The gateway's own refresh | Documented, with a strategy made for GitHub Apps. Try first |
| An in-place provider update | Documented as `stable_placeholder` plus `provider update`. This is the token service of #389 in its smallest form. Second |
| A relay | Documented as `token_grant` with our own token endpoint. Bearer or header only, and it needs SPIFFE identities on the cluster. Third |
| Delete and re-create | Works by construction and restarts the agent. Last resort |

### What only the live run can tell

1. Does the 0.1.11 gateway accept `--strategy github-app-installation`,
   and does the worker then report a watched credential?
2. `git` over HTTPS and `gh` in one sandbox, both through the
   placeholder: git sends it as a basic-auth password, `gh` as an
   `Authorization` header on `api.github.com`. Two endpoints, and
   probably two auth styles, in one profile.
3. A process that outlives one hour (the implementer loop) pushes
   before and after a refresh without a restart.
4. Two Apps as two providers, each with its own `permissions`,
   including `workflows` for the implementers.
5. Can the console configure refresh through the SDK, or is it a CLI
   step for the owner? Invariant 3 is respected either way (the key is
   relayed once to OpenShell), but the answer decides who does it.
6. Where the gateway's credential backend keeps the key on this
   install, for the owner's own review.

### Consequences to prepare

- #389 (28.4) shrinks if option 1 holds; its spec says to build on what
  S22 allows, so no re-plan is needed, only a decision comment.
- #402 says the keys live in a Kubernetes Secret that only the token
  service reads. With option 1 they live in the gateway's credential
  backend; the sentence needs the same decision comment.

## S18 — session channel transport (#345)

### What the documentation says

Same source as S22.

- Static credential substitution applies to HTTP requests through the
  proxy, headers included. A WebSocket handshake is an HTTP request, so
  an `Authorization` header on it should be substituted like any other;
  the page does not say so in as many words. This is row (b).
- `websocket_credential_rewrite` is a different thing: an endpoint flag,
  off by default, that rewrites placeholders inside WebSocket **text
  messages** after the upgrade. The channel does not need it if the
  credential travels in the handshake header.
- The page names no WebSocket-specific `protocol` value; its examples
  use `protocol: rest`. That is the first value to try for the open
  question of #345.
- With `tls: skip`, and for non-HTTP tunnels, there is no substitution.
  The channel must therefore be inspected HTTPS, which brings back the
  certificate question below.
- `auth_style` accepts `basic`, `bearer`, `header`, `query`, `path` and
  `path_subtree`; a bearer credential on the handshake is supported
  syntax.

### What the repository already knows

- The egress proxy trusts public roots only, and `*.svc` names do not
  resolve from a sandbox (`lessons.md`, S11). The channel has to dial
  the console's public Route, signed by a public authority.
- A node script connects as the `node` executable (`lessons.md`). The
  session host is built as one executable (decision D2), so the profile
  can name it as the binary.
- The raw upgrade dispatcher accepts a request with no `Origin` header
  (`apps/backend/src/auth/origin.ts:33`, `checkUpgradeOrigin`), while
  the route-level rule at `:14` refuses a client that sends neither
  `Origin` nor `Sec-Fetch-Site`. A channel on the upgrade listener is
  not blocked by the Origin rule and rests on its credential alone.
- The console Route sets `haproxy.router.openshift.io/timeout` to 130
  seconds by default (`infra/helm/agents-jukebox/templates/route.yaml`).
  What that does to an idle upgraded connection is row (a); until it is
  measured, plan the channel heartbeat well under 130 seconds. The
  terminal bridge already holds WebSockets on this Route.
- Bulk data stays off the exec stream (#36).

### What only the live run can tell

1. Row (b) before row (a): if the handshake header is not substituted,
   the dial-out verdict falls and an hour of soak is wasted.
2. Row (a): one hour through the supervisor proxy and the Route, with
   and without heartbeats, to learn the real idle limit.
3. The deny matrix, and what a refused handshake looks like from
   inside the sandbox (status code, log line).
4. The exec fallback only if (b) fails.

## S19 — ACP through a prototype session host (#346)

### What the documentation says

Sources: [OpenCode ACP reference](https://opencode.ai/docs/cli/acp/),
[ACP overview](https://agentclientprotocol.com/protocol/v1/overview.md)
and [schema](https://agentclientprotocol.com/protocol/schema).

- `opencode acp` speaks ACP version 1 as newline-delimited JSON-RPC on
  stdin and stdout. It starts a private OpenCode server for itself and
  opens no port for ACP. One process serves many sessions and exits
  when the client closes stdin.
- It advertises `loadSession: true` and session capabilities for
  `list`, `resume`, `fork`, `close` and `delete`.
- **`session/load` replays the saved messages; `session/resume` does
  not.** `cwd` must be an absolute path.
- In ACP the client must answer `session/request_permission`. The
  file-system and terminal methods are optional: the agent may call
  them only if the client advertised the capability, and the defaults
  are all off. When a turn is cancelled, the client must answer every
  pending permission request with a cancelled outcome.

### What this suggests for the design

- The session host advertises no file-system and no terminal
  capability, so the harness keeps using its own tools inside the
  sandbox. That is the likely answer to the open question of #352; the
  spike confirms what OpenCode does in that case.
- After a wake, `session/resume` fits better than `session/load`: the
  console already stores the history, and a replay would arrive as
  events the session host has to recognise as duplicates. Keep
  `session/load` for the case where the console has no history. This
  bears on #376 (26.5) and on the idempotence rule of #351.
- `session/list` gives the session host a way to find the harness
  session id again after a restart without trusting its own journal.
- "Exits when the client closes stdin" is the supervision signal for
  #373: a dead session host takes the harness process with it.

### What only the live run can tell

1. Whether the OpenCode in the pinned ocbox image has the `acp`
   subcommand and these capabilities (the open question of #346).
2. The real shapes of `session/update` for a turn with a tool call, to
   fill the event-mapping table.
3. Resume in the two cases the issue names: same pod, and a new pod
   with the same `HOME`.
4. Where OpenCode looks for skills.

### For the other adapters (28.1)

The Oh My Pi README documents both `omp acp` and `omp --mode rpc`
([README](https://raw.githubusercontent.com/can1357/oh-my-pi/main/README.md)).
With `omp acp`, tool I/O goes through the client only when the client
advertises the capability, and writes are gated by
`session/request_permission`. Both modes exist on paper; #387 still has
to find which one is reliable on the image.

## S20 — delegated identity (#347)

### What the documentation says

Sources: [Keycloak, Configuring and using token exchange](https://www.keycloak.org/26.6/securing-apps/token-exchange),
[Keycloak 26.2 announcement](https://www.keycloak.org/2025/05/standard-token-exchange-kc-26-2),
[RHBK 26.2 release notes](https://docs.redhat.com/en/documentation/red_hat_build_of_keycloak/26.2/html-single/release_notes).

- Standard token exchange (`token-exchange-standard:v2`) is supported
  and enabled by default from Keycloak 26.2 and Red Hat build of
  Keycloak 26.2. Before that, only the legacy preview existed.
- It covers one case: a token issued in the realm exchanged for a token
  for another client of the same realm. That is the case S20 needs.
- The requester must be a confidential client with the *Standard token
  exchange* switch on, and it authenticates the request as itself.
- The subject token must be an access token, and **the requester must
  be in its `aud` claim**, unless the requester exchanges a token that
  was issued to itself.
- The audiences the requester may obtain come from its own client
  scopes (default, plus optional ones asked through `scope`) and from
  the user's client roles. The `audience` parameter only filters that
  set; asking for an audience outside it is refused.
- In the documented example the new token has `azp` set to the
  requester. The page does not state what `sub` holds or which mappers
  run, and gives no lifetime rule beyond an example of 300 seconds.

### What the repository already knows

The dev realm (`infra/dev-install/keycloak/realm-agents-jukebox.json`)
has three clients — `agents-jukebox-console` (public),
`agents-jukebox-console-web` and `agents-jukebox-gateway`
(confidential) — and no client scope of its own. There is no
`agents-jukebox-api` client yet.

### The realm diff to prepare

1. A client `agents-jukebox-api`, which exists only to be an audience.
2. A client scope carrying an audience mapper for `agents-jukebox-api`,
   assigned to the requester; or client roles on that client granted to
   the users. Without one of them the exchange is refused.
3. A confidential test client standing in for Artie, with the standard
   flow (to sign the user in) and the *Standard token exchange* switch.
   As it exchanges its own token, the `aud` rule is met without more.
4. The `groups` mapper, as full paths (#196), on a scope the requester
   has. The exchanged token is built from the requester's scopes, so
   groups are missing if the mapper sits only on the console clients.

### What only the live run can tell

1. The exact RHBK minor version of the dev install: 26.2 or later is
   the whole answer to "without preview features".
2. The claims of the exchanged token: `sub`, `groups`, `azp`, `aud`,
   and its lifetime.
3. The refusals: a public client, a wrong audience, a token whose `aud`
   lacks the requester.

## Two checks other items wait on

### Hermes model endpoint (#378, item 27.1)

Sources: [Hermes configuration](https://hermes-agent.nousresearch.com/docs/user-guide/configuration/),
[providers](https://hermes-agent.nousresearch.com/docs/integrations/providers).

- Settings live in `~/.hermes/config.yaml`, secrets in `~/.hermes/.env`.
  A custom endpoint is `model.provider: custom` with `model.base_url`,
  saved in `config.yaml`. For non-secret settings `config.yaml` wins
  over the environment.
- `config.yaml` can reference environment variables as `${VAR_NAME}`.
- So the answer to the open question is: **a generated configuration
  file**, not the environment alone. The key can still come from an
  environment variable, which is where OpenShell puts its placeholder.
- `~/.hermes/` also holds `memories/`, `skills/` (the skills the agent
  writes), `sessions/` and `cron/`. These are the directories items
  27.1 and 27.4 version and keep apart from the offering's skills.
- Not confirmed here: that the command is `hermes acp`. The pages read
  describe Hermes as a client of other ACP agents; one third-party list
  names it among ACP agents. Check `hermes --help` on the image.

### Oh My Pi for one issue, then exit (#403, item 29.5)

Source: the Oh My Pi README, as above.

- `omp -p` "answers a single prompt and exits". The README does not say
  how the prompt is passed, nor that tool calls run to completion
  before the exit.
- `omp --mode rpc --no-session` runs over stdio with NDJSON commands
  in and event frames out, and each prompt ends with its own
  `prompt_result`; `--no-ui` keeps dialogs off the wire.
- `--config <file>` points at a YAML overlay, which is how a seat's
  model profile is passed (item 29.6).
- So the loop script has two shapes on paper: `omp -p` if a trial shows
  that it finishes a multi-step task before exiting, otherwise RPC mode
  with the script waiting for `prompt_result`. One trial on the image
  decides.

## Order suggested for the live time

1. S22, row 1 (a single command tells whether the gateway strategy
   exists on 0.1.11). It decides the size of #389 and unblocks the
   orchestra.
2. S18, row (b). It decides the shape of M23.
3. S20, the RHBK version. One command.
4. S19, in full: it is the longest, and nothing above shortens it.
