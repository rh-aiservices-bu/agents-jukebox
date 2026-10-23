# Providers — user-only steps

Provider credentials are never created, read or relayed by `install.sh`
(invariant 3, ADR-012). The script only prints a pointer to this file —
run everything below yourself, in your own shell, against the namespace
you installed into (`$NS`).

These steps assume `./install.sh all` has already brought up the
namespace, gateway, realm, console, profiles and templates — it runs
all the way through `verify` and always prints a pointer to this file
at the end, as a reminder, since none of those steps need a provider
credential to exist.

## 1. Port-forward to the gateway

The gateway's `openshell` Service is in the release namespace, on the
gRPC port (8080 h2+TLS — `docs/architecture/deployment.md`):

```bash
oc -n "$NS" port-forward svc/openshell 18080:8080
```

Leave this running in its own terminal for the next step.

## 2. Add the gateway and log in

In a second terminal:

```bash
OPENSHELL_NO_BROWSER=1 openshell gateway add https://127.0.0.1:18080 \
  --gateway-insecure \
  --oidc-issuer "$KEYCLOAK_URL/realms/$REALM" \
  --oidc-client-id agents-jukebox-console \
  --oidc-audience agents-jukebox-gateway
```

Follow the device-code prompt (open the URL it prints, in a browser,
and log in as your Keycloak admin-group user). `--gateway-insecure`
also disables TLS verification toward the issuer — fine for a
port-forwarded dev gateway, never for a real deployment.

## 3. GitHub token provider (`github-clone`)

```bash
read -rsp 'GitHub token: ' GIT_TOKEN; echo; export GIT_TOKEN
openshell provider create --name github-clone --type github-https --credential GIT_TOKEN
unset GIT_TOKEN
```

`export` is a shell builtin — the token value never appears as a
process argument, so it never shows up in `ps` or in another user's
view of the process table. **Never run `env GIT_TOKEN=... cmd`** —
that form puts the secret directly in argv.

Idempotency: if `github-clone` already exists, `provider create` fails.
Check first:

```bash
openshell provider get github-clone >/dev/null 2>&1 || \
  openshell provider create --name github-clone --type github-https --credential GIT_TOKEN
```

To rotate an existing token, use `openshell provider update` if your
gateway CLI build has it (check `openshell provider update --help`;
0.1.5's `main.rs` is the reference if the flag set is unclear).

## 4. MaaS providers (five inference profiles)

All five inference profiles take the same MaaS API key, each under its
own provider id and credential env var name:

```bash
read -rsp 'MaaS key: ' MAAS_KEY; echo

for p in \
  m8-ccbox-claude-maas:MAAS_API_KEY \
  m8-cxbox-codex-maas:CODEX_API_KEY \
  m8-ocbox-opencode-maas:OPENCODE_API_KEY \
  m8-qcbox-qwen-maas:QWEN_API_KEY \
  m8-ompbox-omp-maas:AIAND_API_KEY \
; do
  id=${p%%:*}
  key=${p#*:}
  if openshell provider get "$id" >/dev/null 2>&1; then
    echo "provider $id already exists — skipping (see 'update' below to rotate)"
    continue
  fi
  ( export "$key=$MAAS_KEY"; openshell provider create --name "$id" --type "$id" --credential "$key" )
done

unset MAAS_KEY
```

The subshell `( export "$key=$MAAS_KEY"; ... )` keeps the exported env
var scoped to that one `provider create` call. `export "$key=$value"`
is a shell builtin — unlike `env KEY=value cmd`, it never puts the
secret value in argv, so it never shows up in `ps` or in another
user's view of the process table. As in step 3, **never `env
KEY=value cmd`**.

To rotate a MaaS key for a profile that already has a provider, use
`openshell provider update <id> --credential <KEY>` (same env-var
convention) if your CLI build supports it; otherwise delete and
re-create.

## 5. Next

Nothing else to re-run on the `install.sh` side — `profiles`,
`templates` and `verify` already ran as part of `all` and don't depend
on providers existing. With the gateway added and all six providers
created, you're ready for the manual acceptance pass in the main
`README.md` (sign in through the console, create a sandbox from each
harness).
