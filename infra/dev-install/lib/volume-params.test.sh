#!/usr/bin/env bash
# lib/volume-params.test.sh — #401: the agent-volume param resolution.
#
# - the shipped dev example keeps the pre-#401 legacy pair: the omitted
#   class inherits STORAGE_CLASS_RWX (example-rwx) and the explicit access
#   mode stays ReadWriteMany;
# - an EXPLICIT EMPTY AGENT_VOLUME_STORAGE_CLASS means the cluster's default
#   class (empty) and must not fall back to STORAGE_CLASS_RWX (acceptance
#   round 4, common.sh's `:=` treated settable-empty as unset);
# - RWO/WFFC resolve as given.
#
# Standalone, not sourced by install.sh:
#
#   infra/dev-install/lib/volume-params.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd -- "$SCRIPT_DIR/../../.." && pwd)
LIB="$SCRIPT_DIR/common.sh"
EXAMPLE="$ROOT/infra/dev-install/params.env.example"
TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
fail=0

check() {
  local name="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then
    echo "ok: $name"
  else
    echo "FAIL: $name: expected [$expected] got [$actual]" >&2
    fail=1
  fi
}

# load_params in a clean subshell; prints class|access|binding.
resolved() {
  bash -c 'source "$1" >/dev/null 2>&1 || exit 9; load_params "$2" >/dev/null 2>&1 || exit 9
    printf "%s|%s|%s\n" "${AGENT_VOLUME_STORAGE_CLASS-}" "${AGENT_VOLUME_ACCESS_MODE-}" "${AGENT_VOLUME_BINDING_MODE-}"' \
    _ "$LIB" "$1"
}

cp "$EXAMPLE" "$TMPD/legacy.env"
check "the legacy example: omitted class inherits example-rwx, RWX, Immediate" \
  'example-rwx|ReadWriteMany|Immediate' "$(resolved "$TMPD/legacy.env")"

{
  cat "$EXAMPLE"
  printf 'AGENT_VOLUME_STORAGE_CLASS=\nAGENT_VOLUME_ACCESS_MODE=ReadWriteOnce\nAGENT_VOLUME_BINDING_MODE=WaitForFirstConsumer\n'
} >"$TMPD/default-class.env"
check "an explicit empty class means the cluster default, RWO, WFFC" \
  '|ReadWriteOnce|WaitForFirstConsumer' "$(resolved "$TMPD/default-class.env")"

{
  cat "$EXAMPLE"
  printf 'AGENT_VOLUME_STORAGE_CLASS=example-rwo\nAGENT_VOLUME_ACCESS_MODE=ReadWriteOnce\nAGENT_VOLUME_BINDING_MODE=WaitForFirstConsumer\n'
} >"$TMPD/named-class.env"
check "a named single-attach class resolves with its explicit pair" \
  'example-rwo|ReadWriteOnce|WaitForFirstConsumer' "$(resolved "$TMPD/named-class.env")"

exit "$fail"
