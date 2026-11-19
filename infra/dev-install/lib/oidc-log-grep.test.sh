#!/usr/bin/env bash
# lib/oidc-log-grep.test.sh — proves F2 is fixed: under `set -o pipefail`,
# checking the gateway log for 'OIDC authentication enabled' must not die
# just because the match happens to be near the top of a large log.
#
# `grep -q` exits the instant it finds a match; the still-writing upstream
# (`oc logs`) then gets SIGPIPE (141) on its next write, and pipefail
# reports THAT as the pipeline's status — a false failure on a perfectly
# healthy gateway (lib/cluster.sh:265 and :387, both callers of this
# check). Dropping `-q` makes grep drain the whole pipe, so `oc logs`
# always exits 0 and the only status pipefail sees is grep's own.
#
# This both (a) proves the fixed idiom survives an adversarial large log
# with an early match, under the same `set -o pipefail` the real script
# runs under, and (b) greps the shipped lib/cluster.sh to make sure the
# `grep -q` form hasn't crept back in at either call site. Standalone,
# not sourced by install.sh — run by hand or from CI:
#
#   infra/dev-install/lib/oidc-log-grep.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
fail=0

# --- (a): the fixed idiom survives a large log with an early match -------

# Simulates `oc -n "$NS" logs statefulset/openshell 2>/dev/null`: the match
# line first, then millions of filler lines — enough to guarantee the pipe
# buffer is still full of unread data when grep (without -q) would have
# already exited if it behaved like `-q`.
_fake_gateway_log() {
  printf 'OIDC authentication enabled\n'
  seq 1 3000000
}

run_pipeline() {
  local use_q="$1"
  if [ "$use_q" = "q" ]; then
    _fake_gateway_log | grep -q 'OIDC authentication enabled'
  else
    _fake_gateway_log | grep 'OIDC authentication enabled' >/dev/null
  fi
}

if (
  set -o pipefail
  run_pipeline noq
); then
  echo "ok: fixed idiom (no -q) survives an early match in a large log"
else
  echo "FAIL: fixed idiom (no -q) died on a large log with an early match" >&2
  fail=1
fi

# Demonstrates the bug this guards against: the OLD `-q` form really does
# die under the exact same adversarial input — proves the test case is
# not vacuous.
(
  set -o pipefail
  if run_pipeline q; then
    echo "note: -q form happened not to trigger SIGPIPE this run (timing-dependent, same as the trial report)"
  else
    echo "ok: confirmed -q form is the one that dies (exit=$?) — this is the bug F2 fixes"
  fi
)

# --- (b): the shipped source no longer uses the buggy form ----------------

if grep -n "logs statefulset/openshell.*grep -q" "$SCRIPT_DIR/cluster.sh" >/dev/null; then
  echo "FAIL: lib/cluster.sh still greps the gateway log with 'grep -q' (F2 regression)" >&2
  fail=1
else
  echo "ok: lib/cluster.sh no longer greps the gateway log with 'grep -q'"
fi

exit "$fail"
