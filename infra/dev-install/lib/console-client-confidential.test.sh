#!/usr/bin/env bash
# lib/console-client-confidential.test.sh — #255/#285: the opt-in
# confidential console mode. Proves, with file-backed oc/Keycloak stubs and
# no cluster:
#
# 1. the Secret <- Keycloak sync: a byte-equal pair writes nothing; a value
#    Keycloak holds (re)creates or patches the Secret to exactly those
#    bytes; the console restarts only when its Deployment mounts the
#    Secret; nothing is ever PUT back into Keycloak;
# 2. rotation: a missing/empty Keycloak value triggers exactly one POST
#    (the only endpoint that mints a fresh value) and the Secret then
#    follows the rotated value;
# 3. the failure path: a still-public web client dies with a clear message
#    instead of a bare 404, before the secret endpoint is read;
# 4. step_realm: every template client reconciles in place (no runtime
#    publicClient transform — the #285 regression pin), then — flag on
#    only — the web client is looked up and its secret synced; the static
#    pin keeps the public client public with the device grant and the web
#    client confidential;
# 5. the redirect/post-logout union reaches both console clients (and only
#    them), so the web client can complete login and logout;
# 6. step_console's conditional clientId + console.auth.clientSecret
#    render (flag on/off, flag-off byte-identical to the pre-#255 line
#    flow, and the flag-on missing-Secret guard that refuses an
#    out-of-order `console`) with no secret value ever in the values file;
# 7. the secret-free `verify` assertion, both as a unit matrix (web
#    confidential, Secret key present, the Secret byte-equal to the web
#    client's CURRENT Keycloak secret — a stale Secret fails naming
#    `install.sh realm console` (#300), an unreadable Keycloak secret is
#    a distinct "could not read" failure, the public console client
#    still public, and an empty `[]` client list reported as a lookup
#    failure rather than a wrong flag) and through step_verify, that a
#    Keycloak client-read failure returns 1 instead of dying (report-all
#    convention), that verify never rotates (no POST/PUT), and that it is
#    inert with the flag off (no Keycloak call at all);
# 8. the fail-closed guards added after the 2026-11-29 review: a failing
#    client read dies before the secret endpoint, an apply-time empty
#    read dies before writing an empty Secret, and a failed console
#    restart is fatal instead of leaving the old mounted secret live.
#
# Secret handling: this test never prints a secret. The Kubernetes Secret
# is represented by its raw bytes in $CASE/secret.raw (and its base64
# form is what the `oc get ... -o jsonpath` stub emits), the Keycloak-
# stored value by $CASE/kc-secret, and the client's publicClient flag by
# $CASE/kc-public. The synced value is compared with cmp. All fixtures
# live in a mktemp dir that is removed on exit.
#
# Standalone, not sourced by install.sh — run by hand or from CI:
#
#   infra/dev-install/lib/console-client-confidential.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/common.sh"
# shellcheck source=infra/dev-install/lib/keycloak.sh disable=SC1091
source "$SCRIPT_DIR/keycloak.sh"
# shellcheck source=infra/dev-install/lib/cluster.sh disable=SC1091
source "$SCRIPT_DIR/cluster.sh"

# Minimal globals the sourced functions read.
NS="aj-confidential-test"
PUBLIC_URL="https://console.example.invalid"
REALM="agents-jukebox"
KEYCLOAK_URL="https://sso.example.invalid"
REALM_TPL="$(cd -- "$SCRIPT_DIR/../keycloak" && pwd)/realm-agents-jukebox.json"

STATE=$(mktemp -d)
trap 'rm -rf -- "$STATE"' EXIT
CASE=""

fail=0
ok() { printf 'ok: %s\n' "$*"; }
bad() {
  printf 'FAIL: %s\n' "$*" >&2
  fail=1
}

# Fresh per-case state directory. The stubs below read/write it.
reset_case() {
  CASE="$STATE/case"
  rm -rf -- "$CASE"
  mkdir -p -- "$CASE"
}

# --- stubs -------------------------------------------------------------------

# `oc`, scoped to the one namespace and the objects these functions touch.
# State is file-backed because the callers run it inside command
# substitutions and pipelines.
oc() {
  if [ "${1:-}" = "-n" ]; then
    shift 2
  fi
  case "${1:-}" in
    get)
      case "${2:-}" in
        secret)
          [ -f "$CASE/secret.raw" ] || return 1
          case " $* " in
            *" -o json "*)
              printf '{"data":{"client-secret":"%s"}}\n' "$(base64 <"$CASE/secret.raw" | tr -d '\n')"
              ;;
            *)
              base64 <"$CASE/secret.raw" | tr -d '\n'
              ;;
          esac
          ;;
        deploy)
          # The restart guard's mount probe: present only when the case
          # says the Deployment already carries AUTH_CLIENT_SECRET_PATH.
          [ -f "$CASE/deploy-mounts" ] || return 1
          printf 'AUTH_CLIENT_SECRET_PATH'
          ;;
        route)
          printf 'True'
          ;;
        pods)
          printf '{"items":[]}\n'
          ;;
        *)
          return 1
          ;;
      esac
      ;;
    create)
      # Client-side dry-run like `oc create ... --dry-run=client -o
      # json`: emit a manifest from stdin without touching the "cluster"
      # state. The key name comes from --from-file=<key>=/dev/stdin.
      local arg key="" value
      for arg in "$@"; do
        case "$arg" in
          --from-file=*)
            key="${arg#--from-file=}"
            key="${key%%=*}"
            ;;
        esac
      done
      value=$(base64 < /dev/stdin | tr -d '\n')
      printf 'create\n' >>"$CASE/calls.log"
      printf '{"kind":"Secret","data":{"%s":"%s"}}\n' "$key" "$value"
      ;;
    apply)
      # `oc apply -f -`: write the manifest's decoded value to the
      # file-backed cluster state; an empty stream is the real oc error.
      local manifest value
      manifest=$(cat)
      if [ -z "$manifest" ]; then
        printf 'error: no objects passed to apply\n' >&2
        return 1
      fi
      value=$(printf '%s\n' "$manifest" | jq -r '.data["client-secret"] // ""')
      printf '%s' "$value" | base64 -d >"$CASE/secret.raw"
      printf 'apply\n' >>"$CASE/calls.log"
      ;;
    logs)
      printf 'OIDC authentication enabled\n'
      ;;
    rollout)
      case "${2:-}" in
        restart)
          # $CASE/rollout-fails simulates a failed restart (API/RBAC/
          # transient): the sync must treat that as fatal.
          if [ -f "$CASE/rollout-fails" ]; then
            printf 'error: unable to restart deployment\n' >&2
            return 1
          fi
          printf 'restart\n' >>"$CASE/calls.log"
          ;;
        status) : ;;
      esac
      ;;
    *)
      return 1
      ;;
  esac
}

# The Keycloak admin API, scoped to the console client and its secret.
# $CASE/kc-public holds the client's publicClient flag ("true" for a
# client that was never flipped); $CASE/kc-secret the value Keycloak
# stores (absent = the secret endpoint 404s, as for a public client).
# PUT on the secret endpoint records the call and fails: RHBK answers
# 404, and the recipe must never push a value into Keycloak again.
kc_api() {
  local method="$1" path="$2" gets fail_after
  shift 2
  case "$method $path" in
    "GET /clients/cid")
      # $CASE/kc-get-fails simulates a transient client-read failure.
      if [ -f "$CASE/kc-get-fails" ]; then
        printf 'kc_api: transient client read failure\n' >&2
        return 22
      fi
      printf '{"id":"cid","publicClient":%s}\n' "$(cat "$CASE/kc-public" 2>/dev/null || printf 'false')"
      ;;
    "GET /clients/cid/client-secret")
      # Count secret-endpoint GETs; $CASE/kc-secret-fail-after=N makes
      # GET N+1 and later fail, simulating a read that breaks after an
      # earlier validation read already succeeded.
      gets=$(cat "$CASE/kc-secret-gets" 2>/dev/null || printf '0')
      gets=$((gets + 1))
      printf '%s' "$gets" >"$CASE/kc-secret-gets"
      if [ -f "$CASE/kc-secret-fail-after" ]; then
        fail_after=$(cat "$CASE/kc-secret-fail-after")
        if [ "$gets" -gt "$fail_after" ]; then
          printf 'kc_api: transient secret read failure\n' >&2
          return 22
        fi
      fi
      [ -f "$CASE/kc-secret" ] || return 22
      jq -Rs '{type:"secret", value:.}' <"$CASE/kc-secret"
      ;;
    "POST /clients/cid/client-secret")
      printf '%s' 'rotated-by-keycloak' >"$CASE/kc-secret"
      printf 'post\n' >>"$CASE/calls.log"
      jq -Rs '{type:"secret", value:.}' <"$CASE/kc-secret"
      ;;
    "PUT /clients/cid/client-secret")
      printf 'put\n' >>"$CASE/calls.log"
      return 22
      ;;
    *)
      return 22
      ;;
  esac
}

# --- case 1: Secret <- Keycloak sync ----------------------------------------

# Equal on both sides: no write, no restart, and never a PUT back.
reset_case
printf '%s' 'keycloak-issued-secret-1001' >"$CASE/kc-secret"
cp -- "$CASE/kc-secret" "$CASE/secret.raw"
status=0
_realm_sync_console_client_secret cid 2>"$CASE/log" || status=$?
if [ "$status" -eq 1 ] && [ ! -f "$CASE/calls.log" ] &&
  ! grep -qF -f "$CASE/kc-secret" "$CASE/log"; then
  ok "sync equal: returns 1, oc untouched (no create/apply/restart), no PUT, value never logged"
else
  bad "sync equal misbehaved (status=$status)"
fi

# Fresh namespace: the Secret does not exist; Keycloak's value creates it
# byte-for-byte, and no restart happens (nothing mounts it yet).
reset_case
printf '%s' 'keycloak-issued-secret-1001' >"$CASE/kc-secret"
status=0
_realm_sync_console_client_secret cid 2>"$CASE/log" || status=$?
creates=$(grep -c '^create$' "$CASE/calls.log" 2>/dev/null || true)
applies=$(grep -c '^apply$' "$CASE/calls.log" 2>/dev/null || true)
if [ "$status" -eq 0 ] && [ "${creates:-0}" = "1" ] && [ "${applies:-0}" = "1" ] &&
  cmp -s "$CASE/secret.raw" "$CASE/kc-secret" &&
  ! grep -qx 'restart' "$CASE/calls.log" 2>/dev/null &&
  ! grep -qx 'put' "$CASE/calls.log" 2>/dev/null &&
  ! grep -qx 'post' "$CASE/calls.log" 2>/dev/null &&
  grep -qF 'console client secret synced from Keycloak (agents-jukebox-console-client/client-secret)' "$CASE/log" &&
  ! grep -qF -f "$CASE/kc-secret" "$CASE/log"; then
  ok "sync create: Secret created with Keycloak's bytes, no restart, no PUT/POST, value never logged"
else
  bad "sync create misbehaved (status=$status, creates=${creates:-0}, applies=${applies:-0})"
fi

# Drift: the Secret holds a stale value and the Deployment mounts it — the
# Secret is patched to Keycloak's bytes and the console restarts once.
reset_case
printf '%s' 'keycloak-issued-secret-1001' >"$CASE/kc-secret"
printf '%s' 'stale-secret-0002' >"$CASE/secret.raw"
touch "$CASE/deploy-mounts"
status=0
_realm_sync_console_client_secret cid 2>"$CASE/log" || status=$?
restarts=$(grep -c '^restart$' "$CASE/calls.log" 2>/dev/null || true)
if [ "$status" -eq 0 ] && cmp -s "$CASE/secret.raw" "$CASE/kc-secret" &&
  [ "${restarts:-0}" = "1" ] &&
  ! grep -qx 'put' "$CASE/calls.log" 2>/dev/null &&
  ! grep -qx 'post' "$CASE/calls.log" 2>/dev/null &&
  ! grep -qF -f "$CASE/kc-secret" "$CASE/log"; then
  ok "sync drift: Secret patched to Keycloak's bytes, exactly one console restart, no PUT/POST"
else
  bad "sync drift misbehaved (status=$status, restarts=${restarts:-0})"
fi

# The healed pair is then a no-op on the next run.
status=0
_realm_sync_console_client_secret cid 2>"$CASE/log2" || status=$?
restarts=$(grep -c '^restart$' "$CASE/calls.log" 2>/dev/null || true)
if [ "$status" -eq 1 ] && [ "${restarts:-0}" = "1" ]; then
  ok "sync drift: the next run sees equality (returns 1) and does not restart again"
else
  bad "sync drift: post-heal run misbehaved (status=$status, restarts=${restarts:-0})"
fi

# --- case 2: empty Keycloak value rotates exactly once ----------------------
#
# A confidential client whose stored secret reads back empty is rotated
# with a single POST; the Secret then takes the rotated value.

reset_case
: >"$CASE/kc-secret"
status=0
_realm_sync_console_client_secret cid 2>"$CASE/log" || status=$?
posts=$(grep -c '^post$' "$CASE/calls.log" 2>/dev/null || true)
if [ "$status" -eq 0 ] && [ "${posts:-0}" = "1" ] &&
  cmp -s "$CASE/secret.raw" "$CASE/kc-secret" &&
  grep -qF 'rotated-by-keycloak' "$CASE/kc-secret" &&
  ! grep -qx 'put' "$CASE/calls.log" 2>/dev/null &&
  ! grep -qF 'rotated-by-keycloak' "$CASE/log"; then
  ok "rotate: empty Keycloak secret -> exactly one POST, Secret takes the rotated value, value never logged"
else
  bad "rotate misbehaved (status=$status, posts=${posts:-0})"
fi

# --- case 3: a still-public client fails with the real cause ---------------

reset_case
printf '%s' 'true' >"$CASE/kc-public"
status=0
err=$( ( _realm_sync_console_client_secret cid ) 2>&1 >/dev/null ) || status=$?
posts=$(grep -c '^post$' "$CASE/calls.log" 2>/dev/null || true)
if [ "$status" -ne 0 ] &&
  printf '%s' "$err" | grep -qF "install.sh: error: client agents-jukebox-console-web is still public; it has no client secret — re-run the 'realm' step (it reconciles the web client from the realm template)" &&
  ! printf '%s' "$err" | grep -qF 'curl:' &&
  [ "${posts:-0}" = "0" ] && [ ! -f "$CASE/secret.raw" ] &&
  [ ! -f "$CASE/kc-secret-gets" ]; then
  ok "public client: clear die naming publicClient, no secret-endpoint read, no rotate, no Secret write"
else
  bad "public client did not die with the clear message (status=$status)"
fi

# --- case 4: step_realm's client order and web-client sync ----------------
#
# _realm_reconcile_client is stubbed to capture its argument (it is unit-
# tested by the realm tests); the sync itself is stubbed here too (case 1
# covers it) so this pins the flag gating, the reconcile order and the
# target of the sync — and that the console object is reconciled exactly
# as the template declares it (no runtime publicClient flip, #285).

run_step_realm_case() {
  (
    CONSOLE_CLIENT_CONFIDENTIAL="$1"
    TEST_USER=""
    TEST_USERS_NONADMIN=""
    # shellcheck disable=SC2329 # invoked indirectly by step_realm
    kc_token() { KC_TOKEN="stub-token"; }
    # shellcheck disable=SC2329
    _realm_reconcile_client() {
      printf '%s\n' "$1" >>"$CASE/clients.all"
      printf 'client %s\n' "$(jq -r '.clientId' <<<"$1")" >>"$CASE/order.log"
      return 1
    }
    # #364 — client-scope reconciliation is exercised by
    # keycloak-client-scopes.test.sh; here it must not call the KMS stub.
    # shellcheck disable=SC2329
    _realm_reconcile_client_scope() { return 1; }
    # shellcheck disable=SC2329
    _realm_ensure_group() { return 1; }
    # shellcheck disable=SC2329
    _realm_sync_console_client_secret() {
      printf 'sync %s\n' "$1" >>"$CASE/order.log"
      return 1
    }
    # shellcheck disable=SC2329
    kc_api() {
      case "$1 $2" in
        # Same realm settings as the template -> the realm PUT is a no-op.
        "GET ") jq -c '.realm' "$REALM_TPL" ;;
        "GET /clients?clientId=agents-jukebox-console-web") printf '[{"id":"web-id"}]\n' ;;
        *) return 22 ;;
      esac
    }
    step_realm
  )
}

reset_case
status=0
run_step_realm_case true 2>"$CASE/log" || status=$?
want_count=$(jq '.clients | length' "$REALM_TPL")
got_count=$(wc -l <"$CASE/clients.all" 2>/dev/null || printf '0')
jq -c 'select(.clientId=="agents-jukebox-console")' "$CASE/clients.all" >"$CASE/console.actual" 2>/dev/null
jq -c 'select(.clientId=="agents-jukebox-console-web")' "$CASE/clients.all" >"$CASE/web.actual" 2>/dev/null
jq -c 'select(.clientId=="agents-jukebox-gateway")' "$CASE/clients.all" >"$CASE/gw.actual" 2>/dev/null
jq -c '.clients[] | select(.clientId=="agents-jukebox-console")' "$REALM_TPL" >"$CASE/console.expected"
jq -c '.clients[] | select(.clientId=="agents-jukebox-console-web")' "$REALM_TPL" >"$CASE/web.expected"
jq -c '.clients[] | select(.clientId=="agents-jukebox-gateway")' "$REALM_TPL" >"$CASE/gw.expected"
jq -r '.clients[].clientId | "client " + .' "$REALM_TPL" >"$CASE/order.expected"
printf 'sync web-id\n' >>"$CASE/order.expected"
if [ "$status" -eq 0 ] &&
  cmp -s "$CASE/order.expected" "$CASE/order.log" &&
  [ "${got_count:-0}" = "$want_count" ] &&
  cmp -s "$CASE/console.expected" "$CASE/console.actual" &&
  cmp -s "$CASE/web.expected" "$CASE/web.actual" &&
  cmp -s "$CASE/gw.expected" "$CASE/gw.actual" &&
  jq -e '.publicClient == false' "$CASE/web.actual" >/dev/null; then
  ok "realm flag on: console reconciled unflipped, web client reconciled confidential, sync targets web-id, ${want_count} clients in template order"
else
  bad "realm flag on misbehaved (status=$status, clients=${got_count:-0}/$want_count)"
fi

reset_case
status=0
run_step_realm_case false 2>"$CASE/log" || status=$?
want_count=$(jq '.clients | length' "$REALM_TPL")
got_count=$(wc -l <"$CASE/clients.all" 2>/dev/null || printf '0')
jq -c 'select(.clientId=="agents-jukebox-console")' "$CASE/clients.all" >"$CASE/console.actual" 2>/dev/null
jq -c 'select(.clientId=="agents-jukebox-console-web")' "$CASE/clients.all" >"$CASE/web.actual" 2>/dev/null
jq -c 'select(.clientId=="agents-jukebox-gateway")' "$CASE/clients.all" >"$CASE/gw.actual" 2>/dev/null
jq -c '.clients[] | select(.clientId=="agents-jukebox-console")' "$REALM_TPL" >"$CASE/console.expected"
jq -c '.clients[] | select(.clientId=="agents-jukebox-console-web")' "$REALM_TPL" >"$CASE/web.expected"
jq -c '.clients[] | select(.clientId=="agents-jukebox-gateway")' "$REALM_TPL" >"$CASE/gw.expected"
jq -r '.clients[].clientId | "client " + .' "$REALM_TPL" >"$CASE/order.expected"
if [ "$status" -eq 0 ] &&
  cmp -s "$CASE/order.expected" "$CASE/order.log" &&
  [ "${got_count:-0}" = "$want_count" ] &&
  cmp -s "$CASE/console.expected" "$CASE/console.actual" &&
  cmp -s "$CASE/web.expected" "$CASE/web.actual" &&
  cmp -s "$CASE/gw.expected" "$CASE/gw.actual" &&
  ! grep -q '^sync ' "$CASE/order.log"; then
  ok "realm flag off: every template client reconciles byte-identically and no secret sync runs"
else
  bad "realm flag off misbehaved (status=$status, clients=${got_count:-0}/$want_count)"
fi

# Static pin: the public console client always keeps the device grant, the
# web client is always confidential with the groups mapper, and the
# template carries no client Secret material or Secret name. (The literal
# `client-secret` string IS present as Keycloak's
# `clientAuthenticatorType` value, so the pin is the Secret name and the
# absence of a stored `secret` field.)
if jq -e '.clients[] | select(.clientId=="agents-jukebox-console")
      | .publicClient == true
        and .attributes["oauth2.device.authorization.grant.enabled"] == "true"' "$REALM_TPL" >/dev/null &&
  jq -e '.clients[] | select(.clientId=="agents-jukebox-console-web")
      | .publicClient == false
        and .standardFlowEnabled == true
        and .serviceAccountsEnabled == false
        and (.attributes["oauth2.device.authorization.grant.enabled"] // null) == null' "$REALM_TPL" >/dev/null &&
  jq -e '.clients[] | select(.clientId=="agents-jukebox-console-web")
      | .protocolMappers[] | select(.name=="agents-jukebox-groups")
      | .config["full.path"] == "true" and .config["id.token.claim"] == "true"' "$REALM_TPL" >/dev/null &&
  jq -e '[.clients[] | has("secret")] | any | not' "$REALM_TPL" >/dev/null &&
  ! grep -qF 'agents-jukebox-console-client' "$REALM_TPL"; then
  ok "tracked realm template: public console client keeps the device grant, the web client is confidential with the groups mapper, no secret material"
else
  bad "tracked realm template no longer matches the two-client default"
fi

# --- case 5: redirect/post-logout union reaches both console clients -------

# A fresh client (first GET returns []) must be POSTed with the console
# callback, the web origin and the post-logout attribute for both
# agents-jukebox-console and agents-jukebox-console-web, and nothing is PUT.

redirect_union_case() {
  local id="$1"
  (
    CLIENT_ID="$id"
    # shellcheck disable=SC2329 # invoked indirectly by _realm_reconcile_client
    kc_api() {
      local gets
      case "$1 $2" in
        "GET /clients?clientId=$CLIENT_ID")
          gets=$(cat "$CASE/get-count" 2>/dev/null || printf '0')
          gets=$((gets + 1))
          printf '%s' "$gets" >"$CASE/get-count"
          if [ "$gets" = "1" ]; then
            printf '[]\n'
          else
            jq -c '[. + {id:"cid"}]' "$CASE/client-post.json"
          fi
          ;;
        "POST /clients")
          cat >"$CASE/client-post.json"
          printf 'post\n' >>"$CASE/calls.log"
          ;;
        "PUT /clients/cid")
          printf 'put\n' >>"$CASE/calls.log"
          ;;
        *) return 22 ;;
      esac
    }
    # shellcheck disable=SC2329
    _realm_reconcile_mapper() { return 1; }
    # #364 round 2 — the optional-scope attachment is covered by
    # keycloak-client-scopes.test.sh; this case pins the redirect union only.
    # shellcheck disable=SC2329
    _realm_attach_optional_client_scopes() { return 1; }
    _realm_reconcile_client "$(jq -c --arg id "$id" '.clients[] | select(.clientId==$id)' "$REALM_TPL")"
  )
}

reset_case
status=0
redirect_union_case agents-jukebox-console 2>"$CASE/log" || status=$?
if [ "$status" -eq 0 ] &&
  jq -e '.clientId == "agents-jukebox-console" and .publicClient == true and
         .redirectUris == ["https://console.example.invalid/api/auth/callback"] and
         .webOrigins == ["https://console.example.invalid"] and
         .attributes["post.logout.redirect.uris"] == "https://console.example.invalid/"' \
    "$CASE/client-post.json" >/dev/null &&
  ! grep -qx 'put' "$CASE/calls.log" 2>/dev/null; then
  ok "redirect union: the public console client is created with the callback, web origin and post-logout URI, no PUT"
else
  bad "redirect union: public console client creation misbehaved (status=$status)"
fi

reset_case
status=0
redirect_union_case agents-jukebox-console-web 2>"$CASE/log" || status=$?
if [ "$status" -eq 0 ] &&
  jq -e '.clientId == "agents-jukebox-console-web" and .publicClient == false and
         .redirectUris == ["https://console.example.invalid/api/auth/callback"] and
         .webOrigins == ["https://console.example.invalid"] and
         .attributes["post.logout.redirect.uris"] == "https://console.example.invalid/"' \
    "$CASE/client-post.json" >/dev/null &&
  ! grep -qx 'put' "$CASE/calls.log" 2>/dev/null; then
  ok "redirect union: the confidential web client is created with the callback, web origin and post-logout URI, no PUT"
else
  bad "redirect union: web client creation misbehaved (status=$status)"
fi

# --- case 6: conditional console values render ------------------------------

render_console_case() {
  (
    CONSOLE_CLIENT_CONFIDENTIAL="$1"
    # #627 — optional second argument: the allowed-groups parameter.
    CONSOLE_ALLOWED_GROUPS="${2:-}"
    NS_UID="1000000000"
    CONSOLE_TAG="test-tag"
    CONSOLE_DIGEST=""
    STORAGE_CLASS_RWX="rwx-test"
    STORAGE_CLASS_RWO="rwo-test"
    # #401 — the resolved agent-volume knobs the values render reads (the
    # real caller runs load_params first).
    AGENT_VOLUME_STORAGE_CLASS="rwx-test"
    AGENT_VOLUME_ACCESS_MODE="ReadWriteMany"
    AGENT_VOLUME_BINDING_MODE="Immediate"
    AGENT_MAX_PER_USER="5"
    AGENT_MAX_KEPT_VOLUMES_PER_USER="5"
    STORAGE_QUOTA_ENABLED="true"
    STORAGE_QUOTA_PVCS="30"
    STORAGE_QUOTA_STORAGE="300Gi"
    POSTGRESQL_NETWORK_POLICY_ENABLED="true"
    POSTGRESQL_CA_SECRET=""
    POSTGRESQL_CA_SECRET_KEY=""
    MAAS_HOST="maas.example.invalid"
    MAAS_MODEL="publishers/example/models/model"
    # shellcheck disable=SC2329 # invoked indirectly by step_console
    values_file_path() { printf '%s' "$CASE/console-values.yaml"; }
    # shellcheck disable=SC2329
    require_gitignored() { :; }
    # shellcheck disable=SC2329
    helm_converge() {
      printf 'helm\n' >>"$CASE/calls.log"
      return 0
    }
    step_console
  )
}

reset_case
printf '%s' 'fixture-client-secret-0003' >"$CASE/secret.raw"
status=0
render_console_case true 2>"$CASE/log" || status=$?
VALUES="$CASE/console-values.yaml"
if [ "$status" -eq 0 ] &&
  yq -e '.console.auth.clientId == "agents-jukebox-console-web"' "$VALUES" >/dev/null &&
  yq -e '.console.auth.clientSecret.secretName == "agents-jukebox-console-client" and .console.auth.clientSecret.secretKey == "client-secret"' "$VALUES" >/dev/null &&
  ! grep -qF -f "$CASE/secret.raw" "$VALUES"; then
  ok "render flag on: console.auth.clientId selects the web client, clientSecret names the Secret/key, no secret value on disk"
else
  bad "render flag on misbehaved (status=$status)"
fi

reset_case
printf '%s' 'fixture-client-secret-0003' >"$CASE/secret.raw"
status=0
render_console_case false 2>"$CASE/log" || status=$?
VALUES="$CASE/console-values.yaml"
if [ "$status" -eq 0 ] &&
  yq -e '.console.auth.clientId == "agents-jukebox-console"' "$VALUES" >/dev/null &&
  yq -e '.console.auth | has("clientSecret") | not' "$VALUES" >/dev/null &&
  [ "$(grep -A1 '^    publicUrl:' "$VALUES" | tail -n1)" = "agentVolumes:" ] &&
  ! grep -qF -f "$CASE/secret.raw" "$VALUES"; then
  ok "render flag off: public clientId, no clientSecret key, byte-identical line flow, no secret value on disk"
else
  bad "render flag off misbehaved (status=$status)"
fi

# #627 — the allowed-groups value renders as console.auth.allowedGroups, with
# the client flag off and on; empty renders no line (the flag-off case above
# is the byte-identity proof).
reset_case
status=0
render_console_case false /agents-jukebox-users 2>"$CASE/log" || status=$?
VALUES="$CASE/console-values.yaml"
if [ "$status" -eq 0 ] &&
  yq -e '.console.auth.allowedGroups == "/agents-jukebox-users"' "$VALUES" >/dev/null &&
  yq -e '.console.auth | has("clientSecret") | not' "$VALUES" >/dev/null; then
  ok "render flag off + CONSOLE_ALLOWED_GROUPS: console.auth.allowedGroups is set"
else
  bad "render flag off + CONSOLE_ALLOWED_GROUPS misbehaved (status=$status)"
fi

reset_case
printf '%s' 'fixture-client-secret-0003' >"$CASE/secret.raw"
status=0
render_console_case true '/agents-jukebox-users,/team/devs' 2>"$CASE/log" || status=$?
VALUES="$CASE/console-values.yaml"
if [ "$status" -eq 0 ] &&
  yq -e '.console.auth.clientSecret.secretName == "agents-jukebox-console-client"' "$VALUES" >/dev/null &&
  yq -e '.console.auth.allowedGroups == "/agents-jukebox-users,/team/devs"' "$VALUES" >/dev/null; then
  ok "render flag on + CONSOLE_ALLOWED_GROUPS: clientSecret and allowedGroups both parse"
else
  bad "render flag on + CONSOLE_ALLOWED_GROUPS misbehaved (status=$status)"
fi

# Defensive guard: flag on but no Secret yet (an `install.sh console`
# before any flag-on `realm`) dies before writing the values file.
reset_case
status=0
render_console_case true 2>"$CASE/log" || status=$?
if [ "$status" -ne 0 ] &&
  grep -qF "needs Secret agents-jukebox-console-client holding agents-jukebox-console-web's client secret; run 'install.sh realm console' (the 'realm' step owns the value)" "$CASE/log" &&
  [ ! -f "$CASE/console-values.yaml" ]; then
  ok "render flag on + missing Secret dies before writing values (console before realm)"
else
  bad "render flag on + missing Secret did not die before writing values (status=$status)"
fi

# --- case 7: the secret-free verify assertion -------------------------------
#
# Four assertions: the web client is confidential, the Secret key exists,
# the Secret is byte-equal to the web client's CURRENT Keycloak secret
# (#300 — stale detected, unreadable distinguished, never rotated), and
# the public console client is still public. The stubs serve the web
# client's list entry as id `web`, its secret from $CASE/kc-secret, and
# record any PUT/POST so "verify never rotates" is an observation.

verify_unit_case() {
  local STUB_WEB_PUBLIC="$1" STUB_CONSOLE_PUBLIC="$2"
  local STUB_WEB_LIST="${3:-}" STUB_CONSOLE_LIST="${4:-}"
  (
    # shellcheck disable=SC2329 # invoked indirectly by the helper
    kc_token() { KC_TOKEN="stub-token"; }
    # shellcheck disable=SC2329
    kc_api() {
      case "$1 $2" in
        'GET /clients?clientId=agents-jukebox-console-web')
          # $3 replaces the list body; a 200 answer of `[]` is the
          # unknown-client case (lookup failure, not a wrong flag).
          if [ -n "$STUB_WEB_LIST" ]; then
            printf '%s\n' "$STUB_WEB_LIST"
          else
            printf '[{"id":"web","publicClient":%s}]\n' "$STUB_WEB_PUBLIC"
          fi
          ;;
        'GET /clients/web/client-secret')
          # The web client's Keycloak-held secret; absent = the endpoint
          # 404s (an unreadable value, distinct from a stale Secret).
          [ -f "$CASE/kc-secret" ] || return 22
          jq -Rs '{value:.}' <"$CASE/kc-secret"
          ;;
        'PUT /clients/web/client-secret')
          # Recorded so a verify-time rotation would be observed.
          printf 'put\n' >>"$CASE/calls.log"
          return 22
          ;;
        'POST /clients/web/client-secret')
          printf 'post\n' >>"$CASE/calls.log"
          return 22
          ;;
        'GET /clients?clientId=agents-jukebox-console')
          if [ -n "$STUB_CONSOLE_LIST" ]; then
            printf '%s\n' "$STUB_CONSOLE_LIST"
          else
            printf '[{"id":"cid","publicClient":%s}]\n' "$STUB_CONSOLE_PUBLIC"
          fi
          ;;
        *) return 22 ;;
      esac
    }
    _verify_console_client_confidential
  )
}

reset_case
printf '%s' 'fixture-client-secret-0003' >"$CASE/secret.raw"
status=0
verify_unit_case true false >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'verify: console web client agents-jukebox-console-web is not confidential' "$CASE/err"; then
  ok "verify unit: web publicClient=true returns 1 and names the web client"
else
  bad "verify unit: web publicClient=true returned $status"
fi

reset_case
printf '%s' 'fixture-client-secret-0003' >"$CASE/secret.raw"
cp -- "$CASE/secret.raw" "$CASE/kc-secret"
status=0
verify_unit_case false true >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 0 ] &&
  ! grep -qF 'stale' "$CASE/err" &&
  [ ! -f "$CASE/calls.log" ] &&
  ! grep -qF 'fixture-client-secret-0003' "$CASE/out" "$CASE/err"; then
  ok "verify unit: web confidential + console public + Secret byte-equal to Keycloak returns 0, no rotation"
else
  bad "verify unit: healthy state returned $status"
fi

reset_case
status=0
verify_unit_case false true >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'verify: Secret agents-jukebox-console-client has no client-secret' "$CASE/err"; then
  ok "verify unit: web confidential + missing Secret returns 1 and names the Secret key"
else
  bad "verify unit: missing Secret returned $status"
fi

reset_case
printf '%s' 'fixture-client-secret-0003' >"$CASE/secret.raw"
cp -- "$CASE/secret.raw" "$CASE/kc-secret"
status=0
verify_unit_case false false >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'verify: console client agents-jukebox-console is not public' "$CASE/err"; then
  ok "verify unit: a confidential console client returns 1 (CLI device grant needs it public)"
else
  bad "verify unit: confidential console client returned $status"
fi

# A 200 answer of `[]` (the client is not in Keycloak) is a lookup
# failure, not a wrong flag: it must log the "could not read" line and
# still return 1 instead of dying (285 r1).
reset_case
printf '%s' 'fixture-client-secret-0003' >"$CASE/secret.raw"
status=0
verify_unit_case false true '[]' >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'verify: could not read client agents-jukebox-console-web' "$CASE/err" &&
  ! grep -qF 'is not confidential' "$CASE/err" &&
  ! grep -qF 'install.sh: error:' "$CASE/err"; then
  ok "verify unit: an empty web client list is a lookup failure (could not read), not a wrong flag"
else
  bad "verify unit: empty web client list did not report a lookup failure (status=$status)"
fi

# The console client's read gets the same distinction.
reset_case
printf '%s' 'fixture-client-secret-0003' >"$CASE/secret.raw"
cp -- "$CASE/secret.raw" "$CASE/kc-secret"
status=0
verify_unit_case false true '' '[]' >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'verify: could not read client agents-jukebox-console from Keycloak' "$CASE/err" &&
  ! grep -qF 'is not public' "$CASE/err" &&
  ! grep -qF 'install.sh: error:' "$CASE/err"; then
  ok "verify unit: an empty console client list is a lookup failure (could not read), not a wrong flag"
else
  bad "verify unit: empty console client list did not report a lookup failure (status=$status)"
fi

# #300 — a Secret left by an earlier install holds the wrong bytes. It
# must fail naming the owner step, never print either value, and never
# rotate (no POST/PUT: `realm` owns the write).
reset_case
printf '%s' 'stale-secret-0002' >"$CASE/secret.raw"
printf '%s' 'keycloak-issued-secret-1001' >"$CASE/kc-secret"
status=0
verify_unit_case false true >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'verify: Secret agents-jukebox-console-client/client-secret is stale' "$CASE/err" &&
  grep -qF 'install.sh realm console' "$CASE/err" &&
  ! grep -qF 'stale-secret-0002' "$CASE/out" "$CASE/err" &&
  ! grep -qF 'keycloak-issued-secret-1001' "$CASE/out" "$CASE/err" &&
  ! grep -qxE 'post|put' "$CASE/calls.log" 2>/dev/null; then
  ok "verify unit: a Secret holding another value fails as stale, names 'install.sh realm console', never prints either secret, never rotates"
else
  bad "verify unit: stale Secret misbehaved (status=$status)"
fi

# The staleness assertion runs before the public-console-client check
# (the spec'd order), so a stale Secret is reported as stale even when
# the console client is also wrong.
reset_case
printf '%s' 'stale-secret-0002' >"$CASE/secret.raw"
printf '%s' 'keycloak-issued-secret-1001' >"$CASE/kc-secret"
status=0
verify_unit_case false false >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'is stale' "$CASE/err" &&
  ! grep -qF 'is not public' "$CASE/err"; then
  ok "verify unit: the staleness check runs before the public-console-client check"
else
  bad "verify unit: staleness ordering misbehaved (status=$status)"
fi

# An unreadable Keycloak secret (endpoint 404s, or reads back empty) is
# its own failure, not "stale": the Secret may well be correct.
reset_case
printf '%s' 'fixture-client-secret-0003' >"$CASE/secret.raw"
status=0
verify_unit_case false true >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'verify: could not read the client secret of agents-jukebox-console-web from Keycloak' "$CASE/err" &&
  ! grep -qF 'is stale' "$CASE/err" &&
  ! grep -qF 'install.sh: error:' "$CASE/err"; then
  ok "verify unit: a missing Keycloak secret reports 'could not read the client secret', not staleness"
else
  bad "verify unit: missing Keycloak secret misreported (status=$status)"
fi

reset_case
printf '%s' 'fixture-client-secret-0003' >"$CASE/secret.raw"
: >"$CASE/kc-secret"
status=0
verify_unit_case false true >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'verify: could not read the client secret of agents-jukebox-console-web from Keycloak' "$CASE/err" &&
  ! grep -qF 'is stale' "$CASE/err" &&
  ! grep -qxE 'post|put' "$CASE/calls.log" 2>/dev/null; then
  ok "verify unit: an empty Keycloak secret is unreadable (not stale) and is never rotated by verify"
else
  bad "verify unit: empty Keycloak secret misreported (status=$status)"
fi

# A client-read failure must return 1 (the caller appends it to failures[])
# rather than die, so step_verify still reports the other pending rows.
reset_case
printf '%s' 'fixture-client-secret-0003' >"$CASE/secret.raw"
status=0
(
  # shellcheck disable=SC2329 # invoked indirectly by the helper
  kc_token() { KC_TOKEN="stub-token"; }
  # shellcheck disable=SC2329
  kc_api() { return 22; }
  _verify_console_client_confidential
) >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'verify: could not read client agents-jukebox-console-web' "$CASE/err" &&
  ! grep -qF 'install.sh: error:' "$CASE/err"; then
  ok "verify unit: a Keycloak client-read failure returns 1 instead of dying (report-all path)"
else
  bad "verify unit: Keycloak client-read failure did not return 1 (status=$status)"
fi

# step_verify-level: every pre-existing check stubbed green so the only
# possible failure is the flag-gated confidential assertion.
verify_step_case() {
  local flag="$1" STUB_WEB_PUBLIC="$2" STUB_CONSOLE_PUBLIC="$3"
  (
    CONSOLE_CLIENT_CONFIDENTIAL="$flag"
    TMPD="$CASE/tmpd"
    mkdir -p "$TMPD"
    # shellcheck disable=SC2329 # invoked indirectly by step_verify
    _pods_ready() { return 0; }
    # shellcheck disable=SC2329
    ops_status() { return 0; }
    # shellcheck disable=SC2329
    kc_token() {
      printf 'token\n' >>"$CASE/kc-calls.marker"
      KC_TOKEN="stub-token"
    }
    # shellcheck disable=SC2329
    kc_api() {
      printf '%s %s\n' "$1" "$2" >>"$CASE/kc-calls.marker"
      case "$1 $2" in
        'GET /clients?clientId=agents-jukebox-console-web')
          printf '[{"id":"web","publicClient":%s}]\n' "$STUB_WEB_PUBLIC"
          ;;
        'GET /clients/web/client-secret')
          [ -f "$CASE/kc-secret" ] || return 22
          jq -Rs '{value:.}' <"$CASE/kc-secret"
          ;;
        'PUT /clients/web/client-secret')
          printf 'put\n' >>"$CASE/calls.log"
          return 22
          ;;
        'POST /clients/web/client-secret')
          printf 'post\n' >>"$CASE/calls.log"
          return 22
          ;;
        'GET /clients?clientId=agents-jukebox-console')
          printf '[{"id":"cid","publicClient":%s}]\n' "$STUB_CONSOLE_PUBLIC"
          ;;
        *) return 22 ;;
      esac
    }
    # shellcheck disable=SC2329
    curl() {
      local arg has_w=0 has_dump=0 url=""
      for arg in "$@"; do
        case "$arg" in
          -w*) has_w=1 ;;
          -D) has_dump=1 ;;
          http*) url="$arg" ;;
        esac
      done
      case "$url" in
        */api/health | */api/ready)
          [ "$has_w" = 1 ] && printf '200'
          ;;
        */api/auth/me)
          [ "$has_w" = 1 ] && printf '401'
          ;;
        */api/auth/login)
          if [ "$has_dump" = 1 ]; then
            printf 'HTTP/1.1 302 Found\r\nLocation: %s/realms/%s/protocol/openid-connect/auth\r\n\r\n' "$KEYCLOAK_URL" "$REALM"
          else
            printf '302'
          fi
          ;;
      esac
      return 0
    }
    step_verify
  )
}

reset_case
status=0
verify_step_case true true true >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'verify failed: console confidential mode (CONSOLE_CLIENT_CONFIDENTIAL=true) is not in the expected state' "$CASE/err"; then
  ok "step_verify flag on + a public web client fails with the aggregate message"
else
  bad "step_verify flag on + public web client did not fail as expected (status=$status)"
fi

reset_case
printf '%s' 'fixture-client-secret-0003' >"$CASE/secret.raw"
cp -- "$CASE/secret.raw" "$CASE/kc-secret"
status=0
verify_step_case true false true >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 0 ] && ! grep -q 'verify failed' "$CASE/err" &&
  [ ! -f "$CASE/calls.log" ] &&
  ! grep -qxE 'post|put' "$CASE/calls.log" 2>/dev/null; then
  ok "step_verify flag on + web confidential + console public + Secret byte-equal passes, nothing rotated"
else
  bad "step_verify flag on + healthy state failed (status=$status)"
fi

# #300 at the step level: a stale Secret is a verify failure, and the
# aggregate message names the owner step.
reset_case
printf '%s' 'stale-secret-0002' >"$CASE/secret.raw"
printf '%s' 'keycloak-issued-secret-1001' >"$CASE/kc-secret"
status=0
verify_step_case true false true >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'verify: Secret agents-jukebox-console-client/client-secret is stale' "$CASE/err" &&
  grep -qF 'byte-equal to the web client' "$CASE/err" &&
  grep -qF "install.sh realm console" "$CASE/err" &&
  ! grep -qF 'stale-secret-0002' "$CASE/out" "$CASE/err" &&
  ! grep -qF 'keycloak-issued-secret-1001' "$CASE/out" "$CASE/err" &&
  ! grep -qxE 'post|put' "$CASE/calls.log" 2>/dev/null; then
  ok "step_verify flag on + stale Secret fails with the aggregate message naming 'install.sh realm console', never prints either value"
else
  bad "step_verify flag on + stale Secret misbehaved (status=$status)"
fi

reset_case
status=0
verify_step_case true false true >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'verify failed: console confidential mode (CONSOLE_CLIENT_CONFIDENTIAL=true) is not in the expected state' "$CASE/err"; then
  ok "step_verify flag on + missing Secret fails with the aggregate message"
else
  bad "step_verify flag on + missing Secret did not fail as expected (status=$status)"
fi

reset_case
status=0
verify_step_case false true false >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 0 ] && ! grep -q 'verify failed' "$CASE/err" &&
  [ ! -f "$CASE/kc-calls.marker" ]; then
  ok "step_verify flag off makes no Keycloak call and never consults the confidential assertion"
else
  bad "step_verify flag off consulted the confidential assertion or called Keycloak (status=$status)"
fi

# --- case 8: fail-closed guards (review 255b) -------------------------------

# A transient client-read failure dies with the read-specific message and
# never reaches the secret endpoint.
reset_case
touch "$CASE/kc-get-fails"
status=0
err=$( ( _realm_sync_console_client_secret cid ) 2>&1 >/dev/null ) || status=$?
if [ "$status" -ne 0 ] &&
  printf '%s' "$err" | grep -qF 'install.sh: error: failed to read client agents-jukebox-console-web while syncing its secret' &&
  [ ! -f "$CASE/kc-secret-gets" ] &&
  [ ! -f "$CASE/secret.raw" ]; then
  ok "guard: a failing client read dies with the read message before any secret read or write"
else
  bad "guard: a failing client read did not die as expected (status=$status)"
fi

# A read that breaks after the initial validation (the cmp already ran
# and found drift) must die at the apply-time validation instead of
# calling secret_apply with nothing, which would patch the Secret to an
# empty value.
reset_case
printf '%s' 'keycloak-issued-secret-1001' >"$CASE/kc-secret"
printf '%s' 'stale-secret-0002' >"$CASE/secret.raw"
touch "$CASE/deploy-mounts"
printf '2' >"$CASE/kc-secret-fail-after"
status=0
err=$( ( _realm_sync_console_client_secret cid ) 2>&1 >/dev/null ) || status=$?
if [ "$status" -ne 0 ] &&
  printf '%s' "$err" | grep -qF 'install.sh: error: could not read a non-empty client secret from Keycloak; refusing to write Secret agents-jukebox-console-client/client-secret' &&
  cmp -s "$CASE/secret.raw" <(printf '%s' 'stale-secret-0002') &&
  [ ! -f "$CASE/calls.log" ]; then
  ok "guard: an apply-time empty read dies before secret_apply writes an empty Secret"
else
  bad "guard: apply-time empty read wrote or misbehaved (status=$status)"
fi

# Even if the apply-time read fails after its own validation succeeded,
# secret_apply's manifest guard must stop the empty value at the
# create->apply boundary: the dry-run create runs (it logs) but the
# apply stage never does, so the stored Secret keeps its old bytes.
reset_case
printf '%s' 'keycloak-issued-secret-1001' >"$CASE/kc-secret"
printf '%s' 'stale-secret-0002' >"$CASE/secret.raw"
touch "$CASE/deploy-mounts"
printf '3' >"$CASE/kc-secret-fail-after"
status=0
err=$( ( _realm_sync_console_client_secret cid ) 2>&1 >/dev/null ) || status=$?
creates=$(grep -c '^create$' "$CASE/calls.log" 2>/dev/null || true)
applies=$(grep -c '^apply$' "$CASE/calls.log" 2>/dev/null || true)
if [ "$status" -ne 0 ] &&
  printf '%s' "$err" | grep -qF 'install.sh: error: failed to write Secret agents-jukebox-console-client/client-secret from the Keycloak client secret' &&
  [ "${creates:-0}" = "1" ] && [ "${applies:-0}" = "0" ] &&
  cmp -s "$CASE/secret.raw" <(printf '%s' 'stale-secret-0002'); then
  ok "guard: secret_apply refuses an empty manifest, so a last-moment read failure cannot write an empty Secret"
else
  bad "guard: empty manifest reached apply (status=$status, creates=${creates:-0}, applies=${applies:-0})"
fi

# A failed console restart after a changed Secret is fatal: the sync runs
# in step_realm's errexit-suppressed tree, so it needs its own guard or
# it reports success while the pod keeps the old mounted secret.
reset_case
printf '%s' 'keycloak-issued-secret-1001' >"$CASE/kc-secret"
printf '%s' 'stale-secret-0002' >"$CASE/secret.raw"
touch "$CASE/deploy-mounts" "$CASE/rollout-fails"
status=0
err=$( ( _realm_sync_console_client_secret cid ) 2>&1 >/dev/null ) || status=$?
applies=$(grep -c '^apply$' "$CASE/calls.log" 2>/dev/null || true)
if [ "$status" -ne 0 ] &&
  printf '%s' "$err" | grep -qF 'install.sh: error: failed to restart the console after syncing its client secret' &&
  [ "${applies:-0}" = "1" ] &&
  ! printf '%s' "$err" | grep -qF 'console client secret synced from Keycloak'; then
  ok "guard: a failed console restart dies after the patch instead of reporting success"
else
  bad "guard: failed console restart was not fatal (status=$status, applies=${applies:-0})"
fi

exit "$fail"
