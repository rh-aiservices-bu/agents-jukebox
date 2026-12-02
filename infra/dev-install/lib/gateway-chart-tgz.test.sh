#!/usr/bin/env bash
# lib/gateway-chart-tgz.test.sh — proves R3 is fixed: `_gateway_chart_tgz`'s
# own stdout is what the caller captures (`tgz="$(_gateway_chart_tgz)"`),
# so anything `helm pull` itself prints to stdout — helm 4 prints
# "Pulled: …" and "Digest: …" there — used to end up glued onto the real
# path, and every later `helm upgrade -f values "$release" "$tgz"` died
# with "invalid chart URL format: Pulled: …" on an empty chart cache (a
# fresh checkout, or a fresh cluster's first `gateway` run). Stubs `helm`
# to behave exactly like that on `pull`, and `sha256sum` to bypass the
# unrelated checksum pin. Standalone, not sourced by install.sh — run by
# hand or from CI:
#
#   infra/dev-install/lib/gateway-chart-tgz.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/common.sh"
# shellcheck source=infra/dev-install/lib/cluster.sh disable=SC1091
source "$SCRIPT_DIR/cluster.sh"

fail=0

CACHE_DIR=$(mktemp -d)
TMPD="$CACHE_DIR"
# shellcheck disable=SC2329 # invoked indirectly via _gateway_chart_tgz
_ensure_cache_dir() { :; } # CACHE_DIR/TMPD already set above

# shellcheck disable=SC2329
sha256sum() { cat >/dev/null; return 0; } # bypass the unrelated pin check

# Simulates helm 4.2.2's own chatty stdout on `pull`, then drops the
# tgz where _gateway_chart_tgz expects to find it — exactly what a real
# `helm pull ... -d "$CACHE_DIR"` does.
# shellcheck disable=SC2329
helm() {
  case "$1" in
    pull)
      printf 'Pulled: %s:%s\n' "${GATEWAY_CHART_REF#oci://}" "$GATEWAY_CHART_VERSION"
      printf 'Digest: sha256:deadbeef\n'
      : >"$CACHE_DIR/${GATEWAY_CHART_NAME}-${GATEWAY_CHART_VERSION}.tgz"
      ;;
    *)
      echo "unexpected helm call: $*" >&2
      return 1
      ;;
  esac
}

tgz=$(_gateway_chart_tgz)
want="$CACHE_DIR/${GATEWAY_CHART_NAME}-${GATEWAY_CHART_VERSION}.tgz"
if [ "$tgz" = "$want" ]; then
  echo "ok: _gateway_chart_tgz's capture is exactly the tgz path, not helm's own stdout"
else
  echo "FAIL: _gateway_chart_tgz returned more than the path (got: $(printf '%q' "$tgz"))" >&2
  fail=1
fi

rm -rf "$CACHE_DIR"
exit "$fail"
