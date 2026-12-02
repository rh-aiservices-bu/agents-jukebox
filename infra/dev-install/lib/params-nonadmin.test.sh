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
# and, for #107, pins the two private-CA params validators (cases 7-12):
# a Secret name/key that Helm's YAML 1.1 values loader would read as a
# boolean (silently switching the CA off, or rendering `%!s(bool=true)`),
# and a Secret key of `.`/`..` or outside the Kubernetes key charset, die
# at params time instead of surfacing as a mis-parsed values file or an
# API-server admission error.
#
# and, for #255, pins the CONSOLE_CLIENT_CONFIDENTIAL boolean (cases
# 13-15): any value but true/false dies, unset defaults to false, and
# true loads as true.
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

# --- cases 7-12 (#107): the private-CA params validators --------------------

# 7. a YAML 1.1 boolean word as the Secret name dies loudly — Helm's values
#    loader would read `no` as false and silently switch the CA off.
_write_params 'POSTGRESQL_CA_SECRET=no'
status=0
err=$(_load 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -q 'reads as a YAML boolean'; then
  echo "ok: POSTGRESQL_CA_SECRET=no dies with the YAML-boolean message"
else
  echo "FAIL: POSTGRESQL_CA_SECRET=no (status=$status, err=$err)" >&2
  fail=1
fi

# 8. the single-letter YAML 1.1 booleans are the same hazard: an unquoted
#    `key: y` made Helm render `%!s(bool=true)` in the env path.
_write_params 'POSTGRESQL_CA_SECRET=y'
status=0
err=$(_load 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -q 'reads as a YAML boolean'; then
  echo "ok: POSTGRESQL_CA_SECRET=y dies with the YAML-boolean message"
else
  echo "FAIL: POSTGRESQL_CA_SECRET=y (status=$status, err=$err)" >&2
  fail=1
fi

# 9. a boolean word as the Secret key dies the same way.
_write_params 'POSTGRESQL_CA_SECRET=agents-jukebox-postgresql-ca
POSTGRESQL_CA_SECRET_KEY=on'
status=0
err=$(_load 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -q 'POSTGRESQL_CA_SECRET_KEY.*reads as a YAML boolean'; then
  echo "ok: POSTGRESQL_CA_SECRET_KEY=on dies with the YAML-boolean message"
else
  echo "FAIL: POSTGRESQL_CA_SECRET_KEY=on (status=$status, err=$err)" >&2
  fail=1
fi

# 10. a dot or dot-dot key dies at params time (the API server would reject
#     it as a projected item path, far from the params file).
for dotkey in . ..; do
  _write_params "POSTGRESQL_CA_SECRET=agents-jukebox-postgresql-ca
POSTGRESQL_CA_SECRET_KEY=$dotkey"
  status=0
  err=$(_load 2>&1) || status=$?
  if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -q "not '.' or '..'"; then
    echo "ok: POSTGRESQL_CA_SECRET_KEY=$dotkey dies with the dot-path message"
  else
    echo "FAIL: POSTGRESQL_CA_SECRET_KEY=$dotkey (status=$status, err=$err)" >&2
    fail=1
  fi
done

# 11. a key outside the Kubernetes Secret key charset (/ etc.) is rejected.
_write_params 'POSTGRESQL_CA_SECRET=agents-jukebox-postgresql-ca
POSTGRESQL_CA_SECRET_KEY=../ca.crt'
status=0
err=$(_load 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -q 'invalid POSTGRESQL_CA_SECRET_KEY'; then
  echo "ok: POSTGRESQL_CA_SECRET_KEY=../ca.crt dies with the charset message"
else
  echo "FAIL: POSTGRESQL_CA_SECRET_KEY=../ca.crt (status=$status, err=$err)" >&2
  fail=1
fi

# 12. a valid Secret name/key pair loads cleanly and populates both vars.
_write_params 'POSTGRESQL_CA_SECRET=agents-jukebox-postgresql-ca
POSTGRESQL_CA_SECRET_KEY=ca.crt'
out=$(
  set -euo pipefail
  load_params "$PARAMS_DIR/p.env"
  printf '%s|%s' "$POSTGRESQL_CA_SECRET" "$POSTGRESQL_CA_SECRET_KEY"
)
status=$?
if [ "$status" -eq 0 ] && [ "$out" = "agents-jukebox-postgresql-ca|ca.crt" ]; then
  echo "ok: a valid private-CA Secret name/key pair loads cleanly"
else
  echo "FAIL: a valid private-CA pair did not load as expected (status=$status, out=$out)" >&2
  fail=1
fi

# --- cases 13-15 (#255): the CONSOLE_CLIENT_CONFIDENTIAL boolean ------------

# 13. anything but true/false dies at params time (every allowlisted key
#     needs a validator; the default arm of _param_validate dies).
_write_params 'CONSOLE_CLIENT_CONFIDENTIAL=yes'
status=0
err=$(_load 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -q 'invalid CONSOLE_CLIENT_CONFIDENTIAL'; then
  echo "ok: CONSOLE_CLIENT_CONFIDENTIAL=yes dies with the validator message"
else
  echo "FAIL: CONSOLE_CLIENT_CONFIDENTIAL=yes (status=$status, err=$err)" >&2
  fail=1
fi

# 14. unset -> load_params applies the false default.
_write_params ''
out=$(
  set -euo pipefail
  load_params "$PARAMS_DIR/p.env"
  printf '%s' "$CONSOLE_CLIENT_CONFIDENTIAL"
)
status=$?
if [ "$status" -eq 0 ] && [ "$out" = "false" ]; then
  echo "ok: CONSOLE_CLIENT_CONFIDENTIAL defaults to false when unset"
else
  echo "FAIL: unset CONSOLE_CLIENT_CONFIDENTIAL did not default to false (status=$status, out=$out)" >&2
  fail=1
fi

# 15. =true loads as true (the predicate's only truthy value).
_write_params 'CONSOLE_CLIENT_CONFIDENTIAL=true'
out=$(
  set -euo pipefail
  load_params "$PARAMS_DIR/p.env"
  printf '%s' "$CONSOLE_CLIENT_CONFIDENTIAL"
)
status=$?
if [ "$status" -eq 0 ] && [ "$out" = "true" ]; then
  echo "ok: CONSOLE_CLIENT_CONFIDENTIAL=true loads as true"
else
  echo "FAIL: CONSOLE_CLIENT_CONFIDENTIAL=true did not load as true (status=$status, out=$out)" >&2
  fail=1
fi

rm -rf "$PARAMS_DIR"
exit "$fail"
