#!/usr/bin/env bash
# lib/keycloak.sh — the `realm` and `oidc-secret` steps (#118). Reconciles
# the realm per resource (never `partialImport`, which regenerates client
# UUIDs/secrets — ADR-014) via GET → merge → PUT against
# the admin API, using the admin-initial-password Secret for a one-shot
# token. The bearer token never touches curl argv (ADR-014): it rides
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
      curl -sSf \
        --data-urlencode password@- \
        -d grant_type=password \
        -d client_id=admin-cli \
        --data-urlencode "username=${admin_user}" \
        "${KEYCLOAK_URL}/realms/master/protocol/openid-connect/token" |
      jq -r '.access_token // empty'
  )
  # -S (with -s) still prints curl's own diagnostic (e.g. "401
  # Unauthorized") to stderr right before this die message, instead of
  # swallowing it along with the rest of curl's stdout (N3) — useful when
  # the admin password in keycloak-initial-admin is wrong or stale.
  [ -n "$KC_TOKEN" ] || die "failed to obtain a Keycloak admin token (check KEYCLOAK_URL/KEYCLOAK_NAMESPACE)"
}

# Raw call against an arbitrary absolute URL (used only for POST
# /admin/realms, which is not scoped under the realm name). -S alongside
# -f: a failing response prints curl's own diagnostic to stderr instead of
# only the generic "curl: (22)" exit — callers still check the exit code.
_kc_raw() {
  local method="$1" url="$2"
  shift 2
  curl -sSf -X "$method" \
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
#
# This function (and everything it calls) runs inside `if
# _realm_reconcile_client ...; then` in step_realm — bash's documented
# behavior is that `errexit` is suppressed for the WHOLE call tree under
# an `if`/`while`/`&&`/`||` condition, so `set -e` alone does not abort on
# a failing kc_api/curl call in here (review finding B4: this used to
# fail open — a 500 or a dropped connection was silently treated as "no
# change needed" instead of aborting the install). Every mutating call and
# every GET whose non-empty result the rest of the function relies on
# therefore has its own explicit `|| die`.
_realm_reconcile_client() {
  local tpl_client="$1" client_id
  client_id=$(jq -r '.clientId' <<<"$tpl_client")

  # Restrict the redirect/webOrigin/post-logout union to the two console
  # clients (review finding S4, extended by #285) — agents-jukebox-gateway
  # is a service client with no browser redirect of its own; unioning a
  # console's PUBLIC_URL into it was never correct. Both the public client
  # (flag-off console + CLI) and the confidential web client (flag-on
  # console) need the callback and post-logout entries.
  local redirect_uri="" post_logout="" web_origin=""
  case "$client_id" in
    "$(client_id_console)" | "$(client_id_console_web)")
      redirect_uri="${PUBLIC_URL}/api/auth/callback"
      post_logout="${PUBLIC_URL}/"
      web_origin="${PUBLIC_URL}"
      ;;
  esac

  local existing
  existing=$(kc_api GET "/clients?clientId=${client_id}" | jq -c '.[0] // empty') ||
    die "failed to look up client $client_id"

  local tpl_no_mappers tpl_create
  tpl_no_mappers=$(jq -c 'del(.protocolMappers)' <<<"$tpl_client")
  # #364 round 3 — a fresh client is created WITHOUT scope name arrays:
  # Keycloak 26.4 treats the arrays as the complete set and drops the realm's
  # inherited basic/roles scopes. The audience scope is attached afterwards
  # through the dedicated additive endpoint, for new and existing clients
  # alike.
  tpl_create=$(jq -c 'del(.protocolMappers, .optionalClientScopes, .defaultClientScopes)' <<<"$tpl_client")

  local client_changed=1
  if [ -z "$existing" ]; then
    local create_body
    create_body=$(jq -c -n \
      --argjson tpl "$tpl_create" \
      --arg redirect "$redirect_uri" \
      --arg origin "$web_origin" \
      --arg postlogout "$post_logout" \
      '
        $tpl
        | .redirectUris = (($tpl.redirectUris // []) + (if $redirect == "" then [] else [$redirect] end) | unique)
        | .webOrigins   = (($tpl.webOrigins // [])   + (if $origin == "" then [] else [$origin] end)   | unique)
        | .attributes   = ($tpl.attributes // {})
        | if $postlogout == "" then . else .attributes["post.logout.redirect.uris"] = $postlogout end
      ')
    printf '%s' "$create_body" | kc_api POST '/clients' --data-binary @- ||
      die "failed to create client $client_id"
    existing=$(kc_api GET "/clients?clientId=${client_id}" | jq -c '.[0] // empty') ||
      die "failed to re-fetch client $client_id after creating it"
    [ -n "$existing" ] || die "client $client_id not found immediately after creating it"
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
        | .redirectUris = (($live.redirectUris // []) + ($tpl.redirectUris // []) + (if $redirect == "" then [] else [$redirect] end) | unique)
        | .webOrigins   = (($live.webOrigins // [])   + ($tpl.webOrigins // [])   + (if $origin == "" then [] else [$origin] end)   | unique)
        # #364 — union, never replace: the template adds the
        # agents-jukebox-api-audience assignment to record-store-artie and a
        # re-run must not prune an optional scope the realm already carries.
        | .optionalClientScopes = (($live.optionalClientScopes // []) + ($tpl.optionalClientScopes // []) | unique)
        | .attributes   = (($live.attributes // {}) * ($tpl.attributes // {}))
        | if $postlogout == "" then . else
            .attributes["post.logout.redirect.uris"] = (
              ((($live.attributes["post.logout.redirect.uris"] // "") | split("##") | map(select(length > 0)))
               + [$postlogout] | unique | join("##"))
            )
          end
        | del(.secret)
        | .id = $live.id
      ')
    # #364 round 2 — Keycloak reports the attached optional scopes in its own
    # order, so the convergence check treats that list as a set: only a
    # membership change is a change (the merged body above still writes the
    # sorted union).
    if [ "$(jq -S -c 'del(.secret) | .optionalClientScopes = ((.optionalClientScopes // []) | sort)' <<<"$existing")" = \
      "$(jq -S -c '.optionalClientScopes = ((.optionalClientScopes // []) | sort)' <<<"$merged")" ]; then
      client_changed=0
    else
      printf '%s' "$merged" | kc_api PUT "/clients/${id}" --data-binary @- ||
        die "failed to update client $client_id"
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

  local scope_changed=0
  if _realm_attach_optional_client_scopes "$id" "$tpl_client"; then
    scope_changed=1
  fi

  [ "$client_changed" = "1" ] || [ "$mapper_changed" = "1" ] || [ "$scope_changed" = "1" ]
}

# Reconciles one protocol mapper by name under client id $1. Returns 0 if
# it created or updated the mapper, 1 if it was already in sync. Called
# from inside _realm_reconcile_client's own `if`, so (review finding B4)
# every mutating/relied-upon call here needs its own `|| die` too.
_realm_reconcile_mapper() {
  local client_id="$1" tpl_mapper="$2" name
  name=$(jq -r '.name' <<<"$tpl_mapper")

  local existing
  existing=$(kc_api GET "/clients/${client_id}/protocol-mappers/models" |
    jq -c --arg n "$name" '[.[] | select(.name==$n)][0] // empty') ||
    die "failed to look up protocol mapper $name on client $client_id"

  if [ -z "$existing" ]; then
    printf '%s' "$tpl_mapper" | kc_api POST "/clients/${client_id}/protocol-mappers/models" --data-binary @- ||
      die "failed to create protocol mapper $name on client $client_id"
    return 0
  fi

  local id merged
  id=$(jq -r '.id' <<<"$existing")
  merged=$(jq -c -n --argjson live "$existing" --argjson tpl "$tpl_mapper" '$live * $tpl | .id = $live.id')
  if [ "$(jq -S -c . <<<"$existing")" = "$(jq -S -c . <<<"$merged")" ]; then
    return 1
  fi
  printf '%s' "$merged" | kc_api PUT "/clients/${client_id}/protocol-mappers/models/${id}" --data-binary @- ||
    die "failed to update protocol mapper $name on client $client_id"
}

# --- client scopes (#364) --------------------------------------------------

# Reconciles one client scope from the template's top-level `clientScopes`
# array (S20 §8: the audience scope `agents-jukebox-api-audience`). Returns
# 0 if it created or updated the scope, 1 if it was already in sync. Called
# from inside step_realm's own `if`, so (review finding B4) every mutating/
# relied-upon call needs its own `|| die` too. Like a client, the scope's
# protocolMappers are reconciled per name, never by replacing the scope's
# whole mapper list (an admin-added mapper must survive a re-run).
_realm_reconcile_client_scope() {
  local tpl_scope="$1" name existing id
  name=$(jq -r '.name' <<<"$tpl_scope")

  existing=$(kc_api GET '/client-scopes' |
    jq -c --arg n "$name" '[.[] | select(.name==$n)][0] // empty') ||
    die "failed to look up client scope $name"

  local scope_changed=1
  if [ -z "$existing" ]; then
    printf '%s' "$tpl_scope" | kc_api POST '/client-scopes' --data-binary @- ||
      die "failed to create client scope $name"
    existing=$(kc_api GET '/client-scopes' |
      jq -c --arg n "$name" '[.[] | select(.name==$n)][0] // empty') ||
      die "failed to re-fetch client scope $name after creating it"
    [ -n "$existing" ] || die "client scope $name not found immediately after creating it"
  else
    local merged tpl_no_mappers
    id=$(jq -r '.id' <<<"$existing")
    tpl_no_mappers=$(jq -c 'del(.protocolMappers)' <<<"$tpl_scope")
    # $live * $tpl keeps the live protocolMappers (the client reconcile's
    # pattern): the per-name reconcile below owns their content, and a PUT
    # that omitted them would ask Keycloak to interpret a null mapper list.
    merged=$(jq -c -n --argjson live "$existing" --argjson tpl "$tpl_no_mappers" \
      '$live * $tpl | .id = $live.id')
    if [ "$(jq -S -c . <<<"$existing")" = "$(jq -S -c . <<<"$merged")" ]; then
      scope_changed=0
    else
      printf '%s' "$merged" | kc_api PUT "/client-scopes/${id}" --data-binary @- ||
        die "failed to update client scope $name"
    fi
  fi

  local mapper mapper_changed=0
  id=$(jq -r '.id' <<<"$existing")
  while IFS= read -r mapper; do
    [ -z "$mapper" ] && continue
    if _realm_reconcile_client_scope_mapper "$id" "$mapper"; then
      mapper_changed=1
    fi
  done < <(jq -c '.protocolMappers[]? // empty' <<<"$tpl_scope")

  [ "$scope_changed" = "1" ] || [ "$mapper_changed" = "1" ]
}

# Reconciles one protocol mapper by name under client-scope id $1 — the
# client-scope twin of _realm_reconcile_mapper (same return contract and
# B4 `|| die` rules; endpoints under /client-scopes/{id}/protocol-mappers/).
_realm_reconcile_client_scope_mapper() {
  local scope_id="$1" tpl_mapper="$2" name
  name=$(jq -r '.name' <<<"$tpl_mapper")

  local existing
  existing=$(kc_api GET "/client-scopes/${scope_id}/protocol-mappers/models" |
    jq -c --arg n "$name" '[.[] | select(.name==$n)][0] // empty') ||
    die "failed to look up protocol mapper $name on client scope $scope_id"

  if [ -z "$existing" ]; then
    printf '%s' "$tpl_mapper" | kc_api POST "/client-scopes/${scope_id}/protocol-mappers/models" --data-binary @- ||
      die "failed to create protocol mapper $name on client scope $scope_id"
    return 0
  fi

  local id merged
  id=$(jq -r '.id' <<<"$existing")
  merged=$(jq -c -n --argjson live "$existing" --argjson tpl "$tpl_mapper" '$live * $tpl | .id = $live.id')
  if [ "$(jq -S -c . <<<"$existing")" = "$(jq -S -c . <<<"$merged")" ]; then
    return 1
  fi
  printf '%s' "$merged" | kc_api PUT "/client-scopes/${scope_id}/protocol-mappers/models/${id}" --data-binary @- ||
    die "failed to update protocol mapper $name on client scope $scope_id"
}

# --- optional client-scope attachments (#364) ------------------------------

# Resolves a client scope id by name; the client-scopes reconcile runs first.
_client_scope_id() {
  local name="$1" id
  id=$(kc_api GET '/client-scopes' |
    jq -r --arg n "$name" '[.[] | select(.name==$n) | .id][0] // empty') ||
    die "failed to look up client scope $name"
  [ -n "$id" ] || die "client scope $name not found; run the client-scopes reconcile first"
  printf '%s' "$id"
}

# Attaches a template client's `optionalClientScopes` through Keycloak's
# dedicated endpoint. A client PUT's scope name arrays do not attach a scope
# to an EXISTING client (Keycloak 26.4 ignores them on update — acceptance
# #364 round 2), so this is the load-bearing call for a realm that already
# has the client. Additive only: never removes an assigned scope. Returns 0
# if it attached one (changed), 1 if all were already assigned. Called from
# inside _realm_reconcile_client's own `if`, so (review finding B4) every
# call needs its own `|| die` too.
_realm_attach_optional_client_scopes() {
  local client_id="$1" tpl_client="$2" name scope_id
  local assigned changed=1
  assigned=$(kc_api GET "/clients/${client_id}/optional-client-scopes" | jq -r '.[].name') ||
    die "failed to list optional client scopes on client $client_id"
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    if grep -qxF "$name" <<<"$assigned"; then
      continue
    fi
    scope_id=$(_client_scope_id "$name")
    kc_api PUT "/clients/${client_id}/optional-client-scopes/${scope_id}" --data-binary '{}' ||
      die "failed to attach optional client scope $name to client $client_id"
    assigned=$(printf '%s\n%s\n' "$assigned" "$name")
    changed=0
  done < <(jq -r '.optionalClientScopes[]? // empty' <<<"$tpl_client")
  return "$changed"
}

# --- groups --------------------------------------------------------------

# Returns 0 (changed) if it created the group, 1 (unchanged) if it already
# existed. Called from inside step_realm's own `if`, so (review finding
# B4) the lookup and the create each need an explicit `|| die`.
_realm_ensure_group() {
  local name="$1" existing
  existing=$(kc_api GET "/groups?search=${name}&exact=true" | jq -r --arg n "$name" '[.[] | select(.name==$n) | .id][0] // empty') ||
    die "failed to look up group $name"
  [ -n "$existing" ] && return 1
  printf '{"name":"%s"}' "$name" | kc_api POST '/groups' --data-binary @- ||
    die "failed to create group $name"
}

_group_id() {
  kc_api GET "/groups?search=${1}&exact=true" | jq -r --arg n "$1" '[.[] | select(.name==$n) | .id][0] // empty' ||
    die "failed to look up group $1"
}

# --- optional test user(s) --------------------------------------------------

# Shared helper behind both the admin test user (_realm_ensure_test_user)
# and the non-admin test users (_realm_ensure_nonadmin_test_user, #147).
# USERNAME: the Keycloak username. PWFILE: the password file for this
# specific user. IS_ADMIN: "1" to also add/keep the user in
# agents-jukebox-admins; "" to keep it out of agents-jukebox-admins,
# removing that membership if the user already has it (so re-running
# `realm` after moving a username between TEST_USER and
# TEST_USERS_NONADMIN converges instead of leaving stale admin access).
#
# Returns 0 (changed) on create, a profile-field fix (F5:
# firstName/lastName/email/emailVerified/requiredActions) or a
# group-membership fix (join or leave), 1 (unchanged) when the user
# already exists with the right group memberships and an up-to-date
# profile. Never resets the password on an existing user (spec). Called
# from inside step_realm's own `if`, so (review finding B4) every
# mutating/relied-upon call here needs its own `|| die`.
_realm_ensure_single_test_user() {
  local username="$1" pwfile="$2" is_admin="$3"
  local email existing user_id changed=0
  email="${username}@agents-jukebox.local"
  existing=$(kc_api GET "/users?username=${username}&exact=true" | jq -c '.[0] // empty') ||
    die "failed to look up test user $username"

  local admins_id users_id
  admins_id=$(_group_id agents-jukebox-admins)
  users_id=$(_group_id agents-jukebox-users)
  [ -n "$admins_id" ] || die "group agents-jukebox-admins missing; run the groups reconcile first"
  [ -n "$users_id" ] || die "group agents-jukebox-users missing; run the groups reconcile first"

  if [ -z "$existing" ]; then
    # firstName/lastName (F5): without them, Keycloak forces its
    # "Update Account Information" required action at the user's first
    # login — a form the curl-based and browser login flows both hit
    # before a session is ever issued. requiredActions: [] (explicit,
    # not just omitted) so a fresh user never starts with that action
    # pending in the first place. lastName is plain "dev-install", no
    # parentheses (R1): Keycloak's default user-profile validator
    # (person-name-prohibited-characters) rejects
    # <>&"$%!#?§;*~/\|^=[]{}() in firstName/lastName with a 400
    # error-person-name-invalid-character, which died on both the
    # create and the reconcile path below.
    jq -n --arg u "$username" --arg e "$email" \
      '{username:$u, email:$e, firstName:$u, lastName:"dev-install", enabled:true, emailVerified:true, requiredActions:[]}' |
      kc_api POST '/users' --data-binary @- ||
      die "failed to create test user $username"
    existing=$(kc_api GET "/users?username=${username}&exact=true" | jq -c '.[0] // empty') ||
      die "failed to re-fetch test user $username after creating it"
    user_id=$(jq -r '.id' <<<"$existing")
    if [ -z "$user_id" ] || [ "$user_id" = "null" ]; then
      die "test user $username not found immediately after creating it"
    fi

    if [ "$is_admin" = "1" ]; then
      kc_api PUT "/users/${user_id}/groups/${admins_id}" --data-binary '{}' ||
        die "failed to add test user $username to agents-jukebox-admins"
    fi
    kc_api PUT "/users/${user_id}/groups/${users_id}" --data-binary '{}' ||
      die "failed to add test user $username to agents-jukebox-users"

    local pass
    pass=$(rand_secret 24)
    printf '%s' "$pass" | write_secret_file "$pwfile"
    # Read the password back from the 0600 file we just wrote, via
    # --rawfile, instead of --arg: --arg would put the plaintext value
    # itself in this process's argv (visible in /proc, ps, a core dump —
    # review finding B3), whereas --rawfile takes only a path.
    jq -n --rawfile v "$pwfile" '{type:"password", value:$v, temporary:false}' |
      kc_api PUT "/users/${user_id}/reset-password" --data-binary @- ||
      die "failed to set the test user's initial password after creating the user and writing $pwfile. \
To recover: either set the password by hand in the Keycloak admin console for user '${username}', \
or delete both the Keycloak user and $pwfile and re-run 'realm' — re-running as-is will NOT retry this \
step, since the user now already exists and _realm_ensure_single_test_user never resets a password on an \
existing user (by design)."
    log "test user '${username}' created; password written to $pwfile"
    return 0
  fi

  user_id=$(jq -r '.id' <<<"$existing")

  # Reconcile the profile fields idempotently (F5): a user created
  # before this fix (or by hand) is missing firstName/lastName and
  # still has Keycloak's "Update Account Information" required action
  # pending, which blocks login the same way a fresh unfixed create
  # would. Per-resource GET/merge/PUT, never `partialImport` (same
  # convention as every other reconcile in this file), and this never
  # touches the password.
  local wanted merged
  wanted=$(jq -n --arg e "$email" --arg u "$username" \
    '{email:$e, firstName:$u, lastName:"dev-install", enabled:true, emailVerified:true, requiredActions:[]}')
  merged=$(jq -S -c -n --argjson live "$existing" --argjson want "$wanted" '$live * $want')
  if [ "$(jq -S -c . <<<"$existing")" != "$merged" ]; then
    printf '%s' "$merged" | kc_api PUT "/users/${user_id}" --data-binary @- ||
      die "failed to reconcile profile fields for test user $username"
    changed=1
  fi

  local member_ids
  member_ids=$(kc_api GET "/users/${user_id}/groups" | jq -r '.[].id') ||
    die "failed to list group memberships for test user $username"
  if [ "$is_admin" = "1" ]; then
    if ! grep -qx "$admins_id" <<<"$member_ids"; then
      kc_api PUT "/users/${user_id}/groups/${admins_id}" --data-binary '{}' ||
        die "failed to add test user $username to agents-jukebox-admins"
      changed=1
    fi
  elif grep -qx "$admins_id" <<<"$member_ids"; then
    kc_api DELETE "/users/${user_id}/groups/${admins_id}" ||
      die "failed to remove test user $username from agents-jukebox-admins"
    changed=1
  fi
  if ! grep -qx "$users_id" <<<"$member_ids"; then
    kc_api PUT "/users/${user_id}/groups/${users_id}" --data-binary '{}' ||
      die "failed to add test user $username to agents-jukebox-users"
    changed=1
  fi
  [ "$changed" = "1" ]
}

# The admin test user (TEST_USER) — byte-identical behavior to before the
# #147 refactor: same Keycloak calls, same log/die wording, since
# username == $TEST_USER throughout _realm_ensure_single_test_user.
_realm_ensure_test_user() {
  _realm_ensure_single_test_user "$TEST_USER" "$(test_user_password_path "$NS")" 1
}

# A single non-admin test user from TEST_USERS_NONADMIN (#147) — stays in
# agents-jukebox-users only, never agents-jukebox-admins.
_realm_ensure_nonadmin_test_user() {
  local username="$1"
  _realm_ensure_single_test_user "$username" "$(nonadmin_test_user_password_path "$NS" "$username")" ""
}

# #400 (29.2) — the template's clients with this instance's suffix applied.
# Only the three client ids the instance owns are touched (and the
# gateway-audience mapper's `included.client.audience` that names the
# gateway client); the shared api/audience clients and the groups are
# reconciled as-is, so two instances in one realm never overwrite each
# other's client or redirect configuration.
_realm_clients_json() {
  local tpl="$1"
  jq -c --arg suffix "${CLIENT_ID_SUFFIX:-}" '
    .clients[]?
    | if (.clientId == "agents-jukebox-console"
          or .clientId == "agents-jukebox-console-web"
          or .clientId == "agents-jukebox-gateway")
      then .clientId = (.clientId + $suffix)
           | (.protocolMappers // []) |= map(
               if (.config["included.client.audience"]? // "") == "agents-jukebox-gateway"
               then .config["included.client.audience"] = "agents-jukebox-gateway" + $suffix
               else . end)
      else . end' "$tpl"
}

# #400 (29.2) — proves this instance's three OIDC clients exist in the
# shared realm. Secret-free: only `[]`-length crosses the pipe, and the ids
# are computed from CLIENT_ID_SUFFIX. A wrong suffix would otherwise surface
# as an invalid_client at the first console login.
_verify_instance_clients() {
  kc_token
  local id
  for id in "$(client_id_console)" "$(client_id_console_web)" "$(client_id_gateway)"; do
    if ! kc_api GET "/clients?clientId=${id}" | jq -e 'length > 0' >/dev/null; then
      log "verify: client ${id} not found in realm ${REALM}"
      return 1
    fi
  done
  return 0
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

  # #364 — client scopes BEFORE clients: the record-store-artie client's
  # template assignment (`optionalClientScopes`) names
  # agents-jukebox-api-audience, which must exist when the client is created
  # or updated (S20 §8).
  local scope_json
  while IFS= read -r scope_json; do
    [ -z "$scope_json" ] && continue
    if _realm_reconcile_client_scope "$scope_json"; then
      changed=1
    fi
  done < <(jq -c '.clientScopes[]? // empty' "$tpl")

  local client_json
  while IFS= read -r client_json; do
    [ -z "$client_json" ] && continue
    if _realm_reconcile_client "$client_json"; then
      changed=1
    fi
  done < <(_realm_clients_json "$tpl")

  if console_client_confidential; then
    # Reverse sync (#255, retargeted by #285): the template's confidential
    # web client is the console's OIDC client, and Keycloak owns its
    # secret. Copy that value into the Secret the console mounts — never
    # the other way around (a PUT on the secret endpoint 404s on RHBK, and
    # a `secret` field in the client representation is ignored;
    # lessons.md). The public agents-jukebox-console client is left alone:
    # its template `publicClient: true` also heals a realm an earlier
    # flag-on run left confidential.
    local web_id
    web_id=$(kc_api GET "/clients?clientId=$(client_id_console_web)" | jq -r '.[0].id // empty') ||
      die "failed to look up client $(client_id_console_web) after the reconcile"
    [ -n "$web_id" ] || die "client $(client_id_console_web) not found after the reconcile"
    if _realm_sync_console_client_secret "$web_id"; then
      changed=1
    fi
  fi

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

  if [ -n "${TEST_USERS_NONADMIN:-}" ]; then
    local nonadmin_user nonadmin_users
    # load_params's TEST_USERS_NONADMIN validator checks the whole raw
    # string against an anchored regex before anything splits it, so by
    # the time we get here the value is known to be single-space
    # separated tokens matching ^[a-z0-9._-]{1,64}$ — no glob or
    # IFS-special characters. We still split with `read -ra` (no
    # pathname expansion, unlike an unquoted `for x in $value`) rather
    # than lean on that guarantee a second time.
    read -ra nonadmin_users <<<"$TEST_USERS_NONADMIN"
    for nonadmin_user in "${nonadmin_users[@]}"; do
      if _realm_ensure_nonadmin_test_user "$nonadmin_user"; then
        changed=1
      fi
    done
  fi

  if [ "$changed" = "1" ]; then
    log "reconciled"
  else
    log "unchanged"
  fi
}

# --- the console client secret (#255) ---------------------------------------

# #255/#285 — makes Secret agents-jukebox-console-client/client-secret
# byte-equal to the secret Keycloak holds for the console's web client
# agents-jukebox-console-web (the confidential client the console
# authenticates as when CONSOLE_CLIENT_CONFIDENTIAL=true). Keycloak OWNS
# the value: this only ever reads it (GET /clients/{id}/client-secret) and
# writes it into the Secret (create, or patch only when it differs). It
# does not try to push a chosen value into Keycloak: a PUT on that endpoint
# 404s on RHBK and a `secret` field in the client representation is
# ignored (lessons.md), and that PUT was the live #255 failure. The value
# only moves by pipe, never argv/a shell variable/a file (ADR-014).
#
# Returns 0 if it changed the Secret, 1 if the two were already byte-equal
# (the re-run proof — logged as `unchanged` by step_realm). Called from
# inside step_realm's own `if`, so errexit is suppressed for the whole call
# tree here and every failing call needs its explicit `|| die`.
_realm_sync_console_client_secret() {
  local id="$1" name="agents-jukebox-console-client" key="client-secret"
  # Fail with the real cause, not curl's bare 404: a public client has no
  # secret endpoint, and that 404 was exactly how the first flagged run
  # died. The template's web client is confidential, so this only fires on
  # a Keycloak that did not apply publicClient (or a direct call). Only jq's
  # verdict crosses the pipe: a confidential client's representation can
  # carry `.secret`, so it must never land whole in a shell variable
  # (review 255b M1).
  if ! kc_api GET "/clients/${id}" | jq -e '.publicClient == false' >/dev/null; then
    # Keep the two causes distinct: an unreadable client (or a missing
    # flag) is not the same failure as a client that is genuinely still
    # public. The second read is still pipe-only.
    kc_api GET "/clients/${id}" | jq -e '.publicClient != null' >/dev/null ||
      die "failed to read client $(client_id_console_web) while syncing its secret"
    die "client $(client_id_console_web) is still public; it has no client secret — re-run the 'realm' step (it reconciles the web client from the realm template)"
  fi

  # Validation-first read (the step_oidc_secret pattern): an absent or
  # empty `.value` is rotated exactly once with POST — the only way to get
  # a fresh value, since Keycloak refuses one we choose. A transient read
  # failure also lands here; if the rotate then fails too, the die below
  # reports it instead of writing an empty Secret.
  if ! kc_api GET "/clients/${id}/client-secret" |
    jq -e '(.value // "") | strings | length > 0' >/dev/null; then
    kc_api POST "/clients/${id}/client-secret" |
      jq -e '(.value // "") | strings | length > 0' >/dev/null ||
      die "could not read or rotate the client secret on client ${id}"
  fi

  # Equal only when the Keycloak read, its validation and cmp all
  # succeeded: the read is the pipeline's first stage, so with pipefail
  # a failed or empty read makes the whole `if` false and falls through
  # to the apply path, which re-validates. A fresh namespace can no
  # longer compare two empty sides and masquerade as `unchanged` after a
  # transient read failure (review 255b M3). The value still only moves
  # through pipes.
  if kc_api GET "/clients/${id}/client-secret" |
    jq -e -j '.value // empty | strings | select(length > 0)' |
    cmp -s - <(oc -n "$NS" get secret "$name" -o jsonpath="{.data.${key}}" 2>/dev/null | base64 -d); then
    return 1
  fi

  # Fail closed immediately before the write: a GET that fails or yields
  # an empty/non-string `.value` after the validation read above must die
  # before secret_apply can create or patch the Secret to nothing (review
  # 255b M3). `jq -e` exits non-zero when it emits nothing, so a broken
  # read can never hand secret_apply an empty stream that becomes an
  # empty stored value.
  kc_api GET "/clients/${id}/client-secret" |
    jq -e '(.value // "") | strings | length > 0' >/dev/null ||
    die "could not read a non-empty client secret from Keycloak; refusing to write Secret ${name}/${key}"

  kc_api GET "/clients/${id}/client-secret" |
    jq -e -j '.value // empty | strings | select(length > 0)' |
    secret_apply "$name" "$key" ||
    die "failed to write Secret ${name}/${key} from the Keycloak client secret"
  _restart_console_if_mounting_client_secret
  log "console client secret synced from Keycloak ($name/$key)"
  return 0
}

# #255/#285/#300 — secret-free assertion for `install.sh verify`
# (flag-gated by the caller). Prints no value: the four states are the web
# client's publicClient flag, the Secret key's presence, the Secret's
# byte-equality with the web client's CURRENT Keycloak secret (#300), and
# the public console client's publicClient flag. A confidential client's
# representation can carry `.secret`, so each client read is pipe-only and
# only the projected field may cross the pipe (review 255b M1, 285 r1 M1).
# `kc_token` dies when the admin token cannot be obtained — verify cannot
# assert without it — but a client-read failure returns 1 so step_verify
# reports it next to every other pending failure, and an empty projection
# (a 200 answer of `[]`, i.e. the client does not exist) is treated as that
# same lookup failure instead of a wrong flag (285 r1).
_verify_console_client_confidential() {
  kc_token
  local web_public console_public
  # `// empty` cannot project this flag: jq's alternative operator also
  # drops `false`, which is exactly the value that proves the web client
  # confidential. The type guard emits the boolean as `true`/`false` and
  # nothing for a missing field or an empty list.
  if ! web_public=$(kc_api GET "/clients?clientId=$(client_id_console_web)" |
    jq -r '.[0].publicClient | if type == "boolean" then tostring else empty end') ||
    [ -z "$web_public" ]; then
    log "verify: could not read client $(client_id_console_web) from Keycloak"
    return 1
  fi
  if [ "$web_public" != "false" ]; then
    log "verify: console web client $(client_id_console_web) is not confidential"
    return 1
  fi
  oc -n "$NS" get secret agents-jukebox-console-client -o json |
    jq -e '.data["client-secret"] | strings | length > 0' >/dev/null || {
      log "verify: Secret agents-jukebox-console-client has no client-secret"
      return 1
    }
  # #300 — the Secret must hold the web client's CURRENT Keycloak secret,
  # not one an earlier install left behind (the #255 flag-on run stored
  # the old public client's value, and the console then 401s
  # invalid_client until `realm` rewrites the Secret).
  # Read-only: only `.id`/`.value` cross the pipe and cmp compares two
  # streams, so no secret byte is printed; verify never POSTs — the rotate
  # is `realm`'s job. The client read gets its own lookup-failure line, and
  # the secret read is validated first so an unreadable value is not
  # misreported as staleness.
  local web_id
  if ! web_id=$(kc_api GET "/clients?clientId=$(client_id_console_web)" |
    jq -r '.[0].id | if type == "string" then . else empty end') ||
    [ -z "$web_id" ]; then
    log "verify: could not read client $(client_id_console_web) from Keycloak"
    return 1
  fi
  if ! kc_api GET "/clients/${web_id}/client-secret" |
    jq -e '(.value // "") | strings | length > 0' >/dev/null; then
    log "verify: could not read the client secret of $(client_id_console_web) from Keycloak"
    return 1
  fi
  if ! kc_api GET "/clients/${web_id}/client-secret" |
    jq -e -j '.value // empty | strings | select(length > 0)' |
    cmp -s - <(oc -n "$NS" get secret agents-jukebox-console-client -o jsonpath='{.data.client-secret}' 2>/dev/null | base64 -d); then
    log "verify: Secret agents-jukebox-console-client/client-secret is stale — it is not the current agents-jukebox-console-web secret; run 'install.sh realm console' (the 'realm' step owns the value)"
    return 1
  fi
  if ! console_public=$(kc_api GET "/clients?clientId=$(client_id_console)" |
    jq -r '.[0].publicClient | if type == "boolean" then tostring else empty end') ||
    [ -z "$console_public" ]; then
    log "verify: could not read client $(client_id_console) from Keycloak"
    return 1
  fi
  [ "$console_public" = "true" ] || {
    log "verify: console client $(client_id_console) is not public — the openshell CLI device grant needs it public"
    return 1
  }
}

# --- the `oidc-secret` step --------------------------------------------------

# Pipes the gateway client's current secret straight from the admin API
# into a Secret manifest (`/dev/stdin`), and only compares it against the
# live Secret's decoded value — the plaintext never lands in a shell
# variable, argv, or a file (ADR-014). A rollout restart follows only
# on an actual change (the console's token cache holds the old credential).
step_oidc_secret() {
  log "==> step: oidc-secret"
  kc_token

  local gw_id secret_key
  gw_id=$(kc_api GET "/clients?clientId=$(client_id_gateway)" | jq -r '.[0].id // empty')
  [ -n "$gw_id" ] || die "client $(client_id_gateway) not found; run the 'realm' step first"

  # The chart's Secret key name for the gateway client secret (values.yaml
  # console.openshell.oidc.secretKey has no default — console-deployment.yaml
  # mounts it at a fixed name); confirmed against the chart template.
  secret_key="client-secret"

  # Validate before ever applying (review finding S2), without putting
  # the plaintext in a shell variable — that would break the "the
  # plaintext never lands in a shell variable, argv, or a file" promise
  # in this function's own docstring above. A validation-only GET first:
  # `.value` must be present, a string, and non-empty, so a transient
  # failure (an empty body, or a JSON `null`) is caught before it could
  # ever become the literal string "null" or an empty secret applied to
  # the cluster. The real fetch-and-apply below stays pipe-only; `jq -j
  # '.value // empty'` means a `null` (or missing) `.value` becomes
  # nothing on stdout rather than the 4-byte string "null".
  kc_api GET "/clients/${gw_id}/client-secret" | jq -e '.value | strings | length > 0' >/dev/null ||
    die "gateway client secret came back empty or non-string; refusing to apply it"

  if oc -n "$NS" get secret agents-jukebox-oidc >/dev/null 2>&1; then
    if cmp -s \
      <(kc_api GET "/clients/${gw_id}/client-secret" | jq -j '.value // empty') \
      <(oc -n "$NS" get secret agents-jukebox-oidc -o jsonpath="{.data.${secret_key}}" | base64 -d); then
      log "unchanged"
      return 0
    fi
  fi

  kc_api GET "/clients/${gw_id}/client-secret" |
    jq -j '.value // empty' |
    secret_apply agents-jukebox-oidc "$secret_key"

  if oc -n "$NS" get deploy/agents-jukebox-console >/dev/null 2>&1; then
    oc -n "$NS" rollout restart deploy/agents-jukebox-console
  fi
  log "gateway client secret applied to agents-jukebox-oidc"
}
