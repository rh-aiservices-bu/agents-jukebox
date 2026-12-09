#!/usr/bin/env bash
# lib/chart-telegram-channel.test.sh — #390 (M28 28.5) assertions for the
# OPT-IN Telegram notifications channel: the default render stays
# byte-identical (no object, no TELEGRAM_ env, no new mount), enabling it adds
# exactly ONE dial-out bot Deployment (no Service, no Route), the console
# gains only the service credential key, the bot mounts both keys and has no
# database/gateway/auth env, and the schema rejects every out-of-range value.
# Needs helm + yq + jq (present on the CI runners and the dev-install
# operator image). Standalone, not sourced by install.sh — run by hand or
# from CI:
#
#   infra/dev-install/lib/chart-telegram-channel.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd -- "$SCRIPT_DIR/../../.." && pwd)
CHART="$ROOT/infra/helm/agents-jukebox"
TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
fail=0

for tool in helm yq jq; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "FAIL: $tool not found on PATH" >&2
    exit 1
  }
done

# console.image.tag has no default and is `required`, so every render names
# one.
render_to() {
  local file="$1"
  shift
  helm template agents-jukebox "$CHART" --set console.image.tag=test "$@" >"$file"
}

BOT='agents-jukebox-telegram-bot'
CONSOLE='agents-jukebox-console'

# One env var of a named Deployment.
deployment_env() {
  local file="$1" name="$2" env="$3"
  yq -N ea "select(.kind == \"Deployment\" and .metadata.name == \"$name\") | .spec.template.spec.containers[0].env[] | select(.name == \"$env\") | .value" "$file"
}

deployment_doc() {
  local file="$1" name="$2"
  yq -N ea "select(.kind == \"Deployment\" and .metadata.name == \"$name\")" "$file"
}

# 1. the default render is the pre-#390 object set.
if ! render_to "$TMPD/default.yaml"; then
  echo "FAIL: helm template failed with the default values" >&2
  fail=1
else
  got=$(yq -N ea 'select(.kind == "Deployment") | .metadata.name' "$TMPD/default.yaml" | grep -c .)
  if [ "$got" = "1" ]; then
    echo "ok: the default render has 1 Deployment"
  else
    echo "FAIL: default Deployment count=$got (want 1)" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "StatefulSet") | .metadata.name' "$TMPD/default.yaml" | grep -c .)
  if [ "$got" = "1" ]; then
    echo "ok: the default render has 1 StatefulSet"
  else
    echo "FAIL: default StatefulSet count=$got (want 1)" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "Service") | .metadata.name' "$TMPD/default.yaml" | grep -c .)
  if [ "$got" = "2" ]; then
    echo "ok: the default render has 2 Services"
  else
    echo "FAIL: default Service count=$got (want 2)" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "Route") | .metadata.name' "$TMPD/default.yaml" | grep -c .)
  if [ "$got" = "1" ]; then
    echo "ok: the default render has 1 Route"
  else
    echo "FAIL: default Route count=$got (want 1)" >&2
    fail=1
  fi
  if yq -N ea '.metadata.name' "$TMPD/default.yaml" | grep -q 'telegram'; then
    echo "FAIL: the default render contains an object named *telegram*" >&2
    fail=1
  else
    echo "ok: the default render has no object named *telegram*"
  fi
  if grep -q 'TELEGRAM_' "$TMPD/default.yaml"; then
    echo "FAIL: the default render carries a TELEGRAM_ env or volume" >&2
    fail=1
  else
    echo "ok: the default render carries no TELEGRAM_ material"
  fi
  if yq -N ea 'select(.kind == "Deployment" and .metadata.name == "agents-jukebox-console") | .spec.template.spec.volumes[].name' "$TMPD/default.yaml" | grep -q 'telegram'; then
    echo "FAIL: the default console mounts a telegram volume" >&2
    fail=1
  else
    echo "ok: the default console has no telegram volume"
  fi
fi

# 2. enabling it adds exactly ONE object: the bot Deployment; no Service, no
#    Route.
render_to "$TMPD/on.yaml" --set channels.telegram.enabled=true
if [ -f "$TMPD/on.yaml" ]; then
  got=$(yq -N ea 'select(.kind == "Deployment") | .metadata.name' "$TMPD/on.yaml" | grep -c .)
  if [ "$got" = "2" ]; then
    echo "ok: enabled, the render has 2 Deployments (console + bot)"
  else
    echo "FAIL: enabled Deployment count=$got (want 2)" >&2
    fail=1
  fi
  if [ "$(yq -N ea "select(.kind == \"Deployment\" and .metadata.name == \"$BOT\") | .metadata.name" "$TMPD/on.yaml")" = "$BOT" ]; then
    echo "ok: enabled, the bot Deployment is $BOT"
  else
    echo "FAIL: enabled, the bot Deployment $BOT is missing" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "Service") | .metadata.name' "$TMPD/on.yaml" | grep -c .)
  if [ "$got" = "2" ]; then
    echo "ok: enabled, still 2 Services (no bot Service)"
  else
    echo "FAIL: enabled Service count=$got (want 2)" >&2
    fail=1
  fi
  got=$(yq -N ea 'select(.kind == "Route") | .metadata.name' "$TMPD/on.yaml" | grep -c .)
  if [ "$got" = "1" ]; then
    echo "ok: enabled, still 1 Route (no bot Route)"
  else
    echo "FAIL: enabled Route count=$got (want 1)" >&2
    fail=1
  fi

  # 3. the bot Deployment shape.
  if [ "$(yq -N ea "select(.kind == \"Deployment\" and .metadata.name == \"$BOT\") | .spec.replicas" "$TMPD/on.yaml")" = "1" ]; then
    echo "ok: the bot is a singleton (replicas 1)"
  else
    echo "FAIL: the bot replicas is not 1" >&2
    fail=1
  fi
  if [ "$(yq -N ea "select(.kind == \"Deployment\" and .metadata.name == \"$BOT\") | .spec.strategy.type" "$TMPD/on.yaml")" = "Recreate" ]; then
    echo "ok: the bot uses strategy Recreate"
  else
    echo "FAIL: the bot strategy is not Recreate" >&2
    fail=1
  fi
  if [ "$(yq -N ea "select(.kind == \"Deployment\" and .metadata.name == \"$BOT\") | .spec.template.spec.automountServiceAccountToken" "$TMPD/on.yaml")" = "false" ]; then
    echo "ok: the bot mounts no ServiceAccount token"
  else
    echo "FAIL: the bot automountServiceAccountToken is not false" >&2
    fail=1
  fi
  got=$(yq -N ea "select(.kind == \"Deployment\" and .metadata.name == \"$BOT\") | .spec.template.spec.containers[0].command[1]" "$TMPD/on.yaml")
  if [ "$got" = "apps/backend/dist/telegram-bot.js" ]; then
    echo "ok: the bot runs the telegram-bot entrypoint"
  else
    echo "FAIL: the bot command is '$got'" >&2
    fail=1
  fi
  if [ "$(yq -N ea "select(.kind == \"Deployment\" and .metadata.name == \"$BOT\") | .spec.template.spec.containers[0].securityContext.readOnlyRootFilesystem" "$TMPD/on.yaml")" = "true" ]; then
    echo "ok: the bot has a read-only root filesystem"
  else
    echo "FAIL: the bot root filesystem is not read-only" >&2
    fail=1
  fi
  bot_doc=$(deployment_doc "$TMPD/on.yaml" "$BOT")
  for forbidden in DATABASE OPENSHELL AUTH_ OIDC_; do
    if printf '%s' "$bot_doc" | grep -q "$forbidden"; then
      echo "FAIL: the bot Deployment carries $forbidden material" >&2
      fail=1
    else
      echo "ok: the bot Deployment carries no $forbidden material"
    fi
  done
  for absent in 'ports:' 'livenessProbe:' 'readinessProbe:'; do
    if printf '%s' "$bot_doc" | grep -q "$absent"; then
      echo "FAIL: the bot Deployment has $absent" >&2
      fail=1
    else
      echo "ok: the bot Deployment has no $absent"
    fi
  done
  got=$(deployment_env "$TMPD/on.yaml" "$BOT" JUKEBOX_CONSOLE_URL)
  if [ "$got" = "http://agents-jukebox-console:3000" ]; then
    echo "ok: the bot's JUKEBOX_CONSOLE_URL is the console Service"
  else
    echo "FAIL: the bot's JUKEBOX_CONSOLE_URL is '$got'" >&2
    fail=1
  fi
  got=$(deployment_env "$TMPD/on.yaml" "$BOT" TELEGRAM_POLL_TIMEOUT_SECONDS)
  if [ "$got" = "25" ]; then
    echo "ok: the bot's poll timeout renders"
  else
    echo "FAIL: the bot's poll timeout is '$got'" >&2
    fail=1
  fi

  # 4. the console's channel env and its service-only projection.
  for pair in \
    'TELEGRAM_CHANNEL_MODE=notifications' \
    'TELEGRAM_CHANNEL_SERVICE_TOKEN_PATH=/etc/agents-jukebox-telegram/service-token' \
    'TELEGRAM_BOT_USERNAME=' \
    'TELEGRAM_CHANNEL_NOTIFICATIONS_RETENTION_DAYS=7'; do
    name=${pair%%=*}
    want=${pair#*=}
    got=$(deployment_env "$TMPD/on.yaml" "$CONSOLE" "$name")
    if [ "$got" = "$want" ]; then
      echo "ok: the console renders $name='$want'"
    else
      echo "FAIL: the console renders $name='$got' (want '$want')" >&2
      fail=1
    fi
  done
  console_items=$(yq -N ea "select(.kind == \"Deployment\" and .metadata.name == \"$CONSOLE\") | .spec.template.spec.volumes[] | select(.name == \"telegram-channel-service\") | .secret.items[].key" "$TMPD/on.yaml")
  if [ "$console_items" = "service-token" ]; then
    echo "ok: the console projects ONLY the service-token key"
  else
    echo "FAIL: the console telegram volume items='$console_items'" >&2
    fail=1
  fi
  bot_items=$(yq -N ea "select(.kind == \"Deployment\" and .metadata.name == \"$BOT\") | .spec.template.spec.volumes[] | select(.name == \"telegram-channel\") | .secret.items[].key" "$TMPD/on.yaml" | sort)
  if [ "$bot_items" = $'bot-token\nservice-token' ]; then
    echo "ok: the bot mounts both token keys"
  else
    echo "FAIL: the bot telegram volume items='$bot_items'" >&2
    fail=1
  fi

  # 5. the bot token never appears in the console Deployment.
  if deployment_doc "$TMPD/on.yaml" "$CONSOLE" | grep -q 'bot-token'; then
    echo "FAIL: the console Deployment names the bot token key" >&2
    fail=1
  else
    echo "ok: the console Deployment never names the bot token key"
  fi
fi

# 6. the schema rejects every out-of-range or unsupported value.
expect_rejected() {
  local label=$1 key=$2 out
  shift 2
  if out=$(render_to "$TMPD/reject.yaml" "$@" 2>&1); then
    echo "FAIL: $label rendered but the schema must reject it" >&2
    fail=1
    return
  fi
  if printf '%s' "$out" | grep -q "$key"; then
    echo "ok: $label fails the render naming $key"
  else
    echo "FAIL: $label failed without naming $key" >&2
    fail=1
  fi
}

expect_rejected 'mode=full' 'channels.telegram.mode' \
  --set channels.telegram.enabled=true --set channels.telegram.mode=full
expect_rejected 'an empty existingSecret' 'channels.telegram.existingSecret' \
  --set channels.telegram.enabled=true --set channels.telegram.existingSecret=
expect_rejected 'pollTimeoutSeconds=0' 'channels.telegram.pollTimeoutSeconds' \
  --set channels.telegram.enabled=true --set channels.telegram.pollTimeoutSeconds=0
expect_rejected 'pollTimeoutSeconds=51' 'channels.telegram.pollTimeoutSeconds' \
  --set channels.telegram.enabled=true --set channels.telegram.pollTimeoutSeconds=51
expect_rejected 'feedIntervalSeconds=0' 'channels.telegram.feedIntervalSeconds' \
  --set channels.telegram.enabled=true --set channels.telegram.feedIntervalSeconds=0
expect_rejected 'feedIntervalSeconds=61' 'channels.telegram.feedIntervalSeconds' \
  --set channels.telegram.enabled=true --set channels.telegram.feedIntervalSeconds=61
expect_rejected 'notificationsRetentionDays=0' 'channels.telegram.notificationsRetentionDays' \
  --set channels.telegram.enabled=true --set channels.telegram.notificationsRetentionDays=0
expect_rejected 'notificationsRetentionDays=366' 'channels.telegram.notificationsRetentionDays' \
  --set channels.telegram.enabled=true --set channels.telegram.notificationsRetentionDays=366

exit "$fail"
