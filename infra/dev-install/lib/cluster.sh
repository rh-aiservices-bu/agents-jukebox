#!/usr/bin/env bash
# lib/cluster.sh — the cluster-facing steps (#118): check, namespace,
# controller, gateway, oidc-enable, console-secrets, console,
# verify. Every mutating step has an explicit "unchanged" path (contracts
# §3 idempotency) and never writes a secret value anywhere but a pipe,
# `/dev/stdin` or the two gitignored logs/ paths `lib/common.sh` defines.

# --- check -------------------------------------------------------------------

_check_tool_version_ok() {
  # helm >= 3.14
  local hv
  hv=$(helm version --short 2>/dev/null | sed -E 's/^v//; s/\+.*//')
  awk -F. -v v="$hv" 'BEGIN {
    split(v, p, ".");
    exit !((p[1] > 3) || (p[1] == 3 && p[2] >= 14))
  }'
}

step_check() {
  log "==> step: check"
  # `"${failures[@]}"`/`"${warnings[@]}"` on a still-empty array is only
  # safe under `set -u` on bash >= 4.4 (pre-4.4 raises "unbound variable"
  # even for an explicitly `local x=()`-declared array). This repo's CI
  # and the dev-install operator image are both bash 5.x, but the `for w
  # in "${warnings[@]:-}"` below keeps the `:-` fallback anyway, belt and
  # suspenders, since it costs nothing; the `failures` loops further down
  # are always behind an explicit `${#failures[@]} -gt 0` count check
  # first, which sidesteps the question entirely.
  local failures=() warnings=() tool

  for tool in oc helm jq yq curl base64 sha256sum diff; do
    command -v "$tool" >/dev/null 2>&1 || failures+=("missing tool: $tool")
  done

  if command -v helm >/dev/null 2>&1 && ! _check_tool_version_ok; then
    failures+=("helm >= 3.14 required ($(helm version --short 2>/dev/null))")
  fi
  if command -v yq >/dev/null 2>&1 && ! yq --version 2>&1 | grep ' v4\.' >/dev/null; then
    failures+=("yq v4 required ($(yq --version 2>&1))")
  fi

  if command -v oc >/dev/null 2>&1; then
    oc auth can-i '*' '*' --all-namespaces >/dev/null 2>&1 ||
      failures+=("current oc session lacks cluster-admin ('oc auth can-i * * --all-namespaces' failed)")

    oc -n "$KEYCLOAK_NAMESPACE" get secret keycloak-initial-admin >/dev/null 2>&1 ||
      failures+=("secret keycloak-initial-admin not found in namespace $KEYCLOAK_NAMESPACE")

    oc get storageclass "$STORAGE_CLASS_RWO" >/dev/null 2>&1 ||
      failures+=("storage class not found: $STORAGE_CLASS_RWO")

    # #401 — validate the class the agent volumes will actually use. Empty
    # AGENT_VOLUME_STORAGE_CLASS means the cluster's default class; the
    # binding-mode check only applies when the backend will wait for Bound at
    # create time (Immediate). A WaitForFirstConsumer class is fine — the
    # wait moves to the first start.
    local agent_class="${AGENT_VOLUME_STORAGE_CLASS:-}" agent_binding_mode=""
    if [ -n "$agent_class" ]; then
      oc get storageclass "$agent_class" >/dev/null 2>&1 ||
        failures+=("storage class not found: $agent_class (AGENT_VOLUME_STORAGE_CLASS)")
      agent_binding_mode=$(oc get storageclass "$agent_class" -o jsonpath='{.volumeBindingMode}' 2>/dev/null) || true
    else
      agent_class=$(oc get storageclass -o jsonpath='{range .items[?(@.metadata.annotations.storageclass\.kubernetes\.io/is-default-class=="true")]}{.metadata.name}{"\n"}{end}' 2>/dev/null | head -n1) || true
      [ -n "$agent_class" ] ||
        failures+=("no default storage class and AGENT_VOLUME_STORAGE_CLASS is empty — set AGENT_VOLUME_STORAGE_CLASS")
      if [ -n "$agent_class" ]; then
        agent_binding_mode=$(oc get storageclass "$agent_class" -o jsonpath='{.volumeBindingMode}' 2>/dev/null) || true
      fi
    fi
    if [ "$AGENT_VOLUME_BINDING_MODE" = "Immediate" ] && [ -n "$agent_binding_mode" ] &&
      [ "$agent_binding_mode" != "Immediate" ]; then
      failures+=("agent volume class $agent_class must use volumeBindingMode Immediate (AGENT_VOLUME_BINDING_MODE=Immediate), or set AGENT_VOLUME_BINDING_MODE=WaitForFirstConsumer")
    fi

    local node pressure allocatable bytes
    while IFS= read -r node; do
      [ -z "$node" ] && continue
      # `|| true`: a transient per-node query failure (RBAC hiccup, node
      # gone since the enumeration above) must not abort the whole `check`
      # step under `set -e` — it's one line of diagnostics among many,
      # same reasoning as F3 below.
      pressure=$(oc get node "$node" -o jsonpath='{range .status.conditions[?(@.type=="DiskPressure")]}{.status}{end}' 2>/dev/null) || true
      if [ "$pressure" = "True" ]; then
        warnings+=("node $node reports DiskPressure=True — pre-pull harness images one at a time (lessons.md)")
      fi
      allocatable=$(oc get node "$node" -o jsonpath='{.status.allocatable.ephemeral-storage}' 2>/dev/null) || true
      if [ -n "$allocatable" ] && command -v numfmt >/dev/null 2>&1; then
        bytes=$(numfmt --from=iec "$allocatable" 2>/dev/null || echo 0)
        if [ "${bytes:-0}" -gt 0 ] && [ "$bytes" -lt $((60 * 1024 * 1024 * 1024)) ]; then
          warnings+=("node $node ephemeral-storage allocatable < 60Gi ($allocatable) — pre-pull harness images one at a time (lessons.md)")
        fi
      fi
    done < <(oc get nodes -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' 2>/dev/null)
  fi

  if command -v curl >/dev/null 2>&1; then
    local disco issuer want_issuer
    if disco=$(curl -sf "${KEYCLOAK_URL}/realms/${REALM}/.well-known/openid-configuration" 2>/dev/null); then
      issuer=$(printf '%s' "$disco" | jq -r '.issuer // empty')
      want_issuer="${KEYCLOAK_URL}/realms/${REALM}"
      [ "$issuer" = "$want_issuer" ] ||
        failures+=("realm $REALM issuer mismatch: got '$issuer', want '$want_issuer'")
    else
      warnings+=("realm $REALM not reachable yet at ${KEYCLOAK_URL} (expected before the 'realm' step runs)")
    fi

    # Replaces G1's silent failure: confirm the console tag actually
    # exists before any helm upgrade references it.
    curl -sfI -H 'Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
      "https://quay.io/v2/rh-aiservices-bu/agents-jukebox/manifests/${CONSOLE_TAG}" >/dev/null 2>&1 ||
      failures+=("CONSOLE_TAG not found in quay.io/rh-aiservices-bu/agents-jukebox: $CONSOLE_TAG")
  fi

  local w f
  for w in "${warnings[@]:-}"; do
    [ -n "$w" ] && log "warning: $w"
  done

  if [ "${#failures[@]}" -gt 0 ]; then
    for f in "${failures[@]}"; do
      log "check failed: $f"
    done
    exit 1
  fi
  log "unchanged"
}

# --- namespace ---------------------------------------------------------------

# Sets the global NS_UID from the namespace's SCC uid-range annotation.
# Idempotent: callable from any step that needs NS_UID without re-running
# `namespace` first.
ensure_ns_uid() {
  if [ -z "${NS_UID:-}" ]; then
    local range
    # The bracket-quoted form (`annotations['openshift.io/sa.scc.uid-range']`)
    # reads as valid Go-template jsonpath syntax but returns empty against
    # oc 4.22.18 — verified: it only ever matched by accident on older oc
    # versions. The escaped-dot form is the one that actually resolves a
    # dotted annotation key on 4.22.18.
    range=$(oc get namespace "$NS" -o jsonpath='{.metadata.annotations.openshift\.io/sa\.scc\.uid-range}' 2>/dev/null)
    [ -n "$range" ] || die "namespace $NS has no openshift.io/sa.scc.uid-range annotation yet; run 'namespace' first"
    NS_UID="${range%%/*}"
  fi
}

step_namespace() {
  log "==> step: namespace"
  if oc get namespace "$NS" >/dev/null 2>&1; then
    log "unchanged"
  else
    oc create namespace "$NS"
    log "created namespace $NS"
  fi
  ensure_ns_uid
}

# --- controller --------------------------------------------------------------

step_controller() {
  log "==> step: controller"
  _ensure_cache_dir
  local file="$CACHE_DIR/sandbox.yaml"
  if [ ! -f "$file" ]; then
    curl -sfL -o "$file" "$SANDBOX_URL" || {
      rm -f "$file"
      die "download failed: $SANDBOX_URL"
    }
  fi
  if ! echo "${SANDBOX_SHA256}  ${file}" | sha256sum -c - >/dev/null 2>&1; then
    rm -f "$file"
    die "sha256 mismatch for sandbox.yaml (pin: $SANDBOX_SHA256)"
  fi

  # Decide with a read-only diff first (F4): `oc apply --server-side`
  # always reports `serverside-applied`, never `unchanged` — every run
  # re-owns the same fields it already owns, even with no spec change —
  # which broke this step's idempotency contract and re-wrote
  # managedFields (dropping any prior field manager, e.g.
  # kubectl-client-side-apply) on every `all` run. `oc diff
  # --server-side` follows `diff(1)`'s own convention: exit 0 = no diff,
  # 1 = a diff, anything else = an error evaluating the diff. This also
  # means a controller someone else installed is never re-owned when its
  # spec already matches ours.
  local diff_out diff_status=0
  if oc get namespace agent-sandbox-system >/dev/null 2>&1; then
    diff_out=$(oc diff --server-side --field-manager=agents-jukebox-dev-install -f "$file" 2>&1) || diff_status=$?
  else
    # R2: on a fresh cluster, agent-sandbox-system doesn't exist yet.
    # `oc diff --server-side` tries to fetch live state for every
    # namespaced object sandbox.yaml creates INSIDE that namespace to
    # compute the diff, and that GET 404s the moment the namespace
    # itself is missing — "Error from server (NotFound): namespaces
    # ... not found", exit 2, not a clean "no live object" per item.
    # There is nothing to diff against before anything has ever been
    # applied, so skip the diff and go straight to the apply.
    diff_status=1
  fi

  case "$diff_status" in
    0)
      log "unchanged"
      ;;
    1)
      local out status=0
      out=$(oc apply --server-side --field-manager=agents-jukebox-dev-install -f "$file" 2>&1) || status=$?
      if [ "$status" -ne 0 ]; then
        if printf '%s' "$out" | grep -qi 'conflict' && printf '%s' "$out" | grep -qi 'mozilla'; then
          log "warning: Mozilla field-manager conflict on apply (lessons.md G6) — retrying with --force-conflicts"
          out=$(oc apply --server-side --field-manager=agents-jukebox-dev-install --force-conflicts -f "$file" 2>&1) ||
            die "oc apply --force-conflicts failed:${out:+$'\n'}$out"
        else
          die "oc apply failed:${out:+$'\n'}$out"
        fi
      fi
      printf '%s\n' "$out"
      ;;
    *)
      die "oc diff --server-side failed (exit $diff_status):${diff_out:+$'\n'}$diff_out"
      ;;
  esac

  oc -n agent-sandbox-system rollout status deploy/agent-sandbox-controller --timeout=5m
}

# --- gateway / oidc-enable ---------------------------------------------------

_gateway_chart_tgz() {
  local tgz want
  _ensure_cache_dir
  want="${GATEWAY_CHART_NAME}-${GATEWAY_CHART_VERSION}.tgz"
  tgz=$(find "$CACHE_DIR" -maxdepth 1 -name "$want" -print -quit 2>/dev/null)
  if [ -z "$tgz" ]; then
    # R3: this whole function's stdout is what the caller captures
    # (`tgz="$(_gateway_chart_tgz)"`) — helm 4 prints "Pulled: …" /
    # "Digest: …" on its OWN stdout, which without redirection becomes
    # part of that capture too, so `$tgz` ends up as those two lines
    # plus the real path and every later `helm upgrade -f values
    # "$release" "$tgz"` dies with "invalid chart URL format: Pulled:
    # …". Send it to stderr instead — still visible, never captured.
    helm pull "$GATEWAY_CHART_REF" --version "$GATEWAY_CHART_VERSION" -d "$CACHE_DIR" >&2
    tgz=$(find "$CACHE_DIR" -maxdepth 1 -name "$want" -print -quit 2>/dev/null)
  fi
  [ -n "$tgz" ] || die "helm pull did not produce the expected gateway chart tgz"
  if ! echo "${GATEWAY_CHART_TGZ_SHA256}  ${tgz}" | sha256sum -c - >/dev/null 2>&1; then
    rm -f "$tgz"
    die "sha256 mismatch for the gateway chart tgz (pin: $GATEWAY_CHART_TGZ_SHA256)"
  fi
  printf '%s\n' "$tgz"
}

# Gateway values. `with_oidc=0` is the base, mTLS-only block `gateway`
# converges to on a fresh release (so a typo'd issuer never comes up
# auth-enabled on the first try); `with_oidc=1` is what `oidc-enable`
# converges to afterward. fsGroup/runAsUser are null: under helm 4.2.2 a
# `roles_claim: ""` value renders empty TOML keys, and nulling
# fsGroup/runAsUser removes those keys entirely rather than rendering them
# empty (Facts).
_write_gateway_values() {
  local path="$1" with_oidc="$2" issuer
  # #145: the console calls the gateway as ONE service principal, so every
  # user's create/start/stop draws the same per-caller admission bucket.
  # 10 000 is ~10x a realistic dev-cluster daily budget for one principal
  # and 100x below the gateway's 1 000 000 ceiling. The nested map is the
  # only shape the chart's gatewayConfig serializer accepts: a dotted
  # scalar top-level key fails the render ("must be a map, got float64").
  local admission_limit=10000
  if [ "$with_oidc" = "1" ]; then
    issuer="${KEYCLOAK_URL}/realms/${REALM}"
    write_values_file "$path" <<EOF
podSecurityContext:
  fsGroup: null
securityContext:
  runAsUser: null
server:
  drivers:
    kubernetes:
      allowDriverConfig: true
      resourceAdmission:
        enabled: true
gatewayConfig:
  openshell.gateway:
    mutation_admission_limit_per_caller: ${admission_limit}
    # #320 — #113's /apps proxy resolves an exposed service through the
    # gateway, so gateway-mediated service routing must be on. The 0.1.10
    # chart disables it for Kubernetes by default, and an exposed service
    # then has an empty applicationUrl (the console answers 503
    # app_unavailable and never dials).
    enable_gateway_service_routing: true
  openshell.gateway.oidc:
    issuer: "${issuer}"
    audience: $(client_id_gateway)
    roles_claim: ""
    admin_role: ""
    user_role: ""
EOF
  else
    write_values_file "$path" <<EOF
podSecurityContext:
  fsGroup: null
securityContext:
  runAsUser: null
server:
  drivers:
    kubernetes:
      allowDriverConfig: true
      resourceAdmission:
        enabled: true
gatewayConfig:
  openshell.gateway:
    mutation_admission_limit_per_caller: ${admission_limit}
    # #320 — see the OIDC branch above; both branches must carry it.
    enable_gateway_service_routing: true
EOF
  fi
}

# True if the live `openshell` release's values already carry our OIDC
# config block — i.e. `oidc-enable` has already converged it once before.
_gateway_oidc_enabled_live() {
  helm get values openshell -n "$NS" -o json 2>/dev/null |
    jq -e '(."gatewayConfig"."openshell.gateway.oidc".issuer // "") | length > 0' >/dev/null 2>&1
}

# `gateway` and `oidc-enable` used to converge the SAME release to two
# DIFFERENT values files (one without the OIDC block, one with it), so
# every `all` run cost two helm revisions and two pod restarts even when
# nothing had actually changed (review finding B2). The fix: `gateway`
# only writes the no-OIDC values on a release that isn't already
# OIDC-enabled; once `oidc-enable` has run, re-running `gateway` (directly
# or via `all`) converges to the SAME with-OIDC values already live, so
# `helm_converge` finds it unchanged instead of reverting and re-applying.
step_gateway() {
  log "==> step: gateway"
  local tgz values with_oidc=0
  tgz="$(_gateway_chart_tgz)"
  values="$(values_file_path gateway-values.yaml)"
  _gateway_oidc_enabled_live && with_oidc=1
  _write_gateway_values "$values" "$with_oidc"
  helm_converge openshell "$tgz" "$values"
  oc -n "$NS" rollout status statefulset/openshell --timeout=10m
}

step_oidc_enable() {
  log "==> step: oidc-enable"
  local tgz values
  tgz="$(_gateway_chart_tgz)"
  values="$(values_file_path gateway-values.yaml)"
  _write_gateway_values "$values" 1
  helm_converge openshell "$tgz" "$values"
  oc -n "$NS" rollout status statefulset/openshell --timeout=10m
  # Not `grep -q`: under `set -o pipefail`, `-q` exits the moment it finds
  # the match, so `oc logs` (which can be thousands of lines on a
  # long-running gateway) gets SIGPIPE on the rest of its output, and
  # pipefail reports that SIGPIPE (141) as the pipeline's status even
  # though the match WAS found — dying on a perfectly healthy gateway.
  # Dropping `-q` makes grep drain the whole pipe before exiting, so `oc
  # logs` always exits 0 and the pipeline status is grep's alone.
  oc -n "$NS" logs statefulset/openshell 2>/dev/null | grep 'OIDC authentication enabled' >/dev/null ||
    die "gateway log does not show 'OIDC authentication enabled' after the OIDC-mode upgrade"
}

# --- console-secrets ----------------------------------------------------------

_ensure_console_secret() {
  local name="$1" key="$2" len="$3"
  local existing
  # `|| true`: on a fresh namespace the secret legitimately doesn't exist
  # yet, so `oc get secret` exits non-zero (the whole point of this
  # step); without `|| true` the assignment itself fails and `set -e`
  # kills the script right here, with no message — the `2>/dev/null`
  # above means not even oc's own stderr survives to explain why.
  existing=$(oc -n "$NS" get secret "$name" -o jsonpath="{.data.${key}}" 2>/dev/null) || true
  if [ -n "$existing" ]; then
    local trailing length
    trailing=$(printf '%s' "$existing" | base64 -d | tail -c1 | wc -l)
    length=$(printf '%s' "$existing" | base64 -d | wc -c)
    log "unchanged ($name/$key: length=$length trailing-newline=$trailing)"
    return 0
  fi
  rand_secret "$len" | secret_apply "$name" "$key"
  log "created $name ($key, length $len)"
}

step_console_secrets() {
  log "==> step: console-secrets"
  _ensure_console_secret agents-jukebox-postgresql password 48
  _ensure_console_secret agents-jukebox-session session-secret 64
}

# --- console -------------------------------------------------------------------

# #255 — the console.auth.clientSecret block. Constant strings, no YAML
# 1.1 boolean words, so no quoting is needed (unlike #107's CA writer).
# Starts with a newline and ends without one: the call site appends this
# to the end of its own heredoc line, so the flag-off render is
# byte-identical to the pre-#255 file (no leftover blank line).
_console_client_secret_values() {
  console_client_confidential || return 0
  printf '\n%s\n%s\n%s' \
    '    clientSecret:' \
    '      secretName: agents-jukebox-console-client' \
    '      secretKey: client-secret'
}

# #627 — console.auth.allowedGroups. Empty = no line at all, so the values
# file stays byte-identical to the pre-#627 render.
_console_allowed_groups_values() {
  [ -n "${CONSOLE_ALLOWED_GROUPS:-}" ] || return 0
  printf '\n    allowedGroups: "%s"' "$CONSOLE_ALLOWED_GROUPS"
}

# #285 — the console's OIDC client id. Flag on: the dedicated confidential
# web client (#255's D8(b) fallback), so the shared public
# agents-jukebox-console client keeps the CLI device grant. Flag off: the
# public client, byte-identical to the pre-#285 render.
_console_auth_client_id() {
  if console_client_confidential; then
    client_id_console_web
  else
    client_id_console
  fi
}

# #230 — the opt-in MaaS Anthropic proxy block of the console values file.
# Off: `enabled: false` only (the chart's default, so the object set is
# unchanged). On: the host from MAAS_PROXY_HOST or the APPS_DOMAIN-derived
# default — the chart's Route renders it as `spec.host` and computes the
# shared-env JUKEBOX_ANTHROPIC_BASE_URL from the same value.
_maas_proxy_values() {
  local host=''
  if maas_proxy_enabled; then host="$(maas_proxy_host_value)"; fi
  printf '%s\n' \
    'maasProxy:' \
    "  enabled: ${MAAS_PROXY_ENABLED:-false}" \
    "  host: \"${host}\""
}

step_console() {
  log "==> step: console"
  resolve_public_url
  ensure_ns_uid

  local chart_dir issuer values
  chart_dir="$(repo_root)/infra/helm/agents-jukebox"
  issuer="${KEYCLOAK_URL}/realms/${REALM}"
  values="$(values_file_path console-values.yaml)"

  # #255 — `realm` owns the Secret's creation; refuse to render a mount for
  # a Secret that does not exist yet (out-of-order `install.sh console`).
  # Only absence is checked here; staleness (a Secret left by an earlier
  # install) is healed by `realm`, which owns the value.
  if console_client_confidential &&
    ! oc -n "$NS" get secret agents-jukebox-console-client >/dev/null 2>&1; then
    die "console: CONSOLE_CLIENT_CONFIDENTIAL=true needs Secret agents-jukebox-console-client holding agents-jukebox-console-web's client secret; run 'install.sh realm console' (the 'realm' step owns the value)"
  fi

  write_values_file "$values" <<EOF
console:
  image:
    tag: "${CONSOLE_TAG}"
  openshell:
    gatewayUrl: "https://openshell.${NS}.svc.cluster.local:8080"
    oidc:
      issuer: "${issuer}"
      clientId: $(client_id_gateway)
      audience: $(client_id_gateway)
      secretName: agents-jukebox-oidc
      secretKey: client-secret
  podSecurityContext:
    fsGroup: ${NS_UID}
  auth:
    issuer: "${issuer}"
    clientId: $(_console_auth_client_id)
    publicUrl: "${PUBLIC_URL}"$(_console_client_secret_values)$(_console_allowed_groups_values)
agentVolumes:
  storageClass: "${AGENT_VOLUME_STORAGE_CLASS}"
  accessMode: "${AGENT_VOLUME_ACCESS_MODE}"
  bindingMode: "${AGENT_VOLUME_BINDING_MODE}"
agentLimits:
  maxPerUser: ${AGENT_MAX_PER_USER}
  maxKeptVolumesPerUser: ${AGENT_MAX_KEPT_VOLUMES_PER_USER}
storageQuota:
  enabled: ${STORAGE_QUOTA_ENABLED}
  persistentVolumeClaims: ${STORAGE_QUOTA_PVCS}
  requestsStorage: "${STORAGE_QUOTA_STORAGE}"
postgresql:
  persistence:
    storageClass: "${STORAGE_CLASS_RWO}"
  networkPolicy:
    enabled: ${POSTGRESQL_NETWORK_POLICY_ENABLED}
$(_maas_proxy_values)
# #70 — the two MaaS inference shared-env keys (ADR-006 channel 1); the
# backend derives each harness's native env from them inline, at agent
# sandbox create time (#80, apps/backend/src/launch/inference-env.ts via
# agents/runtime.ts). Helm deep-merges maps, so the chart's
# sharedEnv.data.TZ default is kept alongside these.
sharedEnv:
  data:
    JUKEBOX_LLM_BASE_URL: "https://${MAAS_HOST}/v1"
    JUKEBOX_LLM_MODEL: "${MAAS_MODEL}"
EOF

  # #107 — optional private CA for an external PostgreSQL. Set through the
  # params file (not --set): helm_converge runs --reset-values, so a manual
  # --set is erased on the next install. The writer does the YAML quoting
  # and the key-without-name guard; it is a no-op when the name is empty.
  write_postgresql_ca_values "$values"

  if [ -n "${CONSOLE_DIGEST:-}" ]; then
    yq -i ".console.image.digest = \"${CONSOLE_DIGEST}\"" "$values"
  fi

  helm_converge agents-jukebox "$chart_dir" "$values"
  oc -n "$NS" rollout status deploy/agents-jukebox-console --timeout=10m

  # #230 — with the proxy on, this step is only done when the endpoint it
  # just published works: its Deployment must roll out and its Route must be
  # Admitted (a host the router cannot serve fails here, not at ccbox
  # connect time).
  if maas_proxy_enabled; then
    local admitted
    oc -n "$NS" rollout status deploy/agents-jukebox-maas-proxy --timeout=10m
    admitted=$(oc -n "$NS" get route agents-jukebox-maas-proxy -o jsonpath='{.status.ingress[0].conditions[?(@.type=="Admitted")].status}' 2>/dev/null) || true
    [ "$admitted" = "True" ] ||
      die "console: route agents-jukebox-maas-proxy is not Admitted (got '${admitted:-<none>}') — check maasProxy.host against the cluster's apps domain and the router logs"
  fi
}

# --- verify --------------------------------------------------------------------

_pods_ready() {
  local ns="$1" not_ready
  not_ready=$(oc -n "$ns" get pods -o json 2>/dev/null |
    jq -r '[.items[] | select(.status.phase != "Succeeded") | select(([.status.conditions[]? | select(.type=="Ready" and .status=="True")] | length) == 0)] | length')
  [ "${not_ready:-1}" = "0" ]
}

step_verify() {
  log "==> step: verify"
  resolve_public_url
  local failures=()

  _pods_ready "$NS" || failures+=("not all pods Ready in namespace $NS")
  _pods_ready agent-sandbox-system || failures+=("not all pods Ready in namespace agent-sandbox-system")

  local route_admitted
  # `|| true`: if the route doesn't exist at all, `oc get route` exits
  # non-zero (NotFound); without `|| true` that kills `verify` under
  # `set -e` instead of letting it collect and report the failure below
  # (same pattern as F3).
  route_admitted=$(oc -n "$NS" get route agents-jukebox -o jsonpath='{.status.ingress[0].conditions[?(@.type=="Admitted")].status}' 2>/dev/null) || true
  [ "$route_admitted" = "True" ] || failures+=("route agents-jukebox not Admitted")

  # Same SIGPIPE-under-pipefail hazard as oidc-enable above — no `-q`.
  oc -n "$NS" logs statefulset/openshell 2>/dev/null | grep 'OIDC authentication enabled' >/dev/null ||
    failures+=("gateway log missing 'OIDC authentication enabled'")

  # A curl TLS failure (self-signed/untrusted Route cert) produces the
  # exact same symptom as a dead host — %{http_code} comes back empty —
  # so the three checks below would otherwise report a bare "<no
  # response>" either way, leaving the operator to guess. Check once,
  # explicitly, and give the real reason (review finding N4).
  _ensure_cache_dir
  local tls_err_file
  tls_err_file=$(mktemp -p "$TMPD")
  if ! curl -sS -o /dev/null "${PUBLIC_URL}/api/health" 2>"$tls_err_file"; then
    if grep -qi 'certificate\|SSL\|TLS' "$tls_err_file"; then
      failures+=("TLS to ${PUBLIC_URL} is not trusted by this host's CA bundle: $(cat "$tls_err_file")")
    fi
  fi

  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' "${PUBLIC_URL}/api/health" 2>/dev/null)
  [ "$code" = "200" ] || failures+=("GET /api/health = ${code:-<no response>}, want 200")

  code=$(curl -s -o /dev/null -w '%{http_code}' "${PUBLIC_URL}/api/ready" 2>/dev/null)
  [ "$code" = "200" ] || failures+=("GET /api/ready = ${code:-<no response>}, want 200 (readiness: the DB must answer, #182)")

  code=$(curl -s -o /dev/null -w '%{http_code}' "${PUBLIC_URL}/api/auth/me" 2>/dev/null)
  [ "$code" = "401" ] || failures+=("GET /api/auth/me = ${code:-<no response>}, want 401")

  code=$(curl -s -o /dev/null -w '%{http_code}' "${PUBLIC_URL}/api/auth/login" 2>/dev/null)
  local location
  location=$(curl -s -D - -o /dev/null "${PUBLIC_URL}/api/auth/login" 2>/dev/null |
    tr -d '\r' | awk -F': ' 'tolower($1)=="location"{print $2; exit}')
  [ "$code" = "302" ] || failures+=("GET /api/auth/login = ${code:-<no response>}, want 302")
  case "$location" in
    "${KEYCLOAK_URL}/realms/${REALM}/"*) ;;
    *) failures+=("GET /api/auth/login Location does not start with ${KEYCLOAK_URL}/realms/${REALM}/: ${location:-<empty>}") ;;
  esac

  # The blueprint's /api/info 401 check has no matching route in the
  # current backend contract: apps/backend/src/auth/routes.ts exposes only
  # the unauthenticated /api/auth/info (mode + login URL, no session
  # data) — there is no /api/info route at all. Recorded rather than
  # silently dropped.
  log "note: skipping /api/info check — apps/backend has no such route (only the unauthenticated /api/auth/info)"

  if ! ops_status; then
    failures+=("ops status: not 7/7 profiles in sync")
  fi

  # #255/#285/#300 — the confidential console mode is only assertable with
  # the flag on; secret-free (web client confidential, Secret key present and
  # byte-equal to the web client's current Keycloak secret, public console
  # client still public).
  if console_client_confidential; then
    if ! _verify_console_client_confidential; then
      failures+=("console confidential mode (CONSOLE_CLIENT_CONFIDENTIAL=true) is not in the expected state: agents-jukebox-console-web must be publicClient=false with Secret agents-jukebox-console-client/client-secret present and byte-equal to the web client's current Keycloak secret, and agents-jukebox-console must stay public for the openshell CLI device grant — run 'install.sh realm console' (the 'realm' step owns the Secret value)")
    fi
  fi

  if [ "${#failures[@]}" -gt 0 ]; then
    local f
    for f in "${failures[@]}"; do
      log "verify failed: $f"
    done
    exit 1
  fi

  log "unchanged"
  cat <<'BANNER'

Manual acceptance (browser):
  1. Open the console Route and sign in via Keycloak SSO.
  2. Confirm GET /api/auth/me shows the admin role.
  3. Create a sandbox from any harness template and watch it reach Ready.
BANNER
}
