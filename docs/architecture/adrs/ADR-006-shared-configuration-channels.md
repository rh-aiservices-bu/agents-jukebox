# ADR-006 — Shared configuration: backend-injected env and PVC-hosted central AGENTS.md, not ConfigMap mounts

> **Amended by [ADR-012](ADR-012-credential-relay-and-curated-exposure.md) (2026-10-22).** Channel 1 (shared non-secret env) now rides the inline create spec `environment`, merged with per-agent env, instead of being baked into templates. Channel 2 (providers) is unchanged in mechanism; the relay is its creation path. Channel 3 (central `.config/AGENTS.md` by clone-time symlink) is retired with the shared repos PVC.

Status: decided (2026-10-09) · create-request composition settled + verified
live (spike S6, 2026-10-10) · channel-3 wiring mechanism spike-verified
(spike S7, 2026-10-10) · six-template re-create lifecycle addendum
(2026-10-16, M3 #39) · **amended 2026-11-30** (§ Addendum: the optional
Anthropic proxy key, #230)

## Context

The founding brainstorm asked for ConfigMap/Secret mounts for shared env
vars and a centrally hosted AGENTS.md applied to every sandbox — mirroring
the ccbox host-home pattern (`~/.omp/agent` mounted from the host).

## Options considered

1. **Caller-selected ConfigMap/Secret volumes** into sandboxes.
2. **Backend-injected env + PVC-hosted central config.**
3. Baking shared env into harness images.

## Decision

Option 2, via three supported channels:

1. **Global env via `--env` at create time.** The console backend reads a
   ConfigMap of shared non-secret env vars (TZ, proxy, tool defaults) via
   its own ServiceAccount and injects them into every sandbox it launches.
   Nothing secret: the agent can read plain env values.
   M5 note: the console chart bakes `TZ: "UTC"` as the default under
   `values.sharedEnv.data` (operator-extendable — proxy/tool keys stay
   fill-ins, cluster-specific values are deliberately not defaulted).
2. **Secrets via OpenShell providers only.** Secret env (API keys, tokens)
   never goes through `--env` or file mounts; it attaches per create via
   providers (inference, git), injected only for approved endpoints, never
   visible to the agent or the backend. Verified end-to-end by spike S6:
   provider attachment is by name/reference in the create request — the
   pod spec carries only placeholder env, and the raw credential value is
   absent from the create request, pod spec, and sandbox env.
3. **Central per-harness instruction files on the repos PVC** at
   `/sandbox/repos/.config/` (AGENTS.md/CLAUDE.md/...), maintained once,
   wired into each repo by **clone-time symlink bootstrap (spike S7,
   verdict go)**: the clone sandbox links `.config/<file>` into every
   repo it clones behind a never-clobber guard (`-e || -L` — a
   pre-existing file or symlink always wins, verified byte-identical).
   `AGENTS.md` is the single canonical name — all five harnesses read a
   repo-root `AGENTS.md` natively (Claude Code since v2.1.277, Qwen,
   OpenCode, Codex, omp); per-harness files exist only for
   harness-specific additions. Absolute symlink targets are portable
   because every sandbox mounts the PVC at the identical path
   `/sandbox/repos`. Harness `@`-imports are the documented fallback
   for symlink-free (Windows) checkouts; the default worker policy
   (`include_workdir: true`) already reaches `.config/`, while the
   pinned-repo S2 worker shape needs one extra
   `read_only: [/sandbox/repos/.config]` entry. Mirrors the ccbox
   host-home pattern: config lives outside the projects, applied to all
   projects without redefinition.

**Backend-owned create composition (spike S6):** the console backend
composes create requests as **template-reference + per-create
attachments** in one `CreateSandboxRequest` via `createFromTemplate` —
one named `SandboxWorkloadTemplate` per harness image (invariant #5)
owns image + resources + driver_config (the repos PVC mounts per
ADR-002), while the request's governance overlay carries the per-create
fields: policy, provider names only (channel 2), command, `tty`,
`restart_policy` — and nothing else inline. On the template path the
template owns `environment`: shared non-secret env (channel 1) is
baked into the template at create time, and the server hard-rejects
`spec.environment` when a template is set. Template and inline workload
fields are mutually exclusive by design (CLI arg conflict + server
`invalid_argument`); the inline path is the verified equivalent
fallback.
`rawSpec` is the escape hatch for proto-only fields (e.g.
`template.runtime_class_name`, Kata S9).

## Why

- Verified against the gateway configuration reference (v0.1.3): **the
  typed Kubernetes driver config does not support caller-selected Secret
  or ConfigMap volumes or environment references** — automatic
  service-account tokens and projected token volumes are prohibited.
  Enabling it would require disabling resource admission — a global
  weakening, rejected.
- Option 3 rebuilds images per change and contradicts the
  one-template-per-harness upgrade model (ADR-002).
- Secrets via `--env` would expose them to the agent; providers are the
  supported mechanism.

## Consequences

- Shared env changes take effect on *new* sandboxes (create-time env);
  running sandboxes keep their env — same lifecycle as ccbox. Verified
  by spike S6: on the template path the governance overlay replaces only
  `policy`, `providers`, `command`, `tty`, `restart_policy`; the template
  owns `environment`, and the server hard-rejects `spec.environment` when
  a template is set.
- Template changes (image bump) = delete + re-create template — the
  service has no Update RPC (exactly four template RPCs: Create/Get/
  List/Delete, spike S6).
- The console config screen manages both: the env-var list (ConfigMap
  owned by the console) and the central instruction files (PVC).
- Central instruction files must not clobber per-repo ones — enforced by
  the S7 wiring guard (skip-if-present, `-e || -L`), verified
  byte-identical on pre-existing files (spike S7). The wiring symlinks
  themselves are sandbox-runtime artifacts and are never committed
  (Windows `core.symlinks` checkout hazard); central files stay
  console-owned (Claude Edit/Write refuse symlink writes).
  `AGENTS.md` is the single canonical wiring name — all five harnesses
  (Claude Code v2.1.277+, Qwen, OpenCode, Codex CLI, omp) read a
  repo-root AGENTS.md natively, which is why clone-time symlink wiring
  beats `@`-import wrappers for the console flow: an absolute `@import`
  resolving outside the repo triggers Claude Code's one-time
  external-import approval dialog (spike S7 §1).
**Addendum (2026-10-16, M3 #39 — the six-template re-create lifecycle,
Q2 ratified):** channel 1's env source is the backend's own ConfigMap
read (`readSharedEnv` — SA token, 404/absent → empty, 403 fail-loud);
on the template path the env bakes into `spec.workload.environment` at
template create, so every env change re-creates the SIX console-owned
templates — the five harness templates AND the clone flow's
`repos-clone` (both must carry the env like the workers do; the clone
template is seeded by the same `seedHarnessTemplates` path, as its
sixth delete+create pair). This is the only conformant maintenance
path: there is no template Update RPC (four RPCs: Create/Get/List/
Delete), and per-launch `spec.environment` is hard-rejected when a
template is set (Decision above). Consequences unchanged: env changes
take effect on *new* sandboxes only; running sandboxes keep their env.
Secrets never ride this channel — credential-looking keys warn+include
but the channel 2 boundary (providers only) is unchanged.

**Addendum (2026-10-22, #70 — derived inference env):** two channel 1
keys, `JUKEBOX_LLM_BASE_URL` and `JUKEBOX_LLM_MODEL`, drive a backend-
derived per-harness env (`apps/backend/src/launch/inference-env.ts`,
spike S-C): each harness's native MaaS env var names are harness
knowledge in code, and only the two generic keys' values are deploy
config. `harnessTemplateEnv` reserves the derived keys per harness —
a shared env that already defines one of them fails the seed loud
(the key name only, never its value, invariant 3). Setting neither key
is the "inference wiring off" state, so an install that never sets them
keeps today's behaviour exactly. The derivation follows channel 1 to
the inline create spec when ADR-012 lands (M8); only the call site
changes. No change to channel 2 (providers remain the only secret
channel).

**Done in #80:** the call-site move landed — `composeAgentEnvironment`
(`apps/backend/src/agents/runtime.ts`) merges the shared env (and the
derived inference env) into the inline create spec's `environment`,
with `HOME=/sandbox/home` forced last (ADR-010 #79/#80 amendments). No
further change to this ADR's channels or mechanism. #88 extends the
same composer: agent env (`agent_config.env`) merges over the shared
env with #85's reserved names dropped (compose-time defence in depth,
key names only in logs), and a successful create/recreate clears
restart-required via `markConfigApplied` — on `already_exists` the
marker is left untouched, so restart-required stays true (the safe
direction).

**Addendum (2026-11-30, #230 — the optional Anthropic proxy key):** a third
channel 1 key, `JUKEBOX_ANTHROPIC_BASE_URL` (https, ending `/v1`), routes
**ccbox only** through the chart's opt-in MaaS translating proxy;
`deriveInferenceEnv` uses it for `ANTHROPIC_BASE_URL` (trailing `/v1`
stripped, exactly as `JUKEBOX_LLM_BASE_URL` is used today) and every other
harness ignores it. It is an **input** key, not a derived one — it adds no
reservation — but setting it without the `JUKEBOX_LLM_BASE_URL`/
`JUKEBOX_LLM_MODEL` pair (which still supply ccbox's model ids) fails loud
naming the key, and unset or empty is byte-identical today's behaviour.
Channel 2 is unchanged: the credential is still substituted by the
supervisor, now on the proxy's host with `/maas/v1/**` when the proxy is
enabled; channel 1 still carries non-secret values only (a URL is
agent-readable by design).
