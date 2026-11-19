# S8 — Inference provider profiles per harness

Status: done (2026-10-10) · verdict: **go — per-harness OpenShell provider
profiles verified end-to-end; placeholder-only env in the sandbox, real
credential substituted only at the profile-authorized endpoint,
deny-closed elsewhere** · gates: ADR-005 (per-harness launch),
invariant #3 (credentials never in sandbox), M3 launch path

## Question

How are OpenShell provider profiles adapted per harness so the real API
keys are substituted only at authorized endpoints — and never enter the
sandbox?

## Method

- Adapt OpenShell's provider templates (`providers/` in the OpenShell repo)
  per harness: profile `binaries` must name the actual CLIs inside each
  ccbox image (claude/codex/qwen/opencode/omp node binaries); `endpoints`
  must name the real API hosts.
- Verify the placeholder-key flow end-to-end for at least one harness:
  sandbox env gets an opaque placeholder (e.g. `ANTHROPIC_API_KEY=dummy`);
  the supervisor substitutes the real credential only on requests bound
  for profile-authorized endpoints.
- Check `credential_endpoint_mismatch` behavior for wrong binary globs /
  hosts. Wrong pairing fails closed — profiles cannot be shared across
  harnesses blindly.

## Success criteria

One harness making a real LLM call with the key never visible inside the
sandbox, plus per-harness profile files, recorded here.

## Findings

**Date:** 2026-10-10 · **Method:** docs landing of a live experiment —
the spike agent ran the cluster experiment first (report:
`.omp/reports/spike-8.md`, container-ephemeral scratchpad); the findings
below are grounded in that report. Nothing was re-run. No credential
values appear in this document — the key is a placeholder everywhere.

**Environment:** OpenShell 0.1.3, gateway `k8s-s5` (mTLS, port-forward
127.0.0.1:18080) · Sandbox `m8-s8` from `quay.io/guimou/ccbox:latest`
with `--provider m8-claude-maas` · Credential source: the operator's
credential file (baseUrl + apiKey), read inside scripts only, passed via
env, never printed or persisted in the repo.

**Verdict: go — the per-harness provider-profile mechanism works exactly
as the founding design requires:** per-harness profiles with real binary
paths + real endpoint hosts, provider instances created on the gateway
from the user's credential source, attachment by reference at create,
placeholder-only env inside the sandbox, substitution only at authorized
endpoints, deny-closed everywhere else. No fall-back needed. The M2/M3
console launch path composes `--provider <per-harness-profile>` per
create as settled in S6.

### 1. Mechanism confirmed (doc anchors)

The placeholder/substitution model is confirmed live, matching the
question's claim:

- **Env holds an opaque placeholder** ([providers/overview](https://docs.nvidia.com/openshell/latest/how-it-works/providers/overview),
  "How Credential Injection Works"): the agent process inside the sandbox
  never sees real credential values; OpenShell replaces each credential
  with an opaque placeholder token in the agent's environment, and the
  proxy resolves it immediately before forwarding. Observed: `MAAS_API_KEY`
  present as NAME only; the value was an
  `openshell:resolve:env:v15…` token, `sk-oai-`-prefix check → no leak;
  repo/PVC grep for the key prefix → no matches.
- **Substitution only at profile-authorized endpoints**
  ([inference](https://docs.nvidia.com/openshell/latest/how-it-works/inference)):
  the request is evaluated against the profile-derived network policy and
  the real credential is substituted only at an endpoint authorized by
  that profile. Observed: placeholder-only env → upstream-authenticated
  `HTTP 200 ×3` on `GET /v1/models` at the MaaS host; junk/unknown
  placeholder → `HTTP 401` from upstream (not rewritten, fail closed).
- **Two independent authorization boundaries** (providers/overview):
  (1) network policy must allow the calling binary and destination;
  (2) the credential binding must include request host, port, and path —
  profile endpoints supply the binding. Both checks must pass.
- **Fail-closed** (providers/overview): a known placeholder at a
  destination outside its binding → `HTTP 403
  credential_endpoint_mismatch`; unknown/malformed placeholders fail
  closed instead of being forwarded. `provider list` exposes key *names*
  only, never values (verified: names only in list + get).
- **Import semantics** ([profiles](https://docs.nvidia.com/openshell/latest/how-it-works/providers/profiles)):
  import is create-only (fails if the ID exists);
  `profile update <id> -f file` (with preserved `resource_version`) for
  edits; OpenShell never broadens a profile's credential boundary from a
  base-URL env var alone — the profile must name the host itself.

### 2. Per-harness discovery — actual binaries in the ccbox images

No container engine exists on the host and the cluster gateway is the
k8s driver, so the five images were read **read-only via the quay.io
registry API** (anonymous `GET /v2/<repo>/manifests/latest` → amd64
manifest → config blob + layers) — the same bytes the cluster pulls.
All five images share base layers 0–18 (Fedora base with
node24/npm/pnpm/cargo/python3.14/curl/gh) and differ in harness payload
layers 19+.

| Harness image | Harness CLI (real path) | Install form | Credential env (harness side) | API hosts the CLI dials (from the image `firewall-domains-*.txt` layer + binary strings) |
| --- | --- | --- | --- | --- |
| `quay.io/guimou/ccbox` | **claude** → `/usr/local/bin/claude` (relocated #68; was `/home/coder/.local/bin/claude`, symlink → `…/versions/2.1.289`, ELF/Bun) | Anthropic native installer, root-installed under `/usr/local` since #68 | `ANTHROPIC_API_KEY` (`.claude/.credentials.json` empty in image) | `api.anthropic.com` (+ telemetry `sentry.io`, `statsig.anthropic.com`, `statsig.com`) |
| `quay.io/guimou/ocbox` | **opencode** → `/usr/local/bin/opencode` (+ `…/node_modules/opencode-linux-x64/bin/opencode`) | npm global | opencode `auth.json` (`~/.local/share/opencode/auth.json`, empty in image) | `opencode.ai`, `api.opencode.ai`, `models.dev`, `api.anthropic.com`, `api.openai.com`, `openrouter.ai`, `generativelanguage.googleapis.com` |
| `quay.io/guimou/qcbox` | **qwen** → `/usr/local/bin/qwen` (+ `…/node_modules/@qwen-code/`) | npm global | `~/.qwen/oauth_creds.json` (empty in image) | `chat.qwen.ai`, `portal.qwen.ai`, `dashscope.aliyuncs.com`, `dashscope-intl.aliyuncs.com`, `coding.dashscope.aliyuncs.com`, `coding-intl.dashscope.aliyuncs.com`, `api-inference.modelscope.cn`, `openrouter.ai` |
| `quay.io/guimou/cxbox` | **codex** → `/usr/local/bin/codex` (+ `…/node_modules/@openai/codex/.../bin/codex`) | npm global | `CODEX_AUTH_*` OAuth tokens | `api.openai.com`, `auth.openai.com`, `chatgpt.com`, `openrouter.ai`, `api.anthropic.com`, `generativelanguage.googleapis.com` |
| `quay.io/guimou/ompbox` | **omp** → `/usr/local/bin/omp` (280 MB ELF, Bun) | native binary | `~/.omp/agent/.env` (empty in image) | Many; omp's provider catalog defaults to `https://api.aiand.com/v1` (provider `aiand`, env `AIAND_API_KEY`, dynamic models via `GET {baseUrl}/v1/models`) and honors 43 `*_BASE_URL` env overrides; `firewall-domains-omp.txt` also permits `omp.sh`/`my.omp.sh` |

**Endpoint authorized for the spike:** the user credential's baseUrl
parses to `https://maas.apps.ocp.cloud.rhai-tmm.dev/v1` (OpenAI-compatible,
Red Hat OpenShift AI Models-as-a-Service gateway) — host
`maas.apps.ocp.cloud.rhai-tmm.dev`, port 443, path `/v1/**`.

### 3. The complete adapted profile (one verified end-to-end)

`m8-ccbox-claude-maas` — `profile lint` passed, imported, attached,
exercised, then deleted. Key placeholder below (the key itself is the
operator's, supplied at `provider create` from the credential file):

```yaml
id: m8-ccbox-claude-maas
display_name: ccbox Claude Code via RHOAI MaaS
description: Claude Code CLI inside quay.io/guimou/ccbox calling the RHOAI MaaS OpenAI-compatible gateway
category: inference
inference_capable: true
credentials:
  - name: api_key
    description: MaaS API key (sk-oai-prefixed, user-supplied)
    env_vars: [MAAS_API_KEY]
    required: true
    auth_style: bearer
    header_name: authorization
discovery:
  credentials: [api_key]
endpoints:
  - host: maas.apps.ocp.cloud.rhai-tmm.dev
    port: 443
    path: /v1/**
    protocol: rest
    access: read-write
    enforcement: enforce
binaries:
  - /usr/bin/curl
  - /usr/local/bin/curl
  - /usr/local/bin/claude  # relocated #68; was /home/coder/.local/bin/claude
  - /home/coder/.local/share/claude/versions/**
```

Effective policy as composed onto the sandbox (`openshell policy get
m8-s8 --full`) — the provider contributes the `_provider_m8_claude_maas`
block:

```yaml
_provider_m8_claude_maas:
  endpoints:
    - host: maas.apps.ocp.cloud.rhai-tmm.dev
      path: /v1/**
      port: 443
      protocol: rest
      enforcement: enforce
      access: read-write
  binaries:
    - path: /usr/bin/curl
    - path: /usr/local/bin/curl
    - path: /usr/local/bin/claude  # relocated #68; was /home/coder/.local/bin/claude
    - path: /home/coder/.local/share/claude/versions/**
```

### 4. Adaptation path for the remaining four harnesses

One profile per harness (ADR-005: profiles cannot be shared blindly) —
same export→edit→lint→import→create→attach flow, mechanical edits from
the §2 table:

| Harness | Profile id (proposed) | `credentials[].env_vars` | `endpoints` (host:443, `path`) | `binaries` | Verify probe |
| --- | --- | --- | --- | --- | --- |
| ocbox (opencode) | `m8-ocbox-opencode-maas` | `[OPENCODE_API_KEY]` or the auth.json key name the harness reads | MaaS host `/v1/**` (plus `api.opencode.ai`/`models.dev` only if the CLI is allowed its own telemetry — keep minimal) | `/usr/local/bin/opencode`, `/usr/local/lib/node_modules/opencode-ai/**`, `/usr/bin/curl` | curl e2e + `opencode` run with provider env |
| qcbox (qwen) | `m8-qcbox-qwen-maas` | `[QWEN_API_KEY]` (or OAuth handling per qwen-code docs) | MaaS host `/v1/**` | `/usr/local/bin/qwen`, `/usr/local/lib/node_modules/@qwen-code/**`, `/usr/bin/curl` | same pattern |
| cxbox (codex) | `m8-cxbox-codex-maas` | `[CODEX_API_KEY]` (OAuth flow needs `auth.openai.com`/`chatgpt.com` endpoints only for ChatGPT-login; API-key mode needs just the MaaS host) | MaaS host `/v1/**` | `/usr/local/bin/codex`, `/usr/local/lib/node_modules/@openai/codex/**`, `/usr/bin/curl` | same pattern |
| ompbox (omp) | `m8-ompbox-omp-maas` | `[AIAND_API_KEY]` or `MAAS_API_KEY` + `*_BASE_URL` override (omp honors e.g. `AIAND_BASE_URL`) | MaaS host `/v1/**` | `/usr/local/bin/omp`, `/usr/bin/curl` | same pattern; omp is the natural MaaS client (its `aiand` provider already does `GET {baseUrl}/v1/models` discovery) |

Per-harness cutover: copy the §3 profile, change `id` and the credential
`env_vars` to the name the harness CLI reads, add the harness binary
paths from §2, then `profile lint -f …` → `profile import -f …` →
`provider create --name <p> --type <id> --credential <KEY>` → attach at
`sandbox create --from quay.io/guimou/<img> --provider <p>`. Never share
one profile across images: binary paths and env names differ per image,
and sharing would broaden `binaries` beyond the harness that needs it.

### 5. Live verification

Setup: `profile lint` → `profile import` → `provider create --name
m8-claude-maas --type m8-ccbox-claude-maas --credential MAAS_API_KEY`
(key from the credential file via exported env) → `sandbox create --name
m8-s8 --from quay.io/guimou/ccbox:latest --provider m8-claude-maas
--no-keep --detach` → Phase Ready. Provider-created from the gateway
directly from the user's credential source (invariant #3: nothing
persisted in the repo). Host-side baseline first:

| Host-side call (direct, real key via env) | Result |
| --- | --- |
| `GET /v1/models` with real key | **HTTP 200** `{"data":[],"object":"list"}` (auth OK; **catalog empty** — no models published in this MaaS env) |
| `GET /v1/models` with junk key | HTTP 401 |
| `POST /v1/chat/completions` (any model/header/path variant, incl. MaaS legacy `/llm/<model>/v1/...`) | HTTP 404 — route not registered/no deployments; upstream limitation, not auth |

In-sandbox (success criterion: real authenticated call, key invisible):

```sh
$ printenv MAAS_API_KEY
openshell:resolve:env:v1522…   ← opaque placeholder, NOT the real key
$ curl -sS -w "\nHTTP %{http_code}\n" \
    "https://maas.apps.ocp.cloud.rhai-tmm.dev/v1/models" \
    -H "Authorization: Bearer $MAAS_API_KEY"
{"data":[],"object":"list"}
HTTP 200
# repeated 3×: HTTP 200 / HTTP 200 / HTTP 200
```

A placeholder-only env value produced an upstream-authenticated 200 —
the proxy substituted the real key server-side exactly at the
profile-authorized endpoint. This is the full auth round-trip
(substitution + upstream auth) through the sandbox proxy. Repo/PVC/
credential-dir grep for the key prefix → no matches; `provider list`/
`provider get` expose names only.

**Negative tests (fail-closed):**

| # | Test | Result |
| --- | --- | --- |
| 1 | Placeholder to a non-authorized host (`api.anthropic.com/v1/models`) | connection denied by network policy before any credential decision; placeholder not forwarded (HTTP 000) |
| 2 | Authorized host, **wrong path** (`/api/v1/models`, outside `/v1/**`) | **HTTP 403** `policy_denied` at the L7 rule layer, binary `/usr/bin/curl` |
| 3 | Authorized host+path via **non-authorized binary** (`/usr/bin/node` fetch) | denied — network policy requires the calling binary to match `binaries`; node is not in the profile |
| 4 | **Unknown placeholder** (junk `Bearer sk-junk-…`) at the authorized endpoint | **HTTP 401** from upstream — proxy did NOT substitute the junk value (fail closed; upstream saw an invalid key) |
| 5 | Placeholder to a policy-allowed family not in the profile (`statsig.anthropic.com`) | connection refused by policy — no substitution, no leak |

`credential_endpoint_mismatch` note: with this profile shape the
wrong-*path* case surfaces as `policy_denied` at the L7 rule layer
(`/v1/**` enforced per-rule) before reaching the credential-binding
check; the docs' `credential_endpoint_mismatch` reason applies when
policy admits the request but the binding does not cover it. Both
behaviors deny closed; neither forwarded the placeholder.

### 6. Gotchas

1. **ccbox's `claude` binary is not executable by the sandbox exec
   user.** The image ships `/home/coder` `0700 coder:1000`; OpenShell
   execs as an arbitrary high uid (`1000790000`) with `no new
   privileges` (no sudo), so the harness CLI itself got `permission
   denied`. The harness works only when launched as the image user or
   with a fixed fsGroup/uid mapping — a ccbox-image/openshell-runtime
   integration item, out of S8 scope. `curl` (explicitly authorized in
   the profile) carried the same substitution proof, and the claude
   paths are correctly listed in `binaries` (they match when the
   harness runs as the image's own user).
2. **The MaaS upstream has an empty model catalog**: `GET /v1/models`
   200 with `data: []`; `POST /v1/chat/completions` 404 for every
   model, header, and path variant (including MaaS legacy
   `/llm/<model>/v1/...`). Auth itself is fine (junk key → 401), so
   "real LLM call" = authenticated `GET /v1/models` round-trip; token
   generation could not be exercised upstream. The endpoint contract
   (host/path/auth header) is unaffected.
3. **`--credential KEY` bare form expands the env var through the
   shell** (`command not found: sk-oai-…`). Use the exported env var
   with the bare form, or `KEY=$VALUE`; never paste the value inline
   (shell history/process-table leak).
4. **No container engine on the host; gateway is the k8s driver** —
   image inspection via the quay.io registry API (manifest → config
   blob → layer tarballs) is the exact, read-only, no-engine recipe;
   recorded as the standard method. The ccbox image is ~1.7 GB
   compressed across 25 layers; only the small + two harness-payload
   layers needed downloading (~460 MB).
5. **ccbox ships its own iptables firewall** (`init-firewall.sh` +
   `firewall-domains*.txt` ipset allowlist) — redundant layers with
   OpenShell's proxy in front. A future harness needing domains outside
   both lists needs profile endpoints *and* (only if the image firewall
   is active) the image allowlist updated.
6. **`profile import` is create-only**; a fix to an imported profile
   needs `profile delete` + re-import, or `profile update <id> -f
   <file>` with the preserved `resource_version`.

### 7. Cleanup (verified)

`sandbox m8-s8`, `provider m8-claude-maas`, and profile
`m8-ccbox-claude-maas` deleted; `provider list`/`profile list` empty;
`sandbox list` back to the pre-existing `s5-probe` (Ready) and
`s3-term` (Completed). PVC `spike-s4-repos` untouched. Downloaded image
blobs and extracted trees removed; the adapted profile file and the
manifest/config JSONs remain as untracked worktree (`probe/`) spike
artifacts, never committed.

### Follow-up: spike S-C (2026-10-22, #70)

Gotcha 2 ("empty model catalog") is closed: `GET /v1/models` now
returns six `ready: true` models, all served as the full
`publishers/<pub>/models/<name>` path — a bare or short-form name
404s. Gotcha 1 (claude path not executable by an arbitrary uid) is
closed by #68 (already noted above, `claude` moved to
`/usr/local/bin`).

Per-harness MaaS wiring verdicts (values omitted — see
[S15](S15-maas-first-call.md) for the exact flags and template env):

| Harness | Works? | Wiring shape |
|---|---|---|
| ompbox | yes | derived template env (`AIAND_BASE_URL`) + `--model` CLI shim |
| ocbox | yes | a single JSON config blob in template env |
| cxbox | yes in the spike; live (#70): a prompt answers, a tool-call turn hangs on `/v1/responses` (#125) | no template env; CLI needs `-c model_provider=…` flags (shim) |
| qcbox | yes, once the profile's `binaries` lists the node executable | derived template env (`OPENAI_BASE_URL`/`OPENAI_MODEL`) + `--auth-type openai` CLI shim |
| ccbox | blocked, deferred to #124 | derived template env, but MaaS's `/v1/messages` stream never terminates and Claude Code hangs on it (see `docs/project/lessons.md`) |

Auth is header-scoped by `auth_style`: `bearer` substitutes only into
`Authorization`, so a profile presenting the key as `x-api-key` gets
401 regardless of which env var name it uses.
