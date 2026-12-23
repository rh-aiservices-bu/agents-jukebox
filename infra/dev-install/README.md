# infra/dev-install — reproducible dev-environment install recipe

Brings up one namespace holding a Keycloak realm, an OpenShell gateway
release, the agents-jukebox console release and seven platform provider
profiles — the full stack behind
`docs/architecture/overview.md`, reproducibly, on a fresh OpenShift
cluster or a fresh namespace on an existing one.

Every step converges: it reads the live state, diffs it against what
this recipe wants, and either changes nothing (prints `unchanged`) or
makes the minimal change (a realm-resource `PUT`, a `helm upgrade
--install`, …). Running `./install.sh all` twice in a row with nothing
else changed is the idempotency check — the second run should print
`unchanged` at every step.

`unchanged` for a Helm step means the release's **deployed** revision
carries the same values and chart. A failed latest revision never
short-circuits: the retry runs `helm upgrade --install` and reports
Helm's own error, instead of claiming success while the pod still runs
the previous image (#323). If that retry fails with
`Apply failed … conflict with "<field manager>"`, an earlier
`kubectl set image`/`patch` left a foreign field manager on the object;
the recovery is to hand ownership back before re-running the step
(`kubectl apply --server-side --force-conflicts --field-manager=helm`,
or Helm's `--take-ownership`). The recipe does not pass `--take-ownership`
itself yet: its no-op behaviour on a clean release has not been verified
live.

## Prerequisites

- An OpenShift cluster, with an `oc` session that passes `oc auth can-i
  '*' '*' --all-namespaces` (the gateway chart creates a cluster-scoped
  ClusterRole/ClusterRoleBinding — a project-admin session is not
  enough), and a Keycloak instance already running somewhere reachable
  from your shell and from the cluster (this recipe never deploys
  Keycloak — ADR-007, amended).
  The session must be reachable from the shell that runs
  `install.sh`: export `KUBECONFIG=<path>` or run `oc login` first —
  every step fails loud up front if neither is true (#95).
- `oc`, `helm` (>=3.14), `jq`, `yq` (v4), `curl`, `base64`, `sha256sum`,
  `diff` — `install.sh check` verifies these are present and fails
  closed if any are missing. `shellcheck` is a CI-only requirement
  (quality gate), not something `install.sh` itself needs.
- The `openshell` CLI **0.1.11**, for the one step this script cannot do
  itself (see Providers below; log in with the `openshell-client-tls`
  trust anchor, no `--gateway-insecure`).

## 1. Params file

Copy `params.env.example` to `.dev-install/<ns>.env` (gitignored — see
`.gitignore`'s `.dev-install/` entry) and fill in your values, or point
`-p` at your own copy anywhere on disk. Every key is documented in the
example file. Local dev-server logs may go to `logs/` and are never committed.

```bash
mkdir -p .dev-install
cp infra/dev-install/params.env.example .dev-install/my-ns.env
# edit .dev-install/my-ns.env
export AJ_NS=my-ns   # so install.sh finds .dev-install/my-ns.env by default
```

### A second, stable instance (#400/M39, own cluster)

The stable instance runs on its **own cluster** with its **own Keycloak**
(2026-12-16 decision — own cluster + 0.10.1; 0.10.0 lacks #581). Deploy
Keycloak first via `docs/operations/stable-keycloak-runbook.md` (ADR-007:
no chart manifest, no new `install.sh` step), then start from
[`params.stable.env.example`](params.stable.env.example) (pinned
`0.10.1@sha256:…`; `CONSOLE_DIGEST` required) and run
[`stable-commands.sh`](stable-commands.sh) — it prints the ordered
`install.sh` commands **including** the `controller` step (own cluster,
not shared), then [`check-stable.sh`](check-stable.sh) (suffix optional
— separate realm). See
[`docs/architecture/deployment.md`](../../docs/architecture/deployment.md)
§ Two instances — stable on its own cluster, and the
[stable backup runbook](../../docs/operations/stable-backup-runbook.md)
/ [live-rows ledger](../../docs/operations/stable-live-rows.md).

## 2. Preflight

```bash
./infra/dev-install/install.sh check
```

Lists every failure it finds (tools, cluster access, storage classes —
including that the RWX class binds Immediately, required by the #79
per-agent volumes — disk pressure, the console image tag, Keycloak
reachability) and exits 1 if there's anything to fix. Fully read-only.

## 3. Bring up the stack

```bash
./infra/dev-install/install.sh all
```

Runs, in order: `check`, `namespace`, `controller` (Agent Sandbox
controller CRD/Deployment), `gateway` (OpenShell gateway chart
`openshell-0.1.11` from `quay.io/ai-openshell`, no OIDC yet), `realm`
(Keycloak realm/clients/mappers/groups, reconciled through the admin API
— never `partialImport`, which would regenerate the gateway client's
secret; every run also converges the confidential
`agents-jukebox-console-web` client, and with
`CONSOLE_CLIENT_CONFIDENTIAL=true` it copies that client's
Keycloak-generated secret into the console client Secret while
`agents-jukebox-console` stays public for the CLI device grant),
`oidc-secret` (relays the gateway client's secret into a Kubernetes
Secret), `oidc-enable` (re-converges the gateway chart with OIDC turned
on), `console-secrets` (generates the PostgreSQL and session secrets if
absent), `console` (the agents-jukebox console chart).

After a gateway upgrade, run `profiles` before any provider work: the
upgrade loses the gateway's provider catalog, and editing a reference
profile YAML alone does not update it (`providers.md`).

The `console` step also renders a per-user agent cap, a kept-volume bound
and, by default, a namespace storage `ResourceQuota` named
`agents-jukebox-storage`
(#139/#143): `AGENT_MAX_PER_USER` (default 5, 0 = no cap; admins are
exempt from their own agents), `AGENT_MAX_KEPT_VOLUMES_PER_USER`
(default 5, 0 = no bound — the PVCs kept by `deleteData=false` deletes,
purgeable under Agents → Kept volumes) and `STORAGE_QUOTA_ENABLED`/
`STORAGE_QUOTA_PVCS`/`STORAGE_QUOTA_STORAGE` (default enabled, 30 PVCs,
300Gi) in your params file — see `params.env.example` for the sizing
formula, which must account for the PostgreSQL and gateway PVCs as well
as agent volumes (kept volumes included). Both per-user bounds are the
boot seed of the DB `quotas` singleton: an administrator can change them
at runtime in Administration → Quotas, and the edit survives restarts.
Set `STORAGE_QUOTA_ENABLED=false` to skip the quota
entirely; re-running `install.sh console` after lowering it, disabling
it, or rolling back the release removes or shrinks the quota object
(it is chart-owned, so `helm uninstall` removes it too).

It then continues straight through `settings`, `profiles` and `verify` —
none needs provider credentials to exist — and always prints a pointer to
`providers.md` at the end, as a reminder of where to add providers if
you haven't yet. This script never touches a provider credential
itself (invariant 3, ADR-012).

The same `console` step writes two more keys into
`console-values.yaml`: `postgresql.networkPolicy.enabled` (default
`true`, from `POSTGRESQL_NETWORK_POLICY_ENABLED` — the console-only
ingress NetworkPolicy for the in-cluster PostgreSQL, M16/#100) and, when
`POSTGRESQL_CA_SECRET` is set, the `postgresql.caSecret.{name,key}` pair
(`POSTGRESQL_CA_SECRET_KEY`, default `ca.crt`, #107). Both are
params-file keys rather than `--set` flags, so they survive the step's
`--reset-values` converge; `params.env.example` documents them
(`docs/architecture/deployment.md` § Ingress NetworkPolicy and
§ Private CA for an external PostgreSQL have the details).

### Confidential console client (opt-in)

`CONSOLE_CLIENT_CONFIDENTIAL` (default `false`) selects which Keycloak
client the console authenticates as, so the backend's
`client_secret_basic` exchange (RFC 6749 §2.3.1) can be exercised for
real instead of remaining unit-test-only.

The realm always carries two console clients (`realm` reconciles both on
every install, flag or no flag):

- `agents-jukebox-console` — public, always. The console uses it when
  the flag is off, and the `openshell` CLI's device grant uses it in
  both states (it carries the device-grant attribute and the gateway
  audience mapper).
- `agents-jukebox-console-web` — confidential (`client-secret`,
  standard flow only, no service account, no device grant). The console
  authenticates as it when the flag is on.

With the flag `true`:

- `realm` leaves `agents-jukebox-console` public and reads the secret
  Keycloak generated for `agents-jukebox-console-web`
  (`GET /clients/{id}/client-secret`) into Secret
  `agents-jukebox-console-client` key `client-secret` — create, or patch
  only when the value differs. Keycloak owns the value; the recipe never
  pushes one into it (a `PUT` on that endpoint 404s on RHBK and a
  `secret` field in the client representation is ignored,
  `docs/project/lessons.md`). If the read comes back empty the step
  rotates once (`POST` on the same endpoint) and uses that value. The
  value only ever moves by pipe, never argv, a file or a log line.
- `console` renders `console.auth.clientId: agents-jukebox-console-web`
  plus `console.auth.clientSecret.{secretName,secretKey}`, so the chart
  mounts the Secret and the backend authenticates with HTTP Basic.
- `verify` asserts, secret-free, that the web client is confidential,
  that the Secret key exists, that it holds the web client's **current**
  Keycloak secret (byte-for-byte — a Secret left behind by an earlier
  install fails naming `install.sh realm console`, the step that owns
  the value), and that `agents-jukebox-console` is still public.

Order matters: `realm` must run before `console` because it owns the
Secret — use `./install.sh realm console`, or `all`; between the two a
running console can pair the old client id with the new Secret until the
rollout completes. A Keycloak-side drift is no longer drift: the
Credentials tab's *Regenerate* on `agents-jukebox-console-web` is picked
up by the next `./install.sh realm`, which patches the Secret and
restarts the console (the backend reads its secret file once at
startup). To recreate a deleted Secret from Keycloak's current value,
run `./install.sh realm` (optionally followed by `console`); deleting
the Secret does not rotate anything — a rotation is the Keycloak-side
*Regenerate*.

The `openshell` CLI needs no client secret in either state: it always
registers the public `agents-jukebox-console` client (see `providers.md`
step 2). Setting the flag back to `false` and re-running `realm console`
renders the public client id again and stops mounting the Secret; the
Secret and Keycloak's stored web-client secret stay behind, unused.

## Pre-pulling harness images (#509, opt-in)

`install.sh` never writes `prepull.*`: caching the harness catalog pins on
every node is an owner decision (node disk — ~2.5 GiB for the six shipped
pins). The chart renders one DaemonSet when the release is installed with
your own values overlay carrying the current digest-pinned pins. See
[`docs/architecture/deployment.md` § Pre-pulling the catalog pins](../../docs/architecture/deployment.md#pre-pulling-the-catalog-pins-509)
for the current pins, the command that re-reads them from
`DEFAULT_HARNESS_CATALOG`, and the verify steps. The live cold-node row
stays OWED without a fresh node.

Note the recipe's own converge: `install.sh console` re-runs
`helm upgrade --install --reset-values` from its generated values file, so it
drops a manually applied `prepull` overlay (and with it the DaemonSet). Apply
the overlay after the recipe's last console run — or turn it on in place with
`helm upgrade --reuse-values -f prepull-values.yaml` — and expect a later
`install.sh console` to remove it again.

## 4. Providers (user-only)

Follow **[`providers.md`](providers.md)** yourself, in your own shell.
This script never creates, reads or relays a provider credential.

## 5. Finish and verify

```bash
./infra/dev-install/install.sh all
# or, equivalently once providers exist:
./infra/dev-install/install.sh settings profiles verify
```

`verify` checks pods are Ready, the console Route is Admitted, the
gateway log shows OIDC enabled, `/api/health` is 200, `/api/auth/me` is
401 unauthenticated, `/api/auth/login` redirects to Keycloak, and
`profiles` are reported 7/7 in sync (via the console's own ops CLI —
`./install.sh` never talks to the gateway's SDK directly). With
`CONSOLE_CLIENT_CONFIDENTIAL=true` it also asserts, secret-free, that
`agents-jukebox-console-web` is confidential (`publicClient=false`),
that Secret `agents-jukebox-console-client` has its `client-secret` key
**and holds the web client's current Keycloak secret** (compared
byte-for-byte through pipes, never printed — a stale Secret from an
earlier install fails naming `install.sh realm console`), and that
`agents-jukebox-console` is still public for the CLI device grant.
It exits 1 and lists everything outstanding if anything is off.

On an install from before #80, the gateway still holds the six retired
sandbox templates (`ccbox-worker`, `ocbox-worker`, `qcbox-worker`,
`cxbox-worker`, `ompbox-worker`, `repos-clone`) — agents now create
their sandboxes inline, so nothing references them, but no automated
step prunes them (ADR-014 amended, D8: the dev cluster this landed on
was torn down the same week, so a prune step was not worth adding).
On a long-lived install, delete them once by hand:

```bash
for t in ccbox-worker ocbox-worker qcbox-worker cxbox-worker ompbox-worker repos-clone; do
  openshell sandbox template delete "$t"
done
```

A namespace upgraded from a release that still rendered `repos-pvc` also
keeps that orphaned claim; its cleanup is in
`docs/architecture/deployment.md` (Upgrading a release that rendered
`repos-pvc`).

### Manual acceptance (not automated)

- Log in through the console's Route in a browser as the Keycloak test
  user (or your own admin-group user) and confirm the SSO round trip.
- To live-verify owner/shared-user/stranger paths (runtime-action 403s, stranger 404s — 8.5/#81), set
  `TEST_USERS_NONADMIN` and log in as one of those usernames too: it is
  a non-admin member of `agents-jukebox-users` only, so it exercises
  the 403/404 paths a `TEST_USER` admin never hits.
- Create an agent for each of the five harnesses, Start it, and confirm
  it reaches `running` (#80 — agents replace the launch-flow sandboxes
  this step used to create).
- Confirm a sandbox can reach `github.com` (git over HTTPS) and the MaaS host
  for its own harness, and nothing else (filesystem/network policy —
  invariant 2).
- One prompt per harness, typed in the browser terminal. Run them one
  harness at a time, not concurrently (DiskPressure on a single dev
  node with five ~5 GB images, `docs/project/lessons.md`). The M6 live
  acceptance log is on
  [#70](https://github.com/rh-aiservices-bu/agents-jukebox/issues/70).
  Expected results:
  - **ompbox:** omp opens a 5-step first-run setup wizard before the
    prompt. Press Ctrl-C (or Esc) once to skip it; the MaaS model is
    already selected. Anything typed while the wizard is up lands in
    its provider search box.
  - **ocbox:** answers and runs a tool call.
  - **cxbox:** codex first asks whether to trust the repo folder
    (Enter). A plain prompt answers, but a tool-call turn hangs
    (MaaS `/v1/responses`,
    [#125](https://github.com/rh-aiservices-bu/agents-jukebox/issues/125));
    press Esc to interrupt.
  - **qcbox:** its provider must expose `OPENAI_API_KEY`
    ([`providers.md`](providers.md) §4; §4b when upgrading a pre-#70
    install, where it was `QWEN_API_KEY`). Verified live on
    2026-10-23: the interactive `qwen --auth-type openai` path answers
    a prompt and runs a tool call.
  - **ccbox is expected to hang**: MaaS's `/v1/messages` stream never
    sends its terminating chunk, so Claude Code waits past any
    reasonable timeout (#70, spike S-C). This is a known limitation,
    not an install failure — see `docs/project/lessons.md`; follow-up
    [#124](https://github.com/rh-aiservices-bu/agents-jukebox/issues/124).

## Re-running

Every step is safe to re-run, any number of times, in any combination
(as long as you run them in the documented order — `realm` before
`oidc-secret`, `console-secrets` before `console`, and so on).
`./install.sh all` itself is the normal way to pick back up after
fixing something `check` or `verify` flagged.

An existing namespace crossing the M16 full-path group-claims cutover has
a stricter order than that list: `realm` (the mapper flip) **before**
`console`, with the session-signing Secret rotated in between — the
order, the rotation command and the mixed states to avoid are in
`docs/architecture/deployment.md` § Full-path group claims cutover.

## Upgrading from a 0.3.x install

The chart's `console` release is converged with `helm upgrade --install
--reset-values` (not `--reuse-values`), so a change to any
`console-values.yaml` key this recipe sets always takes effect — it
never silently keeps a stale value from a previous install. If you've
been running a pre-dev-install 0.3.x deployment by hand with different
values, review `.dev-install/console-values.yaml` after running
`console` once and reconcile anything you were relying on that this
recipe doesn't set.

Such a namespace also crosses the full-path group-claims cutover: run
`realm` before `console`, and either rotate the session secret between
them or accept the bounded stale-session window `install.sh all` leaves —
see `docs/architecture/deployment.md` § Full-path group claims cutover.

## What this never does

- Never prints, logs, or writes a secret value anywhere but the
  gitignored 0600 test-user password files (ADR-014): one for
  `TEST_USER`, keyed on the namespace (one admin test user per
  namespace per checkout), plus one per `TEST_USERS_NONADMIN` username,
  keyed on namespace and username (#147). Changing `TEST_USER` and
  re-running `realm` against the same namespace creates the new
  Keycloak user but then dies writing the password, because the old
  namespace's password file is still there; see the `TEST_USER` and
  `TEST_USERS_NONADMIN` comments in `params.env.example`.
- Never deploys or manages Keycloak itself (ADR-007, amended) — only
  configures the one realm, through its admin API.
- Never creates provider credentials (invariant 3, ADR-012) — see
  `providers.md`.
- Never touches anything outside the namespace(s) named in your params
  file plus `agent-sandbox-system` (the controller's fixed namespace).
