#!/usr/bin/env bash
# lib/helm-converge.test.sh — #323: a failed latest Helm revision must never
# be reported as `unchanged`. `helm get values` without `--revision` answers
# with the LATEST revision's user values (including a failed one), so the old
# comparator short-circuited a retry after a failed upgrade and left the
# release on the older deployed revision. The comparison now reads
# `helm status -o json`, skips the comparison unless the latest revision is
# `deployed`, and pins `--revision` to it. Stubs `helm` (no cluster, no real
# release) and drives every path: healthy deployed/unchanged, failed
# latest/deployed older, no release, changed values and a changed chart.
# Standalone, not sourced by install.sh — run by hand or from CI:
#
#   bash infra/dev-install/lib/helm-converge.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/common.sh"

TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
fail=0
NS="aj-helm-converge-test"

if ! command -v yq >/dev/null 2>&1 || ! command -v jq >/dev/null 2>&1; then
  echo "FAIL: yq and jq are required" >&2
  exit 1
fi

mkdir -p "$TMPD/chart"
cat >"$TMPD/chart/Chart.yaml" <<'YAML'
name: demo
version: 1.2.3
YAML
printf 'replicaCount: 1\n' >"$TMPD/values.yaml"

CALL_LOG="$TMPD/calls"
STATUS_JSON=""
VALUES_JSON="{}"

# shellcheck disable=SC2329 # invoked indirectly via helm_converge
helm() {
  printf '%s\n' "$*" >>"$CALL_LOG"
  case "$1" in
    status)
      [ -n "$STATUS_JSON" ] || return 1
      printf '%s\n' "$STATUS_JSON"
      ;;
    get)
      printf '%s\n' "$VALUES_JSON"
      ;;
    upgrade)
      return 0
      ;;
    *)
      echo "unexpected helm call: $*" >&2
      return 1
      ;;
  esac
}

# One scenario: reset the record, run the comparator, print its output.
_run() {
  : >"$CALL_LOG"
  helm_converge demo "$TMPD/chart" "$TMPD/values.yaml" 2>&1
}

_check() {
  local label="$1" want="$2" got="$3"
  if [ "$got" = "$want" ]; then
    echo "ok: $label"
  else
    echo "FAIL: $label — got '$got', want '$want'" >&2
    fail=1
  fi
}

# 1. Healthy release, latest revision deployed, identical values + chart.
STATUS_JSON='{"name":"demo","info":{"status":"deployed"},"chart":{"metadata":{"name":"demo","version":"1.2.3"}},"version":13}'
VALUES_JSON='{"replicaCount":1}'
out=$(_run)
_check "healthy deployed release prints unchanged" "unchanged" "$(printf '%s' "$out" | sed '/^$/d')"
_check "healthy run makes no upgrade call" "0" "$(grep -c '^upgrade ' "$CALL_LOG" || true)"
_check "healthy run reads the deployed revision" "1" \
  "$(grep -c '^get values demo .*--revision 13' "$CALL_LOG" || true)"
_check "healthy run never reads values without --revision" "0" \
  "$(grep -c '^get values demo .*json$' "$CALL_LOG" || true)"

# 2. Failed latest revision (11) over a deployed older one (10), identical
#    values: the retry must converge, never print unchanged.
STATUS_JSON='{"name":"demo","info":{"status":"failed"},"chart":{"metadata":{"name":"demo","version":"1.2.3"}},"version":11}'
VALUES_JSON='{"replicaCount":1}'
out=$(_run)
_check "failed latest revision does not print unchanged" "0" \
  "$(printf '%s' "$out" | grep -c '^unchanged$' || true)"
_check "failed latest revision runs the converge" "1" "$(grep -c '^upgrade ' "$CALL_LOG" || true)"
_check "failed latest revision compares no values" "0" "$(grep -c '^get ' "$CALL_LOG" || true)"

# 3. No release yet: install as today.
STATUS_JSON=""
out=$(_run)
_check "no release installs" "1" "$(grep -c '^upgrade ' "$CALL_LOG" || true)"
_check "no release never prints unchanged" "0" "$(printf '%s' "$out" | grep -c '^unchanged$' || true)"

# 4. Deployed release with changed values: converge.
STATUS_JSON='{"name":"demo","info":{"status":"deployed"},"chart":{"metadata":{"name":"demo","version":"1.2.3"}},"version":13}'
VALUES_JSON='{"replicaCount":2}'
out=$(_run)
_check "changed values converge" "1" "$(grep -c '^upgrade ' "$CALL_LOG" || true)"
_check "changed values do not print unchanged" "0" \
  "$(printf '%s' "$out" | grep -c '^unchanged$' || true)"

# 5. Deployed release with a changed chart version: converge.
STATUS_JSON='{"name":"demo","info":{"status":"deployed"},"chart":{"metadata":{"name":"demo","version":"1.2.2"}},"version":13}'
VALUES_JSON='{"replicaCount":1}'
out=$(_run)
_check "changed chart version converges" "1" "$(grep -c '^upgrade ' "$CALL_LOG" || true)"

if [ "$fail" -ne 0 ]; then
  echo "FAILED" >&2
fi
exit "$fail"
