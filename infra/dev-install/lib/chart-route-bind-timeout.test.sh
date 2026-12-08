#!/usr/bin/env bash
# lib/chart-route-bind-timeout.test.sh — #401 (acceptance round 4): the
# Route timeout guard applies only to an Immediate volume binding.
#
# - WaitForFirstConsumer + bindTimeoutMs above the Route timeout renders:
#   the create request answers with the claim Pending, so the Route never
#   waits for Bound;
# - Immediate + the same pair is refused with the guard's message (the
#   create request does wait).
#
# Needs helm. Standalone, not sourced by install.sh:
#
#   infra/dev-install/lib/chart-route-bind-timeout.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd -- "$SCRIPT_DIR/../../.." && pwd)
CHART="$ROOT/infra/helm/agents-jukebox"
TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
fail=0

command -v helm >/dev/null 2>&1 || {
  echo "FAIL: helm not found on PATH" >&2
  exit 1
}

# console.image.tag is `required`, so every render names one.
render_to() {
  local out="$1"
  shift
  helm template agents-jukebox "$CHART" --set console.image.tag=test "$@" >"$out" 2>"$out.err"
}

if render_to "$TMPD/wffc.yaml" \
  --set agentVolumes.bindingMode=WaitForFirstConsumer \
  --set agentVolumes.bindTimeoutMs=120000 \
  --set route.timeoutSeconds=60; then
  echo "ok: WFFC + bindTimeoutMs 120000 + Route 60s renders (the create never waits)"
else
  echo "FAIL: WFFC render refused: $(cat "$TMPD/wffc.yaml.err")" >&2
  fail=1
fi

if render_to "$TMPD/immediate.yaml" \
  --set agentVolumes.bindingMode=Immediate \
  --set agentVolumes.bindTimeoutMs=120000 \
  --set route.timeoutSeconds=60; then
  echo "FAIL: Immediate + bindTimeoutMs 120000 + Route 60s rendered (the guard must refuse)" >&2
  fail=1
else
  if grep -q 'must be >= agentVolumes.bindTimeoutMs' "$TMPD/immediate.yaml.err"; then
    echo "ok: Immediate + the short Route is refused with the guard's message"
  else
    echo "FAIL: Immediate render failed without the guard message: $(cat "$TMPD/immediate.yaml.err")" >&2
    fail=1
  fi
fi

exit "$fail"
