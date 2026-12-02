#!/usr/bin/env bash
# lib/chart-database-url.test.sh — #99 render guard for the in-cluster
# DATABASE_URL. The chart used to percent-encode `postgresql.username` /
# `postgresql.database` with `urlquery`; a space becomes "+", which pg
# decodes as a literal "+", and the database path is decodeURI'd, so
# reserved characters never round-tripped. The template now refuses any
# identifier outside ^[A-Za-z0-9_]+$ (the sclorg image rejects the rest)
# and concatenates the URL, keeping the default render byte-identical.
# Needs helm + yq (present on the CI runners and the dev-install operator
# image). Standalone, not sourced by install.sh — run by hand or from CI:
#
#   infra/dev-install/lib/chart-database-url.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd -- "$SCRIPT_DIR/../../.." && pwd)
CHART="$ROOT/infra/helm/agents-jukebox"
fail=0

for tool in helm yq; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "FAIL: $tool not found on PATH" >&2
    exit 1
  }
done

# Render to stdout; console.image.tag has no default and is `required`, so
# every render names one.
render() {
  helm template agents-jukebox "$CHART" --set console.image.tag=test "$@"
}

# dump_captured <text>: a failed case prints its captured output, bounded —
# an unexpected full render is thousands of lines and buries the summary.
dump_captured() {
  local lines
  lines=$(printf '%s\n' "$1" | wc -l)
  if [ "$lines" -le 40 ]; then
    printf '%s\n' "$1" >&2
  else
    printf '%s\n' "$1" | sed -n '1,20p' >&2
    echo "... ($((lines - 40)) lines elided) ..." >&2
    printf '%s\n' "$1" | tail -n 20 >&2
  fi
}

SEL='select(.kind=="Deployment" and (.metadata.name | test("-console$")))'
# env_value <rendered> <name>: the console env pair's value, or empty.
env_value() {
  printf '%s\n' "$1" | yq -N ea \
    "$SEL | .spec.template.spec.containers[] | select(.name==\"console\") | .env[] | select(.name==\"$2\") | .value"
}

# expect_url <label> <set args...>: render into the global `rendered` and
# assert the DATABASE_URL equals the expected global `want`.
rendered=""
expect_renders() {
  local label=$1 out
  shift
  if ! out=$(render "$@" 2>&1); then
    echo "FAIL: $label did not render:" >&2
    dump_captured "$out"
    rendered=""
    fail=1
    return 1
  fi
  rendered=$out
  return 0
}

expect_url() {
  local label=$1 want=$2 got
  got=$(env_value "$rendered" DATABASE_URL)
  if [ "$got" = "$want" ]; then
    echo "ok: $label renders DATABASE_URL \"$want\""
  else
    echo "FAIL: $label rendered DATABASE_URL '${got:-<absent>}', want \"$want\"" >&2
    fail=1
  fi
}

# expect_rejected <label> <key token>: a render that must fail naming the
# key and the accepted pattern.
expect_rejected() {
  local label=$1 key=$2 out
  shift 2
  if out=$(render "$@" 2>&1); then
    echo "FAIL: $label rendered but the template guard must reject it:" >&2
    dump_captured "$out"
    fail=1
    return
  fi
  if ! printf '%s\n' "$out" | grep -qF -- "$key"; then
    echo "FAIL: $label failed but the message does not name $key:" >&2
    dump_captured "$out"
    fail=1
    return
  fi
  if ! printf '%s\n' "$out" | grep -qF -- 'must match ^[A-Za-z0-9_]+$'; then
    echo "FAIL: $label failed but the message does not state the accepted pattern:" >&2
    dump_captured "$out"
    fail=1
    return
  fi
  echo "ok: $label is rejected at render, naming $key and the pattern"
}

# 1. Default render: byte-identical URL.
if expect_renders "default values"; then
  expect_url "default values" "postgresql://agents_jukebox@agents-jukebox-postgresql:5432/agents_jukebox"
fi

# 2. Valid custom identifiers render the same shape.
if expect_renders "valid custom identifiers" \
  --set postgresql.username=app_user --set postgresql.database=app_db; then
  expect_url "valid custom identifiers" \
    "postgresql://app_user@agents-jukebox-postgresql:5432/app_db"
fi

# 3. A username outside the pattern fails at render, naming the key.
expect_rejected "invalid username" "postgresql.username" --set postgresql.username=bad-user

# 4. A database with a space (the urlquery "+" case) fails at render.
expect_rejected "database with a space" "postgresql.database" \
  --set-string postgresql.database='bad db'

# 5. External-DB mode never uses the identifiers: it must still render.
if expect_renders "external database mode" \
  --set postgresql.enabled=false --set postgresql.externalUrlSecret.name=x \
  --set postgresql.username=bad-user; then
  if ! printf '%s\n' "$rendered" | yq -N ea \
    "$SEL | .spec.template.spec.containers[] | select(.name==\"console\") | .env[] | select(.name==\"DATABASE_URL_PATH\") | .value" \
    | grep -qx '/etc/agents-jukebox-db/url'; then
    echo "FAIL: external database mode did not render DATABASE_URL_PATH=/etc/agents-jukebox-db/url" >&2
    fail=1
  elif [ -n "$(env_value "$rendered" DATABASE_URL)" ]; then
    echo "FAIL: external database mode rendered DATABASE_URL (only DATABASE_URL_PATH is used)" >&2
    fail=1
  else
    echo "ok: external database mode ignores the identifiers and renders only DATABASE_URL_PATH"
  fi
fi

if [ "$fail" -ne 0 ]; then
  echo "FAIL: chart-database-url tests failed" >&2
  exit 1
fi
echo "ok: chart-database-url tests passed"
