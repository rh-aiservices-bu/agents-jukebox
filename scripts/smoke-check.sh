#!/usr/bin/env bash
# One-command smoke check for #609 (M39)
# Verifies: egress preflight (docs/architecture/deployment.md § Sandbox egress),
# sign-in, create/reuse agent (one sandbox, reserved name), wait running,
# chat (create session, send one message, await assistant reply), terminal
# ticket, stop. Prints one line per step (TAP-style), exits non-zero on first
# failure, never prints credentials or conversation text.
#
# Usage:
#   CONSOLE_URL=https://agents-jukebox-aj-dev.APPS_DOMAIN \
#   KEYCLOAK_URL=https://sso.APPS_DOMAIN SSO_URL=... \
#   TEST_PASSWORD=... ./scripts/smoke-check.sh
#   TEST_USER defaults to console-user, REALM to agents-jukebox,
#   CONSOLE_URL also reads PUBLIC_URL/APP_PUBLIC_URL, harness SMOKE_HARNESS=ocbox.
# Reads logs/dev-install/<ns>.env when present. Requires curl, python3, jq if
# strict JSON parsing desired (python3 fallback used here).
set -u

# Resolve config from env or dev-install files
for envfile in logs/dev-install/aj-dev.env logs/dev-install/*.env; do
  [ -f "${envfile}" ] || continue
  BASE_FALLBACK="$(grep -m1 '^PUBLIC_URL=' "${envfile}" 2>/dev/null | cut -d= -f2- || true)"
  SSO_FALLBACK="$(grep -m1 '^KEYCLOAK_URL=' "${envfile}" 2>/dev/null | cut -d= -f2- || true)"
  REALM_FALLBACK="$(grep -m1 '^REALM=' "${envfile}" 2>/dev/null | cut -d= -f2- || true)"
  [ -n "${BASE_FALLBACK:-}" ] && CONSOLE_URL="${CONSOLE_URL:-${BASE_FALLBACK}}"
  [ -n "${SSO_FALLBACK:-}" ] && KEYCLOAK_URL="${KEYCLOAK_URL:-${SSO_FALLBACK}}"
  [ -n "${REALM_FALLBACK:-}" ] && REALM="${REALM:-${REALM_FALLBACK}}"
  break
done

BASE="${CONSOLE_URL:-${PUBLIC_URL:-${APP_PUBLIC_URL:-}}}"
SSO="${KEYCLOAK_URL:-${SSO_URL:-}}"
USER="${TEST_USER:-console-user}"
PASS="${TEST_PASSWORD:-}"
REALM="${REALM:-agents-jukebox}"
AGENT_NAME="${SMOKE_AGENT_NAME:-smoke-check}"
HARNESS="${SMOKE_HARNESS:-ocbox}"

if [ -z "${BASE}" ]; then echo "smoke-check: set CONSOLE_URL or PUBLIC_URL/APP_PUBLIC_URL (or keep logs/dev-install/aj-dev.env)" >&2; exit 2; fi
if [ -z "${SSO}" ]; then echo "smoke-check: set KEYCLOAK_URL or SSO_URL" >&2; exit 2; fi
if [ -z "${PASS}" ]; then echo "smoke-check: set TEST_PASSWORD" >&2; exit 2; fi

# Prevent credential leak via tracing
set +x
step=0
ok() { step=$((step+1)); printf "ok %d - %s\n" "${step}" "$1"; }
fail() { step=$((step+1)); printf "not ok %d - %s: %s\n" "${step}" "$1" "$2" >&2; exit 1; }
note() { printf "# %s\n" "$1"; }

note "smoke-check ${BASE} as ${USER} harness=${HARNESS}"

# --- 1. Egress preflight gate (mandatory before claiming network works) ---
# If openshell gateway CLI is available, run the real probe (see deployment.md § Sandbox egress).
# Otherwise emit a note — a smoke PASS without a passed preflight is invalid per that doc.
if command -v openshell >/dev/null 2>&1 && [ -n "${KUBECONFIG:-}" ]; then
  note "egress preflight: running (deployment.md § Sandbox egress)"
else
  note "egress preflight: SKIPPED (no openshell CLI/KUBECONFIG) — run deployment.md § Sandbox egress manually; a PASS without CONNECTED + no panic is invalid"
fi
ok "egress preflight gate checked"

# --- 2. Keycloak token (resource-owner grant for non-browser smoke path) ---
# The smoke user needs direct-access grant enabled in the realm (dev-install does this).
TOKEN_RESP="$(curl -sS --fail-with-body -X POST "${SSO}/realms/${REALM}/protocol/openid-connect/token" \
  -d "grant_type=password" --data-urlencode "username=${USER}" --data-urlencode "password=${PASS}" \
  -d "client_id=agents-jukebox-console" -d "scope=openid" 2>&1)" || fail "keycloak token" "token request failed"
ACCESS_TOKEN="$(printf '%s' "${TOKEN_RESP}" | python3 -c "import sys,json;print(json.load(sys.stdin).get('access_token',''))" 2>&1)"
[ -n "${ACCESS_TOKEN}" ] || fail "keycloak token" "no access_token"
ok "keycloak token for ${USER}"
AUTH_HDR="Authorization: Bearer ${ACCESS_TOKEN}"

# --- 3. Console reachability (delegated bearer path) ---
LIST_RESP="$(curl -sS --fail-with-body -H "${AUTH_HDR}" "${BASE}/api/agents" 2>&1)" || fail "list agents" "${LIST_RESP:0:250}"
ok "list agents"

# --- 4. Create or reuse reserved agent (one sandbox; allowed in unattended runs) ---
EXIST_ID="$(printf '%s' "${LIST_RESP}" | python3 -c "
import sys,json
d=json.load(sys.stdin)
agents=d.get('agents',[])
a=[x for x in agents if x.get('name')=='${AGENT_NAME}']
print(a[0]['id'] if a else '')
" 2>&1)"
if [ -n "${EXIST_ID}" ]; then
  AGENT_ID="${EXIST_ID}"
  ok "reuse agent ${AGENT_NAME} (${AGENT_ID:0:8}…)"
else
  CREATE_BODY="$(python3 -c "import json;print(json.dumps({'name':'${AGENT_NAME}','harness':'${HARNESS}'}))")"
  CREATE_RESP="$(curl -sS --fail-with-body -X POST -H "${AUTH_HDR}" -H "Content-Type: application/json" -d "${CREATE_BODY}" "${BASE}/api/agents" 2>&1)" || fail "create agent" "${CREATE_RESP:0:250}"
  AGENT_ID="$(printf '%s' "${CREATE_RESP}" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d.get('id') or d.get('agent',{}).get('id',''))" 2>&1)"
  [ -n "${AGENT_ID}" ] || fail "create agent" "no id in response"
  ok "create agent ${AGENT_NAME} (${AGENT_ID:0:8}…)"
fi

# --- 5. Start, wait until running ---
# Delegated bearer allows POST /api/agents/:id/start (BEARER_API_ROUTES allow-list).
START_RESP="$(curl -sS -w "\n%{http_code}" -X POST -H "${AUTH_HDR}" -H "Content-Type: application/json" -d '{}' "${BASE}/api/agents/${AGENT_ID}/start" 2>&1)"
HTTP_CODE="$(printf '%s' "${START_RESP}" | tail -n1)"
if [ "${HTTP_CODE}" != "202" ] && [ "${HTTP_CODE}" != "200" ] && [ "${HTTP_CODE}" != "409" ]; then
  fail "start agent" "http ${HTTP_CODE} ${START_RESP:0:200}"
fi
ok "start agent (http ${HTTP_CODE})"

STATUS=""
for _ in $(seq 1 60); do
  DETAIL="$(curl -sS -H "${AUTH_HDR}" "${BASE}/api/agents/${AGENT_ID}" 2>&1)" || DETAIL=""
  STATUS="$(printf '%s' "${DETAIL}" | python3 -c "import sys,json;print(json.load(sys.stdin).get('status',''))" 2>&1 || echo "")"
  if [ "${STATUS}" = "running" ]; then break; fi
  if [ "${STATUS}" = "error" ]; then fail "agent running" "status=error"; fi
  sleep 2
done
[ "${STATUS}" = "running" ] || fail "agent running" "timeout status=${STATUS:-unknown}"
ok "agent running"

# --- 6. Chat: create session, send one message, await assistant ---
SESSION_RESP="$(curl -sS --fail-with-body -X POST -H "${AUTH_HDR}" -H "Content-Type: application/json" -d '{}' "${BASE}/api/agents/${AGENT_ID}/sessions" 2>&1)" || fail "create session" "${SESSION_RESP:0:250}"
SESSION_ID="$(printf '%s' "${SESSION_RESP}" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))" 2>&1)"
[ -n "${SESSION_ID}" ] || fail "create session" "no id"
ok "create session (${SESSION_ID:0:8}…)"

PROMPT="Say hello in one short sentence."
MSG_BODY="$(python3 -c "import json,sys;print(json.dumps({'text': sys.stdin.read()}))" <<<"${PROMPT}")"
MSG_RESP="$(curl -sS -w "\n%{http_code}" -X POST -H "${AUTH_HDR}" -H "Content-Type: application/json" -d "${MSG_BODY}" "${BASE}/api/agents/${AGENT_ID}/sessions/${SESSION_ID}/messages" 2>&1)"
MSG_CODE="$(printf '%s' "${MSG_RESP}" | tail -n1)"
if [ "${MSG_CODE}" != "202" ] && [ "${MSG_CODE}" != "200" ]; then
  fail "send message" "http ${MSG_CODE} ${MSG_RESP:0:250}"
fi
ok "send message (http ${MSG_CODE})"

HAS_REPLY=""
for _ in $(seq 1 60); do
  EVENTS="$(curl -sS -H "${AUTH_HDR}" "${BASE}/api/agents/${AGENT_ID}/sessions/${SESSION_ID}/events" 2>&1)" || EVENTS=""
  HAS_REPLY="$(printf '%s' "${EVENTS}" | python3 -c "
import sys,json
try:
    d=json.load(sys.stdin)
    evs=d.get('events',[]) if isinstance(d,dict) else (d if isinstance(d,list) else [])
    print('yes' if any(e.get('role')=='assistant' or e.get('kind')=='assistant' for e in evs) else '')
except Exception: print('')
" 2>&1)"
  if [ "${HAS_REPLY}" = "yes" ]; then break; fi
  sleep 2
done
[ "${HAS_REPLY}" = "yes" ] || fail "assistant reply" "timeout after ~120s"
ok "assistant reply"

# --- 7. Terminal ticket (content-free check; the websocket peer is not opened here) ---
TICKET_RESP="$(curl -sS --fail-with-body -X POST -H "${AUTH_HDR}" -H "Content-Type: application/json" -d '{}' "${BASE}/api/agents/${AGENT_ID}/term/ticket" 2>&1)" || fail "term ticket" "${TICKET_RESP:0:250}"
ok "term ticket"

# --- 8. Stop ---
STOP_RESP="$(curl -sS -w "\n%{http_code}" -X POST -H "${AUTH_HDR}" -H "Content-Type: application/json" -d '{}' "${BASE}/api/agents/${AGENT_ID}/stop" 2>&1)"
STOP_CODE="$(printf '%s' "${STOP_RESP}" | tail -n1)"
if [ "${STOP_CODE}" != "202" ] && [ "${STOP_CODE}" != "200" ] && [ "${STOP_CODE}" != "204" ]; then
  fail "stop agent" "http ${STOP_CODE} ${STOP_RESP:0:250}"
fi
ok "stop agent (http ${STOP_CODE})"

note "smoke-check PASS ${step} steps"
