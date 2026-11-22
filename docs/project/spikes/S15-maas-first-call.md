# S15 — First LLM call through RHOAI MaaS, per harness (spike S-C)

Status: done (2026-10-22, #70) · verdict: **go for ompbox, ocbox, cxbox
and qcbox; no-go for ccbox** — four CLIs answer through the provider
with the key never in the sandbox (qcbox once its profile lists the node
executable); Claude Code hangs on MaaS's `/v1/messages`, whose stream
never terminates (#124) — **re-probed 2026-11-21: the stream terminates;
ccbox's blocker is now #227, see the note below** · gates: M6 item 6.3
(#70)

Referred to as "spike S-C" in M6 issues, commits and code comments. It
follows up [S8](S8-provider-profiles.md) § Follow-up: spike S-C.

> **Re-probe (2026-11-21, #227).** The unterminated-stream premise below
> does not reproduce on the current MaaS build: from inside a sandbox with
> the provider-injected key, `POST /v1/messages` answered 200 in 0.56 s
> and `"stream":true` answered 200 in 0.60 s including
> `event: message_stop`. ccbox's remaining blocker is one layer up — vLLM's
> Anthropic-compatible route rejects Claude Code 2.1.303's inline
> `role:"system"` message entry with 400 `literal_error` (#227, filed
> upstream; #230 is the translating-proxy fallback). The measured
> 2026-10-22 findings are kept as history; the durable fact block lives in
> [`lessons.md`](../lessons.md) § MaaS.

## Question

With the provider profiles from S8 and the sandbox-uid images from
[S13](S13-harness-images-launch-path.md), can each harness make a real
LLM call to RHOAI MaaS (OpenAI-compatible, served models only, no
Anthropic-hosted models; user decision 2026-10-22)? Four sub-questions:

1. **Q1 models.** What does `GET /v1/models` return through the
   provider, and which model id must a client send?
2. **Q2 Anthropic route.** Does MaaS serve `POST /v1/messages`, and can
   Claude Code use it?
3. **Q3 per harness.** Which env and flags make each CLI answer a prompt
   and run a tool call?
4. **Q4 key not in env.** Is every credential in the sandbox the
   `openshell:resolve:env:` placeholder?

## Method

On the dev cluster (OpenShell 0.1.5, console release `agents-jukebox`
rev 13 for the first run and rev 14 for the second, namespace
`openshell`), one probe sandbox `sc-<harness>` at a
time, created from `<harness>-worker` with the matching `m8-*-maas`
provider and the composed launch policy, through the console's gateway
facade. A prompt ("reply with exactly the word pong"), then a tool call
(run `uname -s`), per harness. A second run (22:45–23:10 UTC) followed
the profile binary fixes the user approved. Logs were checked for key
strings and bearer values: none. The MaaS host is written `<maas-host>`
below.

## Success criteria

Per harness: a prompt answered and a tool call run, with the key held by
the provider only.

## Findings

| Q | Verdict |
|---|---|
| Q1 | HTTP 200, six models, all `ready: true`, served as the **full** path `publishers/prelude-maas/models/<name>` (bge-m3, gemma4, glm-53-flash, llama-32-3b, llama-4-scout-17b-16e-w4a16, nemotron-cascade-2-30b; bge-m3 is an embedding model). `gemma4` or `prelude-maas/gemma4` gets 404. The S8 "empty catalog" gotcha no longer holds. |
| Q2 | The route exists and returns valid Messages SSE, including with Claude Code's exact request shape replayed by curl. But **the chunked response never sends its terminating zero-length chunk** (`curl --raw`); `/v1/responses` behaves the same, `/v1/chat/completions` terminates. Auth must be `Authorization: Bearer` (`auth_style: bearer`); `x-api-key` gets 401, so Claude Code must use `ANTHROPIC_AUTH_TOKEN`. Claude Code **hangs**: 200 in about 0.5 s, then "Slow first byte: no stream chunk 30.0s after request sent", killed by the timeout, also with `--bare --tools ""`. Whether MaaS/vLLM or the OpenShell L7 relay drops the terminator is not proven; a direct call outside the sandbox would tell. |
| Q3 | See the table below. |
| Q4 | Confirmed in all five sandboxes: every key, token, secret, auth or credential variable is the placeholder; no proxy env vars. Egress is transparent (MaaS resolves to a supervisor IP) and authorization is by the calling executable. |

Per harness (gemma4; glm-53-flash also made tool calls under omp):

| Harness | Result | Wiring that worked |
|---|---|---|
| ompbox (omp 18.12.2) | prompt and bash tool call work; `omp models` lists all six | `AIAND_BASE_URL=https://<maas-host>/v1` and `--model aiand/publishers/prelude-maas/models/gemma4` |
| ocbox (opencode 1.19.3) | prompt and bash tool call (`--auto`) work | `OPENCODE_CONFIG_CONTENT` (a provider `maas` with `@ai-sdk/openai-compatible`, `baseURL`, `apiKey: {env:OPENCODE_API_KEY}`, the model list and a default model) and `OPENCODE_DISABLE_MODELS_FETCH=true` |
| cxbox (codex 0.163.0) | prompt works (Responses API; the client stops at `response.completed`); tool call not exercised in the spike | codex **ignores `OPENAI_BASE_URL`** and dials `api.openai.com`; it needs `-c model_provider=maas -c model_providers.maas.base_url=… -c model_providers.maas.env_key=CODEX_API_KEY -c model_providers.maas.wire_api=responses -m <model>` and `</dev/null` |
| qcbox (qwen 0.25.3) | first run: `connect EACCES` — qwen is a node script, the connecting executable is `/usr/bin/node-24`, absent from the profile. After the profile added it: prompt (7 s) and a scoped tool call (`--allowed-tools "run_shell_command(uname)"`, 8 s) work | `OPENAI_BASE_URL`, `OPENAI_MODEL`, the key under `OPENAI_API_KEY`, and `--auth-type openai`; `--allowed-tools` is an array flag, so the prompt goes first |
| ccbox (Claude Code 2.1.303) | first run blocked: `/usr/local/bin/claude` missing from the profile's `binaries`. After the fix: hangs on the unterminated stream (Q2) | `ANTHROPIC_BASE_URL=https://<maas-host>`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_MODEL` and the small/fast model set to the served id, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` |

Template env cannot expand `$OTHER_VAR`: `OPENAI_API_KEY="$QWEN_API_KEY"`
stays a literal. Credential aliasing is therefore done by naming the
profile's credential env var what the CLI reads natively.

Denied during the run and not worked around: the ccbox profile fix in
the first run (applied later by the team lead on the user's explicit
instruction), and a codex tool call with
`--dangerously-bypass-approvals-and-sandbox`.

## Design impact

- #70: two shared-env keys (`JUKEBOX_LLM_BASE_URL`, `JUKEBOX_LLM_MODEL`)
  drive a derived per-harness template env
  (`apps/backend/src/launch/inference-env.ts`) and CLI shims for qwen,
  codex and omp (`term/bootstrap.ts`, ADR-004 as amended). The ccbox and
  qcbox credentials are renamed `ANTHROPIC_AUTH_TOKEN` and
  `OPENAI_API_KEY`; the qcbox profile lists `/usr/bin/node-24`
  (ADR-012 as amended).
- Live after #70 (console rev 15): ompbox and ocbox pass prompt and tool
  call; cxbox answers but its tool-call turn hangs on `/v1/responses`
  (#125); ccbox is deferred to #124 (a translating proxy to
  `/v1/chat/completions`, or an upstream fix) — superseded 2026-11-21:
  the stream terminates, and the blocker is #227 (see the Re-probe note
  above); qcbox passes prompt and tool call (2026-10-23), after its
  provider was recreated under the new name.
- Facts kept in [`lessons.md`](../lessons.md) (MaaS model ids,
  unterminated streams, aliasing, the qwen wrapper path, codex env).
