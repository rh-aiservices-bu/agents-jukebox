#!/usr/bin/env bash
# lib/chart-token-service.test.sh — #389 (M29 28.4) assertions for the
# OPT-IN GitHub App token service: the default render stays byte-identical
# (no new object, no GITHUB_APP_CONNECTIONS anywhere), enabling it adds
# exactly one Deployment named `<release>-token-service` (no Service, no
# Route) running the token-service entrypoint on the console image with no
# ServiceAccount token and a read-only root filesystem, the env carries
# paths/ids/names only (the key material is the mounted Secret), the
# Secret projection is exactly the configured keyFiles, the render guards
# fail loud, and the schema rejects the documented boot bounds.
# Needs helm + yq + jq (present on the CI runners and the dev-install
# operator image). Standalone, not sourced by install.sh — run by hand or
# from CI:
#
#   infra/dev-install/lib/chart-token-service.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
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

# The enabled shape every content leg reads: the service on, its Secret
# named and one connection with only the four required fields (so the
# keyFile default is exercised).
render_on() {
  local file="$1"
  shift
  render_to "$file" \
    --set tokenService.enabled=true \
    --set tokenService.githubAppSecretName=apps-secret \
    --set 'tokenService.connections[0].name=pilot' \
    --set-string 'tokenService.connections[0].appId=123456' \
    --set-string 'tokenService.connections[0].installationId=78901234' \
    --set 'tokenService.connections[0].provider=github-app-pilot' \
    "$@"
}

TOKEN='.metadata.name == "agents-jukebox-token-service"'

# One env var of the token-service Deployment.
ts_env() {
  local file="$1" name="$2"
  yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.template.spec.containers[0].env[] | select(.name == \"$name\") | .value" "$file"
}

# 1. the default render is the pre-#389 object set: no token-service
#    Deployment and no GITHUB_APP_CONNECTIONS anywhere.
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
  if yq -N ea '.metadata.name' "$TMPD/default.yaml" | grep -q 'token-service'; then
    echo "FAIL: the default render contains an object named *token-service*" >&2
    fail=1
  else
    echo "ok: the default render has no object named *token-service*"
  fi
  if grep -q 'GITHUB_APP_CONNECTIONS' "$TMPD/default.yaml"; then
    echo "FAIL: the default render names GITHUB_APP_CONNECTIONS" >&2
    fail=1
  else
    echo "ok: the default render names no GITHUB_APP_CONNECTIONS"
  fi
fi

# 2. enabling it adds exactly one Deployment (the console's one unchanged),
#    the entrypoint/security/singleton shape, and no Service or Route.
if ! render_on "$TMPD/on.yaml"; then
  echo "FAIL: helm template failed with tokenService.enabled=true" >&2
  fail=1
else
  got=$(yq -N ea 'select(.kind == "Deployment") | .metadata.name' "$TMPD/on.yaml" | grep -c .)
  if [ "$got" = "2" ]; then
    echo "ok: the enabled render has 2 Deployments (console + token service)"
  else
    echo "FAIL: enabled Deployment count=$got (want 2)" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "Deployment") | .metadata.name' "$TMPD/on.yaml" | grep -c 'token-service')
  if [ "$got" = "1" ]; then
    echo "ok: exactly one Deployment is named <release>-token-service"
  else
    echo "FAIL: token-service Deployment count=$got (want 1)" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "Service") | .metadata.name' "$TMPD/on.yaml" | grep -c .)
  if [ "$got" = "2" ]; then
    echo "ok: the token service adds no Service"
  else
    echo "FAIL: enabled Service count=$got (want 2)" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "Route") | .metadata.name' "$TMPD/on.yaml" | grep -c .)
  if [ "$got" = "1" ]; then
    echo "ok: the token service adds no Route"
  else
    echo "FAIL: enabled Route count=$got (want 1)" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.template.spec.containers[0].command[-1]" "$TMPD/on.yaml")
  if [ "$got" = "apps/backend/dist/token-service.js" ]; then
    echo "ok: the command runs the token-service entrypoint"
  else
    echo "FAIL: command tail=$got (want apps/backend/dist/token-service.js)" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.template.spec.automountServiceAccountToken" "$TMPD/on.yaml")
  if [ "$got" = "false" ]; then
    echo "ok: automountServiceAccountToken is false"
  else
    echo "FAIL: automountServiceAccountToken=$got (want false)" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.template.spec.containers[0].securityContext.readOnlyRootFilesystem" "$TMPD/on.yaml")
  if [ "$got" = "true" ]; then
    echo "ok: readOnlyRootFilesystem is true"
  else
    echo "FAIL: readOnlyRootFilesystem=$got (want true)" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.replicas" "$TMPD/on.yaml")
  if [ "$got" = "1" ]; then
    echo "ok: replicas is 1 (singleton)"
  else
    echo "FAIL: replicas=$got (want 1)" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.strategy.type" "$TMPD/on.yaml")
  if [ "$got" = "Recreate" ]; then
    echo "ok: strategy.type is Recreate"
  else
    echo "FAIL: strategy.type=$got (want Recreate)" >&2
    fail=1
  fi
fi

# 3. the env: GITHUB_APP_CONNECTIONS parses to the exact connection list
#    (keyFile defaults included) and every documented key is present with
#    paths/ids/names only.
if ! render_on "$TMPD/env.yaml" \
  --set console.openshell.gatewayUrl=https://gateway.example.invalid:8443 \
  --set 'tokenService.connections[1].name=implementers' \
  --set-string 'tokenService.connections[1].appId=987654' \
  --set-string 'tokenService.connections[1].installationId=11223344' \
  --set 'tokenService.connections[1].provider=github-app-implementers' \
  --set 'tokenService.connections[1].keyFile=implementers-key.pem' \
  --set 'tokenService.connections[1].credentialKeys={GIT_TOKEN,GH_TOKEN}'; then
  echo "FAIL: helm template failed with two connections" >&2
  fail=1
else
  got=$(ts_env "$TMPD/env.yaml" GITHUB_APP_CONNECTIONS | jq -c '[.[] | {name,appId,installationId,provider,keyFile,credentialKeys:(.credentialKeys // ["GIT_TOKEN"])}]')
  want=$(jq -cn '[
    {name:"pilot",appId:"123456",installationId:"78901234",provider:"github-app-pilot",keyFile:"pilot.pem",credentialKeys:["GIT_TOKEN"]},
    {name:"implementers",appId:"987654",installationId:"11223344",provider:"github-app-implementers",keyFile:"implementers-key.pem",credentialKeys:["GIT_TOKEN","GH_TOKEN"]}
  ]')
  if [ "$got" = "$want" ]; then
    echo "ok: GITHUB_APP_CONNECTIONS carries the exact connection list with keyFile defaults"
  else
    echo "FAIL: GITHUB_APP_CONNECTIONS=$got (want $want)" >&2
    fail=1
  fi

  check_env() {
    local name="$1" want="$2"
    local got
    got=$(ts_env "$TMPD/env.yaml" "$name")
    if [ "$got" = "$want" ]; then
      echo "ok: $name=$want"
    else
      echo "FAIL: $name=$got (want $want)" >&2
      fail=1
    fi
  }
  check_env GITHUB_APP_KEY_DIR "/etc/agents-jukebox-github-apps"
  check_env GITHUB_API_BASE_URL "https://api.github.com"
  check_env TOKEN_SERVICE_PROVIDER_PROFILE "github-https"
  check_env TOKEN_SERVICE_POLL_MS "60000"
  check_env TOKEN_SERVICE_RENEW_BEFORE_MS "1200000"
  check_env TOKEN_SERVICE_MINT_TIMEOUT_MS "10000"
  check_env OPENSHELL_GATEWAY "https://gateway.example.invalid:8443"
  check_env OPENSHELL_WORKSPACE "default"
  check_env OPENSHELL_CLIENT_CERT "/etc/openshell-client/tls.crt"
  check_env OPENSHELL_CLIENT_KEY "/etc/openshell-client/tls.key"
  check_env GATEWAY_RPC_TIMEOUT_MS "15000"
  check_env GATEWAY_RPC_CREATE_TIMEOUT_MS "30000"

  # No env value carries file CONTENT (the Secret is mount-only).
  got=$(ts_env "$TMPD/env.yaml" GITHUB_APP_CONNECTIONS; yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.template.spec.containers[0].env[].value" "$TMPD/env.yaml")
  if printf '%s' "$got" | grep -q 'PRIVATE KEY'; then
    echo "FAIL: a token-service env value contains key material" >&2
    fail=1
  else
    echo "ok: no token-service env value contains key material"
  fi
fi

# 4. volumes: the github-apps Secret is exactly the configured keyFiles,
#    mounted read-only at keyDir with defaultMode 0400; openshell-client is
#    always there; openshell-oidc only with the console's oidc Secret.
if [ -f "$TMPD/env.yaml" ]; then
  got=$(yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.template.spec.volumes[] | select(.name == \"github-apps\") | .secret.secretName" "$TMPD/env.yaml")
  if [ "$got" = "apps-secret" ]; then
    echo "ok: github-apps mounts the configured Secret name"
  else
    echo "FAIL: github-apps secretName=$got (want apps-secret)" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.template.spec.volumes[] | select(.name == \"github-apps\") | .secret.items | map(.key) | sort | join(\",\")" "$TMPD/env.yaml")
  if [ "$got" = "implementers-key.pem,pilot.pem" ]; then
    echo "ok: github-apps items are exactly the configured keyFiles"
  else
    echo "FAIL: github-apps items=$got" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.template.spec.volumes[] | select(.name == \"github-apps\") | .secret.defaultMode" "$TMPD/env.yaml")
  if [ "$got" = "0400" ] || [ "$got" = "256" ]; then
    echo "ok: github-apps defaultMode is 0400"
  else
    echo "FAIL: github-apps defaultMode=$got (want 0400)" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.template.spec.containers[0].volumeMounts[] | select(.name == \"github-apps\") | \"\(.mountPath)|readOnly=\(.readOnly)\"" "$TMPD/env.yaml")
  if [ "$got" = "/etc/agents-jukebox-github-apps|readOnly=true" ]; then
    echo "ok: github-apps is mounted read-only at keyDir"
  else
    echo "FAIL: github-apps mount=$got" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.template.spec.volumes[] | select(.name == \"openshell-client\") | .secret.secretName" "$TMPD/env.yaml")
  if [ "$got" = "openshell-client-tls" ]; then
    echo "ok: openshell-client mounts the chart's TLS Secret"
  else
    echo "FAIL: openshell-client secretName=$got" >&2
    fail=1
  fi
  if yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.template.spec.volumes[] | select(.name == \"openshell-oidc\")" "$TMPD/env.yaml" | grep -q .; then
    echo "FAIL: openshell-oidc is mounted without console.openshell.oidc.secretName" >&2
    fail=1
  else
    echo "ok: no openshell-oidc volume without the OIDC Secret"
  fi
fi

if ! render_on "$TMPD/oidc.yaml" --set console.openshell.oidc.secretName=oidc-secret; then
  echo "FAIL: helm template failed with the OIDC Secret set" >&2
  fail=1
else
  got=$(yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.template.spec.volumes[] | select(.name == \"openshell-oidc\") | .secret.secretName" "$TMPD/oidc.yaml")
  if [ "$got" = "oidc-secret" ]; then
    echo "ok: openshell-oidc mounts the console's OIDC Secret when configured"
  else
    echo "FAIL: openshell-oidc secretName=$got (want oidc-secret)" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.template.spec.containers[0].volumeMounts[] | select(.name == \"openshell-oidc\") | .mountPath" "$TMPD/oidc.yaml")
  if [ "$got" = "/etc/openshell-oidc" ]; then
    echo "ok: openshell-oidc mounts at the console's mountPath"
  else
    echo "FAIL: openshell-oidc mountPath=$got" >&2
    fail=1
  fi
fi

# 5. render guards fail loud and name the offending key.
status=0
out=$(render_on "$TMPD/no-secret.yaml" --set tokenService.githubAppSecretName= 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$out" | grep -q 'tokenService\.githubAppSecretName'; then
  echo "ok: enabled without githubAppSecretName fails naming the key"
else
  echo "FAIL: the missing-Secret guard did not fail loudly ($out)" >&2
  fail=1
fi

status=0
out=$(render_to "$TMPD/no-connections.yaml" --set tokenService.enabled=true --set tokenService.githubAppSecretName=apps-secret 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$out" | grep -q 'tokenService\.connections'; then
  echo "ok: enabled with no connections fails naming the key"
else
  echo "FAIL: the empty-connections guard did not fail loudly ($out)" >&2
  fail=1
fi

status=0
out=$(render_to "$TMPD/no-provider.yaml" --set tokenService.enabled=true --set tokenService.githubAppSecretName=apps-secret \
  --set 'tokenService.connections[0].name=pilot' \
  --set-string 'tokenService.connections[0].appId=1' \
  --set-string 'tokenService.connections[0].installationId=2' 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$out" | grep -q 'connections[/.]0' && printf '%s' "$out" | grep -q 'provider'; then
  echo "ok: a connection missing provider fails naming the key"
else
  echo "FAIL: the missing-provider guard did not fail loudly ($out)" >&2
  fail=1
fi

status=0
out=$(render_on "$TMPD/dup-name.yaml" --set 'tokenService.connections[1].name=pilot' \
  --set-string 'tokenService.connections[1].appId=9' \
  --set-string 'tokenService.connections[1].installationId=8' \
  --set 'tokenService.connections[1].provider=github-app-second' 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$out" | grep -q 'tokenService\.connections\[1\]\.name'; then
  echo "ok: a duplicate connection name fails naming the key"
else
  echo "FAIL: the duplicate-name guard did not fail loudly ($out)" >&2
  fail=1
fi

status=0
out=$(render_on "$TMPD/http-api.yaml" --set tokenService.apiBaseUrl=http://api.github.com 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$out" | grep -q 'tokenService[/.]apiBaseUrl'; then
  echo "ok: a non-https apiBaseUrl fails naming the key"
else
  echo "FAIL: the non-https apiBaseUrl guard did not fail loudly ($out)" >&2
  fail=1
fi

# A GHES path stays accepted (the schema must not over-tighten past the
# loader, which preserves `/api/v3`).
if render_on "$TMPD/ghes-api.yaml" --set tokenService.apiBaseUrl=https://ghe.example/api/v3; then
  echo "ok: a GHES apiBaseUrl path renders"
else
  echo "FAIL: a GHES apiBaseUrl path was rejected" >&2
  fail=1
fi

# 6. the schema rejects the documented boot bounds, naming the key.
for pair in 'tokenService.renewBeforeMs=3600000' 'tokenService.port=8090s' 'tokenService.pollMs=500' \
  'tokenService.apiBaseUrl=https://api.github.com?x=1' 'tokenService.apiBaseUrl=https://api.github.com#x'; do
  status=0
  out=$(render_on "$TMPD/schema.yaml" --set "$pair" 2>&1) || status=$?
  key=${pair%%=*}
  key_path=${key//./[/.]}
  if [ "$status" -ne 0 ] && printf '%s' "$out" | grep -q "$key_path"; then
    echo "ok: $pair is rejected by the schema"
  else
    echo "FAIL: $pair was not rejected by the schema ($out)" >&2
    fail=1
  fi
done

# 7. no OIDC Secret = mTLS only: even with issuer/clientId set, no OIDC_*
#    env and no openshell-oidc volume (matching the console).
if ! render_on "$TMPD/mtls.yaml" --set console.openshell.oidc.secretName= --set console.openshell.oidc.issuer=https://idp.example/realms/x; then
  echo "FAIL: helm template failed for the mTLS-only shape" >&2
  fail=1
else
  got=$(yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.template.spec.containers[0].env[].name" "$TMPD/mtls.yaml" | grep -c '^OIDC_' || true)
  if [ "$got" = "0" ]; then
    echo "ok: no OIDC_* env without the OIDC Secret"
  else
    echo "FAIL: OIDC_* env count=$got (want 0)" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and $TOKEN) | .spec.template.spec.volumes[] | select(.name == \"openshell-oidc\")" "$TMPD/mtls.yaml" | grep -c . || true)
  if [ "$got" = "0" ]; then
    echo "ok: no openshell-oidc volume without the OIDC Secret"
  else
    echo "FAIL: openshell-oidc volume count=$got (want 0)" >&2
    fail=1
  fi
fi

exit "$fail"
