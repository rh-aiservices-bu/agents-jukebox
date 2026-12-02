#!/usr/bin/env bash
# lib/chart-postgresql-ca.test.sh — #107 chart render assertions for
# postgresql.caSecret: the optional private-CA Secret is mounted read-only,
# exported as a file PATH on the console only, and an unset/nil value
# renders nothing extra. Needs helm + yq (present on the CI runners and the
# dev-install operator image). Standalone, not sourced by install.sh — run
# by hand or from CI:
#
#   infra/dev-install/lib/chart-postgresql-ca.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# The dev-install values writer (assertion 12) lives in common.sh, so source
# it first: common.sh initialises its own TMPD variable at source time.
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

# Render to a file; console.image.tag has no default and is `required`, so
# the bare CONTRIBUTING command would fail. Assertions read it back with yq.
render_to() {
  local file="$1"
  shift
  helm template agents-jukebox "$CHART" --set console.image.tag=test "$@" >"$file"
}

SEL='select(.kind=="Deployment" and (.metadata.name | test("-console$")))'
CONSOLE_ENV="$SEL | .spec.template.spec.containers[] | select(.name==\"console\") | .env[] | select(.name==\"NODE_EXTRA_CA_CERTS\") | .value"

CA_ARGS=(--set postgresql.enabled=false --set postgresql.externalUrlSecret.name=x --set postgresql.caSecret.name=my-ca)

# 1. unset renders nothing extra.
if ! render_to "$TMPD/unset.yaml"; then
  echo "FAIL: helm template failed with postgresql.caSecret unset" >&2
  fail=1
elif grep -qE 'NODE_EXTRA_CA_CERTS|postgresql-ca' "$TMPD/unset.yaml"; then
  echo "FAIL: postgresql.caSecret unset still rendered NODE_EXTRA_CA_CERTS/postgresql-ca" >&2
  fail=1
else
  echo "ok: postgresql.caSecret unset renders no CA env, mount or volume"
fi

# 2-5. enabled: env path, read-only mount, Secret name, one key projected.
if ! render_to "$TMPD/on.yaml" "${CA_ARGS[@]}"; then
  echo "FAIL: helm template failed with postgresql.caSecret.name=my-ca" >&2
  fail=1
else
  got=$(yq -N ea "$CONSOLE_ENV" "$TMPD/on.yaml")
  if [ "$got" = "/etc/agents-jukebox-postgresql-ca/ca.crt" ]; then
    echo "ok: NODE_EXTRA_CA_CERTS is the mounted FILE path (not the directory)"
  else
    echo "FAIL: NODE_EXTRA_CA_CERTS = '$got' (want /etc/agents-jukebox-postgresql-ca/ca.crt)" >&2
    fail=1
  fi
  got=$(yq -N ea "$SEL | .spec.template.spec.containers[] | select(.name==\"console\") | .volumeMounts[] | select(.name==\"postgresql-ca\") | [.mountPath, (.readOnly | tostring)] | join(\"|\")" "$TMPD/on.yaml")
  if [ "$got" = "/etc/agents-jukebox-postgresql-ca|true" ]; then
    echo "ok: postgresql-ca is mounted read-only at /etc/agents-jukebox-postgresql-ca"
  else
    echo "FAIL: postgresql-ca mount = '$got'" >&2
    fail=1
  fi
  got=$(yq -N ea "$SEL | .spec.template.spec.volumes[] | select(.name==\"postgresql-ca\") | .secret.secretName" "$TMPD/on.yaml")
  if [ "$got" = "my-ca" ]; then
    echo "ok: the postgresql-ca volume references the operator Secret name"
  else
    echo "FAIL: volume secretName = '$got' (want my-ca)" >&2
    fail=1
  fi
  got=$(yq -N ea "$SEL | .spec.template.spec.volumes[] | select(.name==\"postgresql-ca\") | [.secret.items[0].key, .secret.items[0].path] | join(\"|\")" "$TMPD/on.yaml")
  if [ "$got" = "ca.crt|ca.crt" ]; then
    echo "ok: exactly the configured key is projected, so the env's file always exists"
  else
    echo "FAIL: projected item (key|path) = '$got'" >&2
    fail=1
  fi
fi

# 6. key=root.pem follows into the env path.
if ! render_to "$TMPD/key.yaml" "${CA_ARGS[@]}" --set postgresql.caSecret.key=root.pem; then
  echo "FAIL: helm template failed with postgresql.caSecret.key=root.pem" >&2
  fail=1
else
  got=$(yq -N ea "$CONSOLE_ENV" "$TMPD/key.yaml")
  if [ "$got" = "/etc/agents-jukebox-postgresql-ca/root.pem" ]; then
    echo "ok: postgresql.caSecret.key is the file name in the env path"
  else
    echo "FAIL: key=root.pem env = '$got'" >&2
    fail=1
  fi
fi

# 7. name without key fails the render loudly.
if out=$(helm template agents-jukebox "$CHART" --set console.image.tag=test \
  --set postgresql.caSecret.name=my-ca --set postgresql.caSecret.key= 2>&1); then
  echo "FAIL: postgresql.caSecret.name without key rendered instead of failing" >&2
  fail=1
elif printf '%s' "$out" | grep -q 'postgresql.caSecret.key is empty'; then
  echo "ok: name without key fails the render with the guard message"
else
  echo "FAIL: name without key failed, but without the guard message" >&2
  printf '%s\n' "$out" >&2
  fail=1
fi

# 8. caSecret=null is a no-op (nil-safe overlay) — no env AND no volume,
#    like assertion 1: a volume-only regression would otherwise pass.
if ! render_to "$TMPD/null.yaml" --set postgresql.caSecret=null; then
  echo "FAIL: helm template failed with postgresql.caSecret=null" >&2
  fail=1
elif grep -qE 'NODE_EXTRA_CA_CERTS|postgresql-ca' "$TMPD/null.yaml"; then
  echo "FAIL: postgresql.caSecret=null rendered NODE_EXTRA_CA_CERTS/postgresql-ca" >&2
  fail=1
else
  echo "ok: postgresql.caSecret=null renders no CA env, mount or volume"
fi

# 9. console only: no StatefulSet container gets the env.
if ! render_to "$TMPD/set.yaml" --set postgresql.caSecret.name=my-ca; then
  echo "FAIL: helm template failed with the in-cluster database and a CA" >&2
  fail=1
else
  got=$(yq -N ea 'select(.kind=="StatefulSet") | .spec.template.spec.containers[].env[]? | select(.name=="NODE_EXTRA_CA_CERTS") | .name' "$TMPD/set.yaml")
  if [ -z "$got" ]; then
    echo "ok: the PostgreSQL StatefulSet never receives NODE_EXTRA_CA_CERTS"
  else
    echo "FAIL: a StatefulSet container carries NODE_EXTRA_CA_CERTS" >&2
    fail=1
  fi
fi

# 10. key without name fails the render loudly (the mirror of 7). Only a
#     non-default key is detectable: ca.crt IS the chart default/off state.
if out=$(helm template agents-jukebox "$CHART" --set console.image.tag=test \
  --set postgresql.caSecret.key=root.pem 2>&1); then
  echo "FAIL: postgresql.caSecret.key without a name rendered instead of failing" >&2
  fail=1
elif printf '%s' "$out" | grep -q 'postgresql.caSecret.key is set but postgresql.caSecret.name is empty'; then
  echo "ok: key without name fails the render with the guard message"
else
  echo "FAIL: key without name failed, but without the guard message" >&2
  printf '%s\n' "$out" >&2
  fail=1
fi

# 11. the chart default key (ca.crt) with no name is the off state — never a
#     false positive for 10.
if ! render_to "$TMPD/default-key.yaml" --set postgresql.caSecret.key=ca.crt; then
  echo "FAIL: helm template failed with the default key and no name" >&2
  fail=1
elif grep -qE 'NODE_EXTRA_CA_CERTS|postgresql-ca' "$TMPD/default-key.yaml"; then
  echo "FAIL: the default key with no name rendered CA content" >&2
  fail=1
else
  echo "ok: the default key (ca.crt) with no name stays off"
fi

# 12. the dev-install writer double-quotes both scalars, so a value Helm's
#     YAML 1.1 loader would read as a boolean cannot silently switch the CA
#     off. The params validators refuse these words too; this pins the
#     writer as the second line of defence (a values file is not a params
#     file, and quoting is what makes any future legal value safe).
: >"$TMPD/quoted-values.yaml"
if ! POSTGRESQL_CA_SECRET=no POSTGRESQL_CA_SECRET_KEY=on \
  write_postgresql_ca_values "$TMPD/quoted-values.yaml"; then
  echo "FAIL: write_postgresql_ca_values failed" >&2
  fail=1
elif ! grep -q 'name: "no"' "$TMPD/quoted-values.yaml" ||
  ! grep -q 'key: "on"' "$TMPD/quoted-values.yaml"; then
  echo "FAIL: write_postgresql_ca_values wrote an unquoted scalar" >&2
  cat "$TMPD/quoted-values.yaml" >&2
  fail=1
elif ! render_to "$TMPD/quoted.yaml" -f "$TMPD/quoted-values.yaml"; then
  echo "FAIL: helm template failed on the writer's values file" >&2
  fail=1
else
  got=$(yq -N ea "$CONSOLE_ENV" "$TMPD/quoted.yaml")
  secret=$(yq -N ea "$SEL | .spec.template.spec.volumes[] | select(.name==\"postgresql-ca\") | .secret.secretName" "$TMPD/quoted.yaml")
  if [ "$got" = "/etc/agents-jukebox-postgresql-ca/on" ] && [ "$secret" = "no" ]; then
    echo "ok: boolean-looking name/key written by the dev-install writer render as strings"
  else
    echo "FAIL: quoted render env='$got' secretName='$secret' (want .../on and no)" >&2
    fail=1
  fi
fi

exit "$fail"
