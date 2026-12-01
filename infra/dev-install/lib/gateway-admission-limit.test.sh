#!/usr/bin/env bash
# lib/gateway-admission-limit.test.sh — #145: dev-install raises the
# gateway's per-caller mutation admission ceiling to 10 000 in BOTH gateway
# values branches (the base mTLS-only one `gateway` converges to and the
# OIDC-enabled one `oidc-enable` converges to), as the nested map the
# chart's gatewayConfig serializer requires — a dotted scalar top-level key
# fails the 0.1.10 render with "must be a map, got float64". One
# `local admission_limit=10000` in `_write_gateway_values` feeds both
# heredocs; this test is what catches a branch drifting from the other or
# the OIDC block being lost while adding the key. Needs yq (present on the
# CI runners and the dev-install operator image); no cluster, no helm.
# Standalone, not sourced by install.sh — run by hand or from CI (from
# the repo root, so the printed command works from any checkout):
#
#   bash infra/dev-install/lib/gateway-admission-limit.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/common.sh"
# shellcheck source=infra/dev-install/lib/cluster.sh disable=SC1091
source "$SCRIPT_DIR/cluster.sh"

TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
fail=0

if ! command -v yq >/dev/null 2>&1; then
  echo "FAIL: yq is required" >&2
  exit 1
fi

# _write_gateway_values writes through write_values_file, which refuses a
# path outside .gitignore; the temp dir is the test's scratch space, so
# stub the write and keep the YAML.
# shellcheck disable=SC2329 # invoked indirectly via _write_gateway_values
write_values_file() { cat >"$1"; }

KEYCLOAK_URL=https://keycloak.example.com
REALM=agents-jukebox

LIMIT='."gatewayConfig"."openshell.gateway".mutation_admission_limit_per_caller'
ISSUER='."gatewayConfig"."openshell.gateway.oidc".issuer'
AUDIENCE='."gatewayConfig"."openshell.gateway.oidc".audience'
# Any top-level gatewayConfig key (dotted or not) that carries the limit in
# its own name is the scalar shape the chart rejects.
SCALAR_KEYS='[."gatewayConfig" | keys[] | select(test("mutation_admission_limit_per_caller"))] | join(",")'
HAS_OIDC='(."gatewayConfig" | ."openshell.gateway" | has("oidc"))'

# 1-2. both branches carry the limit, as a number, under the nested map.
for leg in 0 1; do
  _write_gateway_values "$TMPD/values-$leg.yaml" "$leg"

  got=$(yq -N ea "$LIMIT" "$TMPD/values-$leg.yaml")
  if [ "$got" = "10000" ]; then
    echo "ok: with_oidc=$leg renders mutation_admission_limit_per_caller = 10000"
  else
    echo "FAIL: with_oidc=$leg mutation_admission_limit_per_caller is '$got', want 10000" >&2
    fail=1
  fi

  got=$(yq -N ea "$LIMIT | tag" "$TMPD/values-$leg.yaml")
  if [ "$got" = "!!int" ]; then
    echo "ok: with_oidc=$leg mutation_admission_limit_per_caller is an int, not a quoted string"
  else
    echo "FAIL: with_oidc=$leg mutation_admission_limit_per_caller type is '$got', want !!int" >&2
    fail=1
  fi

  got=$(yq -N ea "$SCALAR_KEYS" "$TMPD/values-$leg.yaml")
  if [ -z "$got" ] || [ "$got" = "null" ]; then
    echo "ok: with_oidc=$leg has no dotted scalar gatewayConfig key for the limit"
  else
    echo "FAIL: with_oidc=$leg carries the chart-rejected dotted scalar key(s): $got" >&2
    fail=1
  fi
done

# 3. the with-OIDC branch keeps its OIDC table and issuer.
got=$(yq -N ea "$ISSUER" "$TMPD/values-1.yaml")
if [ "$got" = "${KEYCLOAK_URL}/realms/${REALM}" ]; then
  echo "ok: with_oidc=1 still renders the OIDC issuer"
else
  echo "FAIL: with_oidc=1 OIDC issuer is '$got', want ${KEYCLOAK_URL}/realms/${REALM}" >&2
  fail=1
fi

got=$(yq -N ea "$AUDIENCE" "$TMPD/values-1.yaml")
if [ "$got" = "agents-jukebox-gateway" ]; then
  echo "ok: with_oidc=1 still renders the OIDC audience"
else
  echo "FAIL: with_oidc=1 OIDC audience is '$got', want agents-jukebox-gateway" >&2
  fail=1
fi

# 3b. both branches enable gateway-mediated service routing (#320): the
#     0.1.10 chart disables it for Kubernetes, and an exposed service then
#     has an empty applicationUrl (the /apps proxy answers 503 with no dial).
ROUTING='."gatewayConfig"."openshell.gateway".enable_gateway_service_routing'
for leg in 0 1; do
  got=$(yq -N ea "$ROUTING" "$TMPD/values-$leg.yaml")
  if [ "$got" = "true" ]; then
    echo "ok: with_oidc=$leg enables gateway service routing (#320)"
  else
    echo "FAIL: with_oidc=$leg enable_gateway_service_routing is '$got', want true" >&2
    fail=1
  fi
  got=$(yq -N ea "$ROUTING | tag" "$TMPD/values-$leg.yaml")
  if [ "$got" = "!!bool" ]; then
    echo "ok: with_oidc=$leg enable_gateway_service_routing is a bool"
  else
    echo "FAIL: with_oidc=$leg enable_gateway_service_routing type is '$got', want !!bool" >&2
    fail=1
  fi
done

# 4. the base branch must NOT grow an OIDC table (it is what `gateway`
#    converges a fresh release to, before `oidc-enable` runs).
got=$(yq -N ea "$HAS_OIDC" "$TMPD/values-0.yaml")
if [ "$got" = "false" ]; then
  echo "ok: with_oidc=0 carries no openshell.gateway.oidc table"
else
  echo "FAIL: with_oidc=0 unexpectedly has an OIDC table (has_oidc=$got)" >&2
  fail=1
fi

exit "$fail"
