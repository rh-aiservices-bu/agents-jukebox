#!/usr/bin/env bash
# lib/chart-lint.test.sh — the chart's `helm lint` leg, plus the render that
# catches what Helm 4's lint only logs. The two render tests assert what the
# chart produces; this one asserts the chart lints clean and renders at all,
# which needs console.image.tag set: the chart ships it as a required ""
# with no default (CONTRIBUTING § Quality gate, § Versioning).
# Needs helm (present on the CI runners and the dev-install operator
# image). Standalone, not sourced by install.sh — run by hand or from CI:
#
#   infra/dev-install/lib/chart-lint.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd -- "$SCRIPT_DIR/../../.." && pwd)
CHART="$ROOT/infra/helm/agents-jukebox"
fail=0

command -v helm >/dev/null 2>&1 || {
  echo "FAIL: helm not found on PATH" >&2
  exit 1
}

# 1. the chart lints clean once the required image tag is named.
if out=$(helm lint "$CHART" --set console.image.tag=test 2>&1); then
  echo "ok: helm lint passes with console.image.tag set"
else
  echo "FAIL: helm lint failed with console.image.tag set:" >&2
  printf '%s\n' "$out" >&2
  fail=1
fi

# 1b. the same tagged values must render. Helm 4 logs a template `fail` as
#     INFO instead of failing the lint (Helm 3 fails it), so the render —
#     not the lint — is the leg that catches a broken template on both
#     majors; the two chart render tests assert content, this asserts that
#     the chart renders at all.
if ! out=$(helm template agents-jukebox "$CHART" --set console.image.tag=test 2>&1); then
  echo "FAIL: helm template failed with console.image.tag set:" >&2
  printf '%s\n' "$out" >&2
  fail=1
fi

# 2. the tag is why the flag exists: the bare chart is not clean. A missing
#    required value is a load-time warning on Helm 4 (so --strict, which
#    fails on lint warnings, does not make it fatal) and a lint error on
#    Helm 3 — assert the message, not the version. The render is the
#    portable failure proof: `required` throws on both majors.
out=$(helm lint --strict "$CHART" 2>&1)
if printf '%s' "$out" | grep -q 'console\.image\.tag'; then
  echo "ok: the bare chart does not lint clean — console.image.tag is required"
else
  echo "FAIL: helm lint --strict did not report the missing console.image.tag:" >&2
  printf '%s\n' "$out" >&2
  fail=1
fi
if out=$(helm template agents-jukebox "$CHART" 2>&1); then
  echo "FAIL: helm template rendered without console.image.tag" >&2
  fail=1
elif ! printf '%s' "$out" | grep -q 'console\.image\.tag'; then
  echo "FAIL: helm template without the tag failed but did not name it:" >&2
  printf '%s\n' "$out" >&2
  fail=1
fi

exit "$fail"
