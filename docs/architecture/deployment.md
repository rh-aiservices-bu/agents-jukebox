# Deployment — agents-jukebox

This is the install runbook. One install = one namespace holding the
OpenShell gateway release and the console release. Following
[§ Install order](#install-order) top to bottom in a fresh namespace
reaches a working login. Cluster-wide prerequisites below are installed
once per cluster, not per namespace. See the [architecture overview's
Deployment topology](overview.md) section for the conceptual picture.

## Console topology

One namespace `$NS` holds:

- the gateway release `openshell` (StatefulSet/Service `openshell`, gRPC
  on 8080 h2+TLS; the certgen hook creates `openshell-client-tls` in this
  namespace; sandboxes run in the same namespace);
- the console release `agents-jukebox` (ServiceAccount, Role,
  RoleBinding `agents-jukebox-console`; ConfigMap
  `agents-jukebox-shared-env`; PVC `repos-pvc`; Services
  `agents-jukebox-console` (3000) and `agents-jukebox-postgresql` (5432);
  Deployment `agents-jukebox-console` (container `console`, probes
  `/api/health`); StatefulSet `agents-jukebox-postgresql`; Route
  `agents-jukebox`) — one image
  `quay.io/rh-aiservices-bu/agents-jukebox:<tag>` serving `/api/*`, the
  `/term/<name>` websocket and the built SPA (SPA fallback for other GET
  paths, hashed `/assets/*` cached immutable, `index.html` `no-cache`).
  Values live under `console.*`; a stale `backend.*`/`frontend.*` overlay
  fails the render.

Traffic:

- browser → Route → console;
- browser **and** console pod → Keycloak issuer (discovery, token
  exchange, JWKS) — the issuer host must resolve and be reachable both
  from a browser and from inside the cluster;
- console → gateway gRPC with the mTLS client cert **and** the OIDC
  bearer (client credentials of `agents-jukebox-gateway`);
- console → PostgreSQL 5432;
- console → Kubernetes API (`get` on the shared-env ConfigMap only,
  `console-role.yaml`).

Mounted Secrets (file paths, invariant 3 — never a value):

| Secret | Mounted at |
|---|---|
| `openshell-client-tls` | `/etc/openshell-client/*` |
| `agents-jukebox-oidc` | `/etc/openshell-oidc/client-secret` |
| `agents-jukebox-postgresql` (or `agents-jukebox-db-url`) | `/etc/agents-jukebox-db/*` |
| `agents-jukebox-session` | `/etc/agents-jukebox-auth/session-secret` |
| `agents-jukebox-console-client` (confidential only) | `/etc/agents-jukebox-auth/client-secret` |

Single-replica: the session is an HttpOnly signed cookie (not
server-side state) and `/term` upgrade tickets live in an in-memory,
per-pod store — both are safe only because the console is ONE replica
(`replicaCount: 1`). Scaling to more than one replica needs a shared
ticket store (#101); not built here.

`repos-pvc`: the Phase 0–2 shared claim is still rendered (retired by
ADR-010, removed in M8 item 8.7).

## OLM operators

Operators installed through OpenShift OperatorHub/OLM (cluster built-in
OLM/package-server is listed for completeness):

| Operator | Version (observed) | Purpose |
| --- | --- | --- |
| cert-manager operator | `v1.20.1` | Installed on the dev cluster; not required by either chart's defaults (the console Route is edge TLS with the router certificate; the gateway's certgen hook issues its mTLS Secrets) |
| Red Hat Build of Keycloak operator | `v26.4.16-opr.1` | The Keycloak IdP (namespace `keycloak`) — configuration companion: the [Keycloak configuration guide](keycloak-configuration.md) |
| OpenShift Data Foundation operator suite | `v4.20.19-rhodf` | The RWX CephFS storage class the repos PVC requires (see [Storage classes](#storage-classes)) |
| OpenShift OLM/package-server | cluster built-in | Operator lifecycle for the above |

## Not OLM operators

These components are NOT OLM operators — they install via a kubectl
manifest or a Helm chart and are documented separately from the list
above. Versions observed 2026-10-10 (spike
[S5](../project/spikes/S5-openshift-admission.md)); OpenShell upgraded to 0.1.5
on 2026-10-22 (#109):

| Component | Version (observed) | Install method |
| --- | --- | --- |
| Agent Sandbox controller | `registry.k8s.io/agent-sandbox/agent-sandbox-controller:v1.0.6` (CRD `sandboxes.agents.x-k8s.io/v1beta1`) | `kubectl apply -f sandbox.yaml` from the release — the one-time install spike #1 (S5) does. **Alternative, not validated here:** on OpenShift AI 3.5 the Red Hat build of Agent Sandbox is an OLM Subscription (`agent-sandbox-operator`, channel `preview-0.9`, same CRD group); the AgentOps workshop runs the gateway on it. Install one or the other, never both |
| OpenShell gateway | `helm-chart-0.1.5` (OCI `ghcr.io/nvidia/openshell/helm-chart`; gateway/supervisor/sandbox-runtime images 0.1.5) | Helm chart, one release per namespace — § Install order step 3 |
| `openshell` CLI | 0.1.5 | Linux musl tarball from the GitHub release |

Network prerequisite: OVN-Kubernetes is the CNI — it enforces the
per-sandbox `NetworkPolicy`, a hard OpenShell requirement (verified by
spike S5).

## Optional: Kata runtime class (OpenShift sandboxed containers)

The OpenShift sandboxed containers operator (Kata runtime class) is
**OPTIONAL** — only if the S9/#11 defense-in-depth hardening path is
wanted. Spike [S9](../project/spikes/S9-kata-runtime-class.md) recorded a
no-go on the current cluster (KubeVirt node, not bare metal — the
operator's own CSV requirements exclude it), while the
`pod.runtime_class_name` driver plumbing verified go: a sandbox template
may carry the class per-create once a target cluster exposes a Kata
`RuntimeClass`. Do not install the operator on a cluster where it would
breach node etiquette (see S9 §1).

## Storage classes

| Class | Provisioner | Required for |
| --- | --- | --- |
| `ocs-external-storagecluster-cephfs` | ODF (CephFS) | The shared repos PVC — the RWX class both the S4 repos-PVC mount and the chart's `reposPvc.storageClass` require (`infra/helm/agents-jukebox/values.yaml`) |

## Prerequisites

- **Access**: cluster-admin (or an equivalent cluster-scoped grant) on
  the target cluster. Step 0 reads the cluster-scoped
  `ingresses.config.openshift.io`; step 1 reads CRDs/StorageClasses;
  step 3's gateway chart creates a ClusterRole/ClusterRoleBinding
  (`openshell-node-reader-$NS`, see
  [§ Fresh-cluster gotchas](#fresh-cluster-gotchas)). A project-admin
  alone fails at steps 0, 1 and 3 with `Forbidden`.
- **CLI tools**, on whichever machine runs each step: `oc`, `helm`
  ≥ 3.8 (OCI registry support, needed by steps 3 and 5), `podman`
  (only for the step-6 host fallback), `jq`, `openssl`, `curl`.
- **Not every step is the same shell.** Steps 0, 1, 2, 3, 5, 7 and 8
  are `sh` blocks meant to run top to bottom in one shell, with the
  variables exported in step 0 still in scope. **Step 4 is a Keycloak
  admin-console (UI) task** — there is no shell block to paste. **Step
  6 (image build/push) is a GitHub Actions dispatch** (or a release
  tag push), not a shell block; only its host fallback needs `podman`
  and registry credentials on a machine, and even that fallback needs
  nothing from step 0 beyond `$TAG`. **Step 9 is a link** to
  [§ Fresh-namespace walk-through](#fresh-namespace-walk-through), not
  a shell block.

## Install order

### 0. Variables

Fill in `ISSUER` (the Keycloak realm issuer; `oc -n keycloak get
routes`) and `TAG` (the image tag from step 6) before running this
block — the `${VAR:?…}` guards fail loudly instead of running with an
empty or literal placeholder value:

```sh
export NS=aj-fresh   # change me: the namespace to create; gateway and console share it
export APPS="$(oc get ingresses.config.openshift.io cluster -o jsonpath='{.spec.domain}')"
export ISSUER="${ISSUER:?export ISSUER=https://<keycloak-route-host>/realms/agents-jukebox first}"
export TAG="${TAG:?export TAG=<pushed image tag, see step 6> first}"
export PUBLIC_URL="https://agents-jukebox-$NS.$APPS"   # <route.name>-<namespace>.<apps-domain>
curl -fsS "$ISSUER/.well-known/openid-configuration" | jq -r .issuer   # must print $ISSUER exactly
```

The console rejects a discovery `issuer` that differs from
`AUTH_ISSUER`.

### 1. Cluster prerequisites (once per cluster)

Check only — these are cluster-wide, not per namespace:

```sh
oc get storageclass ocs-external-storagecluster-cephfs
oc get crd sandboxes.agents.x-k8s.io
```

Plus the RHBK realm per [§ Keycloak](#4-keycloak-ui-step) below. See
[§ OLM operators](#olm-operators), [§ Not OLM operators](#not-olm-operators)
and [§ Storage classes](#storage-classes) for what each check depends on.

### 2. Namespace and SCC uid

```sh
oc new-project "$NS"
export UID0="$(oc get namespace "$NS" -o jsonpath='{.metadata.annotations.openshift\.io/sa\.scc\.uid-range}' | cut -d/ -f1)"
echo "$UID0"   # first uid of the namespace range, e.g. 1000790000 for openshell
```

### 3. OpenShell gateway

```sh
helm install openshell oci://ghcr.io/nvidia/openshell/helm-chart \
  --version 0.1.5 \
  --namespace "$NS" \
  --set server.drivers.kubernetes.allowDriverConfig=true \
  --set podSecurityContext.fsGroup=null \
  --set securityContext.runAsUser=null
oc -n "$NS" rollout status statefulset/openshell --timeout=5m
oc -n "$NS" get secret openshell-client-tls   # created by the chart's certgen hook
```

See [§ Fresh-cluster gotchas](#fresh-cluster-gotchas) for why the SCC
values are nulled. This step needs a cluster-scoped grant (see
[§ Prerequisites](#prerequisites)): the chart creates a
ClusterRole/ClusterRoleBinding (`openshell-node-reader-$NS`), so run it
as cluster-admin, or have one pre-create those objects.

### 4. Keycloak (UI step)

Follow [`keycloak-configuration.md`](keycloak-configuration.md) for the
realm and both clients. For this namespace, add to the console client:

- Valid redirect URI `$PUBLIC_URL/api/auth/callback`
- Valid post-logout redirect URI `$PUBLIC_URL/`
- Web origin `$PUBLIC_URL`
- Advanced → Proof Key for Code Exchange Code Challenge Method = `S256`
  (once per client, not per namespace — see
  [`keycloak-configuration.md` § Console client](keycloak-configuration.md#console-client-agents-jukebox-console):
  the impact on the `openshell` CLI's headless device grant and its
  optional interactive browser login is unverified for both — verify
  on cluster before enforcing this in a namespace used for CLI login)

and make sure the `agents-jukebox-admins` group exists and the groups
mapper has *Add to ID token* on.

```sh
printf '%s\n' "$PUBLIC_URL/api/auth/callback" "$PUBLIC_URL/" "$PUBLIC_URL"
```

### 5. Gateway service credential + OIDC enable

```sh
read -rsp 'agents-jukebox-gateway client secret: ' GW_SECRET; echo
printf '%s' "$GW_SECRET" | oc -n "$NS" create secret generic agents-jukebox-oidc \
  --from-literal=client-id=agents-jukebox-gateway \
  --from-file=client-secret=/dev/stdin
unset GW_SECRET
```

The value is the gateway client's secret (Keycloak: Clients →
`agents-jukebox-gateway` → Credentials). Then run
[`keycloak-configuration.md` § Enabling the gateway's OIDC mode](keycloak-configuration.md#enabling-the-gateways-oidc-mode)
(the console can be installed before or after — it always sends the
bearer once `console.openshell.oidc.*` is set).

### 6. Image (CI)

Dispatch the "Console image" workflow (Actions → Console image → Run
workflow) on the branch under test, or use a release tag's `X.Y.Z` — see
`CONTRIBUTING.md` § Versioning for the trigger/tag rules. Take `TAG`
from the run's job summary.

Fallback (host build, e.g. when CI is unavailable):

```sh
podman build --secret id=npm_token,env=NPM_TOKEN -t "quay.io/rh-aiservices-bu/agents-jukebox:$TAG" .
podman push "quay.io/rh-aiservices-bu/agents-jukebox:$TAG"
```

Host side, repo root, `NPM_TOKEN` = GitHub Packages read token; the
chart sets no `imagePullSecrets`, so the repository must be pullable
without one. Skip when `$TAG` is already pushed.

### 7. Console Secrets

Public client + in-cluster PostgreSQL (the default):

```sh
openssl rand -hex 24 | tr -d '\n' | oc -n "$NS" create secret generic agents-jukebox-postgresql \
  --from-file=password=/dev/stdin
openssl rand -base64 48 | tr -d '\n' | oc -n "$NS" create secret generic agents-jukebox-session \
  --from-file=session-secret=/dev/stdin
oc -n "$NS" get secret agents-jukebox-postgresql -o jsonpath='{.data.password}' | base64 -d | od -c | tail -2
# must not end in \n — a trailing newline here means the password Secret
# will not match what the console reads (readSecretFile trims, the
# PostgreSQL pod does not)
```

Variants: external database → [§ PostgreSQL](#postgresql); confidential
client → [§ Console login (Keycloak)](#console-login-keycloak).

### 8. Console release

Run from the repo root (the values file itself is written outside the
repo, so it never shows up in `git status`):

```sh
export CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/agents-jukebox"
mkdir -p "$CONFIG_DIR"
export VALUES_FILE="$CONFIG_DIR/values-$NS.yaml"
cat > "$VALUES_FILE" <<EOF
console:
  image:
    tag: "$TAG"
  podSecurityContext:
    fsGroup: $UID0
  openshell:
    gatewayUrl: https://openshell.$NS.svc.cluster.local:8080
    oidc:
      issuer: $ISSUER
      clientId: agents-jukebox-gateway
      audience: agents-jukebox-gateway
      secretName: agents-jukebox-oidc
      secretKey: client-secret
  auth:
    issuer: $ISSUER
    publicUrl: $PUBLIC_URL
EOF
helm upgrade --install agents-jukebox infra/helm/agents-jukebox -n "$NS" -f "$VALUES_FILE"
oc -n "$NS" rollout status deployment/agents-jukebox-console --timeout=10m
```

Keep `$VALUES_FILE` for later upgrades (no secret in it — invariant 3);
the console pod may restart until PostgreSQL is Ready (expected);
`NOTES.txt` prints a WARNING when issuer/publicUrl is empty.

Variant flags (same command, appended):

- external DB: `--set postgresql.enabled=false --set postgresql.externalUrlSecret.name=agents-jukebox-db-url`
- confidential client: `--set console.auth.clientSecret.secretName=agents-jukebox-console-client`

### 9. Verify

See [§ Fresh-namespace walk-through](#fresh-namespace-walk-through).

## PostgreSQL

Pre-create the password Secret before `helm install`/`upgrade` — the
chart never templates a password value (invariant 3):

```sh
openssl rand -hex 24 | tr -d '\n' | oc -n "$NS" create secret generic agents-jukebox-postgresql \
  --from-file=password=/dev/stdin
```

Values (all under `postgresql.*` unless noted):

| Key | Meaning |
|---|---|
| `postgresql.enabled` | `true` = in-cluster StatefulSet; `false` = external database via `externalUrlSecret` |
| `postgresql.image.{repository,tag,digest}` | Red Hat sclorg `rhel9/postgresql-16`, pinned by digest |
| `postgresql.database` / `postgresql.username` | Non-secret identifiers |
| `postgresql.existingSecret` / `existingSecretPasswordKey` | Pre-created Secret NAME + key holding the password |
| `postgresql.persistence.{size,storageClass}` | PVC size/class (`volumeClaimTemplate data`) |
| `postgresql.externalUrlSecret.{name,key}` | Pre-created Secret holding the full `postgresql://` URL (external case only) |
| `console.database.{mountPath,poolMax}` | Where the console mounts the DB Secret; `DATABASE_POOL_MAX` |

External alternative: set `postgresql.enabled=false` and
`postgresql.externalUrlSecret.name` to a Secret whose `key` (default
`url`) holds the full URL — append `?sslmode=verify-full` to the URL
itself for a database reachable over the network. The console passes
the URL to `pg@8.23.1`, whose connection-string parser
(`pg-connection-string@2.14.1`) verifies the server certificate and
hostname against Node's bundled CA store by default (`require` and
`verify-ca` behave the same today but print a deprecation warning —
use `verify-full`). A database with a private/self-signed CA needs
that CA inside the console pod via `sslrootcert=<mounted path>`, which
the chart does not yet support (no CA ConfigMap/Secret mount,
`NODE_EXTRA_CA_CERTS` not templated) — open an issue for that before
pointing the console at such a database; do not use
`sslmode=no-verify` or `uselibpqcompat=true&sslmode=require`. TLS to
PostgreSQL beyond a publicly-trusted server certificate is out of
scope for the default in-cluster install (verify on cluster /
follow-up).
The chart has no separate `sslmode` value — it is part of the URL.

```sh
read -rsp 'PostgreSQL URL: ' DB_URL; echo
printf '%s' "$DB_URL" | oc -n "$NS" create secret generic agents-jukebox-db-url \
  --from-file=url=/dev/stdin
unset DB_URL
```

Setting both `postgresql.enabled=true` and `externalUrlSecret.name`, or
neither, fails the render loudly. The chart has no `lookup`, so `helm
install` succeeds even when a referenced Secret is missing: a missing
volume Secret leaves the console pod in `ContainerCreating` (`FailedMount`
event); a missing PG password leaves `agents-jukebox-postgresql-0` in
`CreateContainerConfigError`. `oc -n "$NS" get events` names the Secret.

The in-cluster image needs the `registry.redhat.io` pull secret present
in the release namespace; the OpenShift global pull secret normally
covers this (confirm in [§ Fresh-namespace walk-through](#fresh-namespace-walk-through)
if the PostgreSQL pod shows `ImagePullBackOff`). The `data-<release>-postgresql-0`
PVC is **retained on uninstall** (no `volumeClaimTemplates` cleanup) —
delete it manually to fully tear down a release. The migration step
alone is safe under multiple pods: the migration runner serialises on
a Postgres advisory lock, so the first console pod to reach
`runMigrations` wins and the rest no-op — this does not lift the
`replicaCount: 1` requirement from [§ Console topology](#console-topology)
(#101), which is about the in-memory session/ticket state, not
migrations. The first console pod may restart a few times until
PostgreSQL's readiness probe passes — this is expected, not a failure.

## Re-seed harness templates after an image bump

The six sandbox templates (five harness templates + the clone template,
`seedHarnessTemplates` in `launch/templates.ts`) are baked at deploy
time from `DEFAULT_HARNESS_TEMPLATES`/`DEFAULT_CLONE_TEMPLATE`
(`config.ts`) and the shared env (`readSharedEnv`); the gateway does not
pick up a `config.ts` pin change on its own. After bumping an image pin
(#68: a ccbox release, or any future harness-catalog release), re-seed
the already-deployed console's templates without a redeploy by running
the backend's own built modules inside the console pod:

```sh
kubectl exec -n "$NS" deploy/<release>-console -- node --input-type=module -e "import{loadConfig}from'/app/apps/backend/dist/config.js';import{createGatewayClient}from'/app/apps/backend/dist/gateway/client.js';import{readSharedEnv}from'/app/apps/backend/dist/shared-env.js';import{seedHarnessTemplates}from'/app/apps/backend/dist/launch/templates.js';const c=loadConfig(process.env);await seedHarnessTemplates(await createGatewayClient(c),c,await readSharedEnv(c));"
```

`seedHarnessTemplates` deletes and re-creates all six templates, so this
is safe to re-run after every bump; it reads `OPENSHELL_*`/env already
present in the pod, so it needs no extra credentials. `loadConfig` takes
the env map explicitly (`config.ts`) and `createGatewayClient` is async
(`gateway/client.ts`) — both must be called exactly as shown, mirroring
`apps/backend/src/index.ts`. Verified (#68) by re-running this exact
import chain and call shape against the existing, unmodified
`apps/backend/dist/{config,gateway/client,shared-env,launch/templates}.js`
with a minimal fake env (a dummy cert/key pair, no real gateway, outside
a pod): it passes `loadConfig` and `createGatewayClient` without error,
then fails inside `readSharedEnv` because
`/var/run/secrets/kubernetes.io/serviceaccount/namespace` does not
exist on this host — expected outside a real pod, and past the two
points this fix corrects.

## Console login (Keycloak)

The console is an OIDC relying party of the same Keycloak realm the
gateway uses (`docs/architecture/keycloak-configuration.md` covers the
realm/client/mapper setup — the console client's redirect URI,
post-logout redirect URI and web origin all key off the Route host).
Pre-create the session-signing Secret before `helm install`/`upgrade` —
the chart never templates a secret value (invariant 3):

```sh
openssl rand -base64 48 | tr -d '\n' | oc -n "$NS" create secret generic agents-jukebox-session \
  --from-file=session-secret=/dev/stdin
```

Values (all under `console.auth.*` unless noted):

| Key | Meaning |
|---|---|
| `console.auth.issuer` | Keycloak realm issuer URL (`AUTH_ISSUER`) — no safe default; empty fails the console at startup |
| `console.auth.publicUrl` | Console origin, no path (`AUTH_PUBLIC_URL`) — no safe default; empty fails the console at startup |
| `console.auth.clientId` | Console client id (`AUTH_CLIENT_ID`), default `agents-jukebox-console` |
| `console.auth.adminGroup` | Group granting the console's `admin` role (`AUTH_ADMIN_GROUP`), default `agents-jukebox-admins` |
| `console.auth.sessionHours` | Session cookie lifetime in hours (`AUTH_SESSION_HOURS`), default `8`, range 1..24 |
| `console.auth.sessionSecret.{secretName,secretKey}` | Pre-created Secret NAME + key holding the HS256 session-signing secret (≥32 chars) |
| `console.auth.clientSecret.{secretName,secretKey}` | Pre-created Secret NAME + key holding the IdP client secret — empty `secretName` = public client (PKCE, no secret) |
| `console.auth.mountPath` | Where the console mounts the auth Secret(s), default `/etc/agents-jukebox-auth` |
| `console.logLevel` | Backend pino log level (`LOG_LEVEL`), default `info`; cookie/authorization headers are redacted at every level |

**Public vs confidential client.** Public is the default: no Secret,
Keycloak *Client authentication* off, the backend sends `client_id` in
the token request, and the backend always sends PKCE S256 — but the
Keycloak client must also be set to *require* it (Client details →
Advanced → Proof Key for Code Exchange Code Challenge Method = `S256`,
see `keycloak-configuration.md` § Console client); do not rely on an
unverified "enforced by default" assumption. Confidential: *Client
authentication* on, copy its secret into Secret
`agents-jukebox-console-client` key `client-secret`, set
`console.auth.clientSecret.secretName`; the backend then authenticates
with HTTP Basic (`client_secret_basic`) — not yet verified against RHBK
(verify on cluster).

```sh
read -rsp 'agents-jukebox-console client secret: ' CONSOLE_SECRET; echo
printf '%s' "$CONSOLE_SECRET" | oc -n "$NS" create secret generic agents-jukebox-console-client \
  --from-file=client-secret=/dev/stdin
unset CONSOLE_SECRET
```

`console.auth.publicUrl` must equal the browser origin = the Route host
(`https://`): it is the redirect URI base, the post-login/post-logout
target and the CSRF Origin check. A port-forward cannot log in (`NOTES`
says so).

`helm template`/`install` without `console.auth.issuer` and
`console.auth.publicUrl` set still renders (the chart does not `fail`
on them — unlike the PostgreSQL exactly-one-of guard above), but
`NOTES.txt` prints a warning and the console container fails fast at
startup (`loadAuthConfig` requires both). The session is a stateless
signed cookie (ADR-011 as amended by issue #74) — no server-side
revocation, no refresh; expiry forces re-login. See
[§ Console topology](#console-topology) for the single-replica
constraint this depends on (`/term` tickets are in-memory per pod).

**Logout.** See
[`keycloak-configuration.md` § Logout](keycloak-configuration.md#logout)
for the flow; cancelling the Keycloak confirmation leaves the SSO
session alive, so the next "Log in with SSO" signs in without a
password prompt.

### Login symptoms

| Symptom | Cause / fix |
|---|---|
| Pod log `ERR: required environment variable AUTH_ISSUER is missing or empty` (or `AUTH_PUBLIC_URL`) | `console.auth.issuer` / `publicUrl` unset |
| Pod log `ERR: AUTH_SESSION_SECRET_PATH must contain at least 32 characters` | session Secret value too short |
| Pod `ContainerCreating`, event `FailedMount … secret "…" not found` | a pre-created Secret is missing |
| Keycloak page "Invalid parameter: redirect_uri" | `$PUBLIC_URL/api/auth/callback` not in the client's Valid redirect URIs |
| Back on the login page with "The identity provider is unavailable" (`?auth_error=idp_unavailable`) | discovery failed from the pod: issuer unreachable from the cluster or discovery `issuer` ≠ `console.auth.issuer` |
| "Sign-in failed" (`login_failed`) | token exchange or ID-token check failed: client type mismatch (confidential client without `clientSecret`, or the reverse), ID token not RS256; console log names the step |
| "The sign-in request could not be verified" (`state_mismatch`) | browser origin ≠ `console.auth.publicUrl` (state cookie not returned) |
| Logged in but no admin | groups mapper *Add to ID token* off (log line: `id token carries no groups claim — check the console client groups mapper "Add to ID token"`) or user not in `agents-jukebox-admins`; groups refresh at next login |
| Logout ends on Keycloak "Invalid redirect uri" | `$PUBLIC_URL/` missing from Valid post-logout redirect URIs |
| `403 origin_mismatch` on log out / terminal | page loaded from an origin other than `console.auth.publicUrl` |

## Gateway service credential

| Key | Meaning |
|---|---|
| `console.openshell.gatewayUrl` | Gateway gRPC URL (`OPENSHELL_GATEWAY`); default `https://openshell.openshell.svc.cluster.local:8080`, set `https://openshell.$NS.svc.cluster.local:8080` in any other namespace |
| `console.openshell.clientTlsSecretName` | mTLS client cert Secret (`openshell-client-tls`, certgen-created) |
| `console.openshell.oidc.{issuer,clientId,audience}` | `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_AUDIENCE` |
| `console.openshell.oidc.{secretName,secretKey}` | Secret `agents-jukebox-oidc`, key `client-secret` → `OIDC_CLIENT_SECRET_PATH`, mounted under `console.openshell.oidc.mountPath` (`/etc/openshell-oidc`) |

The OIDC env renders only when `secretName` is set; issuer, client id
and secret path must be set together or the console refuses to start.
An OIDC-mode gateway rejects mTLS-only calls (see the keycloak doc
§ Gateway client).

## Fresh-namespace walk-through

Run [§ Install order](#install-order) steps 0–8 in one shell, then:

```sh
oc -n "$NS" get pods   # openshell-0, agents-jukebox-console-…, agents-jukebox-postgresql-0: Running, Ready
test "$(oc -n "$NS" get route agents-jukebox -o jsonpath='{.spec.host}')" = "${PUBLIC_URL#https://}" && echo route-host-ok
oc -n "$NS" logs statefulset/openshell | grep 'OIDC authentication enabled'
oc -n "$NS" exec deploy/agents-jukebox-console -- node -e "fetch(process.env.AUTH_ISSUER + '/.well-known/openid-configuration').then((r) => console.log(r.status))"   # 200
curl -fsS "$PUBLIC_URL/api/health"      # {"status":"ok"}
curl -fsS "$PUBLIC_URL/api/auth/info"   # {"mode":"oauth","oauthLoginUrl":"/api/auth/login"}
curl -s -o /dev/null -w '%{http_code}\n' "$PUBLIC_URL/api/auth/me"   # 401
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' "$PUBLIC_URL/api/auth/login"   # 302 $ISSUER/protocol/openid-connect/auth?…
```

Then in the browser:

1. open `$PUBLIC_URL/` → login page "Log in to agents-jukebox";
2. "Log in with SSO" → Keycloak realm login → sign in as a user in
   `agents-jukebox-users` and `agents-jukebox-admins`;
3. back on the Agents page, username in the masthead, Administration
   page opens;
4. open `$PUBLIC_URL/api/auth/me` → JSON with `username`, `groups`
   containing `agents-jukebox-admins`, `roles: ["admin"]`;
5. open `$PUBLIC_URL/api/sandboxes` → HTTP 200 JSON (console → gateway
   over mTLS + bearer);
6. user menu → Log out → Keycloak confirmation → login page.

Fix every doc gap found in this file before recording.

### Record the run

Paste into `docs/project/status.md` § Dev cluster state:

```text
- Fresh-namespace walk-through (#76), <YYYY-MM-DD>: namespace `<ns>`, image `<tag>`, gateway 0.1.5 OIDC on; login as `<user>` → `/api/auth/me` roles `["admin"]`; logout via the Keycloak confirmation page; doc gaps: <none | each fixed here or filed as #N>.
```

### Teardown

```sh
helm -n "$NS" uninstall agents-jukebox
helm -n "$NS" uninstall openshell   # removes its cluster-scoped openshell-node-reader-$NS objects
oc delete project "$NS"             # also deletes the retained data-agents-jukebox-postgresql-0 PVC
```

Also remove the three `$PUBLIC_URL` entries from the console client.

## Fresh-cluster gotchas

**SCC uid range is per namespace.** The OpenShell chart's default uid
1000 is rejected by `restricted-v2` (`unable to validate against any
security context constraint`). Step 3 sets the gateway's
`podSecurityContext.fsGroup` and `securityContext.runAsUser` to `null`
so `restricted-v2` assigns the namespace's first uid (0.1.5 OpenShift
doc; verified in a fresh namespace 2026-10-22, #109). Pinning that uid
explicitly also works — the dev `openshell` release still does. The
console's `console.podSecurityContext.fsGroup` takes the first uid from
step 2; its values default `1000790000` is the dev `openshell` range
only. Sandbox pods and PostgreSQL need no override.

**fsGroup makes CephFS RWX shareable** across pods without per-file
chmod; `/sandbox/repos` showed `0:1000790000`. `kubectl cp` cannot write
into a `restricted-v2` CephFS mount — write through a shell in a pod
instead.

**Pre-created Secrets are not checked at install.** `helm install`
succeeds even when a referenced Secret is missing (see § PostgreSQL /
§ Console login above for the resulting pod states); `oc -n "$NS" get
events` names the Secret.

**Profiles: `openshell profile import --global`.** Without `--global` a
profile lands workspace-scoped and the console's platform-scoped
lookups miss it (`lessons.md`).

**Providers before the create that references them.** A create naming
a missing provider fails and consumes its requestId for 24 h
(`lessons.md`).

**A bad issuer crashes the gateway at boot.** See
[`keycloak-configuration.md` § Operational gotchas](keycloak-configuration.md#operational-gotchas).

**Cluster rebuilds are total.** A deleted cluster means reinstalling per
[§ Install order](#install-order) and re-importing profiles/providers.
