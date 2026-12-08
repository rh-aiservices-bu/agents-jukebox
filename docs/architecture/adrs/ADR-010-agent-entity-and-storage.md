# ADR-010 — The agent is the unit: persistent record, private volume, optional shared volume

Status: decided (2026-10-22, Phase 3 redirection) · supersedes ADR-002 and
ADR-003 · live-verified in M8 (plan item 8.4, 2026-10-23)
· amended 2026-10-23 (#79): volume at /sandbox/home
· amended 2026-10-23 (#80): runtime lifecycle, live-verified
· amended 2026-11-06 (#92): the shared-volume registry and the mount name
· amended 2026-11-12 (#183): the running cap reads the single-flight
  3 s TTL status sweep, not a live count
· amended 2026-11-27 (#262): presence never reads `default_command`; the
  pane-command annotation is retired
· amended 2026-11-30 (#256): the console's PVC writes are admission-guarded
  (a chart-shipped ValidatingAdmissionPolicy), not RBAC-scoped
· amended 2026-12-06 (#417): the offering release on the agent row (ADR-017)
· amended 2026-12-07 (#401): the private volume need not be shared; the
  access mode and binding mode are settings (single-attach default)

## Context

Phases 0–2 modelled a **launch**: a stateless `<harness>-<repo>` sandbox
over one shared repos PVC, isolated by a per-sandbox filesystem policy
pinning one repo (ADR-002, ADR-003). The user's actual goal is a portal
where people own and share **agents** that persist across sessions and
carry their own configuration, storage and credentials. A stateless
launch has nowhere to hang that state, and a shared repos PVC makes
"my agent's data" a policy artefact rather than a volume.

## Options considered

1. Keep the shared repos PVC and add an agent record pointing at a repo
   directory.
2. **Agent record in PostgreSQL + one console-owned PVC per agent, mounted
   at `/sandbox`; optional admin-registered shared PVC mounted at
   `/sandbox/shared/<name>`.**
3. Rely on OpenShell's default per-sandbox workspace PVC as the agent's
   storage.

## Decision

Option 2.

- An **agent** is a row: id, name, owner, harness, storage mode, volume
  names, generation, plus configuration (ADR-012) and shares (ADR-011).
- The agent's **sandbox** is its runtime, named `agent-<id>`, created
  from the inline spec (image and resources from the harness catalog),
  stopped and resumed without losing state, **recreated** (generation
  bump) when a startup-only setting changes.
- The agent's **volume** is a PVC the backend creates through the
  Kubernetes API with the admission labels, mounted at `/sandbox` (see
  the 2026-10-23 #79 amendment below: it mounts at `/sandbox/home`
  instead, and `environment.HOME` is set there): it is
  `HOME`, the harness state and the workspace at once. It lives as long
  as the agent; deleting the agent deletes it after explicit
  confirmation.
- A **shared volume** is a PVC an administrator registered; a user may
  attach one at creation, mounted read-write at `/sandbox/shared/<name>`.
- The per-sandbox **filesystem policy** stays mandatory (invariant 2):
  `read_write` grants `/sandbox` (and the shared mount), `/tmp`,
  `/dev/pts`; `hard_requirement`; nothing else from the cluster is
  visible.

## Why

- Option 1 keeps every Phase 0–2 constraint (byte-identical prover
  boundaries, policy-as-isolation between neighbours on one volume,
  clone-as-entry) for no product gain.
- Option 3 ties data to the sandbox: a recreate (needed for any
  filesystem-policy change, see `lessons.md`) would destroy it.
- Driver `HOME` is `/sandbox` on the Kubernetes path and any mount under
  `/sandbox` replaces the default workspace PVC (S2, S4), so mounting the
  agent volume there needs no image or driver change.
- Isolation becomes a volume boundary first and a policy second: two
  agents never share a filesystem unless an admin volume is attached on
  purpose.

## Consequences

- The backend needs RBAC on `persistentvolumeclaims` in the sandbox
  namespace; the chart grants it. Volumes are CephFS RWX (what the
  cluster offers; RWO would also work but hides the volume from the
  console).
- The repo list, clone flow, clone sweeper, `<harness>-<repo>` naming,
  worker labels and the second-worker warning are retired (plan item
  8.7). Cloning is something the agent does inside its volume with its
  own git credentials (ADR-012).
- Sandbox templates are retired: the inline path is required for
  per-agent env (template path rejects `spec.environment`), and S6 showed
  it equivalent. The harness catalog (M10) replaces the template set.
- The requestId derivation changes to (workspace, agent id, generation);
  the bump-once retry on poisoned ids stays (ADR-009 amendment).
- Shared agents share the volume, the credentials and the tmux session.
  Accepted for Phase 3; per-user sessions are later work.
- Open verification: the full inline spec (image + mounts + env +
  providers + network policy) in one create request has not been sent
  live yet; item 8.4 does it first.

> **Note (2026-10-22, #68):** M6 6.1 bridges state ephemerally ahead of
> this ADR's agent volume: each harness image now pre-creates its exact
> state dirs under `/sandbox` at 0777 (manifest
> `/etc/codebox/sandbox-state-dirs`, matching `HARNESS_STATE_DIRS`), plus
> relocates `claude` and omp natives under `/usr/local`. When M8 mounts
> the per-agent volume at `/sandbox` (above), that mount hides the
> image's baked-in dirs — harmless, since by then `/sandbox` is granted
> read-write wholesale. The binary relocations and the `profile.d` env
> restoration stay regardless of the storage model.
>
> **Amendment (2026-10-23, #79):** The agent volume cannot mount at
> `/sandbox` itself. OpenShell 0.1.5's `validate_workspace_mount_target`
> (`crates/openshell-core/src/driver_mounts.rs:200-208`; upstream test
> `driver.rs:9590`) rejects any caller mount that is or contains the
> workspace root (`/sandbox`, `DEFAULT_WORKSPACE_ROOT`) with "mount
> target '/sandbox' is reserved for the OpenShell workspace"; a mount
> strictly below it is accepted and disables the default workspace PVC.
>
> Chosen path: the PVC `agent-<id>` mounts at `/sandbox/home` instead;
> 8.4's inline create spec sets `environment.HOME=/sandbox/home` — the
> supervisor lets spec env override `HOME` for the main process and exec
> sessions (`crates/openshell-sandbox/src/process.rs:182-202,232-247`;
> `boundary_exec.rs:155-173`) — so no image change is needed (every
> harness image derives its state paths from `$HOME`,
> `CLAUDE_CONFIG_DIR:=${HOME}/.claude` and similar). The per-sandbox
> filesystem policy keeps `/sandbox` (not just `/sandbox/home`) in
> `read_write`, so it still covers the agent-home mount and the shared
> mount at `/sandbox/shared/<name>`.
>
> What persists: `HOME` on the agent volume. Any harness state written
> to an absolute `/sandbox/...` path outside `HOME` (the image-baked
> `/sandbox/.<harness>` dirs from #68's `HARNESS_STATE_DIRS`) stays on
> the image's ephemeral filesystem, not the volume; 8.4 owns making each
> harness's state land under `HOME` instead.
>
> Volume lifecycle (refines the Decision above, now implemented by #79):
> created on `POST /api/agents` (the backend waits for Bound before
> answering, rolling back the PVC and the agent row on failure — except
> a 409 on create, which means nothing was created by this request and
> is left alone), deleted on `deleteData=true`, otherwise labeled
> `agents-jukebox.io/orphaned=true` and stripped of
> `openshell.ai/sandbox-attachable` for a cluster admin to reclaim later
> (`kubectl delete pvc -l agents-jukebox.io/orphaned=true`). The Decision
> above only said "deleting the agent deletes it after explicit
> confirmation" — the `deleteData=false` orphan branch, the Bound wait
> and the rollback are new in #79, not merely an implementation of what
> was already decided.
>
> **Security note (round-1 review, #79):** the console Role grants
> `get/create/delete/patch` on `persistentvolumeclaims`
> namespace-wide (`create` cannot be scoped by `resourceNames`); `remove`
> and `orphan` guard against acting on anything other than an exact
> `agent-<uuid>` name, but the namespace also holds the gateway's and
> the database's own PVCs. Volume creation is now bounded (#139, see
> the amendment below).
> **Superseded (2026-11-30, #256):** the write half of this note no longer
> stands — admission, not RBAC, is the write boundary (see the amendment at
> the end of this file); the namespace-wide `get` remains.
> Separately: `read_write: ['/sandbox']` in the per-sandbox policy grants
> the whole image tree under `/sandbox`, not just the agent-home and
> shared mounts — deliberate for Phase 3 (the container is the agent's
> own), but worth tightening to `/sandbox/home` + the shared mount once
> 8.4 confirms harness state lands under `HOME`. The orphan relabel
> removes `openshell.ai/sandbox-attachable` but keeps the workspace
> label; under the gateway's default `required_labels` config that is
> sufficient to make the orphan unattachable (live-verified, #79 round
> 1), but a gateway configured with only the workspace label as its
> required-labels set would still admit it.

**Amendment (2026-10-23, #139): Bounding volume creation.** The round-1
security note above flagged that nothing capped how many PVCs one user
could create. Two independent bounds now apply, both deploy-time
values (chart `values.yaml` / dev-install `params.env`, not yet
runtime-adjustable — that is #141):

- **Per-user agent cap** (`AGENT_MAX_PER_USER`, default 5, 0 = no cap).
  Enforced in the same database transaction that counts and creates
  the agent row (`agent-store.ts`'s `createAgentWithinLimit`, a
  row-locked `SELECT ... FOR NO KEY UPDATE` on the user row followed by
  a `count(*)` of owned agents, not an advisory lock or a trigger
  counter — chosen so the invariant lives in one transaction instead of
  being spread across a lock manager and a counter column). Counts only
  *owned* agents; agents shared with the caller never count against
  their own cap. Admins (`console.auth.adminGroup`) are exempt from
  this cap — an application of the existing "admins may do everything"
  rule (ADR-011), not a new authorization rule. Exceeding it answers
  `409 agent_limit_reached` before any PVC is touched.
- **Namespace storage `ResourceQuota`** (`storageQuota.*`, off by
  default in the chart, turned on by dev-install, chart-owned via
  `storage-quota.yaml`). A backstop below the
  per-user cap: it bounds the namespace's total PVC count and requested
  storage regardless of per-user caps, and also catches the
  infrastructure PVCs (PostgreSQL, the gateway's own data PVC, the
  shared repos PVC) sharing the same namespace. The console's Role
  never gains `resourcequotas` access (writing one needs more than the
  namespace `admin` role the console's ServiceAccount holds); the quota
  object's lifecycle is Helm's, not the backend's. A create that the
  per-user cap allows but the namespace quota rejects (Kubernetes
  returns `403 Forbidden` with a `.status.message` containing "exceeded
  quota" on the PVC `create`) answers `507 storage_quota_exceeded` —
  distinct from `409 agent_limit_reached` because the caller cannot
  self-resolve a full quota by deleting their own agent (someone else's
  PVCs may be what filled it), unlike their own per-user cap.

The per-user cap bounds *rows*, not PVCs: deleting an agent with
`deleteData=false` removes its row (freeing a cap slot) but only
relabels the PVC orphaned (see above) — it keeps counting against the
namespace quota until a cluster admin reclaims it. A user can loop
create/orphan-delete to accumulate orphaned PVCs forever without ever
exceeding their own cap. `storageQuota.enabled: true` is therefore the
only bound on that storage; any install that relies on the per-user
cap alone, with the quota left at its chart default of `false`, is not
actually bounded. Tracked for a code fix (counting orphaned PVCs
toward their owner, or disabling `deleteData=false` for non-admins) as
issue #143. *(Retired by the 2026-11-24 #143 amendment below.)*

Both codes are new entries in the existing agent-creation error
taxonomy (`docs/architecture/api.md`); neither reuses or replaces
`502 volume_provision_failed`, which still covers every other PVC
provisioning failure.

**Amendment (2026-11-04, #94): DB-backed quotas and per-harness volume
size.** The two #139 deploy-time bounds gain a database home and a second
axis:

- **The `quotas` singleton** (migration `009`, `db/stores/quotas-store.ts`)
  supersedes `AGENT_MAX_PER_USER` as the enforcement source of the per-user
  agent cap. `POST /api/agents` reads `max_agents_per_user` from the row
  (the row-locked `createAgentWithinLimit` transaction is unchanged). The
  env value survives as the SEED/fallback: the boot path
  (`seedQuotasFromEnv`) assigns it while `updated_by IS NULL` — the
  sentinel meaning "never admin-edited" — so an admin edit survives every
  restart and a later env change never clobbers it; `updated_at` records
  the last admin edit, not the last boot. A DB-free app (tests) keeps the
  env loader. Admins stay exempt; `0 = no cap`.
- **The running cap** (`max_running_agents_per_user`, no env counterpart,
  starts at 0 = no cap): `POST /api/agents/:id/start` — and, since review
  round 1, `POST /api/agents/:id/recreate`, which deletes and re-creates the
  sandbox and is therefore charged exactly like a start (an `off`/`error`
  agent's recreate is not a bypass; the check runs before the delete) —
  counts the agent OWNER's live projection (superseded by Amendment
  2026-11-12: a ≤ 3 s single-flight cached projection, see below) —
  `running`/`starting` occupy a
  slot, everything else does not — and answers `409 running_limit_reached`
  (a distinct code: `quota_exceeded` stays PVC-ResourceQuota-only,
  `agent_limit_reached` stays the count cap). The ownership rule mirrors
  the #139 amendment: the count is the OWNER's, never the caller's, so a
  shared user's (or another admin's) start consumes the owner's slots; the
  admin exemption covers only an admin's OWN agents. A start of an agent
  already `running`/`starting` is the runtime's no-op and is allowed
  through — it occupies no NEW slot. Unlike the count cap this cannot be
  row-locked (the count is a cached gateway projection — Amendment
  2026-11-12 below), so it is
  advisory-strength under concurrent starts. A failed quotas read or status
  sweep fails the request (5xx, fail-closed) — never a silently uncapped
  start or recreate.
- **Per-harness volume size**: the `harnesses` catalog row's
  admin-validated `volume_size` (#90) overrides the global
  `AGENT_VOLUME_SIZE` for that agent's PVC (`provision({ size })`,
  re-validated at consumption; NULL = the global default). CPU/memory were
  already catalog-driven by #90. Admin surface: `GET /api/quotas` (any
  session, the caller's own usage) and `PUT /api/admin/quotas`
  (`requireAdmin`). Per-user quota overrides remain #141; orphaned-volume
  accounting remains #143. *(Retired by the 2026-11-24 #143 amendment
  below.)*

**Amendment (2026-11-24, #143): kept volumes — bounded, visible,
reclaimable.** The gap the #139 amendment left open is closed by a dedicated
bound plus a ledger, without touching the agent cap:

- **The `agent_kept_volumes` ledger** (migration `014`,
  `db/stores/kept-volume-store.ts`): one row per PVC kept by
  `DELETE /api/agents/:id?deleteData=false` — `pvc_name` (globally unique,
  `agent-<uuid>`) is the primary key, with `owner_sub`, `agent_id`,
  `agent_name` and `kept_at`. **No foreign keys** on `owner_sub` or
  `agent_id`: the row is a historical record that outlives the agent row
  written in the same request and must not cascade with a departed user's
  account. No size column — `agents` never carried one, and a size
  re-derived at delete time would be a guess that drifts with the catalog
  or env.
- **The bound is the third field of the `009` `quotas` singleton**
  (`max_kept_volumes_per_user`, `DEFAULT 5` pinned to the compiled
  `DEFAULT_MAX_KEPT_VOLUMES_PER_USER`, `0 = no bound`), seeded from
  `AGENT_MAX_KEPT_VOLUMES_PER_USER` while `updated_by IS NULL` (the #94
  sentinel — a restart with an unchanged env writes nothing, an admin edit
  survives every restart), admin-writable through `PUT /api/admin/quotas`
  and the Administration form. A DB-free app falls back to the env loader.
  Per-user quota overrides remain #141.
- **The check is a preflight inside the DELETE's existing per-agent lock,
  before any destruction** — before the provider-name read, `runtime.remove`,
  the credential teardown and the volume step. It counts the AGENT OWNER's
  ledger rows (never the caller's) against the row's limit, always
  excluding the volume this delete is about to keep, so a retried
  keep-data delete is guaranteed never to be refused by the ledger row its
  own failed attempt wrote; at the bound the route answers
  `409 kept_volume_limit_reached` and nothing is touched: the agent row,
  the sandbox, every credential and the PVC stay exactly as they were.
  The admin exemption covers only an admin's OWN agents — an admin
  deleting another user's agent is refused against that user's bound. A
  failed quotas or count read fails closed (5xx), never an unbounded delete.
- **Order after the preflight is K8s-first:** `volumes.orphan` PATCH →
  ledger `INSERT … ON CONFLICT (pvc_name) DO NOTHING` → `store.deleteAgent`.
  A ledger-insert failure is a 500 with the agent row intact and the PATCH
  idempotent, so a retried delete converges without a duplicate row.
  `store.deleteAgent` never touches the ledger (no FK).
- **`deleteData=true` is never refused** — the bound is on *kept* volumes;
  a destructive delete frees storage and is the in-modal remedy.
- **Residual (documented, not fixed):** the preflight count and the later
  insert are separate statements and the lock is per agent (and per
  process, #179), so *k* concurrent keep-data deletes of one owner's
  different agents can overshoot by *k − 1* (the plan's pair case: one). A
  serializing fix was rejected: the only per-owner lock
  (`createAgentWithinLimit`'s `users` row) cannot be held across a gateway
  teardown, and a new transaction/owner lock is not worth its cost. The
  agent cap's semantics (`maxAgentsPerUser`, `createAgentWithinLimit`,
  `agent_limit_reached`) are unchanged.
- **Pre-existing orphans** (kept before this release, or purged outside the
  console) have no ledger row: the console cannot enumerate them (the Role
  still has no PVC `list`) and does not count them. A stale ledger row after
  an out-of-band `kubectl delete pvc` is conservative — it holds a slot
  until purged. The owner sees and purges their own rows
  (`GET /api/kept-volumes`, `DELETE /api/kept-volumes/:pvcName`), an
  administrator sees and purges any (`GET /api/admin/kept-volumes`), and a
  purge always deletes exactly one PVC by name through
  `assertAgentVolumeName`. A share is a grant on the agent row, which is
  gone in the same request that writes the ledger row — a former shared user
  has no claim on the kept data.

**Amendment (2026-10-23, #80): runtime lifecycle.** `agents/runtime.ts` is
now the only path that calls the gateway's sandbox RPCs for agents (the
gateway facade stays the SDK import boundary, ADR-009).

- **Name and cap source.** The sandbox name is `agent-<13 hex>` (the
  `sandbox_name` generated column), not `agent-<id>` — the gateway's
  own 19-character routable-name cap (`MAX_ROUTABLE_NAME_LEN`,
  `crates/openshell-server/src/grpc/mod.rs:149`, enforced on both the
  inline and template create paths by
  `grpc/validation.rs:241-251`) forces a short id segment, not a UUID.
  The earlier status.md "69-char /term rejects" note was the console's
  own `/term` length check (`term/term.ts`), not a gateway fact, and is
  superseded.
- **Inline create spec is the only create path** (D7, `composeAgentCreateRequest`):
  `spec.template` (image + resources from the harness catalog) +
  `environment` (shared env, then `HOME=/sandbox/home` forced last) +
  the per-sandbox filesystem policy (8.3) + providers; `workloadTemplate`
  is never set. Verified live in #79 for the general shape; 8.4's own
  live runs (console rev 22 and 23 on
  `cluster-7cvpm`, 2026-10-23) confirmed it end to end for an agent
  record: the full inline shape (image, resources, forced `HOME`,
  per-sandbox policy, providers) was accepted by the gateway, and the
  pod carried no `workspace` volume, only `agent-home`.
- **Status is projected, never stored**: `projectAgentStatus` derives
  `off|starting|running|stopping|error` from the gateway's own
  `listSandboxes`/`getSandbox` phase plus a label check
  (`agents-jukebox.io/agent=<id>`), each time it is read. No status
  column exists on the `agents` table. *Partly superseded by
  [ADR-018](ADR-018-desired-state-reconciler.md) (#372):* the API status
  is still projected, never a live gateway read on the request path, but
  the projection now folds the desired state (`agents.desired_state`), the
  coarse phase the reconciler stores in `agent_runtime.observed_state` and
  the applied-vs-current generation into the same five words.
- **Recreate** bumps `generation`, deletes the existing sandbox (waiting
  on the configured timeout, `agentRuntime.deleteTimeoutMs`), then
  creates a new one at the bumped generation — never the reverse order,
  so a stuck delete cannot leave two sandboxes answering to one agent.
- **Delete order**: `DELETE /api/agents/:id` removes the sandbox first,
  via `runtime.remove`, before touching the agent row or its volume;
  a runtime failure answers `502 agent_runtime_failed`, a timeout
  `504 agent_runtime_timeout`, and the row/volume are left untouched in
  either case.
- **State under HOME** (F3): with `environment.HOME=/sandbox/home` set
  by the inline spec, every harness (ccbox, opencode, qwen, codex, omp)
  writes its state under the agent volume with no image change, because
  each already follows `$HOME`/XDG defaults. Live-confirmed for one
  harness (`ompbox`, rev 22 live run: `HOME=/sandbox/home`,
  a marker file survived stop/start and recreate); the other four were
  not separately run live, consistent with F3's design (no per-harness
  code path difference) rather than left open.
- **Live-verified (closes the line above, 2026-10-23).** The full inline
  create spec and the HOME-based state behavior were exercised against
  a real gateway twice (console rev 22 and rev 23,
  `cluster-7cvpm`): create → start → running → stop → off →
  start again (HOME data persisted) → recreate (new gateway sandbox id,
  HOME data survived) → delete, plus the no-op double-start leaving the
  CR `resourceVersion` unchanged. Two observations from the same runs,
  not defects in this change: the Sandbox CR's own Kubernetes
  `metadata.labels` carry only `openshell.ai/*` keys — the
  `agents-jukebox.io/*` labels sent on create are not mirrored onto the
  CR object, though the gateway still honors them internally for
  `listSandboxes`' label-selector filtering, so `GET /api/agents`
  status projection is unaffected; and `/sandbox` itself is root-owned
  `0:0 755` and not writable by the non-root harness uid, only
  `/sandbox/home` (`0:<fsGroup> 2775`) is, matching the pre-existing #79
  finding. Non-admin authorization paths and the forced
  `REQUEST_OUTCOME_UNCERTAIN` retry were not independently forced live
  (route/unit-tested only, per both verification reports); that is a
  scope limit of the available test user, not an open item in this ADR.

**Amendment (2026-11-04, #90, 10.1): the harness catalog lives in the
database.** The compiled `DEFAULT_HARNESS_CATALOG` (`config.ts`) is no
longer the runtime shape source — it is the seed and the fallback:

- Migration `008-harness-catalog.sql` adds `harnesses` (one row per harness
  key): the invariant-5 `image` pin, `cpu`/`memory` (the limits the inline
  create spec composes), `display_name`, `tag`/`digest` (parsed from the
  pin), `default_command` (empty = the shared `HARNESS_CLI`), `volume_size`,
  `enabled`, `profile_template` and the #113 pair
  `exposed_port`/`service_name` (nullable, unconsumed until #113). The key
  set stays the fixed five (`HARNESS_NAMES`): admin CRUD curates them, it
  never adds a sixth — a new key has no CLI, binaries or network baseline.
  No `CHECK (key IN …)` and no FK from `agents.harness`; the key set is an
  API rule, and a referenced row is disabled rather than deleted
  (`409 harness_in_use`).
- The rows are seeded at boot from `DEFAULT_HARNESS_CATALOG` with
  `INSERT … ON CONFLICT (key) DO NOTHING`: an admin edit survives a restart,
  concurrent replicas are safe, and a deleted key returns to its default row
  on the next boot (deleting a row is therefore only meaningful as part of a
  POST round trip that re-creates it with posted values).
- **A compiled pin bump does not reach an existing deploy by itself.** The
  seed never touches a row that exists, so a new `DEFAULT_HARNESS_CATALOG`
  image/resource in a release is inert until an administrator PUTs it or
  deletes the row and restarts (which re-seeds the compiled values). That is
  the deliberate trade-off of "never clobber an admin edit"; the release
  notes for a pin bump must name the PUT. A catalog edit applies to the
  agent's next create or recreate (a running sandbox keeps its image and
  resources) and does not flip `restartRequired`, which tracks
  `agent_config` writes. **2026-12-06 (#366):** that sentence now covers
  agents created the old way only — an agent created from an offering
  composes its recorded release (`025-agent-offering.sql`: identity,
  source, image pin, resources and baseline) on every create/recreate, so a
  catalog edit never moves it; ADR-017 records the amendment.
- `agents/runtime.ts` reads image/resources from the row via a required
  `getHarness` dep and falls back to `config.harnessCatalog` when the row is
  missing — the catalog is a curation layer, never a blocker. The read
  deliberately ignores `enabled`: disabling gates NEW creates (the route's
  `400 harness_disabled`, the server-side half of invariant 8 — the create
  modal hides the row too), never an existing agent's start or recreate.
- **2026-11-26 (#198): `default_command` reaches `/term`.** A non-empty
  value that passes the read-path re-assertion (≤ 16 words, each
  `/^[a-z]+$/` and ≤ 64 characters, `argv[0]` not a login-shell word, a bash
  reserved word or a builtin that would shadow, replace or block the harness)
  is the argv the tmux bootstrap runs; empty, a missing row, or an unusable
  value falls back to the compiled `HARNESS_CLI` word (one warning per
  bootstrap for the unusable case — the presence tier never reads the value,
  per the 2026-11-27 #262 amendment below; a store error still fails the
  attach as `internal`). The
  read happens only when a fresh session is bootstrapped, so a catalog edit
  reaches the agent's next fresh terminal, not a live pane.
- 9.4: a non-NULL `profile_template` is the base of the relayed provider
  profile (`applyProfileTemplate`); the credential request's `env_var` and
  `hosts` still drive the credential entry and the endpoint list, and the
  profile `id` stays the generated provider name. The template is validated
  against the templateable `ProfileInit` subset on write (no `id`, no
  `envVars`, no `host`, no credential value — invariant 3) and re-validated
  on read (an invalid stored template is ignored with a warn).

**Amendment (2026-11-26, #197): the registry is not the rule; the digest
pin is.** The 2026-11-04 #90 amendment above is the catalog's contract,
but invariant 5's old wording read the `quay.io/guimou/<box>` prefix as a
rule. What the code enforces (and always did since #90) is narrower and
stronger: one catalog entry per harness key, always a full digest pin
(`<registry>/<repo>:<tag>@sha256:<digest>`, `HARNESS_IMAGE_PATTERN`,
`admin/validation.ts`); two keys may share an image; the registry is an
administrator's choice, so a private mirror or an air-gapped registry is
a legitimate deployment (immutable content, not the registry, is the
supply-chain guarantee); and the shipped defaults are the five
`quay.io/guimou/<box>` seeds in `config.ts` — defaults, not an allowlist.
A catalog image change is security-sensitive and audited (#194). No
enforcement changed with this amendment.

**Amendment (2026-11-06, #92): the shared-volume registry and the mount
name.** A shared-volume registry row is an administrator-registered
claim plus presentation metadata (`shared_volumes`, migration `012`):
`pvc_name`, `display_name` (unique, presentation only), `description`,
`created_by` and `created_at`. `pvc_name` is simultaneously the registry
primary key, `agents.shared_volume_name`, the create body's
`sharedVolumeName`, and the `/sandbox/shared/<pvc_name>` mount suffix
this ADR's `<name>` — so the API validates it against the DNS-1123
subdomain grammar and length (dots are legal, underscores are not;
anything outside the grammar is rejected `400 invalid_shared_volume`
at registration). The registry is
the admission gate the 2026-10-22 Decision's "a PVC an administrator
registered" was waiting for: `POST /api/agents` with
`storageMode: 'shared'` resolves the name against the registry (400
`shared_volume_not_registered` when absent) and still creates the
agent's own PVC — the agent volume remains `HOME` and `volume_name`
stays NOT NULL; the shared mount is additive (`composeAgentDriverConfig`
mounts the claim, `composeAgentPolicy` grants the path in `read_write`).
Registration additionally requires the PVC to exist in the sandbox
namespace and to pass four attachability checks — the
`openshell.ai/sandbox-attachable: 'true'` label, the
`openshell.ai/sandbox-attachable-workspace` label equal to the
console's workspace, `ReadWriteMany` access, and no
`agents-jukebox.io/agent` label (a per-agent claim is never registrable
as shared) — refused as `400 shared_volume_not_attachable` with a
reason-specific message; binding is deliberately unchecked — an unbound
claim is the admin's promise, and the create path is where a missing
claim fails — since #214 the create verifies that the registered claim
still exists (`400 shared_volume_pvc_missing`; a failed PVC lookup answers
500 fail-closed), closing the deleted-claim gap the M10 cleanup exposed;
binding remains unchecked. Deleting an agent
NEVER deletes or relabels a registered shared PVC: the delete route
touches only the agent's own `volume_name`, because the shared claim is
other agents' storage too. The parallel `shared_providers` registry and
the per-agent attachment table are ADR-012's territory (the amendment
of the same date).

Amendment (2026-11-12, #183): the running cap's gateway projection is no
longer read live on every check — it is a single-flight, 3 s TTL cached
`statusMap()` sweep shared by the agents list route, the running cap,
`GET /api/quotas` and the presence collector (one process-wide cache in
`agents/runtime.ts`). Every lifecycle mutation (create/start/stop/
recreate/remove) invalidates it, so a cap check never counts against a
pre-mutation map; a cold cache failure fails closed (5xx) exactly as
before, while a warm refresh failure serves the last-known map (200) —
on the quotas read this can under-report `runningAgents` until the next
sweep. The advisory-strength classification above is unchanged; the
contract home for the freshness semantics is
`docs/architecture/api.md` § Status projection.

**Amendment (2026-11-27, #262): presence does not re-read
`default_command`, and the pane-command annotation is retired.** The
2026-11-26 (#198) bullet above is corrected: `/term` reads
`default_command` only when it bootstraps a fresh session, so an
unusable stored value falls back with exactly one warning per bootstrap.
The presence collector never reads the catalog row — its manifest tier
logs pane/byte counts and the `shell_panes` diagnostic only — so the
per-sweep warning the #198 wiring introduced cannot occur. The
pane-command annotation (`harness_panes`) is removed with it: every
agent pane reports `pane_current_command` = `bash` (the multi-command
wrapper leaves the CLI in bash's process group), and `bash` is refused
as an `argv[0]` by the read path, so the comparison could never match;
the tmux capture still carries the field for the `shell_panes`
diagnostic. No API surface changes: `harness_panes` was a backend log
field, never a response field.

## Amendment 2026-11-30 — console PVC write boundary

**Context.** The #79 security note above (and #256) records that the console
Role grants `get`/`create`/`delete`/`patch` on `persistentvolumeclaims`
namespace-wide: `create` cannot be narrowed with `resourceNames`, and the
release namespace also holds `data-<release>-postgresql-0` and the gateway's
sandbox claims, so a compromised console — or a caller-influenced name
reaching `delete` — could destroy the database's data volume. Names are
dynamic (`agent-<uuid>`, `apps/backend/src/agents/volumes.ts`), so RBAC
cannot express the boundary.

**Decision.** The chart ships a cluster-scoped `ValidatingAdmissionPolicy`
and `ValidatingAdmissionPolicyBinding` (`templates/console-pvc-guard.yaml`,
names `<release>-<namespace>-console-pvc-guard` and `-binding` so two
releases in two namespaces never collide), bound to the release namespace
(`matchResources.namespaceSelector`) and to exactly this release's console
ServiceAccount (`matchConditions` on `request.userInfo.username`). One CEL
validation, `failurePolicy: Fail`, binding action `Deny`: every
`CREATE`/`UPDATE`/`DELETE` of a `persistentvolumeclaim` by that
ServiceAccount is refused unless the object is named `agent-*` and carries
the `agents-jukebox.io/agent` label — on `DELETE` the existing object
(`oldObject`) is checked, on create/update the submitted one (`object`),
which is why the `deleteData=false` orphan relabel (it keeps the agent
label) still passes. The Role is deliberately unchanged: the verbs stay
(admission is the boundary, and `create` cannot be name-scoped in RBAC),
`get` stays namespace-wide, and no value or toggle exists — the guard is
unconditional, so the chart requires Kubernetes ≥ 1.30
(`admissionregistration.k8s.io/v1` GA; `docs/architecture/deployment.md`
§ Prerequisites).

**Consequences.** The console keeps working unchanged: the backend already
guards every write by exact `agent-<uuid>` name
(`apps/backend/src/agents/volumes.ts`), `orphan` keeps the agent label, and
the admin shared-volume delete removes only a registry row. The database's
and the gateway's PVCs are now unreachable for the console ServiceAccount
even with a compromised console, and admins, operators and the gateway's
controllers are untouched (the policy matches only that one ServiceAccount).
Residuals: namespace-wide `get` (PVC metadata remains readable — dynamic
agent names plus the shared-volume registration cannot be name-scoped, and
`list` stays ungranted), and a PVC written by this ServiceAccount outside
the backend's shape would be refused (there is no such path). A CEL type
error does not fail the install — the policy is stored and enforced
(`failurePolicy: Fail`), so the operator reads back
`status.typeChecking.expressionWarnings` after every install/upgrade and,
if it is non-empty, corrects the expression or removes the two objects
before re-installing (`docs/architecture/deployment.md`, § Console
release — `console`, subsection "PVC write boundary — read back the type
check").
Invariants 2, 4 and 8 are unaffected: per-sandbox filesystem policies,
authentication and backend authorization are untouched, and the guard is
defence in depth behind them.

## Amendment (2026-12-06, #417 — the offering release on the agent row)

Item 25.9 writes the record M25's code made (ADR-017). For this ADR the
change is one additive fact about the agent row, and it narrows nothing
else:

- **The row may carry its release.** An agent created from an offering
  records the offering's identity and version, the source (repository +
  revision + path, or the document's SHA-256 with `source: unverified`),
  the exact image pin, the resources, the checked policy baseline and the
  skill revisions — seven nullable columns in `025-agent-offering.sql`,
  all-null or all-set (the migration's CHECK). `027-provision-requests.sql`
  adds the connection declarations the setup status reads.
- **Recreate composes from that record.** `resolveAgentRuntime`
  (`apps/backend/src/agents/runtime.ts`) uses the recorded image and
  resources on every create and recreate, and re-checks them against the
  same patterns the admin catalog PUT enforces. On that surface a recorded
  value that no longer passes is the composer's sanitized 502
  `agent_runtime_failed` (the typed `offering_unsupported` behind it is
  mapped there), never a catalog substitution; the 422
  `offering_unsupported` is the provision-time refusal. The catalog-drift
  sentence above (2026-12-06, #366) therefore covers agents created the
  old way only.
- **Unchanged.** An agent with no offering is byte-identical to today: the
  seven columns stay NULL and its image, resources and policy come from the
  catalog and the composer exactly as before. The #197 digest-pin rule is
  unchanged — the registry is the operator's choice, the digest pin is the
  guarantee — and the offering's policy is a checked baseline under the
  composer (every mandatory grant kept, no added write path, no network
  rule).

ADR-017 § 3 is the decision record; `agent-runtime.test.ts` is the
old-way byte-identical evidence.

## Amendment (2026-12-07, #401 — the private volume need not be shared)

The per-agent PVC no longer has to be `ReadWriteMany` on an
Immediately-binding class. An agent's home is mounted by its own pod only,
so the single-attach shape is the normal case (owner decision 2026-12-03:
nothing new may require shared storage or a snapshot class):

- **Two settings, validated at boot.** `AGENT_VOLUME_ACCESS_MODE`
  (`ReadWriteOnce` default, `ReadWriteMany` allowed; chart
  `agentVolumes.accessMode`) and `AGENT_VOLUME_BINDING_MODE`
  (`Immediate` default, `WaitForFirstConsumer`; chart
  `agentVolumes.bindingMode`). The console's namespaced Role cannot read
  the cluster-scoped `StorageClass`, so the binding mode is a setting, not
  a discovery. The dev instance keeps its old pairing explicitly
  (`ReadWriteMany` + `Immediate` on CephFS); new deployments default to
  single-attach.
- **The binding wait moves with the class.** An Immediate class keeps the
  create-time wait for `Bound` (the `POST /api/agents` 502
  `volume_provision_failed` and the row rollback unchanged). A
  `WaitForFirstConsumer` claim stays `Pending` until a pod schedules, so
  `provision` creates it without waiting and the first start's sandbox
  create (`awaitBound`) waits for `Bound` after the sandbox exists; a
  timeout fails the step with the same `volume_provision_failed` on the
  row (`last_error` → the wire `errorCode`; the projection reaches `error`
  at the attempt bound, never an indefinite `starting`) and leaves the
  sandbox in place. Recovery is NON-DESTRUCTIVE by the owner's 2026-12-07
  decision: the pinned gateway's `DeleteSandbox` admits by sandbox NAME
  only (no id precondition), so an automatic rollback could delete a
  sandbox that replaced this one's name during the bind wait. The sandbox
  is left in place: Stop only halts its workload and Start reuses it (its
  composition marker stays fail-closed), so a Recreate replaces it — or the
  agent Delete discards it. A current-generation `starting` sandbox
  re-enters the
  start step on the next reconcile, so the claim re-check runs again after
  a crash between the create and the bind wait.
- **No two pods on one volume.** On single-attach storage a replacement
  pod cannot mount a claim the old pod still holds. The console cannot
  read Pods (`#224`); the gateway's sandbox-create precondition — the
  previous workload Pod is not controlled by the created Sandbox UID — is
  the signal, and the create retries on it inside
  `agentRuntime.deleteTimeoutMs` with a fresh requestId, then answers the
  existing 409 `agent_busy`. The reconciler lease prices both new waits.
- **Unchanged.** Existing `ReadWriteMany` claims, their agents and the
  shared-volume registry (#92) are untouched; a shared volume still needs a
  class that supports `ReadWriteMany`. No schema change. The live rows
  (create/stop/start/recreate/delete on the dev cluster's default
  `WaitForFirstConsumer` RBD class, and a pre-change agent still starting)
  are owner-run and recorded on #401.
