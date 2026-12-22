#!/usr/bin/env bash
# lib/stable-instance.test.sh - proves the #400 (M29 29.2) second-instance
# parameterisation stays fixed:
#
# - the three OIDC client ids gain exactly CLIENT_ID_SUFFIX, and an empty
#   suffix keeps the development instance's bare ids;
# - CLIENT_ID_SUFFIX rejects anything that is not empty or -<dns-label>
#   (so a mistyped value can never reconcile the dev clients);
# - the realm template's managed clients and their gateway-audience mapper
#   are suffixed, while the shared api client is not;
# - params.stable.env.example loads, and stable-commands.sh refuses to print
#   the owner commands without a digest pin, and prints the controller
#   step (separate cluster owns its controller);
# - check-stable.sh refuses a suffix-less params file before touching the
#   cluster.
#
# Standalone, not sourced by install.sh — run by hand or from CI:
#
#   infra/dev-install/lib/stable-instance.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/common.sh"
# shellcheck source=infra/dev-install/lib/keycloak.sh disable=SC1091
source "$SCRIPT_DIR/keycloak.sh"

fail=0
PARAMS_DIR=$(mktemp -d)
trap 'rm -rf "$PARAMS_DIR"' EXIT

check() {
  local what="$1"
  shift
  if "$@"; then
    printf 'ok: %s\n' "$what"
  else
    printf 'FAIL: %s\n' "$what" >&2
    fail=1
  fi
}

has_id() {
  local suffix="$1" helper="$2" want="$3"
  CLIENT_ID_SUFFIX="$suffix" bash -c "source '$SCRIPT_DIR/common.sh'; $helper" | grep -Fxq "$want"
}

# 1-2. The helper ids, with and without a suffix.
check 'empty suffix keeps the bare console id' has_id '' client_id_console agents-jukebox-console
check 'empty suffix keeps the bare web id' has_id '' client_id_console_web agents-jukebox-console-web
check 'empty suffix keeps the bare gateway id' has_id '' client_id_gateway agents-jukebox-gateway
check '-stable suffixes the console id' has_id '-stable' client_id_console agents-jukebox-console-stable
check '-stable suffixes the web id' has_id '-stable' client_id_console_web agents-jukebox-console-web-stable
check '-stable suffixes the gateway id' has_id '-stable' client_id_gateway agents-jukebox-gateway-stable
check '-stable leaves no bare console id' bash -c "! { CLIENT_ID_SUFFIX=-stable; source '$SCRIPT_DIR/common.sh'; client_id_console; } | grep -qx agents-jukebox-console"

# 3. A valid suffix loads.
_write_params() {
  local path="$1" suffix="$2"
  cat >"$path" <<PARAMS
NS=agents-jukebox-stable
CLIENT_ID_SUFFIX=${suffix}
APPS_DOMAIN=apps.example.invalid
KEYCLOAK_URL=https://sso.example.invalid
KEYCLOAK_NAMESPACE=keycloak
REALM=agents-jukebox
STORAGE_CLASS_RWX=example-rwx
STORAGE_CLASS_RWO=example-rwo
CONSOLE_TAG=0.8.1
CONSOLE_DIGEST=
MAAS_HOST=maas.example.invalid
PARAMS
}
_write_params "$PARAMS_DIR/valid.env" '-stable'
loads_with_suffix() {
  ( load_params "$1" && [ "${CLIENT_ID_SUFFIX:-}" = '-stable' ] )
}
check 'a -stable params file loads' loads_with_suffix "$PARAMS_DIR/valid.env"

# #401 — STORAGE_CLASS_RWX is optional: a stable instance on single-attach
# storage has no RWX class at all.
sed '/^STORAGE_CLASS_RWX=/d' "$PARAMS_DIR/valid.env" >"$PARAMS_DIR/no-rwx.env"
check 'a params file without STORAGE_CLASS_RWX loads' loads_with_suffix "$PARAMS_DIR/no-rwx.env"

# 3b. An inherited/exported param never leaks into a file that omits it:
# the development params file predates CLIENT_ID_SUFFIX, so an exported
# -stable must not select the stable instance's clients.
_write_dev_params() {
  cat >"$1" <<'PARAMS'
NS=agents-jukebox-dev
APPS_DOMAIN=apps.example.invalid
KEYCLOAK_URL=https://sso.example.invalid
KEYCLOAK_NAMESPACE=keycloak
STORAGE_CLASS_RWX=example-rwx
STORAGE_CLASS_RWO=example-rwo
CONSOLE_TAG=0.8.1
MAAS_HOST=maas.example.invalid
PARAMS
}
_write_dev_params "$PARAMS_DIR/legacy-dev.env"
# Export it to prove the inherited-value path (not just a local assignment).
loads_clean_exported() {
  ( export CLIENT_ID_SUFFIX='-stable'; load_params "$1" && [ -z "${CLIENT_ID_SUFFIX:-}" ] )
}
check 'an exported suffix does not leak into a file that omits it' loads_clean_exported "$PARAMS_DIR/legacy-dev.env"

# 4. Invalid suffixes die at params time.
for bad in 'stable' '-Stable' '-' '--stable' '-stable_2' '-web' '-web-stable'; do
  _write_params "$PARAMS_DIR/bad.env" "$bad"
  if (load_params "$PARAMS_DIR/bad.env") >/dev/null 2>&1; then
    printf 'FAIL: suffix %q was accepted\n' "$bad" >&2
    fail=1
  else
    printf 'ok: suffix %q is refused\n' "$bad"
  fi
done

# 5. The realm template mapping: exactly the three managed ids and the
#    gateway audience are suffixed; the shared api client is not.
mapped=$(CLIENT_ID_SUFFIX=-stable bash -c "source '$SCRIPT_DIR/common.sh'; source '$SCRIPT_DIR/keycloak.sh'; _realm_clients_json \"\$1\"" _ "$(realm_template_path)")
mapped_ids_ok() {
  printf '%s\n' "$1" | jq -es '
    map(.clientId) as $ids
    | ($ids | index("agents-jukebox-console-stable")) != null
      and ($ids | index("agents-jukebox-console-web-stable")) != null
      and ($ids | index("agents-jukebox-gateway-stable")) != null
      and ($ids | index("agents-jukebox-api")) != null
      and ($ids | index("agents-jukebox-console")) == null
      and ($ids | index("agents-jukebox-gateway")) == null' >/dev/null
}
mapped_aud_ok() {
  printf '%s\n' "$1" | jq -es '
    [ .[] | .protocolMappers // [] | .[] | .config["included.client.audience"]? // empty ]
    | length > 0 and all(. == "agents-jukebox-gateway-stable")' >/dev/null
}
check 'mapped clients carry the suffix' mapped_ids_ok "$mapped"
check 'the gateway-audience mapper carries the suffix' mapped_aud_ok "$mapped"

# 6. The shipped stable example loads.
check 'params.stable.env.example loads' loads_with_suffix "$SCRIPT_DIR/../params.stable.env.example"

# #627 — the stable example requires the users group; the value validates as
# comma-separated full paths; a file that omits the key loads with it empty
# even when exported (like CLIENT_ID_SUFFIX in 3b).
loads_with_allowed_groups() {
  ( load_params "$1" && [ "${CONSOLE_ALLOWED_GROUPS:-}" = '/agents-jukebox-users' ] )
}
check 'params.stable.env.example sets CONSOLE_ALLOWED_GROUPS=/agents-jukebox-users' \
  loads_with_allowed_groups "$SCRIPT_DIR/../params.stable.env.example"

for bad in 'agents-jukebox-users' '/a/' '/a//b' '/a,' '/a b'; do
  { cat "$PARAMS_DIR/valid.env"; printf 'CONSOLE_ALLOWED_GROUPS=%s\n' "$bad"; } >"$PARAMS_DIR/bad-groups.env"
  if (load_params "$PARAMS_DIR/bad-groups.env") >/dev/null 2>&1; then
    printf 'FAIL: CONSOLE_ALLOWED_GROUPS %q was accepted\n' "$bad" >&2
    fail=1
  else
    printf 'ok: CONSOLE_ALLOWED_GROUPS %q is refused\n' "$bad"
  fi
done
# #627 — the refusal names the accepted characters (not just "format").
{ cat "$PARAMS_DIR/valid.env"; printf 'CONSOLE_ALLOWED_GROUPS=/Team Alpha\n'; } >"$PARAMS_DIR/space-groups.env"
check 'CONSOLE_ALLOWED_GROUPS error names the accepted characters' \
  bash -c "source '$SCRIPT_DIR/common.sh'; load_params '$PARAMS_DIR/space-groups.env' 2>&1 | grep -q \"letters, digits, '.', '_' and '-'\""
{ cat "$PARAMS_DIR/valid.env"; printf 'CONSOLE_ALLOWED_GROUPS=/a,/b/c\n'; } >"$PARAMS_DIR/good-groups.env"
check 'CONSOLE_ALLOWED_GROUPS=/a,/b/c is accepted' \
  bash -c "source '$SCRIPT_DIR/common.sh'; load_params '$PARAMS_DIR/good-groups.env'"
loads_groups_clean_exported() {
  ( export CONSOLE_ALLOWED_GROUPS='/agents-jukebox-users'; load_params "$1" && [ -z "${CONSOLE_ALLOWED_GROUPS:-}" ] )
}
check 'an exported allowed-groups value does not leak into a file that omits it' \
  loads_groups_clean_exported "$PARAMS_DIR/valid.env"

# 7. stable-commands.sh: digest and suffix are enforced, and the
#    controller step is present (separate cluster owns its controller).
if (bash "$SCRIPT_DIR/../stable-commands.sh" -p "$PARAMS_DIR/valid.env") >/dev/null 2>&1; then
  printf 'FAIL: stable-commands.sh printed commands without a digest pin\n' >&2
  fail=1
else
  printf 'ok: stable-commands.sh refuses an unpinned image\n'
fi
sed 's/^CONSOLE_DIGEST=$/CONSOLE_DIGEST=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/' \
  "$PARAMS_DIR/valid.env" >"$PARAMS_DIR/pinned.env"
if out=$(bash "$SCRIPT_DIR/../stable-commands.sh" -p "$PARAMS_DIR/pinned.env" 2>&1); then
  case "$out" in
    *"install.sh -p"*"controller"*)
      printf 'ok: stable-commands.sh prints the owner commands with controller\n'
      ;;
    *"install.sh -p"*)
      printf 'FAIL: stable-commands.sh printed no controller step\n' >&2
      fail=1
      ;;
    *)
      printf 'FAIL: stable-commands.sh printed no install commands\n' >&2
      fail=1
      ;;
  esac
else
  printf 'FAIL: stable-commands.sh failed on a pinned params file: %s\n' "$out" >&2
  fail=1
fi

# 8. The console chart renders for two instances without a same-name,
#    same-scope object: the namespaced objects carry the same names (safe in
#    two namespaces) and every cluster-scoped object (the console PVC-guard
#    admission policies) carries the namespace in its name, so the two
#    instances' cluster-scoped names are disjoint.
command -v helm >/dev/null 2>&1 || {
  printf 'FAIL: helm not found on PATH (needed for the two-instance render)\n' >&2
  exit 1
}
ROOT=$(cd -- "$SCRIPT_DIR/../../.." && pwd)
render_ns() {
  helm template agents-jukebox "$ROOT/infra/helm/agents-jukebox" --namespace "$1" \
    --set console.image.tag=test 2>/dev/null
}
render_a=$(render_ns agents-jukebox-dev)
render_b=$(render_ns agents-jukebox-stable)
check 'the console chart renders' test -n "$render_a"
CLUSTER_KINDS='ValidatingAdmissionPolicy/|ValidatingAdmissionPolicyBinding/|ClusterRole/|ClusterRoleBinding/|Namespace/|CustomResourceDefinition/'
object_names() {
  printf '%s\n' "$1" | awk '/^kind: /{k=$2} /^  name: /{print k"/"$2}' | sort
}
kinds_of() {
  printf '%s\n' "$1" | awk '/^kind: /{print $2}' | sort -u
}
check 'both instances render the same object kinds' test \
  "$(kinds_of "$render_a")" = "$(kinds_of "$render_b")"
check 'the namespaced object names are identical across instances' test \
  "$(object_names "$render_a" | grep -vE "$CLUSTER_KINDS")" = "$(object_names "$render_b" | grep -vE "$CLUSTER_KINDS")"
cluster_a=$(object_names "$render_a" | grep -E "$CLUSTER_KINDS" || true)
cluster_b=$(object_names "$render_b" | grep -E "$CLUSTER_KINDS" || true)
check 'the cluster-scoped object names are disjoint across instances' test -z \
  "$(comm -12 <(printf '%s\n' "$cluster_a") <(printf '%s\n' "$cluster_b"))"

check 'check-stable.sh runs the instance client check' grep -q '_verify_instance_clients' "$SCRIPT_DIR/../check-stable.sh"

# The check itself: all three derived ids exist -> 0; one missing -> 1 (with
# the derived id named). Stubbed kc_api/kc_token: no cluster.
client_check_all() {
  CLIENT_ID_SUFFIX=-stable bash -c "
    source '$SCRIPT_DIR/common.sh'; source '$SCRIPT_DIR/keycloak.sh'
    kc_token() { :; }
    kc_api() { printf '[{\"id\":\"x\"}]'; }
    _verify_instance_clients"
}
client_check_missing() {
  CLIENT_ID_SUFFIX=-stable bash -c "
    source '$SCRIPT_DIR/common.sh'; source '$SCRIPT_DIR/keycloak.sh'
    kc_token() { :; }
    kc_api() {
      case \"\$2\" in *agents-jukebox-console-web-stable*) printf '[]' ;; *) printf '[{\"id\":\"x\"}]' ;; esac
    }
    ! _verify_instance_clients" 2>/dev/null
}
check 'the instance client check passes when all three exist' client_check_all
check 'the instance client check fails on a missing derived client' client_check_missing

# 9. check-stable.sh refuses a suffix-less params file before the cluster.
_write_params "$PARAMS_DIR/nosuffix.env" ''
if (bash "$SCRIPT_DIR/../check-stable.sh" -p "$PARAMS_DIR/nosuffix.env") >/dev/null 2>&1; then
  printf 'FAIL: check-stable.sh accepted an empty CLIENT_ID_SUFFIX\n' >&2
  fail=1
else
  printf 'ok: check-stable.sh refuses a suffix-less instance\n'
fi

[ "$fail" -eq 0 ] || {
  printf '\nstable-instance.test.sh: FAILED\n' >&2
  exit 1
}
printf '\nstable-instance.test.sh: all checks passed\n'
