#!/usr/bin/env bash
# lib/chart-maas-proxy.test.sh — #230 (M19-b) assertions for the OPT-IN
# MaaS Anthropic translating proxy: the default render stays byte-identical
# (no new objects, no new shared-env key), enabling it adds exactly one
# Deployment + Service + Route named `<release>-maas-proxy`, the Route's
# spec.host IS maasProxy.host (the one source of truth the ConfigMap URL is
# computed from), the Deployment runs the proxy entrypoint on the console
# image with no ServiceAccount token, the console securityContext plus a
# read-only root filesystem, the maxInflight env, 63-char-capped object
# names, the three render guards fail loud, the dev-install plumbing
# (MAAS_PROXY_ENABLED / MAAS_PROXY_HOST, `_maas_proxy_values`, the ccbox
# profile rewrite) holds, and (#388) the usage hand-off keys mount the
# existing Secret into both pods only when configured.
# Needs helm + yq + jq (present on the CI runners and the dev-install
# operator image). Standalone, not sourced by install.sh — run by hand or
# from CI:
#
#   infra/dev-install/lib/chart-maas-proxy.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# The params/profile legs below call the dev-install library.
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/common.sh"
# shellcheck source=infra/dev-install/lib/ops.sh disable=SC1091
source "$SCRIPT_DIR/ops.sh"
# shellcheck source=infra/dev-install/lib/cluster.sh disable=SC1091
source "$SCRIPT_DIR/cluster.sh"
ROOT=$(cd -- "$SCRIPT_DIR/../../.." && pwd)
CHART="$ROOT/infra/helm/agents-jukebox"
TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
fail=0

for tool in helm yq jq; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "FAIL: $tool not found on PATH" >&2
    exit 1
  }
done

# console.image.tag has no default and is `required`, so every render names
# one. Assertions read the renders back with yq.
render_to() {
  local file="$1"
  shift
  helm template agents-jukebox "$CHART" --set console.image.tag=test "$@" >"$file"
}

UPSTREAM='https://maas.example.invalid/v1'

# The enabled shape every content leg reads: the proxy on, its host set and
# the shared-env upstream present.
render_on() {
  local file="$1"
  shift
  render_to "$file" --set maasProxy.enabled=true --set maasProxy.host=proxy.example.com \
    --set sharedEnv.data.JUKEBOX_LLM_BASE_URL="$UPSTREAM" "$@"
}

PROXY='.metadata.name == "agents-jukebox-maas-proxy"'
CONSOLE='.metadata.name == "agents-jukebox-console"'

# One env var of the proxy Deployment.
proxy_env() {
  local file="$1" name="$2"
  yq -N ea "select(.kind == \"Deployment\" and $PROXY) | .spec.template.spec.containers[0].env[] | select(.name == \"$name\") | .value" "$file"
}

# One env var of the console Deployment.
console_env() {
  local file="$1" name="$2"
  yq -N ea "select(.kind == \"Deployment\" and $CONSOLE) | .spec.template.spec.containers[0].env[] | select(.name == \"$name\") | .value" "$file"
}

# 1. the default render is the pre-#230 object set, with no proxy object and
#    no computed shared-env key.
if ! render_to "$TMPD/default.yaml"; then
  echo "FAIL: helm template failed with the default values" >&2
  fail=1
else
  got=$(yq -N ea 'select(.kind == "Deployment") | .metadata.name' "$TMPD/default.yaml" | grep -c .)
  if [ "$got" = "1" ]; then
    echo "ok: the default render has 1 Deployment"
  else
    echo "FAIL: default Deployment count=$got (want 1)" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "StatefulSet") | .metadata.name' "$TMPD/default.yaml" | grep -c .)
  if [ "$got" = "1" ]; then
    echo "ok: the default render has 1 StatefulSet"
  else
    echo "FAIL: default StatefulSet count=$got (want 1)" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "Service") | .metadata.name' "$TMPD/default.yaml" | grep -c .)
  if [ "$got" = "2" ]; then
    echo "ok: the default render has 2 Services"
  else
    echo "FAIL: default Service count=$got (want 2)" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "Route") | .metadata.name' "$TMPD/default.yaml" | grep -c .)
  if [ "$got" = "1" ]; then
    echo "ok: the default render has 1 Route"
  else
    echo "FAIL: default Route count=$got (want 1)" >&2
    fail=1
  fi
  if yq -N ea '.metadata.name' "$TMPD/default.yaml" | grep -q 'maas-proxy'; then
    echo "FAIL: the default render contains an object named *maas-proxy*" >&2
    fail=1
  else
    echo "ok: the default render has no object named *maas-proxy*"
  fi
  got=$(yq -N ea 'select(.kind == "ConfigMap") | .data | has("JUKEBOX_ANTHROPIC_BASE_URL")' "$TMPD/default.yaml")
  if [ "$got" = "false" ]; then
    echo "ok: the default shared-env ConfigMap has no JUKEBOX_ANTHROPIC_BASE_URL"
  else
    echo "FAIL: default ConfigMap has JUKEBOX_ANTHROPIC_BASE_URL (want absent)" >&2
    fail=1
  fi
fi

# 2. enabling it adds exactly the three named objects (and keeps the rest).
if ! render_on "$TMPD/on.yaml"; then
  echo "FAIL: helm template failed with maasProxy.enabled=true" >&2
  fail=1
else
  got=$(yq -N ea 'select(.kind == "Deployment") | .metadata.name' "$TMPD/on.yaml" | grep -c .)
  if [ "$got" = "2" ]; then
    echo "ok: the enabled render has 2 Deployments (console + proxy)"
  else
    echo "FAIL: enabled Deployment count=$got (want 2)" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "StatefulSet") | .metadata.name' "$TMPD/on.yaml" | grep -c .)
  if [ "$got" = "1" ]; then
    echo "ok: the enabled render still has 1 StatefulSet"
  else
    echo "FAIL: enabled StatefulSet count=$got (want 1)" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "Service") | .metadata.name' "$TMPD/on.yaml" | grep -c .)
  if [ "$got" = "3" ]; then
    echo "ok: the enabled render has 3 Services (console + postgresql + proxy)"
  else
    echo "FAIL: enabled Service count=$got (want 3)" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "Route") | .metadata.name' "$TMPD/on.yaml" | grep -c .)
  if [ "$got" = "2" ]; then
    echo "ok: the enabled render has 2 Routes (console + proxy)"
  else
    echo "FAIL: enabled Route count=$got (want 2)" >&2
    fail=1
  fi
  got=$(yq -N ea "select($PROXY) | .kind" "$TMPD/on.yaml" | sort | tr '\n' '|')
  if [ "$got" = "Deployment|Route|Service|" ]; then
    echo "ok: the added objects are exactly agents-jukebox-maas-proxy Deployment/Route/Service"
  else
    echo "FAIL: objects named agents-jukebox-maas-proxy = '$got' (want Deployment|Route|Service)" >&2
    fail=1
  fi
fi

# 3. the shared-env ConfigMap gains the computed URL from maasProxy.host and
#    keeps the baked defaults.
if [ -f "$TMPD/on.yaml" ]; then
  got=$(yq -N ea 'select(.kind == "ConfigMap") | .data.JUKEBOX_ANTHROPIC_BASE_URL' "$TMPD/on.yaml")
  if [ "$got" = "https://proxy.example.com/maas/v1" ]; then
    echo "ok: the ConfigMap carries https://proxy.example.com/maas/v1"
  else
    echo "FAIL: ConfigMap JUKEBOX_ANTHROPIC_BASE_URL = '$got'" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "ConfigMap") | .data.TZ' "$TMPD/on.yaml")
  if [ "$got" = "UTC" ]; then
    echo "ok: the ConfigMap keeps the baked TZ default"
  else
    echo "FAIL: ConfigMap TZ = '$got' (want UTC)" >&2
    fail=1
  fi
fi

# 4. the Route: spec.host IS maasProxy.host, /maas path scope, edge TLS and
#    the proxy Service as its only backend.
if [ -f "$TMPD/on.yaml" ]; then
  got=$(yq -N ea "select(.kind == \"Route\" and $PROXY) | .spec.host" "$TMPD/on.yaml")
  if [ "$got" = "proxy.example.com" ]; then
    echo "ok: the Route's spec.host is maasProxy.host (proxy.example.com)"
  else
    echo "FAIL: Route spec.host = '$got' (want proxy.example.com)" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Route\" and $PROXY) | .spec.path" "$TMPD/on.yaml")
  if [ "$got" = "/maas" ]; then
    echo "ok: the Route scopes /maas (so /health stays off the internet)"
  else
    echo "FAIL: Route spec.path = '$got' (want /maas)" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Route\" and $PROXY) | .spec.tls.termination" "$TMPD/on.yaml")
  if [ "$got" = "edge" ]; then
    echo "ok: the Route terminates TLS at the router (edge)"
  else
    echo "FAIL: Route tls.termination = '$got' (want edge)" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Route\" and $PROXY) | .metadata.annotations.\"haproxy.router.openshift.io/timeout\"" "$TMPD/on.yaml")
  if [ "$got" = "300s" ]; then
    echo "ok: the Route carries the 300s HAProxy timeout"
  else
    echo "FAIL: Route timeout annotation = '$got' (want 300s)" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Route\" and $PROXY) | [.spec.to.kind, .spec.to.name, .spec.port.targetPort] | join(\"|\")" "$TMPD/on.yaml")
  if [ "$got" = "Service|agents-jukebox-maas-proxy|http" ]; then
    echo "ok: the Route targets the agents-jukebox-maas-proxy Service on http"
  else
    echo "FAIL: Route backend = '$got'" >&2
    fail=1
  fi
fi

# 5. the Deployment: the proxy entrypoint on the console image, the console's
#    hardened context, no ServiceAccount token, the documented env and probes.
if [ -f "$TMPD/on.yaml" ]; then
  got=$(yq -N ea "select(.kind == \"Deployment\" and $PROXY) | .spec.template.spec.containers[0].command | join(\"|\")" "$TMPD/on.yaml")
  if [ "$got" = "node|apps/backend/dist/maas-proxy.js" ]; then
    echo "ok: the proxy Deployment runs node apps/backend/dist/maas-proxy.js"
  else
    echo "FAIL: proxy command = '$got'" >&2
    fail=1
  fi
  proxy_image=$(yq -N ea "select(.kind == \"Deployment\" and $PROXY) | .spec.template.spec.containers[0].image" "$TMPD/on.yaml")
  console_image=$(yq -N ea "select(.kind == \"Deployment\" and $CONSOLE) | .spec.template.spec.containers[0].image" "$TMPD/on.yaml")
  if [ -n "$proxy_image" ] && [ "$proxy_image" = "$console_image" ]; then
    echo "ok: the proxy uses the console image verbatim ($proxy_image)"
  else
    echo "FAIL: proxy image '$proxy_image' != console image '$console_image'" >&2
    fail=1
  fi
  got=$(proxy_env "$TMPD/on.yaml" PORT)
  if [ "$got" = "8080" ]; then
    echo "ok: PORT=8080"
  else
    echo "FAIL: proxy PORT = '$got' (want 8080)" >&2
    fail=1
  fi
  got=$(proxy_env "$TMPD/on.yaml" UPSTREAM_BASE_URL)
  cfg_upstream=$(yq -N ea 'select(.kind == "ConfigMap") | .data.JUKEBOX_LLM_BASE_URL' "$TMPD/on.yaml")
  if [ "$got" = "$UPSTREAM" ] && [ "$got" = "$cfg_upstream" ]; then
    echo "ok: UPSTREAM_BASE_URL is the shared-env JUKEBOX_LLM_BASE_URL"
  else
    echo "FAIL: proxy UPSTREAM_BASE_URL '$got' != ConfigMap '$cfg_upstream'" >&2
    fail=1
  fi
  got=$(proxy_env "$TMPD/on.yaml" LOG_LEVEL)
  console_log_level=$(console_env "$TMPD/on.yaml" LOG_LEVEL)
  if [ "$got" = "$console_log_level" ]; then
    echo "ok: LOG_LEVEL follows console.logLevel ($got)"
  else
    echo "FAIL: proxy LOG_LEVEL '$got' != console '$console_log_level'" >&2
    fail=1
  fi
  got=$(proxy_env "$TMPD/on.yaml" SHUTDOWN_GRACE_MS)
  if [ "$got" = "30000" ]; then
    echo "ok: SHUTDOWN_GRACE_MS is rendered from shutdown.graceMs"
  else
    echo "FAIL: proxy SHUTDOWN_GRACE_MS = '$got' (want 30000)" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $PROXY) | [(.spec.template.spec.automountServiceAccountToken | tostring), (.spec.template.spec | has(\"serviceAccountName\") | tostring)] | join(\"|\")" "$TMPD/on.yaml")
  if [ "$got" = "false|false" ]; then
    echo "ok: no ServiceAccount token and no serviceAccountName"
  else
    echo "FAIL: automount/serviceAccountName = '$got' (want false|false)" >&2
    fail=1
  fi
  proxy_sc=$(yq -N -o=json "select(.kind == \"Deployment\" and $PROXY) | .spec.template.spec.containers[0].securityContext" "$TMPD/on.yaml" | jq -S -c .)
  console_sc=$(yq -N -o=json "select(.kind == \"Deployment\" and $CONSOLE) | .spec.template.spec.containers[0].securityContext" "$TMPD/on.yaml" | jq -S -c .)
  # Review D: the console's restricted-v2 context PLUS a read-only root
  # filesystem; every other key must stay identical (no second, weaker or
  # quietly diverging convention).
  proxy_ro=$(printf '%s' "$proxy_sc" | jq -r '.readOnlyRootFilesystem // "absent"')
  proxy_sc_base=$(printf '%s' "$proxy_sc" | jq -S -c 'del(.readOnlyRootFilesystem)')
  if [ "$proxy_ro" = "true" ] && [ -n "$proxy_sc_base" ] && [ "$proxy_sc_base" = "$console_sc" ]; then
    echo "ok: the proxy securityContext is the console's + readOnlyRootFilesystem: true"
  else
    echo "FAIL: proxy securityContext '$proxy_sc' (readOnlyRootFilesystem=$proxy_ro) != console '$console_sc' + read-only rootfs" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $PROXY) | .spec.template.spec.containers[0].resources | keys | length" "$TMPD/on.yaml")
  if [ "$got" = "0" ]; then
    echo "ok: resources defaults to {}"
  else
    echo "FAIL: proxy resources = '$got' keys (want 0)" >&2
    fail=1
  fi
  got=$(proxy_env "$TMPD/on.yaml" MAAS_PROXY_MAX_INFLIGHT)
  if [ "$got" = "32" ]; then
    echo "ok: MAAS_PROXY_MAX_INFLIGHT is rendered from maasProxy.maxInflight (32)"
  else
    echo "FAIL: proxy MAAS_PROXY_MAX_INFLIGHT = '$got' (want 32)" >&2
    fail=1
  fi
  got=$(proxy_env "$TMPD/on.yaml" MAAS_PROXY_REQUEST_TIMEOUT_MS)
  if [ "$got" = "120000" ]; then
    echo "ok: MAAS_PROXY_REQUEST_TIMEOUT_MS is rendered from maasProxy.requestTimeoutMs (120000)"
  else
    echo "FAIL: proxy MAAS_PROXY_REQUEST_TIMEOUT_MS = '$got' (want 120000)" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $PROXY) | [.spec.template.spec.containers[0].readinessProbe.httpGet.path, .spec.template.spec.containers[0].livenessProbe.httpGet.path] | join(\"|\")" "$TMPD/on.yaml")
  if [ "$got" = "/health|/health" ]; then
    echo "ok: both probes hit /health"
  else
    echo "FAIL: probe paths = '$got' (want /health|/health)" >&2
    fail=1
  fi
fi

# 5b. review E — the "<fullname>-maas-proxy" object name goes through
#     `trunc 63 | trimSuffix "-"`, and the Route's spec.to.name always equals
#     the object name. Helm caps a release name at 53 characters, which is
#     exactly when the suffix can overflow the 63-char DNS-label limit.
LONG_RELEASE=$(printf 'a%.0s' {1..53})
# Mirrors the chart's `printf "%s-maas-proxy" | trunc 63 | trimSuffix "-"`:
# the cap is what this leg pins (at 53 chars the suffix itself is cut).
LONG_NAME=$(printf '%s-maas-proxy' "$LONG_RELEASE" | cut -c1-63 | sed -e 's/-$//')
long_status=0
helm template "$LONG_RELEASE" "$CHART" --set console.image.tag=test \
  --set maasProxy.enabled=true --set maasProxy.host=proxy.example.com \
  --set sharedEnv.data.JUKEBOX_LLM_BASE_URL="$UPSTREAM" >"$TMPD/long.yaml" 2>"$TMPD/long.err" ||
  long_status=$?
if [ "$long_status" -eq 0 ]; then
  got=$(yq -N ea "select(.kind == \"Deployment\" and .metadata.name == \"$LONG_NAME\") | .metadata.name" "$TMPD/long.yaml")
  svc=$(yq -N ea "select(.kind == \"Service\" and .metadata.name == \"$LONG_NAME\") | .metadata.name" "$TMPD/long.yaml")
  route_name=$(yq -N ea "select(.kind == \"Route\" and .metadata.name == \"$LONG_NAME\") | .metadata.name" "$TMPD/long.yaml")
  route_to=$(yq -N ea "select(.kind == \"Route\" and .metadata.name == \"$LONG_NAME\") | .spec.to.name" "$TMPD/long.yaml")
  if [ -n "$got" ] && [ "${#got}" -le 63 ] && [ -n "$svc" ] && [ "$route_name" = "$got" ] && [ "$route_to" = "$got" ]; then
    echo "ok: a 53-char release keeps the proxy object name <= 63 chars and all references equal (${#got} chars)"
  else
    echo "FAIL: long-release name='$got' (${#got} chars), service='$svc', route='$route_name', to='$route_to' (want '$LONG_NAME')" >&2
    fail=1
  fi
else
  echo "FAIL: helm template failed for a 53-char release (status=$long_status): $(head -5 "$TMPD/long.err")" >&2
  fail=1
fi

# 6-8. the three render guards fail loud and name the offending key.
status=0
out=$(render_on "$TMPD/no-host.yaml" --set maasProxy.host= 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$out" | grep -q 'maasProxy\.host'; then
  echo "ok: enabled with an empty host fails the render naming maasProxy.host"
else
  echo "FAIL: empty maasProxy.host (status=$status, err=$out)" >&2
  fail=1
fi

status=0
out=$(render_to "$TMPD/no-upstream.yaml" --set maasProxy.enabled=true --set maasProxy.host=proxy.example.com 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$out" | grep -q 'sharedEnv\.data\.JUKEBOX_LLM_BASE_URL'; then
  echo "ok: enabled without the shared-env upstream fails the render naming it"
else
  echo "FAIL: missing shared-env upstream (status=$status, err=$out)" >&2
  fail=1
fi

status=0
out=$(render_on "$TMPD/dup-key.yaml" --set sharedEnv.data.JUKEBOX_ANTHROPIC_BASE_URL=https://manual.example.com/v1 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$out" | grep -q 'JUKEBOX_ANTHROPIC_BASE_URL'; then
  echo "ok: a manual JUKEBOX_ANTHROPIC_BASE_URL with the proxy on fails the render"
else
  echo "FAIL: manual JUKEBOX_ANTHROPIC_BASE_URL (status=$status, err=$out)" >&2
  fail=1
fi

# 9. dev-install params plumbing: allowlisted, defaulted false, validated,
#    and the lazily derived host.
PARAMS_DIR=$(mktemp -d -p "$TMPD")
_write_params() {
  cat >"$PARAMS_DIR/p.env" <<EOF
NS=aj-params-test
APPS_DOMAIN=apps.example.com
KEYCLOAK_URL=https://keycloak.example.com
KEYCLOAK_NAMESPACE=keycloak-ns
STORAGE_CLASS_RWX=nfs
STORAGE_CLASS_RWO=gp3
CONSOLE_TAG=1.0.0
MAAS_HOST=maas.example.com
$1
EOF
}
_load() {
  (
    set -euo pipefail
    load_params "$PARAMS_DIR/p.env"
  )
}

_write_params ''
got=$(
  set -euo pipefail
  load_params "$PARAMS_DIR/p.env"
  printf '%s' "$MAAS_PROXY_ENABLED"
)
if [ "$got" = "false" ]; then
  echo "ok: MAAS_PROXY_ENABLED defaults to false"
else
  echo "FAIL: unset MAAS_PROXY_ENABLED loaded as '$got' (want false)" >&2
  fail=1
fi

_write_params 'MAAS_PROXY_ENABLED=true'
got=$(
  set -euo pipefail
  load_params "$PARAMS_DIR/p.env"
  printf '%s' "$MAAS_PROXY_ENABLED"
)
if [ "$got" = "true" ]; then
  echo "ok: MAAS_PROXY_ENABLED=true loads as true"
else
  echo "FAIL: MAAS_PROXY_ENABLED=true loaded as '$got'" >&2
  fail=1
fi

_write_params 'MAAS_PROXY_ENABLED=maybe'
status=0
err=$(_load 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -q 'invalid MAAS_PROXY_ENABLED'; then
  echo "ok: a non-boolean MAAS_PROXY_ENABLED dies at params time"
else
  echo "FAIL: MAAS_PROXY_ENABLED=maybe (status=$status, err=$err)" >&2
  fail=1
fi

_write_params 'MAAS_PROXY_HOST=https://x/y'
status=0
err=$(_load 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -q 'invalid MAAS_PROXY_HOST'; then
  echo "ok: a MAAS_PROXY_HOST with a scheme/path dies at params time"
else
  echo "FAIL: MAAS_PROXY_HOST=https://x/y (status=$status, err=$err)" >&2
  fail=1
fi

_write_params 'MAAS_PROXY_ENABLED=true'
got=$(
  set -euo pipefail
  load_params "$PARAMS_DIR/p.env"
  maas_proxy_host_value
)
if [ "$got" = "agents-jukebox-maas-proxy-aj-params-test.apps.example.com" ]; then
  echo "ok: the empty host derives agents-jukebox-maas-proxy-<ns>.<apps-domain>"
else
  echo "FAIL: derived proxy host = '$got'" >&2
  fail=1
fi

_write_params ''
got=$(
  set -euo pipefail
  load_params "$PARAMS_DIR/p.env"
  maas_proxy_host_value
)
if [ -z "$got" ]; then
  echo "ok: maas_proxy_host_value prints nothing while the proxy is off"
else
  echo "FAIL: disabled proxy host = '$got' (want empty)" >&2
  fail=1
fi

_write_params 'MAAS_PROXY_ENABLED=true
MAAS_PROXY_HOST=proxy.example.com'
got=$(
  set -euo pipefail
  load_params "$PARAMS_DIR/p.env"
  maas_proxy_host_value
)
if [ "$got" = "proxy.example.com" ]; then
  echo "ok: an explicit MAAS_PROXY_HOST wins over the derived default"
else
  echo "FAIL: explicit proxy host = '$got'" >&2
  fail=1
fi

# 10. the profile bundle: off is the pre-#230 substitution; on moves the
#     ccbox and cxbox endpoints to the proxy host + /maas/v1/** and
#     nothing else.
OFF_BUNDLE=$(
  set -euo pipefail
  MAAS_HOST=maas.example.com MAAS_PROXY_ENABLED=false MAAS_PROXY_HOST='' profile_bundle
)
ON_BUNDLE=$(
  set -euo pipefail
  MAAS_HOST=maas.example.com MAAS_PROXY_ENABLED=true MAAS_PROXY_HOST=proxy.example.com profile_bundle
)

got=$(printf '%s' "$OFF_BUNDLE" | jq -r '.[] | select(.id == "m8-ccbox-claude-maas") | .endpoints[0] | "\(.host)|\(.path)"')
if [ "$got" = "maas.example.com|/v1/**" ]; then
  echo "ok: proxy off keeps m8-ccbox-claude-maas at <MAAS_HOST> /v1/**"
else
  echo "FAIL: off ccbox endpoint = '$got'" >&2
  fail=1
fi
got=$(printf '%s' "$ON_BUNDLE" | jq -r '.[] | select(.id == "m8-ccbox-claude-maas") | .endpoints[0] | "\(.host)|\(.path)"')
if [ "$got" = "proxy.example.com|/maas/v1/**" ]; then
  echo "ok: proxy on rewrites m8-ccbox-claude-maas to the proxy host + /maas/v1/**"
else
  echo "FAIL: on ccbox endpoint = '$got'" >&2
  fail=1
fi
got=$(printf '%s' "$OFF_BUNDLE" | jq -r '.[] | select(.id == "m8-cxbox-codex-maas") | .endpoints[0] | "\(.host)|\(.path)"')
if [ "$got" = "maas.example.com|/v1/**" ]; then
  echo "ok: proxy off keeps m8-cxbox-codex-maas at <MAAS_HOST> /v1/**"
else
  echo "FAIL: off cxbox endpoint = '$got'" >&2
  fail=1
fi
got=$(printf '%s' "$ON_BUNDLE" | jq -r '.[] | select(.id == "m8-cxbox-codex-maas") | .endpoints[0] | "\(.host)|\(.path)"')
if [ "$got" = "proxy.example.com|/maas/v1/**" ]; then
  echo "ok: proxy on rewrites m8-cxbox-codex-maas to the proxy host + /maas/v1/**"
else
  echo "FAIL: on cxbox endpoint = '$got'" >&2
  fail=1
fi
got=$(printf '%s' "$ON_BUNDLE" | jq -r '.[] | select(.id == "m8-qcbox-qwen-maas") | .endpoints[0] | "\(.host)|\(.path)"')
if [ "$got" = "maas.example.com|/v1/**" ]; then
  echo "ok: proxy on leaves m8-qcbox-qwen-maas on MaaS /v1/**"
else
  echo "FAIL: on qcbox endpoint = '$got'" >&2
  fail=1
fi
off_count=$(printf '%s' "$OFF_BUNDLE" | jq 'length')
on_count=$(printf '%s' "$ON_BUNDLE" | jq 'length')
if [ "$off_count" = "7" ] && [ "$on_count" = "7" ]; then
  echo "ok: both bundles still carry the seven profiles"
else
  echo "FAIL: bundle lengths off=$off_count on=$on_count (want 7/7)" >&2
  fail=1
fi

# 11. the console values fragment.
got=$(
  set -euo pipefail
  MAAS_PROXY_ENABLED=false MAAS_PROXY_HOST='' _maas_proxy_values
)
if [ "$got" = $'maasProxy:\n  enabled: false\n  host: ""' ]; then
  echo "ok: _maas_proxy_values off renders enabled: false and an empty host"
else
  echo "FAIL: off _maas_proxy_values = '$got'" >&2
  fail=1
fi
got=$(
  set -euo pipefail
  MAAS_PROXY_ENABLED=true MAAS_PROXY_HOST='' NS=aj-params-test APPS_DOMAIN=apps.example.com _maas_proxy_values
)
if [ "$got" = $'maasProxy:\n  enabled: true\n  host: "agents-jukebox-maas-proxy-aj-params-test.apps.example.com"' ]; then
  echo "ok: _maas_proxy_values on renders the derived host"
else
  echo "FAIL: on _maas_proxy_values = '$got'" >&2
  fail=1
fi

# 12. usage metering (#388): off by default; a secret name+key mounts the
#     existing Secret into both pods as a file PATH and lights the proxy's
#     internal URL; a name without key fails the render.
got=$(console_env "$TMPD/default.yaml" USAGE_INGEST_SECRET_PATH)
if [ -z "$got" ]; then
  echo "ok: the default console has no USAGE_INGEST_SECRET_PATH"
else
  echo "FAIL: default USAGE_INGEST_SECRET_PATH = '$got' (want empty)" >&2
  fail=1
fi
got=$(yq -N ea "select(.kind == \"Deployment\" and $CONSOLE) | [.spec.template.spec.containers[0].volumeMounts[]?.name, .spec.template.spec.volumes[]?.name] | join(\"|\")" "$TMPD/default.yaml")
case "$got" in
  *usage-ingest*)
    echo "FAIL: the default console mounts a usage-ingest volume: $got" >&2
    fail=1
    ;;
  *) echo "ok: the default console mounts no usage-ingest volume" ;;
esac

if ! render_to "$TMPD/usage.yaml" --set usage.ingestSecret.secretName=usage-secret; then
  echo "FAIL: helm template failed with the usage Secret" >&2
  fail=1
else
  got=$(console_env "$TMPD/usage.yaml" USAGE_INGEST_SECRET_PATH)
  if [ "$got" = "/etc/agents-jukebox-usage/ingest-secret" ]; then
    echo "ok: the console env names the mounted usage secret file PATH"
  else
    echo "FAIL: console USAGE_INGEST_SECRET_PATH = '$got'" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $CONSOLE) | .spec.template.spec.containers[0].volumeMounts[] | select(.name == \"usage-ingest\") | .mountPath" "$TMPD/usage.yaml")
  if [ "$got" = "/etc/agents-jukebox-usage" ]; then
    echo "ok: the console mounts usage-ingest at /etc/agents-jukebox-usage (read-only)"
  else
    echo "FAIL: console usage-ingest mountPath = '$got'" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $CONSOLE) | .spec.template.spec.volumes[] | select(.name == \"usage-ingest\") | .secret.secretName" "$TMPD/usage.yaml")
  if [ "$got" = "usage-secret" ]; then
    echo "ok: the console usage volume names the existing Secret"
  else
    echo "FAIL: console usage volume secretName = '$got'" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $CONSOLE) | .spec.template.spec.volumes[] | select(.name == \"usage-ingest\") | .secret.items | map(.key + \"=\" + .path) | join(\",\")" "$TMPD/usage.yaml")
  if [ "$got" = "ingest-secret=ingest-secret" ]; then
    echo "ok: the console usage volume projects exactly the configured key"
  else
    echo "FAIL: console usage volume items = '$got'" >&2
    fail=1
  fi
fi

if ! render_on "$TMPD/usage-on.yaml" --set usage.ingestSecret.secretName=usage-secret; then
  echo "FAIL: helm template failed with the proxy on and the usage Secret" >&2
  fail=1
else
  got=$(proxy_env "$TMPD/usage-on.yaml" USAGE_INGEST_URL)
  if [ "$got" = "http://agents-jukebox-console:3000/internal/usage/maas" ]; then
    echo "ok: the proxy targets the console's internal ingest"
  else
    echo "FAIL: proxy USAGE_INGEST_URL = '$got'" >&2
    fail=1
  fi
  got=$(proxy_env "$TMPD/usage-on.yaml" USAGE_INGEST_SECRET_PATH)
  if [ "$got" = "/etc/agents-jukebox-usage/ingest-secret" ]; then
    echo "ok: the proxy env names the same mounted file PATH"
  else
    echo "FAIL: proxy USAGE_INGEST_SECRET_PATH = '$got'" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $PROXY) | .spec.template.spec.containers[0].volumeMounts[] | select(.name == \"usage-ingest\") | .mountPath" "$TMPD/usage-on.yaml")
  if [ "$got" = "/etc/agents-jukebox-usage" ]; then
    echo "ok: the proxy mounts usage-ingest at /etc/agents-jukebox-usage"
  else
    echo "FAIL: proxy usage-ingest mountPath = '$got'" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $PROXY) | .spec.template.spec.volumes[] | select(.name == \"usage-ingest\") | .secret.secretName" "$TMPD/usage-on.yaml")
  if [ "$got" = "usage-secret" ]; then
    echo "ok: the proxy usage volume names the existing Secret"
  else
    echo "FAIL: proxy usage volume secretName = '$got'" >&2
    fail=1
  fi
fi

status=0
out=$(render_to "$TMPD/usage-invalid.yaml" --set usage.ingestSecret.secretName=usage-secret --set usage.ingestSecret.secretKey= 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$out" | grep -q 'usage\.ingestSecret'; then
  echo "ok: a usage secret name without a key fails the render naming the key"
else
  echo "FAIL: usage name without key (status=$status, err=$out)" >&2
  fail=1
fi

exit "$fail"
