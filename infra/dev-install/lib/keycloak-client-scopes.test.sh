#!/usr/bin/env bash
# lib/keycloak-client-scopes.test.sh — #364: the realm template's
# `clientScopes` / `optionalClientScopes` reconcile (S20 §8). Proves, with a
# file-backed Keycloak admin API stub and no cluster:
#
# 1. a fresh `step_realm` creates the audience client scope
#    `agents-jukebox-api-audience` (with its oidc-audience-mapper) BEFORE the
#    record-store-artie client that names it in `optionalClientScopes` — the
#    stub fails the client POST if the scope does not exist yet, so an order
#    regression is a hard failure;
# 2. that client assignment is a UNION: a live optional scope
#    (`offline_access`) survives the reconcile, and the new one is added;
# 3. a re-run converges to `unchanged` with zero write calls (scope, mapper,
#    client and realm reads only);
# 4. a drifted scope is PUT with its live protocolMappers preserved (the
#    per-name mapper reconcile owns their content), its id is preserved, and
#    the drifted mapper is PUT back by name;
# 5. a fresh client (no seeded stub) is POSTed with NO scope name arrays —
#    Keycloak 26.4 would treat them as the complete set and drop the
#    inherited basic/roles scopes — and gains the audience scope through the
#    dedicated additive endpoint afterwards;
# 6. the template's client-scope rules are exercised through the REAL
#    realm JSON, not a fixture copy.
#
# Standalone, not sourced by install.sh — run by hand or from the CI
# `infra/dev-install/lib/*.test.sh` loop:
#
#   infra/dev-install/lib/keycloak-client-scopes.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=infra/dev-install/lib/common.sh disable=SC1091
source "$SCRIPT_DIR/common.sh"
# shellcheck source=infra/dev-install/lib/keycloak.sh disable=SC1091
source "$SCRIPT_DIR/keycloak.sh"

# Minimal globals the sourced functions read.
NS="aj-client-scopes-test"
PUBLIC_URL="https://console.example.invalid"
REALM="agents-jukebox"
KEYCLOAK_URL="https://sso.example.invalid"
KEYCLOAK_NAMESPACE="keycloak"
CONSOLE_CLIENT_CONFIDENTIAL="false"
TEST_USER=""
TEST_USERS_NONADMIN=""

# step_realm's first step is the master-realm admin token (oc + the
# keycloak-initial-admin Secret); the reconcile under test runs after it.
kc_token() { KC_TOKEN="test-token"; }

TPL="$(realm_template_path)"
[ -f "$TPL" ] || {
  printf 'FAIL: missing realm template %s\n' "$TPL" >&2
  exit 1
}

STATE=$(mktemp -d)
trap 'rm -rf -- "$STATE"' EXIT
CASE=""

fail=0
ok() { printf 'ok: %s\n' "$*"; }
bad() {
  printf 'FAIL: %s\n' "$*" >&2
  fail=1
}

# Fresh per-case state directory. The stubs below read/write it.
reset_case() {
  CASE="$STATE/case"
  rm -rf -- "$CASE"
  mkdir -p -- "$CASE/scopes" "$CASE/clients" "$CASE/client-scopes"
}

# --- file-backed Keycloak admin API stub ------------------------------------

scope_file() { printf '%s/scopes/%s.json' "$CASE" "$1"; }
client_file() { printf '%s/clients/%s.json' "$CASE" "$1"; }
client_scopes_file() { printf '%s/client-scopes/%s.json' "$CASE" "$1"; }
calls() { printf '%s/calls.log' "$CASE"; }

# Prints the JSON array of every stored scope (each file is a full
# ClientScopeRepresentation, protocolMappers included).
list_scopes() {
  local f out='[]'
  for f in "$CASE"/scopes/*.json; do
    [ -f "$f" ] || continue
    out=$(jq -c --slurpfile s "$f" '. + $s' <<<"$out")
  done
  printf '%s\n' "$out"
}

# Writes a scope representation, assigning ids the way Keycloak does.
store_scope() {
  local body="$1" name
  name=$(jq -r '.name' <<<"$body")
  jq -c --arg id "scope-$name" '
    . + {id:$id}
    | .protocolMappers = ((.protocolMappers // [])
        | map(if .id then . else . + {id:("mapper-" + .name)} end))
  ' <<<"$body" >"$(scope_file "$name")"
}

# Seeds one client per template entry; record-store-artie starts WITHOUT the
# new optional scope but WITH an older one the reconcile must not prune. The
# client representation carries no scope names (Keycloak reports the actual
# assignments from the dedicated endpoint, which is what the stub models).
seed_clients() {
  local skip="${1:-}" c cid body scopes
  while IFS= read -r c; do
    [ -z "$c" ] && continue
    cid=$(jq -r '.clientId' <<<"$c")
    [ "$cid" = "$skip" ] && continue
    body=$(jq -c '. + {id:("client-" + .clientId), protocolMappers:[]}' <<<"$c")
    if [ "$cid" = "record-store-artie" ]; then
      body=$(jq -c '.optionalClientScopes = ["offline_access"]' <<<"$body")
    fi
    scopes=$(jq -c '.optionalClientScopes // []' <<<"$body")
    printf '%s' "$scopes" >"$(client_scopes_file "$cid")"
    jq -c 'del(.optionalClientScopes)' <<<"$body" >"$(client_file "$cid")"
  done < <(jq -c '.clients[]' "$TPL")
}

kc_api() {
  local method="$1" path="$2"
  shift 2
  local body sid mid name missing=0 sc

  case "$method $path" in
    "GET ")
      cat "$CASE/realm.json"
      ;;
    "PUT ")
      cat >"$CASE/realm.json"
      printf 'PUT realm\n' >>"$(calls)"
      ;;
    "GET /client-scopes")
      list_scopes
      ;;
    "POST /client-scopes")
      body=$(cat)
      store_scope "$body"
      printf 'POST scope %s\n' "$(jq -r '.name' <<<"$body")" >>"$(calls)"
      ;;
    "GET /client-scopes/"*"/protocol-mappers/models")
      sid=${path#/client-scopes/}
      sid=${sid%/protocol-mappers/models}
      name=${sid#scope-}
      jq -c '.protocolMappers // []' <"$(scope_file "$name")"
      ;;
    "POST /client-scopes/"*"/protocol-mappers/models")
      sid=${path#/client-scopes/}
      sid=${sid%/protocol-mappers/models}
      name=${sid#scope-}
      body=$(cat)
      jq -c --argjson body "$body" --arg id "mapper-$(jq -r '.name' <<<"$body")" \
        '.protocolMappers = ((.protocolMappers // []) + [($body + {id:$id})])' \
        <"$(scope_file "$name")" >"$(scope_file "$name").tmp"
      mv "$(scope_file "$name").tmp" "$(scope_file "$name")"
      printf 'POST scope-mapper %s\n' "$(jq -r '.name' <<<"$body")" >>"$(calls)"
      ;;
    "PUT /client-scopes/"*"/protocol-mappers/models/"*)
      sid=${path#/client-scopes/}
      mid=${sid##*/}
      sid=${sid%%/*}
      name=${sid#scope-}
      body=$(cat)
      jq -c --argjson body "$body" --arg mid "$mid" \
        '.protocolMappers = ((.protocolMappers // [])
            | map(if .id == $mid then ($body + {id:$mid}) else . end))' \
        <"$(scope_file "$name")" >"$(scope_file "$name").tmp"
      mv "$(scope_file "$name").tmp" "$(scope_file "$name")"
      printf 'PUT scope-mapper %s\n' "$mid" >>"$(calls)"
      ;;
    "PUT /client-scopes/"*)
      sid=${path#/client-scopes/}
      body=$(cat)
      name=$(jq -r '.name' <<<"$body")
      # The reconcile must carry the live mapper list (Keycloak applies the
      # representation's mappers); a PUT that dropped it would prune an
      # admin-added mapper or ask Keycloak to read a null list.
      local live_mappers
      live_mappers=$(jq -c '.protocolMappers // []' <"$(scope_file "$name")")
      if [ "$(jq -S -c '.protocolMappers // []' <<<"$body")" != \
        "$(jq -S -c . <<<"$live_mappers")" ]; then
        printf 'SCOPE-PUT-DROPPED-MAPPERS\n' >>"$(calls)"
      fi
      jq -c --arg id "$sid" '. + {id:$id}' <<<"$body" >"$(scope_file "$name")"
      printf 'PUT scope %s\n' "$name" >>"$(calls)"
      ;;
    "GET /clients?clientId="*)
      local cid=${path#/clients?clientId=}
      if [ -f "$(client_file "$cid")" ]; then
        local scopes='[]'
        [ -f "$(client_scopes_file "$cid")" ] && scopes=$(cat "$(client_scopes_file "$cid")")
        printf '[%s]\n' "$(jq -c --argjson scopes "$scopes" '.optionalClientScopes = $scopes' \
          "$(client_file "$cid")")"
      else
        printf '[]\n'
      fi
      ;;
    "POST /clients")
      body=$(cat)
      local cid
      cid=$(jq -r '.clientId' <<<"$body")
      printf '%s' "$body" >"$(client_file "$cid").post"
      if jq -e 'has("optionalClientScopes") or has("defaultClientScopes")' <<<"$body" >/dev/null; then
        printf 'POST-CLIENT-SCOPE-ARRAYS %s\n' "$cid" >>"$(calls)"
      fi
      # Order check: a client naming an optional scope requires it to exist.
      while IFS= read -r sc; do
        [ -z "$sc" ] && continue
        [ -f "$(scope_file "$sc")" ] || missing=1
      done < <(jq -r '.optionalClientScopes[]? // empty' <<<"$body")
      if [ "$missing" = "1" ]; then
        printf 'ORDER-VIOLATION %s\n' "$cid" >>"$(calls)"
        return 1
      fi
      jq -c --arg id "client-$cid" '
        . + {id:$id}
        | .protocolMappers = ((.protocolMappers // [])
            | map(if .id then . else . + {id:("mapper-" + .name)} end))
        | del(.optionalClientScopes)
      ' <<<"$body" >"$(client_file "$cid")"
      # Keycloak's create/PUT scope name arrays do not attach scopes; the
      # dedicated endpoint does (acceptance #364 round 2).
      printf '[]' >"$(client_scopes_file "$cid")"
      printf 'POST client %s\n' "$cid" >>"$(calls)"
      ;;
    "GET /clients/"*"/protocol-mappers/models")
      sid=${path#/clients/}
      sid=${sid%/protocol-mappers/models}
      jq -c '.protocolMappers // []' <"$(client_file "${sid#client-}")"
      ;;
    "POST /clients/"*"/protocol-mappers/models")
      sid=${path#/clients/}
      sid=${sid%/protocol-mappers/models}
      body=$(cat)
      jq -c --argjson body "$body" --arg id "mapper-$(jq -r '.name' <<<"$body")" \
        '.protocolMappers = ((.protocolMappers // []) + [($body + {id:$id})])' \
        <"$(client_file "${sid#client-}")" >"$(client_file "${sid#client-}").tmp"
      mv "$(client_file "${sid#client-}").tmp" "$(client_file "${sid#client-}")"
      printf 'POST client-mapper %s\n' "$(jq -r '.name' <<<"$body")" >>"$(calls)"
      ;;
    "PUT /clients/"*"/protocol-mappers/models/"*)
      sid=${path#/clients/}
      mid=${sid##*/}
      sid=${sid%%/*}
      body=$(cat)
      jq -c --argjson body "$body" --arg mid "$mid" \
        '.protocolMappers = ((.protocolMappers // [])
            | map(if .id == $mid then ($body + {id:$mid}) else . end))' \
        <"$(client_file "${sid#client-}")" >"$(client_file "${sid#client-}").tmp"
      mv "$(client_file "${sid#client-}").tmp" "$(client_file "${sid#client-}")"
      printf 'PUT client-mapper %s\n' "$mid" >>"$(calls)"
      ;;
    "GET /clients/"*"/optional-client-scopes")
      sid=${path#/clients/}
      sid=${sid%/optional-client-scopes}
      if [ -f "$(client_scopes_file "${sid#client-}")" ]; then
        jq -c '[.[] | {id: ("scope-" + .), name: .}]' "$(client_scopes_file "${sid#client-}")"
      else
        printf '[]\n'
      fi
      ;;
    "PUT /clients/"*"/optional-client-scopes/"*)
      sid=${path#/clients/}
      scope_id=${sid##*/}
      sid=${sid%%/*}
      cid=${sid#client-}
      printf 'PUT client-optional-scope %s %s\n' "$cid" "${scope_id#scope-}" >>"$(calls)"
      local current='[]'
      [ -f "$(client_scopes_file "$cid")" ] && current=$(cat "$(client_scopes_file "$cid")")
      jq -c --arg n "${scope_id#scope-}" '. + (if index($n) then [] else [$n] end)' \
        <<<"$current" >"$(client_scopes_file "$cid")"
      ;;
    "PUT /clients/"*)
      sid=${path#/clients/}
      cat >"$(client_file "${sid#client-}").tmp"
      jq -c --arg id "$sid" '.id = $id' <"$(client_file "${sid#client-}").tmp" \
        >"$(client_file "${sid#client-}")"
      rm -f -- "$(client_file "${sid#client-}").tmp"
      printf 'PUT client %s\n' "${sid#client-}" >>"$(calls)"
      ;;
    "GET /groups?search="*)
      name=${path#/groups?search=}
      name=${name%&exact=true}
      printf '[{"id":"group-%s","name":"%s","path":"/%s"}]\n' "$name" "$name" "$name"
      ;;
    *)
      printf 'stub: unhandled kc_api %s %s\n' "$method" "$path" >&2
      return 1
      ;;
  esac
}

seed_realm() {
  jq -c '.realm' "$TPL" >"$CASE/realm.json"
}

run_realm() {
  step_realm 2>"$CASE/step.log"
}

# --- case 1: fresh reconcile, order, union ----------------------------------

reset_case
seed_realm
seed_clients
if run_realm; then
  ok "step_realm reconciled a fresh realm"
else
  bad "step_realm failed on a fresh realm (see $CASE/step.log)"
fi

scope="$CASE/scopes/agents-jukebox-api-audience.json"
if [ -f "$scope" ]; then
  ok "client scope agents-jukebox-api-audience created"
else
  bad "client scope agents-jukebox-api-audience was not created"
fi
if jq -e '
    .protocol == "openid-connect"
    and (.protocolMappers
      | map(select(.protocolMapper == "oidc-audience-mapper"
          and .config["included.client.audience"] == "agents-jukebox-api"))
      | length) == 1
  ' "$scope" >/dev/null 2>&1; then
  ok "the scope carries the agents-jukebox-api audience mapper"
else
  bad "the scope's audience mapper is missing or wrong"
fi

artie="$CASE/clients/record-store-artie.json"
artie_scopes="$CASE/client-scopes/record-store-artie.json"
if jq -e '.attributes["standard.token.exchange.enabled"] == "true"' "$artie" >/dev/null 2>&1 &&
  jq -e '
    index("agents-jukebox-api-audience") != null
    and index("offline_access") != null
  ' "$artie_scopes" >/dev/null 2>&1; then
  ok "record-store-artie carries the exchange switch; optional scopes are UNIONED (live offline_access kept)"
else
  bad "record-store-artie's attributes/optionalClientScopes are wrong: $(cat "$artie" 2>/dev/null) / $(cat "$artie_scopes" 2>/dev/null)"
fi

if grep -q '^PUT client-optional-scope record-store-artie agents-jukebox-api-audience$' "$(calls)"; then
  ok "an EXISTING record-store-artie gained the audience scope through the dedicated scope endpoint"
else
  bad "the audience scope was not attached to the existing record-store-artie through the dedicated endpoint: $(cat "$(calls)")"
fi

if grep -q 'ORDER-VIOLATION' "$(calls)"; then
  bad "a client was written before its optional client scope existed"
else
  ok "client scopes reconcile before clients"
fi
if [ "$(grep -n 'POST scope agents-jukebox-api-audience' "$(calls)" | cut -d: -f1)" -lt \
  "$(grep -n 'record-store-artie' "$(calls)" | head -1 | cut -d: -f1)" ]; then
  ok "the scope POST precedes the first record-store-artie write"
else
  bad "the audience scope was created after record-store-artie"
fi

# --- case 2: a re-run converges to unchanged with zero writes ---------------

: >"$(calls)"
if run_realm; then
  ok "step_realm re-run succeeded"
else
  bad "step_realm re-run failed"
fi
if grep -q 'reconciled' "$CASE/step.log"; then
  bad "a converged re-run still reported changes"
elif grep -q 'unchanged' "$CASE/step.log"; then
  ok "a converged re-run reports unchanged"
else
  bad "a converged re-run reported neither unchanged nor reconciled: $(cat "$CASE/step.log")"
fi
if [ -s "$(calls)" ]; then
  bad "a converged re-run wrote to Keycloak: $(cat "$(calls)")"
else
  ok "a converged re-run issued no write calls"
fi

# --- case 3: a drifted scope is PUT without its mappers, by name ------------

: >"$(calls)"
tmp=$(mktemp)
jq -c '
  .attributes["display.on.consent.screen"] = "true"
  | .protocolMappers = (.protocolMappers
      | map(if .protocolMapper == "oidc-audience-mapper"
          then .config["included.client.audience"] = "wrong-audience" else . end))
' "$scope" >"$tmp"
mv "$tmp" "$scope"

if _realm_reconcile_client_scope "$(jq -c '.clientScopes[0]' "$TPL")"; then
  ok "a drifted scope is detected as changed"
else
  bad "a drifted scope was reported unchanged"
fi
if grep -q 'SCOPE-PUT-DROPPED-MAPPERS' "$(calls)"; then
  bad "the scope PUT dropped the live mapper list (an admin mapper would be pruned)"
else
  ok "the scope PUT preserves the live mapper list"
fi
if jq -e '
    .id == "scope-agents-jukebox-api-audience"
    and .attributes["display.on.consent.screen"] == "false"
    and (.protocolMappers
      | map(select(.protocolMapper == "oidc-audience-mapper"
          and .config["included.client.audience"] == "agents-jukebox-api"))
      | length) == 1
  ' "$scope" >/dev/null 2>&1; then
  ok "the scope converged with its id and mapper restored"
else
  bad "the scope did not converge: $(cat "$scope")"
fi
if grep -q 'PUT scope-mapper mapper-agents-jukebox-api-audience' "$(calls)"; then
  ok "the drifted mapper was updated by name"
else
  bad "the drifted mapper was not updated by name: $(cat "$(calls)")"
fi

# --- case 4: a FRESH client is created without scope name arrays -----------
#
# The seeded cases exercise the EXISTING-client path. A realm without
# record-store-artie must create it with no scope name arrays (Keycloak 26.4
# treats them as the complete set and drops the inherited basic/roles scopes)
# and then gain the audience scope through the dedicated additive endpoint.

reset_case
seed_realm
seed_clients record-store-artie
if run_realm; then
  ok "step_realm reconciled a realm where record-store-artie did not exist yet"
else
  bad "step_realm failed creating a fresh record-store-artie (see $CASE/step.log)"
fi

post_body="$CASE/clients/record-store-artie.json.post"
if [ -f "$post_body" ] &&
  jq -e 'has("optionalClientScopes") or has("defaultClientScopes") | not' "$post_body" >/dev/null 2>&1; then
  ok "the fresh-client POST carries no scope name arrays"
else
  bad "the fresh-client POST carries scope name arrays (Keycloak would drop the inherited scopes): $(cat "$post_body" 2>/dev/null)"
fi
if grep -q '^PUT client-optional-scope record-store-artie agents-jukebox-api-audience$' "$(calls)"; then
  ok "the fresh client gains the audience scope through the dedicated endpoint"
else
  bad "the fresh client did not gain the audience scope through the dedicated endpoint: $(cat "$(calls)")"
fi
if jq -e 'index("agents-jukebox-api-audience") != null' \
  "$CASE/client-scopes/record-store-artie.json" >/dev/null 2>&1; then
  ok "the fresh client's optional scopes contain the audience scope"
else
  bad "the fresh client's optional scopes are missing the audience scope"
fi
if jq -e '.attributes["standard.token.exchange.enabled"] == "true"' \
  "$CASE/clients/record-store-artie.json" >/dev/null 2>&1; then
  ok "the fresh client keeps its exchange switch"
else
  bad "the fresh client lost its exchange switch"
fi

exit "$fail"
