#!/usr/bin/env bash
# lib/chart-postgresql-networkpolicy.test.sh — #100 assertions for the
# PostgreSQL ingress NetworkPolicy: it renders by default, disappears when
# either gate is off, and selects exactly this release's PostgreSQL pods
# for ingress from exactly this release's console pod on 5432/TCP. Also
# pins the dev-install params plumbing (POSTGRESQL_NETWORK_POLICY_ENABLED):
# allowlisted, defaulted true, and a non-boolean dies loudly. Needs helm +
# yq (present on the CI runners and the dev-install operator image).
# Standalone, not sourced by install.sh — run by hand or from CI:
#
#   infra/dev-install/lib/chart-postgresql-networkpolicy.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# The params assertions below call load_params from the dev-install library.
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/common.sh"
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

# console.image.tag has no default and is `required`, so every render names
# one. Assertions read the renders back with yq.
render_to() {
  local file="$1"
  shift
  helm template agents-jukebox "$CHART" --set console.image.tag=test "$@" >"$file"
}

NP='select(.kind=="NetworkPolicy")'
CANON='to_entries | sort_by(.key) | map(.key + "=" + .value) | join("|")'
WANT_PG='app.kubernetes.io/component=postgresql|app.kubernetes.io/instance=agents-jukebox|app.kubernetes.io/name=agents-jukebox'
WANT_CONSOLE='app.kubernetes.io/component=console|app.kubernetes.io/instance=agents-jukebox|app.kubernetes.io/name=agents-jukebox'
# Subset check: the three selector keys, resolved against a pod template's
# labels. A renamed helper key or a pod template that dropped one shows up
# as MISSING instead of a silently unselectable policy.
# shellcheck disable=SC2016 # the yq expression is single-quoted on purpose
POD_LABELS='.spec.template.metadata.labels as $l | ["app.kubernetes.io/name","app.kubernetes.io/instance","app.kubernetes.io/component"] | map(. + "=" + ($l[.] // "MISSING")) | sort | join("|")'

# 1. the default render carries exactly one policy, named after the release.
if ! render_to "$TMPD/default.yaml"; then
  echo "FAIL: helm template failed with the default values" >&2
  fail=1
else
  got=$(yq -N ea "$NP | .metadata.name" "$TMPD/default.yaml")
  count=$(yq -N ea "$NP | .metadata.name" "$TMPD/default.yaml" | grep -c .)
  if [ "$got" = "agents-jukebox-postgresql" ] && [ "$count" = "1" ]; then
    echo "ok: the default render contains exactly one NetworkPolicy (agents-jukebox-postgresql)"
  else
    echo "FAIL: default NetworkPolicy count=$count name='$got' (want 1 × agents-jukebox-postgresql)" >&2
    fail=1
  fi
fi

# 2. the chart's own values.yaml carries the key and defaults it on (the
#    template default alone would leave the key undocumented/undiscoverable).
got=$(helm show values "$CHART" | yq -N ea '.postgresql.networkPolicy.enabled')
if [ "$got" = "true" ]; then
  echo "ok: values.yaml documents postgresql.networkPolicy.enabled: true"
else
  echo "FAIL: helm show values .postgresql.networkPolicy.enabled = '$got' (want true)" >&2
  fail=1
fi

# 3. it selects the PostgreSQL pod: the exact three selector-label pairs,
#    each one present on the StatefulSet's pod template.
got=$(yq -N ea "$NP | .spec.podSelector.matchLabels | $CANON" "$TMPD/default.yaml")
if [ "$got" = "$WANT_PG" ]; then
  echo "ok: the policy selects exactly component=postgresql + instance + name"
else
  echo "FAIL: podSelector.matchLabels = '$got' (want '$WANT_PG')" >&2
  fail=1
fi
got=$(yq -N ea "select(.kind==\"StatefulSet\") | $POD_LABELS" "$TMPD/default.yaml")
if [ "$got" = "$WANT_PG" ]; then
  echo "ok: every selector pair is present on the PostgreSQL StatefulSet pod template"
else
  echo "FAIL: PostgreSQL pod template labels = '$got' (want '$WANT_PG')" >&2
  fail=1
fi

# 4. one source only: a same-namespace podSelector with the console labels,
#    matching the console Deployment's pod template. No namespaceSelector.
got=$(yq -N ea "$NP | .spec.ingress[0].from[0].podSelector.matchLabels | $CANON" "$TMPD/default.yaml")
if [ "$got" = "$WANT_CONSOLE" ]; then
  echo "ok: the only admitted source is exactly component=console + instance + name"
else
  echo "FAIL: ingress from[0] = '$got' (want '$WANT_CONSOLE')" >&2
  fail=1
fi
got=$(yq -N ea 'select(.kind=="Deployment") | '"$POD_LABELS" "$TMPD/default.yaml")
if [ "$got" = "$WANT_CONSOLE" ]; then
  echo "ok: every source selector pair is present on the console Deployment pod template"
else
  echo "FAIL: console pod template labels = '$got' (want '$WANT_CONSOLE')" >&2
  fail=1
fi
got=$(yq -N ea "$NP | [.spec.ingress | length, .spec.ingress[0].from | length, (.spec.ingress[0].from[0] | keys | join(\",\"))] | join(\"|\")" "$TMPD/default.yaml")
if [ "$got" = "1|1|podSelector" ]; then
  echo "ok: exactly one ingress rule, one from entry, a podSelector and nothing else"
else
  echo "FAIL: ingress shape = '$got' (want 1|1|podSelector)" >&2
  fail=1
fi

# 5. ingress only, one port: 5432/TCP; no egress rules; no namespaceSelector.
got=$(yq -N ea "$NP | [(.spec.policyTypes | join(\",\")), (.spec.ingress[0].ports | length | tostring), (.spec.ingress[0].ports[0].port | tostring), .spec.ingress[0].ports[0].protocol] | join(\"|\")" "$TMPD/default.yaml")
if [ "$got" = "Ingress|1|5432|TCP" ]; then
  echo "ok: policyTypes=[Ingress] and one port 5432/TCP"
else
  echo "FAIL: policyTypes/ports = '$got' (want Ingress|1|5432|TCP)" >&2
  fail=1
fi
got=$(yq -N ea "$NP | [(.spec | has(\"egress\")), ([.. | select(tag==\"!!map\" and has(\"namespaceSelector\"))] | length | tostring)] | join(\"|\")" "$TMPD/default.yaml")
if [ "$got" = "false|0" ]; then
  echo "ok: no egress section and no namespaceSelector anywhere in the policy"
else
  echo "FAIL: egress/namespaceSelector = '$got' (want false|0)" >&2
  fail=1
fi

# 6. the namespace is the release namespace (explicit, same-namespace claim).
got=$(helm template agents-jukebox "$CHART" --set console.image.tag=test -n aj-dev | yq -N ea "$NP | .metadata.namespace")
if [ "$got" = "aj-dev" ]; then
  echo "ok: the policy's namespace follows the release namespace"
else
  echo "FAIL: namespace = '$got' (want aj-dev)" >&2
  fail=1
fi

# 7. disabled through a values FILE — the dev-install shape (`-f`, never a
#    manual --set: helm_converge runs --reset-values).
cat >"$TMPD/off-values.yaml" <<'EOF'
postgresql:
  networkPolicy:
    enabled: false
EOF
if ! render_to "$TMPD/off.yaml" -f "$TMPD/off-values.yaml"; then
  echo "FAIL: helm template failed with postgresql.networkPolicy.enabled=false" >&2
  fail=1
elif [ "$(yq -N ea "$NP | .metadata.name" "$TMPD/off.yaml" | grep -c .)" = "0" ]; then
  echo "ok: networkPolicy.enabled=false in a values file renders no NetworkPolicy"
else
  echo "FAIL: networkPolicy.enabled=false still rendered a NetworkPolicy" >&2
  fail=1
fi

# 7b. an unquoted YAML-1.1 boolean word in a values FILE (`enabled: no`) is
#     coerced to bool false by Helm's values loader before the template runs,
#     so it renders 0 policies — pinned here as the documented semantics
#     (values.yaml comment; deployment.md § Ingress NetworkPolicy): overlays
#     must write true/false explicitly.
cat >"$TMPD/no-values.yaml" <<'EOF'
postgresql:
  networkPolicy:
    enabled: no
EOF
if ! render_to "$TMPD/no.yaml" -f "$TMPD/no-values.yaml"; then
  echo "FAIL: helm template failed with an unquoted enabled: no values file" >&2
  fail=1
elif [ "$(yq -N ea "$NP | .metadata.name" "$TMPD/no.yaml" | grep -c .)" = "0" ]; then
  echo "ok: an unquoted enabled: no (YAML 1.1 bool false) renders no NetworkPolicy"
else
  echo "FAIL: enabled: no in a values file still rendered a NetworkPolicy" >&2
  fail=1
fi

# 7c. the quoted form is a string, so the guard fails the render and names
#     the key — the loud half of the same YAML-1.1 story.
cat >"$TMPD/quoted-no-values.yaml" <<'EOF'
postgresql:
  networkPolicy:
    enabled: "no"
EOF
if out=$(helm template agents-jukebox "$CHART" --set console.image.tag=test \
  -f "$TMPD/quoted-no-values.yaml" 2>&1); then
  echo "FAIL: a quoted \"no\" rendered instead of failing the render" >&2
  fail=1
elif printf '%s' "$out" | grep -q 'postgresql.networkPolicy.enabled must be a boolean (true|false)'; then
  echo "ok: a quoted \"no\" fails the render with the named boolean guard message"
else
  echo "FAIL: a quoted \"no\" failed, but without the guard message" >&2
  printf '%s\n' "$out" >&2
  fail=1
fi

# 8. the external-database leg renders no policy — the chart owns no policy
#    for a database it does not deploy.
if ! render_to "$TMPD/external.yaml" --set postgresql.enabled=false --set postgresql.externalUrlSecret.name=x; then
  echo "FAIL: helm template failed for the external-database values" >&2
  fail=1
else
  np=$(yq -N ea "$NP | .metadata.name" "$TMPD/external.yaml" | grep -c .)
  sts=$(yq -N ea 'select(.kind=="StatefulSet") | .metadata.name' "$TMPD/external.yaml" | grep -c .)
  if [ "$np" = "0" ] && [ "$sts" = "0" ]; then
    echo "ok: postgresql.enabled=false renders neither a StatefulSet nor a NetworkPolicy"
  else
    echo "FAIL: external leg rendered $sts StatefulSet(s) and $np NetworkPolicy(ies) (want 0 and 0)" >&2
    fail=1
  fi
fi

# 9. nil-safe: both an explicit null key and a null map mean the default
#    (true), so a --reset-values overlay or an old params file cannot turn
#    the policy off by accident.
for leg in 'postgresql.networkPolicy.enabled=null' 'postgresql.networkPolicy=null'; do
  if ! render_to "$TMPD/null.yaml" --set "$leg"; then
    echo "FAIL: helm template failed with --set $leg" >&2
    fail=1
  elif [ "$(yq -N ea "$NP | .metadata.name" "$TMPD/null.yaml" | grep -c .)" = "1" ]; then
    echo "ok: --set $leg still renders the policy (default true)"
  else
    echo "FAIL: --set $leg dropped the policy" >&2
    fail=1
  fi
done

# 10. a non-boolean fails the render with a named message (--set-string is
#     how a typo reaches Helm; the message names the key).
if out=$(helm template agents-jukebox "$CHART" --set console.image.tag=test \
  --set-string postgresql.networkPolicy.enabled=yes 2>&1); then
  echo "FAIL: --set-string postgresql.networkPolicy.enabled=yes rendered instead of failing" >&2
  fail=1
elif printf '%s' "$out" | grep -q 'postgresql.networkPolicy.enabled must be a boolean'; then
  echo "ok: a non-boolean postgresql.networkPolicy.enabled fails the render with the key named"
else
  echo "FAIL: a non-boolean value failed, but without the guard message" >&2
  printf '%s\n' "$out" >&2
  fail=1
fi

# 11. the selectors and the name follow .Release.Name (nothing hardcodes
#     "agents-jukebox" — that is just this recipe's release name).
if ! helm template myrel "$CHART" --set console.image.tag=test >"$TMPD/myrel.yaml"; then
  echo "FAIL: helm template failed with release name myrel" >&2
  fail=1
else
  got=$(yq -N ea "$NP | [.metadata.name, .spec.podSelector.matchLabels[\"app.kubernetes.io/instance\"], .spec.ingress[0].from[0].podSelector.matchLabels[\"app.kubernetes.io/instance\"]] | join(\"|\")" "$TMPD/myrel.yaml")
  if [ "$got" = "myrel-postgresql|myrel|myrel" ]; then
    echo "ok: the policy name and both instance labels follow the release name"
  else
    echo "FAIL: release-name leg = '$got' (want myrel-postgresql|myrel|myrel)" >&2
    fail=1
  fi
fi

# 12-14. dev-install params plumbing: POSTGRESQL_NETWORK_POLICY_ENABLED is
#        allowlisted, defaults to true, accepts only true|false. Without
#        the default, step_console's heredoc dies under `set -u`; without
#        the validator, a typo reaches Helm as a string. Source of truth
#        for the durable rollback: set false in the params file and
#        re-install (`helm upgrade --reset-values` erases a manual --set).
PARAMS_DIR=$(mktemp -d -p "$TMPD")
_write_params() {
  cat >"$PARAMS_DIR/p.env" <<EOF
NS=aj-params-test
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
  printf '%s' "$POSTGRESQL_NETWORK_POLICY_ENABLED"
)
if [ "$got" = "true" ]; then
  echo "ok: POSTGRESQL_NETWORK_POLICY_ENABLED defaults to true"
else
  echo "FAIL: unset POSTGRESQL_NETWORK_POLICY_ENABLED loaded as '$got' (want true)" >&2
  fail=1
fi

_write_params 'POSTGRESQL_NETWORK_POLICY_ENABLED=false'
got=$(
  set -euo pipefail
  load_params "$PARAMS_DIR/p.env"
  printf '%s' "$POSTGRESQL_NETWORK_POLICY_ENABLED"
)
if [ "$got" = "false" ]; then
  echo "ok: POSTGRESQL_NETWORK_POLICY_ENABLED=false loads as false"
else
  echo "FAIL: POSTGRESQL_NETWORK_POLICY_ENABLED=false loaded as '$got'" >&2
  fail=1
fi

_write_params 'POSTGRESQL_NETWORK_POLICY_ENABLED=maybe'
status=0
err=$(_load 2>&1) || status=$?
if [ "$status" -ne 0 ] && printf '%s' "$err" | grep -q 'invalid POSTGRESQL_NETWORK_POLICY_ENABLED'; then
  echo "ok: a non-boolean POSTGRESQL_NETWORK_POLICY_ENABLED dies at params time"
else
  echo "FAIL: POSTGRESQL_NETWORK_POLICY_ENABLED=maybe (status=$status, err=$err)" >&2
  fail=1
fi

exit "$fail"
