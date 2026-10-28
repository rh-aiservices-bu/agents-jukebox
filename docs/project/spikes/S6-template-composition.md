# S6 — Template-vs-inline composition

Status: done (2026-10-10) · verdict: **settled — template-reference +
per-create attachments in one `CreateSandboxRequest`** · gates: ADR-002
(one template per harness), ADR-006 (backend-owned composition)

## Question

Can a create request express template values + caller PVC mounts + policy +
providers without inline flags, given that `--template` cannot combine with
inline `--driver-config-json`?

## Method

- Check the `@nvidia/openshell-sdk` create surface: does it accept template
  values, driver config and attachments in one request?
- If not, verify that inlining template values (image, cpu, memory) plus
  driver config in one request behaves identically to create-from-template.

## Success criteria

A written answer: the exact composition shape the console backend will use
(ADR-006 backend-owned composition), recorded here.

## Findings

**Date:** 2026-10-10 · **Method:** docs landing of a live experiment —
the spike agent ran the cluster experiment first (full report:
`.omp/reports/spike-5.md`, container-ephemeral scratchpad); the findings
below are grounded in that report. Nothing was re-run.

**Environment:** OpenShell 0.1.3, gateway `k8s-s5` (mTLS,
`allow_driver_config = true`, port-forward 18080) · Cluster: OpenShift
4.21.35 (same S4/S2 cluster), k8s driver · SDK read from the
NVIDIA/OpenShell repo source `main` @ `eeba0e7954c0fb4d8e9e2e29d1bfa68e290eb8b3`
(2026-10-10; the SDK is not on npm — E404; GitHub Packages is the
distribution channel per `sdk/typescript/README.md:5`).

## Answer to the spec question

**Yes — one create request takes template reference + policy + provider
attachments together** (`createFromTemplate` builds a single
`createSandbox` RPC, `client.ts:1057-1080`, with `workloadTemplate`,
`spec.providers`, `spec.policy` in one message). **But no driver-config
field exists on either curated interface** — the driver config lives on
the template itself (`SandboxWorkloadTemplateSpec.driver_config`) for the
template path, and only via `rawSpec` for the inline path. The second
half of the question (inline equivalence) also verified live: the
template path and the inline path produced sandboxes identical in every
workload field (pod spec, resources, PVC mount, effective policy, live
enforcement) — names and `created_from_workload_template` provenance
differ by construction.

## 1. SDK create surface (with source anchors)

All anchors reference the OpenShell repo clone @ `eeba0e79`
(`sdk/typescript/src/client.ts`, `proto/openshell.proto`).

### Curated TypeScript surface

**`SandboxSpec`** — `sdk/typescript/src/client.ts:135-166`: optional
`name`, `workspace`, `image` (→ `spec.template.image`, inline), `labels`,
`environment`, `providers` (provider names, attached by reference), `gpu`,
`command`, `tty`, `serviceExposures`, `policy` (create-time policy,
`SandboxPolicySchema`), `rawSpec` (raw escape hatch).

**`SandboxFromTemplateSpec`** — `client.ts:192-210`: same shape with
`workloadTemplate` (required template reference) replacing
`image`/`environment`/`gpu`/`rawSpec`.

**`rawSpec` semantics** — `client.ts:1037`:
`if (spec.rawSpec) Object.assign(specInit, spec.rawSpec);` — shallow
top-level override, "any field it sets wins". The generated proto type is
reachable as `@nvidia/openshell-sdk/raw` (README.md:286).

**Template CRUD surface** — `client.sandboxTemplates.create/get/listAll/delete`
(README.md:229-253); template type `SandboxWorkloadTemplate` =
`{metadata, spec: {workload: {image, environment, resources: {cpu,
memory}}, driverConfig}}` (README.md:229-242). **No Update RPC exists** —
the service has exactly four template RPCs (`proto/openshell.proto:92-127`:
Create/Get/List/Delete), so template changes are delete + re-create.

### Proto truth (ground under the curated types)

**`CreateSandboxRequest`** — `proto/openshell.proto:1263-1286`: one
message with `spec` (full SandboxSpec), `name`, `labels`, `annotations`,
`await_main_process_attachment`, **`workload_template`** (string,
"Workspace-scoped SandboxWorkloadTemplate name to resolve at creation
time", field 6), `request_id` (at-most-once admission UUID),
`service_exposures`, `workspace_scope`.

**`SandboxSpec` (proto)** — `openshell.proto:1028-1066`: `environment`,
`template` (inline SandboxTemplate), `policy` (SandboxPolicy),
`providers` (repeated names), `resource_requirements`, `command`, `tty`,
`restart_policy`.

**Inline `SandboxTemplate`** — `openshell.proto:1091-1123`: `image`,
`runtime_class_name`, `agent_socket`, `labels`, `annotations`,
`environment`, `resources` (Struct), `user_namespaces`,
**`driver_config`** (field 11): "Driver-keyed opaque config envelope
supplied by the caller. The gateway selects the block matching the active
compute driver and forwards only that inner Struct to
DriverSandboxTemplate.driver_config."

**Template spec** — `openshell.proto:1125-1132`:
`SandboxWorkloadTemplateSpec` = `workload` (SandboxWorkloadConfig: image,
environment, resources) + **`driver_config`** (field 2) + service-level
fields.

**Template resolution + merge** —
`crates/openshell-server/src/grpc/sandbox.rs:452-476`: with
`workload_template` empty, `request.spec` **is** the spec (inline path);
otherwise the template resolves via `sandbox_spec_from_stored_workload_template`
and the request `spec` becomes a governance overlay — `resolved.policy`,
`resolved.providers`, `resolved.command`, `resolved.tty`,
`resolved.restart_policy` are overwritten from it (`sandbox.rs:470-474`),
with `created_from_workload_template` provenance recorded.

Template→spec conversion — `sandbox.rs:816-855`
(`sandbox_spec_from_workload_template`): `workload.image` →
`template.image`, `workload.resources` → `template.resources` Struct
(`{"limits": {"cpu": ..., "memory": ...}}`), **`spec.driver_config` →
`template.driver_config`** — a template's driver config flows to the
compute driver through the exact same field an inline request would use.

**Governance overlay validation** — `sandbox.rs:787-812`
(`validate_template_create_governance_spec`): when `workload_template` is
set, the request `spec` may carry **only** `policy`, `providers`,
`command`, `tty`, `restart_policy`. Hard `invalid_argument` errors for
`spec.log_level`, `spec.environment`, **`spec.template`**,
`spec.resource_requirements` — i.e. the server rejects template+inline
composition at the RPC level, not just the CLI.

**Provider checks** — `sandbox.rs:530-549`: provider names are validated
to exist in the workspace (fail fast `failed_precondition`) plus profile
catalog checks. Provider attachment is by name/reference; the request
never carries credential values.

**Policy path** — `sandbox.rs:558-562`: create-time policy is
canonicalized and validated; `clear_provider_credentialed_markers` runs
first. Static fields (filesystem, landlock, process) are create-only (S2
finding holds: `setPolicy` may only change `networkPolicies`).

**Default image fallback** — `sandbox.rs:554-557`: an empty
`template.image` is filled with the gateway's `default_image()` — matches
the docs "If you omit `--image`, the gateway applies its default sandbox
image at create time" (`docs/how-it-works/sandboxes/templates.mdx:38`).

### CLI surface (installed 0.1.3, verified live)

- `openshell sandbox create` flags: `--template`, `--from`, `--cpu`,
  `--memory`, `--gpu`, `--driver-config-json`, `--provider` (repeatable),
  `--policy`, `--env`/`--label`, `--expose`, `--forward`, `--detach`,
  `--name`.
- Mutual exclusion (verified, error output captured):
  `--template` + `--from` → `error: the argument '--template <TEMPLATE>'
  cannot be used with '--from <FROM>'`; `--template` +
  `--driver-config-json` → `error: the argument '--template <TEMPLATE>'
  cannot be used with '--driver-config-json <JSON>'`. Source:
  `crates/openshell-cli/src/run.rs:579-589` — `--template` combined with
  any of `--from`/`--gpu`/`--cpu`/`--memory`/`--driver-config-json`/`--env`
  → `--template cannot be combined with inline workload flags`.
- CLI composition (`run.rs:618-706`): `--template` → `workload_template`
  set, no inline template; otherwise inline flags build
  `SandboxTemplate { image, resources, driver_config }` under
  `spec.template`. `--policy` and `--provider` ride along on **both**
  paths in the same request (`run.rs:676-699`).
- Templates: no update command — `sandbox template
  create|get|list|delete` only (delete + re-create to change).

## 2. Template-vs-inline equivalence (live, verified)

Both requests used the same harness image
(`quay.io/guimou/ccbox:latest`), resources (cpu 2, memory 4Gi), the
S4-settled PVC driver config (`spike-s4-repos` at `/sandbox/repos`), and
the same S2-settled policy file (filesystem read_write
`[/sandbox/repos/repo-a, /tmp, /dev/null]`, ro list, `hard_requirement`).

**Path A — template:** `openshell sandbox template create s6-tpl`
(image, cpu, memory, PVC driver config JSON) then
`openshell sandbox create --name s6-tpl-sandbox --template s6-tpl --policy
s6-policy.yaml --detach`.

**Path B — inline:** `openshell sandbox create --name s6-inline --from
quay.io/guimou/ccbox:latest --cpu 2 --memory 4Gi --policy s6-policy.yaml
--detach --driver-config-json '{...same PVC config...}'`.

**Observed — identical across both sandboxes:**

| Property | `--template s6-tpl` | inline `--from` + driver-config |
| --- | --- | --- |
| Phase / readiness | Ready (ConfigurationReady True) | Ready (ConfigurationReady True) |
| Pod image | `quay.io/guimou/ccbox:latest` | `quay.io/guimou/ccbox:latest` |
| Pod resources | limits+requests `{cpu:2, memory:4Gi}` | limits+requests `{cpu:2, memory:4Gi}` |
| PVC volume | `repos → spike-s4-repos` | `repos → spike-s4-repos` |
| Volume mount | `repos → /sandbox/repos` (rw) | `repos → /sandbox/repos` (rw) |
| Runtime mounts | OpenShell `/.openshell/*`, `/run` set (identical) | identical |
| Effective policy | filesystem+landlock candidate verbatim, `include_workdir: false`, source `sandbox`, version 1 | verbatim identical |
| Enforcement (live exec) | write into `repo-a` allowed; read `repo-b/README.md` → `Permission denied` | identical matrix |
| `created_from_workload_template` | `{name: s6-tpl, resource_version: "1"}` | `null` |

The only difference is the provenance annotation (and template-path
bookkeeping); the resulting pod spec, resources, mounts, policy, and
enforcement behavior are indistinguishable. **Equivalence holds.**

Gotcha respected (S7): no stray `--` tokens; every flag value validated
by `--help` before submission — no silent 300 s provisioning timeout
occurred.

## 3. Per-create attachment surfaces (live, verified)

**Policy (`--policy`, create-time):** attached on both paths in the same
request as the template/inline flags (§2). Effective policy readback
matches the candidate file byte-for-byte; `policy_source: sandbox`;
enforcement verified by live exec matrix (repo-a rw, repo-b denied).
Matches S2 §6: this is the only path that applies filesystem/Landlock/
process settings, and it composes with `--driver-config-json` and with
`--template`.

**Providers (`--provider`, repeatable, by reference):**

1. Provider profiles are import-only — the gateway ships none (`profile
   list` → empty until import). Imported the OpenShell-bundled
   `providers/claude-code.yaml` profile (`profile lint` → passed,
   `profile import --global` → imported 1).
2. Provider creation validates credential keys against the profile: the
   accepted stored key for `claude-code` is the env-var alias
   `ANTHROPIC_API_KEY` (`crates/openshell-providers/src/profiles.rs:1117-1131`
   — "Workload-injectable credentials use their declared environment
   aliases"). `provider create --name s6-test-provider --type claude-code
   --credential ANTHROPIC_API_KEY=<dummy>` → created (a raw-value dummy,
   never a real credential; profile deleted after the experiment).
3. `sandbox create --template s6-tpl --policy ... --provider
   s6-test-provider --detach` → one request, sandbox Ready;
   `sandbox provider list s6-prov` shows the provider attached.
4. **Credential-value audit (invariant #3):** the pod spec's `agent`
   container carries only 4 env entries (`OPENSHELL_TELEMETRY_ENABLED`,
   `OPENSHELL_OCI_IMAGE_USER`, `OPENSHELL_SANDBOX_UID/GID`) — no
   credential value anywhere in pod env; inside the sandbox,
   `ANTHROPIC_API_KEY` is present but holds a **placeholder** (length 61,
   does **not** contain the stored dummy value — `grep` for the stored
   value inside the sandbox → 0 matches). Secrets reach the sandbox by
   reference-resolution, never composed into the create request, pod
   spec, or env.

**Templates on the gateway:** `sandbox template list` → empty (none
pre-exist; the five harness templates do not exist yet — creating them is
M2 console-backend work, one template per harness image).

**SDK provider methods:** `client.sandbox.attachProvider(name, 'claude')`
/ `listProviders` / `detachProvider` (README.md:200-214) for post-create
changes; `providers: string[]` on both create interfaces for create-time
attachment. `client.providers.getCredentials` (README.md:118-146) is the
operator-side retrieval helper — direct mTLS, "No sandbox or provider
attachment is required", explicitly "Do not log the result".

## 4. Settled composition shape (what the console backend will use)

**Decision: template-reference + per-create attachments, one
`CreateSandboxRequest` per launch.** Concretely, per worker launch:

```ts
// One-time per harness (M2 setup), workspace-scoped, no Update RPC:
await client.sandboxTemplates.create({
  metadata: { name: 'ccbox-ompbox' },        // one template per harness image
  spec: {
    workload: {
      image: 'quay.io/guimou/<box>:<tag>',   // invariant #5: one image per harness
      resources: { cpu: '2', memory: '4Gi' },
    },
    driverConfig: { kubernetes: {           // caller PVC mounts (S4-settled shape)
      volumes: [{ name: 'repos',
        persistent_volume_claim: { claim_name: '<repos-pvc>', read_only: false } }],
      containers: { agent: { volume_mounts: [
        { name: 'repos', mount_path: '/sandbox/repos', read_only: false }] } },
    }},
  },
}, { workspace: 'default' });

// Per launch — ONE request, template + per-create attachments:
const sandbox = await client.sandbox.createFromTemplate({
  workloadTemplate: 'ccbox-ompbox',          // template owns image+resources+driver config
  policy: {                                   // invariant #2: per-sandbox policy, every launch
    version: 1,
    filesystem_policy: { read_write: ['/sandbox/repos/<repo>', '/tmp', '/dev/null'],
      read_only: ['...baseline...'] },
    landlock: { compatibility: 'hard_requirement' },
  },
  providers: ['github'],                      // invariant #3: names only, never values
  labels: { 'agents-jukebox.io/session': sessionId },
  command: [],                                // empty → gateway default login shell + TTY
});
```

Mapping of the five harnesses (invariant #5): five template objects
(`ccbox-ompbox`, `ccbox-claude`, `ccbox-codex`, `ccbox-droid`,
`ccbox-gemini` — final naming at M2), each with exactly one
`quay.io/guimou/<box>:<tag>` image; no template bundles images. The repos
PVC driver config is shared shape across templates (per-template copy —
the template owns it; PVC claim name per deployment).

Invariants check:

- **#3 (providers by reference):** verified — create request/pod spec
  carry provider *names* only; sandbox env gets a placeholder, raw value
  never appears (§3 audit).
- **#5 (one image per harness):** template-per-image mapping above; the
  gateway validates nothing about bundling — the shape simply never puts
  two images in one template (a template has a single `workload.image`).
- **#6 (no secrets in env/mounts):** template `environment` and
  per-create env are for shared non-secret config only (CLI warns on
  credential-looking values: `warn_credential_env_vars`,
  `run.rs:555-557`); secrets flow via providers only (§3). No secret
  mounts used.
- **#2 (policy in every launch path):** `create.policy` is the
  create-time safety boundary on **both** the template path
  (`SandboxFromTemplateSpec.policy`) and the inline path
  (`SandboxSpec.policy`); the governance overlay keeps it available on
  the template path (`resolved.policy = governance_spec.policy`,
  `sandbox.rs:470`). The settled composition always sets it.

Consequences for the console backend (M2):

- Compose `createFromTemplate` requests; never inline workload fields
  (server hard-rejects the mix, `sandbox.rs:787-812`).
- Template changes (image bump) = delete + re-create template (no update
  RPC); sandbox-level policy change = sandbox recreate (S2 §6 stands).
- `rawSpec` remains the escape hatch for proto fields the curated shape
  omits (e.g. `template.runtime_class_name` for optional Kata hardening,
  S9).
- `request_id` (at-most-once admission UUID, `proto/openshell.proto`
  `CreateSandboxRequest`) is available for durable admission of
  backend-launched sandboxes — worth using from M2.

## 5. Cleanup (verified)

Sandboxes `s6-tpl-sandbox`, `s6-inline`, `s6-prov` deleted (delete drains
~30-60 s; confirmed gone before proceeding); templates `s6-tpl`,
`s6-tpl-bare` deleted → `sandbox template list` empty; provider
`s6-test-provider` and profile `claude-code` deleted (`--global`) →
`provider list` and `profile list` empty. PVC `spike-s4-repos` untouched
(`sandbox-attachable=true`, workspace `default`; repo-a/repo-b intact).
Remaining pods: only pre-existing `s5-probe` (Ready), `s3-term`
(Completed) + gateway; the two `os-supervisor` pods are
owner-referenced runtime pods (verified via ownerReferences — no strays).
Gateway `Connected / 0.1.3` after the run; admission settings never
disabled. Worktree `probe/` holds only the throwaway `s6-policy.yaml`
(untracked); nothing committed.

**Verdict: settled — the console backend composes template-reference
creates (one named `SandboxWorkloadTemplate` per harness image owning
image/resources/PVC driver config) plus per-create attachments (policy,
providers by reference, labels, command) in ONE `CreateSandboxRequest`
via `createFromTemplate`; template+inline composition is impossible by
design (CLI arg conflict + server `invalid_argument`), inline is the
verified equivalent fallback (rawSpec carries driver config); provider
attachment verified by-reference with placeholder-only env; policy attach
verified on every path; all four invariants hold.**
