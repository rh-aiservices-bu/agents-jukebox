#!/usr/bin/env bash
# stable-commands.sh — prints, in order, the owner commands that install the
# STABLE instance (#400, M29 29.2): the second, independent deployment on
# the same cluster, in its own namespace with its own gateway, database,
# Route and (suffixed) Keycloak clients.
#
# It never runs the commands and never talks to the cluster: params are
# validated offline, then the exact `install.sh` invocations are printed.
# Helm installs/upgrades are owner-run (AGENTS.md; docs/development/
# agent-profile.md § Runtime verification).
#
# Usage: stable-commands.sh -p PARAMS_FILE
set -euo pipefail
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")" && pwd)
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/lib/common.sh"

usage() {
  cat <<'USAGE'
Usage: stable-commands.sh -p PARAMS_FILE

Prints the owner commands for the stable instance (see
params.stable.env.example). Validates the params offline; never touches the
cluster and never runs the commands.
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
  # Resolve to an absolute path before printing: the transcript includes a
  # `cd` to the repository, after which a caller-relative path would break.
  params_file="$(cd -- "$(dirname -- "$params_file")" && pwd)/$(basename -- "$params_file")"
  load_params "$params_file"

  # The second instance must be distinguishable from the development one:
  # without a suffix it would reconcile the dev instance's OIDC clients and
  # redirect URIs in the shared realm.
  [ -n "${CLIENT_ID_SUFFIX:-}" ] ||
    die "CLIENT_ID_SUFFIX must be non-empty for the stable instance (e.g. -stable)"
  # A release tag alone can be re-pushed; the stable instance is pinned.
  [ -n "${CONSOLE_DIGEST:-}" ] ||
    die "CONSOLE_DIGEST must be set for the stable instance: use the console image digest of the release tag (never a branch build)"

  local repo
  repo=$(repo_root)
  cat <<CMDS
# Stable instance (#400, M29 29.2)
# Namespace: ${NS}   OIDC clients: $(client_id_console) / $(client_id_console_web) / $(client_id_gateway)
# Console image: ${CONSOLE_TAG}@${CONSOLE_DIGEST}
#
# Run from: ${repo}
# The Agent Sandbox controller/CRD are SHARED with the development instance
# and stay with the owner; this instance's cluster-scoped objects (its
# console PVC-guard admission policy/binding and its gateway
# ClusterRole/Binding) are namespace-suffixed and owner-managed. The steps
# below intentionally omit 'controller'. The owner needs a cluster-admin
# session (the gateway chart creates a ClusterRole/ClusterRoleBinding).

cd "${repo}"

# 0. Read-only preflight (tools, cluster access, storage classes, quota keys).
./infra/dev-install/install.sh -p "${params_file}" check

# 1. Namespace, then the base (mTLS-only) gateway.
./infra/dev-install/install.sh -p "${params_file}" namespace
./infra/dev-install/install.sh -p "${params_file}" gateway

# 2. Realm: creates/updates ONLY this instance's suffixed clients and their
#    redirect URIs in the shared realm (the dev instance's are untouched).
./infra/dev-install/install.sh -p "${params_file}" realm

# 3. Relay the gateway client secret and enable gateway OIDC; then the
#    console secrets and the console release itself.
./infra/dev-install/install.sh -p "${params_file}" oidc-secret oidc-enable
./infra/dev-install/install.sh -p "${params_file}" console-secrets console

# 4. Gateway settings, provider profiles, verify.
./infra/dev-install/install.sh -p "${params_file}" settings profiles verify

# 5. The check: console health/ready/login redirect, gateway OIDC, the three
#    suffixed clients, and the six provider profiles.
./infra/dev-install/check-stable.sh -p "${params_file}"
CMDS
}

main "$@"
