#!/usr/bin/env bash
# lib/chart-console-next.test.sh — #522 (M36/S25) assertions for the OPT-IN
# console-next demo: the default render stays byte-identical (no object, no
# consoleNext string), enabled adds exactly one Deployment, one Service and
# one same-host /next Route, the console Route stays hostless/pathless, the
# extraThemes ConfigMap is an optional read-only mount, every fail-loud guard
# fires with its named message, the schema rejects a non-digest pin and a
# `latest` tag, and the /next Route mirrors the console Route's HAProxy
# timeout while the console-next pod template carries no random rollout.
# Needs helm + yq + jq (present on the CI runners and the dev-install
# operator image). Standalone, not sourced by install.sh — run by hand or
# from CI:
#
#   infra/dev-install/lib/chart-console-next.test.sh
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
# one.
render_to() {
  local file="$1"
  shift
  helm template agents-jukebox "$CHART" --set console.image.tag=test "$@" >"$file"
}

DIGEST='sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
HOST='agents-jukebox-aj-dev.apps.example.test'
NAME='agents-jukebox-console-next'
ENABLE=(--set consoleNext.enabled=true --set consoleNext.image.tag=t --set "consoleNext.image.digest=$DIGEST" --set "consoleNext.host=$HOST")

# Normalise the one random value (the deploy-rollout annotation) so two
# renders compare byte for byte.
normalise() {
  sed -E 's/(agents-jukebox\.io\/deploy-rollout: ")[^"]*"/\1RANDOM"/' "$1"
}

kind_count() {
  yq -N ea "select(.kind == \"$2\")" "$1" | grep -c '^kind:'
}

# 1. the default render is the pre-#522 object set: 12 documents, 1 of each
#    kind, no console-next object and no consoleNext string.
if ! render_to "$TMPD/default.yaml"; then
  echo "FAIL: helm template failed with the default values" >&2
  fail=1
else
  docs=$(grep -c '^---' "$TMPD/default.yaml" || true)
  if [ "$docs" = "12" ]; then
    echo "ok: the default render has 12 documents"
  else
    echo "FAIL: default document count=$docs (want 12)" >&2
    fail=1
  fi
  default_kinds=(Deployment:1 StatefulSet:1 Service:2 Route:1)
  for pair in "${default_kinds[@]}"; do
    kind="${pair%%:*}"
    want="${pair##*:}"
    got=$(kind_count "$TMPD/default.yaml" "$kind")
    if [ "$got" = "$want" ]; then
      echo "ok: the default render has $want $kind"
    else
      echo "FAIL: default $kind count=$got (want $want)" >&2
      fail=1
    fi
  done
  if yq -N ea '.metadata.name' "$TMPD/default.yaml" | grep -q 'console-next'; then
    echo "FAIL: the default render contains a console-next object" >&2
    fail=1
  else
    echo "ok: the default render has no console-next object"
  fi
  if grep -q 'consoleNext' "$TMPD/default.yaml"; then
    echo "FAIL: the default render mentions consoleNext" >&2
    fail=1
  else
    echo "ok: the default render carries no consoleNext material"
  fi
fi

# 2. explicit enabled=false is byte-identical to the default (modulo the
#    random rollout annotation).
render_to "$TMPD/off.yaml" --set consoleNext.enabled=false
if diff -q <(normalise "$TMPD/default.yaml") <(normalise "$TMPD/off.yaml") >/dev/null; then
  echo "ok: consoleNext.enabled=false renders identically to the default"
else
  echo "FAIL: consoleNext.enabled=false differs from the default render" >&2
  diff <(normalise "$TMPD/default.yaml") <(normalise "$TMPD/off.yaml") >&2 || true
  fail=1
fi

# 3. enabled: 15 documents, +1 Deployment (image, probes, read-only root, no
#    SA token, /tmp emptyDir), +1 Service (8080/http), +1 Route (host, path,
#    edge TLS, HSTS, to the console-next Service); the console Route is
#    untouched.
render_to "$TMPD/on.yaml" "${ENABLE[@]}"
docs=$(grep -c '^---' "$TMPD/on.yaml" || true)
if [ "$docs" = "15" ]; then
  echo "ok: enabled, the render has 15 documents"
else
  echo "FAIL: enabled document count=$docs (want 15)" >&2
  fail=1
fi
enabled_kinds=(Deployment:2 Service:3 Route:2)
for pair in "${enabled_kinds[@]}"; do
  kind="${pair%%:*}"
  want="${pair##*:}"
  got=$(kind_count "$TMPD/on.yaml" "$kind")
  if [ "$got" = "$want" ]; then
    echo "ok: enabled, the render has $want $kind"
  else
    echo "FAIL: enabled $kind count=$got (want $want)" >&2
    fail=1
  fi
done

dep="$(yq -N ea "select(.kind == \"Deployment\" and .metadata.name == \"$NAME\")" "$TMPD/on.yaml")"
check() {
  local label="$1" got="$2" want="$3"
  if [ "$got" = "$want" ]; then
    echo "ok: $label"
  else
    echo "FAIL: $label=$got (want $want)" >&2
    fail=1
  fi
}
check "the console-next Deployment image is digest-pinned" \
  "$(printf '%s' "$dep" | yq ea '.spec.template.spec.containers[0].image')" \
  "quay.io/rh-aiservices-bu/agents-jukebox-console-next:t@$DIGEST"
check "the console-next container listens on 8080" \
  "$(printf '%s' "$dep" | yq ea '.spec.template.spec.containers[0].ports[0].containerPort')" '8080'
check "the readiness probe is /next/healthz" \
  "$(printf '%s' "$dep" | yq ea '.spec.template.spec.containers[0].readinessProbe.httpGet.path')" '/next/healthz'
check "the liveness probe is /next/healthz" \
  "$(printf '%s' "$dep" | yq ea '.spec.template.spec.containers[0].livenessProbe.httpGet.path')" '/next/healthz'
check "the root filesystem is read-only" \
  "$(printf '%s' "$dep" | yq ea '.spec.template.spec.containers[0].securityContext.readOnlyRootFilesystem')" 'true'
check "the ServiceAccount token is not automounted" \
  "$(printf '%s' "$dep" | yq ea '.spec.template.spec.automountServiceAccountToken')" 'false'
check "there is a /tmp emptyDir" \
  "$(printf '%s' "$dep" | yq ea '.spec.template.spec.volumes[] | select(.name == "nginx-tmp") | .emptyDir != null')" 'true'

svc="$(yq -N ea "select(.kind == \"Service\" and .metadata.name == \"$NAME\")" "$TMPD/on.yaml")"
check "the console-next Service is 8080/http" \
  "$(printf '%s' "$svc" | yq ea '.spec.ports[0] | "\(.port)/\(.name)"')" '8080/http'

route="$(yq -N ea "select(.kind == \"Route\" and .metadata.name == \"$NAME\")" "$TMPD/on.yaml")"
check "the console-next Route host is consoleNext.host" \
  "$(printf '%s' "$route" | yq ea '.spec.host')" "$HOST"
check "the console-next Route path is /next" \
  "$(printf '%s' "$route" | yq ea '.spec.path')" '/next'
check "the console-next Route terminates TLS at the edge" \
  "$(printf '%s' "$route" | yq ea '.spec.tls.termination')" 'edge'
check "the console-next Route carries HSTS" \
  "$(printf '%s' "$route" | yq ea '.metadata.annotations["haproxy.router.openshift.io/hsts_header"]')" 'max-age=31536000'
check "the console-next Route targets the console-next Service" \
  "$(printf '%s' "$route" | yq ea '.spec.to.name')" "$NAME"

console_route="$(yq -N ea 'select(.kind == "Route" and .metadata.name == "agents-jukebox")' "$TMPD/on.yaml")"
check "the console Route still has no host" \
  "$(printf '%s' "$console_route" | yq ea '.spec.host == null')" 'true'
check "the console Route still has no path" \
  "$(printf '%s' "$console_route" | yq ea '.spec.path == null')" 'true'

# The per-Route HAProxy annotation wins per Route: /next must pin the same
# server timeout as the console Route or it drops to the router default.
console_timeout="$(printf '%s' "$console_route" | yq ea '.metadata.annotations["haproxy.router.openshift.io/timeout"]')"
check "the console Route pins a server timeout" "$console_timeout" '130s'
check "the console-next Route mirrors the console Route timeout" \
  "$(printf '%s' "$route" | yq ea '.metadata.annotations["haproxy.router.openshift.io/timeout"]')" \
  "$console_timeout"

# The console-next image is digest-pinned, so a digest change moves the pod
# template by itself: two renders of the same values must be identical or a
# values-only upgrade would restart the static pod for nothing.
check "the console-next pod template carries no random rollout annotation" \
  "$(printf '%s' "$dep" | yq ea '.spec.template.metadata.annotations["agents-jukebox.io/deploy-rollout"] == null')" 'true'
render_to "$TMPD/on2.yaml" "${ENABLE[@]}"
if diff -q <(normalise "$TMPD/on.yaml") <(normalise "$TMPD/on2.yaml") >/dev/null; then
  echo "ok: two enabled renders are byte-identical modulo the console rollout annotation"
else
  echo "FAIL: two enabled renders differ — a values-only upgrade would restart the console-next pod" >&2
  fail=1
fi

# 4. extraThemes adds exactly one ConfigMap volume, optional and read-only;
#    without it there is none.
check "without extraThemes there is no extra-themes volume" \
  "$(printf '%s' "$dep" | yq ea '[.spec.template.spec.volumes[] | select(.name == "extra-themes")] | length')" '0'
render_to "$TMPD/themes.yaml" "${ENABLE[@]}" --set consoleNext.extraThemes=my-themes
dep_themes="$(yq -N ea "select(.kind == \"Deployment\" and .metadata.name == \"$NAME\")" "$TMPD/themes.yaml")"
check "extraThemes adds one extra-themes volume" \
  "$(printf '%s' "$dep_themes" | yq ea '[.spec.template.spec.volumes[] | select(.name == "extra-themes")] | length')" '1'
check "the extra-themes ConfigMap is optional" \
  "$(printf '%s' "$dep_themes" | yq ea '.spec.template.spec.volumes[] | select(.name == "extra-themes") | .configMap.optional')" 'true'
check "the extra-themes ConfigMap name is the value" \
  "$(printf '%s' "$dep_themes" | yq ea '.spec.template.spec.volumes[] | select(.name == "extra-themes") | .configMap.name')" 'my-themes'
# The mount must sit where nginx serves it: the container's root directive
# plus the app's /next/ base (the Containerfile copies dist to html/next), so
# the loader's themes/extra/index.json request lands inside this directory.
nginx_root=$(sed -nE 's/^[[:space:]]*root[[:space:]]+([^;]+);.*/\1/p' "$ROOT/apps/console-next/nginx.conf")
if [ -z "$nginx_root" ]; then
  echo "FAIL: no nginx root directive found in apps/console-next/nginx.conf" >&2
  fail=1
fi
check "the extra-themes mount is the nginx-served themes/extra directory" \
  "$(printf '%s' "$dep_themes" | yq ea '.spec.template.spec.containers[0].volumeMounts[] | select(.name == "extra-themes") | .mountPath')" \
  "$nginx_root/next/themes/extra"
check "the extra-themes mount is read-only" \
  "$(printf '%s' "$dep_themes" | yq ea '.spec.template.spec.containers[0].volumeMounts[] | select(.name == "extra-themes") | .readOnly')" \
  'true'

# 5. the fail-loud guards.
expect_fail() {
  local label="$1" message="$2"
  shift 2
  if helm template agents-jukebox "$CHART" --set console.image.tag=test "$@" >"$TMPD/err.txt" 2>&1; then
    echo "FAIL: $label rendered instead of failing" >&2
    fail=1
    return
  fi
  if grep -q "$message" "$TMPD/err.txt"; then
    echo "ok: $label fails with the named message"
  else
    echo "FAIL: $label failed without '$message' (got: $(head -c 300 "$TMPD/err.txt"))" >&2
    fail=1
  fi
}

expect_fail "a missing host" 'consoleNext.host is required' \
  --set consoleNext.enabled=true --set consoleNext.image.tag=t --set "consoleNext.image.digest=$DIGEST"
expect_fail "a URL host" 'consoleNext.host must be a bare Route host' \
  --set consoleNext.enabled=true --set consoleNext.image.tag=t --set "consoleNext.image.digest=$DIGEST" \
  --set 'consoleNext.host=https://agents-jukebox-aj-dev.apps.example.test/next'
expect_fail "route.enabled=false with consoleNext.enabled=true" 'consoleNext.enabled needs route.enabled' \
  "${ENABLE[@]}" --set route.enabled=false
expect_fail "a missing digest" 'consoleNext.image.digest is required' \
  --set consoleNext.enabled=true --set consoleNext.image.tag=t --set "consoleNext.host=$HOST"
expect_fail "a missing tag" 'consoleNext.image.tag is required' \
  --set consoleNext.enabled=true --set "consoleNext.image.digest=$DIGEST" --set "consoleNext.host=$HOST"

# 6. the schema rejects a non-digest pin and a real digest passes.
if helm template agents-jukebox "$CHART" --set console.image.tag=test \
  --set consoleNext.enabled=true --set consoleNext.image.tag=t \
  --set consoleNext.image.digest=notadigest --set "consoleNext.host=$HOST" >"$TMPD/schema.txt" 2>&1; then
  echo "FAIL: a non-digest consoleNext.image.digest passed the schema" >&2
  fail=1
elif grep -q 'does not match pattern' "$TMPD/schema.txt"; then
  echo "ok: a non-digest consoleNext.image.digest fails the schema pattern"
else
  echo "FAIL: a non-digest digest failed without the pattern message (got: $(head -c 300 "$TMPD/schema.txt"))" >&2
  fail=1
fi
if helm template agents-jukebox "$CHART" --set console.image.tag=test \
  --set consoleNext.enabled=true --set consoleNext.image.tag=latest \
  --set "consoleNext.image.digest=$DIGEST" --set "consoleNext.host=$HOST" >"$TMPD/schema-latest.txt" 2>&1; then
  echo "FAIL: consoleNext.image.tag=latest passed the schema" >&2
  fail=1
elif grep -q 'consoleNext.image.tag' "$TMPD/schema-latest.txt"; then
  echo "ok: consoleNext.image.tag=latest fails the schema"
else
  echo "FAIL: latest failed without naming the tag (got: $(head -c 300 "$TMPD/schema-latest.txt"))" >&2
  fail=1
fi
if render_to "$TMPD/schema-ok.yaml" "${ENABLE[@]}"; then
  echo "ok: a real sha256 digest passes the schema"
else
  echo "FAIL: a real sha256 digest failed the schema" >&2
  fail=1
fi

# 7. helm lint is clean with the demo on and off.
if helm lint "$CHART" --set console.image.tag=test >"$TMPD/lint-off.txt" 2>&1; then
  echo "ok: helm lint (demo off)"
else
  echo "FAIL: helm lint (demo off): $(head -c 300 "$TMPD/lint-off.txt")" >&2
  fail=1
fi
if helm lint "$CHART" --set console.image.tag=test "${ENABLE[@]}" >"$TMPD/lint-on.txt" 2>&1; then
  echo "ok: helm lint (demo on)"
else
  echo "FAIL: helm lint (demo on): $(head -c 300 "$TMPD/lint-on.txt")" >&2
  fail=1
fi

if [ "$fail" -ne 0 ]; then
  echo "chart-console-next: FAILED" >&2
  exit 1
fi
echo "chart-console-next: all checks passed"
