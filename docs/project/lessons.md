# Lessons — verified facts from Phases 0–4

What the first part of the project taught us about the gateway, the
cluster and the images. Everything here was observed live (or, for
tooling and code-level facts, reproduced locally), not assumed.
Phase 3 builds on these facts; the code that produced them was largely
retired (see [`overall-plan.md`](overall-plan.md)). Spike records in
[`spikes/`](spikes/) hold the full evidence; ADRs hold the decisions.

## Stack pinned on the dev cluster

| Component | Version |
|---|---|
| OpenShift | 4.21.36 (single node, OVN-Kubernetes, ODF CephFS RWX) |
| — since 2026-12-15 | the dev instance runs on a replacement single-node cluster (`apps.cluster-rx46t…`, OpenShift 4.21, kernel 5.14, ODF CephFS RWX + Ceph RBD RWO); same OpenShell 0.1.11 behaviour, egress preflight PASS again |
| Agent Sandbox controller | v1.0.6 |
| OpenShell gateway / supervisor / runtime / CLI | 0.1.10 (since 2026-11-28, #265) |
| `openshell` namespace SCC uid range | 1000790000/10000 |
| Keycloak | platform-side RHBK operator instance (realm `agents-jukebox`) |

## Fresh-cluster bootstrap (2026-12-15)

- **A platform profile is not a provider instance.** `install.sh profiles`
  imports the seven platform profiles into the gateway catalog, but the
  console attaches each harness's static provider **by name**
  (`m8-<harness>-…`) in every create. With the profiles imported and no
  instances, `POST /api/agents/:id/start` fails admission with
  `provider 'm8-ocbox-opencode-maas' not found` and the console maps it to
  `502 agent_runtime_failed` **with no gateway text in any log**. Create
  the instances with the owner's credential (`openshell provider create
  --name <id> --type <id> --credential <ENV>`, value read from an env
  var) before the first start; no console restart is needed.
- **Read the credential file's values without their quotes.** The dev
  credential file stores `baseUrl: "…"` / `apiKey: "…"`. A key
  registered with the surrounding quotes is two characters too long: the
  gateway logs the MaaS `POST /v1/chat/completions` as ALLOWED and every
  turn fails `prompt_failed`. `openshell provider update <id> --credential
  <ENV>` rotates in place; a chat session that failed under the bad key
  keeps failing, a new session works.
- **The console's mutating routes parse bodies strictly.** `POST`/`DELETE`
  with no body needs `-H 'Content-Type: application/json' -d '{}'`:
  the header alone returns `400 invalid_body`, a body without the header
  returns `415`. A `POST /start` that fails that way leaves the agent
  `off`, and a later chat message still wakes it (wake-on-intent), so the
  failure looks like a working start. Always print `%{http_code}` in row
  scripts.

## OpenShell gateway behaviour

- **Deterministic requestIds are at-most-once for 24 h.** A create/stop/
  start whose requestId was admitted but never reached a replayable
  success is poisoned for the window: `stale replay`, `no longer
  replayable` (surface as gRPC errors the backend maps to 502) or
  `REQUEST_OUTCOME_UNCERTAIN` ("admitted but has no confirmed
  replayable success" — surfaces as 409 `agent_busy` if it recurs).
  Recovery is a fresh requestId: the backend retries once with a
  non-deterministic id ("bump-once", #60–#62). Derive requestIds from
  fields that change when the intent changes (ADR-009 §2, amended for
  agents). **Unresolved admissions never expire** (#80 round-1 fix,
  issue #145): unlike a *resolved* replay (24 h `SUCCESS_TTL_MS`), there
  is no TTL on a `REQUEST_OUTCOME_UNCERTAIN` admission, so treating it
  as a permanent 409 would wedge the caller forever on that id — it
  joined the bump-once trigger instead (ADR-009 amendment).
- **Per-caller admission ceiling is a gateway config key since 0.1.9
  (#145).** `[openshell.gateway] mutation_admission_limit_per_caller`
  (upstream-documented default `1000`, range `1..=1_000_000`; an
  out-of-range value is
  clamped at gateway startup, not rejected) caps the durable mutation
  admission **rows** one caller can hold across every replica sharing
  the gateway database — per caller, not per process, and every replica
  must use the same value. Reaching it answers `resource_exhausted`
  ("unresolved requests require reconciliation") and nothing is
  evicted. A resolved success frees its slot only after
  `mutation_replay_window_seconds` (upstream-documented default `86400`,
  not re-verified on the live 0.1.10 gateway) has passed and
  the background sweep runs; both the sweep and expiry-on-replay
  require a recorded success, so **unresolved admissions are never
  swept** (above) and each bump on an uncertain outcome leaves one
  permanent row. The console authenticates to the gateway as ONE
  service principal, so every user's create/start/stop spends the same
  bucket; `infra/dev-install` sets `10_000` (#145) and an operator
  reads it back per `deployment.md` § Gateway admission limit. Not hit
  in practice during #80's live runs; the value buys headroom, it does
  not fix the never-expire leak, and the pin is the offline shell test
  (`gateway-admission-limit.test.sh`), not gateway startup.
- **Providers must exist before the create that references them.** A
  create naming a missing provider fails, and its requestId is consumed
  (see above).
- **No template Update RPC.** Template changes are delete + re-create.
  Phase 3 drops templates and uses the inline create spec, which S6
  showed produces an identical pod (image, resources, mounts, policy).
- **Template path rejects `spec.environment`**; only the inline path
  carries per-create env. This is why per-agent env forces the inline
  path.
- **Provider substitution is `auth_style`-scoped (#70, spike S-C).** A
  profile's credential is substituted into exactly the header `auth_style`
  names: `bearer` → `Authorization: Bearer <value>`, never `x-api-key`.
  A profile set to `auth_style: bearer` therefore leaves any
  `x-api-key` header carrying the unresolved placeholder, not the key —
  MaaS rejects that request with 401. (Whether MaaS itself requires
  bearer auth was never tested; this is a fact about OpenShell's
  substitution, not about MaaS.) Claude Code must read the key as
  `ANTHROPIC_AUTH_TOKEN` to match the profile's `bearer` auth_style
  (`ANTHROPIC_API_KEY` drives the `x-api-key` header and gets 401).
- **A provider keeps the env-var name it was created with (#70,
  unverified — mark it confirmed once the live acceptance's step 5
  checks it).** A profile `env_vars` rename does not migrate an existing
  provider's injected name; recovery is delete + re-create
  (`providers.md` §4b).
- **`ListProviders` keeps the stored credential KEY NAMES (0.1.11,
  #342).** The returned `Provider.credentials` map is keyed by the stored
  env-var name: the gateway keeps the keys, clears the credential handles
  and redacts every value
  (`@ai-openshell/sdk@0.1.11/dist/gen/datamodel_pb.d.ts:216-272`, the
  `map<string, string> credentials` field; upstream v0.1.11
  `crates/openshell-server/src/grpc/provider.rs` preserves the key names
  while redacting values). The console therefore enumerates an instance's
  injected names without ever reading a value: `listProviders` in
  `apps/backend/src/gateway/client.ts` projects
  `Object.keys(provider.credentials)` as `credentialKeys` (invariant 3).
- **Any mount under `/sandbox` replaces the default workspace PVC** for
  that sandbox (S4). Caller PVC mounts require `allow_driver_config=true`
  and the PVC labels `openshell.ai/sandbox-attachable=true` plus the
  workspace label; unlabeled PVCs are rejected when resource admission is
  on.
- **A caller PVC cannot be mounted at `/sandbox` itself (0.1.5, #79).**
  `validate_workspace_mount_target` (`crates/openshell-core/src/driver_mounts.rs:200-208`,
  v0.1.5) rejects any mount target that is or contains the workspace
  root with `mount target '/sandbox' is reserved for the OpenShell
  workspace`; mounts strictly below it are accepted (and disable the
  default workspace PVC). Agent volumes mount at `/sandbox/home`; spec
  `environment.HOME` overrides the supervisor's HOME
  (`process.rs:232-247`).
- **Driver `HOME` is `/sandbox`** on the Kubernetes path (S2); `HOME`
  itself is not listable under Landlock (#68 L0, 2026-10-22). The agent
  container runs as an arbitrary uid with `supplementalGroups: []` and no
  gid 0, so the OpenShift `chgrp 0 / g=u` pattern does not work: harness
  state dirs must be pre-created in the image at 0777 (not 1777 — the
  sticky bit is risky for harnesses that save by renaming over existing
  files). Landlock (`landlock.rs`) silently skips any `read_write` path
  missing at sandbox start, so the image's
  `/etc/codebox/sandbox-state-dirs` manifest and `HARNESS_STATE_DIRS`
  must list exactly the same paths (#68).
- **profile.d env, corrected (#68 L0):** exec sessions clear the image
  ENV and run `<login shell> -lc`, which sources `/etc/profile.d/*.sh`.
  `HISTSIZE` being non-empty proves only that a login shell ran — bash
  sets it itself, not profile.d. `DEBUGINFOD_URLS` (set by
  `/etc/profile.d/debuginfod.sh` on the Fedora-based ccbox images) is
  what actually proves profile.d sourcing. `OPENSHELL_SANDBOX`
  (`sandbox_env.rs`) is the reliable guard for sandbox-only env, e.g.
  `CLAUDE_CONFIG_DIR`.
- **Filesystem policy is startup-only.** `policy set` additions are saved
  but not applied; removals and Landlock changes are rejected. `policy
  update` changes only `network_policies` (live). Any filesystem change
  means recreate.
- **Prover 0.1.3 needs byte-identical boundaries**: a candidate with any
  extra filesystem path returns `unsupported`/`unresolved_filesystem_path`.
  Treat extra paths as unproven and rely on live denial tests.
- **Policy schema constraints:** absolute paths, no `..`, ≤256 paths,
  `read_write` never contains `/`; with a `filesystem` block present,
  `include_workdir` defaults to false.
- **tmux needs `/dev/pts` read-write** under Landlock deny-by-default
  (`posix_openpt`), and `/tmp` for its socket.
- **`profile import` without `--global` lands workspace-scoped**; the
  backend's platform-scoped lookups then miss it. Always `--global`.
- **Provider substitution is real and deny-closed (S8):** the sandbox
  env holds `openshell:resolve:env:<NAME>` placeholders only; the
  supervisor substitutes at profile-authorized host + path + binary, and
  denies on any mismatch. Profiles name the real CLI binary paths inside
  each image, so they are per harness.
- **gRPC exec stream truncation on large transfers (#36):** a one-shot
  sandbox streaming a ~1.4 GB clone over `ExecSandbox` died mid-transfer.
  Do not move bulk data over the exec stream; let the sandbox do its own
  network I/O.
- **Interactive exec latency ~100 ms median** (S3), resize propagates,
  Ctrl-b passes through, reattach replays tmux history.
- **Gateway gRPC is on 8080 (h2 + TLS), not 443.** mTLS client cert from
  the `openshell-client-tls` Secret; OIDC bearer for the backend via
  client credentials (M5 #51) once the gateway runs in OIDC mode.
- **Exec argv is per-element escaped, then run under a login shell
  (v0.1.5, #69).** `build_remote_exec_command`
  (`crates/openshell-server/src/grpc/sandbox.rs:3404-3426`) runs
  `shell_escape` on each argv element (`:3343-3358`, single-quoting
  anything outside `[A-Za-z0-9./_-]`, rejecting NUL) and joins them with
  spaces; the supervisor then runs `<login shell> -lc "<joined>"`
  (`crates/openshell-sandbox/src/boundary_exec.rs:137-143`,
  `noLoginShell` unset). Every argv element reaches the sandbox as
  exactly one word, so a caller building argv (not a shell string) gets
  injection safety by construction, whatever a single element contains.
- **Stop deletes the pod (0.1.5, spike S-B, #69).** tmux, `/tmp` and
  every process are gone after Stop; only the agent's mounted volume
  (`/sandbox/repos` today) survives. Start creates a fresh pod in ~4 s —
  the first attach after Start always re-bootstraps.
  The sandbox's own CR survives Stop too (console rev 32, #153 run,
  2026-10-27; one new cxbox agent's CR only, not an exhaustive
  namespace check): around a Stop the CR kept its UID, its own PVC claim
  reference, at the CR path
  `spec.podTemplate.spec.volumes[0].persistentVolumeClaim.claimName`,
  and its `/sandbox/home` volumeMount, while the conditions
  went `Suspended=False, Ready=True` → `Suspended=True, Ready=False`
  (generation 4→5), the pod disappeared and the PVC stayed Bound. The
  earlier Stop/Start in that run replaced the pod but was not
  snapshotted before Stop, so no general rule is inferred from it.
- The gateway's provider-refresh worker logs `watched_count=0` on this
  install (static-credential providers only); harmless.
- **The 0.1.11 refresh surface is CLI *and* SDK (#399, 2026-12-07).** The
  x86_64 musl CLI tarball from the `v0.1.11` release
  (`sha256:2e967c253b3dcd1a2e8a46d1fba87204e47959c3afa4bea5bd53d48e57481c00`)
  reports strategies `oauth2-refresh-token`, `oauth2-client-credentials`,
  `google-service-account-jwt`, `aws-sts-assume-role` and
  `github-app-installation`; `provider update` exists with `--credential`,
  `--credential-expires-at`, `--from-oidc-token` and a `--wait` that reports
  when **new processes** see the change. `@ai-openshell/sdk@0.1.11` also
  declares `configureProviderRefresh`, `getProviderRefreshStatus`,
  `inlineProviderRefreshSecrets`, `deleteProviderRefresh` and
  `ProviderCredentialRefreshStrategy.GITHUB_APP_INSTALLATION = 7`, with a
  status carrying `next_refresh_time`, `recovery_action` and `failure_code` —
  so the console can configure and monitor refresh without the CLI. The CLI
  itself has no non-interactive login for an OIDC gateway (`gateway login`
  opens a browser; no token env), so configuring it live needs the owner.
  Live on `aj-dev` 2026-12-07: the console's service credential (mTLS +
  `agents-jukebox-gateway` client credentials) listed nine providers through
  the SDK (five MaaS, `github`, three `aj-channel-*`) and
  `getProviderRefreshStatus` answered "no refresh metadata" for every
  credential — every provider is static, the read-side form of
  `watched_count=0`. The configure write is unverified; whether a process
  started before a renewal keeps working is also unverified.
- **The OpenShell chart is namespace-portable** (0.1.3, re-checked on
  0.1.5): its certgen hook
  creates `openshell-server-tls`/`openshell-client-tls` in the release
  namespace with SANs `openshell.<namespace>.svc[.cluster.local]`,
  sandboxes default to the release namespace, and its cluster-scoped
  ClusterRole/Binding are suffixed `-<namespace>`, so a second gateway
  release in a fresh namespace does not collide. Its
  `checksum/gateway-config` annotation rolls the gateway on a
  `gatewayConfig` change (rendered locally with `helm template`, #76).
- **Sandbox names: lowercase alphanumerics and `-` only (#69 live
  check).** The gateway rejects a name containing `.` or `_` (`name
  must contain only lowercase alphanumeric characters or hyphens`),
  although the console's `NAME_PATTERN` accepts both for repos; the
  launch then fails with a bare 500
  ([#121](https://github.com/rh-aiservices-bu/agents-jukebox/issues/121)).
- **A sandbox delete outlasts the OpenShift router's 30 s timeout (#69
  and #70 live checks).** `DELETE /api/sandboxes/:name` through the
  Route often returns 504 after 30 s while the backend still waits for
  the drain; the sandbox reaches `deleted` about 10–40 s later anyway
  ([#122](https://github.com/rh-aiservices-bu/agents-jukebox/issues/122)).
  *Superseded by #83 (2026-10-26): `/api/sandboxes*` no longer exists
  (404); the agent routes replaced it.*
  **Agent-route measurement (2026-11-23, console
  `milestone-m13-reliability-e648248@sha256:95a15c35…`, Route timeout
  `90s`, delete wait `45000`, lock wait `30000`).** Five `deleteData=true`
  deletes of running ocbox agents through the Route: every first call
  answered **409 `lifecycle_outcome_unknown`** at ~15.07 s (the
  mutating-RPC admission deadline, `GATEWAY_RPC_TIMEOUT_MS` 15 s — the
  sandbox admission takes longer than that here), and every retry
  answered **204 in ~0.1 s**; row 404, sandbox and PVC gone each time.
  **No router 504 and no HTML body** in any cycle; the 2026-10-22
  observable was not re-established on the agent route. The two-call
  behaviour is #224's honest classification, and the fix/decision space
  (raise the RPC bound, async delete, or document the retry) is tracked
  with #236 — no timeout change was made at measurement time.
  **Fixed on the uncontended leg (#236, 2026-11-23):** the admission now
  uses `agentRuntime.deleteTimeoutMs` (45 s) like the wait leg, and the
  chart's default Route timeout is 130 s (admission + wait + volume +
  lock); the credentialed-teardown overflow above the Route stays open in
  #236.

## tmux 3.7c (#69, reproduced locally against the version the images ship)

- **`-c`/`-s` are format-expanded.** A `#{...}`/`#(...)` in a `-c` or
  `-s` argument runs as tmux format syntax, and `#(...)` runs a shell
  command. `NAME_PATTERN` (`[a-z0-9._-]`) excludes `#`, so a valid
  sandbox/repo name can never trigger this — but any future name source
  must keep excluding `#`.
- **`-t <name>` breaks for a name containing `.`.** `attach -t
  ccbox-my.repo` (and `-t =ccbox-my.repo`) parses as a pane reference
  and fails with `can't find pane: repo`. `-t '=<name>:'` (exact match,
  session only) works for every valid name — this is the fix for the
  dotted-repo-name attach defect that predated #69.
- **A missing `-c` dir silently falls back to `HOME`.**
- **A non-interactive wrapper script exits when its foreground child
  dies of SIGINT** — a Ctrl-C while the harness runs kills the harness
  with SIGINT, and bash's wait-and-cooperative-exit then kills the
  untrapped wrapper too, stranding the user. Trapping and ignoring INT
  first (`trap : INT;` before the harness exec) lets the wrapper
  survive that Ctrl-C. A signal the child itself *catches* is reset to
  default across `exec`, so the harness and the final shell keep normal
  Ctrl-C behaviour either way.
- **Later windows and panes run `default-command`, not the first
  window's command.** Live 3.7c (#154, read-only on an ompbox agent):
  `C-b c` is bound to a bare `new-window`; the agent server had
  `default-shell /bin/bash` and `default-command ''`. An empty value
  starts `default-shell` as a login shell; otherwise tmux runs
  `<default-shell> -c <value>`. The value is stored verbatim and not
  format-expanded (local 3.8: `#{session_name}` stayed literal).
  `export -f` is bash-only, so a value that relies on it must exec `bash`
  itself (local probe with default-shell `/bin/sh`).
- **Where a later window starts.** From a key binding in an attached
  client: the session's start dir (live 3.7c `session_path=/sandbox/home`).
  From a command-line `tmux new-window` client: that client's own cwd
  (local 3.8).
- **A failing first command aborts the rest of the list.** `set-option -g
  <bad> x ; new-session …` exits 1 (`invalid option`) and creates no
  session (local 3.8). Re-running `set-option -g default-command … ;
  new-session …` on a live server exits 1 (`duplicate session`) and keeps
  the option (local 3.8). A standalone `;` argv element is tmux's command
  separator and survives the gateway's `shell_escape` as one word.
- **`setsid` can hide the bootstrap's exit status.** The OpenShell v0.1.5
  supervisor starts every non-PTY exec in its own process group
  (`boundary_exec.rs` → `setpgid(0,0)`, source-read for #154), with the
  login shell (`bash -lc "<recipe>"`) as the group leader. By default
  bash execs a single simple command in place, so `setsid` inherits that
  leadership, forks and exits 0 at once; a trap set while the profile is
  sourced (`/etc/profile`, `/etc/profile.d/*` or the agent's
  `~/.bash_profile`; e.g. on `EXIT`) stops the in-place exec and the real
  status comes back (local probe, bash 5.3, not live:
  `bash -lc "setsid sh -c 'exit 3'"` → 3 as a non-leader child, 0 as
  group leader, 3 as group leader with `trap true EXIT;` or
  `trap true INT;` first).
  Inferred, not run live: a failed `set-option` leaves no session either
  way; by default the attach then fails with an `exit` frame and tmux's
  error text and term.ts's duplicate-session re-check is skipped, while
  with such a trap the re-check runs, finds no server and sends the
  `internal` frame. A live check must accept either frame and rely on
  `show-options -gv default-command` and the session's presence.

## OpenShift and cluster

- `restricted-v2` SCC: pods run as an arbitrary high uid, non-root, no
  privilege escalation, all capabilities dropped, runtime seccomp. The
  gateway chart needs `podSecurityContext.fsGroup` and
  `securityContext.runAsUser` from the namespace range.
- **fsGroup makes CephFS RWX shareable across pods** without per-file
  chmod; `/sandbox/repos` showed `0:1000790000`.
- **`kubectl cp` cannot write into a `restricted-v2` CephFS mount owned by
  fsGroup**; write through a shell inside a pod that owns the uid.
- OVN-Kubernetes enforces `NetworkPolicy` (S5): with no egress rule all
  workload egress is denied; OpenShell generates allow-all at the K8s
  level and governs above it. DNS is metadata, not egress.
- OpenShift OAuth issues opaque tokens with no JWKS; unusable as the
  gateway's OIDC source. Keycloak (RHBK) is the issuer (ADR-007).
- **`oc apply --server-side` can conflict with a prior web-console
  edit's field manager** (observed name "Mozilla" — the browser-based
  admin console's own SSA client identifies itself that way). A
  server-side apply with a different, named field manager then fails
  with a conflict rather than silently overwriting; `--force-conflicts`
  resolves it by taking ownership of the contested fields, so use it
  only once the conflict is understood, not as a default (#118's
  `install.sh controller` step takes this path only after a plain apply
  fails on that specific conflict, and logs when it does).
- **`partialImport` with `ifResourceExists=OVERWRITE` deletes and
  re-creates clients** — this regenerates the gateway client's UUID
  and its secret on every import, which breaks whatever Secret already
  carries that secret and fails a "re-run is a no-op" requirement. This
  is why the dev-install recipe (#118, `install.sh realm`) reconciles
  the realm per resource (GET → merge → PUT) against the Keycloak admin
  API instead of ever calling `partialImport`.
- **The RHBK client-secret admin endpoint is read/rotate-only (#255,
  found live on the dev cluster 2026-11-29).** For a confidential
  client, `GET /admin/realms/<realm>/clients/<uuid>/client-secret`
  returns the current secret (200); `POST` on the same path rotates it
  and returns the new one (200); `PUT` on that path answers **404**, and
  including `secret` in `PUT /clients/<uuid>` is ignored — the stored
  value does not change. The dev-install's first confidential-client
  sync tried to push a chosen value with that PUT: the reconcile had
  already flipped `agents-jukebox-console` to `publicClient: false`, so
  the step died with a bare `curl: (22) … 404` while the client was
  confidential with a Keycloak-generated secret the console had never
  rendered — SPA login then answered 401 until the client was flipped
  back public. The recipe now treats Keycloak as the owner of the value:
  `realm` reads the generated secret into Secret
  `agents-jukebox-console-client` (create/patch, one `POST` rotate when
  the read is empty) and never pushes one into Keycloak.
  Since #285 the confidential mode targets `agents-jukebox-console-web`,
  not the shared client, and the shared client's secret endpoint is never
  read.
- **An admin check is silent when the realm predates the full-path
  groups mapper (#282, found live 2026-11-28, gateway 0.1.10).** The
  console's `isAdmin()` compares the ID-token `groups` claim to
  `AUTH_ADMIN_GROUP=/agents-jukebox-admins` as an exact full path, but
  the live `agents-jukebox-console` client still carried a groups mapper
  with `full.path=false`, so every token said
  `groups: ["agents-jukebox-admins"]` and every admin route answered
  `403 forbidden` — no error points at the mapper. The tracked template
  declares both `full.path` and `full.group.path` `"true"`, and
  `_realm_reconcile_client` converges protocol mappers, but a realm
  created before the template change is only healed when `install.sh
  realm` runs again; a fresh realm is correct. Converging the live
  mapper fixed it (fresh login → `roles:["admin"]`, admin route 200).
  #282 tracks the durable proof (a shell test that a `full.path:false`
  mapper converges) and the optional `isAdmin` tolerance.
- Kata runtime class: plumbing works, runtime unavailable on this cluster
  (S9 no-go).
- Image pulls of the ccbox images take ~2 min cold; a sandbox is `ready`
  in ~45 s warm; stop takes ~9 s. The #68 images (~5.4 GB each) took up
  to ~4.5 min cold, and five parallel first pulls on the single dev node
  hit `DiskPressure`: kubelet evicted a provisioning sandbox and the
  gateway dropped it (the retry, from the cached image, was ready in
  6 s). The node reports disk pressure repeatedly; after a re-seed,
  pre-pull or launch harnesses one at a time, and prune old images.
  Sandbox state (e.g. codex's ~414 MB `~/.codex`) is ephemeral storage
  too.

- **`helm upgrade --reuse-values` can drop a new chart default for a key
  nested under an existing map, instead of falling back to it.** Adding
  `route.timeoutSeconds` under the existing `route:` map (#79 round 2)
  rendered `haproxy.router.openshift.io/timeout: "0s"` after `--reuse-values`
  against a release whose stored values predated the key, even though
  `helm template` against the same chart directory renders the correct
  default on its own. `dev-install`'s own `console` release already
  avoids this by always using `--reset-values` (see
  `infra/dev-install/README.md` § Upgrading), but a manual `helm upgrade
  --reuse-values` does not get that protection — pass the previous
  release's values explicitly with `-f <captured values.yaml>` instead
  of `--reuse-values` when the chart has grown a new key, or `--set` the
  new key explicitly. The template itself should still guard with
  `| default <value>` so a missing/zero value never renders as `0s`
  (or an equivalently broken render) regardless of how the values were
  assembled.
- **A chart upgrade that drops a PVC template carrying
  `helm.sh/resource-policy: keep` leaves the PVC in place, and a
  `helm rollback` re-adopts it (#83 live run, 2026-10-26, console rev
  28 → 29 → 30, cluster-7cvpm, `verify-83-r1.md`).** Upgrading to the
  chart without `repos-pvc` (rev 29): the claim kept its UID
  `dbe11efb-0ae6-4360-aa8d-ac6b822b736a`, stayed `Bound`, kept its
  annotations, and `helm get manifest` no longer listed it. After the
  rollback to rev 28 (rev 30, "Rollback to 28"), the claim had the same
  UID and creationTimestamp (`2026-10-19T12:05:09Z`), was `Bound`, carried
  the `managed-by: Helm` label and `meta.helm.sh/release-*` annotations,
  was listed again by `helm get manifest --revision 30`, and the console
  pod mounted it again. The Helm WARN line `level=WARN msg="resource
  exists on cluster but not in original release, using cluster state as
  baseline" namespace=openshell name=repos-pvc kind=PersistentVolumeClaim`
  is relayed from the user's rollback run output (2026-10-26, rev 30), not
  observed directly. See `docs/architecture/deployment.md` § Upgrading a
  release that rendered `repos-pvc`.
- **Helm's values loader is YAML 1.1: `y`/`n`/`yes`/`no`/`on`/`off` in a
  values *file* become booleans, silently (#107, verified on Helm 4.2.2).**
  A generated values file with `caSecret: {name: no}` made the chart render
  as if the key were unset (`$ca.name` was `false`), `name: on` rendered
  `secretName: "true"`, and `key: y` rendered the env path as
  `…/%!s(bool=true)`. `--set postgresql.caSecret.name=on` and any
  double-quoted value render correctly. `yq`'s default style leaves exactly
  those words unquoted (numbers, `null` and dates it does quote), so a
  script that writes a values file must pin `style="double"` on such nodes —
  the dev-install writer (`write_postgresql_ca_values`) does — and the
  params layer refuses the words outright. The coercion happens in Helm's
  loader **before** the template runs, so a chart-side guard cannot see it
  (`no` reaches the template as an indistinguishable `false`); the guard
  has to live in whatever writes the values file or in a validator that
  sees the raw scalar.

### Storage classes and volume binding (#401, 2026-12-07, aj-dev)

Read from the live dev cluster (`oc get sc`), the classes an installation
can choose:

| Class | Default | `volumeBindingMode` | Shape |
|---|---|---|---|
| `ocs-external-storagecluster-ceph-rbd` | **yes** | `WaitForFirstConsumer` | RBD, single-attach (RWO) |
| `ocs-external-storagecluster-ceph-rbd-immediate` | no | `Immediate` | RBD, single-attach |
| `ocs-external-storagecluster-cephfs` | no | `Immediate` | CephFS, shared (RWX) |

- **The cluster-default class is single-attach and `WaitForFirstConsumer`.**
  A PVC that omits `storageClassName` stays `Pending` until a Pod schedules
  — it never binds on its own. The console's namespaced Role cannot read
  the cluster-scoped `StorageClass`, so `agentVolumes.bindingMode` is a
  setting: `Immediate` keeps the create-time `Bound` wait,
  `WaitForFirstConsumer` moves it to the first start after the sandbox
  exists (#401). Pairing a `WaitForFirstConsumer` class with the `Immediate`
  setting makes every create burn the bind timeout and answer 502.
- **The development instance's explicit CephFS class is Immediate/RWX**
  (`agentVolumes.storageClass: ocs-external-storagecluster-cephfs`,
  `accessMode: ReadWriteMany`, `bindingMode: Immediate`); it is a deliberate
  opt-in, not the platform default. An RWO request on a class whose PVs
  advertise only RWX does not bind.
- **`deleteAndWait` proves the Sandbox name is gone, not the workload Pod.**
  On single-attach storage the old Pod can hold the claim after `deleteAndWait`
  returns; the gateway's sandbox-create then refuses with "workload Pod …
  is not controlled by the created Sandbox UID". That refusal is the
  precise pod-reap signal (the console cannot read Pods, #224): retry the
  create with a fresh requestId inside `agentRuntime.deleteTimeoutMs`, then
  report the existing 409 `agent_busy` (#401).
- A claim whose Pod cannot schedule for a volume reason stays `Pending`;
  the console reports it as the named `volume_provision_failed` on the row
  (the wire `errorCode`) once the bind wait times out — never an indefinite
  silent `starting`.

## ccbox images

- `/home/coder` ships `0700 coder:1000`; OpenShell execs as an arbitrary
  uid with no sudo, so the `claude` binary under `/home/coder/.local` was
  not executable (S8 gotcha 1). This is why no harness ever ran through
  the console in Phases 0–2. Fixed at the image level (#68, M6 6.1):
  `claude` now installs to `/usr/local/bin` (workstation keeps a
  `~/.local/bin/claude` symlink) and omp natives extract to
  `/usr/local/lib/omp/natives` (`PI_NATIVES_DIR`), both readable by any
  uid. The ccbox images were the recipe until #398; the four coding
  harnesses and ocbox are now built in this repository (#357), and Hermes
  followed as the sixth (#378).
- Per-harness firewall allowlists exist in ccbox
  (`firewall-domains-<harness>.txt`); they are the natural egress
  baseline per harness.
- All five coding harnesses read a repo-root `AGENTS.md` natively (Claude
  Code since v2.1.277, Qwen, OpenCode, Codex, omp); Hermes (hmbox, #378)
  was not probed for it, so do not claim it either way.
- Each image now ships `/etc/codebox/sandbox-state-dirs`, a manifest of
  its exact per-harness state paths under `/sandbox`, pre-created at
  0777 and matching `HARNESS_STATE_DIRS` exactly (#68) — see the S2
  `HOME` bullet above for why. `/sandbox` itself stays root `0755`.
- Pins released 2026-10-22 (#68, `guimou/ccbox#86`, digests in
  `config.ts`): ccbox 2.1.303-1, ocbox 1.19.3-1, qcbox 0.25.3-1, cxbox
  0.163.0-1, ompbox 18.12.2-1. (Superseded tags validated 2026-10-13:
  ccbox 2.1.296, ocbox 1.19.0, qcbox 0.25.1, cxbox 0.162.1, ompbox
  18.10.1 — digests in git history of `status.md` at `f917a4dc`.)
- **omp natives (#68 L0):** omp looks for natives in `PI_NATIVES_DIR`
  first, then `~/.omp/natives`. A root-owned, read-only natives dir is
  fine for loading pre-extracted natives: proven at L2 (omp maps
  `/usr/local/lib/omp/natives/<ver>/pi_natives.*.node` from the root-owned
  dir and nothing lands in `~/.omp/natives`). Tree-sitter grammar downloads into
  `<natives>/grammars` soft-fail against a read-only dir and retry after
  5 minutes (tracked in #117, accepted for now).
- **claude exits immediately without egress (#69).** With no provider
  and no egress wired yet, `claude` prints its banner, fails to reach
  `api.anthropic.com` (`ECONNREFUSED`) and exits straight to the shell.
  Expected until #70 adds a provider and egress; the exit-to-shell
  itself is a free live test of the #69 wrapper's "harness exit drops
  to a login shell" behaviour.
- **codex: per-start ~430 MB copy, daemon outlives the TUI, no
  bubblewrap under OpenShell (#68 L0; evaluated for #69, filed as
  [#119](https://github.com/rh-aiservices-bu/agents-jukebox/issues/119)
  for M8).** On first start it copies about 430 MB of binaries into
  `~/.codex/packages` and starts a managed `codex app-server --managed-
  daemon` plus a `pid-update-loop` that outlive both the codex TUI and
  the tmux session; they are reparented orphans inside a running pod
  and reused by the next codex start (unverified whether reuse avoids
  re-copying). Stop deletes the pod, which cleans them up, so the ~430
  MB copy repeats on every Start until 8.3 gives agents a persistent
  home. It also logs a bubblewrap/user-namespace error — its own Linux
  sandbox cannot work inside OpenShell, which affects codex *tool
  execution*, not the #69 terminal prompt. Untested knobs:
  `CODEX_MANAGED_PACKAGE_ROOT`, `CODEX_INSTALL_DAEMON_ONLY`,
  `CODEX_SQLITE_HOME`, and codex's sandbox mode inside OpenShell — #119
  evaluates these alongside #70's provider work.
  **Rev 32 re-check (#153 run, 2026-10-27, one new cxbox agent; bounded,
  #119 stays open).** The native Codex engine executes an image-local
  binary, at the path
  `/usr/local/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex`
  (cxbox `0.163.0-1`), not one on the agent volume. The historical
  `/sandbox/home/.codex/packages` directory was **absent** before the
  first `/term`, after the first launch, before Stop, after Start and
  after the fresh-terminal bootstrap, and no alternative managed-package
  root or copy/install event was observed: the managed root and whether
  a recopy happens on each Start are **still unknown** (not shown
  eliminated). On the configured `-c` path no
  `codex app-server --managed-daemon` or `pid-update-loop` process was seen while the TUI
  ran, after its normal exit, on a shimmed relaunch or in the
  replacement pod. Other launch modes and the acceptability of Codex's
  sandbox mode inside OpenShell were not tested and stay undecided.
- **codex runs with its inner sandbox OFF inside OpenShell (#119,
  2026-11-30).** The codex shim now passes
  `-c sandbox_mode=danger-full-access`: its bubblewrap sandbox cannot
  start inside an OpenShell sandbox (restricted Landlock, no usable user
  namespaces), and the OpenShell filesystem/network policy is already
  the boundary (AGENTS.md invariants 1/2), so the inner sandbox only
  duplicated it and logged a startup warning. `sandbox_mode` is a
  documented codex config key and `danger-full-access` its serialized
  value (codex 0.172.0, pinned in `guimou/ccbox` `CODEX_VERSION`);
  approval prompts are a separate `approval_policy` and are unchanged.
  Two of the issue's leads are closed by source: the npm launcher
  **overwrites** `CODEX_MANAGED_PACKAGE_ROOT` with its own package root
  (`codex-cli/bin/codex.js` spreads `process.env` then assigns it), so
  that env knob cannot move the managed package, and the rev-32
  re-check already found no `app-server --managed-daemon` on the
  configured `-c` path. The ~430 MB first-start copy and the daemon
  lifetime therefore stay image-side facts to re-measure on a sandbox;
  no live row was run here (no console image with this shim is
  deployed yet, and sandbox egress is #295).
- **MaaS model ids are the full served path (#70, spike S-C).** `GET
  /v1/models` returns ids like `publishers/prelude-maas/models/gemma4`;
  a bare name (`gemma4`) or a short form (`prelude-maas/gemma4`) 404s.
  Always send the id exactly as `/v1/models` returns it.
  `publishers/prelude-maas/models/gemma4` and `glm-53-flash` both made
  tool calls under omp and opencode; gemma4 is the default
  (`MAAS_MODEL`).
- **MaaS `/v1/messages` streams terminate on the 2026-11 build; the
  ccbox blocker is vLLM's role validation (#227, verified
  2026-11-21).** Earlier facts (#70/spike S-C, [#124](https://github.com/rh-aiservices-bu/agents-jukebox/issues/124))
  recorded a complete event sequence through `message_stop` whose HTTP
  chunked-transfer connection never closed, which hung Claude Code;
  `/v1/responses` had the same gap in its tool-call turn (#125). On a
  from-scratch 0.4.0 install (2026-11-21, cluster 98hl9, gateway 0.1.5,
  MaaS `maas.apps.ocp.cloud.rhai-tmm.dev`) that did **not** reproduce:
  from inside a sandbox with the provider-injected key,
  `POST /v1/messages` with `"stream":true` answered 200 in 0.60 s and
  726 bytes including `event: message_stop`, non-stream answered 200 in
  0.56 s, and `GET /v1/models` answered 200. `/v1/responses` was not
  re-probed, so #125's gap stands unverified either way. The current
  ccbox failure is one layer up: Claude Code v2.1.303 sends
  `role:"system"` **inside** `messages`, and vLLM's Anthropic-compatible
  route rejects it with **400** `literal_error` at
  `vllm/entrypoints/utils.py:48 create_messages`; the top-level
  `system` field works (200). Reproduced from outside the sandbox with
  the same key, so it is vLLM request validation, not the relay, the
  policy or the credential ([#227](https://github.com/rh-aiservices-bu/agents-jukebox/issues/227)).
  `/v1/chat/completions` remains the route every other harness uses
  (ompbox and ocbox pass prompt + tool call; ocbox answered end to end
  on this install).
- **Template env cannot alias one variable to another (#70, spike
  S-C).** `OPENAI_API_KEY="$QWEN_API_KEY"`-style aliasing inside a
  template's env map does not expand — the credential env var must be
  named exactly what the CLI reads natively, which is why #70 renamed
  two profiles' `env_vars` instead of aliasing in the template.
- **A node-script CLI connects as the node executable, not its own
  wrapper path (#70, spike S-C).** qwen's `/usr/local/bin/qwen` is a
  node script; the process that opens the egress socket is the node
  interpreter, so the profile's `binaries` allowlist must list the
  interpreter itself, not just the script path. It was `/usr/bin/node-24`
  with the Stream package; the #398 tarball makes the real path
  `/usr/local/bin/node`, so both are listed (below).
- **codex ignores `OPENAI_BASE_URL` entirely (#70, spike S-C).** It
  still dials `wss://api.openai.com` regardless of env; it must be
  pointed at MaaS via `-c model_provider=…` flags (or a seeded
  `$CODEX_HOME/config.toml`), which is why codex's MaaS wiring is a term
  wrapper shim (`term/bootstrap.ts`) rather than template env.
- **codex's `-c` flags force embedded mode (#70 live acceptance).**
  With the term shim's `-c model_provider=…` overrides, codex warns
  `Running without the shared background server` and spawns no `codex
  app-server` daemon at all, so the lingering-daemon half of #119 does
  not occur on the MaaS-wired path; the bubblewrap warning remains.
- **omp opens a first-run setup wizard before the prompt (#69, #70
  live checks).** On a fresh sandbox, omp shows `Setup step 1 of 5 —
  Sign in to your providers` first. One Ctrl-C (or Esc) exits the
  wizard into the normal prompt, with the MaaS model already selected
  by the term shim's `--model`. Text typed while the wizard is up lands
  in its provider search box, not in a prompt.
- **qwen's `--allowed-tools` swallows a following positional argument
  (#70, spike S-C).** It is an array-valued flag; the prompt must be
  given before `--allowed-tools`, not after.

### Jukebox-built harness images (#398, 2026-12-04)

- The first Jukebox-built harness images were published by
  `harness-images.yml` run 47362790774 on base `stream10-2`. The
  contract check passed on all four as uid 1000790000 — entries 1–9
  plus `browser_absent` — so the arbitrary-uid, `HOME`, tmux, profile.d,
  tools, no-token, node/npm and state-dir guarantees are satisfied by the
  built images themselves. That run's Node was Stream's 24.22.3, which
  segfaulted qwen; the Node 24.18.0 pin below rebuilt base `stream10-3`
  as run 47368112129, and the final rebuild (commit E included) is run
  47372660738 on base `stream10-4`; both passed the same contract.
- Exact catalog pins from the final rebuild (run 47372660738):
  - ccbox `2.1.303-4@sha256:7c7eb7c3fc950e474348053238a2e8a2fa63fdc9ef56cd88cc380da3340ef40b`
  - qcbox `0.25.3-4@sha256:25b10dcb7441b0abd7bc6c9401099d9ea6abf4434296063efaff0187789fc912`
  - cxbox `0.163.0-4@sha256:1b337d4092078b70ca5ede01ab3146e1770fd400beaab80495c1260ee18c8061`
  - ompbox `18.12.2-4@sha256:8528a01e8af2aee0336633f3924a41f72dc54f49e382168564547a06a102cfff`
- The live rows ran on the run-3 images; run 4 differs only in the
  embedded contract-check script (no runtime path), and the qcbox MaaS
  row was re-proven after the profile gained `/usr/local/bin/node`.
- The `node_npm` entry proved the base contract on the first images:
  `/usr/bin/node` resolved into the Node 24 runtime, npm's global
  prefix/root are `/usr/local` and `/usr/local/lib/node_modules`, and
  pnpm is 9.15.9. The `harness` entry proves
  `/usr/local/bin/{claude,qwen,codex,omp}` and a `--version` containing
  the pinned version for each.
- The `no_token` entry passed with the assignment-shaped filesystem
  marker. The released Claude Code 2.1.303 and Oh My Pi 18.12.2 binaries
  contain the bare npm config key (1 and 3 occurrences, measured) and
  zero `_authToken` followed by `=` or `:`; the bare-string match would
  have failed both images.
- **The 0.1.11 exec shell is `/usr/bin/bash`, not `/bin/bash` (#398,
  2026-12-04).** An egress-preflight policy whose `binaries` list named
  only `/bin/bash` denied the allowed host: `example.com:443`
  `Permission denied` while `policy.local` answered `POLICY_LOCAL`. With
  both `- { path: /bin/bash }` and `- { path: /usr/bin/bash }` the probe
  printed `CONNECTED` and `POLICY_LOCAL`, and the supervisor log had no
  `panicked` line. Always list both paths in a preflight policy
  (`deployment.md` § Sandbox egress).
- **Node minor compatibility broke qwen 0.25.3 (#398, 2026-12-04).**
  qwen 0.25.3's TUI segfaults (status 139) on Node v24.22.3 and runs on
  Node v24.18.0; the owner's image reports `node -v` = v24.18.0 and the
  same qwen version works there. Stream's floating `nodejs24` package
  resolved to 24.22.3 in `stream10-2`, so the harness base pins Node
  24.18.0 from the checksum-verified official tarball
  (`images/base/Containerfile`, `ARG NODE_VERSION`, sha256
  `55aa7153…`), and the contract asserts `node --version` is exactly
  v24.18.0 with both `/usr/bin/node` and `/usr/bin/node-24` resolving to
  `/usr/local/bin/node`.
- **The Node tarball changes the egress process real path (#398,
  2026-12-04).** The supervisor matches the process's real executable,
  not the `/usr/bin/node-24` symlink: on the run-3 qcbox image the MaaS
  call failed with `API Error: Connection error` (`cause: connect EACCES
  198.18.0.4:443 - Local (0.0.0.0:0)`) until the qcbox profile listed
  `/usr/local/bin/node`. The shared `HARNESS_BINARIES.qcbox` and
  `qcbox-qwen.yaml` now name both `/usr/bin/node-24` and
  `/usr/local/bin/node`; the drift test pins the equality and the egress
  preflight passes.

### ompbox tree-sitter grammars (#117, 2026-12-04)

- The grammar directory is derived, not configurable: omp installs into
  `<PI_NATIVES_DIR>/grammars` (confirmed with the addon's
  `__ompSetGrammarDir`), and the lazy first-use download writes there; a
  root-owned `a+rX,go-w` natives tree makes that download fail softly
  and retry every few minutes.
- The addon's `wasmGrammarFor({lang})` returns
  `{language,release,file,size,sha256,installed}` for the downloadable
  languages and `null` for the embedded ones (`typescript`, `python`,
  `bash`, `yaml` in 18.12.2). `installed` is **not** a content check: a
  same-size corrupted file still reports `true`, so the contract
  re-hashes every file instead of trusting it.
- `stencil-hq/wasm-grammars` release `v1` has **39** grammars (not 40)
  plus `manifest.json`; the manifest's `size` and `sha256` describe the
  **decompressed `.wasm`**, not the `.zst` asset — decompress first,
  then verify. The 39 decompressed files total **84,091,954 bytes**
  (~80.2 MiB); a local fetch + verify took ~7 s.
- The addon path varies by release: 18.12.2 extracts to
  `<PI_NATIVES_DIR>/18.12.2/pi_natives.linux-x64-modern.node`, 19.4.0
  nests it under `embedded-<hash>/`; always
  `find -name 'pi_natives.*.node'`, never a fixed path.
- Node 24.18.0 has `zlib.zstdDecompressSync`, so the build needs no
  extra tooling; `GRAMMARS_RELEASE` (default `v1`) is a checked build
  input — all 39 addon specs and the manifest's top-level `release` must
  equal it, and any mismatch fails the build rather than falling back to
  a runtime download.
- The grammar-carrying ompbox image was built by `harness-images.yml`
  run 47378143726; the contract check passed including `PASS grammars`.
  Its pin is
  `quay.io/rh-aiservices-bu/agents-jukebox-images/ompbox:18.12.2-5@sha256:92a3ea2a842c0fb5bda7adf6f72fd0decaf8e2ea6df7b8b78910c1ec6b914284`
  (`DEFAULT_HARNESS_CATALOG.ompbox`).

### hmbox — Hermes Agent (0.19.0, #378, 2026-12-07)

- `hermes-agent[acp]==0.19.0` installs wheel-only in a Python 3.12
  `--copies` venv at `/usr/local/lib/hermes`; `hermes --version` contains
  `0.19.0` and `hermes acp --check` is an **import check only**, not a
  wiring gate — the live row must exercise `session/new` + `session/prompt`.
- `HERMES_HOME=/sandbox/home/.hermes` (inside the agent volume);
  `$HERMES_HOME/config.yaml` is authoritative on the ACP path (spike S24):
  `OPENAI_BASE_URL` env alone is ignored and `OPENAI_MODEL` is never read.
  The image's `hmbox-init` writes a references-only template
  (`${OPENAI_BASE_URL}`, `${OPENAI_MODEL}`, `${OPENAI_API_KEY}`)
  idempotently, so no credential value is ever on disk.
- The ACP entry point starts no messaging gateway and no cron scheduler
  (`acp_adapter/entry.py` imports only the ACP adapter; S24's process
  probe saw no listener and no long-lived child).
- Approval options are mapped by **id**, not kind: Hermes's
  `allow_session` carries kind `allow_always`, and its `allow_always` is a
  permanent grant the console never offers or selects.
- `session/load` returns `{}` for an unknown id instead of an error; the
  host's `isLoadResultValid` hook turns that into a fresh session with
  `continuesFrom`, never a false `resumed`.
- The image digest is the harness-images run's `Pinned ref`, pinned in
  `DEFAULT_HARNESS_CATALOG.hmbox.image`; the session host is the shared
  `images/ocbox/session-host.pin` rebuilt from the branch that adds the
  Hermes adapter.
- Pinned in the M27 tree (2026-12-07, verified in `config.ts`,
  `software.lock.yaml` and the pin): hmbox
  `0.19.0-32@sha256:301dfb77f5b615d51b1a440712bd841187ecb2d05b734e40e3de7b945ecfb55a`
  (harness-images run 47862366111) on base
  `base:stream10-32@sha256:ed7c00e00ba153be9f0534fe55c4edac2745d953fc8dfa10123a08c06fd41832`;
  the shared session host
  `session-host:0.1.0-26@sha256:e39e1f6f0677bb74330e157c05bcbc9c1407f4adce048c59dae81c2fbbcb09a5`
  and ocbox rebuilt from it
  `1.19.3-31@sha256:1161b54811c0c89befbb5d1174a5787c68e9b13f9b3f96b8a156f4bf88d6628d`.
  The example offering pins the same hmbox digest and both skills to commit
  `9105fd927e0ef868981cb0b444a13555c9461c31` (the commit that introduced
  `examples/offerings/data-analysis/skills/`, reachable on the integration
  branch).

### cxbox and the MaaS proxy profile (#398, 2026-12-04)

- Codex reaches MaaS through the translating proxy (`JUKEBOX_ANTHROPIC_BASE_URL`
  is the proxy Route, `wire_api=responses`), but the live
  `m8-cxbox-codex-maas` profile's endpoints listed only the MaaS host. The
  first cxbox live row failed with `Connection failed: error sending request`
  and retried; adding the proxy host
  (`agents-jukebox-maas-proxy-aj-dev.apps.cluster-98hl9.dyn.redhatworkshops.io`,
  port 443, path `/maas/v1/**`, enforce) to the profile made a new cxbox agent
  answer `M32-CXBOX-OK2` in 2 s. `install.sh profiles` rewrites only the ccbox
  profile for the proxy (#230); the cxbox profile needs the same treatment on
  a fresh install (follow-up, not an image defect).
- The cxbox TUI's prompt paste needs a second Enter (review-and-send), like
  Claude's; the answer appears as `• M32-CXBOX-OK2 Worked for 2s`.

### ompbox browser variant (#415, 2026-12-04)

- **Browser tooling belongs under `/usr/local`, not `/opt`.** The sandbox
  filesystem policy is an allowlist: `/usr` is read-only-granted, `/opt`
  is not granted at all (Landlock deny-by-default). A Playwright prefix
  under `/opt/jukebox-browser` would pass the CI `docker run` contract
  check but EACCES in a real sandbox; the variant uses
  `/usr/local/lib/jukebox-browser`. This was a spec/code contradiction
  resolved conservatively (no policy change).
- **Playwright 1.65.2 does not read `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`.**
  The smoke script passes `executablePath` explicitly; the image exposes
  `CHROMIUM_PATH=/usr/bin/chromium-browser`. EPEL 10's
  `chromium-158.0.8127.88` owns `/usr/bin/chromium-browser`;
  `dejavu-sans-fonts` is BaseOS, not AppStream.
- The offline `data:` smoke passes as the sandbox uid (a 7222-byte PNG,
  signature `89 50 4e 47 0d 0a 1a 0a`); the contract check PASSes
  `browser_chromium`, `browser_playwright`, `browser_env` and
  `browser_smoke`.
- **The sandbox cannot resolve the console Route (or example.com).**
  Loading `https://agents-jukebox-aj-dev.apps.cluster-98hl9.dyn.redhatworkshops.io/`
  from the browser variant fails `net::ERR_NAME_NOT_RESOLVED`, and
  `getent hosts example.com` returns nothing inside the sandbox. The
  browser can render allowed pages, but a browser row that loads the
  console URL needs a DNS/network-policy decision on `aj-dev`; this is a
  platform finding, not an image defect. The offline row is the
  milestone's acceptance evidence.
- The variant is a tag of the plain ompbox repository
  (`<version>-<run>-browser`), built BY the workflow from the digest the
  plain ompbox job published in the same run. Run 47382327891 produced
  `quay.io/rh-aiservices-bu/agents-jukebox-images/ompbox:18.12.2-6-browser@sha256:89121c32846bca6882eabb09c11b5609554ab2feda7aeae3852e80d63799d414`
  (plain run-6 ompbox `18.12.2-6@sha256:e86939c0…`). The plain ompbox
  remains the compiled catalog default; an admin PUT selects the variant.

## Observed on other clusters (AgentOps workshop, 2026-10-22)

Facts the team verified on the workshop clusters (OpenShift 4.22,
OpenShift AI 3.5, OpenShell chart 0.0.92 / CLI 0.0.88, Red Hat build of
Agent Sandbox) and recorded in `rhpds/agentops-in-action-workshop`
`automation/gitops/tenant-openshell` and
`rh-aiservices-bu/agent-harness-in-a-box`. Not reproduced on our
cluster unless marked; S11 re-checks the network ones we rely on.

- **There is no OpenShell web UI.** The workshop's "OpenShell console"
  is the CLI's TUI (`openshell term`, crate `openshell-tui`) served by
  ttyd in a browser tab, restarted in a loop because `q` exits it. Its
  `sandbox_draft` screen is the pending-rule review the gateway
  drafts for every blocked binary → host:port.
- **The egress proxy trusts only public roots.** OpenShell re-originates
  TLS; a Service signed by the OpenShift service CA logs `NET:OPEN
  ALLOWED` then `NET:FAIL` ~20 ms later and the client sees a handshake
  failure. The chart exposes no trust-store setting. The workshop
  relayed MLflow through a plain-HTTP nginx sidecar in the same
  namespace; plain HTTP to an in-cluster host (their MCP gateway) works.
- **A harness that connects to its tools at startup does not see a
  live rule.** Hermes listed MCP tools once; after every `policy
  update` the start script was re-run. The gateway side was live.
- **Sandbox pods carry only `agents.x-k8s.io/sandbox-name-hash`**, not
  `openshell.ai/managed-by`, so the chart's own sandbox NetworkPolicy
  selected nothing on that chart version; theirs select the hash label
  (ingress to the sandbox only from the gateway on 2222; ingress to the
  gateway only from the console pod and sandbox pods).
- **gRPC to the gateway through an OpenShift Route needs passthrough
  TLS.** HAProxy strips gRPC trailers on edge and reencrypt
  (`agent-harness-in-a-box/docs/openshell-gateway-passthrough-tls.md`);
  in-cluster callers use the Service on 8080 as we do.
- **Gateway values on OpenShift**: `podSecurityContext.fsGroup: null`
  and `securityContext.runAsUser: null` let the namespace range apply
  (0.1.5 OpenShift doc says the same). Verified on our cluster with
  chart 0.1.5 in a fresh namespace (#109): `restricted-v2`, uid and
  fsGroup = the range's first uid, certgen secrets created; the dev
  `openshell` release keeps its pinned first uid, which also works. On their chart the sandbox
  ServiceAccount `<release>-sandbox` needed the `privileged` SCC; on
  0.1.3 our S9 pod ran `restricted-v2`-compatible (`runAsNonRoot`,
  drop ALL), so do not copy that grant without observing a failure.
- **`service expose` in practice**: `openshell service expose <sb>
  <port> <name>` yields `https://default--<sb>--<name>.<domain>:8080/`;
  the workshop's relay called it with the gateway mTLS client cert and
  a `Host` header from another pod, and polled `openshell service list`
  to re-adopt it after a restart. Who else can reach that URL is S12's
  question.
- **Image recipes** (agent-harness-in-a-box): harness binaries under
  `/usr/local/bin` (readable under the default policy; `/opt` is not),
  `HOME=/sandbox`, `/sandbox/.local/bin` on `PATH`, shared drop
  directories created `1777` at build time because a non-root uid
  cannot `mkdir` under `/`; policy YAML `version: 1`,
  `filesystem_policy.include_workdir: true`, `landlock.compatibility:
  best_effort`, `process.run_as_user: sandbox`, one network rule per
  binary (`/usr/bin/curl`, `/usr/bin/python3`, `/usr/bin/node`,
  `/usr/local/bin/claude`, `/usr/local/bin/opencode`) with `access:
  full|read-only` and wildcard hosts. Inputs to 6.1, 9.3 and the S8
  binary table.
- **`sandbox upload`** nests the uploaded directory under the target
  (`/hermes` → `/sandbox/hermes`) and, like `sandbox create`'s first
  command, goes over ssh: the calling image needs an ssh client or
  create ends with a misleading "No such file or directory".
- **Red Hat build of Agent Sandbox** installs as OLM Subscription
  `agent-sandbox-operator`, channel `preview-0.9`, on OpenShift AI 3.5;
  same CRD group `agents.x-k8s.io`. We keep the upstream v1.0.6 pin on
  the dev cluster (plan amendment decision 6).

## OpenShell 0.1.11 (upgraded 2026-12-01)

`v0.1.11` (released 2026-12-01) is the first release carrying upstream
PR #6076, and it **fixes #295 on this cluster**. Verified in a scratch
namespace (`openshell-fix`, chart `0.1.11`, node kernel
`5.14.0-570.154.1.el9_6.x86_64`, CLI 0.1.11 from the release tarball —
sha256 `2e967c25…` matches the published checksum, mTLS + OIDC device grant,
never `--gateway-insecure`):

- the identity crate no longer depends on `rustix`; `clock_ticks_per_second()`
  is `libc::sysconf(_SC_CLK_TCK)` with `PROCFS_CLOCK_TICKS_PER_SECOND`
  fallback (`crates/openshell-binary-identity/src/lib.rs` at the tag);
- an allowed `example.com:443` → `CONNECTED`; `policy.local:80` →
  `POLICY_LOCAL`; a host outside the policy → `Permission denied` with the
  supervisor's `OCSF NET:OPEN [MED] DENIED … transparent_tcp_policy_denied`;
- the allowed connect appears as `OCSF NET:OPEN [INFO] ALLOWED … [policy:… engine:opa]`
  — the supervisor adjudicates egress again;
- zero `panicked` / `auxv` / `notification handler` lines in either the
  workload or the supervisor log.

- **Upgrade mechanics (dev cluster, 2026-12-01).** Chart
  `oci://quay.io/ai-openshell/charts/openshell:0.1.11`, tgz sha256
  `d1a1694e8e5b34a43588f69710a67f64ad3ab26ddacc3f5ef4aeb4a9c644d4a6`
  (identical on two pulls); `@ai-openshell/sdk@0.1.11` (its `client.d.ts`
  is byte-identical to 0.1.10's, the proto only gains fields); the chart
  keeps the 0.1.10 name/ref/values shape but adds an
  `agentSandbox.preflight` that fails the render unless
  `agents.x-k8s.io/v1beta1` (or `v1alpha1`) is served — this cluster
  serves `v1beta1`, so a live upgrade passes and an offline
  `helm template` needs `--api-versions agents.x-k8s.io/v1beta1`. The
  0.1.11 chart still defaults `enable_gateway_service_routing: false`,
  so the dev-install override stays.
- **A denial draft on 0.1.11 is an L4 plain host:port endpoint with
  `enforcement: UNSPECIFIED`, and approving it does not widen egress**
  (#249 live probe, 2026-12-02, gateway 0.1.11 rev 6, CLI 0.1.11, console
  `dev-7ae47da@sha256:8fd668de…7485`, node kernel 5.14.0-570). In a
  disposable bare sandbox (`probe249`, no-network policy) two
  out-of-policy hosts were denied and two L4 chunks drafted; the console
  projection of a real agent's pending chunk was `endpoints: [{host,
  port, enforcement: "UNSPECIFIED"}]`, `unapprovableFields:
  ["enforcement"]` (protocol '', empty `allowedIps`, `tls`/`access`
  `UNSPECIFIED`, no rules, no extras). Approving the `api.github.com:443`
  chunk through `openshell rule approve` (the same `ApproveDraftChunk`
  RPC the console facade calls; the route refuses the shape until #249
  lands) made that host connect while `www.google.com:443` stayed
  `Permission denied` at connect time and a fresh denial
  (`api.anthropic.com:443`) still drafted a pending chunk — no
  log-and-allow widening, so the L4 rule does not consume `enforcement`
  (`parse_l7_config`; the 2026-11-27 source reading). This is the
  evidence behind #249's exception (ADR-012 § Amendment 2026-12-02;
  report `.omp/reports/live-probe-249-l4-unspecified.md`); the 0.1.5
  #178 bullet stays the historical fact, and a future gateway/source
  change needs a fresh probe.

### Policy advisor on 0.1.11 — API and denial drafts work; the guide files do not (#283, #335)

M21 W0.5 probe, 2026-12-03, `aj-dev` (gateway 0.1.11, console 0.6.0,
CLI 0.1.11, node kernel 5.14; raw output
`.omp/reports/m21/probe-0111/`). Baseline global settings: revision 8,
`agent_policy_proposals_enabled=true`, `proposal_approval_mode=manual`
(the #283 `spike283c` sandbox and its two pending chunks no longer
existed — the cluster had been restarted; use revision 8 as the base).

- **The console service principal may write a gateway-global setting.**
  A throwaway SDK script inside the console pod, using the pod's own
  credential (mTLS + OIDC), read both keys through
  `client.raw.getGatewayConfig({})` and wrote
  `agent_policy_proposals_enabled` with `client.raw.updateConfig` —
  **authorized, no 403**. `client.sandbox.raw` exposes the same pair but
  the probe pinned **`client.raw`**. Drifting only
  `agent_policy_proposals_enabled` (never `auto`, never
  `proposal_approval_mode`) moved `settingsRevision` 8 → 9 → 10 and
  restored `true`; the approval mode stayed `manual`.
- **`SettingValue` write shape (nested oneof — the spec's snippet was
  wrong).** `UpdateConfigRequest.settingValue` is a `SettingValue`
  message whose `value` is the oneof, so the accepted call is
  `settingValue: { value: { case: 'boolValue', value: true } }`;
  `settingValue: { case, value }` is rejected
  `[invalid_argument] setting_value.value is required`. Reads return the
  same nesting (`{ value: { case: 'boolValue'|'stringValue', value } }`),
  `boolValue: true` and `stringValue: "manual"` for the two keys, and
  `settingsRevision` as a decimal string.
- **A console-created sandbox reaches `policy.local`.** In an agent
  created and started through the console API (ccbox,
  `agent-855c62e83f734`), `GET http://policy.local/v1/policy/current`
  → **200**. This is the fact #283's bare sandbox could not supply.
- **A plain proposal lands as a pending chunk.** `POST
  http://policy.local/v1/proposals` with `intent_summary` + one
  `addRule` endpoint `example.com:443` → **202**,
  `accepted_chunks: 1`, chunk `47c846e7…` listed `pending` with the
  intent as `Rationale`, L4 (no HTTP method/path filter), confidence
  75%, prover "no new findings"; `manual` holds it.
- **Transport refusals hold.** The same body with `protocol:"tcp"` → 400
  "agent-authored proposals cannot request protocol tcp"; with
  `tls:"skip"` → 400 "…cannot request tls: skip"; the pending list is
  unchanged.
- **Denial drafts are real and held.** In #283's re-probe
  (2026-12-02) two out-of-policy hosts produced two pending L4
  plain host:port chunks with `enforcement: UNSPECIFIED`;
  `proposal_approval_mode=manual` held them (the #249 exception;
  ADR-012 § Amendment 2026-12-02).
- **The guide files are absent in every mode.** With
  `agent_policy_proposals_enabled=true` already set, `/etc/openshell`
  and `/AGENTS.md` do not exist; a timed `false → true` toggle
  (rev 7 → 8) logs `Failed to install sandbox agent skill on toggle-on`
  and still leaves them absent. The M21 W0.5 console-created sandbox
  shows the same absence.
- **Cause is upstream and unchanged.** `install_static_skills()` runs
  only on the toggle and writes the supervisor process's own `/etc`
  (`crates/openshell-supervisor/src/config_runtime.rs:1606`); the Pod
  is `readOnlyRootFilesystem=true` and distroless — upstream
  ai-openshell/openshell#3698 is closed `not_planned`. Evidence:
  the S17 re-probe evidence (`03-files`,
  `18-files-after-second-toggle`, `19-supervisor-toggle`,
  `SUMMARY.md`) and `docs/project/spikes/S17-policy-advisor-0.1.10.md`.
- **Scope consequence.** #112 ships the enablement and the manual-only
  guarantee without a guide-presence row (Decision 2026-12-03 (b));
  #335 records the limitation (ADR-012 § Amendment 2026-12-03; the
  `deployment.md` known-limit note). A console-delivered guide would
  need its own issue with a feasibility checkpoint.

## OpenShell 0.1.10 (upgraded 2026-11-28, #265)

The stack moved from 0.1.5 to 0.1.10 in one step. This section is the fact
base #249, #112, #144, #145 and #113 cite instead of re-reading five
release pages; the current-state versions live in
`docs/architecture/deployment.md`. Upstream facts below were read at
v0.1.10 on 2026-11-28 (source hashes, the pulled chart, the public SDK
tarball); anything the source cannot settle is marked as a probe.

- **Chart and pin.** `oci://quay.io/ai-openshell/charts/openshell`,
  `Chart.yaml` `name: openshell`, `version`/`appVersion` 0.1.10; `helm
  pull` writes `openshell-0.1.10.tgz` (the old chart wrote
  `helm-chart-0.1.5.tgz`). The dev-install pin is the **tgz bytes'**
  sha256 `a9adf388da75b1f4fe85b70efe4b31411cf9026f4228a2999c98d3c894fc5625`
  — identical on two independent pulls — never the OCI `Digest:` line
  (`sha256:b6f9327a…1fa5f`). The release name stays `openshell`, and the
  chart's default `nameOverride: "openshell"` still renders
  `openshell-config`.
- **Render gate (offline, 2026-11-28).** `helm lint` and `helm template`
  pass for both `_write_gateway_values` outputs and for the keycloak
  recipe's escaped `gatewayConfig.openshell\.gateway\.oidc.*` `--set`
  form (it renders identically to the values-file form). Rendered images
  are `quay.io/ai-openshell/gateway:0.1.10` and
  `quay.io/ai-openshell/supervisor:0.1.10`. The sandbox runtime image is
  **not rendered** under default values: the chart emits
  `sandbox_runtime_image` only when its override is enabled
  (`sandboxRuntime.image`'s repository/tag/digest or `global.image.tag`
  differs from the built-in `quay.io/ai-openshell/sandbox` default), and
  our values set none, so the gateway's built-in default
  (`quay.io/ai-openshell/sandbox:<appVersion>`, i.e. 0.1.10) applies —
  while `default_image` is the unrelated standalone sandbox knob and
  stays `nvcr.io/nvidia/base/ubuntu:24.04` in the render. The effective
  sandbox runtime image is a checkpoint-1 observation, not a render
  fact.
  `agentSandbox.preflight.enabled` defaults `true` and is disabled only
  for offline rendering/linting. Kubernetes 1.33 is upstream's minimum
  tested version — `Chart.yaml` has no `kubeVersion`, so the chart does
  not enforce it — and the dev cluster was observed at 1.34.9 on
  2026-11-28. `pnpm dedupe --check` no longer needs a GitHub Packages
  token: no private-registry package remains (#265 supersedes the #75
  401 note below).
- **Create spec / inline create** — the fields and enums the console
  sends (inline spec, `requestId`, labels, `environment`, mounts,
  providers, restart policy, image) saw no removals in 0.1.6–0.1.10, and
  the Kubernetes driver is still the only create path
  (`gateway/client.ts` create block, `agents/runtime.ts`,
  `driver-config.ts:44,64`). Verdict: no action.
- **Filesystem policy** — 0.1.8 fails a launch (and a best-effort
  policy) whose path resolves through a symlink inside the writable
  workspace. Our paths are `/sandbox` (the workspace root) and
  `/sandbox/shared/<name>` (a mount point nested under the writable
  tree — the only at-risk one: `policy/filesystem.ts:75-77`,
  `driver-config.ts:44,64`). `crates/openshell-core/src/driver_mounts.rs`
  is byte-identical at v0.1.5 and v0.1.10 (sha256
  `83d3bf1f64524658a0ddfb6a3af6134523b880306997b5729cd08d39682d10bb`,
  17,426 B at both tags), so the reserved-`/sandbox` rejection is
  unchanged: invariant 2 keeps `/sandbox` read-write plus the nested
  shared mount, never a mount at `/sandbox` itself. Verdict: no action
  for `/sandbox`; a launch with a registered shared volume is a
  checkpoint-1 invariant check.
- **Providers / credential placement** — 0.1.8 resolves a static
  credential without placement metadata only in `Authorization` and uses
  `auth_style` to select the placement; editing a reference YAML alone
  no longer updates the gateway catalog, so the action is a re-import
  (`./install.sh profiles`) before attach/refresh
  (`infra/openshell/profiles/*.yaml`, `credentials/profiles.ts:53-86`,
  `ops.sh:48-50`). Verdict: docs (`providers.md`) plus the checkpoint-1
  attach/refresh leg.
- **Draft chunks / approve / reject** — the draft shape and its RPC
  fields are **unchanged** 0.1.5 → 0.1.10: `ApproveDraftChunkRequest`,
  `RejectDraftChunkRequest`, `GetDraftPolicyRequest`/`Response`,
  `DraftPolicyChunk`, `DraftPolicyUpdate`, `NetworkEndpoint`,
  `NetworkRule` and `NetworkPolicyRule` are byte-identical in the two
  d.ts, and `UNSPECIFIED` enforcement still means log-and-allow.
  Whether an approved plain `host:port` L4 rule actually blocks is the
  #249 gate and is not derivable from source (`gateway/client.ts:1561,
  1626,1679`, `agents/network-requests.ts:290-307`). The advisor's
  in-sandbox surface (`policy.local` + the guide) would exist only when
  the gateway setting is enabled; checkpoint 1 found it absent even with
  the global settings on (#283, below), so no draft chunk of either
  origin is produced on 0.1.10. Verdict: unavailable on 0.1.10 — #112
  and #249 stay open against #283.
- **The advisor surface is still absent on 0.1.10, even enabled (#283,
  2026-11-28, gateway 0.1.10, cluster `98hl9` ns `aj-dev`).** With the
  global settings on (`agent_policy_proposals_enabled=true`,
  `proposal_approval_mode=manual`, rev 2) and the gateway restarted, a
  sandbox created afterwards still has no `/etc/openshell`; its
  `policy.local` refuses connections and a denied egress attempt
  produces no draft chunk. This is the decisive 0.1.10 fact behind the
  checkpoint: neither the advisor path nor the denial aggregator
  produces a reviewable chunk, so #112 cannot be built or accepted and
  #249's premise is unreproducible. Filed as #283; both issues stay
  open until one live gate shows a chunk.
- **0.1.10 cannot serve the advisor surface, and sandbox egress itself is
  broken on kernel 5.14 (#283 spike, 2026-11-29, gateway/supervisor/sandbox
  0.1.10 on `aj-dev`, node `5.14.0-570.154.1.el9_6`; full record
  [`S17`](spikes/S17-policy-advisor-0.1.10.md)).** Three verified facts,
  none of them a configuration problem:
  (a) **No chart key exists** — `helm show values` 0.1.10 has no
  advisor/proposal key, and settings have no config-file seed
  (`settings.rs` registry, DB-scoped only); the only switch is
  `agent_policy_proposals_enabled`.
  (b) **The guide can never reach a workload on Kubernetes.** It is
  installed only on a false→true settings transition
  (`config_runtime.rs:1578-1605`), into the calling process's root — and
  the supervisor now runs in its own pod with
  `readOnlyRootFilesystem: true` (`sandbox_runtime.rs:591`). A sandbox
  created with the setting already on never enters the path; a live
  toggle logs `Failed to install sandbox agent skill on toggle-on
  error=Read-only file system (os error 30)`. Upstream #3698 describes
  both modes and was closed `not_planned` by the stale bot — unfixed in
  0.1.10. Do not build #112 on this.
  (c) **Every mediated `connect()` in a 0.1.10 sandbox fails with `EIO`
  on this kernel.** The workload container's network broker panics
  (`rustix-1.1.6 …/auxv.rs:269 called Result::unwrap() on an Err value:
  ()`, `syscall=42`) and answers the notification with `EIO`; the
  connection never reaches the supervisor, so there is no `NET:*` event,
  no denial, no draft chunk, and `policy.local` (synthetic `198.18.0.1`)
  is as unreachable as an allowed `example.com:443`. The panic is
  rustix's auxv init: `PR_GET_AUXV` needs Linux ≥ 6.4 and the
  `/proc/self/auxv` fallback fails in the confined runtime (the failure
  itself is inferred; the per-connect panic is observed). 0.1.5 on the
  same node served egress and drafts (S11), so this is an RFC-0012
  isolation-backend regression; upstream work is open (#5231 connect
  identity off the broker thread, #5179 robustness). **Any sandbox live
  leg that needs network (M19-b harnesses, #268 egress rows) is gated on
  an upstream fix or a ≥ 6.4 node kernel** — the M19-a four legs passed
  without egress, which is why this surfaced only at #283.
  Pinpointed 2026-11-29: the panic starts in 0.1.10's identity resolver —
  `start_time_ms` calls `rustix::param::clock_ticks_per_second()`
  (`crates/openshell-binary-identity/src/lib.rs`, added by upstream
  c944adf5 / #5251; absent in 0.1.5–0.1.9) on the broker thread, and
  rustix's `init_auxv` panics when `PR_GET_AUXV` (≥ 6.4) is missing and
  `/proc/self/auxv` cannot be opened. #5231 moves identity work off the
  broker thread but keeps the call, and `v0.1.11-pre.2` carries identical
  broker and identity code — neither is the fix. A scratch probe of
  0.1.11-pre.2 on the same 5.14 node failed identically (same
  `auxv.rs:269` panic, `EIO` on an allowed host and on `policy.local`,
  no `/etc/openshell`, no draft chunk). Filed upstream 2026-11-29 as
  ai-openshell/openshell#6069.
- **Mutation replay / admission** — 0.1.9 adds
  `mutation_admission_limit_per_caller` (range 1 … 1 000 000) and
  `mutation_replay_window_seconds` as `[openshell.gateway]` keys. The
  upstream-documented defaults (`1000` / `86400`), the scope (per caller
  across replicas sharing the database) and the `gatewayConfig`
  **nested-map** form (a dotted scalar fails the chart with "must be a
  map") are recorded in `deployment.md` § Gateway admission limit; the
  live values are an operator read-back, not a repo fact — checkpoint 1
  recorded no settings read. The bump-once retry keys off the gateway's
  rejection **message text** (`isReplayBumpTrigger`: `no longer
  replayable` / `already used with a different payload`,
  `gateway/client.ts:493-501`), which the 0.1.10 SDK cannot prove;
  checkpoint 1 did not replay a poisoned id, so that probe stays open
  (a reworded message would wedge the agent at 409 `agent_busy` with no
  unstick). Never treat the defaults above as verified live: #145 has
  landed — dev-install sets `10_000` in the nested-map form and an
  offline test pins it — but the never-expiring unresolved rows are
  unchanged. Verdict: deploy row (read-back), not a source change.
- **Stop / start / suspend / resume** — suspend/resume arrived in 0.1.6,
  and 0.1.10 fixes a restart/`Error` race while a sandbox is starting;
  the console has no suspend/resume operation and still uses stop/start
  only (`gateway/client.ts:1937,1991`, `agents/runtime.ts`). The raw
  `SandboxPhase` enum gained `SUSPENDING = 11` / `SUSPENDED = 12` and
  `SandboxPhaseName` gained `'suspending' | 'suspended'`
  (`openshell_pb.d.ts:9338,9345`, `client.d.ts:15`), so the facade's
  total `PHASE_NAME_BY_CODE` map gained both entries (a type-system
  requirement), and the runtime gained explicit arms for a sandbox
  suspended out of band (#265 round 1): `suspending` projects like
  `stopping` and makes `start` answer 409 `agent_busy`; `suspended`
  projects like `stopped` and `start` calls `StartSandbox`, which
  discards the frozen memory state (the SDK states the choice
  explicitly: "ResumeSandbox restores it; StartSandbox discards it").
  Verdict: code.
- **Exec / `/term`** — the raw `execInteractive`/`execStream` signatures
  and the exec message declarations (`ExecSandboxInput`,
  `TcpForwardFrame`) are unchanged in the 0.1.10 d.ts (spec-time audit),
  while 0.1.10 changed the proxy-error behavior (a 502 before any
  response). The exit-status / interactive-control contract is proven by
  the checkpoint-1 `/term` leg (`gateway/client.ts:1754,1809`,
  `term/term.ts:153,700`, ADR-004). Verdict: no action on the d.ts; live
  `/term` leg at checkpoint 1.
- **Auth / OIDC / CLI** — the gateway refuses to start without
  OIDC/mTLS/JWT (0.1.6+), and 0.1.9 stops setting a process-wide
  `SSL_CERT_FILE` for a private OIDC CA. Dev-install stays OIDC + mTLS
  with a public issuer (`cluster.sh:243-283`,
  `keycloak-configuration.md:289-303`), and the CLI uses the
  `openshell-client-tls` trust anchor with the device-code flow and no
  `--gateway-insecure` (`providers.md` § 2; #156 proved the flag
  unnecessary on 0.1.5). The device-grant token is gateway-session
  state: it stops authenticating when the gateway restarts (observed at
  checkpoint 1 after the 0.1.10 rollout — `status` unauthenticated), so
  re-run the same `openshell gateway login`; never add `--gateway-insecure`
  to work around it. Verdict: docs plus the checkpoint-1 CLI leg (passed).
- **Kubernetes routing / service URLs** —
  `gatewayConfig."openshell.gateway".enable_gateway_service_routing`
  defaults `false` in the 0.1.10 Kubernetes chart (rendered `false` with
  both values files), and app URLs move to the supervisor `base_url`
  origin. The facade carries `serviceUrls` but nothing consumes it
  (`gateway/client.ts:281,616,1887`) and `/term` is the gRPC exec
  stream, so the console is unaffected. #113 owns exposure. Verdict: no
  action.
- **Network policy** — 0.1.9: a wildcard endpoint alone no longer allows
  private IP literals; 0.1.8 maps IPv4-mapped IPv6 to IPv4. The composer
  emits exact hosts only — it rejects `*.` and all-digit/dot input
  (`policy/network.ts:9-13,172-174`,
  `packages/shared/src/agent-config.ts:24`) — so composed rules keep
  working; `allowedIps` on a draft chunk is the #249 probe. Verdict:
  probe required — checkpoint 1.
- **OCSF / audit / metrics** — 0.1.7 emits OCSF 1.8 only; 0.1.9 changed
  audit denial classes and added the dedicated metrics listener
  (`metrics.enabled: true` in the 0.1.10 values; `service.metricsPort`
  still defaults 9090). The console parses no OCSF and scrapes no
  gateway metrics, so historical OCSF quotes stay dated and no live
  proof may rely on them. Verdict: not consumed.
- **SDK d.ts / `/raw`** — public `@ai-openshell/sdk@0.1.10` on npmjs,
  exports `.` and `./raw`; `SdkError`/`fromConnect`, `clientCredentials`,
  `OpenShellClient`, the raw enums and `DeletionOutcome` (still exactly
  `UNSPECIFIED|COMPLETED|ACCEPTED|ALREADY_ABSENT`) all exist;
  `allow_uninspected_credentials` is still field 25
  (`sandbox_pb.d.ts:511`), and the error format is still
  `[code] <gateway message>` (`dist/errors.js:21,68` —
  `` super(`[${code}] …`) `` and `new SdkError('rpc', ce.rawMessage, …)`,
  the anchors `deployment.md` cites). `PHASE_NAMES` is still not
  re-exported from `index` (`client.js:68-81`), so the facade replicates
  it. Facade changes: the import specifiers and the two phase entries;
  the runtime gained the matching status/start arms (see the
  stop/start/suspend row). Verdict: code.
- **Chart / values / images / K8s floor** — see the header bullets:
  rename + Quay registry, `openshell-config` naming, preflight default,
  the metrics keys, Kubernetes ≥ 1.33, the routing default, and the
  render gate proving every values key this repo sets still renders.
  Verdict: code (the pins) plus docs.
- **Draft-rule builder (#249 premise)** —
  `crates/openshell-sandbox/src/mechanistic_mapper.rs` is byte-identical
  at v0.1.5 and v0.1.10 (sha256
  `4db8aef67f229565b7f0c381cc1e7b48b7c1787301ca940eeb89e4cd3785a0ca`,
  28,255 B at both tags), and
  `crates/openshell-supervisor-network/src/policy_local.rs` exists at
  both tags (87,843 B → 91,786 B). The upgrade alone does not change the
  builder, so it does not fix #249. Verdict: no action.

## OpenShell 0.1.5 (upgraded 2026-10-22, #109 — historical, superseded by 0.1.10)

Verified on the dev cluster (gateway 0.1.5, SDK 0.1.5 via the console
facade, run inside the backend pod):

- **Sandbox metadata labels still pass.** The raw `createSandbox`
  top-level `labels` (our `agents-jukebox.io/launch` key) are accepted
  with no `allowed_pod_labels` setting; the 0.1.5 rejection applies to
  pod labels/annotations on the *template* (`SandboxTemplate.labels` /
  `.annotations`), which the console never sets. *Superseded by #83
  (2026-10-26): the console no longer sends the `launch` label; agent
  sandboxes carry `agents-jukebox.io/kind` and `agents-jukebox.io/agent`
  only.*
- **Create → exec → stop → start → exec → delete** works on a labeled
  launch sandbox: ready ~9 s after create, `stopped` right after stop,
  ready ~6 s after start, exec exit 0 both times, uid = the namespace
  range's first uid, the repo dir mounted.
- **`helm upgrade` 0.1.3 → 0.1.5 with `--reuse-values`** kept the
  certgen secrets, OIDC mode and the existing sandboxes (a long-
  suspended one is listed `stopped`).
- **CLI 0.1.5: `openshell status`, not `gateway status`** (no such
  subcommand). It reports `Status: Connected` and `Version`; the **trust
  anchor** is the gateway's `openshell-client-tls` Secret (`ca.crt`,
  `tls.crt`, `tls.key`) written into
  `~/.config/openshell/gateways/<name>/mtls/`, and the server
  certificate carries the `127.0.0.1`/`::1` IP SANs — so a port-forward
  (`kubectl -n <ns> port-forward svc/openshell 18080:8080`) plus
  `OPENSHELL_NO_BROWSER=1 openshell gateway add https://127.0.0.1:18080
  --oidc-issuer … --oidc-client-id agents-jukebox-console
  --oidc-audience agents-jukebox-gateway` verifies with **no**
  `--gateway-insecure`. *(Amended 2026-11-26, #156: this bullet used to
  blame a missing `127.0.0.1` SAN and conclude `status
  --gateway-insecure` was needed; the real cause was the missing CA
  trust anchor, and the insecure flag is never required.)* `gateway login` without
  `OPENSHELL_NO_BROWSER=1` opens a browser with a `127.0.0.1` callback,
  which the `agents-jukebox-console` client rejects (hit again by the
  user on 2026-10-23, re-logging in to recreate a provider). Always log
  in with the device-code flow: `OPENSHELL_NO_BROWSER=1 openshell
  gateway login`.
- **Operator CLI trust, verified live (#156, 2026-11-26, `aj-dev`,
  gateway 0.1.5).** With the `openshell-client-tls` Secret's
  `ca.crt`/`tls.crt`/`tls.key` in
  `~/.config/openshell/gateways/<name>/mtls/` and the public device-code
  login as `console-user`, the plain CLI reads work through a
  `kubectl port-forward` with **no** TLS override: `status` reports
  connected / authenticated (OIDC, version 0.1.5), `whoami` reports the
  signed-in identity, the runbook's paged `sandbox list` projection
  returns `{next_page_token, sandboxes[]}` (2 rows, workspace `default`)
  and `sandbox get <name>` returns the labeled row (`kind: agent`).
  Removing `mtls/` makes the same `sandbox list` fail with
  `invalid peer certificate: UnknownIssuer` — the pass comes from that
  CA. No `--gateway-insecure`, no `--gateway-endpoint`, no
  client-credentials secret.
- **`requestId` must be a hyphenated non-zero UUID** — anything else is
  `INVALID_ARGUMENT` (`request_id must be a nonzero hyphenated UUID`).
- **Sandbox `name` is capped at 19 characters (#79 verification,
  2026-10-23).** `SdkError [invalid_config] name exceeds maximum length
  (42 > 19)` when creating with `name: agent-<uuid>` (42 chars) — the
  gateway's own routable-name cap (`MAX_ROUTABLE_NAME_LEN`,
  `crates/openshell-server/src/grpc/mod.rs:149`), enforced on both the
  inline and template create paths. The PVC claim name (also
  `agent-<uuid>`, a DNS-1123 subdomain, 253-char limit) is unaffected
  and stays as-is. The live run used `v79a-<short-id>` /
  `v79b-<short-id>` as a workaround. **Resolved in 8.4 (#80):** the
  `sandbox_name` generated DB column derives `agent-<13 hex>` (19 chars
  exactly) from the agent id (`agentSandboxName`,
  `packages/shared/src/agents.ts`); live-verified against a real
  gateway (`verify-80-r1.md` rev 22, `verify-80-r3.md` rev 23,
  `cluster-7cvpm`, 2026-10-23): created agents got `sandboxName`
  `agent-82ebb396a8754` and `agent-599fa72b84ba4`, both 19 chars,
  matching `^agent-[0-9a-f]{13}$`, accepted by the gateway with no
  length error.
- **Agent-volume denial matrix, verified live (#79, 2026-10-23,
  cluster-7cvpm, cephfs Immediate RWX, `restricted-v2`).** Inline create
  with `composeAgentDriverConfig` + `composeAgentPolicy` and
  `environment.HOME=/sandbox/home`:
  - uid/gid = the SCC range uid (`1000790000` here), single group; pod
    `fsGroup` = the same uid, `fsGroupChangePolicy: OnRootMismatch`,
    `supplementalGroupsPolicy: Strict`.
  - PVC mount roots (`/sandbox/home`, `/sandbox/shared/<name>`):
    `0:<fsGroup> 2775` (root-owned, setgid fsGroup, group read-write) —
    **the sandbox uid writes the PVC root** with no init container doing
    a chown (the workspace init container is skipped once any mount
    sits under `/sandbox`, so this relies entirely on kubelet's
    `fsGroup` on CephFS, same as the S4 `/sandbox/repos` finding).
    `/sandbox` itself stays `0:0 755` (the image dir, ephemeral).
  - `HOME=/sandbox/home` confirmed from spec `environment.HOME`; cwd
    stays `/sandbox`.
  - `/proc/mounts` shows exactly the caller's own PVCs; nothing of
    another agent's volume; no `workspace` volume mounted.
  - Denied: `ls /`, `touch /etc/x`, `touch /usr/x`, reading the SA
    token file (absent from the sandbox). Allowed: `/etc/os-release`.
  - Persists across stop/start and delete/recreate; two agents' private
    volumes are isolated from each other; a shared PVC is read-write for
    both, both directions.
  - `deleteData=false` orphan (`agents-jukebox.io/orphaned=true`,
    `openshell.ai/sandbox-attachable` removed) is unattachable: creating
    against the orphaned claim fails
    `failed_precondition: external resource not admitted by required
    labels`.
- **`/sandbox` root stays non-writable for the sandbox uid even though
  the policy's `read_write` list covers it (#80 live run, 2026-10-23,
  `verify-80-r1.md` §5 step 4).** `touch /sandbox/x` → `Permission
  denied`; only the mount points under it (`/sandbox/home`,
  `/sandbox/shared/<name>`, both `0:<fsGroup> 2775`) are writable. A
  Landlock grant can only extend what the filesystem's own Unix
  permissions already allow, and `/sandbox` itself is `0:0 755` (the
  #79 finding above) — the policy's reach does not open the bare
  directory. See `docs/architecture/overview.md`.
- **Sandbox CR Kubernetes labels carry only `openshell.ai/*` keys (#80
  live run, 2026-10-23, `verify-80-r1.md` §5 step 3).** The
  `agents-jukebox.io/agent=<id>` / `agents-jukebox.io/kind=agent`
  labels sent in the create request's `labels` field are **not**
  mirrored onto the Sandbox CR's own `metadata.labels` (confirmed via
  `kubectl get -o yaml`) — only gateway-internal `openshell.ai/*` keys
  show up there. Despite that, the gateway's own `listSandboxes`
  label-selector filtering on these labels still works: `GET
  /api/agents` correctly projected `status: "running"` for the agent via
  `listSandboxes({labelSelector: 'agents-jukebox.io/kind=agent'})`, so
  the gateway tracks "user labels" internally for its own list
  filtering without writing them onto the CR object. Not a defect in
  #80's code; it means a reader using `kubectl` alone to spot-check
  agent sandboxes will not see these labels on the CR.
- **After 8.7 an agent sandbox carries only the `agents-jukebox.io/kind`
  and `agents-jukebox.io/agent` gateway labels (#83 live run,
  2026-10-26, console rev 29, `verify-83-r1.md` C13).** The gateway's
  `listSandboxes()` run from the console pod showed exactly those two
  labels on a freshly created agent sandbox; no launch, clone or worker
  key. A namespace-wide query for a Kubernetes label matching
  `agents-jukebox.io/(launch|clone|worker)` found none. The two legacy
  sandboxes created before 8.7 still carry their gateway-side
  `agents-jukebox.io/launch` label.
- **`/term/<non-agent-path>` is rejected with 401 before the handshake,
  even with a valid agent ticket (#83 live run, 2026-10-26, console rev
  29, `verify-83-r1.md` C7).** Raw WebSocket upgrades to `/term/sb-1`
  got 401 anonymously, with an admin cookie and no ticket, and with an
  admin cookie and a bogus ticket. A freshly minted, valid agent ticket
  used on `/term/sb-1` and on `/term/ccbox-hello-world2` (a legacy
  sandbox name) also got 401; the console rejected the upgrade, nothing
  reached the sandbox. The retired routes (`GET /api/repos`,
  `GET /api/sandboxes`, `GET /api/sandboxes/sb-1`,
  `POST /api/sandboxes/launch`, `POST /api/term/ticket`) answer 404 to an
  admin session, while anonymous calls to `/api/sandboxes` and
  `/api/repos` get 401 first.
- **Postgres 16 accepts a `GENERATED ALWAYS ... STORED` column whose
  expression casts a UUID with `id::text` (#80, migration
  `005-agent-sandbox-name.sql`, confirmed both in CI's
  `db-migrate.integration.test.ts` and live on the dev cluster
  (2026-10-23 pod log: "migrations up to date (1 applied, 5 known)").**
  No PG version restriction applies to casting the generated column's own
  table's `id` inside its own generation expression.
- **Owner and a shared principal attach to the same tmux session over
  two independent WebSocket connections (#81, live, 2026-10-23,
  `verify-81-r1.md` §5 and `verify-81-r2.md` §2).** A marker typed
  (without Enter) into the pane by one connection appeared verbatim in
  the other connection's buffer, confirmed via both a raw WS client and
  the browser; re-run clean on a second image/digest in round 2 with a
  fresh marker (`R2-MARKER-CLEAN2`). Confirms the session name is
  derived from the agent's stored `sandbox_name`, not the connecting
  principal (ADR-004 amendment).
- **omp started with cwd = `$HOME` silently moves itself to `/tmp`
  unless given `--allow-home` (#81 round 3, live, 2026-10-26,
  `fix-81-r3.md`).** The round-1/2 claim that the harness runs in the
  agent home rested only on `echo $HOME` (the spec's `environment.HOME`,
  which says nothing about cwd) and was wrong in effect: omp's status
  line showed `/tmp`. Probed on a real agent sandbox created through the
  gateway with the exact `agentBootstrapRecipe` argv, exec'd as uid
  1000790000: `tmux -L <sock> display -p '#{pane_current_path}'` →
  `/sandbox/home` (tmux `-c` and `bash -lc` are fine, no profile script
  `cd`s); the same session's omp status line → `🗑 /tmp`, title `π >
  tmp`. Isolating runs, each `tmux new-session -d -c <dir> -- bash -lc
  'omp'`: `-c /sandbox/home/proj` → status `📁 ~/proj`, pane path
  `/sandbox/home/proj`; `-c /sandbox/home` → `/tmp`; `-c /sandbox/home`
  with `omp --allow-home` → title `π > home`, pane path `/sandbox/home`.
  `omp --help`: "`--allow-home` Allow starting in ~ without auto-switching
  to a temp dir". The omp shim in `term/bootstrap.ts` now always passes
  `--allow-home` (a no-op for repo sandboxes, whose cwd is the repo dir,
  not `$HOME`). tmux `pane_current_path` shows the wrapper bash's cwd,
  not omp's, so it is no evidence for omp's cwd.
  **Fix observed through the real bootstrap** (console rev 28, image
  `feat-m8-81-agent-terminal-8d967bc`, agent created and attached over
  `/term/<agentId>`, `verify-81-r3.md`): omp status line `📁 ~`, tmux
  title `π > home`; `readlink /proc/<omp pid>/cwd` → `/sandbox/home`
  (readable when exec'd with `kubectl exec` as the sandbox uid; the
  earlier gateway-exec probe got "Permission denied"); `ps` shows `omp
  --allow-home --model …`; `!pwd > cwd-probe.txt` typed at omp's prompt
  created the file in `/sandbox/home`, not `/tmp`. After `/quit` the
  login shell's `pwd` is `/sandbox/home` and `type omp` shows the
  `--allow-home` function. Re-attach with a fresh ticket reached the same
  tmux session. Other harnesses: opencode (ocbox) observed in
  `/sandbox/home` (footer, `/proc` cwd, probe file). The qwen, codex and
  claude first-run state is recorded below (#153 — all three now proved,
  claude live on 2026-11-23).
  **New-window gap reproduced (#154, live, 2026-10-26, `repro-154.md`).**
  Console rev 31 (`d628ae8`): in a window opened with `C-b c` over
  `/term/<agentId>`, `type omp` resolved to the binary, not the shim
  function. The hand-started omp's `/proc/<pid>/cmdline` had neither
  `--allow-home` nor `--model`, and `readlink /proc/<pid>/cwd` → `/tmp`.
  The first window's omp stayed in `/sandbox/home` with both flags, and
  `tmux list-panes -a` agreed (window 1 `omp` at `/tmp`). Fix: the
  bootstrap sets the tmux server's `default-command` (ADR-004, #154
  amendment).
  **Post-fix rev 32 verified live (#154, 2026-10-26,
  `verify-154-live-r1.md`; distinct from the pre-fix rev 31 above).**
  On the retained ompbox test agent after Stop/Start, the new server's
  `default-command` equalled the bootstrap's fixed literal (compared in
  memory, not printed). A real `C-b c` sent over `/term/<agentId>`
  opened window 1 at `/sandbox/home`, where `type -t omp` returned
  `function`. A hand-started omp there had `--allow-home` and `--model`,
  its model argument and all following argv equalled the original
  window's omp, and both `readlink /proc/<pid>/cwd` were `/sandbox/home`.
  Windows 0 and 1 survived a detach and a fresh-ticket reattach. Only
  ompbox's `C-b c` window was exercised; `C-b %` panes rest on the
  real-tmux unit test, other harnesses on #153.
  **First-run #153 probe (console rev 32, 2026-10-27, three new
  private-volume agents started one at a time; the measured first-run
  state, not a #153 pass).** The bar is the harness's own
  `readlink /proc/<pid>/cwd` plus a file created by a *relative* command
  typed in the harness's local-shell mode, both read as the sandbox uid
  over `kubectl exec`.
  - *qwen (qcbox `0.25.3-1`): PASS.* The Node `MainThread` (child of the
    pane shell) carried `--auth-type`/`openai` and had cwd
    `/sandbox/home` before and after; a relative `pwd -P > <file>` sent
    from qwen's standalone `!` shell mode created `<file>` in
    `/sandbox/home` containing `/sandbox/home`. A first one-shot `!`
    attempt left no file (cause unknown); Escape, then a standalone `!`,
    worked.
  - *codex (cxbox `0.163.0-1`): cwd only, file UNPROVED.* The native
    engine (pane shell → Node launcher → native engine; the launcher's
    cwd is not the engine's) had cwd `/sandbox/home` in the initial pod,
    after a shimmed relaunch in the same pod and in the replacement pod
    after Stop/Start (PID 222 recurring there is PID reuse). Every
    `!pwd -P > <file>` attempt left no file in `/sandbox/home` or
    `/tmp`; the installed `/help` did not confirm `!` support and no
    denial or other cause was observed. A real cwd is not file
    provenance.
  - *claude (ccbox `2.1.303-1`): PASS on 2026-11-23; the 2026-10-27
    exit-1 observation stays as history.* On console
    `milestone-m13-reliability-e648248@sha256:95a15c35…`, `smoke-ccbox`
    reached Claude Code v2.1.303's own prompt through `/term` (the
    first-launch "trust this folder" screen accepted; no exit-1 footer,
    no `ECONNREFUSED`). The correlated live process (pane shell pid 536
    → `claude` pid 594, `/proc/594/exe` → `/usr/local/bin/claude`) had
    `readlink /proc/594/cwd` → `/sandbox/home`. A relative
    `! pwd -P > cwd-probe-153-claude-20261123.txt` sent from Claude's own
    bash mode created the file at
    `/sandbox/home/cwd-probe-153-claude-20261123.txt` containing
    `/sandbox/home`; a filesystem-wide `find` found no other copy (read
    as the sandbox uid via `kubectl exec`). No cwd departure was
    observed, so no shim was added. (Same run: the model turn still
    400s — the #227 `role:"system"` rejection — which does not affect
    the local-shell probe.)
  No workaround was applied (no shim, model, permission or sandbox-mode
  change); #124 and #125 are untouched.

  **Corrected #153 probe (rev 32, 2026-10-27):** Codex's native cwd and
  relative file passed after entering `Shell mode` with standalone `!`
  then separate command/Enter frames. Claude's fresh original bootstrap
  reported `ECONNREFUSED`, exited 1, and still lacks PID/file proof.
  That block was retired on 2026-11-23: the M13 image reaches the prompt
  and the claude bullet above now has process and file proof.

- **Normal detach logs as an error (#122 baseline, console rev 32,
  2026-10-27, bounded to the three #153 agents' sandboxes).** Each of
  19 normal `/term` detaches (qwen 4, codex 12, claude 3) emitted the
  `term session done (socket closed)` message at level ERROR (50) with
  the error normalized to `canceled` and an 11-line stack, within
  67–111 ms of its own detach. `apps/backend/src/term/term.ts:748-755`
  logs a rejected `session.done` as an error even for an expected
  cancellation (as observed at rev 32; #105 later reclassified the
  bridge's own `canceled` to `debug` and latched the record to one). This
  is a baseline, not a fix and not an exhaustive log
  review; [#122](https://github.com/rh-aiservices-bu/agents-jukebox/issues/122)
  stays open.
- **A share revoked between ticket mint and WS upgrade is caught at
  upgrade, not just at mint (#81, live, 2026-10-23, `verify-81-r1.md`
  §5).** Shared user mints a valid ticket, owner revokes the share
  immediately after, shared user's upgrade attempt with that
  still-unexpired ticket gets a raw 404 `agent_not_found` — confirms the
  `/term` upgrade re-runs `decideAgentAccess` against the agent's
  current row (closing the #74 TOCTOU gap for the agent path, ADR-011
  amendment) instead of trusting the principal snapshot taken at mint.
- **Terminal cancellation logging (#122): measured host correction,
  2026-10-29; not yet deployed.** Pre-fix live evidence (2026-10-27,
  `verify-153-live-r1.md`) recorded all 19 normal detaches at ERROR 50,
  `canceled`, with stacks. At source `b2efde5`, the host's real backend,
  authenticated ticket route, WebSocket and Pino smoke passed with an
  in-memory IdP/gateway: info-level detaches emitted no cancellation/error
  record; debug emitted one code-only cancellation record without `err` or
  `stack`; unexpected cancellation retained ERROR plus 1011, and an `rpc`
  failure settling after actual socket close retained ERROR. The 46-case
  terminal suite passed too (`verify-122-host-after-r2.md`). This does **not**
  prove real SDK exec timing, Keycloak login, tmux survival or deployed
  logging; those still require a separately authorized live check.
- **Headless Chromium's `Network.emulateNetworkConditions({offline:
  true})` does not tear down an already-open WebSocket (#81, live,
  2026-10-23, `verify-81-r1.md` §6, `verify-81-r2.md` §4a).** No
  close/retry cycle was triggered this way, so the frontend's transient
  "reconnecting" banner could not be observed in round 1. Round 2 closed
  the gap non-destructively by installing a `window.WebSocket` function
  wrapper before navigation (a `Proxy`-based wrapper captured 0
  instances and was abandoned) to grab the Terminal component's own
  socket object, then calling `.close()` on it directly from the page —
  this produced the real close event and the banner rendered as
  designed, in both themes. Verification technique, not a product
  defect; useful for any future live check of this reconnect path.
- **`AgentPage`'s own status-gating wins the race against the Terminal's
  internal 4409 "not running" banner in every live path tried (#81,
  2026-10-23, `verify-81-r2.md` §4b).** `AgentPage` unmounts `<Terminal/>`
  in favor of a status-matched `EmptyState` as soon as its 5 s agent-store
  poll observes a non-`running` status — both via the UI's own Stop
  button (status flips straight to `Off` with no banner) and via an
  out-of-band stop from a separate session (the poll still caught up
  inside an 8 s rapid-poll window). The 4409-banner-with-manual-Reconnect
  fix is real and unit-tested (`Terminal.test.tsx` case 5) but is only
  reachable live in an edge case this harness could not safely reproduce
  (the status-poll request itself stalling while the WS proxy still
  delivers 4409) — not through a plain "stop while the tab is open."
- **A `*.` wildcard network rule never matches through the supervisor
  DNS-mapping path on 0.1.5 (S11 Q1 probes 4/5).** A `**.example.com`
  rule against the real apex/first-label host denies with
  `reason:transparent_tcp_policy_denied` (wildcard vs real apex); a
  non-real wildcard denies with `reason:policy_dns_upstream_no_data`
  (upstream DNS returned nothing — not a policy decision). The console
  composer therefore rejects any `*.` entry at compose time and emits
  only exact hostnames; the admin ceiling matcher handles `*.domain`
  patterns subdomain-only, apex excluded (stricter = the safe failure
  mode). Cross-reference `docs/project/spikes/S11-network-policy.md`.
- **A create that finds a workload Pod still owned by the previous
  Sandbox UID fails with `workload Pod <workspace>--<sandbox>--<service>
  is not controlled by the created Sandbox UID`**
  (`KubernetesDriverError::Precondition` in
  `wait_for_bootstrap_workload_pod`; source snapshot
  `.omp/reports/sb-r3-v0.1.5/openshell-driver-kubernetes-driver.rs:2240-2252`).
  Transient: the sandbox CR controller finishes the old teardown and
  reaps the Pod (observed live 2026-11-19: the Pod was gone within a
  minute and a plain start retry went 202 → `running`; #224). The
  console classifies it as 409 `agent_busy` and never deletes the Pod —
  the console Role holds no `pods delete`
  (`infra/helm/agents-jukebox/templates/console-role.yaml:8-31`).

From the 0.1.4 / 0.1.5 release notes, documented, not yet observed
here: restricted-PSS install with `pkiInitJob.securityContext`;
stop/start of a sandbox stuck in `Error` keeps its workspace; labeled
workspaces no longer `PermissionDenied` after a gateway start; PVC
mounts may not overlap driver paths; hostname rules bound to supervisor
DNS (S11); OCSF log file renamed `.jsonl`; the `internal.openshell.ai/`
annotation prefix always rejected; operator-only provider credential
retrieval; stable credential placeholders; gRPC reflection; TS SDK
`watchLogs` and `createdAtMs`.

## Agent presence / OSC 7501 (S16, 2026-11-06)

- **tmux `pipe-pane` taps OSC 7501 byte-for-byte on 3.7c** (image
  tmux), including frames tmux's renderer drops. The tap must be
  installed **inside the pane before the harness execs**
  (`tmux pipe-pane -o -t "$TMUX_PANE" …` from the wrapper;
  `$TMUX_PANE` is set for pane children) — a backend-installed tap
  after `new-session` misses the harness's startup emission window.
  The pipe command's `$TMUX_PANE` expands in the **tmux server's
  pipe-child shell, not the pane's** — on the gateway exec path that
  child has no `TMUX_PANE`, so a single-quoted cat path produced an
  empty pane id in the file name (#215, live-proven 2026-11-09:
  `…-<sb>-.tap` vs the collector's `…-<sb>-%0.tap`). Resolve the pane
  id at install time — double-quote the command so the wrapper shell
  (where `-t` proves `$TMUX_PANE` is set) expands it into the literal
  path the child then cats.
- **omp emits OSC 7501 probe-free**: `idle|working|done` per turn,
  `blocked:kind=permission|question` with a base64 `msg` (the exact
  approval/question text), `clear` on cancel; `app=omp`; root records
  only; transitions only (no heartbeat, long turns do not re-emit
  `working`); **`error` is never emitted** (tool/API failures end as
  `done` or revert to `idle`); **`done` survives harness exit**.
  Claude/codex (probe-first harnesses) were not exercised — their
  startup probe goes unanswered under tmux and they disable emission
  (upstream tmux #5713 closed without support).
- **omp's OSC 0 title carries a state glyph after the `π` prompt
  glyph**: `>` idle/done, a braille spinner working, `!` blocked;
  plain bash never sets a title (stays the pod name) — a clean
  manifest-rule signal.
- **ccbox (claude 2.1.303) is manifest-only, and its working title
  glyphs are `✻`/`✶`, not braille** (#216, recorded live 2026-11-11):
  claude paints `✶ <verb>…` while a turn runs and `✳ <last-prompt-word>`
  post-turn (tap: `[agent-01b0:claude*"✳ TAPTESTOK" 17:59 11-Nov-26`),
  while the herdr-ported `osc_title_working` only carried the
  braille/dial class — so the title rule never matched and the working
  word came from `live_turn_working`'s bottom-line rule instead. claude
  emits **no OSC 7501 at all** with its startup probe answered (S16 V2
  negative: one `7501` frame, the probe, in a 12 KiB tap across five
  turns), so the manifest pack is its only presence source. #216 widened
  the pack's title class as a recorded repo-local herdr deviation (pack
  `version` `2026.11.21.1`, `notes`).
- **ccbox done/error is a heuristic inference, not a state frame** (#229,
  2026-11-30, unit evidence only — the live row waits on #227/#295): the
  ccbox pack carries `heuristic_turn_done` (bottom 5 lines: claude's
  end-of-turn status line `<spinner> <verb> for <time> · done <time>`,
  priority 260) and `heuristic_turn_error` (bottom 15: the `● API Error:
  <code>` block, 270). Every working/blocked rule outranks them; `done`
  outranks the `✳` idle title. The words are inferred from the screen, so
  they are **not sticky**: the collector re-writes them every tick while
  the line is on screen (keeping `manifest_at` fresh) and they age at the
  volatile window once it scrolls — unlike a reported (OSC) `done`, which
  persists. The error heuristic can mask a later success while the old
  `● API Error:` block is still inside 15 non-empty lines; the next turn's
  `working` and any prompt outrank it, so the exposure is a settled-state
  word, never a hidden working agent. A pack rule with a `done`/`error`
  state must carry the `heuristic_` id prefix and be recorded in the pack
  `notes` — a herdr resync must not silently drop it. The pack `version`
  after this change is `2026.11.30.1` (`2026.11.21.1` above is the #216
  glyph-half revision).
- **Presence transport economics (S16 V5)**: one-shot exec
  round-trip ≈ 460–480 ms per poll; in-sandbox `tail` ≈ 11–14 ms;
  tap growth ≈ 745 B/s during a working turn, 0 B/s idle, ~21 KB
  startup burst. A 5 s file-offset poll per agent is ~2 RPC/s at the
  5-agent cap — file-offset poll over a persistent stream.
- **tmux inside a sandbox needs the policy to grant `/dev/pts`
  read-write** (already in the console's agent policy; the CLI's
  default policy denies it and tmux cannot fork). The tmux server's
  lifetime is owned by the launching exec session: sessions started
  without `setsid`/nohup die with the exec — the console's
  `agentBootstrapRecipe` already runs `setsid tmux …`, keep it.
- **CLI↔gateway access from the ops container (0.1.5 chart
  defaults)**: pod IPs are not routable from outside; use
  `kubectl port-forward pod/openshell-0 18080:8080` and register the
  CLI against `https://127.0.0.1:18080`. Auth is **OIDC client
  credentials**, not mTLS-only: `openshell gateway add
  https://127.0.0.1:18080 --local --name <n> --oidc-issuer <realm
  url> --oidc-client-id agents-jukebox-gateway --oidc-audience
  agents-jukebox-gateway` with `OPENSHELL_OIDC_CLIENT_SECRET` from
  secret `agents-jukebox-oidc` (client-cert-only registration fails
  with `missing authorization header` — `mtls_auth.enabled` is false
  in the chart's gateway config). Client certs live in
  `~/.config/openshell/gateways/<name>/mtls/{ca.crt,tls.crt,tls.key}`
  (from secret `openshell-client-tls`); the token in
  `…/oidc_token.json` expires (no refresh token for
  client-credentials) — re-run `gateway login` (client-credentials
  flow) when RPCs start answering `missing authorization header`
  again or the CLI warns on refresh.
- **omp first-turn model setup in a fresh sandbox**: the wizard needs
  two Ctrl-C skips; set the model explicitly with
  `--model aiand/<model-id>` or `/model aiand/<model-id>` (bare ids
  resolve against the wrong provider); `AIAND_BASE_URL` must be set
  in the pane's env (`https://maas.apps.ocp.cloud.rhai-tmm.dev/v1`).
  With it set, glm-53-flash works end-to-end in ompbox (MaaS 200,
  streamed answer); without it omp targets the hardcoded
  `api.aiand.com` and fails after retries (reported as `done`, not
  `error`).
- **xterm 6.0.0 measures cell metrics at `open()` and never re-measures
  on webfont load** (verified in the pinned `@xterm/xterm` bundle,
  #205 r1): `refresh()` repaints with cached dimensions (zero
  `document.fonts` references in the bundle), and the reachable
  re-measure paths are a cols/rows-changing `resize()`
  (`_afterResize`), a device-pixel-ratio change, and the
  `fontFamily`/`fontSize` option listeners (`onMultipleOptionChange` →
  `CharSizeService.measure()`); the option setter fires only when the
  value actually differs, so a re-measure needs a real value change
  (the console toggles `'monospace'` ←→ the Herdr stack after
  `document.fonts.load` resolves both faces) — a same-value write is a
  silent no-op.
- **PF6 `Truncate` never truncates inside an auto-sized container**
  (#205 r1): its width-based detection reads the parent's computed
  width (NaN for `width: auto` inline spans), so a horizontal tab
  header just grows; `maxCharsDisplayed` is the container-independent
  truncation (visible slice + `…` + `.pf-v6-screen-reader` tail). When
  it truncates the component also emits `tabIndex={0}` on the truncate
  span — inside an `aria-hidden` subtree that must be overridden with
  `tabIndex={-1}` (component spreads props after its internal object).
- **tmux's `pane_current_command` is ALWAYS `bash` for an agent pane
  in this product** (verified twice — the M6 live capture
  `.omp/plans/m6-69-live.md:30` records `155 bash … → 212 opencode`, and
  a local tmux probe of the exact #201 wrapper shape): the
  multi-command wrapper (`tap; trap; <cli>; …; exec bash -l`) leaves
  the CLI in bash's process group with no job control, and tmux reports
  the foreground process group's leader. Any manifest-tier rule keyed on
  it would classify every real harness pane as shell; the one-command
  counterexample (`bash -lc 'sleep 30'` → `sleep`) shows it is the
  wrapper shape, not tmux. #202 r1's shell exclusion built on the false
  premise and was reverted to an annotation-only counter.
- **PF6's utility classes live in `patternfly-addons.css`, not
  `patternfly.css`** (#204 fix r1): `.pf-v6-u-*` helpers (sr-only,
  `text-color-disabled`, …) are silent no-ops without the addons
  bundle, which must be imported after `patternfly.css` for the correct
  cascade order.

## Model gateway (verified 2026-10-26)

Facts about the model service the dev harness reaches, not routing: which
model serves which role is the launch profile's business
([`agent-profile.md`](../development/agent-profile.md) § Models).

- **The gateway speaks two APIs, and a model answers on one of them.** The
  Anthropic Messages API (`/v1/messages`) carries the Claude families and
  the self-hosted models; tool use and prompt caching were verified there.
  The OpenAI Chat Completions / Responses API (`/v1/chat/completions`)
  carries the OpenAI and Google families. A harness that speaks one API
  cannot reach the models of the other.
- **The Anthropic-API endpoint rejects omp's experimental
  `thinking.adaptive.block_binding` parameter (400)** for the Opus and
  Haiku families. Launch omp with `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1`
  when the active profile maps a role to one of them. The gateway key never
  goes in that variable or in the repository.
- **A model can answer the gateway and still be absent from omp's
  catalog.** Direct tool calls succeeded on ids the catalog did not list;
  a selector that 404s is stale more often than the model is gone —
  refresh the catalog once (`omp models refresh`) before concluding.
- **Listed is not reachable.** `omp models` shows what the catalog and the
  configured credentials allow, without sending a request; only a real
  call proves a model answers (`scripts/harness/check-models.sh`).

## Process

- Pinning versions and digests in the chart, and bumping them with the
  code, avoided "which image is live" confusion; keep doing it.
- A tag push (`vX.Y.Z`) is the only path that builds a release image; the
  digest to record is the pushed manifest-list digest (`containerimage.digest`
  in the build log, quay's `manifest_digest`), never an intermediate
  `Digest:` line. The `v0.4.0` build printed `sha256:c5f8862f…` at the
  Buildx setup step while the pushed index was `sha256:2d1cfbf8…`; the run
  job summary carried the right one.
- Subagents drift into the main checkout even when briefed with absolute
  worktree paths: five M9 incidents wrote tracked files into `/workspace`
  (usually a relative `edit` path). Two cheap guards: every agent brief
  names the worktree root and forbids `/workspace`, and the orchestrator
  runs `git -C /workspace status --porcelain` immediately before every
  integration (revert if dirty — the tree, not the brief, is the fact).
- Trust the diff, not the report. An implementer report listed two test
  files (+242 lines) that never reached the branch; the round-1
  conformance seat found it by diffing the report's file table against
  `git diff --stat`. Make that reconciliation part of verification, and
  have every review contract row name the test file and line that pins it.
- One owner per worktree. A stopped implementer that keeps fixing
  collides with a fixer spawned for the same files; send an explicit STOP
  to everyone else, then re-read `git status`/`git log` instead of
  trusting a completion notice.
- A four-seat review round (conformance + security + boundary + browser)
  earns its cost on any UI or cross-service item: on #89 and #111 it
  caught the defects that unit tests had shipped green — an
  always-mounted PF error helper, an unremovable blocked chip, a silent
  PUT 400, an entirely untested gateway facade, and an approve path that
  could brick an agent permanently. Keep "a test must fail on the
  defect" as the bar for every fix.
- Spike-before-build worked: every assumption that was spiked held or was
  corrected cheaply. The assumption that was never spiked (the harness
  runs as the sandbox uid) is the one that stayed broken.
- Milestones of 3–8 issues with a plan revised by the user before
  execution worked for M0–M3; M4–M5 skipped the plan step and drifted.
- Status is disposable: history belongs in git and CHANGELOG, facts worth
  keeping belong here.
- **Never run `pnpm dedupe --check` in an issue worktree whose
  `node_modules` are symlinked to the main checkout.** Dedupe operates
  on the symlink target, so it recreated `/workspace/node_modules` and
  deleted its top-level links (M19-a #185 incident, 2026-11-28; the
  store survived and `pnpm install --frozen-lockfile --offline`
  restored the tree). If the dedupe gate must run, run it in the main
  checkout, never from a worktree.
- **`kubectl set image` on a Helm-managed Deployment leaves the release
  lying.** At M19-a checkpoint 1 the console Deployment was updated
  directly while Helm still recorded the M15 tag; `install.sh console`
  is what reconciles the release, so read `helm get values`/the
  Deployment image together, and treat a direct image set as temporary
  drift to be healed, not as a deploy (2026-11-28).
- turbo 2 runs tasks in Strict env mode: an env var a task needs (e.g.
  `TEST_DATABASE_URL`) must be listed in `turbo.json` or it is silently
  filtered (installed turbo docs). `passThroughEnv` passes a value at
  runtime without hashing it — the right list for server/dev env (#103:
  `DATABASE_*`, `AUTH_*`, `OPENSHELL_*`, `PORT`, `LOG_LEVEL`, `VITE_*`),
  while `env` would add the value to the task's cache key.
- Helm renders `NOTES.txt` only from `templates/`; at the chart root it is
  silently ignored (found in #72, confirmed with a local
  `helm install --dry-run`).
- Helm 4's `helm lint` is weaker than Helm 3's: a template `fail` is
  logged at INFO and lint still exits 0, and a missing `required` value
  is a load-time warning that `--strict` does not make fatal (Helm 3
  fails the lint on both). `helm template` is the portable failure
  proof. The chart's `console.image.tag` has no default, so the bare
  chart never lints clean; the gate command names a tag, and
  `infra/dev-install/lib/chart-lint.test.sh` encodes both directions
  (measured on Helm 4.2.2, #267, 2026-11-27).
- Helm 4.2.2 validates a `values.schema.json` `pattern` with RE2, which
  has no lookahead: a regex using `(?!...)` fails `helm lint` with
  "not valid regex … invalid or unsupported Perl syntax". Keep shape-only
  expressions in the chart schema and put exclusion rules (`..` segments,
  leading slash) in the backend loader that reads the same value
  (measured with the #365 discovery path, 2026-12-06).
- A StatefulSet's `volumeClaimTemplates` are immutable: any label that
  changes per release (chart version, `app.kubernetes.io/version`) placed
  there makes every `helm upgrade` fail. Keep only stable selector labels
  in them (#73 review).
- A raw `http.Server` `'upgrade'` listener runs outside Fastify (no
  hooks, no error handler). Node removes its own socket `'error'`
  listener before emitting `'upgrade'`, so a client reset
  (`ECONNRESET`) during a rejection write is an unhandled error that
  exits the process (reproduced 400/400 in the #74 security review); an
  unguarded `new URL(req.url)` on a malformed absolute-form target
  throws there too; and once any upgrade listener exists, Node no longer
  destroys upgrade sockets nobody claims, so they hang. Rules and tests:
  `apps/backend/AGENTS.md` § Auth and `/term`.
- Fastify 5 routing (find-my-way) percent-decodes paths and accepts
  absolute-form request targets (`GET http://host/api/x`) when matching,
  so an auth hook that checks only the raw `request.url` prefix lets
  `/%61pi/…` reach a protected `/api` handler (reproduced, #74 security
  r1). Gate on the matched route as well as the decoded path.
- Fastify 5.12.10: an async hook that calls `reply.send()` and returns
  nothing lets the chain run the route handler whenever an `onSend` hook
  waits (`reply.sent` is still false until `res.end`); the client still
  gets the refusal. Measured with a 10 ms `onSend`: the handler ran for
  almost every refusal of the auth gate and `/apps` (#632). `return reply`
  waits for the end, and since 5.12.9 never resolves when the client
  disconnects first, so the handler never runs. An async handler that
  returns nothing after a send sends a second time (two `onSend` runs).
- A bash here-string always appends a newline (`cat <<< abc | od -c` →
  `a b c \n`), and `oc`/`kubectl create secret --from-file=k=/dev/stdin`
  stores the bytes verbatim (both reproduced locally, `kubectl
  --dry-run=client`, #76 review). The sclorg PostgreSQL image uses the
  value untrimmed, so a here-string Secret mismatches the DB password; the
  console's gateway client-secret reader (`gateway/client.ts`) used to
  read it untrimmed too and answered `invalid_client`, until #99 item 29
  moved it onto the shared trimming reader (`readSecretFileAt`, which
  also backs `readSecretFile`). Pipe with `printf '%s'` or `tr -d '\n'`
  regardless.
- PatternFly 6.6.1 `NavItem` clones a single React element child (e.g. a
  router `Link`), adding the nav-link class, `pf-m-current`,
  `aria-current="page"` and its select handler itself (dist `NavItem.js`
  `renderClonedChild`; covered by `App.test.tsx`) (#75).
- `@agents-jukebox/shared` is only resolvable by its built `dist/`
  output; `pnpm dedupe --check` re-resolves the whole lockfile and 401s
  on `@nvidia/openshell-sdk` without a GitHub Packages token, but `pnpm
  install --frozen-lockfile --prefer-offline` validates the committed
  lockfile without it (#75).
- A PatternFly 6.6.1 `Select` (or any `Popper`-based popup) opened inside
  a `Modal` is keyboard-dead and invisible to assistive tech by default:
  `Select`'s `Popper` defaults to `appendTo: () => document.body`, which
  portals the listbox out as a sibling of the modal's own box; the
  Modal's `FocusTrap` only traps its own subtree, so ArrowDown/Enter in
  the listbox never keeps focus there — reproduced in Chromium only,
  since happy-dom has no tabbable-layout information for the focus trap
  to bounce off of — and the Modal's sibling-hiding marks that portaled
  sibling `aria-hidden="true"` on every update, reproduced in both
  Chromium and happy-dom (verify-82-r1 D1/D2, `#82`). Fix:
  `popperProps={{ appendTo: 'inline' }}` on the `Select`, which renders
  the listbox inside the modal's own subtree instead of portaling it —
  verified fixed in both happy-dom and Chromium (verify-82-r2). Also: a
  `FormGroup`'s `label` is the toggle/input's
  accessible name, so a selected value's own text (e.g. a harness name)
  is not queryable by role name — assert `toHaveTextContent` on the
  field's accessible name instead, and an `isRequired` `FormGroup`
  label's accessible name includes the trailing " *" even though the
  asterisk span is `aria-hidden`, so `getByLabelText` needs
  `{ exact: false }`.
- A PatternFly 6.6.1 collapsed `Drawer` makes React 19.3.0 warn once per
  process: `DrawerPanelContent` spreads `inert: ''` onto its panel while
  collapsed (initial `hidden` → `shouldCollapseSpace`; installed dist
  `DrawerPanelContent.js:25`, `:294`), but React 19 treats `inert` as a
  boolean prop, so it logs "Received an empty string for a boolean
  attribute `inert`. This will treat the attribute as if it were false…"
  (`react-dom-client.development.js:21901-21909`) and the attribute is
  removed rather than set. Harmless in this app: the same panel div
  carries `hidden` while collapsed, so its content is neither shown nor
  focusable; the line in `App.test.tsx` is upstream noise from the
  shell's closed notification drawer (`App.tsx:99`, `:224-236`). Do not
  filter it in `src/test/setup.ts`; drop this note when PatternFly passes
  a boolean `inert` (#106, 2026-11-27).
- A newly created namespace `ResourceQuota` counts pre-existing PVCs
  immediately — `status.used` showed `persistentvolumeclaims: "3"` /
  `requests.storage: 12Gi` right after the first `helm upgrade` that
  enabled `storageQuota.enabled`, before any agent volume was created
  (verify-139-r1, cluster `cluster-7cvpm`, ns `openshell`). A quota
  rejection at PVC create is `HTTP 403` with `reason: "Forbidden"` and a
  message containing `exceeded quota` — confirmed live, matching
  `isQuotaExceeded` (#139).
- **Network policy applies live; filesystem/Landlock stay startup-only
  (S11, 2026-11-02, fresh cluster `cluster-mbml9`, ns `aj-fresh`).**
  `sandbox.setPolicy(name, policy, {wait: true})` on 0.1.5 applies host
  additions and removals without a restart (before/after
  `{version, policyHash}`; supervisor settings poll reloads within
  ~10 s, OCSF `CONFIG:DETECTED` → `CONFIG:LOADED`); the filesystem block
  stays byte-identical and landlock stays `hard_requirement`. An
  established connection is not torn down when its rule is removed
  (`post-removal read: STILL ALIVE`), while old and fresh processes see
  changes on their next connection.
- **Binary scoping decides before enforcement, on the resolved real
  path.** A binary not in the rule's `binaries` list is denied even when
  the host rule matches (OCSF
  `NET:OPEN [MED] DENIED /usr/bin/perl(0) -> host:port
  [reason:transparent_tcp_policy_denied]`); copying the binary to
  another path does not bypass it — OCSF names the real binary path, not
  argv[0]. A matching in-scope binary is allowed with
  `[policy:<rule> engine:opa]`.
- **Raw policy RPCs require `workspaceScope`.** `getDraftPolicy`,
  `approveDraftChunk`, `rejectDraftChunk` and `watchSandbox` through
  `sandbox.raw.<rpc>` reject a bare `sandbox` argument with
  `INVALID_ARGUMENT` ("workspace_scope is required"); the accepted shape
  is `workspaceScope: { selection: { case: 'workspace', value: 'default'
  } }` (the protobuf oneof init shape).
- **The console OIDC client cannot drive the gateway.**
  `agents-jukebox-console` is public by default (`publicClient: true`,
  `serviceAccountsEnabled: false` in the realm import) — its secret
  fails client-credentials with HTTP 401 `unauthorized_client` ("Public
  client not allowed to retrieve service account"). Since #255 dev-install
  has an opt-in confidential console mode
  (`CONSOLE_CLIENT_CONFIDENTIAL=true`, default off); since #285 that mode
  points the console at the separate confidential
  `agents-jukebox-console-web` client, so `agents-jukebox-console` stays
  public. `serviceAccountsEnabled` is `false` on both console clients, so
  client-credentials still answers 401 in that mode too. The gateway service
  client `agents-jukebox-gateway` (`serviceAccountsEnabled: true`)
  exchanges the same secret successfully and carries audience
  `agents-jukebox-gateway`.
- **A Keycloak public client is required for the CLI device grant
  (#285, live `aj-dev` 2026-11-29).** With
  `agents-jukebox-console` flipped to `publicClient: false` (#255's first
  confidential mode), `openshell gateway login aj-dev` failed at the
  device-authorization request with 401 `unauthorized_client` /
  "Invalid client or Invalid client credentials", while the SPA — whose
  backend sends the secret — logged in fine. The D8(b) fix is two
  clients: the console authenticates as the separate confidential
  `agents-jukebox-console-web`, and the public
  `agents-jukebox-console` keeps the device-grant attribute for the
  CLI. No `OPENSHELL_OIDC_CLIENT_SECRET` export is needed in either
  flag state.
- **Stale review tokens fail closed.** Approving a draft chunk with a
  `reviewToken` captured before another policy change returns
  `FAILED_PRECONDITION` (code 9), message "review token does not match
  the fetched proposal; refetch and review again".
  `RejectDraftChunkRequest` carries **no** token (only a `reason`), so a
  reject cannot be salted with it; a decided-meanwhile failure also
  arrives as code 9 with a different message — discriminate on the code,
  not only on that message.
- **The gateway drafts chunks for raw-IP connects.** S11 Q4's observed
  chunk names are host:port-derived and include `allow_8_8_8_8_53` and
  `allow_104_16_0_34_443`, i.e. denial-aggregator chunks for IP
  literals. A network policy needs a hostname: `normalizeAgentHost`
  rejects every IPv4 literal and the #86 composer throws on such an
  entry at every composition site, so approving one must be refused
  before the record (400 `network_request_unsupported_host`, every
  caller) — `agent_approved_rules` has exactly one delete path, the
  #193 owner-or-admin revoke, and that path only accepts endpoints the
  composer can represent; an unrepresentable row stays, and one stored
  row breaks the agent's effective-policy report, its config PUT and
  every recreate. The #193 revoke is incident response, not a
  substitute for validating before storing: a bad row must never land.
  The store filters unrepresentable endpoints as defence in depth
  (#111).
- **`watchSandbox` delivered no `draftPolicyUpdate` event in a short
  window on 0.1.5** (S11 Q4: `raw.watchSandbox` answered 200 across two
  attempts, no event captured). The console polls instead — a 15 s TTL
  per agent for the pending badge, an explicit read for the list. If a
  later probe proves the stream, the badge cache gets a subscription
  without a route or UI change.
- **In-cluster service names are DNS-ineligible from a sandbox (0.1.5).**
  Rules for `kubernetes.default.svc:443` or
  `agents-jukebox-backend.…svc.cluster.local:3000` are denied at the DNS
  layer (`NET:REFUSE [LOW] DENIED …
  [reason:policy_dns_upstream_nxdomain]`) — the supervisor policy DNS
  does not forward `*.svc` names upstream, so the synthetic mapping
  never stages. Public hostnames get sequential 198.18.0.0/15 fake-IPs
  and direct-IP/fake-IP connects are denied
  (`transparent_tcp_policy_denied` / `transparent_tcp_mapping_denied`).
  In-cluster model endpoints need plain HTTP with an L4 rule and a name
  that resolves upstream, or a public-CA Route.
- **The provider profile governs connect-time egress — a credential host
  outside the admin ceiling is a REAL egress path (#177 live probe,
  2026-11-12, cluster `cluster-mbml9`, gateway 0.1.5).** With the ceiling
  an allowlist that excluded `example.com`, a relayed credential whose
  declared hosts carried `example.com` still let the sandbox reach it:
  the provider profile's own path-scoped rule owned the admission
  (`curl https://example.com/` → 403 `policy_denied` naming the
  `_provider_*` policy at layer `l7`; `curl https://example.com/v1/models`
  → 404 from upstream — the `/v1/**` grant went through end-to-end).
  Non-credential out-of-ceiling hosts stay blocked at connect time
  (rc=7). The profile adds a path scope but never enforces the admin
  ceiling, so #177's console-side checks (create-time 400,
  compose-time all-or-nothing attach) are load-bearing enforcement, not
  defense-in-depth. Cross-reference ADR-012 Amendment 2026-11-11 and
  `.omp/reports/m105/live-probe-177-egress.md`.
- **Denial-drafted chunks on 0.1.5 never carry `allowedIps`; the
  `enforcement ≠ ENFORCE` refusal is the live protection (#178 live
  inspection, 2026-11-12, gateway 0.1.5).** Two real denial-aggregator
  chunks read through `getDraftPolicy` (via the console's own facade)
  both carried `allowedIps: []` and `enforcement: UNSPECIFIED` — so
  #178's `allowedIps` criterion cannot fire on denial-origin chunks on
  this gateway version (it exists for a future gateway version or the
  advisor-origin path once #112 enables it), while every observed chunk
  carrying UNSPECIFIED means approving it would have merged a
  log-and-allow rule (S11 probe 10) — the refusal criterion that is
  LIVE today. Probe via in-sandbox `perl IO::Socket::SSL` denials;
  nothing approved/rejected; full record
  `.omp/reports/m105/live-probe-178-denial-chunks.md`.
- **The advisor's in-sandbox surface is not shipped on 0.1.5.**
  `/etc/openshell/skills/policy_advisor.md` is absent and every
  documented `policy.local` route (`GET /`, `GET /v1/policy`,
  `GET /v1/policy/current`, `GET|POST /v1/proposals`) returns HTTP 404
  `{"detail", "error"}` — the mechanistic chunks in Q4 come from the
  denial aggregator, not the HTTP surface. The per-sandbox setting keys
  `agent_policy_proposals_enabled` and `proposal_approval_mode` are real
  (both null/unspecified by default). Superseded on 0.1.10: the surface
  is still absent with the settings enabled (§ OpenShell 0.1.10, #283).
- **Prover 0.1.5 needs homogeneous network rule sets.** Identical
  fs-only boundaries and one rest rule with explicit allow rules verify
  `within_boundary`; any boundary mixing an inspected rest endpoint with
  uninspected L4 endpoints in one rule is `unsupported` ("mixes REST
  controls into L4 authority"), and any network expansion or
  `enforcement: audit` candidate is `unsupported` (`reason_code:
  unsupported_policy_shape`, exit 3). `network_l4`/`network_rest` are
  declared in coverage but never independently decided.
- **0.1.5 NetworkPolicy selects on `openshell.ai/boundary-role`.** The
  sandbox workload pod carries `openshell.ai/boundary-role: workload`,
  `openshell.ai/boundary-pair: <sandbox uuid>` and
  `agents.x-k8s.io/sandbox-name-hash: <8 hex>` — the workshop's
  `openshell.ai/managed-by` finding is superseded; the S5 shape (workload
  deny-all egress except supervisor:5500, supervisors allow-all) is the
  0.1.5 baseline unchanged.

## Credential relay: detach and platform-profile propagation (0.1.5, 2026-11-24)

- **`DetachSandboxProvider` is persisted, not installed.** On a running and
  on a stopped sandbox the detach answers a persisted receipt
  (`waiting_for_supervisor`; status `pending (snapshot_mismatch)` resp.
  `pending (supervisor_disconnected)`), and `DeleteProvider` succeeds
  immediately afterwards — no `REVOKED` wait and no stop-first requirement
  (W0 probe, gateway 0.1.5, 2026-11-24,
  the M15 live probe report (`verify-m15`, 2026-11-24)). The detached credential stops
  applying at the sandbox's next create/recreate: its network grant is
  composed into the sandbox policy, so a running sandbox keeps the grant
  until then — never claim a live in-place revocation.
- **A platform-profile update lands in the next sandbox, not the current
  one.** `updatePlatformProfile` needs the profile's LIVE
  `resourceVersion` (a stale one answers "modified concurrently"). After
  the update the old sandbox reports `pending (snapshot_mismatch)`, and a
  sandbox re-created from the same provider reports `ready` with the
  updated profile installed. This is why #191's refresh bumps
  `config_version` instead of pushing into a running sandbox.
- **Deleting a provider out of band breaks the next recreate.** A
  `provider delete` outside the console makes the next sandbox recreate
  fail with 502 `[rpc] provider 'aj-…' not found`; the console's own
  delete/converge paths are the supported route (`ops/cli.js orphans` for
  leaked names).
- **A credentialed endpoint in an L4-only rule is refused at sandbox
  create (0.1.5).** The console composes every agent host L4-only
  (`protocol: ''`, `gateway/client.ts`), and the gateway refuses a create
  whose sandbox policy pairs such a rule with a credential for that host:
  `[rpc] credentialed endpoint 'github.com:443' in rule 'agent-allow'
  uses L4-only; configure L7 inspection or explicitly set
  allow_uninspected_credentials: true` — matched live on `aj-dev`
  2026-11-27 (pre-#212 console, shared provider `github-l4-repro` plus a
  ccbox agent, `POST …/start` → 502 in 160 ms; gateway 0.1.5). The SDK
  formats it as `[rpc] <rawMessage>` (`dist/errors.js:21,68`), so the
  console matches the SDK error object, never a gateway log line. The
  `github-https` profile's own `allow_uninspected_credentials: true`
  governs the provider profile's endpoint, not the composed sandbox
  rule — it does not make an L4-only `agent-allow` entry admissible. The
  console never sets the escape hatch and cannot pre-flight the
  admission; the remedy is gateway-side (#212,
  `docs/architecture/deployment.md` § Credentialed hosts and L4-only
  rules).

## Exposed services: console reverse proxy (#113, 2026-11-30)

Verified while implementing 10.7 (code + unit/route tests; the live rows are
owner-run):

- **The numeric enum, not the string.** The package-root
  `ServiceAuthorizationMode` is a STRING enum; the raw RPC field is the
  numeric proto enum (`gen/openshell_pb.d.ts:10028-10043`, `STRIP = 1`). A
  string serializes to NaN and `undefined` silently stores STRIP — the
  facade exports one named numeric constant and a unit test pins both
  spellings to 1.
- **Host/SNI split, and the TCP authority is the gateway.** The exposure URL
  is `https://<workspace>--<sandbox>--<service>.<domain>:8080/`: `URL.host`
  is `hostname:port` and the cert SANs are DNS names, so every upstream dial
  sets `servername` and `Host` to the BARE service hostname while the TCP
  host/port always come from `config.gateway` (in-cluster the service host
  does not resolve). `ALPNProtocols: ['http/1.1']` — 8080 also carries
  h2/gRPC.
- **Endpoints persist across stop/start** (`S12:269-285`): stop/start keeps
  the gateway record (412 while stopped, 502 while the workload is down).
  The console therefore only forgets its cached decision; it never calls
  `deleteService`. Delete-time behaviour is still unverified (live row 7).
- **Create is not atomic.** The gateway registers inline `serviceExposures`
  AFTER persisting the sandbox, so a rejected inline exposure can fail the
  create RPC with the sandbox present: the start answers 502, the agent
  stays `off`, and the next start finds the sandbox and adopts/re-exposes
  it. Accepted and unit-tested; the pre-merge probe records the gateway's
  error code for a rejected inline exposure.
- **The service name is host-shaped.** It becomes part of
  `<workspace>--<sandbox>--<name>`, so the console accepts only an RFC 1123
  label (lowercase alnum + interior hyphen, ≤63). The gateway's own grammar
  is unverified (S12 never exercised an invalid name); a pre-merge probe
  records it and the console rule only ever tightens.
- **Same-origin consequence (accepted 2026-11-30).** App code under
  `/apps/:agentId/` runs on the console origin and can call `/api/*` with the
  viewer's session and read `localStorage`; the session cookie never
  forwarded upstream and the forced cookie paths do not reduce that. This is
  the documented known limitation of hypothesis A (ADR-012 amendment).
- **`reply.hijack()` isolates the proxied response.** `onRequest`/
  `preHandler` run, but `preSerialization`/`onSend`/serialization/
  `onResponse` never do — a console `onSend` header (`#266`'s CSP) is inert
  on a proxied reply, while a `reply.raw.setHeader()` in such a hook would
  leak onto it. The proxied response carries only the app's own headers.
- **The `'*'` content-type parser is a fallback, not an override.** Fastify
  installs `application/json`/`text/plain` in every instance's parser map and
  `getParser` tries the exact/media-type/regexp entries first; the proxied
  scope must `removeAllContentTypeParsers()` before registering the
  streaming catch-all, or a JSON POST is buffered (413 above 1 MiB) before
  the handler can pipe it. Each plugin instance owns a COPY of the parent's
  maps, so `/api` keeps its parsers and 415 behaviour.

## Codex 0.172 Responses wire shape (#125, read from public source)

Facts the translating proxy's Responses translator rests on. Read from the
public `rust-v0.172.0` source, **not
live-verified against MaaS** — the #125 live row is deferred on the sandbox
egress preflight (#295).

- **No `instructions` field.** `codex-api/src/common.rs:408`
  `ResponsesApiRequest` carries `model`, `stream`, `input`, optional
  `tools`, `tool_choice`, `parallel_tool_calls`, optional `reasoning`,
  `store`, optional `stream_options`, `include`, optional
  `prompt_cache_key`/`prompt_cache_options`/`text`/`client_metadata`/
  `access_programs`/`request_country`. The base instructions are prepended
  to `input` as a `message` with `role:"developer"`
  (`core/src/client.rs:1284-1304`).
- **`tools` is a bare array** of `{type:"function"|"custom"|"web_search"|
  "namespace"|"tool_search", …}` (`tools/src/tool_spec.rs`). For an unknown
  model the defaults send function tools only (`shell_type: UnifiedExec`,
  `apply_patch_tool_type: None`).
- **Tool calls enter history through `response.output_item.done`**, parsed
  as a full `ResponseItem` (`protocol/src/models.rs:1141`;
  `codex-api/src/sse/responses.rs:409-416`); the
  `response.function_call_arguments.*` deltas are display/ignored.
  `ResponseItem` is `#[serde(tag = "type", rename_all = "snake_case")]` and
  ignores unknown fields, so extra fields such as `output_index` are
  harmless while `call_id`/`name`/`arguments` are required.
- **`response.completed` is mandatory** (`sse/responses.rs:113-160` and the
  terminal arm at `:474-580`): a stream that closes without one raises
  `stream closed before response.completed`, which is exactly the #125 hang.
  It requires `response.id`; `usage`, when present, must match
  `{input_tokens, input_tokens_details?, output_tokens,
  output_tokens_details?, total_tokens}`.
- The SSE parser reads only the `data:` JSON, never the `event:` name, and
  `stream:true` is the only HTTP construction site (`client.rs:1385`):
  codex never sends `previous_response_id` for HTTP.

## Delegated identity (S20, 2026-12-04)

Verified live against the dev Keycloak, scratch realm `agents-jukebox-s20`
(`docs/project/spikes/S20-delegated-identity.md`):

- **RHBK 26.4.18 has standard token exchange on by default.** Server
  `26.4.18.redhat-00001` (CSV `rhbk-operator.v26.4.18-opr.2`) reports
  `TOKEN_EXCHANGE_STANDARD_V2` as a `DEFAULT` feature, enabled; the
  preview `TOKEN_EXCHANGE` (V1) is off; the `oauth2-token-exchange`
  provider is `standard` (order 10). No preview feature flag is needed.
- **The requester switch is per client and off by default.** Without
  `standard.token.exchange.enabled=true` on the client, the grant fails
  first with `400 invalid_request` "Standard token exchange is not
  enabled for the requested client".
- **Public clients can never request an exchange.** With the switch on, a
  public client gets `400 invalid_client` "Public client is not allowed
  to exchange token".
- **The subject token must belong to the requester.** A client may
  exchange a token it obtained itself (holder/`azp` exception) even when
  its own id is not in the subject token's `aud`; any other client's
  token is refused with `403 access_denied` "Client is not within the
  token audience" unless the requester is in that token's `aud`.
- **`audience=` only filters; it never adds.** The audience must be
  produced by the requester client's scopes (e.g. an audience mapper on
  an optional client scope). With the mapper on an optional scope, the
  exchange must also pass `scope=<scope-name>`; omitting it gives
  `400 invalid_request`, "Requested audience not available: agents-jukebox-api".
  An unknown audience gives `400 invalid_client` "Audience not found".
- **The exchanged token's shape.** `azp` = requester, `sub` and `sid`
  unchanged from the subject token, `aud` a JSON **string** when there is
  a single audience, `groups` from the requester's groups mapper (full
  paths when configured), `exp - iat` = the realm `accessTokenLifespan`
  (900 s), `refresh_expires_in: 0` and no refresh token by default, and
  the requested optional scope in `scope` (`openid` dropped). An expired
  subject token is `400 invalid_request` "Invalid token".
- **`jose` accepts it with the console's primitives.**
  `createRemoteJWKSet` + `jwtVerify` (issuer, `audience=
  agents-jukebox-api`, RS256) pass against the realm JWKS, which carries
  an `RS256`/`sig` and an `RSA-OAEP`/`enc` key; a wrong audience fails
  with `JWTClaimValidationFailed`.
- **A login client audience mapper is the fallback, with a loss.** Put on
  Artie's default scopes, the user's login token already carries
  `aud: ["agents-jukebox-api", "account"]`, verifies directly, and needs
  no exchange — but then every Artie login token is a Jukebox credential,
  it keeps the full login lifetime and its other audiences, and `azp` is
  the only claim that distinguishes it.
- **The template's `groups` shorthand is not importable.** A
  `POST /admin/realms` body built from
  `infra/dev-install/keycloak/realm-agents-jukebox.json` with
  `groups: ["agents-jukebox-admins", "agents-jukebox-users"]` fails 400
  "unable to read contents from stream"; `groups: [{"name": ...}]`
  imports and creates the groups. The bare strings are an install-script
  shorthand.
- **The install recipe cannot reconcile client scopes.**
  `infra/dev-install/lib/keycloak.sh` handles the realm, clients, each
  client's protocol mappers, groups and the test user; it has no
  `/client-scopes` step, so an audience mapper on an optional client
  scope needs a new reconcile step before it can ship.

## ACP and OpenCode (S19, 2026-12-04)

Live probe of `opencode acp` 1.19.3 in the pinned ocbox image
(`agent-e12a5a4152ee4`, MaaS provider), driven by a throwaway Node
client. Record: [`spikes/S19-acp-session-host.md`](spikes/S19-acp-session-host.md).
Raw frames were kept in a gitignored work area at the time (see S19 for the recorded frame shape).

- **ACP is in the image.** `opencode acp` starts a JSON-RPC 2.0 server
  on stdio, one message per line; `opencode --version` is `1.19.3`.
  `opencode acp --help` also offers `--port/--hostname/--mdns`, which
  start the ordinary OpenCode **HTTP API** on loopback — not an ACP
  transport (ACP stays stdio; the protocol docs have only an RFD for
  Streamable HTTP).
- **Initialize.** OpenCode answers `protocolVersion: 1` and
  `agentCapabilities: {loadSession:true, mcpCapabilities:{http,sse},
  promptCapabilities:{embeddedContext,image},
  sessionCapabilities:{close,fork,list,resume}}`, `agentInfo
  {name:"OpenCode",version:"1.19.3"}`, one unused `authMethods` entry
  (`opencode-login`). No auth step when the provider is configured in
  the image.
- **Session ids are `ses_` + 26 chars, opaque and stable;**
  `session/new` takes `{cwd, mcpServers}` and returns
  `{sessionId, configOptions}` where `configOptions` are the model and
  mode selectors (`id`, `category`, `type`, `currentValue`,
  `options[].value/name`). `cwd` is honoured by the tools.
- **Turns.** `session/prompt {sessionId, prompt:[{type:"text",text}]}`
  streams `session/update` notifications and ends with the response
  `{stopReason, usage:{inputTokens,outputTokens,totalTokens}, _meta:{}}`.
  Observed updates: `user_message_chunk`, `agent_message_chunk`
  (chunks share one `messageId`; text is 1–26 chars each),
  `tool_call`, `tool_call_update`, `available_commands_update`.
  There is **no `usage_update`** notification; usage is only on the
  prompt result, and a cancelled turn reports `0/0/0`.
- **Tool calls.** `tool_call {toolCallId,title,kind,status,locations[
  ].path,rawInput}` with `kind` `search` (glob), `execute` (bash),
  `read`, `edit` (write); `tool_call_update {toolCallId,status:
  pending|in_progress|completed|failed, title, content[],
  rawOutput:{output,error,metadata}}`. `rawOutput.metadata` carries
  `exit` for bash, `count`/`truncated` for glob, and
  `interrupted:true` after a cancel; a denied permission yields
  `rawOutput.error: "The user rejected permission…"`.
- **Permissions.** `session/request_permission` carries the full
  `toolCall` (with `content:[{type:"diff",path,oldText,newText}]` for
  edits) and exactly three options: `{optionId:"once",name:"Allow
  once",kind:"allow_once"}`, `{optionId:"always",name:"Always
  allow",kind:"allow_always"}`, `{optionId:"reject",name:"Reject",
  kind:"reject_once"}`. Reply is
  `{outcome:{outcome:"selected",optionId}}` or
  `{outcome:{outcome:"cancelled"}}`. There is no `reject_always` and
  no session-worded option.
- **`allow_always` is process-memory, per tool.** A second `write` in
  the same process did not ask; a later `bash` did ask; after a new
  process `session/load` the next `write` asked again, and the
  `permission` table stayed empty. The session host must own
  “allow for this session” if it must survive its own restart.
- **No permission timeout.** Held unanswered for 30 s with the channel
  open, the request stayed pending. Answering `cancelled` plus
  `session/cancel` then produced `end_turn`, not `cancelled`.
  The ask itself is config-driven: with no permission config the write
  tool ran without asking.
- **Cancel.** `session/cancel {sessionId}` is a notification; the
  in-flight tool becomes `failed` with `metadata.interrupted:true` and
  the prompt answers `stopReason:"cancelled"`, usage 0.
- **`fs/write_text_file` is called even when the client advertised
  `fs.writeTextFile:false`.** The `write` tool delegates to the
  client (`params {sessionId,path,content}` → `{}`); the docs say an
  agent MUST NOT do this without the capability — the wire wins. The
  session host must implement it. `fs/read_text_file` was never
  called by the `read` tool; `terminal/*` was never called even with
  `terminal:true` (bash runs inside the sandbox).
- **Resume works in the same pod and across Stop/Start.**
  `session/load {sessionId,cwd,mcpServers}` replays completed history
  as `session/update` (`user_message_chunk`, `agent_message_chunk`,
  `tool_call`, `tool_call_update`) **before** the response; a follow-up
  answered a fact from the earlier turn. After a `SIGKILL` mid-turn,
  only the completed turns replay — the interrupted turn's user message
  is gone. A console Stop/Start (HTTP 202; pod deleted, new pod with a
  new UID, same `/sandbox/home` volume) replayed every completed turn
  and answered `4242` again; the terminal also continued the same
  session (`opencode run --session`, 4.62 s). The store is
  `/sandbox/home/.local/share/opencode/opencode.db` (+ `-wal`,`-shm`,
  tables `session`, `message`, `part`, `permission`, …) and
  `opencode db path` prints it; it is the only conversation state
  under `/sandbox/home`.
- **stdin EOF kills the harness.** Closing the client's side of the
  child's stdin during a turn makes `opencode acp` exit 0 at once; the
  prompt never gets a response and the turn is lost. There is no
  alternate ACP transport, so the session host must keep the pipe
  open for its lifetime and never tie it to a browser connection; a
  host restart loses the in-flight turn (completed history reloads).
- **Skills are file-delivered.** `opencode debug skill` lists skills
  with `location`. Proven: `.opencode/skills/<id>/SKILL.md` (project)
  and `~/.config/opencode/skills/<id>/SKILL.md` (global); a trivial
  skill's name and description reached the model (the agent listed it
  and answered with its token). Other documented sources:
  `~/.claude/skills`, `~/.agents/skills`, `.claude/skills`,
  `.agents/skills`, and a `skills` config array (not exercised).
- **Busy signal.** ACP exposes nothing. The HTTP API started by
  `opencode acp --port <p>` answers `GET /session/status` with
  `{"<ses>":{"type":"busy"}}` during a turn and `{}` after; a
  background `nohup sleep 120 &` started by a tool is invisible to it
  (and to `/experimental/session/<id>/background`, which answered
  `false`) while the process keeps running under pid 1. “Turn ended”
  is the only idle signal; stopping idle agents needs sandbox process
  inspection or accepting the leftover.
- **Chat → terminal continuation works.** The ACP session is the same
  row the CLI sees: `opencode session list` shows it, `opencode
  export <id>` reads it, and `opencode run --session <id> "…"`
  continued the conversation (answered `4242` from an ACP turn in
  4.9 s). The architecture's chat/terminal separation is a product
  choice, not a harness limit.
- **Single executable, Node 26.14.0.** Direct SEA of a `.ts` or `.mjs`
  entry fails (`embedderRunCjs`: “Cannot use import statement outside a
  module”); SEA runs the embedded entry as CommonJS. Working path:
  `esbuild hello.ts --bundle --platform=node --format=cjs
  --outfile=bundle.cjs`, then **`node --build-sea=sea-build.json`**
  (Node 26 built-in; no postject and no manual copy). Artifact
  152,862,304 bytes (145.78 MiB), +10,112 over the 152,852,192-byte
  node binary; the manual postject path also worked (152,899,424 B).
  `--build-sea` is experimental — pin Node 26 and fail if absent.

## Session channel (S18, 2026-12-04)

Verified on `aj-dev` (gateway 0.1.11, one console-created ocbox agent,
`quay.io/guimou/ocbox:1.19.3-1`, node `/usr/bin/node` → `/usr/bin/node-24`
v24.18.0). Full evidence in `docs/project/spikes/S18-session-channel.md`.

- **The published egress-preflight policy is wrong on this image.** It names
  `/bin/bash`, but `/bin` is a symlink to `usr/bin` and the binary identity
  is the real path `/usr/bin/bash`; the rule does not match and the allowed
  host answers `Permission denied` while `policy.local` still works. Add
  `--binary /usr/bin/bash` and the same exec returns `CONNECTED`. No panic
  line, so this is policy matching, not #295.
- **A WebSocket upgrade to an edge-TLS Route works from inside a sandbox**
  through the supervisor proxy: TLSv1.3, certificate issuer Google Trust
  Services (public root, so the egress proxy trusts it), `101 Switching
  Protocols`, frames echo both ways. The console's own Route carries
  `haproxy.router.openshift.io/timeout: 130s`. A WebSocket is not an idle
  HTTP response: a 60-minute hold with a 20 s ping was still open at
  62 min 41 s when the sandbox was stopped (no cut before that), and a
  35-minute hold with no traffic at all ended on its own client timer (no
  Route or proxy cut).
- **Provider substitution covers the WebSocket handshake.** A profile with
  `auth_style: bearer`, `header_name: authorization`,
  `protocol: websocket`, an endpoint host:443 path `/agent-channel/**` and the
  client's real binary substitutes the bearer placeholder in the upgrade's
  `Authorization` header (digest equality). `protocol: websocket` is a valid
  endpoint value beside `rest`, `graphql`, `sql`, `json-rpc` and `mcp`.
- **Substitution is endpoint-scoped, not binary-scoped (security finding).**
  A binary outside the profile's `binaries` list (`curl`), allowed to the same
  host by another rule, still received the real secret in the same header.
  The `binaries` list governs *network authorization* only. The channel host
  and path must therefore be unreachable through every other rule, or the
  credential must be bound to a host no user rule can name.
- **A provider attach on a running sandbox applies live**
  (`installed: credentials=true, policy=true, future process environment=true`)
  and **cuts established connections** about 10 s later; the session host must
  reconnect after any provider or policy change. The CLI's
  `provider create --credential` key is the environment-variable name from the
  profile, not the profile's credential name.
- **Exec-stream cost and survival.** Non-TTY `execInteractive` round-trips
  small NDJSON frames at median ~58 ms (100 frames, p95 59 ms) — control
  frames only, never bulk. A `setsid nohup` process survives its exec session
  and a later exec re-attaches over a Unix socket at ~0.2 ms per frame; one
  detached WebSocket client died with its socket seconds after the exec ended
  (a repeat survived), while tmux-hosted clients survive — supervision, not
  `setsid` alone, is what makes the session host's home stable.

## Session layer (M23, live 2026-12-05)

- **The provider env placeholder is injected per exec session, not into the
  container spec.** `kubectl exec … env` on a console-created sandbox does
  **not** show `JUKEBOX_CHANNEL_TOKEN`; `openshell sandbox exec … env` and the
  host process's `/proc/<pid>/environ` do (e.g.
  `JUKEBOX_CHANNEL_TOKEN=openshell:resolve:env:v8070…_JUKEBOX_CHANNEL_TOKEN`).
  Diagnose provider env through the gateway exec path, never `kubectl exec`.
- **The channel client must send the placeholder itself.** The egress proxy
  substitutes the real secret only where the request already carries the
  `openshell:resolve:env:` value; it does not add an `Authorization` header on
  its own. S18's working client sent `Authorization: Bearer <placeholder>`;
  #352's first host sent none and the console answered `401
  channel_unauthorized` in a silent reconnect loop.
- **The session host is a Node SEA binary linked against `libatomic.so.1`.**
  The CentOS Stream 10 harness base does not install it, so copying only the
  binary from the #352 image produced
  `error while loading shared libraries: libatomic.so.1` at exec. Install
  `libatomic` in the harness image and fail the build on any `ldd` "not found".
- **Live numbers on `aj-dev` (console `c0fff9e`, ocbox `1.19.3-12`, host
  `0.1.0-7`):** `session channel open` 16 s after a recreate; an idle SSE
  stream survives >10 min through the Route with a 15 s `: keep-alive`;
  resuming with `?after=<seq>` continues exactly at the next seq with no
  duplicate or gap (a `Last-Event-ID` header is equivalent).
- **One chat round trip through the API, and the preflight:** a prompt posted
  to a session reached the harness and its answer returned as `message`
  events (`M23-GATE-OK`) with no terminal or browser attached to the sandbox;
  the egress preflight passed for both `/bin/bash` and `/usr/bin/bash` before
  the network rows.
- **The resume ack may omit the host event id.** `flushResume` sends one
  `ack` per known session with `hostEventId: ''` (it trims nothing); the
  host's `isSessionFrame` must accept an empty string there. Requiring a
  non-empty id made the host reject the first frame after every reconnect
  (`channel_invalid_frame`, close 1005) so the outbox never flushed (#353,
  gate 2026-12-05).

## Offerings and delegated identity (M25, code-verified 2026-12-06)

- **Keycloak's single audience is a bare string, and the fallback login
  token carries `account`.** Any `aud` check looser than "exactly one
  entry equal to the Jukebox API audience" admits a login token
  (S20 §4/§9). `azp` is the only claim separating a delegated token from a
  login token minted by a fallback-mapper client, so the client allow-list
  is the client gate (`auth/oidc.ts` `verifyDelegatedToken`).
- **Token exchange is a client switch, not a realm feature.** The
  requesting client needs `standard.token.exchange.enabled=true`; the
  exchanged token's single audience comes from the
  `agents-jukebox-api-audience` client scope's audience mapper
  (S20 §5–§6). The dev realm ships five clients:
  `agents-jukebox-console`, `agents-jukebox-console-web`,
  `agents-jukebox-gateway`, `record-store-artie`, `agents-jukebox-api`.
- **Migration numbers are not reserved.** The offering release is
  `025-agent-offering.sql` and the idempotency ledger is
  `027-provision-requests.sql`; `026-agent-runtime.sql` lands with the M26
  lane, whose later files are `028`/`029`/`030`/`031` after integration (a
  branch's numbers can move). Cite the file name, not a plan number.
- **The idempotency key must not be part of the request hash.** Three
  identical agents are three keys; a replay under the same key returns the
  recorded agent only because the hash excludes the key and covers the
  canonicalised offering form, name, task inputs and first task
  (`offerings/provision.ts` `provisionRequestHash`).
- **A ledger row outlives its agent.** The FK is `ON DELETE SET NULL`, so
  `created` + NULL id means "the agent was deleted; use a new key" (409
  `provisioning_agent_deleted`), never a second provision. A `failed` row
  is re-claimable by one atomic takeover; the other retry answers 409
  `provisioning_in_progress`.
- **The binding is a provider-name match.** `bindingRef` resolves through
  `getSharedProvidersByNames([bindingRef])` — the logical binding equals
  the registered `shared_providers.provider_name`; M25 adds no binding
  column. An unresolved required binding is requirement
  `configuration.connections` on the 422, not a `binding_unresolved` code.
- **A ceiling-refused host is recorded, not granted.** The offering's
  `allowedHosts` are filtered by the admin ceiling before they reach
  `agent_config`; the refused hosts land in `agents.offering_pending_openings`
  and come back as `network-opening` setup entries — never composed, never
  silently dropped (`offerings/provision.ts` `applyAllowedHosts`).
- **The offering image comes from the live catalog, never from the
  contract's examples.** The Record Store example document carries
  fictional digests; fetch the exact digest-pinned ocbox image from the
  live catalog row (or the compiled default) for any live row. The console
  validates against the vendored schemas at
  `record-store@df1085a3…` (contract v0.2) because the contract repo is
  private — its files arrived through the authenticated API, not
  `raw.githubusercontent.com`.
- **A real `read_write` refusal names a rule, not a value.** Below the
  mandatory set (`/sandbox`, `/sandbox/shared/<name>` for a shared agent,
  `/tmp`, `/dev/null`, `/dev/pts`; `/sandbox/home` is under the `/sandbox`
  parent) an offering baseline is `422 offering_unsupported`
  with a dotted requirement (`openshell.policy.filesystem.readWrite`), and
  `networkPolicies` must be empty — the composer owns the network
  (`policy/offering-baseline.ts`).

## Declarative lifecycle (M26, code-verified 2026-12-06)

- **The M26 live gate is owed, not proved.** The reconciler, idle stop,
  wake and resume are covered by unit and store suites and were not
  exercised against the dev gateway from this branch at documentation time.
  The rows that need live evidence: a chat agent idles to
  `stopReason: 'idle'` behind the visible `idleStopAt` warning; a message
  wakes it, OpenCode answers, and the earlier turn is remembered; a message
  at the running cap is refused `409 running_limit_reached` with the message
  kept; a gateway outage during a start converges with no user action; a
  killed session host is restored; and an upgrade restarts no agent. Every
  network row starts with `deployment.md` § Sandbox egress. Record the
  probes and quoted values in the milestone notes; this section is not a
  pass.
- **The gate needs the rebuilt session host and ocbox.** #374's turn-ending
  and `host_restart` fixes are in `apps/session-host/src/host.ts`; the host
  is copied into the ocbox image from `images/ocbox/session-host.pin`, and
  `aj-hold` ships from `images/ocbox/`. The committed pins (session-host
  `0.1.0-12`, ocbox `1.19.3-19`) were built from an earlier tree and
  **predate** the `host_restart` fix, so they are deploy/boot evidence only:
  a live gate must rebuild the whole chain from the final tip — session-host
  image → `session-host.pin` → harness-images `ocbox` →
  `DEFAULT_HARNESS_CATALOG.ocbox` (`apps/backend/src/config.ts`) → console
  image — then save the live `harnesses.ocbox` row with the new pin, because
  the boot seed is `ON CONFLICT (key) DO NOTHING` and a committed default is
  not proof the existing row changed.
- **The reconciler lease is derived, not configured.** The TTL prices the
  deployment's loaded deadlines (`index.ts`): the shipped 45 s delete
  default gives a 2 880 000 ms envelope and a 2 940 000 ms (49 min) lease.
  Only a loop built without those values falls back to the compiled 80 s
  delete maximum — 2 950 000 ms → 3 000 000 ms (50 min). The derivation
  sums the delete admission plus the `waitDeleted` leg, seven create-class
  and six read-class RPC deadlines plus the paginated profile list, the awaited
  ConfigMap GET, 19 database statements under both statement and query
  timers, 16 pool checkouts and one minute of slack. Raising any deployment
  deadline lengthens the crash-recovery window, because an expired lease is
  the only takeover.
- **`waitDeleted` takes whole seconds.** The SDK poll is called with
  `Math.ceil(deleteTimeoutMs / 1000)` (`gateway/client.ts`), which is why the
  lease envelope prices the wait leg as a ceil, not the raw millisecond
  value.
- **The database pool's timers are authoritative.** `loadDatabaseConfig`
  deletes a `DATABASE_URL`'s `statement_timeout` and `query_timeout` query
  parameters, so pg's URI-over-options precedence cannot raise the deadlines
  the lease is priced from; the environment values are the contract.
- **The session presence word is last-writer-wins.** `agent_status.session_state`
  is overwritten by whichever session reported last, so the idle rule tests
  every session's newest `turn_started` in the current run, closed only by a
  `turn_ended` carrying the same host incarnation (`hostId`). An open turn
  blocks regardless of age: a long turn is never stopped. Only a bare
  `working`/`blocked` status word with no live marker ages, past the
  two-sweep stale-word grace; an `error` word is terminal evidence from its
  stamp. Turns end at the source: the host emits `turn_ended` on a
  recoverable prompt failure and on a harness exit mid-turn, and at boot it
  appends `turn_ended` reason `host_restart` for every turn another
  incarnation left open (idempotent on a second boot). The boot evidence is
  the journal's turn-ownership record, which survives the event ACK that
  trims a persisted `turn_started`, so an ACKed turn cannot escape the rule;
  the boot end repeats the starting incarnation's id, so SQL pairs it with
  that start and a delayed replay of it can never close a newer turn
  (ADR-018 r6). The same rule makes the host defer live frames until the
  boot replay flush: seq order is emission order.
- **A refused wake keeps the message.** A cap-refused message commits its
  user event and prompt row with `delivered_at IS NULL`; that row is the
  durable undelivered mark, and the client's retry is a start, not a
  re-send. The wake itself is one idempotent running intent per burst.
- **Resume is a catalog + adapter decision, and a failed load is not a
  command failure.** The console sends `session_load` only when the harness
  catalog's `sessionResume` is true (ocbox seeds true and
  `OpenCodeAdapter.canResume` is true); otherwise, or when the load fails,
  the host starts a new harness session and marks it with `continuesFrom`,
  which is the chat's restart boundary. A live multi-turn resume proof is
  the gate's, not this section's.
- **The cold-start ledger (S23, 2026-12-08, `aj-dev`, gateway 0.1.11).** With
  the image cached, a start reaches the console's `running` in 13.9 s
  (ocbox first start) / 7.1 s (wake) and 13.4 s / 7.4 s (hmbox); the pod's
  OpenShell bootstrap is the bulk of it (9.0-9.2 s `Scheduled` → agent
  container `Started`, volume attach ≤0.8 s). The session host boots in
  **0.26-0.50 s** after the exec, but the reconciler's 20 s channel grace
  puts `running → session channel open` at **21.1-21.8 s** in every row —
  61-75 % of the measured path. A chat session's ACP initialise was 7.03 s
  and the first answer 3.33 s after the message. Catalog pins are 321-471 MiB
  compressed (ocbox 445, hmbox 464). Evidence:
  `docs/project/spikes/S23-cold-start-latency.md`.
- **A `ws` send callback reports success as `null`, not `undefined`.** Node's
  `socket.write` callback and ws's forwarded send callback pass `null` on a
  flushed write; a `resolve(err === undefined)` predicate therefore reads
  every successful frame as a failure. The channel registry and the session
  host both did that, so every file send on a healthy channel resolved false:
  the routes answered `502 file_transfer_failed` while the frame had been
  delivered, and the delivered answer then found no pending request and
  closed the channel `4410 unexpected_frame` (#488, 2026-12-08). A test
  double that calls `cb()` (no argument) masks the class; call `cb(null)`.
- **A digest pinned to a moving tag can be garbage collected.** The CentOS
  Stream 10 index pinned in `images/base/Containerfile` (`abf577fc…`) was
  removed when the `stream10` tag moved on 2026-12-08: an authenticated
  manifest fetch answered 404 and every `harness-images` build failed at the
  base job. Re-pin to the tag's current index and verify its amd64 member
  (`fa5985a9…` / `c6855b54…` on that date) before a rebuild.
- **Sandbox DNS maps every name; the proxy denies by host + binary, not by
  name.** On 0.1.11 a sandbox resolves the console Route to `198.18.0.2`
  and `example.com` to `198.18.0.5` (`getent hosts`), yet `curl` to either is
  `Could not connect` — the host is reachable only through a rule admitting
  the calling binary. A browser row inside a sandbox therefore cannot load
  the console (its platform rule names the session-host binary only), and
  widening that rule for a browser would expose `/agent-channel/**` with the
  channel bearer substituted (substitution is endpoint-scoped, S18). Browser
  rows run on the workstation browser; #423 records the decision
  (2026-12-08).
- **A `git push https://…` connects as `git-remote-http`, not `git`.** git
  runs its transport helper as a separate process
  (`GIT_TRACE`: `run_command: git-remote-https …`), and the supervisor
  matches the **resolved real path** — live OCSF on `aj-dev` (0.9.0,
  2026-12-08): `DENIED /usr/libexec/git-core/git-remote-http(...) ->
  github.com:443 [reason:transparent_tcp_policy_denied]` while `curl` to the
  same host was allowed. A composed rule that lists only the harness's
  binaries therefore denies a save-point push even though `curl` works.
  #514 composes one rule for the memory remote's own host/port with
  `MEMORY_PUSH_BINARIES` (source `memory-remote`), at create/recreate and on
  `PUT /memory-remote` (live apply); the admin ceiling still applies.

## Telegram Bot API (S24, 2026-12-08)

- **The Bot API host is reachable from the dev container and answers
  `401 Unauthorized` for a bad token.** `curl
  https://api.telegram.org/bot123456:invalid/getMe` answered HTTP 401
  with `{"ok":false,"error_code":401,"description":"Unauthorized"}`
  (2026-12-08): DNS, TLS and the error shape a channel probe depends on.
- **Long polling and webhooks are mutually exclusive; updates live at
  most 24 h.** The API reference (fetched 2026-12-08) states: "There are
  two mutually exclusive ways of receiving updates for your bot - the
  getUpdates method on one hand and webhooks on the other"; `getUpdates`
  "will not work if an outgoing webhook is set up"; the offset must be
  recalculated after each response; and undelivered updates "will not be
  kept longer than 24 hours".
- **Inline `callback_data` is 1-64 bytes and a callback query carries
  the pressing user.** The `InlineKeyboardButton` field is "1-64 bytes";
  `CallbackQuery.from` is typed `User` / "Sender". A 32-byte base64url
  opaque nonce is 43 characters, so it fits without extra fields.
- **A bot cannot start a conversation.** "Bots can't start conversations
  with users. A user must either add them to a group or send them a
  message first" (`core.telegram.org/bots`, fetched 2026-12-08) — a link
  flow must have the user message the bot first.
- **Deep-link `start` payloads allow `A-Z, a-z, 0-9, _ and -`, up to 64
  characters** (`core.telegram.org/bots/features`, fetched 2026-12-08);
  the same page shows `https://t.me/<bot>?start=<param>` arriving as
  `/start <param>`.
- **Bulk sends are throttled at about 30 users/second.** The Bot FAQ
  (fetched 2026-12-08): "The API will not allow bulk notifications to
  more than ~30 users per second – if you go over that, you'll start
  getting 429 errors."

## Console-next and terminal colour (S25, 2026-12-08)

- **A second frontend must share the console's host.** The OIDC
  `redirect_uri` and the post-login redirect come from one
  `config.publicUrl` and `aj_session` is host-only
  (`apps/backend/src/auth/routes.ts:68`, `:240-248`); every unsafe API
  call and every `/term`/`/apps` upgrade checks `Origin`
  (`auth/plugin.ts:364-367`, `upgrade.ts:183`). A same-host path Route
  (`/next`) is the only no-backend-change delivery.
- **The console's remembered login return is client-side.** It is a React
  Router `<Navigate>` at `/` (`apps/frontend/src/App.tsx:70-73`,
  `lib/loginReturn.ts:11-33`), a history change that cannot load
  `/next/`; a second SPA needs a popup+poll or a one-branch console
  `window.location.replace` (or a backend `return` parameter) to come
  back after login.
- **tmux 3.4 is not configured to pass true colour by default.** No image
  sets a tmux config, and the default `terminal-features` has no `RGB`
  (`tmux` 3.4 `options-table.c:405-412`); the host `xterm-256color`
  terminfo has neither `RGB` nor `Tc` (`infocmp -x`). Check
  `tmux info | grep -E "RGB|Tc"` in a running agent; if absent, add
  `set -as terminal-features 'xterm*:RGB'` to a tmux config in
  `images/base`.
- **A theme contrast check needs text/fill roles.** The Red Hat theme's
  accent fill is 2.82:1 and its accent mark 4.03:1 on the background,
  while its 12 text pairs pass; a blanket all-pairs 4.5:1 check warns on
  fills and trains people to ignore it. Check the declared text pairs,
  and validate token values, not only presence (a deep merge only covers
  missing keys).
- **A served sandbox shell with its own CSP isolates agent HTML.** An
  `<iframe sandbox="allow-scripts">` loading `/next/sandbox.html`
  (served with `sandbox allow-scripts; default-src 'none'; ...`) and
  written via `document.write` gives an opaque origin: in Chromium
  `self.origin` is `null`, `parent.document`, `document.cookie`,
  `fetch('/api/...', {credentials:'include'})` and `top.location` are all
  blocked, while the report's inline scripts run (S25 prototype).
- **cxbox chat needs two facts the terminal hid.** (2026-12-09, #384) The
  Codex ACP adapter (`@zed-industries/codex-acp`) refuses `session/new` with
  `-32000 Authentication required` until the client sends `authenticate
  {methodId:'codex-api-key'}` after `initialize`; the env var alone is not
  enough. Codex also needs `$HOME/.codex/config.toml` with
  `model_provider=maas`, `[model_providers.maas] base_url` from
  `JUKEBOX_ANTHROPIC_BASE_URL` (fallback `JUKEBOX_LLM_BASE_URL`),
  `env_key=CODEX_API_KEY`, `wire_api=responses` — the `cxbox-session`
  wrapper writes it references-only and never overwrites an existing file.
  Its permission request offers ONE option `{optionId:'approved', kind:
  'allow_once'}` (deny is the client's `cancelled` outcome), `session/load`
  answers `{modes,configOptions}` without a `sessionId`, and `usage_update`
  carries context-window used/size, not tokens. Record:
  (the 384-wire2 run capture was scratch evidence; the durable wire-shape facts are in this bullet and S19.)
- **A platform provider's binaries live on the gateway profile, not only in
  the console.** (2026-12-09, #384) After a `HARNESS_BINARIES` change the
  console's composed rules are current, but a host bound to a platform
  provider (the MaaS endpoints) is gated by the PROVIDER profile's
  `binaries:` list, refreshed only by
  `./infra/dev-install/install.sh -p <params> profiles` (this updated
  `m8-cxbox-codex-maas`). `credential-profiles` does not cover platform
  providers (it reported `updated 0`). A sandbox's policy is fixed at
  create, so the visible proof is a FRESH agent after the refresh; an
  existing sandbox keeps the old allowlist forever.
- **The Claude Agent SDK's interactive CLI can stall where the CLI itself
  answers.** (2026-12-09, #385) `claude-code-acp@0.16.2` (Agent SDK 0.2.44,
  bundled `cli.js` 2.1.44, spawned as `node … cli.js` via
  `executable: process.execPath`) yields only `system init` and no model turn
  for 60 s under the MaaS proxy, while the image's own `claude` answers the
  same env in ~10 s (`-p` text and `--output-format stream-json`). The
  adapter's only auth method is `claude-login` (no env-var method, so no
  `authenticate` step), `session/new` returns models/modes and no
  `configOptions`, and its permission kinds are standard
  (`allow_always`/`allow_once`/`reject_once`). A chat row must not be
  declared until that mismatch is resolved; the egress list for it needs
  node (`/usr/bin/node-24`, `/usr/local/bin/node`) plus
  `/usr/local/lib/node_modules/@zed-industries/**`. Evidence:
  (the 385-wire run capture was scratch evidence; the durable wire-shape facts are in this bullet and S19.)
- **qwen is its own ACP server, and its file writes go through the client.**
  (2026-12-09, #386) `qwen --acp` (qwen-code 0.29.6) speaks ACP directly:
  `initialize` reports one authMethod `openai` (an env-var method — no
  `authenticate` call), `session/new` answers `{sessionId,
  _meta.generatedUi}`, `session/prompt` streams `agent_message_chunk` with
  usage under `_meta`, `tool_call`/`tool_call_update` with the standard
  kinds, a CLIENT `fs/write_text_file` request for file writes (so no
  `session/request_permission` for them; shell tools may still ask) and
  `stopReason` `end_turn`/`cancelled`; `session/load` answers modes. Its
  egress set is already node (`/usr/bin/node-24`, `/usr/local/bin/node`)
  plus `/usr/local/lib/node_modules/@qwen-code/**`, so the allowlist needs
  no change. (The 386-wire run capture was scratch evidence; the durable facts are in this bullet and S19.)
- **omp's ACP server needs the model flag, and its file writes go through
  the client.** (2026-12-09, #387) `omp acp` alone answers `end_turn` with no
  frames — omp selects no model unless `--model` is given, so the catalog
  command is the `ompbox-session` wrapper running `omp --allow-home --model
  "aiand/$JUKEBOX_LLM_MODEL" acp` (the terminal shim's form; the catalog
  cannot expand the env). `initialize` reports one authMethod, `agent`
  ("Use existing local credentials" — the provider env is present, so no
  `authenticate` call), `session/new` answers `{sessionId,
  configOptions:[mode]}` with `currentValue:'default'`, `session/load`
  reports `default` as "Standard ACP headless mode" (no other mode to pick,
  so no `session/set_mode`), file writes arrive as a CLIENT
  `fs/write_text_file` request (the host already answers it), `usage_update`
  carries context-window used/size and `stopReason` is
  `end_turn`/`cancelled`. (The 387-wire run capture was scratch evidence; the durable facts are in this bullet.)

## Mid-session GitHub access (S26, 2026-12-22 — desk verdict, live rows OWED)

Spike S26 asks seven questions about giving a running sandbox GitHub access mid-push
(see [S26](spikes/S26-mid-session-github-access.md)). The task forbade live
cluster use, so the spike records a **desk verdict** (no cluster touched) with six OWED live
rows on the stable cluster; Track 1 runs them. Provisional facts from static evidence only:

- The 0.1.11 CLI's `provider update --wait` is worded "for new processes" — the guarantee is
  not for an existing process's live connection. The SDK's `UpdateProviderRequest` +
  `credentialExpirationTimes` is the in-place path the token service uses for renewals
  (`token-service/renewal.ts`); the placeholder `openshell:resolve:env:<NAME>` is what lives
  in the sandbox env and the supervisor substitutes on the next authorized handshake (S18).
  A waiting `git` that retries with the placeholder after an `updateProvider` is expected to
  pick up the new value; a long-lived TLS session may not until it reconnects (Q1 fallback:
  first push fails, second succeeds).
- Anonymous clone of a public repo without a grant is expected to work (no helper invoked);
  a private push without a grant fails with GitHub's ordinary auth error (Q2).
- One installation token is valid on both `github.com:443` (basic) and `api.github.com:443`
  (bearer), but the shipped profile `github-https` authorizes only `github.com`; the owner-run
  `github-api` profile covers the REST leg. A single dual-host profile or two provider instances
  per agent from the same token are the two viable shapes (Q3 — ADR-021 picks one and documents
  the fallback).
- `git`'s `credential.useHttpPath=true` delivers `owner/repo` to the helper, which is invoked
  only when the remote demands credentials; the helper can block and then answer (Q4).

Deferred to live rows: wall-clock to first substituted request, behaviour of an established TLS
session across an update, dual-host vs two-instance choice, anonymous-clone path without a grant,
narrowed-token refusal on a second repo, Setup URL callback on update vs create, PAT parity across
both legs. Each behind the § Sandbox egress preflight, digests only, one sandbox at a time.

## GitHub access on demand (M43 code-verified 2026-12-23)

Desk-verified facts from #637/#638/#639 and the merged code on `dev`; live rows
are OWED on the stable cluster (no live cluster was touched for these):

- **One App, two paths.** The token service keeps the orchestra's
  installation-wide connection loop (chart-listed connections, `renew: true`
  default) and ALSO runs a per-agent path behind `tokenService.consoleUrl`
  (empty renders the pre-#637 object set). The per-agent path polls the
  console's `GET /internal/github-grants` with the OIDC client-credentials
  bearer the pod already carries; the console verifies `AUTH_DELEGATED_AUDIENCE`
  and the `AUTH_DELEGATED_CLIENTS` azp allow-list. A registry-only entry
  (`renew: false`) holds the App key and installation→key mapping without
  minting installation-wide.
- **The slot is `aj-github-<agentId>`.** Composed at sandbox create with a
  random non-functional sentinel and the `github-https` profile; the console
  never sets `GITHUB_TOKEN` itself — the profile's `env_vars` injects
  `openshell:resolve:env:…_GITHUB_TOKEN`; `JUKEBOX_GITHUB_AUTH=app|pat` is the
  non-secret mode fact the harness co-author hook reads. After a grant the
  token service calls `updateProvider` in place (same slot).
- **Narrowing rides the mint body.** The per-agent mint sends
  `repositories: [{id}]`; a grant outside the installation is refused by
  GitHub at mint time with a fixed code — never a token that overreaches. One
  installation per agent (the first wins); grants spanning two installations are
  logged (`multi_installation_split`) and the rest are skipped.
- **`GITHUB_TOKEN` is the one name; the shipped profile must agree.** The
  per-agent slot injects `GITHUB_TOKEN` and the image helper reads exactly
  that name; the shipped `github-https` profile declares
  `env_vars: [GITHUB_TOKEN]` since the #640 card PR merged (it declared
  `GIT_TOKEN` before). A profile `env_vars` rename does not migrate an
  existing provider's injected name; recovery is delete + re-create, and the
  gateway must re-import the profile after the change.
- **The console learns of changes by polling, not webhooks.** `github_pending_requests`
  rows expire after a bounded wait (`GITHUB_ACCESS_PENDING_WAIT_SECONDS`,
  default 120 s); the sweeper (`githubSweepIntervalMs` = wait/4, clamped 1–30 s)
  resolves timeouts to `not_possible`. Resolve order for a waiting request:
  grant write resolves synchronously; expiry → `not_possible`; selected-repo
  installations that have not recorded the repo answer `waiting_for_org_owner`.
- **`GET /user/installations` is the ownership proof.** The App OAuth
  round-trip (Setup URL → `/api/github/access/callback`) happens once; the
  one-time user token proves `installationId` belongs to the signed-in `sub`
  and is dropped immediately. `installationId` itself is stored (not a
  secret); the user token is never stored, logged or returned.
- **The agent acts as the App bot; the user is co-author.** Commits by the
  App-bot author carry `Co-authored-by: <JUKEBOX_GIT_COAUTHOR_NAME> <<JUKEBOX_GIT_COAUTHOR_EMAIL>>`
  via the harness hook; PAT mode skips the hook. The App cannot act as the
  user, cannot edit workflows, cannot read repository secrets, and its token
  does not cross repositories.
- **PAT is one-mode-per-agent and never stored.** Relayed once through the
  console into the same provider slot; never re-readable afterwards; removing
  it is one click; GitHub enforces revocation.
- **Audit carries ids only.** `github.grant`, `github.grant-remove`,
  `github.resolve` — never the repository name in a log line (the name is the
  card's echo, returned to the owner, never logged).
- **Open items.** Image rebuild + catalog repins (#639 owed), PAT relay card
  (#641), live rows + track 1 (#642). The `github-https` `env_vars` fix
  merged with the card PR (#683); the gateway still needs a profile re-import
  (`install.sh profiles`) on the next deployment.

### M43 docs and deployment facts (2026-12-23, refreshed 2026-12-23 after #683)

- The interactive path's two Secrets are created from files only: the App PEM for the token service (`tokenService.githubAppSecretName` / `keyDir`), the OAuth client secret for the console (`console.auth.githubApp.clientSecretSecretName` / `clientSecretSecretKey` / `clientSecretMountPath`). Neither value ever reaches a chart value or env; the console never sees the App key, the token service never sees the client secret.
- With `console.auth.githubApp.clientSecretSecretName` empty, nothing renders and `/api/github/*` answers 404 — a deployment without the App is byte-identical to pre-#638.
- `tokenService.consoleUrl` is the single switch for the per-agent path; empty renders the pre-#637 object set exactly. When it is set, both `console.auth.delegatedAudience` and `console.auth.delegatedClients` must be set or the render fails — the per-agent path polls the console's internal grants route with the pod's OIDC client-credentials bearer.
- `github-https` (shipped) authorizes github.com basic-auth for `git`/`curl` only and declares `env_vars: [GITHUB_TOKEN]` (since the #640 card PR; before that it declared `GIT_TOKEN`, which silently mismatched the per-agent slot and GitHub answered its ordinary 401). Re-import the profile (`install.sh profiles`) after any `env_vars` change — a rename never migrates an existing provider's injected name.
- The REST leg for `gh`/curl needs the owner-run `github-api` profile (`auth_style: bearer` on api.github.com), or `tokenService.dualHostProfile` (kept empty until the owed live row clears). One profile per connection; one token service deployment cannot serve both legs without a second profile and a second deployment.
- GitHub's Setup URL is visited after install AND after an installation update; the "Redirect on update" box makes the update case work. The console's callback owns `/api/github/access/callback`; configure the App's User authorization callback URL to exactly `https://<console-host>/api/github/access/callback`.
- Grants outlive the App: removing the App leaves recorded installations and grants behind; minting fails closed until the App is reinstalled.
- Not live-verified: every interactive row (Setup URL round-trip, waiting-git with a mid-push grant, second-repo refusal, PAT parity, three renewals, no value surfaces) — owner-run on the stable cluster only.
