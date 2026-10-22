#!/usr/bin/env bash
# lib/keycloak.sh — the `realm` and `oidc-secret` steps (#118). Reconciles
# the realm per resource (never `partialImport`, which regenerates client
# UUIDs/secrets — Facts, m6-118-blueprint.md) via GET → merge → PUT against
# the admin API, using the admin-initial-password Secret for a one-shot
# token. The bearer token never touches curl argv (contracts §3): it rides
# `-H @<(printf 'Authorization: Bearer %s\n' "$KC_TOKEN")`, a process
# substitution (an fd path, not argv content).

# KC_TOKEN is a plain shell variable, set by kc_token, read by kc_api/
# _kc_raw. Never exported, never logged.
KC_TOKEN=""

kc_token() {
  local admin_user
  admin_user=$(oc -n "$KEYCLOAK_NAMESPACE" get secret keycloak-initial-admin -o jsonpath='{.data.username}' | base64 -d)
  KC_TOKEN=$(
    oc -n "$KEYCLOAK_NAMESPACE" get secret keycloak-initial-admin -o jsonpath='{.data.password}' |
      base64 -d |
      curl -sf \
        --data-urlencode password@- \
        -d grant_type=password \
        -d client_id=admin-cli \
        --data-urlencode "username=${admin_user}" \
        "${KEYCLOAK_URL}/realms/master/protocol/openid-connect/token" |
      jq -r '.access_token // empty'
  )
  [ -n "$KC_TOKEN" ] || die "failed to obtain a Keycloak admin token (check KEYCLOAK_URL/KEYCLOAK_NAMESPACE)"
}

# Raw call against an arbitrary absolute URL (used only for POST
# /admin/realms, which is not scoped under the realm name).
_kc_raw() {
  local method="$1" url="$2"
  shift 2
  curl -sf -X "$method" \
    -H @<(printf 'Authorization: Bearer %s\n' "$KC_TOKEN") \
    -H 'Content-Type: application/json' \
    "$url" \
    "$@"
}

# kc_api METHOD PATH [curl args...] — PATH is appended to
# /admin/realms/$REALM. The body always comes from stdin
# (`--data-binary @-`) at the call site, never from argv.
kc_api() {
  local method="$1" path="$2"
  shift 2
  _kc_raw "$method" "${KEYCLOAK_URL}/admin/realms/${REALM}${path}" "$@"
}

realm_template_path() {
  printf '%s/infra/dev-install/keycloak/realm-agents-jukebox.json' "$(repo_root)"
}

# --- clients -----------------------------------------------------------------

# Reconciles one client from the template. Returns 0 if it changed
# something (create or PUT), 1 if it left the client unchanged (not an
# error — see the `&&`-chain note in step_realm).
_realm_reconcile_client() {
  local tpl_client="$1" client_id
  client_id=$(jq -r '.clientId' <<<"$tpl_client")

  local redirect_uri post_logout web_origin
  redirect_uri="${PUBLIC_URL}/api/auth/callback"
  post_logout="${PUBLIC_URL}/"
  web_origin="${PUBLIC_URL}"

  local existing
  existing=$(kc_api GET "/clients?clientId=${client_id}" | jq -c '.[0] // empty')

  local tpl_no_mappers
  tpl_no_mappers=$(jq -c 'del(.protocolMappers)' <<<"$tpl_client")

  local client_changed=1
  if [ -z "$existing" ]; then
    local create_body
    create_body=$(jq -c -n \
      --argjson tpl "$tpl_no_mappers" \
      --arg redirect "$redirect_uri" \
      --arg origin "$web_origin" \
      --arg postlogout "$post_logout" \
      '
        $tpl
        | .redirectUris = (($tpl.redirectUris // []) + [$redirect] | unique)
        | .webOrigins   = (($tpl.webOrigins // [])   + [$origin]   | unique)
        | .attributes   = ($tpl.attributes // {})
        | .attributes["post.logout.redirect.uris"] = $postlogout
      ')
    printf '%s' "$create_body" | kc_api POST '/clients' --data-binary @-
    existing=$(kc_api GET "/clients?clientId=${client_id}" | jq -c '.[0] // empty')
  else
    local id merged
    id=$(jq -r '.id' <<<"$existing")
    merged=$(jq -c -n \
      --argjson live "$existing" \
      --argjson tpl "$tpl_no_mappers" \
      --arg redirect "$redirect_uri" \
      --arg origin "$web_origin" \
      --arg postlogout "$post_logout" \
      '
        ($live * $tpl) as $base
        | $base
        | .redirectUris = (($live.redirectUris // []) + ($tpl.redirectUris // []) + [$redirect] | unique)
        | .webOrigins   = (($live.webOrigins // [])   + ($tpl.webOrigins // [])   + [$origin]   | unique)
        | .attributes   = (($live.attributes // {}) * ($tpl.attributes // {}))
        | .attributes["post.logout.redirect.uris"] = (
            ((($live.attributes["post.logout.redirect.uris"] // "") | split("##") | map(select(length > 0)))
             + [$postlogout] | unique | join("##"))
          )
        | del(.secret)
        | .id = $live.id
      ')
    if [ "$(jq -S -c . <<<"$existing" | jq -S -c 'del(.secret)')" = "$(jq -S -c . <<<"$merged")" ]; then
      client_changed=0
    else
      printf '%s' "$merged" | kc_api PUT "/clients/${id}" --data-binary @-
    fi
  fi

  local id mapper mapper_changed=0
  id=$(jq -r '.id' <<<"$existing")
  while IFS= read -r mapper; do
    [ -z "$mapper" ] && continue
    if _realm_reconcile_mapper "$id" "$mapper"; then
      mapper_changed=1
    fi
  done < <(jq -c '.protocolMappers[]? // empty' <<<"$tpl_client")

  [ "$client_changed" = "1" ] || [ "$mapper_changed" = "1" ]
}

# Reconciles one protocol mapper by name under client id $1. Returns 0 if
# it created or updated the mapper, 1 if it was already in sync.
_realm_reconcile_mapper() {
  local client_id="$1" tpl_mapper="$2" name
  name=$(jq -r '.name' <<<"$tpl_mapper")

  local existing
  existing=$(kc_api GET "/clients/${client_id}/protocol-mappers/models" |
    jq -c --arg n "$name" '[.[] | select(.name==$n)][0] // empty')

  if [ -z "$existing" ]; then
    printf '%s' "$tpl_mapper" | kc_api POST "/clients/${client_id}/protocol-mappers/models" --data-binary @-
    return 0
  fi

  local id merged
  id=$(jq -r '.id' <<<"$existing")
  merged=$(jq -c -n --argjson live "$existing" --argjson tpl "$tpl_mapper" '$live * $tpl | .id = $live.id')
  if [ "$(jq -S -c . <<<"$existing")" = "$(jq -S -c . <<<"$merged")" ]; then
    return 1
  fi
  printf '%s' "$merged" | kc_api PUT "/clients/${client_id}/protocol-mappers/models/${id}" --data-binary @-
}

# --- groups --------------------------------------------------------------

# Returns 0 (changed) if it created the group, 1 (unchanged) if it already existed.
_realm_ensure_group() {
  local name="$1" existing
  existing=$(kc_api GET "/groups?search=${name}&exact=true" | jq -r --arg n "$name" '[.[] | select(.name==$n) | .id][0] // empty')
  [ -n "$existing" ] && return 1
  printf '{"name":"%s"}' "$name" | kc_api POST '/groups' --data-binary @-
}

_group_id() {
  kc_api GET "/groups?search=${1}&exact=true" | jq -r --arg n "$1" '[.[] | select(.name==$n) | .id][0] // empty'
}

# --- optional test user ----------------------------------------------------

# Returns 0 (changed) on create or a group-membership fix, 1 (unchanged)
# when the user already exists with both group memberships. Never resets
# the password on an existing user (spec).
_realm_ensure_test_user() {
  local email existing user_id changed=0
  email="${TEST_USER}@agents-jukebox.local"
  existing=$(kc_api GET "/users?username=${TEST_USER}&exact=true" | jq -c '.[0] // empty')

  local admins_id users_id
  admins_id=$(_group_id agents-jukebox-admins)
  users_id=$(_group_id agents-jukebox-users)
  [ -n "$admins_id" ] || die "group agents-jukebox-admins missing; run the groups reconcile first"
  [ -n "$users_id" ] || die "group agents-jukebox-users missing; run the groups reconcile first"

  if [ -z "$existing" ]; then
    jq -n --arg u "$TEST_USER" --arg e "$email" '{username:$u, email:$e, enabled:true, emailVerified:true}' |
      kc_api POST '/users' --data-binary @-
    existing=$(kc_api GET "/users?username=${TEST_USER}&exact=true" | jq -c '.[0] // empty')
    user_id=$(jq -r '.id' <<<"$existing")

    kc_api PUT "/users/${user_id}/groups/${admins_id}" --data-binary '{}'
    kc_api PUT "/users/${user_id}/groups/${users_id}" --data-binary '{}'

    local pwfile pass
    pwfile="$(test_user_password_path "$NS")"
    pass=$(rand_secret 24)
    printf '%s' "$pass" | write_secret_file "$pwfile"
    jq -n --arg v "$pass" '{type:"password", value:$v, temporary:false}' |
      kc_api PUT "/users/${user_id}/reset-password" --data-binary @-
    log "test user '${TEST_USER}' created; password written to $pwfile"
    return 0
  fi

  user_id=$(jq -r '.id' <<<"$existing")
  local member_ids
  member_ids=$(kc_api GET "/users/${user_id}/groups" | jq -r '.[].id')
  if ! grep -qx "$admins_id" <<<"$member_ids"; then
    kc_api PUT "/users/${user_id}/groups/${admins_id}" --data-binary '{}'
    changed=1
  fi
  if ! grep -qx "$users_id" <<<"$member_ids"; then
    kc_api PUT "/users/${user_id}/groups/${users_id}" --data-binary '{}'
    changed=1
  fi
  [ "$changed" = "1" ]
}

# --- the `realm` step ------------------------------------------------------

step_realm() {
  log "==> step: realm"
  kc_token

  local tpl settings changed=0
  tpl="$(realm_template_path)"
  [ -f "$tpl" ] || die "missing $tpl"
  settings=$(jq -c '.realm' "$tpl")

  local realm_live merged
  if realm_live=$(kc_api GET '' 2>/dev/null) && [ -n "$realm_live" ]; then
    merged=$(jq -S -c -n --argjson live "$realm_live" --argjson want "$settings" '$live * $want')
    if [ "$(jq -S -c . <<<"$realm_live")" != "$merged" ]; then
      printf '%s' "$merged" | kc_api PUT '' --data-binary @-
      changed=1
    fi
  else
    merged=$(jq -c --arg realm "$REALM" '. + {realm: $realm, enabled: true}' <<<"$settings")
    printf '%s' "$merged" | _kc_raw POST "${KEYCLOAK_URL}/admin/realms" --data-binary @-
    changed=1
  fi

  local client_json
  while IFS= read -r client_json; do
    [ -z "$client_json" ] && continue
    if _realm_reconcile_client "$client_json"; then
      changed=1
    fi
  done < <(jq -c '.clients[]' "$tpl")

  local group
  while IFS= read -r group; do
    [ -z "$group" ] && continue
    if _realm_ensure_group "$group"; then
      changed=1
    fi
  done < <(jq -r '.groups[]' "$tpl")

  if [ -n "${TEST_USER:-}" ]; then
    if _realm_ensure_test_user; then
      changed=1
    fi
  fi

  if [ "$changed" = "1" ]; then
    log "reconciled"
  else
    log "unchanged"
  fi
}

# --- the `oidc-secret` step --------------------------------------------------

# Pipes the gateway client's current secret straight from the admin API
# into a Secret manifest (`/dev/stdin`), and only compares it against the
# live Secret's decoded value — the plaintext never lands in a shell
# variable, argv, or a file (contracts §3). A rollout restart follows only
# on an actual change (the console's token cache holds the old credential).
step_oidc_secret() {
  log "==> step: oidc-secret"
  kc_token

  local gw_id secret_key
  gw_id=$(kc_api GET '/clients?clientId=agents-jukebox-gateway' | jq -r '.[0].id // empty')
  [ -n "$gw_id" ] || die "client agents-jukebox-gateway not found; run the 'realm' step first"

  # The chart's Secret key name for the gateway client secret (values.yaml
  # console.openshell.oidc.secretKey has no default — console-deployment.yaml
  # mounts it at a fixed name); confirmed against the chart template.
  secret_key="client-secret"

  if oc -n "$NS" get secret agents-jukebox-oidc >/dev/null 2>&1; then
    if cmp -s \
      <(kc_api GET "/clients/${gw_id}/client-secret" | jq -j '.value') \
      <(oc -n "$NS" get secret agents-jukebox-oidc -o jsonpath="{.data.${secret_key}}" | base64 -d); then
      log "unchanged"
      return 0
    fi
  fi

  kc_api GET "/clients/${gw_id}/client-secret" |
    jq -j '.value' |
    secret_apply agents-jukebox-oidc "$secret_key"

  if oc -n "$NS" get deploy/agents-jukebox-console >/dev/null 2>&1; then
    oc -n "$NS" rollout restart deploy/agents-jukebox-console
  fi
  log "gateway client secret applied to agents-jukebox-oidc"
}
