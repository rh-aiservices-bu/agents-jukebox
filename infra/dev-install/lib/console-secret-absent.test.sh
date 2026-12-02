#!/usr/bin/env bash
# lib/console-secret-absent.test.sh — proves F3 is fixed:
# _ensure_console_secret must not abort under `set -e` just because the
# Secret it's about to create doesn't exist yet on a fresh namespace.
#
# `existing=$(oc ... get secret ... 2>/dev/null)`, with no `|| true`,
# fails the assignment itself when `oc get secret` exits non-zero
# (NotFound — the whole point of this function being called), and
# `set -e` then kills the script right there with no message (the
# `2>/dev/null` swallows oc's own explanation too). Reproduced in
# isolation below exactly as the trial report describes it. Standalone,
# not sourced by install.sh — run by hand or from CI:
#
#   infra/dev-install/lib/console-secret-absent.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/common.sh"
# shellcheck source=infra/dev-install/lib/cluster.sh disable=SC1091
source "$SCRIPT_DIR/cluster.sh"

NS="aj-fresh-ns-test"
fail=0

# --- (a): the real function, under the real `set -e`, on a fresh namespace

# Stubs oc exactly like a fresh namespace: `get secret` NotFound (exit 1,
# nothing on stdout — the script's own `2>/dev/null` already swallows
# oc's stderr, so the stub doesn't need to emit any), `create secret
# generic --dry-run=client -o yaml | apply` (what secret_apply drives)
# succeeds silently.
# shellcheck disable=SC2329 # invoked indirectly via _ensure_console_secret -> secret_apply
oc() {
  case "$1 $2" in
    "-n $NS")
      case "$3" in
        get) return 1 ;; # secret not found
        create)
          # Client-side dry-run: emit the JSON manifest secret_apply
          # validates before applying instead of touching the cluster.
          local arg key="" value
          for arg in "$@"; do
            case "$arg" in
              --from-file=*)
                key="${arg#--from-file=}"
                key="${key%%=*}"
                ;;
            esac
          done
          value=$(base64 < /dev/stdin | tr -d '\n')
          printf '{"kind":"Secret","data":{"%s":"%s"}}\n' "$key" "$value"
          return 0
          ;;
        apply) cat >/dev/null; return 0 ;;
      esac
      ;;
  esac
  command oc "$@"
}

out=$(
  set -euo pipefail
  _ensure_console_secret agents-jukebox-postgresql password 48 2>&1 >/dev/null
  echo SURVIVED
)
status=$?
if [ "$status" -eq 0 ] && printf '%s' "$out" | grep -q 'created agents-jukebox-postgresql' && printf '%s' "$out" | grep -q 'SURVIVED'; then
  echo "ok: _ensure_console_secret reaches the create path on a fresh namespace instead of dying (exit=$status)"
else
  echo "FAIL: _ensure_console_secret aborted or misbehaved on a fresh namespace (exit=$status, out=$out)" >&2
  fail=1
fi

# --- (b): the shipped source still guards the assignment ------------------

# shellcheck disable=SC2016 # intentional: a literal pattern, not an expansion
if grep -A1 'existing=\$(oc -n "\$NS" get secret' "$SCRIPT_DIR/cluster.sh" | grep -q '|| true'; then
  echo "ok: _ensure_console_secret's lookup is guarded with || true"
else
  echo "FAIL: _ensure_console_secret's lookup lost its || true guard (F3 regression)" >&2
  fail=1
fi

exit "$fail"
