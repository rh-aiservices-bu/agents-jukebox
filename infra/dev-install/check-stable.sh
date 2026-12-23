#!/usr/bin/env bash
# check-stable.sh — verifies the STABLE instance after the owner installed
# it (#400/M39, separate cluster). Runs the recipe's full `verify` step against that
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

# Refuse to run under xtrace — this script now reaches the Keycloak admin
# token path (the instance-client check), and `set -x` would trace the
# admin-token assignment and Authorization header (the install.sh guard).
case "$-" in
  *x*) die "do not run with set -x (would trace secrets)" ;;
esac
unset BASH_XTRACEFD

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
  # The verify step and the client check run from wherever the caller is;
  # make the params path absolute so no later step depends on the cwd.
  params_file="$(cd -- "$(dirname -- "$params_file")" && pwd)/$(basename -- "$params_file")"
  load_params "$params_file"
  "$SCRIPT_DIR/install.sh" -p "$params_file" verify

  # The recipe's `verify` covers the console/gateway surface; the three
  # suffixed clients are this script's addition (a wrong suffix would first
  # surface as invalid_client at login). Secret-free: only ids and a
  # `[]`-length cross the pipe.
  if ! _verify_instance_clients; then
    die "the stable instance's OIDC clients are not all present — run 'install.sh -p $params_file realm'"
  fi
  log "instance clients present: $(client_id_console), $(client_id_console_web), $(client_id_gateway)"

  cat <<'ROWS'

Manual live rows (owner; quote the output in the gate ledger):
  0. Open the console Route and sign in via Keycloak SSO (the automated check
     only proves the /api/auth/login 302 to this realm); confirm
     GET /api/auth/me shows the admin role.
  1. On the stable cluster — **before creating any other agent** — run the
     cold-start rows of #613 (cold image pull / pre-pull DaemonSet #509 and
     spike S23 rows E and F). These need nodes that have never pulled the
     images, so this chance exists once.
  2. Create an agent in this instance, wait Ready, then run the sandbox
     egress preflight (docs/architecture/deployment.md § Sandbox egress):
     a connect() failure invalidates the row.
  3. Isolation on a separate cluster is structural — the stable instance
     uses nothing from the dev cluster (Keycloak, gateway, storage). Verify
     by confirming the stable KUBECONFIG points at a different cluster than
     the dev KUBECONFIG.
  4. Run scripts/smoke-check.sh against the stable console (CONSOLE_URL,
     KEYCLOAK_URL, TEST_PASSWORD from the dev-install-generated password file) — it
     must pass 11/11 (egress preflight + OIDC + chat + terminal).
ROWS
}

main "$@"
