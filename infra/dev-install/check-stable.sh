#!/usr/bin/env bash
# check-stable.sh — verifies the STABLE instance after the owner installed
# it (#400, M29 29.2). Runs the recipe's full `verify` step against that
# instance's params (console health/ready/login redirect, gateway OIDC, the
# six provider profiles, and this instance's three suffixed OIDC clients),
# then prints the live rows only a human can run.
#
# Read-only; needs the owner's cluster session. Usage:
#   check-stable.sh -p PARAMS_FILE
set -euo pipefail
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")" && pwd)
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/lib/common.sh"
# shellcheck source=infra/dev-install/lib/keycloak.sh disable=SC1091
source "$SCRIPT_DIR/lib/keycloak.sh"

usage() {
  cat <<'USAGE'
Usage: check-stable.sh -p PARAMS_FILE

Verifies the stable instance (install.sh verify) and prints the manual live
rows. Read-only; needs a cluster session.
USAGE
}

main() {
  local params_file=""
  while getopts ":p:h" opt; do
    case "$opt" in
      p) params_file="$OPTARG" ;;
      h)
        usage
        exit 0
        ;;
      *)
        usage >&2
        exit 1
        ;;
    esac
  done
  shift $((OPTIND - 1))
  [ "$#" -eq 0 ] || {
    usage >&2
    exit 1
  }
  [ -n "$params_file" ] || {
    usage >&2
    exit 1
  }
  load_params "$params_file"
  [ -n "${CLIENT_ID_SUFFIX:-}" ] ||
    die "CLIENT_ID_SUFFIX must be non-empty for the stable instance (e.g. -stable)"

  "$SCRIPT_DIR/install.sh" -p "$params_file" verify

  cat <<'ROWS'

Manual live rows (owner; quote the output in the gate ledger):
  1. Create an agent in this instance, wait Ready, then run the sandbox
     egress preflight (docs/architecture/deployment.md § Sandbox egress):
     a `connect()` failure invalidates the row.
  2. Upgrade/redeploy the DEVELOPMENT console (its own namespace) while the
     stable agent runs: the stable agent must keep running and answering.
  3. Ask the stable gateway for sandboxes and confirm it lists none of the
     development instance's agents (and the reverse).
ROWS
}

main "$@"
