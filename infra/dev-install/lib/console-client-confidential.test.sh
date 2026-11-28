#!/usr/bin/env bash
# lib/console-client-confidential.test.sh — #255: the opt-in confidential
# console OIDC client. Proves, with file-backed oc/Keycloak stubs and no
# cluster:
#
# 1. the reserved-character generator (64 bytes, guaranteed `:@/+` prefix,
#    alphanumeric tail, length guard);
# 2. the Secret create path (fresh namespace, no restart) and the
#    rotation-restart guard (a Deployment already mounting
#    AUTH_CLIENT_SECRET_PATH restarts once);
# 3. reuse never overwrites (and a wrong-length or trailing-newline value
#    stops the step instead of being silently replaced);
# 4. the Secret -> Keycloak sync: equal values PUT nothing, drift PUTs the
#    Secret's bytes exactly once, the second call sees equality, and an
#    empty Secret can never be stored;
# 5. step_realm's runtime publicClient flip (flag on/off), the ensure-then-
#    sync order, and that the tracked realm template stays public;
# 6. step_console's conditional console.auth.clientSecret render (flag
#    on/off, flag-off byte-identical to the pre-#255 line flow, and the
#    flag-on missing-Secret guard that refuses an out-of-order `console`)
#    with no secret value ever in the values file;
# 7. the secret-free `verify` assertion, both as a unit matrix and through
#    step_verify, that a Keycloak client-read failure returns 1 instead
#    of dying (report-all convention), and that it is inert with the flag
#    off.
#
# Secret handling: this test never prints a secret. The Kubernetes Secret
# is represented by its raw bytes in $CASE/secret.raw (and its base64
# form is what the `oc get ... -o jsonpath` stub emits), the Keycloak-
# stored value by $CASE/kc-secret. The PUT body is compared to the
# Secret with cmp of process substitutions. All fixtures live in a
# mktemp dir that is removed on exit.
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
      cat >"$CASE/secret.raw"
      printf 'create\n' >>"$CASE/calls.log"
      printf 'kind: Secret\n'
      ;;
    apply)
      cat >/dev/null
      printf 'apply\n' >>"$CASE/calls.log"
      ;;
    logs)
      printf 'OIDC authentication enabled\n'
      ;;
    rollout)
      case "${2:-}" in
        restart) printf 'restart\n' >>"$CASE/calls.log" ;;
        status) : ;;
      esac
      ;;
    *)
      return 1
      ;;
  esac
}

# The Keycloak admin API, scoped to the console client secret (case 4).
kc_api() {
  local method="$1" path="$2"
  shift 2
  case "$method $path" in
    "GET /clients/cid/client-secret")
      [ -f "$CASE/kc-secret" ] || return 22
      jq -Rs '{type:"secret", value:.}' <"$CASE/kc-secret"
      ;;
    "PUT /clients/cid/client-secret")
      # The real endpoint rejects an empty body (curl -f, exit 22);
      # mirror that so the empty-Secret path fails closed here too.
      cat >"$CASE/put.body"
      [ -s "$CASE/put.body" ] || return 22
      jq -j '.value' "$CASE/put.body" >"$CASE/kc-secret"
      printf 'put\n' >>"$CASE/calls.log"
      ;;
    *)
      return 22
      ;;
  esac
}

# --- case 1: generator shape -------------------------------------------------

reset_case
gen_fail=""
for _i in $(seq 1 20); do
  v=$(rand_secret_reserved 64)
  if [ "${#v}" -ne 64 ]; then
    gen_fail="length ${#v} on iteration $_i"
    break
  fi
  if [ "${v:0:4}" != ':@/+' ]; then
    gen_fail="prefix mismatch on iteration $_i"
    break
  fi
  if [ -n "$(printf '%s' "$v" | tr -d 'A-Za-z0-9:@/+')" ]; then
    gen_fail="out-of-alphabet byte on iteration $_i"
    break
  fi
done
if [ -z "$gen_fail" ]; then
  ok "rand_secret_reserved 64: 64 bytes, guaranteed ':@/+' prefix, [A-Za-z0-9:@/+] tail (20 draws)"
else
  bad "rand_secret_reserved 64: $gen_fail"
fi

if [ "$(rand_secret_reserved 4)" = ':@/+' ]; then
  ok "rand_secret_reserved 4 is exactly ':@/+'"
else
  bad "rand_secret_reserved 4 is not exactly ':@/+'"
fi

status=0
err=$( (rand_secret_reserved 3) 2>&1 ) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -q 'length must be >= 4'; then
  ok "rand_secret_reserved 3 dies with the length message"
else
  bad "rand_secret_reserved 3 did not die as expected (status=$status, err=$err)"
fi

# --- case 2: create path on a fresh namespace --------------------------------

reset_case
status=0
( _ensure_console_client_secret ) 2>"$CASE/log" || status=$?
size=$(wc -c <"$CASE/secret.raw" 2>/dev/null || printf '0')
first4=$(head -c 4 "$CASE/secret.raw" 2>/dev/null || printf '')
offchars=$(tr -d 'A-Za-z0-9:@/+' <"$CASE/secret.raw" 2>/dev/null || printf 'bad')
if [ "$status" -eq 0 ] &&
  grep -qF 'created agents-jukebox-console-client (client-secret, length 64)' "$CASE/log" &&
  [ "$size" = "64" ] && [ "$first4" = ':@/+' ] && [ -z "$offchars" ] &&
  grep -qx 'create' "$CASE/calls.log" && grep -qx 'apply' "$CASE/calls.log" &&
  ! grep -qx 'restart' "$CASE/calls.log"; then
  ok "create path: generated 64-byte ': @ / +'-prefixed Secret via oc create/apply, no restart"
else
  bad "create path misbehaved (status=$status, size=$size; prefix/offalphabet checks failed)"
fi

# --- case 2b: rotation restart when the Deployment mounts the secret --------

reset_case
touch "$CASE/deploy-mounts"
status=0
( _ensure_console_client_secret ) 2>"$CASE/log" || status=$?
restarts=$(grep -c '^restart$' "$CASE/calls.log" 2>/dev/null || true)
if [ "$status" -eq 0 ] && [ "${restarts:-0}" = "1" ]; then
  ok "rotation restart: exactly one rollout restart when the Deployment mounts AUTH_CLIENT_SECRET_PATH"
else
  bad "rotation restart: expected exactly 1 restart (status=$status, restarts=${restarts:-0})"
fi

# --- case 3: reuse never overwrites -----------------------------------------

reset_case
rand_secret_reserved 64 >"$CASE/secret.raw"
status1=0
( _ensure_console_client_secret ) 2>"$CASE/log1" || status1=$?
status2=0
( _ensure_console_client_secret ) 2>"$CASE/log2" || status2=$?
if [ "$status1" -eq 0 ] && [ "$status2" -eq 0 ] &&
  grep -qF 'unchanged (agents-jukebox-console-client/client-secret: length=64 trailing-newline=0)' "$CASE/log1" &&
  grep -qF 'unchanged (agents-jukebox-console-client/client-secret: length=64 trailing-newline=0)' "$CASE/log2" &&
  [ ! -f "$CASE/calls.log" ]; then
  ok "reuse: two runs log unchanged and never create/apply/restart"
else
  bad "reuse path misbehaved (status=$status1/$status2)"
fi

# A 63-byte value stops the step instead of being replaced.
reset_case
head -c 63 /dev/zero | tr '\0' 'a' >"$CASE/secret.raw"
status=0
err=$( ( _ensure_console_client_secret ) 2>&1 >/dev/null ) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -qF 'delete the Secret and re-run' &&
  ! printf '%s' "$err" | grep -qF 'created '; then
  ok "a 63-byte stored value dies with the delete-and-re-run message"
else
  bad "a 63-byte stored value was not refused (status=$status)"
fi

# A 64-byte value ending in a newline is refused the same way.
reset_case
{ rand_secret_reserved 63; printf '\n'; } >"$CASE/secret.raw"
status=0
err=$( ( _ensure_console_client_secret ) 2>&1 >/dev/null ) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -qF 'trailing-newline=1' &&
  printf '%s' "$err" | grep -qF 'delete the Secret and re-run'; then
  ok "a trailing-newline stored value dies with the delete-and-re-run message"
else
  bad "a trailing-newline stored value was not refused (status=$status)"
fi

# --- case 4: Secret -> Keycloak sync ----------------------------------------

reset_case
rand_secret_reserved 64 >"$CASE/secret.raw"
cp -- "$CASE/secret.raw" "$CASE/kc-secret"

status=0
_realm_sync_console_client_secret cid || status=$?
if [ "$status" -eq 1 ] && [ ! -f "$CASE/put.body" ]; then
  ok "sync: byte-equal Keycloak value returns 1 and PUTs nothing"
else
  bad "sync: equal values misbehaved (status=$status)"
fi

printf '%s' 'drifted-stored-value' >"$CASE/kc-secret"
status=0
_realm_sync_console_client_secret cid || status=$?
puts=$(grep -c '^put$' "$CASE/calls.log" 2>/dev/null || true)
if [ "$status" -eq 0 ] && [ "${puts:-0}" = "1" ] &&
  jq -e '.type == "secret"' "$CASE/put.body" >/dev/null &&
  cmp -s <(jq -j '.value' "$CASE/put.body") "$CASE/secret.raw"; then
  ok "sync: drift PUTs {type:secret, value:<Secret bytes>} exactly once"
else
  bad "sync: drift PUT misbehaved (status=$status, puts=${puts:-0})"
fi

status=0
_realm_sync_console_client_secret cid || status=$?
puts=$(grep -c '^put$' "$CASE/calls.log" 2>/dev/null || true)
if [ "$status" -eq 1 ] && [ "${puts:-0}" = "1" ]; then
  ok "sync: the call after the heal sees equality and PUTs nothing"
else
  bad "sync: post-heal call misbehaved (status=$status, puts=${puts:-0})"
fi

# An unreadable/empty Secret must never become an empty stored secret.
: >"$CASE/secret.raw"
printf '%s' 'drifted-stored-value' >"$CASE/kc-secret"
status=0
err=$( ( _realm_sync_console_client_secret cid ) 2>&1 >/dev/null ) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -qF 'failed to set the client secret on client cid'; then
  ok "sync: an empty Secret dies instead of storing an empty secret"
else
  bad "sync: an empty Secret was not refused (status=$status)"
fi

# --- case 5: step_realm's runtime flip --------------------------------------
#
# _realm_reconcile_client is stubbed to capture its argument (it is unit-
# tested by the realm tests); everything from the D4 block on is real.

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
      return 1
    }
    # shellcheck disable=SC2329
    _realm_ensure_group() { return 1; }
    # shellcheck disable=SC2329
    _ensure_console_client_secret() { printf 'ensure\n' >>"$CASE/order.log"; }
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
        "GET /clients?clientId=agents-jukebox-console") printf '[{"id":"cid"}]\n' ;;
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
grep -F '"clientId":"agents-jukebox-console"' "$CASE/clients.all" >"$CASE/console.actual" 2>/dev/null
grep -F '"clientId":"agents-jukebox-gateway"' "$CASE/clients.all" >"$CASE/gw.actual" 2>/dev/null
jq -c '.clients[] | select(.clientId=="agents-jukebox-gateway")' "$REALM_TPL" >"$CASE/gw.expected"
if [ "$status" -eq 0 ] &&
  printf 'ensure\nsync cid\n' | cmp -s - "$CASE/order.log" &&
  [ "${got_count:-0}" = "$want_count" ] &&
  jq -e '.publicClient == false' "$CASE/console.actual" >/dev/null &&
  cmp -s "$CASE/gw.expected" "$CASE/gw.actual"; then
  ok "realm flag on: ensure-then-sync order, console publicClient=false, gateway untouched, ${want_count} clients reconciled"
else
  bad "realm flag on misbehaved (status=$status, clients=${got_count:-0}/$want_count)"
fi

reset_case
status=0
run_step_realm_case false 2>"$CASE/log" || status=$?
got_count=$(wc -l <"$CASE/clients.all" 2>/dev/null || printf '0')
grep -F '"clientId":"agents-jukebox-console"' "$CASE/clients.all" >"$CASE/console.actual" 2>/dev/null
jq -c '.clients[] | select(.clientId=="agents-jukebox-console")' "$REALM_TPL" >"$CASE/console.expected"
if [ "$status" -eq 0 ] &&
  [ ! -f "$CASE/order.log" ] &&
  [ "${got_count:-0}" = "$want_count" ] &&
  cmp -s "$CASE/console.expected" "$CASE/console.actual"; then
  ok "realm flag off: no ensure/sync and the console object is byte-identical to the template"
else
  bad "realm flag off misbehaved (status=$status, clients=${got_count:-0}/$want_count)"
fi

# Static pin: the tracked realm template always stays public, and carries
# no client Secret material or Secret name. (The literal `client-secret`
# string IS present as Keycloak's `clientAuthenticatorType` value, so the
# pin is the Secret name and the absence of a stored `secret` field.)
if jq -e '.clients[] | select(.clientId=="agents-jukebox-console") | .publicClient == true' "$REALM_TPL" >/dev/null &&
  jq -e '[.clients[] | has("secret")] | any | not' "$REALM_TPL" >/dev/null &&
  ! grep -qF 'agents-jukebox-console-client' "$REALM_TPL"; then
  ok "tracked realm template stays publicClient=true with no client secret material"
else
  bad "tracked realm template no longer matches the public default"
fi

# --- case 6: conditional console values render ------------------------------

render_console_case() {
  (
    CONSOLE_CLIENT_CONFIDENTIAL="$1"
    NS_UID="1000000000"
    CONSOLE_TAG="test-tag"
    CONSOLE_DIGEST=""
    STORAGE_CLASS_RWX="rwx-test"
    STORAGE_CLASS_RWO="rwo-test"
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
rand_secret_reserved 64 >"$CASE/secret.raw"
status=0
render_console_case true 2>"$CASE/log" || status=$?
VALUES="$CASE/console-values.yaml"
if [ "$status" -eq 0 ] &&
  yq -e '.console.auth.clientSecret.secretName == "agents-jukebox-console-client" and .console.auth.clientSecret.secretKey == "client-secret"' "$VALUES" >/dev/null &&
  yq -e '.console.auth.clientId == "agents-jukebox-console"' "$VALUES" >/dev/null &&
  ! grep -qF -f "$CASE/secret.raw" "$VALUES"; then
  ok "render flag on: console.auth.clientSecret names the Secret/key, clientId unchanged, no secret value on disk"
else
  bad "render flag on misbehaved (status=$status)"
fi

reset_case
rand_secret_reserved 64 >"$CASE/secret.raw"
status=0
render_console_case false 2>"$CASE/log" || status=$?
VALUES="$CASE/console-values.yaml"
if [ "$status" -eq 0 ] &&
  yq -e '.console.auth | has("clientSecret") | not' "$VALUES" >/dev/null &&
  [ "$(grep -A1 '^    publicUrl:' "$VALUES" | tail -n1)" = "agentVolumes:" ] &&
  ! grep -qF -f "$CASE/secret.raw" "$VALUES"; then
  ok "render flag off: no clientSecret key, byte-identical line flow, no secret value on disk"
else
  bad "render flag off misbehaved (status=$status)"
fi

# Defensive guard: flag on but no Secret yet (an `install.sh console`
# before any flag-on `realm`) dies before writing the values file.
reset_case
status=0
render_console_case true 2>"$CASE/log" || status=$?
if [ "$status" -ne 0 ] &&
  grep -qF "needs Secret agents-jukebox-console-client; run 'install.sh realm' first" "$CASE/log" &&
  [ ! -f "$CASE/console-values.yaml" ]; then
  ok "render flag on + missing Secret dies before writing values (console before realm)"
else
  bad "render flag on + missing Secret did not die before writing values (status=$status)"
fi

# --- case 7: the secret-free verify assertion -------------------------------

verify_unit_case() {
  local public="$1"
  (
    # shellcheck disable=SC2329 # invoked indirectly by the helper
    kc_token() { KC_TOKEN="stub-token"; }
    # shellcheck disable=SC2329
    kc_api() { printf '[{"id":"cid","publicClient":%s}]\n' "$public"; }
    _verify_console_client_confidential
  )
}

reset_case
rand_secret_reserved 64 >"$CASE/secret.raw"
status=0
verify_unit_case true || status=$?
if [ "$status" -eq 1 ]; then
  ok "verify unit: publicClient=true returns 1"
else
  bad "verify unit: publicClient=true returned $status"
fi
status=0
verify_unit_case false || status=$?
if [ "$status" -eq 0 ]; then
  ok "verify unit: publicClient=false + Secret present returns 0"
else
  bad "verify unit: publicClient=false + Secret present returned $status"
fi
rm -f -- "$CASE/secret.raw"
status=0
verify_unit_case false || status=$?
if [ "$status" -eq 1 ]; then
  ok "verify unit: publicClient=false + missing Secret returns 1"
else
  bad "verify unit: publicClient=false + missing Secret returned $status"
fi

# A client-read failure must return 1 (the caller appends it to failures[])
# rather than die, so step_verify still reports the other pending rows.
reset_case
rand_secret_reserved 64 >"$CASE/secret.raw"
status=0
(
  # shellcheck disable=SC2329 # invoked indirectly by the helper
  kc_token() { KC_TOKEN="stub-token"; }
  # shellcheck disable=SC2329
  kc_api() { return 22; }
  _verify_console_client_confidential
) >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'verify: could not read client agents-jukebox-console' "$CASE/err" &&
  ! grep -qF 'install.sh: error:' "$CASE/err"; then
  ok "verify unit: a Keycloak client-read failure returns 1 instead of dying (report-all path)"
else
  bad "verify unit: Keycloak client-read failure did not return 1 (status=$status)"
fi

# step_verify-level: every pre-existing check stubbed green so the only
# possible failure is the flag-gated confidential assertion.
verify_step_case() {
  local flag="$1" public="$2"
  (
    CONSOLE_CLIENT_CONFIDENTIAL="$flag"
    TMPD="$CASE/tmpd"
    mkdir -p "$TMPD"
    # shellcheck disable=SC2329 # invoked indirectly by step_verify
    _pods_ready() { return 0; }
    # shellcheck disable=SC2329
    ops_status() { return 0; }
    # shellcheck disable=SC2329
    kc_token() { KC_TOKEN="stub-token"; }
    # shellcheck disable=SC2329
    kc_api() { printf '[{"id":"cid","publicClient":%s}]\n' "$public"; }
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
verify_step_case true true >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'verify failed: console client agents-jukebox-console is not confidential' "$CASE/err"; then
  ok "step_verify flag on + publicClient=true fails with the confidential message"
else
  bad "step_verify flag on + publicClient=true did not fail as expected (status=$status)"
fi

reset_case
rand_secret_reserved 64 >"$CASE/secret.raw"
status=0
verify_step_case true false >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 0 ] && ! grep -q 'verify failed' "$CASE/err"; then
  ok "step_verify flag on + confidential + Secret present passes"
else
  bad "step_verify flag on + confidential + Secret present failed (status=$status)"
fi

reset_case
status=0
verify_step_case true false >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 1 ] &&
  grep -qF 'verify failed: console client agents-jukebox-console is not confidential' "$CASE/err"; then
  ok "step_verify flag on + publicClient=false + missing Secret fails with the confidential message"
else
  bad "step_verify flag on + missing Secret did not fail as expected (status=$status)"
fi

reset_case
status=0
verify_step_case false true >"$CASE/out" 2>"$CASE/err" || status=$?
if [ "$status" -eq 0 ] && ! grep -q 'verify failed' "$CASE/err"; then
  ok "step_verify flag off never consults the confidential assertion"
else
  bad "step_verify flag off consulted the confidential assertion (status=$status)"
fi

exit "$fail"
