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
# KEYCLOAK_SH lets this be pointed at another revision of keycloak.sh
# (e.g. `KEYCLOAK_SH=/tmp/old-keycloak.sh ...`) to demonstrate the
# before/after behavior against a prior commit — defaults to this
# directory's own keycloak.sh.
# shellcheck source=infra/dev-install/lib/keycloak.sh disable=SC1091
source "${KEYCLOAK_SH:-$SCRIPT_DIR/keycloak.sh}"

# Minimal globals the sourced functions read.
NS="aj-fail-closed-test"
PUBLIC_URL="https://example.invalid"
TEST_USER="aj-test"

# Stub kc_api to always fail, as if every Keycloak admin-API call were
# hitting a dead server — this is exactly the scenario B4 was about:
# does a failing call inside an `if`-called function still abort?
# shellcheck disable=SC2329,SC2317 # invoked indirectly: shadows keycloak.sh's own kc_api for every call below (SC2329 on shellcheck >=0.9, SC2317 on older versions — the CI runner's shellcheck flags this one as SC2317)
kc_api() { return 22; }

fail=0

# Calls $fn in its REAL invocation context — step_realm (and
# _realm_reconcile_client's own mapper loop) always call these as `if
# FUNC ...; then ...; fi`, which is precisely the context bash's
# documented errexit-suppression-under-if-condition rule applies to.
# `exit`/`die` still terminates the subshell outright regardless of that
# suppression, so if $fn "survives" (falls through to `echo SURVIVED`),
# that proves it returned normally — i.e. silently swallowed the failure
# — instead of dying.
check_aborts() {
  local desc="$1" fn="$2"
  shift 2
  local out status
  out=$( ( if "$fn" "$@" >/dev/null 2>&1; then :; fi; echo SURVIVED ) )
  status=$?
  if [ "$status" -eq 0 ] && [ "$out" = "SURVIVED" ]; then
    echo "FAIL: $desc survived its own 'if FUNC; then' context on a failing kc_api call" >&2
    fail=1
  else
    echo "ok: $desc aborts on a failing kc_api call (exit=$status)"
  fi
}
check_aborts "_realm_ensure_group" _realm_ensure_group "some-group"
check_aborts "_realm_reconcile_client" _realm_reconcile_client '{"clientId":"agents-jukebox-console"}'
check_aborts "_realm_reconcile_mapper" _realm_reconcile_mapper "some-client-id" '{"name":"some-mapper"}'
check_aborts "_realm_reconcile_client_scope" _realm_reconcile_client_scope '{"name":"agents-jukebox-api-audience"}'
check_aborts "_realm_reconcile_client_scope_mapper" _realm_reconcile_client_scope_mapper "some-scope-id" '{"name":"some-mapper"}'
check_aborts "_realm_attach_optional_client_scopes" _realm_attach_optional_client_scopes "some-client-id" '{"optionalClientScopes":["some-scope"]}'

# _realm_ensure_test_user has its own pre-existing, unrelated-to-B4 guard
# ("group agents-jukebox-admins missing; run the groups reconcile first")
# that the blanket-failing kc_api stub above trips before ever reaching
# the statements review finding B4 actually named (:189-215: POST
# /users, PUT .../groups/*, PUT .../reset-password) — so it would report
# "ok" on every revision, fixed or not, and prove nothing. Give it a
# narrower stub in its own subshell instead: GETs succeed (empty lookups
# → the create path), _group_id resolves so the pre-existing guard
# doesn't fire first, and write_secret_file is stubbed out (no real
# file I/O) so this is side-effect-free and repeatable. The only thing
# left to fail is the create-path POST — isolating exactly what B4 was
# about.
out=$( (
  # shellcheck disable=SC2329 # invoked indirectly, inside this subshell only
  kc_api() { [ "$1" = "GET" ] && { printf '[]'; return 0; }; return 22; }
  # shellcheck disable=SC2329
  _group_id() { printf 'stub-group-id'; }
  # shellcheck disable=SC2329
  write_secret_file() { cat >/dev/null; }
  if _realm_ensure_test_user >/dev/null 2>&1; then :; fi
  echo SURVIVED
) )
status=$?
if [ "$status" -eq 0 ] && [ "$out" = "SURVIVED" ]; then
  echo "FAIL: _realm_ensure_test_user survived its own 'if FUNC; then' context on a failing create-user call" >&2
  fail=1
else
  echo "ok: _realm_ensure_test_user aborts on a failing create-user call (exit=$status)"
fi

exit "$fail"
