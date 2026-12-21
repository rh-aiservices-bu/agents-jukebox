#!/usr/bin/env bash
# lib/chart-values-schema.test.sh — #253/#308 render-time validation of the
# values an operator writes through the recipe: the two env-seeded
# `agentLimits` quota keys and the opt-in `maasProxy` block.
# `values.schema.json` must reject an out-of-range or mistyped value at
# render, naming the key and the bound/kind, while valid values keep
# rendering the same objects; otherwise a bad value renders cleanly and the
# console (or the proxy) crash-loops at boot (their loaders throw).
# Asserted against `helm template`, not `helm lint` exit codes: Helm 4 logs
# a missing required value as INFO, and the render is the portable failure
# proof on Helm 3 and 4 alike. Needs helm (present on the CI runners and
# the dev-install operator image). Standalone, not sourced by install.sh —
# run by hand or from CI:
#
#   infra/dev-install/lib/chart-values-schema.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd -- "$SCRIPT_DIR/../../.." && pwd)
CHART="$ROOT/infra/helm/agents-jukebox"
fail=0

command -v helm >/dev/null 2>&1 || {
  echo "FAIL: helm not found on PATH" >&2
  exit 1
}

# Every render names console.image.tag: the chart ships it as a required "".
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

# expect_rejected <label> <key token> <needle regex> <expected text> <set args...>
# The wording differs between Helm majors (4.2.2: `at
# '/agentLimits/maxPerUser': maximum: got 10,001, want 10,000`; Helm 3:
# `agentLimits.maxPerUser: Must be less than or equal to 10000`), so match
# the key token and the bound/kind, never one exact full string.
expect_rejected() {
  local label=$1 key=$2 needle=$3 want=$4 out
  shift 4
  if out=$(render "$@" 2>&1); then
    echo "FAIL: $label rendered but the schema must reject it:" >&2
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
  if ! printf '%s\n' "$out" | grep -Eq -- "$needle"; then
    echo "FAIL: $label failed but the message does not state $want:" >&2
    dump_captured "$out"
    fail=1
    return
  fi
  echo "ok: $label fails the render naming $key and $want"
}

# expect_renders <label> <set args...>: render into the global `rendered`
# (not stdout, which would run the failure bookkeeping in a subshell).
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

# env_value <rendered> <name>: the env pair's value with quotes stripped, or
# empty when the `- name:` line or its `value:` line is missing.
env_value() {
  printf '%s\n' "$1" | awk -v name="$2" '
    $1 == "-" && $2 == "name:" && $3 == name {
      getline
      if ($1 == "value:") {
        value = $2
        gsub(/"/, "", value)
        print value
        exit
      }
    }'
}

# expect_env <label> <env name> <want>: assert a rendered env pair's value.
expect_env() {
  local label=$1 name=$2 want=$3 got
  got=$(env_value "$rendered" "$name")
  if [ "$got" = "$want" ]; then
    echo "ok: $label renders $name \"$want\""
  else
    echo "FAIL: $label rendered $name '${got:-<absent>}', want \"$want\"" >&2
    fail=1
  fi
}

# expect_env_absent <label> <env name>: assert the env name appears nowhere
# in the render (env pairs are not the only place a name could leak).
expect_env_absent() {
  local label=$1 name=$2
  if printf '%s\n' "$rendered" | grep -qF -- "$name"; then
    echo "FAIL: $label rendered $name but it must be absent" >&2
    fail=1
  else
    echo "ok: $label does not render $name"
  fi
}

# 1-4. an out-of-range bound is rejected for BOTH keys, naming the key and
#      the 0 .. 10000 range before anything is applied.
expect_rejected "maxPerUser above 10000" maxPerUser '10,?000' "the 10000 maximum" \
  --set agentLimits.maxPerUser=10001
expect_rejected "maxPerUser below 0" maxPerUser '([^0-9]|^)0([^0-9]|$)' "the 0 minimum" \
  --set agentLimits.maxPerUser=-1
expect_rejected "maxKeptVolumesPerUser above 10000" maxKeptVolumesPerUser '10,?000' \
  "the 10000 maximum" --set agentLimits.maxKeptVolumesPerUser=10001
expect_rejected "maxKeptVolumesPerUser below 0" maxKeptVolumesPerUser '([^0-9]|^)0([^0-9]|$)' \
  "the 0 minimum" --set agentLimits.maxKeptVolumesPerUser=-1

# 5-8. a non-integer is rejected for BOTH keys: a fractional mantissa and a
#      quoted (typed string) value both name the key and the integer
#      requirement.
expect_rejected "maxPerUser fractional" maxPerUser 'integer' \
  "the integer requirement" --set agentLimits.maxPerUser=2.5
expect_rejected "maxPerUser quoted string" maxPerUser 'integer' \
  "the integer requirement" --set-string agentLimits.maxPerUser=5
expect_rejected "maxKeptVolumesPerUser fractional" maxKeptVolumesPerUser 'integer' \
  "the integer requirement" --set agentLimits.maxKeptVolumesPerUser=2.5
expect_rejected "maxKeptVolumesPerUser quoted string" maxKeptVolumesPerUser 'integer' \
  "the integer requirement" --set-string agentLimits.maxKeptVolumesPerUser=5

# 9-12. the range endpoints render, and the env pairs are unchanged in shape.
if expect_renders "maxPerUser=0" --set agentLimits.maxPerUser=0; then
  expect_env "maxPerUser=0" AGENT_MAX_PER_USER 0
fi
if expect_renders "maxPerUser=10000" --set agentLimits.maxPerUser=10000; then
  expect_env "maxPerUser=10000" AGENT_MAX_PER_USER 10000
fi
if expect_renders "maxKeptVolumesPerUser=0" --set agentLimits.maxKeptVolumesPerUser=0; then
  expect_env "maxKeptVolumesPerUser=0" AGENT_MAX_KEPT_VOLUMES_PER_USER 0
fi
if expect_renders "maxKeptVolumesPerUser=10000" --set agentLimits.maxKeptVolumesPerUser=10000; then
  expect_env "maxKeptVolumesPerUser=10000" AGENT_MAX_KEPT_VOLUMES_PER_USER 10000
fi

# 13. the shipped defaults still render unchanged (the schema constrains
#     only the two keys and does not touch the default output).
if expect_renders "the shipped defaults"; then
  expect_env "the shipped defaults" AGENT_MAX_PER_USER 5
  expect_env "the shipped defaults" AGENT_MAX_KEPT_VOLUMES_PER_USER 5
fi

# 14. an explicit `agentLimits: null` still renders and seeds NO quota env:
#     the template's `default dict` nil-safe path handles a release predating
#     this key, so neither env may appear (the console falls back to its own
#     defaults rather than reading an empty value).
if expect_renders "agentLimits: null (nil-safe)" --set agentLimits=null; then
  expect_env_absent "agentLimits: null (nil-safe)" AGENT_MAX_PER_USER
  expect_env_absent "agentLimits: null (nil-safe)" AGENT_MAX_KEPT_VOLUMES_PER_USER
fi

# 15. a valid `maasProxy` block renders the proxy with the value applied
#     (enabled + host + one non-default integer, read back from the env the
#     Deployment seeds).
if expect_renders "a valid maasProxy block" --set maasProxy.enabled=true \
  --set maasProxy.host=proxy.example.com --set maasProxy.maxInflight=8 \
  --set sharedEnv.data.JUKEBOX_LLM_BASE_URL=https://maas.example.invalid/v1; then
  expect_env "a valid maasProxy block" MAAS_PROXY_MAX_INFLIGHT 8
fi

# 16. the bodyLimitBytes floor renders at 1024 and is rejected at 1023,
#     naming the key and the bound (the proxy's loader refuses anything
#     below it at boot).
if expect_renders "maasProxy.bodyLimitBytes=1024 (floor)" --set maasProxy.enabled=true \
  --set maasProxy.host=proxy.example.com --set maasProxy.bodyLimitBytes=1024 \
  --set sharedEnv.data.JUKEBOX_LLM_BASE_URL=https://maas.example.invalid/v1; then
  expect_env "maasProxy.bodyLimitBytes=1024 (floor)" MAAS_PROXY_MAX_BODY_BYTES 1024
fi
expect_rejected "maasProxy.bodyLimitBytes below 1024" bodyLimitBytes '1,?024' \
  "the 1024 minimum" --set maasProxy.bodyLimitBytes=1023

# 17. a non-integer timeoutSeconds is rejected: the Route template pipes it
#     through `int`, so "5m" would silently render the annotation as "0s".
expect_rejected "maasProxy.timeoutSeconds non-integer" timeoutSeconds 'integer' \
  "the integer requirement" --set-string maasProxy.timeoutSeconds=5m

# 18-19. a port and a host typo are rejected before anything is applied
#        (host must stay a bare DNS hostname; "" is the proxy-off default).
expect_rejected "maasProxy.port below 1" port '([^0-9]|^)1([^0-9]|$)' \
  "the 1 minimum" --set maasProxy.port=0
expect_rejected "maasProxy.host not a bare hostname" host 'pattern' \
  "the hostname pattern" --set-string maasProxy.host=bad_host

# 20-24. #366 — offering image registries. The chart ships the explicit
#        shipped default (the rendered env is auditable), an operator mirror
#        renders, an explicit [] renders the lockdown, an explicit null omits
#        the env (the backend applies its compiled default), and a tag-shaped
#        entry is rejected by the values schema before render.
if expect_renders "offerings.approvedRegistries (shipped default)"; then
  expect_env "offerings.approvedRegistries (shipped default)" OFFERING_APPROVED_REGISTRIES \
    '[\quay.io/rh-aiservices-bu/agents-jukebox-images\]'
fi
if expect_renders "an approvedRegistries mirror" \
  --set-json 'offerings.approvedRegistries=["quay.io/mirror"]'; then
  expect_env "an approvedRegistries mirror" OFFERING_APPROVED_REGISTRIES '[\quay.io/mirror\]'
fi
if expect_renders "approvedRegistries: [] (lockdown)" \
  --set-json 'offerings.approvedRegistries=[]'; then
  expect_env "approvedRegistries: [] (lockdown)" OFFERING_APPROVED_REGISTRIES '[]'
fi
if expect_renders "approvedRegistries: null (backend default)" \
  --set offerings.approvedRegistries=null; then
  expect_env_absent "approvedRegistries: null (backend default)" OFFERING_APPROVED_REGISTRIES
fi
expect_rejected "an approved registry with a tag" approvedRegistries 'pattern' \
  "the registry pattern" --set-json 'offerings.approvedRegistries=["quay.io/repo:latest"]'

# 25-27. #401 — the agent-volume access and binding modes are enums: an
#        unknown spelling fails the render (the backend loader would refuse it
#        at boot), and the shipped single-attach defaults render the env.
expect_rejected "agentVolumes.accessMode unknown" accessMode 'must be one of' \
  "the allowed access modes" --set agentVolumes.accessMode=ReadWrite
expect_rejected "agentVolumes.bindingMode unknown" bindingMode 'must be one of' \
  "the allowed binding modes" --set agentVolumes.bindingMode=FirstConsumer
if expect_renders "the shipped agent-volume defaults"; then
  expect_env "the shipped agent-volume defaults" AGENT_VOLUME_ACCESS_MODE ReadWriteOnce
  expect_env "the shipped agent-volume defaults" AGENT_VOLUME_BINDING_MODE Immediate
fi

# 28-29. #627 — console.auth.allowedGroups: absent from the default render,
#        and a comma-separated value reaches AUTH_ALLOWED_GROUPS intact.
if expect_renders "the shipped defaults (allowed groups)"; then
  expect_env_absent "the shipped defaults" AUTH_ALLOWED_GROUPS
fi
if expect_renders "allowedGroups with two paths" \
  --set-string 'console.auth.allowedGroups=/agents-jukebox-users\,/team/devs'; then
  expect_env "allowedGroups with two paths" AUTH_ALLOWED_GROUPS "/agents-jukebox-users,/team/devs"
fi

exit "$fail"
