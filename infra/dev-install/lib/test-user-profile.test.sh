#!/usr/bin/env bash
# lib/test-user-profile.test.sh — proves F5 is fixed: the dev-install test
# user gets firstName/lastName (and emailVerified/requiredActions) on
# create, and an existing user missing them gets reconciled idempotently
# — never via `partialImport`, never touching the password.
#
# Without firstName/lastName, Keycloak forces its "Update Account
# Information" required action at first login, which blocked both the
# curl round trip and a browser SSO login in the trial. Stubs kc_api with
# a small file-backed fake user store (command substitution runs kc_api
# in a subshell, so state can't just live in a shell variable across
# calls) — real _realm_ensure_test_user/_group_id-adjacent logic, fake
# Keycloak. Standalone, not sourced by install.sh — run by hand or from
# CI:
#
#   infra/dev-install/lib/test-user-profile.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/common.sh"
# shellcheck source=infra/dev-install/lib/keycloak.sh disable=SC1091
source "$SCRIPT_DIR/keycloak.sh"

fail=0
NS="aj-f5-test"
TEST_USER="trial-user"

# shellcheck disable=SC2329 # invoked indirectly via _realm_ensure_test_user
_group_id() { printf 'g-%s' "$1"; }
# shellcheck disable=SC2329 # invoked indirectly via _realm_ensure_test_user's create path
test_user_password_path() { printf '%s/test-user.password' "$STATE_DIR"; }
# shellcheck disable=SC2329
write_secret_file() { cat >"$1"; }
# shellcheck disable=SC2329
rand_secret() { printf 'x'; }

# kc_api fake, backed by $STATE_DIR/user.json (a one-element array, same
# shape the real admin API returns) so state survives across the
# subshells each `$(kc_api ...)` call runs in. Rejects any call this test
# doesn't expect, so a future change to _realm_ensure_test_user's call
# shape fails loud here instead of silently passing.
# shellcheck disable=SC2329
kc_api() {
  local method="$1" path="$2"
  case "$method $path" in
    "GET /users?username=${TEST_USER}&exact=true")
      if [ -f "$STATE_DIR/user.json" ]; then cat "$STATE_DIR/user.json"; else printf '[]'; fi
      ;;
    "POST /users")
      local body
      body=$(cat)
      printf '%s' "$body" >"$STATE_DIR/create-body.json"
      jq -c -n --argjson b "$body" '[$b + {id:"u1"}]' >"$STATE_DIR/user.json"
      ;;
    "PUT /users/u1")
      cat >"$STATE_DIR/update-body.json"
      jq -c -n --slurpfile u "$STATE_DIR/update-body.json" '$u' >"$STATE_DIR/user.json"
      touch "$STATE_DIR/update-called"
      ;;
    "PUT /users/u1/groups/g-agents-jukebox-admins") cat >/dev/null ;;
    "PUT /users/u1/groups/g-agents-jukebox-users") cat >/dev/null ;;
    "PUT /users/u1/reset-password") cat >/dev/null ;;
    "GET /users/u1/groups")
      printf '[{"id":"g-agents-jukebox-admins"},{"id":"g-agents-jukebox-users"}]'
      ;;
    *)
      echo "unexpected kc_api call: $method $path" >&2
      return 1
      ;;
  esac
}

# --- case A: create includes firstName/lastName ----------------------------

STATE_DIR=$(mktemp -d)
_realm_ensure_test_user >/dev/null
if jq -e '.firstName == "trial-user" and .lastName == "(dev-install)" and .emailVerified == true and (.requiredActions == [])' \
  "$STATE_DIR/create-body.json" >/dev/null 2>&1; then
  echo "ok: create body carries firstName/lastName/emailVerified/requiredActions"
else
  echo "FAIL: create body missing expected profile fields" >&2
  cat "$STATE_DIR/create-body.json" >&2
  fail=1
fi
rm -rf "$STATE_DIR"

# --- case B: existing user missing names gets reconciled -------------------

STATE_DIR=$(mktemp -d)
jq -n --arg e "${TEST_USER}@agents-jukebox.local" \
  '[{id:"u1", username:"trial-user", email:$e, enabled:true, emailVerified:true}]' \
  >"$STATE_DIR/user.json"
status=0
_realm_ensure_test_user >/dev/null || status=$?
if [ "$status" -eq 0 ] && [ -f "$STATE_DIR/update-called" ] &&
  jq -e '.firstName == "trial-user" and .lastName == "(dev-install)"' "$STATE_DIR/update-body.json" >/dev/null 2>&1; then
  echo "ok: existing user missing firstName/lastName is reconciled (reports changed)"
else
  echo "FAIL: existing user without a name was not reconciled as expected (status=$status)" >&2
  fail=1
fi
rm -rf "$STATE_DIR"

# --- case C: already-complete existing user is left alone ------------------

STATE_DIR=$(mktemp -d)
jq -n --arg e "${TEST_USER}@agents-jukebox.local" \
  '[{id:"u1", username:"trial-user", email:$e, firstName:"trial-user", lastName:"(dev-install)", enabled:true, emailVerified:true, requiredActions:[]}]' \
  >"$STATE_DIR/user.json"
status=0
_realm_ensure_test_user >/dev/null || status=$?
if [ "$status" -eq 1 ] && [ ! -f "$STATE_DIR/update-called" ]; then
  echo "ok: already-complete existing user reports unchanged, no PUT /users/u1 call"
else
  echo "FAIL: already-complete existing user was not left alone (status=$status)" >&2
  fail=1
fi
rm -rf "$STATE_DIR"

exit "$fail"
