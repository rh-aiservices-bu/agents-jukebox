#!/usr/bin/env bash
# lib/keycloak-fail-closed.test.sh — proves review finding B4 is actually
# fixed: a failing Keycloak admin-API call inside a function that
# step_realm calls as an `if COND; then` must still abort the whole
# script (via `die`), not be silently swallowed by bash's documented
# errexit-suppression-under-if-condition behavior. Not wired into
# install.sh or sourced by it — a standalone smoke test, run by hand or
# from CI:
#
#   infra/dev-install/lib/keycloak-fail-closed.test.sh
#
# Exits 0 if every case aborts as expected, 1 and prints which case
# didn't.
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/common.sh"
# shellcheck source=infra/dev-install/lib/keycloak.sh disable=SC1091
source "$SCRIPT_DIR/keycloak.sh"

# Minimal globals the sourced functions read.
NS="aj-fail-closed-test"
PUBLIC_URL="https://example.invalid"
TEST_USER="aj-test"

# Stub kc_api to always fail, as if every Keycloak admin-API call were
# hitting a dead server — this is exactly the scenario B4 was about:
# does a failing call inside an `if`-called function still abort?
# shellcheck disable=SC2329 # invoked indirectly: shadows keycloak.sh's own kc_api for every call below
kc_api() { return 22; }

fail=0

check_aborts() {
  local desc="$1" fn="$2"
  shift 2
  if ( set -e; "$fn" "$@" ) >/dev/null 2>/dev/null; then
    echo "FAIL: $desc did not abort on a failing kc_api call" >&2
    fail=1
  else
    echo "ok: $desc aborts on a failing kc_api call"
  fi
}

# Each of these is called from step_realm (or from another of these
# functions) as an `if FUNC ...; then` condition, which is precisely the
# context where errexit is suppressed for the whole call tree unless the
# function dies explicitly on failure.
check_aborts "_realm_ensure_group" _realm_ensure_group "some-group"
check_aborts "_realm_reconcile_client" _realm_reconcile_client '{"clientId":"agents-jukebox-console"}'
check_aborts "_realm_reconcile_mapper" _realm_reconcile_mapper "some-client-id" '{"name":"some-mapper"}'
check_aborts "_realm_ensure_test_user" _realm_ensure_test_user

exit "$fail"
