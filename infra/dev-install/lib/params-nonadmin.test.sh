#!/usr/bin/env bash
# lib/params-nonadmin.test.sh — proves two review findings for #147 stay
# fixed:
#
# - HIGH-1: load_params used to return the exit status of its last
#   statement — the TEST_USERS_NONADMIN-vs-TEST_USER cross-check's
#   `[ … ] && die` list, which is 1 on every non-matching token (the
#   normal case) — so install.sh died silently whenever both params
#   were set, which is exactly what params.env.example tells the user
#   to do. load_params must now return 0 in that case.
# - MEDIUM-1: TEST_USERS_NONADMIN is validated as a whole raw string
#   against an anchored regex before anything splits it, so a glob
#   character never reaches a `for tok in $value`-style loop and get
#   expanded against the cwd.
#
# Standalone, not sourced by install.sh — run by hand or from CI:
#
#   infra/dev-install/lib/params-nonadmin.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/common.sh"

fail=0
PARAMS_DIR=$(mktemp -d)

# A minimal valid params file, overridable per case via extra lines.
_write_params() {
  cat >"$PARAMS_DIR/p.env" <<EOF
NS=aj-params-test
KEYCLOAK_URL=https://keycloak.example.com
KEYCLOAK_NAMESPACE=keycloak-ns
STORAGE_CLASS_RWX=nfs
STORAGE_CLASS_RWO=gp3
CONSOLE_TAG=1.0.0
MAAS_HOST=maas.example.com
$1
EOF
}

# Runs load_params on $PARAMS_DIR/p.env in a subshell (load_params sets
# bare globals via printf -v; a subshell keeps each case isolated and
# lets us capture the exit status without `set -e` killing this script).
_load() {
  (
    set -euo pipefail
    load_params "$PARAMS_DIR/p.env"
  )
}

# --- case 1 (HIGH-1): both TEST_USER and TEST_USERS_NONADMIN set, no
# overlap -> load_params must return 0, not 1 -------------------------------

_write_params $'TEST_USER=console-user\nTEST_USERS_NONADMIN=console-user2 console-user3'
status=0
_load >/dev/null 2>&1 || status=$?
if [ "$status" -eq 0 ]; then
  echo "ok: load_params returns 0 with both TEST_USER and TEST_USERS_NONADMIN set (HIGH-1 regression check)"
else
  echo "FAIL: load_params exited $status with both TEST_USER and TEST_USERS_NONADMIN set (HIGH-1 regression)" >&2
  fail=1
fi

# --- case 2: TEST_USERS_NONADMIN containing TEST_USER still dies -----------

_write_params $'TEST_USER=console-user\nTEST_USERS_NONADMIN=console-user2 console-user'
status=0
err=$(_load 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -q 'cannot include TEST_USER'; then
  echo "ok: TEST_USERS_NONADMIN overlapping TEST_USER still dies"
else
  echo "FAIL: overlap between TEST_USERS_NONADMIN and TEST_USER was not rejected (status=$status, err=$err)" >&2
  fail=1
fi

# --- case 3: a duplicate username within TEST_USERS_NONADMIN dies ----------

_write_params 'TEST_USERS_NONADMIN=console-user2 console-user2'
status=0
err=$(_load 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -q 'duplicate username'; then
  echo "ok: duplicate username within TEST_USERS_NONADMIN is rejected"
else
  echo "FAIL: duplicate username within TEST_USERS_NONADMIN was not rejected (status=$status, err=$err)" >&2
  fail=1
fi

# --- case 4 (MEDIUM-1): a glob character is rejected by the validator,
# never reaches a splitting loop regardless of cwd contents -----------------

_write_params 'TEST_USERS_NONADMIN=*'
status=0
err=$(cd -- "$PARAMS_DIR" && _load 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -q 'invalid TEST_USERS_NONADMIN'; then
  echo "ok: a glob character in TEST_USERS_NONADMIN is rejected before any split (MEDIUM-1 regression check)"
else
  echo "FAIL: TEST_USERS_NONADMIN='*' was not rejected (status=$status, err=$err)" >&2
  fail=1
fi

# --- case 5: a tab or run of spaces between usernames is rejected, only a
# single space is an accepted separator --------------------------------------

printf 'NS=aj-params-test\nKEYCLOAK_URL=https://keycloak.example.com\nKEYCLOAK_NAMESPACE=keycloak-ns\nSTORAGE_CLASS_RWX=nfs\nSTORAGE_CLASS_RWO=gp3\nCONSOLE_TAG=1.0.0\nMAAS_HOST=maas.example.com\nTEST_USERS_NONADMIN=console-user2\tconsole-user3\n' \
  >"$PARAMS_DIR/p.env"
status=0
err=$(_load 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -q 'invalid TEST_USERS_NONADMIN'; then
  echo "ok: a tab-separated TEST_USERS_NONADMIN value is rejected"
else
  echo "FAIL: a tab-separated TEST_USERS_NONADMIN value was not rejected (status=$status, err=$err)" >&2
  fail=1
fi

# --- case 6: a valid multi-user list loads cleanly and populates the var ---

_write_params 'TEST_USERS_NONADMIN=console-user2 console-user3'
out=$(
  set -euo pipefail
  load_params "$PARAMS_DIR/p.env"
  printf '%s' "$TEST_USERS_NONADMIN"
)
status=$?
if [ "$status" -eq 0 ] && [ "$out" = "console-user2 console-user3" ]; then
  echo "ok: a valid TEST_USERS_NONADMIN list loads cleanly"
else
  echo "FAIL: a valid TEST_USERS_NONADMIN list did not load as expected (status=$status, out=$out)" >&2
  fail=1
fi

rm -rf "$PARAMS_DIR"
exit "$fail"
