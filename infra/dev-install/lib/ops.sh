#!/usr/bin/env bash
# lib/ops.sh — the `profiles` and `settings` steps and the `status` check
# used by `verify` (#118, #112), plus the one-off `orphans` sweep (#176)
# and the `credential-profiles` converge (#191; neither is ever called by
# `install.sh` or `verify`). Each shells out to the backend's own ops CLI
# inside the console pod (`node apps/backend/dist/ops/cli.js
# <orphans|credential-profiles|settings|profiles|status>`, built in
# parallel by #115's workflow) — this script never talks to the gateway
# directly and never prints a profile body, config value or env (the
# CLI's own contract; we only relay its stdout). #80 (ADR-014 amended):
# the `templates` step is gone — every agent sandbox is created inline
# (`agents/runtime.ts`), so there is nothing left to seed.

ops_exec() {
  oc -n "$NS" exec -i deploy/agents-jukebox-console -c console -- \
    node apps/backend/dist/ops/cli.js "$@"
}

# #191 — the relayed credentials' `aj-*` platform profiles converge with
# `ops_exec credential-profiles` (ids/counts, exit 1 on any failed profile,
# no stdin/flags). Operator-only, never wired into install.sh, verify or
# console startup. Runbook:
# docs/architecture/deployment.md § Re-converging relayed credential profiles.

# #176 — one-off operator tool, NEVER part of install.sh/verify: list
# (dry run) or delete (`--delete`) relay providers/profiles left in the
# gateway by pre-#176 agent deletes. Runbook:
# docs/architecture/deployment.md § Operator runbook: orphaned relay providers.
ops_orphans() {
  ops_exec orphans "$@"
}

# Substitutes the MaaS host placeholder (`maas.invalid`) in every repo
# profile YAML and converts the lot to the seven-element JSON array the ops
# CLI's `profiles` and `status` subcommands both read on stdin. No profile
# value here is secret (profiles carry env var NAMES only, never credential
# material — invariant 3). Shared by `step_profiles` and `ops_status` so
# `status` diffs the same desired bundle `profiles` would converge to —
# otherwise a converged install still fails `status` for want of its input.
#
# #230/#424 — when MAAS_PROXY_ENABLED=true the substitution ALSO rewrites
# the ccbox and cxbox profiles' endpoints to the proxy Route host with
# `path: /maas/v1/**` (those two; the other three inference profiles keep
# `<MAAS_HOST>` and `/v1/**`). The cxbox shim prefers the proxy base for
# codex's Responses path (#125).
# Off: the bundle is byte-identical to the pre-#230 render.
profile_bundle() {
  local repo f proxy_host='' proxy='false'
  if maas_proxy_enabled; then
    proxy='true'
    proxy_host="$(maas_proxy_host_value)"
  fi
  repo="$(repo_root)"
  for f in "$repo"/infra/openshell/profiles/*.yaml; do
    yq -o=json "$f" | jq --arg h "$MAAS_HOST" --arg ph "$proxy_host" --argjson proxy "$proxy" '
      walk(if type == "string" then gsub("maas\\.invalid"; $h) else . end)
      | if $proxy and (.id == "m8-ccbox-claude-maas" or .id == "m8-cxbox-codex-maas")
        then (.endpoints |= map(if .host == $h then (.host = $ph | .path = "/maas/v1/**") else . end))
        else . end'
  done | jq -s .
}

# #112 — converge the gateway-global policy-advisor settings
# (`agent_policy_proposals_enabled=true`, `proposal_approval_mode=manual`)
# through the console pod's service credential. Ids/counts/revision only;
# residual drift exits 1. P1 (2026-12-03) proved the service principal may
# perform the global write, so this step CONVERGES. The read-only fallback
# for a deployment whose principal is refused is `settings --check` (no
# write, exit 1 on drift), documented in deployment.md § 9 — deliberately
# not wired here (ship exactly one branch).
step_settings() {
  log "==> step: settings"
  ops_exec settings
}

step_profiles() {
  log "==> step: profiles"
  profile_bundle | ops_exec profiles
}

# Used by `verify`. Feeds the same desired profile bundle `step_profiles`
# converges to, so `status` reports content drift, not just id presence.
# Prints the CLI's own summary and propagates its exit code (0 = 7/7 and
# 7/7, non-zero otherwise — the CLI's own contract).
ops_status() {
  profile_bundle | ops_exec status
}
