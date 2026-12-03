#!/usr/bin/env bash
# lib/ops-settings.test.sh — #112: proves `step_settings` shells the ops
# CLI inside the console pod, that a failing `oc` propagates under the
# install recipe's `set -e` (no swallow), that the shipped step converges
# (never `--check`), and that `install.sh list` places `settings` after
# `console` and before `profiles`. Stub `oc`; no cluster, no params file.
#
# Standalone, not sourced by install.sh — run by hand or from CI:
#   infra/dev-install/lib/ops-settings.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/common.sh"
# shellcheck source=infra/dev-install/lib/ops.sh disable=SC1091
source "$SCRIPT_DIR/ops.sh"

NS="aj-settings-test"
CALLS=$(mktemp)
OUT=$(mktemp)
trap 'rm -f "$CALLS" "$OUT"' EXIT
fail=0

# shellcheck disable=SC2329 # invoked indirectly via step_settings -> ops_exec
oc() {
  printf '%s\n' "$*" >> "$CALLS"
  if [ "${OC_STATUS:-0}" -ne 0 ]; then
    printf 'oc: forbidden\n' >&2
  fi
  return "${OC_STATUS:-0}"
}

# --- (a): step_settings runs the ops CLI in the console pod ---------------

OC_STATUS=0
if out=$( ( set -e; step_settings ) 2>&1 ); then
  echo "ok: step_settings exits 0 when oc succeeds"
else
  echo "FAIL: step_settings failed with a successful oc: $out" >&2
  fail=1
fi

expected="-n $NS exec -i deploy/agents-jukebox-console -c console -- node apps/backend/dist/ops/cli.js settings"
if grep -Fqx -- "$expected" "$CALLS"; then
  echo "ok: step_settings invokes cli.js settings in the console pod"
else
  echo "FAIL: unexpected oc invocation(s):" >&2
  cat "$CALLS" >&2
  fail=1
fi

if grep -Fq -- "cli.js settings --check" "$CALLS"; then
  echo "FAIL: step_settings shipped the read-only --check branch (P1 passed)" >&2
  fail=1
else
  echo "ok: step_settings ships the converge branch (no --check)"
fi

# --- (b): a failing oc propagates (install.sh runs under set -e) ----------

: > "$CALLS"
OC_STATUS=7
# The subshell's `set -e` mirrors install.sh's global errexit: a failing
# step must abort, and the status must be oc's own (no mask).
status=0
( set -e; step_settings ) >"$OUT" 2>&1 || status=$?
if [ "$status" -eq 7 ]; then
  echo "ok: step_settings propagates oc's exit status ($status) instead of swallowing it"
else
  echo "FAIL: step_settings masked oc's failure (exit=$status, expected 7)" >&2
  fail=1
fi
if grep -Fq 'oc: forbidden' "$OUT"; then
  echo "ok: oc's stderr reaches the install output (no 2>/dev/null swallow)"
else
  echo "FAIL: oc's stderr was swallowed" >&2
  fail=1
fi

# --- (c): the shipped step has no || true ---------------------------------

# shellcheck disable=SC2016 # intentional: a literal pattern, not an expansion
if grep -A4 '^step_settings()' "$SCRIPT_DIR/ops.sh" | grep -Fq 'ops_exec settings'; then
  echo "ok: step_settings calls ops_exec settings"
else
  echo "FAIL: step_settings does not call ops_exec settings" >&2
  fail=1
fi
if grep -A4 '^step_settings()' "$SCRIPT_DIR/ops.sh" | grep -Fq '|| true'; then
  echo "FAIL: step_settings swallows failures with || true" >&2
  fail=1
else
  echo "ok: step_settings has no || true"
fi

# --- (d): install.sh list orders settings between console and profiles ----

steps=$(bash "$SCRIPT_DIR/../install.sh" list)
idx() { printf '%s\n' "$steps" | grep -nx -- "$1" | cut -d: -f1; }
idx_console=$(idx console)
idx_settings=$(idx settings)
idx_profiles=$(idx profiles)
if [ -n "$idx_console" ] && [ -n "$idx_settings" ] && [ -n "$idx_profiles" ] \
  && [ "$idx_console" -lt "$idx_settings" ] && [ "$idx_settings" -lt "$idx_profiles" ]; then
  echo "ok: install.sh list orders console < settings < profiles"
else
  echo "FAIL: install.sh list order is console=$idx_console settings=$idx_settings profiles=$idx_profiles" >&2
  fail=1
fi
if [ "$(printf '%s\n' "$steps" | grep -cx -- settings)" -eq 1 ]; then
  echo "ok: settings appears exactly once in the step list"
else
  echo "FAIL: settings is duplicated or missing in install.sh list" >&2
  fail=1
fi

# The ALL_STEPS line is what `list` prints; VALID_STEPS is what accepts
# `install.sh settings`. Both must carry the step.
if grep -Eq '^ALL_STEPS=\(.* console settings profiles verify\)$' "$SCRIPT_DIR/../install.sh" \
  && grep -Eq '^VALID_STEPS=\(.* console settings profiles verify\)$' "$SCRIPT_DIR/../install.sh"; then
  echo "ok: ALL_STEPS and VALID_STEPS both carry settings in order"
else
  echo "FAIL: ALL_STEPS/VALID_STEPS missing settings" >&2
  fail=1
fi

# run_all's first loop is hardcoded separately from ALL_STEPS; `all` must
# actually run the step. This is the one source-text assertion that catches
# a consumer-visible "list shows it, all never runs it" bug.
if grep -Fq 'for s in check namespace controller gateway realm oidc-secret oidc-enable console-secrets console settings; do' "$SCRIPT_DIR/../install.sh"; then
  echo "ok: run_all's first loop includes settings after console"
else
  echo "FAIL: run_all does not run settings" >&2
  fail=1
fi

exit "$fail"
