#!/usr/bin/env bash
# lib/controller-diff.test.sh — proves R2 is fixed: `controller` must not
# die on a fresh cluster where `agent-sandbox-system` doesn't exist yet.
#
# `oc diff --server-side` exits 2 ("Error from server (NotFound):
# namespaces ... not found") when it tries to fetch live state for the
# namespaced objects sandbox.yaml creates inside a namespace that isn't
# there yet — step_controller's `*)` branch used to turn that straight
# into a `die`, so the very first `controller` run on a brand-new cluster
# would have failed before ever applying anything. Stubs `oc` (and
# `sha256sum`, to bypass the unrelated checksum pin) to drive
# step_controller through all four paths: namespace absent (go straight
# to apply), diff clean (unchanged, no apply), diff differs (apply), and
# a genuine diff error once the namespace DOES exist (die). Standalone,
# not sourced by install.sh — run by hand or from CI:
#
#   infra/dev-install/lib/controller-diff.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/common.sh"
# shellcheck source=infra/dev-install/lib/cluster.sh disable=SC1091
source "$SCRIPT_DIR/cluster.sh"

fail=0
NS="aj-controller-diff-test"

# shellcheck disable=SC2329 # invoked indirectly via step_controller
sha256sum() { cat >/dev/null; return 0; } # bypass the unrelated pin check
# shellcheck disable=SC2329
_ensure_cache_dir() { :; } # each scenario sets CACHE_DIR/TMPD itself

# Reads $NS_EXISTS (0/1) and $DIFF_STATUS (exit code `oc diff` should
# simulate), both set by the caller before entering the `( _run_scenario
# )` subshell below (`die` calls `exit`, which must only kill that
# subshell, not this whole test script). Records every `oc
# apply`/`oc diff` call to $CALL_LOG, a file rather than a variable,
# since the subshell's own variable writes wouldn't survive past it.
# shellcheck disable=SC2329
oc() {
  case "$1 $2" in
    "get namespace")
      if [ "$NS_EXISTS" = "1" ]; then return 0; else return 1; fi
      ;;
    "diff --server-side")
      echo "diff" >>"$CALL_LOG"
      return "$DIFF_STATUS"
      ;;
    "apply --server-side")
      echo "apply" >>"$CALL_LOG"
      return 0
      ;;
    "-n agent-sandbox-system")
      return 0 # rollout status
      ;;
    *)
      echo "unexpected oc call: $*" >&2
      return 1
      ;;
  esac
}

_run_scenario() {
  mkdir -p "$CACHE_DIR"
  printf 'fake-sandbox-manifest\n' >"$CACHE_DIR/sandbox.yaml"
  step_controller >/dev/null 2>&1
}

_new_scenario_dirs() {
  CALL_LOG=$(mktemp)
  CACHE_DIR=$(mktemp -d)
  TMPD="$CACHE_DIR"
}

_cleanup_scenario_dirs() {
  rm -f "$CALL_LOG"
  rm -rf "$CACHE_DIR"
}

# --- scenario 1: fresh cluster, namespace absent -> straight to apply -----

_new_scenario_dirs
NS_EXISTS=0 DIFF_STATUS=0
if ( _run_scenario ); then
  if [ "$(cat "$CALL_LOG")" = "apply" ]; then
    echo "ok: namespace absent skips the diff and applies directly"
  else
    echo "FAIL: namespace absent did not apply as expected (calls: $(tr '\n' ',' <"$CALL_LOG"))" >&2
    fail=1
  fi
else
  echo "FAIL: step_controller died on a fresh cluster (namespace absent)" >&2
  fail=1
fi
_cleanup_scenario_dirs

# --- scenario 2: namespace present, diff clean -> unchanged, no apply -----

_new_scenario_dirs
NS_EXISTS=1 DIFF_STATUS=0
if ( _run_scenario ); then
  if [ ! -s "$CALL_LOG" ] || [ "$(cat "$CALL_LOG")" = "diff" ]; then
    echo "ok: clean diff reports unchanged without applying"
  else
    echo "FAIL: clean diff still applied (calls: $(tr '\n' ',' <"$CALL_LOG"))" >&2
    fail=1
  fi
else
  echo "FAIL: step_controller died on a clean diff" >&2
  fail=1
fi
_cleanup_scenario_dirs

# --- scenario 3: namespace present, diff differs -> apply ------------------

_new_scenario_dirs
NS_EXISTS=1 DIFF_STATUS=1
if ( _run_scenario ); then
  if grep -q apply "$CALL_LOG"; then
    echo "ok: a real diff is applied"
  else
    echo "FAIL: a real diff was not applied (calls: $(tr '\n' ',' <"$CALL_LOG"))" >&2
    fail=1
  fi
else
  echo "FAIL: step_controller died on a real diff" >&2
  fail=1
fi
_cleanup_scenario_dirs

# --- scenario 4: namespace present, diff errors (>1) -> die ----------------

_new_scenario_dirs
NS_EXISTS=1 DIFF_STATUS=2
if ( _run_scenario ); then
  echo "FAIL: step_controller survived a genuine diff error (exit 2)" >&2
  fail=1
else
  echo "ok: a genuine diff error (exit 2) still dies"
fi
_cleanup_scenario_dirs

exit "$fail"
