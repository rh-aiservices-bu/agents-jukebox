#!/usr/bin/env bash
# lib/chart-console-hsts.test.sh — #266 assertions for the console Route's
# HSTS annotation: it renders with exactly `max-age=31536000` (no
# includeSubDomains, no preload — the cluster-assigned host rationale lives in
# templates/route.yaml), the Route keeps edge TLS and still omits spec.host
# (router-assigned host + Keycloak redirect pattern), the sibling timeout
# annotation is untouched, and route.enabled=false still renders no Route.
# Needs helm + yq. Standalone, not sourced by install.sh:
#
#   infra/dev-install/lib/chart-console-hsts.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd -- "$SCRIPT_DIR/../../.." && pwd)
CHART="$ROOT/infra/helm/agents-jukebox"
TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
fail=0

for tool in helm yq; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "FAIL: $tool not found on PATH" >&2
    exit 1
  }
done

# console.image.tag is `required`, so every render names one.
render_to() {
  local file="$1"
  shift
  helm template agents-jukebox "$CHART" --set console.image.tag=test "$@" >"$file"
}

ROUTE='select(.kind=="Route")'
HSTS='.metadata.annotations."haproxy.router.openshift.io/hsts_header"'
WANT_HSTS='max-age=31536000'

# 1. the default render carries exactly one Route (maasProxy is off by default).
if ! render_to "$TMPD/default.yaml"; then
  echo "FAIL: helm template failed with the default values" >&2
  fail=1
else
  count=$(yq -N ea "$ROUTE | .metadata.name" "$TMPD/default.yaml" | grep -c .)
  if [ "$count" = "1" ]; then
    echo "ok: the default render contains exactly one Route (the console Route)"
  else
    echo "FAIL: default Route count=$count (want 1)" >&2
    fail=1
  fi
fi

# 2. the HSTS annotation is exactly max-age=31536000 (no includeSubDomains, no preload).
got=$(yq -N ea "$ROUTE | $HSTS" "$TMPD/default.yaml")
if [ "$got" = "$WANT_HSTS" ]; then
  echo "ok: the Route HSTS annotation is exactly max-age=31536000"
else
  echo "FAIL: hsts_header = '$got' (want '$WANT_HSTS')" >&2
  fail=1
fi
if printf '%s' "$got" | grep -qi 'includeSubDomains\|preload'; then
  echo "FAIL: hsts_header carries includeSubDomains/preload ('$got')" >&2
  fail=1
else
  echo "ok: no includeSubDomains and no preload in the HSTS value"
fi

# 3. edge TLS and no spec.host (router-assigned host) are unchanged.
got=$(yq -N ea "$ROUTE | [(.spec.tls.termination), (.spec | has(\"host\"))] | join(\"|\")" "$TMPD/default.yaml")
if [ "$got" = "edge|false" ]; then
  echo "ok: the Route keeps edge TLS and omits spec.host"
else
  echo "FAIL: tls/host = '$got' (want edge|false)" >&2
  fail=1
fi

# 4. the sibling annotation hunk is untouched (timeout still parses).
got=$(yq -N ea "$ROUTE | .metadata.annotations.\"haproxy.router.openshift.io/timeout\"" "$TMPD/default.yaml")
if [ "$got" = "130s" ]; then
  echo "ok: the Route timeout annotation is unchanged (130s)"
else
  echo "FAIL: timeout annotation = '$got' (want 130s)" >&2
  fail=1
fi

# 5. route.enabled=false still renders no Route.
if ! render_to "$TMPD/off.yaml" --set route.enabled=false; then
  echo "FAIL: helm template failed with route.enabled=false" >&2
  fail=1
elif [ "$(yq -N ea "$ROUTE | .metadata.name" "$TMPD/off.yaml" | grep -c .)" = "0" ]; then
  echo "ok: route.enabled=false renders no Route"
else
  echo "FAIL: route.enabled=false still rendered a Route" >&2
  fail=1
fi

exit "$fail"
