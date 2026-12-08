#!/usr/bin/env bash
# lib/chart-prepull.test.sh — #509 (M37) assertions for the OPT-IN catalog-pin
# pre-pull DaemonSet. The default render stays byte-identical (no DaemonSet,
# even when `prepull.images` is set); enabling it adds exactly one DaemonSet
# `<release>-prepull` whose initContainers pull EVERY listed pin
# (`imagePullPolicy: IfNotPresent`, a no-op command) and whose hold container
# keeps the pod Running on the first pin, so no image beyond the pins is
# introduced. The pod is unprivileged and node-wide: no volumes, no host
# namespaces, no ServiceAccount token, restricted-v2 securityContext, and an
# `operator: Exists` toleration for a single-node control-plane cluster. The
# render fails loud on an empty list and on an unpinned ref. The six-pin leg
# extracts the CURRENT shipped pins from `DEFAULT_HARNESS_CATALOG`, so the
# assertion is literally "every catalog pin renders".
# Needs helm + yq (present on the CI runners and the dev-install operator
# image). Standalone, not sourced by install.sh — run by hand or from CI:
#
#   infra/dev-install/lib/chart-prepull.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd -- "$SCRIPT_DIR/../../.." && pwd)
CHART="$ROOT/infra/helm/agents-jukebox"
CONFIG="$ROOT/apps/backend/src/config.ts"
TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
fail=0

for tool in helm yq; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "FAIL: $tool not found on PATH" >&2
    exit 1
  }
done

# console.image.tag has no default and is `required`, so every render names one.
render() {
  helm template agents-jukebox "$CHART" --set console.image.tag=test "$@"
}

# write_values <file> <enabled> <pin>... — the prepull block as values.
write_values() {
  local file=$1 enabled=$2
  shift 2
  {
    echo 'prepull:'
    echo "  enabled: $enabled"
    echo '  images:'
    for pin in "$@"; do
      printf '    - %s\n' "$pin"
    done
  } >"$file"
}

# The six shipped pins, read from the one source of truth. If the catalog
# grows, the leg grows with it — this test must never carry its own copy.
mapfile -t PINS < <(grep -oE "quay\.io/rh-aiservices-bu/agents-jukebox-images/[^']+" "$CONFIG")
if [ "${#PINS[@]}" -lt 1 ]; then
  echo "FAIL: no catalog pins found in $CONFIG" >&2
  exit 1
fi
echo "ok: read ${#PINS[@]} catalog pins from DEFAULT_HARNESS_CATALOG"

# Every document's kind, one per line; used for the object-set assertions.
kinds() {
  yq -N ea '.kind' "$1"
}

# One field of the single DaemonSet in the render named by DS_FILE; extra
# arguments are yq flags (e.g. `-o=json`).
DS_FILE=''
ds() {
  local expr=$1
  shift
  yq -N ea "select(.kind == \"DaemonSet\") | $expr" "$@" "$DS_FILE"
}

# 1. the default render emits no DaemonSet at all.
if ! render >"$TMPD/default.yaml"; then
  echo "FAIL: helm template failed with the default values" >&2
  fail=1
else
  got=$(yq -N ea 'select(.kind == "DaemonSet") | .metadata.name' "$TMPD/default.yaml" | grep -c .)
  if [ "$got" = "0" ]; then
    echo "ok: the default render emits no DaemonSet"
  else
    echo "FAIL: the default render emits $got DaemonSet(s)" >&2
    fail=1
  fi
fi

# 1b. `prepull.images` set while disabled still emits nothing: opt-in means
#     enabled=false wins.
write_values "$TMPD/disabled.yaml" false "${PINS[@]}"
if ! render -f "$TMPD/disabled.yaml" >"$TMPD/disabled-render.yaml"; then
  echo "FAIL: helm template failed with prepull disabled and images set" >&2
  fail=1
else
  got=$(yq -N ea 'select(.kind == "DaemonSet") | .metadata.name' "$TMPD/disabled-render.yaml" | grep -c .)
  if [ "$got" = "0" ]; then
    echo "ok: prepull.images with enabled=false emits no DaemonSet"
  else
    echo "FAIL: enabled=false still emitted a DaemonSet" >&2
    fail=1
  fi
fi

# 2. enabling it adds exactly one object — the named DaemonSet — and nothing
#    else in the render changes.
write_values "$TMPD/six.yaml" true "${PINS[@]}"
if ! render -f "$TMPD/six.yaml" >"$TMPD/six-render.yaml"; then
  echo "FAIL: helm template failed with the ${#PINS[@]}-pin prepull values" >&2
  fail=1
else
  default_docs=$(kinds "$TMPD/default.yaml" | grep -c .)
  on_docs=$(kinds "$TMPD/six-render.yaml" | grep -c .)
  if [ "$on_docs" = "$((default_docs + 1))" ]; then
    echo "ok: enabling prepull adds exactly 1 object ($default_docs -> $on_docs)"
  else
    echo "FAIL: enabling prepull changed the object count by $((on_docs - default_docs)), want 1" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "DaemonSet") | .metadata.name' "$TMPD/six-render.yaml")
  if [ "$got" = "agents-jukebox-prepull" ]; then
    echo "ok: the DaemonSet is named <release>-prepull"
  else
    echo "FAIL: the DaemonSet is named '$got', want agents-jukebox-prepull" >&2
    fail=1
  fi
fi

DS_FILE="$TMPD/six-render.yaml"

# 3. every catalog pin is an initContainer, in values order; the hold
#    container is the first pin; every pull policy is IfNotPresent (a pull
#    policy of Always would defeat the cache).
if [ -f "$TMPD/six-render.yaml" ]; then
  if diff <(printf '%s\n' "${PINS[@]}") <(ds '.spec.template.spec.initContainers[].image') >"$TMPD/pins.diff"; then
    echo "ok: the DaemonSet lists every catalog pin in order (${#PINS[@]})"
  else
    echo "FAIL: the DaemonSet's pins differ from DEFAULT_HARNESS_CATALOG:" >&2
    cat "$TMPD/pins.diff" >&2
    fail=1
  fi
  got=$(ds '.spec.template.spec.containers[0].image')
  if [ "$got" = "${PINS[0]}" ]; then
    echo "ok: the hold container runs the first pin"
  else
    echo "FAIL: the hold container image is '$got', want ${PINS[0]}" >&2
    fail=1
  fi
  got=$(ds '[.spec.template.spec.initContainers[].imagePullPolicy, .spec.template.spec.containers[].imagePullPolicy] | unique | join(",")')
  if [ "$got" = "IfNotPresent" ]; then
    echo "ok: every container pulls IfNotPresent"
  else
    echo "FAIL: pull policies are '$got', want IfNotPresent everywhere" >&2
    fail=1
  fi
fi

# 4. exactly the pins in values: a two-pin list renders two pins, not six.
write_values "$TMPD/two.yaml" true "${PINS[0]}" "${PINS[1]}"
if ! render -f "$TMPD/two.yaml" >"$TMPD/two-render.yaml"; then
  echo "FAIL: helm template failed with a two-pin prepull values" >&2
  fail=1
else
  DS_FILE="$TMPD/two-render.yaml"
  if diff <(printf '%s\n' "${PINS[0]}" "${PINS[1]}") <(ds '.spec.template.spec.initContainers[].image') >"$TMPD/two.diff"; then
    echo "ok: the DaemonSet lists exactly the two pins from values"
  else
    echo "FAIL: the two-pin render's pins differ from the values:" >&2
    cat "$TMPD/two.diff" >&2
    fail=1
  fi
  got=$(ds '.spec.template.spec.initContainers | length // 0')
  if [ "$got" = "2" ]; then
    echo "ok: a two-pin list renders two initContainers"
  else
    echo "FAIL: a two-pin list rendered '$got' initContainers" >&2
    fail=1
  fi
fi

# 5. a one-pin list is valid: the pin is the (single) initContainer and the
#    hold container runs it, so the image is pulled once and the pod holds.
write_values "$TMPD/one.yaml" true "${PINS[0]}"
if ! render -f "$TMPD/one.yaml" >"$TMPD/one-render.yaml"; then
  echo "FAIL: helm template failed with a one-pin prepull values" >&2
  fail=1
else
  DS_FILE="$TMPD/one-render.yaml"
  got=$(ds '.spec.template.spec.initContainers | length')
  if [ "$got" = "1" ]; then
    echo "ok: a one-pin list renders one initContainer"
  else
    echo "FAIL: a one-pin list rendered '$got' initContainers" >&2
    fail=1
  fi
  got=$(ds '.spec.template.spec.initContainers[0].image')
  if [ "$got" = "${PINS[0]}" ]; then
    echo "ok: the one-pin initContainer image is the pin"
  else
    echo "FAIL: the one-pin initContainer image is '$got'" >&2
    fail=1
  fi
  got=$(ds '.spec.template.spec.containers | length')
  if [ "$got" = "1" ]; then
    echo "ok: a one-pin list renders one hold container"
  else
    echo "FAIL: a one-pin list rendered '$got' containers" >&2
    fail=1
  fi
fi

# 6. the pod is unprivileged and node-wide: no volumes or host namespaces, no
#    ServiceAccount token, restricted-v2 securityContext on every container,
#    the all-taints toleration, no nodeSelector, and a selector that matches
#    the template labels.
DS_FILE="$TMPD/six-render.yaml"
if [ -f "$TMPD/six-render.yaml" ]; then
  got=$(ds '.spec.template.spec | has("volumes")')
  if [ "$got" = "false" ]; then
    echo "ok: the pod mounts no volumes"
  else
    echo "FAIL: the pod has volumes" >&2
    fail=1
  fi
  got=$(ds '[.spec.template.spec | has("hostNetwork"), (.spec.template.spec | has("hostPID")), (.spec.template.spec | has("hostIPC"))] | unique | join(",")')
  if [ "$got" = "false" ]; then
    echo "ok: the pod uses no host namespaces"
  else
    echo "FAIL: the pod sets a host namespace: $got" >&2
    fail=1
  fi
  got=$(ds '.spec.template.spec.automountServiceAccountToken')
  if [ "$got" = "false" ]; then
    echo "ok: the pod mounts no ServiceAccount token"
  else
    echo "FAIL: automountServiceAccountToken is '$got'" >&2
    fail=1
  fi
  got=$(ds '.spec.template.spec | has("nodeSelector")')
  if [ "$got" = "false" ]; then
    echo "ok: the pod has no nodeSelector (every node)"
  else
    echo "FAIL: the pod restricts itself with a nodeSelector" >&2
    fail=1
  fi
  got=$(ds '.spec.template.spec.tolerations[0] | "\(.operator)"')
  if [ "$got" = "Exists" ]; then
    echo "ok: the pod tolerates every node taint"
  else
    echo "FAIL: the pod's first toleration operator is '$got', want Exists" >&2
    fail=1
  fi
  got=$(ds '[.spec.template.spec.initContainers[].securityContext, .spec.template.spec.containers[].securityContext] | map(.allowPrivilegeEscalation) | unique | join(",")')
  if [ "$got" = "false" ]; then
    echo "ok: every container forbids privilege escalation"
  else
    echo "FAIL: allowPrivilegeEscalation values are '$got', want false everywhere" >&2
    fail=1
  fi
  got=$(ds '[.spec.template.spec.initContainers[].securityContext, .spec.template.spec.containers[].securityContext] | map(.capabilities.drop[]) | unique | join(",")')
  if [ "$got" = "ALL" ]; then
    echo "ok: every container drops ALL capabilities"
  else
    echo "FAIL: dropped capabilities are '$got', want ALL" >&2
    fail=1
  fi
  got=$(ds '[.spec.template.spec.initContainers[].securityContext, .spec.template.spec.containers[].securityContext] | map(has("privileged")) | unique | join(",")')
  if [ "$got" = "false" ]; then
    echo "ok: no container sets privileged"
  else
    echo "FAIL: a container sets privileged: $got" >&2
    fail=1
  fi
  sel=$(ds '.spec.selector.matchLabels | sort_keys(.)' -o=json)
  tpl=$(ds '.spec.template.metadata.labels | sort_keys(.)' -o=json)
  if [ "$sel" = "$tpl" ]; then
    echo "ok: the DaemonSet selector matches its template labels"
  else
    echo "FAIL: the selector and template labels diverge" >&2
    printf '%s\n' "$sel" "$tpl" >&2
    fail=1
  fi
  got=$(ds '.spec.template.metadata.labels."app.kubernetes.io/component"')
  if [ "$got" = "prepull" ]; then
    echo "ok: the pod carries the prepull component label"
  else
    echo "FAIL: the component label is '$got', want prepull" >&2
    fail=1
  fi
fi

# 7. enabled with an empty list fails the render and names the key: there is
#    nothing to pre-pull, so an empty DaemonSet must never ship.
status=0
out=$(render --set prepull.enabled=true 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$out" | grep -q 'prepull\.images'; then
  echo "ok: an empty prepull.images fails the render naming the key"
else
  echo "FAIL: enabled with an empty images list did not fail naming prepull.images (status $status):" >&2
  printf '%s\n' "$out" >&2
  fail=1
fi

# 8. an unpinned ref fails the render: the digest is the supply-chain
#    guarantee, so a tag-only pin must never be pulled by this DaemonSet.
write_values "$TMPD/unpinned.yaml" true 'quay.io/example/agents:1.0'
status=0
out=$(render -f "$TMPD/unpinned.yaml" 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$out" | grep -q 'prepull/images'; then
  echo "ok: a tag-only image fails the render naming prepull.images"
else
  echo "FAIL: an unpinned image rendered or failed without naming prepull.images (status $status):" >&2
  printf '%s\n' "$out" >&2
  fail=1
fi

# 9. the "<release>-prepull" name stays a legal DNS label at Helm's 53-char
#    release-name limit.
LONG_RELEASE=$(printf 'a%.0s' {1..53})
if ! helm template "$LONG_RELEASE" "$CHART" --set console.image.tag=test -f "$TMPD/six.yaml" >"$TMPD/long.yaml" 2>"$TMPD/long.err"; then
  echo "FAIL: helm template failed for a 53-char release name:" >&2
  cat "$TMPD/long.err" >&2
  fail=1
else
  got=$(yq -N ea 'select(.kind == "DaemonSet") | .metadata.name' "$TMPD/long.yaml")
  if [ "$got" = "${LONG_RELEASE}-prepull" ] && [ "${#got}" -le 63 ]; then
    echo "ok: a 53-char release name keeps the DaemonSet name legal (${#got} chars)"
  else
    echo "FAIL: the DaemonSet name '$got' is wrong or over 63 chars" >&2
    fail=1
  fi
fi

# 10. the enabled chart lints clean, so a template or values problem is a
#     lint failure and not only a render one.
if out=$(helm lint "$CHART" --set console.image.tag=test -f "$TMPD/six.yaml" 2>&1); then
  echo "ok: helm lint passes with prepull enabled"
else
  echo "FAIL: helm lint failed with prepull enabled:" >&2
  printf '%s\n' "$out" >&2
  fail=1
fi

exit "$fail"
