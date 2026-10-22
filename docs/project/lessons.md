# Lessons — verified facts from Phases 0–2

What the first part of the project taught us about the gateway, the
cluster and the images. Everything here was observed live (or, for
tooling and code-level facts, reproduced locally), not assumed.
Phase 3 builds on these facts; the code that produced them was largely
retired (see [`overall-plan.md`](overall-plan.md)). Spike records in
[`spikes/`](spikes/) hold the full evidence; ADRs hold the decisions.

## Stack pinned on the dev cluster

| Component | Version |
|---|---|
| OpenShift | 4.21.35 (single node, OVN-Kubernetes, ODF CephFS RWX) |
| Agent Sandbox controller | v1.0.6 |
| OpenShell gateway / supervisor / runtime / CLI | 0.1.3 |
| `openshell` namespace SCC uid range | 1000790000/10000 |
| Keycloak | platform-side RHBK operator instance (realm `agents-jukebox`) |

## OpenShell gateway behaviour

- **Deterministic requestIds are at-most-once for 24 h.** A create/stop/
  start whose requestId was admitted but never reached a replayable
  success is poisoned for the window: `admitted but has no confirmed
  replayable success`, `stale replay`, `no longer replayable` (all
  surface as gRPC errors the backend maps to 502). Recovery is a fresh
  requestId: the backend retries once with a non-deterministic id
  ("bump-once", #60–#62). Derive requestIds from fields that change when
  the intent changes (ADR-009 §2, amended for agents).
- **Providers must exist before the create that references them.** A
  create naming a missing provider fails, and its requestId is consumed
  (see above).
- **No template Update RPC.** Template changes are delete + re-create.
  Phase 3 drops templates and uses the inline create spec, which S6
  showed produces an identical pod (image, resources, mounts, policy).
- **Template path rejects `spec.environment`**; only the inline path
  carries per-create env. This is why per-agent env forces the inline
  path.
- **Any mount under `/sandbox` replaces the default workspace PVC** for
  that sandbox (S4). Caller PVC mounts require `allow_driver_config=true`
  and the PVC labels `openshell.ai/sandbox-attachable=true` plus the
  workspace label; unlabeled PVCs are rejected when resource admission is
  on.
- **Driver `HOME` is `/sandbox`** on the Kubernetes path (S2). Harness
  state dirs do not pre-exist; grant them (or `/sandbox`) in
  `read_write`.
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
- The gateway's provider-refresh worker logs `watched_count=0` on this
  install (static-credential providers only); harmless.
- **The OpenShell chart is namespace-portable** (0.1.3): its certgen hook
  creates `openshell-server-tls`/`openshell-client-tls` in the release
  namespace with SANs `openshell.<namespace>.svc[.cluster.local]`,
  sandboxes default to the release namespace, and its cluster-scoped
  ClusterRole/Binding are suffixed `-<namespace>`, so a second gateway
  release in a fresh namespace does not collide. Its
  `checksum/gateway-config` annotation rolls the gateway on a
  `gatewayConfig` change (rendered locally with `helm template`, #76).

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
- Kata runtime class: plumbing works, runtime unavailable on this cluster
  (S9 no-go).
- Image pulls of the ccbox images take ~2 min cold; a sandbox is `ready`
  in ~45 s warm; stop takes ~9 s.

## ccbox images

- `/home/coder` ships `0700 coder:1000`; OpenShell execs as an arbitrary
  uid with no sudo, so the `claude` binary under `/home/coder/.local` was
  not executable (S8 gotcha 1). This is why no harness ever ran through
  the console in Phases 0–2. Fix at the image level (M6 6.1): the user
  owns `guimou/ccbox`.
- Per-harness firewall allowlists exist in ccbox
  (`firewall-domains-<harness>.txt`); they are the natural egress
  baseline per harness.
- All five harnesses read a repo-root `AGENTS.md` natively (Claude Code
  since v2.1.277, Qwen, OpenCode, Codex, omp).
- Tags validated 2026-10-13 (digests in git history of `status.md` at
  `f917a4dc`): ccbox 2.1.296, ocbox 1.19.0, qcbox 0.25.1, cxbox 0.162.1,
  ompbox 18.10.1.

## Process

- Pinning versions and digests in the chart, and bumping them with the
  code, avoided "which image is live" confusion; keep doing it.
- Spike-before-build worked: every assumption that was spiked held or was
  corrected cheaply. The assumption that was never spiked (the harness
  runs as the sandbox uid) is the one that stayed broken.
- Milestones of 3–8 issues with a plan revised by the user before
  execution worked for M0–M3; M4–M5 skipped the plan step and drifted.
- Status is disposable: history belongs in git and CHANGELOG, facts worth
  keeping belong here.
- turbo 2 runs tasks in Strict env mode: an env var a task needs (e.g.
  `TEST_DATABASE_URL`) must be listed in `turbo.json` or it is silently
  filtered (installed turbo docs).
- Helm renders `NOTES.txt` only from `templates/`; at the chart root it is
  silently ignored (found in #72, confirmed with a local
  `helm install --dry-run`).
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
- A bash here-string always appends a newline (`cat <<< abc | od -c` →
  `a b c \n`), and `oc`/`kubectl create secret --from-file=k=/dev/stdin`
  stores the bytes verbatim (both reproduced locally, `kubectl
  --dry-run=client`, #76 review). The sclorg PostgreSQL image and the
  console's gateway client-secret reader (`gateway/client.ts`) use the
  value untrimmed (only `readSecretFile` trims), so a here-string Secret
  mismatches the DB password and the gateway client secret. Pipe with
  `printf '%s'` or `tr -d '\n'` instead.
- PatternFly 6.6.1 `NavItem` clones a single React element child (e.g. a
  router `Link`), adding the nav-link class, `pf-m-current`,
  `aria-current="page"` and its select handler itself (dist `NavItem.js`
  `renderClonedChild`; covered by `App.test.tsx`) (#75).
- `@agents-jukebox/shared` is only resolvable by its built `dist/`
  output; `pnpm dedupe --check` re-resolves the whole lockfile and 401s
  on `@nvidia/openshell-sdk` without a GitHub Packages token, but `pnpm
  install --frozen-lockfile --prefer-offline` validates the committed
  lockfile without it (#75).
