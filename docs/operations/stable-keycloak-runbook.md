# Stable Keycloak runbook (#611)

The stable instance runs on its own cluster, with its own Keycloak. The
stable cluster has no Keycloak until the owner deploys it — ADR-007 says
the chart never deploys Keycloak; the recipe only configures the realm.

This document is the **owner-run** checklist. Every command assumes a
`KUBECONFIG` that points at the **stable** cluster and `oc auth can-i
'*' '*' --all-namespaces` succeeds.

> Constraints: keep ADR-007 as it stands — Keycloak installation is a
> documented manual step, not a chart object or a new `install.sh` step.
> The database backup is #612.

---

## 1. Create the namespace and install the RHBK operator

```sh
oc create namespace keycloak
cat <<'YAML' | oc apply -f -
apiVersion: operators.coreos.com/v1
kind: OperatorGroup
metadata:
  name: keycloak-og
  namespace: keycloak
spec:
  targetNamespaces: [keycloak]
---
apiVersion: operators.coreos.com/v1alpha1
kind: Subscription
metadata:
  name: rhbk-operator
  namespace: keycloak
spec:
  channel: stable-v26.4
  name: rhbk-operator
  source: redhat-operators
  sourceNamespace: openshift-marketplace
  installPlanApproval: Automatic
YAML
oc -n keycloak wait --for=condition=Installed subscription/rhbk-operator --timeout=5m
oc -n keycloak get csv -o name | xargs oc -n keycloak wait --for=condition=Succeeded --timeout=5m
```

Known-good CSV on aj-dev (2026-12-21): `rhbk-operator.v26.4.19-opr.1`
— record the installed CSV (`oc -n keycloak get csv`) and keep it in
the handover note.

## 2. Deploy the Keycloak CR (with PostgreSQL)

The operator's `Keycloak` CR owns its PostgreSQL (template `keycloak-pgsql`
in the same namespace, RWO). The shape that matches aj-dev and passes
`install.sh check`:

```yaml
# keycloak.yaml — apply with `oc apply -f keycloak.yaml`
apiVersion: k8s.keycloak.org/v2alpha1
kind: Keycloak
metadata:
  name: keycloak
  namespace: keycloak
spec:
  instances: 1
  hostname:
    hostname: sso.apps.<STABLE_DOMAIN>   # KEYCLOAK_URL host
    strict: false
    strictBackchannel: false
  http:
    httpEnabled: false          # TLS only, via the Route/service-CA
    tlsSecret: keycloak-tls     # service-CA annotation creates this
  ingress:
    enabled: false              # the Route below replaces ingress
  transaction:
    xaEnabled: true
  additionalOptions:
    - name: enable-recovery
      value: "true"
  db:
    vendor: postgres
    host: keycloak-pgsql
    database: keycloak
    usernameSecret: { name: keycloak-pgsql-user, key: user }
    passwordSecret: { name: keycloak-pgsql-user, key: password }
```

```sh
oc apply -f keycloak.yaml
oc -n keycloak wait --for=condition=Ready keycloak/keycloak --timeout=10m
oc -n keycloak get keycloak keycloak -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}{"\n"}'
# → True
```

`oc -n keycloak get pods` then shows `keycloak-0` Ready and
`keycloak-pgsql-*` Ready.

## 3. Expose the Route

The operator does not create a Route when `ingress.enabled: false`.

```yaml
# keycloak-route.yaml
apiVersion: route.openshift.io/v1
kind: Route
metadata:
  name: keycloak
  namespace: keycloak
spec:
  host: sso.apps.<STABLE_DOMAIN>
  to: { kind: Service, name: keycloak, weight: 100 }
  port: { targetPort: https }
  tls:
    termination: reencrypt
    insecureEdgeTerminationPolicy: Redirect
  wildcardPolicy: None
```

```sh
oc apply -f keycloak-route.yaml
oc -n keycloak get route keycloak -o jsonpath='{.spec.host}{"\n"}'
curl -sf https://sso.apps.<STABLE_DOMAIN>/realms/master/.well-known/openid-configuration | jq .issuer
```

`KEYCLOAK_URL` is `https://sso.apps.<STABLE_DOMAIN>` (no realm path,
no trailing slash) — put that value into the stable params file.

### Certificate trust

The Route's certificate is served by the cluster router (signed for
`*.apps.<STABLE_DOMAIN>`, typically via Let's Encrypt on the platform).
The console and the gateway verify `KEYCLOAK_URL` with Node's built-in
trust — **do not add `--gateway-insecure` or a private CA mount**. A
self-signed router on the stable cluster fails
`install.sh check` and `install.sh realm` with a TLS verification error.

## 4. Verify the admin Secret the recipe reads

```sh
oc -n keycloak get secret keycloak-initial-admin -o jsonpath='{.metadata.name}{"\n"}'
oc -n keycloak get secret keycloak-initial-admin -o jsonpath='{.data.username}' | base64 -d; echo
KEYCLOAK_URL=https://sso.apps.<STABLE_DOMAIN> KEYCLOAK_NAMESPACE=keycloak \
  ./infra/dev-install/install.sh check
```

`check` must not list the `keycloak-initial-admin` Secret as missing.

`KEYCLOAK_NAMESPACE` is the namespace the Secret lives in (here
`keycloak`). The console namespace's `NS` is different — see
`infra/dev-install/params.env.example`.

## 5. Users, groups and the bootstrap admin

The recipe creates the two groups and the optional test users; the
owner creates the real people.

- **Groups** — `agents-jukebox-admins` and `agents-jukebox-users`
  are created by `install.sh realm`. Do not rename them.
- **Administrators** — join at least one real team member to
  `agents-jukebox-admins` (admin console → Users → user → Groups →
  Join group). That person keeps working after the bootstrap account
  is locked.
- **Bootstrap admin** — the `temp-admin` user behind
  `keycloak-initial-admin` is the operator account the CR creates.
  After a successful `install.sh realm`, leave the Secret in place —
  `lib/keycloak.sh:kc_token()` reads it to mint the admin token — and
  lock the user if desired (disable the user, do not delete the
  Secret). A later `install.sh realm` still works.
- **Local users** (allowed by the 2026-12-16 decision) — create with
  a strong password, add to `agents-jukebox-users` only, never
  `agents-jukebox-admins`. They simulate non-admin humans.
- **Company accounts via the IdP** — either OpenShift or Google (owner
  choice; OpenShift proposed because the cluster already decides
  membership). Either way:

  - the broker user is created at first login; **do not auto-assign
    it to a group** unless the owner decides so — an admin joins it
    after login,
  - record which external attribute becomes `preferred_username`
    inside Keycloak — sharing an agent (`POST /api/agents/:id/shares`)
    needs the exact Keycloak username,
  - see the four added checks in #611's acceptance for what else to
    verify (provider setup, group refusal, `install.sh realm`
    preserves mappers/users).

## 6. First login

```sh
./infra/dev-install/install.sh -p logs/dev-install/agents-jukebox-stable.env realm
```

Then open the stable console Route, sign in with a real user and
confirm `GET /api/auth/me` shows the Keycloak session.

`install.sh realm` run again must keep the IdP provider, its mappers
and the users — verify with a second `install.sh realm` and the same
sign-in.
