#!/usr/bin/env bash
# lib/common.sh — shared helpers for the dev-install recipe (#118): logging,
# the params-file loader (allowlist, no `source`), the repo-relative path
# helpers that replace any durable file under `~` (user decision, #118;
# `~` is wiped on container restart), secret-safe primitives (rand_secret, secret_apply)
# and the generic helm-converge comparator. Sourced by install.sh; never
# run standalone.
#
# Secret rules (ADR-014): nothing in here ever echoes a secret value,
# passes one through argv, or writes one outside the gitignored scratch
# area this file defines under <repo>/.dev-install/ (params file path is
# NOT secret; the test-user password paths are).

log() {
  printf '%s\n' "$*" >&2
}

die() {
  printf 'install.sh: error: %s\n' "$*" >&2
  exit 1
}

need_tool() {
  local tool
  for tool in "$@"; do
    command -v "$tool" >/dev/null 2>&1 || die "required tool not found: $tool"
  done
}

# Fails loud when no usable cluster session is reachable (#95): without
# KUBECONFIG (or an already-logged-in `oc`), every oc/helm call would hit
# the wrong or no cluster and the check step would answer with misleading
# per-item failures (missing cluster-admin, missing storage classes).
require_cluster_session() {
  if [ -z "${KUBECONFIG:-}" ] && ! oc whoami >/dev/null 2>&1; then
    die "no cluster session: export KUBECONFIG=<path> or run 'oc login' first"
  fi
}

# --- repo-relative paths (User decisions #2: no durable file under ~) ------

# Resolves <repo> without ever touching $HOME: prefer `git rev-parse
# --show-toplevel` from this file's own directory, fall back to walking up
# from this file's known position (lib/common.sh -> lib -> dev-install ->
# infra -> repo root) if git is unavailable.
repo_root() {
  local script_dir root
  script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
  if root=$(cd -- "$script_dir" && git rev-parse --show-toplevel 2>/dev/null); then
    printf '%s\n' "$root"
    return 0
  fi
  (cd -- "$script_dir/../../.." && pwd)
}

# Refuses (dies) unless the given path is covered by .gitignore. Call this
# before writing any generated file — fails closed if the convention
# drifts out from under the script.
require_gitignored() {
  local path="$1"
  git -C "$(repo_root)" check-ignore -q -- "$path" ||
    die "refusing to write $path: not gitignored (see .gitignore)"
}

# Repo-root scratch area for everything the recipe generates: params,
# Helm values and the download cache. `.dev-install/` is gitignored and
# is never tracked; it holds no credential. Local dev-server output may live
# under the repo's untracked logs/ directory;
# that is the only sanctioned use of it.
dev_install_root() {
  printf '%s/.dev-install' "$(repo_root)"
}

# Default params file: <repo>/.dev-install/<ns>.env (gitignored; NOT
# secret — it holds no credentials by design).
params_file_path() {
  local ns="$1"
  printf '%s/.dev-install/%s.env' "$(repo_root)" "$ns"
}

# Generated test-user password: <repo>/.dev-install/credentials/<ns>-test-user.password
# (gitignored via /.dev-install/; dir 0700, file 0600, value never printed).
test_user_password_path() {
  local ns="$1"
  printf '%s/.dev-install/credentials/%s-test-user.password' "$(repo_root)" "$ns"
}

# Generated non-admin test-user password (#147):
# <repo>/.dev-install/credentials/<ns>-test-user-<username>.password
# — same gitignore/perms/never-printed rules as test_user_password_path,
# keyed on username too since TEST_USERS_NONADMIN can hold several.
nonadmin_test_user_password_path() {
  local ns="$1" username="$2"
  printf '%s/.dev-install/credentials/%s-test-user-%s.password' "$(repo_root)" "$ns" "$username"
}

# Generated Helm values files live under <repo>/.dev-install/.
values_file_path() {
  local name="$1"
  printf '%s/.dev-install/%s' "$(repo_root)" "$name"
}

# Writes stdin to a generated (non-secret) file under .dev-install/,
# after verifying it is gitignored. Overwrites any previous content.
write_values_file() {
  local path="$1"
  require_gitignored "$path"
  mkdir -p -- "$(dirname -- "$path")"
  cat >"$path"
}

# Writes stdin (a secret, e.g. the generated test-user password) to a 0600
# file under a 0700 dir, after verifying the path is gitignored. Dies if the
# file already exists — this function never overwrites a password.
write_secret_file() {
  local path="$1" dir
  require_gitignored "$path"
  dir=$(dirname -- "$path")
  [ -e "$path" ] && die "refusing to overwrite existing credential file: $path"
  (umask 077 && mkdir -p -- "$dir")
  chmod 0700 -- "$dir"
  (umask 077 && cat >"$path")
  chmod 0600 -- "$path"
}

# #107 — inject the optional private-CA Secret reference into a console
# values file. Empty POSTGRESQL_CA_SECRET = off (nothing written). A key
# with no name is the mirror of the chart's render guard — the CA would stay
# silently off — and only a non-default key can be told apart from the chart
# default (`ca.crt`), which IS the off state.
#
# Both scalars are pinned to double-quoted YAML: Helm's values loader is
# YAML 1.1, so a legal Secret name/key such as `no`, `on` or `y` would
# otherwise be re-read as a boolean (silently switching the CA off, or
# rendering `%!s(bool=true)` in the env path). The params validators refuse
# those words too; this writer stays safe on its own.
write_postgresql_ca_values() {
  local values="$1" key
  if [ -z "${POSTGRESQL_CA_SECRET:-}" ]; then
    if [ -n "${POSTGRESQL_CA_SECRET_KEY:-}" ] && [ "${POSTGRESQL_CA_SECRET_KEY}" != "ca.crt" ]; then
      die "POSTGRESQL_CA_SECRET_KEY is set but POSTGRESQL_CA_SECRET is empty — set the Secret name, or clear the key (the CA is off while the name is empty)"
    fi
    return 0
  fi
  key="${POSTGRESQL_CA_SECRET_KEY:-ca.crt}"
  yq -i "
    .postgresql.caSecret.name = \"${POSTGRESQL_CA_SECRET}\" |
    .postgresql.caSecret.key = \"${key}\" |
    .postgresql.caSecret.name style=\"double\" |
    .postgresql.caSecret.key style=\"double\"
  " "$values"
}

# --- params file (never `source`d) -----------------------------------------

# Allowlisted keys. Order here is the canonical order params.env.example
# documents them in.
PARAM_KEYS=(
  NS APPS_DOMAIN KEYCLOAK_URL KEYCLOAK_NAMESPACE REALM PUBLIC_URL
  STORAGE_CLASS_RWX STORAGE_CLASS_RWO
  AGENT_VOLUME_STORAGE_CLASS AGENT_VOLUME_ACCESS_MODE AGENT_VOLUME_BINDING_MODE
  CONSOLE_TAG CONSOLE_DIGEST
  POSTGRESQL_CA_SECRET POSTGRESQL_CA_SECRET_KEY POSTGRESQL_NETWORK_POLICY_ENABLED
  CONSOLE_CLIENT_CONFIDENTIAL CLIENT_ID_SUFFIX CONSOLE_ALLOWED_GROUPS
  MAAS_HOST MAAS_MODEL MAAS_PROXY_ENABLED MAAS_PROXY_HOST TEST_USER TEST_USERS_NONADMIN
  AGENT_MAX_PER_USER AGENT_MAX_KEPT_VOLUMES_PER_USER
  STORAGE_QUOTA_ENABLED STORAGE_QUOTA_PVCS STORAGE_QUOTA_STORAGE
)
# #401 — STORAGE_CLASS_RWX is optional: agent volumes run on ordinary
# single-attach storage, and a params file that points them at an RWO class
# (AGENT_VOLUME_STORAGE_CLASS) needs no shared class at all. RWO stays
# required — it backs PostgreSQL.
PARAM_REQUIRED=(
  NS KEYCLOAK_URL KEYCLOAK_NAMESPACE STORAGE_CLASS_RWO
  CONSOLE_TAG MAAS_HOST
)

_param_is_allowlisted() {
  local key="$1" k
  for k in "${PARAM_KEYS[@]}"; do
    [ "$k" = "$key" ] && return 0
  done
  return 1
}

# Per-key value validation. Intentionally conservative — anything that does
# not look like the expected shape dies rather than being passed through.
_param_validate() {
  local key="$1" value="$2"
  case "$key" in
    NS | KEYCLOAK_NAMESPACE)
      [[ "$value" =~ ^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$ ]] ||
        die "invalid $key (expected a DNS-1123 namespace name): $value"
      ;;
    APPS_DOMAIN | MAAS_HOST)
      [[ "$value" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$ ]] ||
        die "invalid $key (expected a bare hostname, no scheme/path): $value"
      ;;
    KEYCLOAK_URL | PUBLIC_URL)
      [[ "$value" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] ||
        die "invalid $key (expected https://host[:port], no trailing slash or path): $value"
      ;;
    REALM)
      [[ "$value" =~ ^[A-Za-z0-9._-]{1,128}$ ]] || die "invalid REALM: $value"
      ;;
    STORAGE_CLASS_RWX | STORAGE_CLASS_RWO)
      [[ "$value" =~ ^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$ ]] ||
        die "invalid $key (expected a Kubernetes storage class name): $value"
      ;;
    # #401 — the agent-volume class (empty = the cluster's default class)
    # and the two settings the console cannot read from the class itself.
    AGENT_VOLUME_STORAGE_CLASS)
      [ -z "$value" ] || [[ "$value" =~ ^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$ ]] ||
        die "invalid AGENT_VOLUME_STORAGE_CLASS (expected a Kubernetes storage class name or empty): $value"
      ;;
    AGENT_VOLUME_ACCESS_MODE)
      [ -z "$value" ] || [[ "$value" =~ ^(ReadWriteOnce|ReadWriteMany)$ ]] ||
        die "invalid AGENT_VOLUME_ACCESS_MODE (expected ReadWriteOnce or ReadWriteMany): $value"
      ;;
    AGENT_VOLUME_BINDING_MODE)
      [ -z "$value" ] || [[ "$value" =~ ^(Immediate|WaitForFirstConsumer)$ ]] ||
        die "invalid AGENT_VOLUME_BINDING_MODE (expected Immediate or WaitForFirstConsumer): $value"
      ;;
    CONSOLE_TAG)
      [[ "$value" =~ ^[A-Za-z0-9._-]{1,128}$ ]] || die "invalid CONSOLE_TAG: $value"
      ;;
    CONSOLE_DIGEST)
      [ -z "$value" ] || [[ "$value" =~ ^sha256:[0-9a-f]{64}$ ]] ||
        die "invalid CONSOLE_DIGEST (expected sha256:<64 hex> or empty): $value"
      ;;
    POSTGRESQL_CA_SECRET)
      # #107 — the NAME of an existing Secret holding a private CA; empty =
      # off. DNS-1123 subdomain, the same shape as a storage-class name, and
      # never a YAML 1.1 boolean word: the params file is rewritten into a
      # values file whose loader (YAML 1.1) would read `no`/`on`/`y` as a
      # bool and silently switch the CA off.
      if [ -n "$value" ]; then
        [[ "$value" =~ ^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$ ]] ||
          die "invalid POSTGRESQL_CA_SECRET (expected a Kubernetes Secret name or empty): $value"
        case "${value,,}" in
          y | n | yes | no | true | false | on | off)
            die "invalid POSTGRESQL_CA_SECRET (reads as a YAML boolean to Helm's values loader, which would silently switch the CA off — rename the Secret): $value"
            ;;
        esac
      fi
      ;;
    POSTGRESQL_CA_SECRET_KEY)
      # #107 — a key inside that Secret: the Kubernetes Secret key charset
      # `[-._a-zA-Z0-9]{1,253}`, minus `.`/`..` (the API server rejects them
      # as projected item paths) and minus the YAML 1.1 boolean words.
      if [ -n "$value" ]; then
        if [[ ! "$value" =~ ^[-._a-zA-Z0-9]{1,253}$ ]] || [ "$value" = "." ] || [ "$value" = ".." ]; then
          die "invalid POSTGRESQL_CA_SECRET_KEY (expected a Kubernetes Secret key, not '.' or '..', or empty): $value"
        fi
        case "${value,,}" in
          y | n | yes | no | true | false | on | off)
            die "invalid POSTGRESQL_CA_SECRET_KEY (reads as a YAML boolean to Helm's values loader, which would break the mount — rename the key): $value"
            ;;
        esac
      fi
      ;;
    TEST_USER)
      [ -z "$value" ] || [[ "$value" =~ ^[a-z0-9._-]{1,64}$ ]] ||
        die "invalid TEST_USER: $value"
      ;;
    TEST_USERS_NONADMIN)
      # #147 — space-separated usernames, each validated like TEST_USER;
      # empty means skip. The whole raw string is checked against this
      # anchored regex (single-space separator only, no tabs/runs of
      # spaces) *before* anything splits it, so a glob or other
      # IFS-special character never reaches a `for tok in $value` loop
      # anywhere downstream (install.sh, keycloak.sh). Rejects a
      # duplicate token within the list here (a value-vs-TEST_USER
      # cross-check runs later in load_params, once TEST_USER's own
      # default has been applied).
      if [ -n "$value" ]; then
        [[ "$value" =~ ^[a-z0-9._-]{1,64}(\ [a-z0-9._-]{1,64})*$ ]] ||
          die "invalid TEST_USERS_NONADMIN (expected space-separated usernames, each like TEST_USER): $value"
        local _tu_tok _tu_toks _tu_seen=""
        read -ra _tu_toks <<<"$value"
        for _tu_tok in "${_tu_toks[@]}"; do
          case " $_tu_seen " in
            *" $_tu_tok "*) die "duplicate username in TEST_USERS_NONADMIN: $_tu_tok" ;;
          esac
          _tu_seen="$_tu_seen $_tu_tok"
        done
      fi
      ;;
    MAAS_MODEL)
      # #70 — the full MaaS-served model id, e.g.
      # publishers/prelude-maas/models/gemma4 (inference-env.ts's pattern).
      [ -z "$value" ] || [[ "$value" =~ ^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$ ]] ||
        die "invalid MAAS_MODEL: $value"
      ;;
    AGENT_MAX_PER_USER)
      # #139 — same range as the backend's AGENT_MAX_PER_USER validator
      # (agents/limits.ts): integer 0-10000, 0 = no cap.
      [ -z "$value" ] || [[ "$value" =~ ^(0|[1-9][0-9]{0,3}|10000)$ ]] ||
        die "invalid AGENT_MAX_PER_USER (expected 0-10000): $value"
      ;;
    AGENT_MAX_KEPT_VOLUMES_PER_USER)
      # #143 — same range as the backend's AGENT_MAX_KEPT_VOLUMES_PER_USER
      # validator (agents/limits.ts): integer 0-10000, 0 = no bound.
      [ -z "$value" ] || [[ "$value" =~ ^(0|[1-9][0-9]{0,3}|10000)$ ]] ||
        die "invalid AGENT_MAX_KEPT_VOLUMES_PER_USER (expected 0-10000): $value"
      ;;
    STORAGE_QUOTA_ENABLED)
      [ -z "$value" ] || [[ "$value" =~ ^(true|false)$ ]] ||
        die "invalid STORAGE_QUOTA_ENABLED (expected true or false): $value"
      ;;
    STORAGE_QUOTA_PVCS)
      [ -z "$value" ] || [[ "$value" =~ ^[1-9][0-9]{0,3}$ ]] ||
        die "invalid STORAGE_QUOTA_PVCS (expected a positive integer): $value"
      ;;
    STORAGE_QUOTA_STORAGE)
      [ -z "$value" ] || [[ "$value" =~ ^[1-9][0-9]*(Mi|Gi|Ti)$ ]] ||
        die "invalid STORAGE_QUOTA_STORAGE (expected e.g. 300Gi): $value"
      ;;
    POSTGRESQL_NETWORK_POLICY_ENABLED)
      # #100 — the PostgreSQL ingress NetworkPolicy switch (chart
      # postgresql.networkPolicy.enabled); default true.
      [ -z "$value" ] || [[ "$value" =~ ^(true|false)$ ]] ||
        die "invalid POSTGRESQL_NETWORK_POLICY_ENABLED (expected true or false): $value"
      ;;
    CONSOLE_CLIENT_CONFIDENTIAL)
      # #255 — opt-in confidential console OIDC client; default false.
      [ -z "$value" ] || [[ "$value" =~ ^(true|false)$ ]] ||
        die "invalid CONSOLE_CLIENT_CONFIDENTIAL (expected true or false): $value"
      ;;
    CONSOLE_ALLOWED_GROUPS)
      # #627 — console.auth.allowedGroups: comma-separated full Keycloak
      # group paths (no spaces); empty = everyone the realm authenticates.
      # Stricter than the backend (no spaces, a safe charset) because the
      # value is rendered inside a double-quoted YAML string.
      [ -z "$value" ] || [[ "$value" =~ ^(/[A-Za-z0-9._-]+)+(,(/[A-Za-z0-9._-]+)+)*$ ]] ||
        die "invalid CONSOLE_ALLOWED_GROUPS (expected comma-separated full group paths made of letters, digits, '.', '_' and '-', e.g. /agents-jukebox-users; for other characters set console.auth.allowedGroups in the chart values): $value"
      ;;
    CLIENT_ID_SUFFIX)
      # #400 (29.2) — suffix of the three OIDC client ids this instance owns
      # in the shared realm (agents-jukebox-console, -console-web,
      # -gateway). Empty = the development instance; e.g. -stable for a
      # second instance in the same realm.
      [ -z "$value" ] || [[ "$value" =~ ^-[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$ ]] ||
        die "invalid CLIENT_ID_SUFFIX (expected empty or -<lowercase-dns-label>): $value"
      # #400 (acceptance) — `agents-jukebox-console` + suffix `-web…` lands on
      # `agents-jukebox-console-web…`, the confidential web client's id (bare
      # for the development instance, or another instance's `-web<suffix>`
      # form). Two instances would then reconcile one client with opposite
      # publicClient flags. Reserve the whole -web prefix.
      case "$value" in
        -web*) die "invalid CLIENT_ID_SUFFIX: the -web prefix collides with the agents-jukebox-console-web client id — pick a different suffix: $value" ;;
      esac
      ;;
    MAAS_PROXY_ENABLED)
      # #230 — opt-in MaaS Anthropic translating proxy; default false.
      [ -z "$value" ] || [[ "$value" =~ ^(true|false)$ ]] ||
        die "invalid MAAS_PROXY_ENABLED (expected true or false): $value"
      ;;
    MAAS_PROXY_HOST)
      # #230 — the proxy Route host (bare hostname, no scheme/path); empty
      # is legal and means "derive from APPS_DOMAIN" (lazily, see
      # maas_proxy_host_value).
      [ -z "$value" ] ||
        [[ "$value" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$ ]] ||
        die "invalid MAAS_PROXY_HOST (expected a bare hostname, no scheme/path): $value"
      ;;
    *)
      die "no validator registered for params key: $key"
      ;;
  esac
}

# Reads FILE line by line. Never `source`s it. Accepts only lines matching
# `^[A-Z_]+=...$` (a trailing `[^\n]*` is implicit — read already strips the
# newline), only allowlisted keys, and rejects any value containing `$` or a
# backtick (a secret-injection guard: no params value is ever eval'd, but a
# `$(...)`/backtick in a value that later lands inside a heredoc or template
# would be a trap for the next person who changes this file).
load_params() {
  local file="$1" line key value k
  [ -f "$file" ] || die "params file not found: $file"
  # #400 (acceptance) — the params file is the ONLY source of these values:
  # clear every allowlisted key first, so an inherited/exported
  # CLIENT_ID_SUFFIX (or any other param) can never leak into an instance
  # whose file does not mention it. Defaults are applied after the read.
  for k in "${PARAM_KEYS[@]}"; do
    unset "$k"
  done
  while IFS= read -r line || [ -n "$line" ]; do
    [ -z "$line" ] && continue
    case "$line" in
      '#'*) continue ;;
    esac
    [[ "$line" =~ ^([A-Z_]+)=(.*)$ ]] || die "malformed params line (expected KEY=value): $line"
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    _param_is_allowlisted "$key" || die "unknown params key: $key"
    case "$value" in
      *'$'* | *'`'*) die "params value for $key contains \$ or \` — refused" ;;
    esac
    _param_validate "$key" "$value"
    printf -v "$key" '%s' "$value"
  done <"$file"

  for key in "${PARAM_REQUIRED[@]}"; do
    [ -n "${!key:-}" ] || die "missing required param: $key (set it in $file)"
  done

  : "${REALM:=agents-jukebox}"
  : "${CONSOLE_DIGEST:=}"
  : "${TEST_USER:=}"
  : "${TEST_USERS_NONADMIN:=}"
  # #70 — the default model is the one the S-C spike verified made tool
  # calls under omp, opencode and qwen.
  : "${MAAS_MODEL:=publishers/prelude-maas/models/gemma4}"
  # #139/#143 — per-user agent cap, kept-volume bound and namespace storage
  # quota; see params.env.example for the sizing formula.
  : "${AGENT_MAX_PER_USER:=5}"
  : "${AGENT_MAX_KEPT_VOLUMES_PER_USER:=5}"
  # #401 — agent volumes. An OMITTED class inherits the legacy shared
  # STORAGE_CLASS_RWX (the pre-#401 pair); an EXPLICIT EMPTY class means the
  # cluster's default class and must not fall back to it. The access mode
  # follows the legacy pair (RWX) only when the effective class IS the
  # STORAGE_CLASS_RWX value, so every pre-#401 params file keeps today's
  # behaviour while a params file naming its own single-attach class gets
  # ReadWriteOnce. An explicit AGENT_VOLUME_ACCESS_MODE always wins.
  if [ -z "${AGENT_VOLUME_STORAGE_CLASS+x}" ]; then
    AGENT_VOLUME_STORAGE_CLASS="${STORAGE_CLASS_RWX:-}"
  fi
  if [ -z "${AGENT_VOLUME_ACCESS_MODE:-}" ]; then
    if [ -n "${STORAGE_CLASS_RWX:-}" ] && [ "$AGENT_VOLUME_STORAGE_CLASS" = "$STORAGE_CLASS_RWX" ]; then
      AGENT_VOLUME_ACCESS_MODE=ReadWriteMany
    else
      AGENT_VOLUME_ACCESS_MODE=ReadWriteOnce
    fi
  fi
  : "${AGENT_VOLUME_BINDING_MODE:=Immediate}"
  : "${STORAGE_QUOTA_ENABLED:=true}"
  : "${STORAGE_QUOTA_PVCS:=30}"
  : "${STORAGE_QUOTA_STORAGE:=300Gi}"
  # #100 — the chart's postgresql.networkPolicy.enabled, on by default.
  : "${POSTGRESQL_NETWORK_POLICY_ENABLED:=true}"
  # #255 — opt-in confidential console client (params.env.example).
  : "${CONSOLE_CLIENT_CONFIDENTIAL:=false}"
  # #400 (29.2) — the second-instance client id suffix; empty = the
  # development instance.
  : "${CLIENT_ID_SUFFIX:=}"
  # #230 — opt-in MaaS Anthropic translating proxy (params.env.example).
  # MAAS_PROXY_HOST is deliberately NOT defaulted here: its default is
  # derived from APPS_DOMAIN and needs `oc`, which offline `check`/`list`
  # must never require (maas_proxy_host_value resolves it lazily).
  : "${MAAS_PROXY_ENABLED:=false}"

  # #147 — a non-admin test user sharing a username with the admin
  # TEST_USER would make _realm_ensure_test_user and
  # _realm_ensure_nonadmin_test_user fight over that user's admins-group
  # membership (one adds it, the other strips it). Defaults are applied
  # above, so this catches the case either side left blank too.
  if [ -n "${TEST_USERS_NONADMIN:-}" ] && [ -n "${TEST_USER:-}" ]; then
    local _tu_tok _tu_toks
    read -ra _tu_toks <<<"$TEST_USERS_NONADMIN"
    for _tu_tok in "${_tu_toks[@]}"; do
      if [ "$_tu_tok" = "$TEST_USER" ]; then
        die "TEST_USERS_NONADMIN cannot include TEST_USER ($TEST_USER)"
      fi
    done
  fi
  return 0
}

# #255 — the single reading of the opt-in flag; the default lives here so
# no call site can diverge from it.
console_client_confidential() {
  [ "${CONSOLE_CLIENT_CONFIDENTIAL:-false}" = "true" ]
}

# #400 (29.2) — the three OIDC client ids this instance owns in the shared
# realm. The realm template's ids are the bare names; CLIENT_ID_SUFFIX
# (empty = the development instance) is appended everywhere, so two
# instances never reconcile each other's clients or redirect URIs.
client_id_console() { printf 'agents-jukebox-console%s' "${CLIENT_ID_SUFFIX:-}"; }
client_id_console_web() { printf 'agents-jukebox-console-web%s' "${CLIENT_ID_SUFFIX:-}"; }
client_id_gateway() { printf 'agents-jukebox-gateway%s' "${CLIENT_ID_SUFFIX:-}"; }

# #230 — the single reading of the MaaS proxy flag (same shape as #255's).
maas_proxy_enabled() { [ "${MAAS_PROXY_ENABLED:-false}" = "true" ]; }

# Prints the proxy Route host; resolves the APPS_DOMAIN-derived default
# lazily (needs `oc` only when the proxy is actually enabled); prints
# nothing when off. The chart's Route renders this as `spec.host`, and the
# same value computes the shared-env JUKEBOX_ANTHROPIC_BASE_URL, so the two
# can never diverge.
maas_proxy_host_value() {
  maas_proxy_enabled || return 0
  if [ -n "${MAAS_PROXY_HOST:-}" ]; then
    printf '%s' "$MAAS_PROXY_HOST"
    return 0
  fi
  resolve_apps_domain
  printf '%s' "agents-jukebox-maas-proxy-${NS}.${APPS_DOMAIN}"
}

# APPS_DOMAIN / PUBLIC_URL have cluster-dependent defaults (`oc get
# ingresses.config/cluster`). Resolved lazily so offline validation
# (`install.sh check` against a params file that sets them explicitly, or
# `install.sh list`) never needs a cluster.
resolve_apps_domain() {
  if [ -z "${APPS_DOMAIN:-}" ]; then
    need_tool oc
    if ! APPS_DOMAIN=$(oc get ingresses.config/cluster -o jsonpath='{.spec.domain}') || [ -z "$APPS_DOMAIN" ]; then
      die "cannot resolve APPS_DOMAIN via oc; set it explicitly in the params file"
    fi
  fi
}

resolve_public_url() {
  if [ -z "${PUBLIC_URL:-}" ]; then
    resolve_apps_domain
    PUBLIC_URL="https://agents-jukebox-${NS}.${APPS_DOMAIN}"
  fi
}

# --- pins (#118) ------------------------------------------------------------

# shellcheck disable=SC2034 # used by lib/cluster.sh and lib/*.test.sh
readonly GATEWAY_CHART_NAME="openshell"
# shellcheck disable=SC2034 # used by lib/cluster.sh, a sibling sourced file
readonly GATEWAY_CHART_REF="oci://quay.io/ai-openshell/charts/openshell"
# shellcheck disable=SC2034 # used by lib/cluster.sh, a sibling sourced file
readonly GATEWAY_CHART_VERSION="0.1.11"
# shellcheck disable=SC2034 # used by lib/cluster.sh, a sibling sourced file
readonly GATEWAY_CHART_TGZ_SHA256="d1a1694e8e5b34a43588f69710a67f64ad3ab26ddacc3f5ef4aeb4a9c644d4a6"
# shellcheck disable=SC2034 # used by lib/cluster.sh, a sibling sourced file
readonly SANDBOX_URL="https://github.com/kubernetes-sigs/agent-sandbox/releases/download/v1.0.6/sandbox.yaml"
# shellcheck disable=SC2034 # used by lib/cluster.sh, a sibling sourced file
readonly SANDBOX_SHA256="b995db5839f2bdca3a24b8bbefdec405df662d6dd223eec8f5dc74098c974231"

# --- cache / scratch (download cache only — never secret material) ---------

# Under <repo>/.dev-install/cache/, not $HOME/.cache (review finding N2):
# the home directory resets on container restart in this project's dev
# sandboxes (lessons.md), same reasoning as every other durable path this
# file defines.
#
# The path itself is computed eagerly, at source time: repo_root() has a
# non-git fallback, so this alone never requires git — `install.sh list`
# stays git-less. Verifying it's actually gitignored (require_gitignored
# shells out to `git check-ignore`) and creating the directory/TMPD are
# deferred to _ensure_cache_dir, called by the one or two steps that
# actually need a download cache or a scratch dir — not at source time,
# so `list` and any step that touches neither never pay that cost or
# that requirement.
CACHE_DIR="$(dev_install_root)/cache"
TMPD=""

_ensure_cache_dir() {
  [ -n "$TMPD" ] && return 0
  require_gitignored "$CACHE_DIR"
  mkdir -p -- "$CACHE_DIR"
  TMPD=$(mktemp -d -p "$CACHE_DIR")
  # shellcheck disable=SC2064 # intentional: expand TMPD now, not at trap time.
  trap "rm -rf -- '$TMPD'" EXIT
}

# --- secret-safe primitives --------------------------------------------------

# Prints exactly N random alphanumeric characters with NO trailing
# newline — use only in a pipe or command substitution, never bare (bare
# would put the value on stdout as a terminal line, which ADR-014
# forbids for anything but the test-user password path's own write).
# openssl is not installed on the operator's host (Facts), so this uses
# /dev/urandom. base64's alphabet is 64 symbols wide but only 62 are
# alnum (+ and / are stripped by `tr -dc`), so a single `head -c 48 |
# base64` pass can come up short of N filtered characters (review finding
# S5 — this used to silently hand back 61-63 chars for N=64). Loop,
# pulling more entropy each time, until there's enough to cut to exactly N.
rand_secret() {
  local n="$1" buf=""
  while [ "${#buf}" -lt "$n" ]; do
    buf+=$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')
  done
  printf '%s' "${buf:0:$n}"
}

# Creates/updates a single-key Secret from this function's own stdin.
# `oc create ... --dry-run=client -o json | jq -e <non-empty data> |
# oc apply -f -` means the value only ever exists as pipe bytes between
# the oc/jq processes: never a shell variable, never argv, never a file.
# The jq stage refuses a manifest whose data key is empty, so a caller
# whose stdin read failed (the GET behind a pipeline can die after a
# validation read) aborts before the apply stage can write an empty
# value — `oc apply` then receives no objects and fails. For multi-key
# secrets, do not use this helper — build the `oc create secret generic
# ... --from-file=k=<(...)` command directly with one process
# substitution per key (ADR-014).
secret_apply() {
  local name="$1" key="$2"
  oc -n "$NS" create secret generic "$name" \
    --from-file="${key}=/dev/stdin" \
    --dry-run=client -o json |
    jq -e --arg k "$key" '
      if (.data[$k] // "") | strings | length > 0
      then .
      else error("refusing to apply an empty Secret value")
      end
    ' |
    oc -n "$NS" apply -f -
}

# #255 — restarts the console after the console client Secret's value
# changed (the reverse sync from Keycloak, or the first flag-on `realm`
# run), but only when its Deployment already mounts that Secret: the
# backend reads its secret file once at startup. A fresh namespace has no
# Deployment — the jsonpath lookup fails (NotFound) and `|| true` plus the
# empty check make this a no-op. `containers[0]` is the chart's single
# `console` container (templates/console-deployment.yaml).
_restart_console_if_mounting_client_secret() {
  local mounted
  mounted=$(oc -n "$NS" get deploy agents-jukebox-console \
    -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="AUTH_CLIENT_SECRET_PATH")].name}' 2>/dev/null) || true
  [ -n "$mounted" ] || return 0
  # Its only caller runs inside step_realm's errexit-suppressed `if`
  # tree, so a failed restart must be fatal here or the install reports
  # success while logins keep failing against the old mounted secret
  # (review 255b M2).
  oc -n "$NS" rollout restart deploy/agents-jukebox-console ||
    die "failed to restart the console after syncing its client secret"
}

# --- helm converge ------------------------------------------------------------

# name-version string ("<chart>.name-<chart>.version") of a chart directory
# or a pulled/OCI chart ref, used to compare against `helm list -o json`'s
# `.chart` field without a second helm pull.
_chart_name_version() {
  local chart="$1" meta
  if [ -d "$chart" ]; then
    meta=$(cat -- "$chart/Chart.yaml")
  else
    meta=$(helm show chart "$chart")
  fi
  printf '%s-%s' "$(printf '%s' "$meta" | yq -r '.name')" "$(printf '%s' "$meta" | yq -r '.version')"
}

# helm_converge RELEASE CHART VALUES_FILE [extra helm flags...]
#
# Compares the live release's DEPLOYED revision's values (`helm get values
# -o json --revision <deployed>`, jq -S normalized) and chart name+version
# against VALUES_FILE and CHART. Equal on both and the latest revision is
# `deployed` → prints "unchanged" and performs no helm call (idempotency,
# ADR-014). Otherwise runs `helm upgrade --install --reset-values`.
#
# #323 — `helm get values` without `--revision` answers with the LATEST
# revision's user values, including a FAILED one: after a failed upgrade, the
# retry would print `unchanged` while the release still runs the older
# deployed revision. The deployed revision and its status come from
# `helm status -o json`; when the latest revision is not `deployed`, the
# comparison is skipped and the converge runs (or reports the failure).
helm_converge() {
  local release="$1" chart="$2" values_file="$3"
  shift 3
  local extra=("$@")
  local want_json have_json live_chart want_chart
  local status_json="" status_phase="" status_rev=""

  want_json=$(yq -o=json "$values_file" | jq -S .)
  want_chart=$(_chart_name_version "$chart")

  if status_json=$(helm status "$release" -n "$NS" -o json 2>/dev/null); then
    status_phase=$(printf '%s' "$status_json" | jq -r '.info.status // ""')
    status_rev=$(printf '%s' "$status_json" | jq -r '.version // ""')
    live_chart=$(printf '%s' "$status_json" |
      jq -r '((.chart.metadata.name // "") + "-" + (.chart.metadata.version // ""))')
  else
    live_chart=""
  fi

  if [ "$status_phase" = "deployed" ] && [ -n "$status_rev" ]; then
    if have_json=$(helm get values "$release" -n "$NS" -o json --revision "$status_rev" 2>/dev/null); then
      have_json=$(printf '%s' "$have_json" | jq -S .)
      if [ "$have_json" = "$want_json" ] && [ "$live_chart" = "$want_chart" ]; then
        log "unchanged"
        return 0
      fi
    fi
  fi

  helm upgrade --install --reset-values -n "$NS" -f "$values_file" "${extra[@]}" "$release" "$chart"
}
