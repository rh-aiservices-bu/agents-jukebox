#!/usr/bin/env bash
# install.sh — reproducible dev-environment install recipe (#118): one
# namespace holding a Keycloak realm (reconciled through the admin API,
# never `partialImport` — that regenerates client UUIDs/secrets), a gateway
# release, a console release and seven platform provider profiles. Every
# agent sandbox is created inline at runtime (#80, ADR-014 amended) — there
# is no sandbox template step anymore. Every step converges (GET/merge/PUT,
# or `helm upgrade
# --install`) and prints "unchanged" when a second run finds nothing to
# do — `./install.sh all` twice in a row with no diffs is the idempotency
# test (ADR-014).
#
# Usage: install.sh [-p PARAMS_FILE] <check|list|all|STEP...>
#   list   — print the ordered steps and exit; needs no params file or cluster.
#   check  — read-only preflight; lists every failure found, then exits 1.
#   all    — runs every ordered step top to bottom, then always prints a
#            pointer to providers.md (no values) — provider credentials
#            are never this script's concern (invariant 3, ADR-012).
#   STEP…  — run one or more named steps directly, in the order given.
#
# Steps, in order: check, namespace, controller, gateway, realm,
# oidc-secret, oidc-enable, console-secrets, console, settings, profiles,
# verify.
#
# Params file: allowlisted KEY=value pairs, never `source`d (lib/common.sh
# parses it line by line). Default path: <repo>/logs/dev-install/${AJ_NS}.env
# — gitignored; set AJ_NS, or pass -p PARAMS_FILE. See params.env.example
# for every key.
#
# Secret rules (ADR-014): no secret value is ever a script argument,
# ever printed to stdout/stderr, ever written to a file this repo tracks,
# and never lands in $TMPD or shell history. The Keycloak admin password,
# the gateway client secret, the generated console/PG secrets and the
# flag-gated console OIDC client secret all flow by pipe, /dev/stdin or
# process substitution only. The secrets this
# recipe persists to disk — the generated test-user passwords, one per
# TEST_USER/TEST_USERS_NONADMIN username — go to 0600 files under
# logs/credentials/dev-install/ (gitignored); only their paths are ever
# printed. This script never takes a secret as an argument or an
# env var, and provider credentials are never its concern at all — see
# providers.md, run by the user in their own shell.
set -euo pipefail
umask 077

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")" && pwd)
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/lib/common.sh"

# Refuse to run under xtrace — `set -x` would trace every secret-bearing
# pipe stage straight to stderr. Checked as early as possible, right after
# `die` becomes available.
case "$-" in
  *x*) die "do not run with set -x (would trace secrets)" ;;
esac
unset BASH_XTRACEFD

# shellcheck source=infra/dev-install/lib/cluster.sh disable=SC1091
source "$SCRIPT_DIR/lib/cluster.sh"
# shellcheck source=infra/dev-install/lib/keycloak.sh disable=SC1091
source "$SCRIPT_DIR/lib/keycloak.sh"
# shellcheck source=infra/dev-install/lib/ops.sh disable=SC1091
source "$SCRIPT_DIR/lib/ops.sh"

ALL_STEPS=(check namespace controller gateway realm oidc-secret oidc-enable console-secrets console settings profiles verify)
VALID_STEPS=(check namespace controller gateway realm oidc-secret oidc-enable console-secrets console settings profiles verify)

usage() {
  cat <<EOF
Usage: install.sh [-p PARAMS_FILE] <check|list|all|STEP...>

Steps, in order:
$(printf '  %s\n' "${ALL_STEPS[@]}")

Default params file: <repo>/logs/dev-install/\${AJ_NS}.env
(set AJ_NS, or pass -p PARAMS_FILE). See params.env.example.
EOF
}

is_valid_step() {
  local name="$1" s
  for s in "${VALID_STEPS[@]}"; do
    [ "$s" = "$name" ] && return 0
  done
  return 1
}

run_step() {
  local name="$1" fn
  fn="step_${name//-/_}"
  declare -F "$fn" >/dev/null || die "no implementation for step: $name"
  "$fn"
}

print_provider_pointer() {
  cat <<'EOF'

Providers are user-supplied credentials and are never created by this
script (invariant 3, ADR-012). Once the console Deployment above is
Available, run the steps in infra/dev-install/providers.md yourself, in
your own shell — then re-run: ./install.sh all
EOF
}

run_all() {
  local s
  for s in check namespace controller gateway realm oidc-secret oidc-enable console-secrets console settings; do
    run_step "$s"
  done
  # step_console's own `oc rollout status` already blocks until the
  # Deployment is Available (or times out), so by the time we get here
  # console_available is true on any successful run — the old "stop and
  # print the pointer only if NOT yet Available" branch never actually
  # fired, and the operator never saw where to go set up providers
  # (review finding S1). Run profiles/verify regardless (they don't need
  # providers to exist), then print the pointer unconditionally at the
  # end, every time, as a plain reminder of where providers live.
  for s in profiles verify; do
    run_step "$s"
  done
  print_provider_pointer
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

  if [ "$#" -eq 0 ]; then
    usage >&2
    exit 1
  fi

  local cmd="$1"
  shift

  if [ "$cmd" = "list" ]; then
    printf '%s\n' "${ALL_STEPS[@]}"
    exit 0
  fi

  if [ -z "$params_file" ]; then
    [ -n "${AJ_NS:-}" ] || die "no -p PARAMS_FILE given and AJ_NS is not set; cannot locate the default params file"
    params_file="$(params_file_path "$AJ_NS")"
  fi
  load_params "$params_file"
  # Every step below talks to the cluster; fail loud now rather than
  # answering with misleading per-item failures (#95).
  require_cluster_session

  case "$cmd" in
    all)
      run_all
      ;;
    *)
      local steps=("$cmd" "$@") s
      for s in "${steps[@]}"; do
        is_valid_step "$s" || die "unknown command/step: $s"
      done
      for s in "${steps[@]}"; do
        run_step "$s"
      done
      ;;
  esac
}

main "$@"
