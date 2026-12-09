# Providers — user-only steps

Provider credentials are never created, read or relayed by `install.sh`
(invariant 3, ADR-012). The script only prints a pointer to this file —
run everything below yourself, in your own shell, against the namespace
you installed into (`$NS`).

These steps assume `./install.sh all` has already brought up the
namespace, gateway, realm, console and profiles — it runs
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

In a second terminal, install the gateway's mTLS trust anchor first (a
port-forward then works with no TLS override: the server certificate
carried the `127.0.0.1`/`::1` IP SANs on 0.1.5 and still does on 0.1.10 —
verified at M19-a checkpoint 1):

```bash
mkdir -p ~/.config/openshell/gateways/<name>/mtls
oc -n "$NS" get secret openshell-client-tls -o jsonpath='{.data.ca\.crt}'  | base64 -d > ~/.config/openshell/gateways/<name>/mtls/ca.crt
oc -n "$NS" get secret openshell-client-tls -o jsonpath='{.data.tls\.crt}' | base64 -d > ~/.config/openshell/gateways/<name>/mtls/tls.crt
oc -n "$NS" get secret openshell-client-tls -o jsonpath='{.data.tls\.key}' | base64 -d > ~/.config/openshell/gateways/<name>/mtls/tls.key
```

The `openshell` CLI always registers the **public**
`agents-jukebox-console<SUFFIX>` client (`--oidc-client-id` below), so the
device poll needs no client secret in either flag state.
The opt-in confidential console mode
(`CONSOLE_CLIENT_CONFIDENTIAL=true`; see the *Confidential console
client* section of [`README.md`](README.md)) puts the **console** on the
separate `agents-jukebox-console-web` client and does not touch this
registration — `agents-jukebox-console` stays public with its
device-grant attribute.

Then register the gateway under that same explicit name, so the `mtls/`
directory is predictable (the S1 spike used `--name k8s-s1-oidc`):

```bash
# CLIENT_ID_SUFFIX is the instance's client-id suffix: empty for the
# development instance, -stable for the stable one (#400). Registering the
# bare ids on a suffix instance asks for the development gateway's audience
# and the suffixed gateway rejects the token.
OPENSHELL_NO_BROWSER=1 openshell gateway add https://127.0.0.1:18080 \
  --name <name> \
  --oidc-issuer "$KEYCLOAK_URL/realms/$REALM" \
  --oidc-client-id "agents-jukebox-console${CLIENT_ID_SUFFIX:-}" \
  --oidc-audience "agents-jukebox-gateway${CLIENT_ID_SUFFIX:-}"
```

Follow the device-code prompt (open the URL it prints, in a browser,
and log in as your Keycloak admin-group user). There is no TLS override:
the CA in `mtls/` is the trust anchor (#156, verified on 0.1.10 at
checkpoint 1). `gateway login` without `OPENSHELL_NO_BROWSER=1` opens a
browser with a `127.0.0.1` callback the console client rejects — always
use the device-code flow. The device-grant token is gateway-session
state: a gateway restart invalidates it (observed at checkpoint 1 after
the 0.1.10 rollout), so re-run the same `openshell gateway login`; do
not add `--gateway-insecure`.

## 3. GitHub token provider (`github`)

```bash
read -rsp 'GitHub token: ' GIT_TOKEN; echo; export GIT_TOKEN
openshell provider create --name github --type github-https --credential GIT_TOKEN
unset GIT_TOKEN
```

No console create path attaches this provider automatically: the console
carries no git provider name any more. An agent gets it only if a future
per-agent provider binding adds it (ADR-012). An existing `github-clone`
provider on an upgraded gateway is harmless and may be deleted with
`openshell provider delete github-clone`.

This manual PAT provider stays the path for **human** one-off use. The
coding orchestra's agents do not use a PAT: they use the GitHub App token
service (#389, ADR-020) — a singleton Deployment that mints ≤1 h installation
tokens from an App key in one mounted Secret and renews them into a provider
instance; see `docs/architecture/deployment.md` § GitHub App token service.
Never paste a PAT into a chart value, a sandbox env or a command line.

`export` is a shell builtin — the token value never appears as a
process argument, so it never shows up in `ps` or in another user's
view of the process table. **Never run `env GIT_TOKEN=... cmd`** —
that form puts the secret directly in argv.

Idempotency: if `github` already exists, `provider create` fails.
Check first:

```bash
openshell provider get github >/dev/null 2>&1 || \
  openshell provider create --name github --type github-https --credential GIT_TOKEN
```

To rotate an existing token, use `openshell provider update` if your
gateway CLI build has it — check `openshell provider update --help` on
the installed 0.1.10 CLI and treat its flag set as authoritative. After
a gateway upgrade run `./install.sh profiles` **before** creating or
rotating providers: editing profile YAML alone does not update the
gateway catalog, and a provider whose placement/catalog entry changed
may need delete + re-create (0.1.8+).

## 4. MaaS providers (six inference profiles)

All six inference profiles take the same MaaS API key, each under its
own provider id and credential env var name:

```bash
read -rsp 'MaaS key: ' MAAS_KEY; echo

for p in \
  m8-ccbox-claude-maas:ANTHROPIC_AUTH_TOKEN \
  m8-cxbox-codex-maas:CODEX_API_KEY \
  m8-ocbox-opencode-maas:OPENCODE_API_KEY \
  m8-qcbox-qwen-maas:OPENAI_API_KEY \
  m8-ompbox-omp-maas:AIAND_API_KEY \
  m8-hmbox-hermes-maas:OPENAI_API_KEY \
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

### With the MaaS Anthropic proxy enabled (#230)

The chart's opt-in `maasProxy` workload translates Claude Code's inline
`role:"system"` message entries into the top-level `system` field that
vLLM's Anthropic-compatible route accepts (`deployment.md` § MaaS
Anthropic proxy). With `MAAS_PROXY_ENABLED=true` in the params file,
`install.sh profiles` points `m8-ccbox-claude-maas` and
`m8-cxbox-codex-maas` at the proxy Route host with `path: /maas/v1/**` —
both profiles; the other three keep MaaS and `/v1/**`. The provider's
credential env-var name and value do not change: the same bearer rides
the proxy's `Authorization` header,
which the proxy forwards verbatim.

- Flip the flag, then re-run `./install.sh profiles` (and `console`, which
  renders the proxy objects). Until both ran, `verify` reports the
  ccbox/cxbox profiles as drift, and a sandbox talks to the old host.
- Read the host the chart rendered:
  `oc -n "$NS" get route agents-jukebox-maas-proxy -o jsonpath='{.spec.host}'`
  (it always equals the params file's `MAAS_PROXY_HOST`, or the derived
  `agents-jukebox-maas-proxy-${NS}.${APPS_DOMAIN}`).
- A provider is bound to the profile catalog entry it was created
  against; if a ccbox turn still fails with a 403 naming
  `_provider_aj_*` / `credential_endpoint_mismatch`, delete and re-create
  the provider (the ADR-012 2026-10-23 rule 3: the profile governs
  connect-time egress). Sandboxes created before that keep the old
  binding — delete and relaunch them.
- The console's credential UI now works for ccbox on a proxy-enabled
  deployment (#302): the relay composes the endpoint path from the
  shared env's `JUKEBOX_ANTHROPIC_BASE_URL` — `/maas/v1/**` with the
  proxy on, `/v1/**` without — snapshotted at console boot. The console
  Deployment rolls with the chart's `sharedEnv` change, so a proxy flip
  needs no extra step beyond the install; a ccbox credential created
  before the flip shows `needs re-entry` until it is re-entered or
  converged with
  `oc -n "$NS" exec deploy/agents-jukebox-console -c console -- node apps/backend/dist/ops/cli.js credential-profiles`
  (that command exits 2 when it cannot read the shared env). The
  platform provider above remains the operator-created route.

## 4b. After a credential env var rename (upgrading a pre-#70 install)

Issue #70 renamed two of the six inference profiles' credential env vars to match what
the CLI actually reads natively: `m8-ccbox-claude-maas` moved from
`MAAS_API_KEY` to `ANTHROPIC_AUTH_TOKEN`, and `m8-qcbox-qwen-maas` from
`QWEN_API_KEY` to `OPENAI_API_KEY`. The other three are unchanged.

A provider stores its credential under the env-var name it was created
with. A profile rename does not migrate it, so a provider created
before the rename keeps injecting the old name into the sandbox — the
rename alone does not fix a stale provider (ASSUMPTION; confirm live by
checking the `env | grep -E 'KEY|TOKEN|SECRET|AUTH|CRED'` output in a
launched sandbox, as the #70 live-acceptance plan does).

The standalone credential create guard (#334) is profile-based: it reads
the committed profile table rather than a live instance's stored names.
(`ListProviders` does return the stored credential key names with values
redacted, and the #342 shared-provider guards use them; the #334 platform
check does not.) After a rename, a
relayed credential using the **new** name is refused at create
(`400 credential_env_var_conflict`) because the current profile declares
it, while a credential using the stale provider's old name passes that
guard and is refused at the next sandbox create with the typed
`502 credential_env_var_conflict`. Re-create the provider as below before
adding a relayed credential; then delete and re-create any colliding
credential with a different env-var name.

Recovery is delete and re-create, by the user only, one provider at a
time. If the CLI's token has expired since §2, log in again with the
device-code flow first: `OPENSHELL_NO_BROWSER=1 openshell gateway
login`. Without `OPENSHELL_NO_BROWSER=1` the CLI opens a browser on a
`127.0.0.1` callback, which the `agents-jukebox-console` client
rejects.

```bash
read -rsp 'MaaS key: ' MAAS_KEY; echo
openshell provider delete m8-ccbox-claude-maas
( export "ANTHROPIC_AUTH_TOKEN=$MAAS_KEY"; openshell provider create --name m8-ccbox-claude-maas --type m8-ccbox-claude-maas --credential ANTHROPIC_AUTH_TOKEN )
openshell provider delete m8-qcbox-qwen-maas
( export "OPENAI_API_KEY=$MAAS_KEY"; openshell provider create --name m8-qcbox-qwen-maas --type m8-qcbox-qwen-maas --credential OPENAI_API_KEY )
unset MAAS_KEY
```

Order matters: run `./install.sh profiles` first, so the profile
carries the new env-var name, and only then re-create the provider —
re-creating against a stale profile just recreates the old mismatch.

Sandboxes created before the provider is re-created keep the old
provider binding; delete and relaunch them to pick up the fix.

If `openshell provider delete` refuses because the provider is still
attached to something, delete the sandboxes using it first.

This is a one-time migration step, not a rotation — rotating the key
itself afterward is `openshell provider update` (ADR-012: rotation =
delete + create, if the CLI build lacks `update`).

## 5. Next

Nothing else to re-run on the `install.sh` side — `profiles` and
`verify` already ran as part of `all` and don't depend on providers
existing. With the gateway added and all seven providers
created, you're ready for the manual acceptance pass in the main
`README.md` (sign in through the console, create a sandbox from each
harness).

If an agent deletion from a pre-#176 console left relay providers or
profiles behind, the one-off sweep is
`node apps/backend/dist/ops/cli.js orphans` (`--delete` to remove) inside
the console pod — [operator runbook](../../docs/architecture/deployment.md#operator-runbook-orphaned-relay-providers-176).
