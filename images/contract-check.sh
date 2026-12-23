#!/usr/bin/env bash
# images/contract-check.sh — the executable harness image contract (#397).
#
# Runs INSIDE a Jukebox image (base, harness or browser stage) and prints
# one PASS/FAIL line per contract entry. The contract and the code that
# relies on each entry are documented in
# docs/architecture/harness-image-contract.md; the HARNESS TABLE below is
# the single source the script parses at run time, and
# apps/backend/src/__tests__/harness-image-contract.test.ts pins it against
# packages/shared (HARNESS_NAMES, HARNESS_CLI, HARNESS_STATE_DIRS,
# HARNESS_BINARIES), so a one-sided harness edit fails CI instead of
# shipping an image that lies about itself.
#
# Usage: contract-check.sh base|harness|browser
#   base     the shared base image — no harness installed
#   harness  a harness image; requires JUKEBOX_HARNESS=<key>
#            (and JUKEBOX_HARNESS_VERSION=<version> to pin the CLI version)
#   browser  a browser variant (a harness image plus the browser layer at
#            /usr/local/lib/jukebox-browser, #415); requires
#            JUKEBOX_HARNESS=<key> and checks entries 11-14
#            (Chromium, Playwright, the env, a real headless screenshot)
#
# Run it as the sandbox's non-root uid, never as root — the whole point is
# that an arbitrary OpenShell sandbox uid can use everything checked here:
#   docker run --rm --user 1000790000:0 <ref> /usr/local/bin/contract-check.sh base
#
# Exit: 0 every entry passed; 1 at least one FAIL; 2 usage error.
#
# shellcheck disable=SC2016  # single-quoted strings are inner-shell scripts
# shellcheck disable=SC2329  # check_* are invoked indirectly by run_check
set -uo pipefail

STATE_MANIFEST=/etc/codebox/sandbox-state-dirs
OMP_CONFIG=/etc/codebox/omp-config.yml
QWEN_SETTINGS=/etc/qwen-code/settings.json
PROFILE_D=/etc/profile.d/zz-codebox-openshell.sh
# The base's Node pin (images/base/Containerfile ARG NODE_VERSION). Exact,
# not v24.x: 24.22.3 segfaults qwen 0.25.3's TUI native module.
NODE_VERSION=24.18.0
# ompbox grammars (#117): the pre-baked tree-sitter set and its manifest.
OMP_NATIVES=/usr/local/lib/omp/natives
OMP_GRAMMARS=$OMP_NATIVES/grammars
OMP_GRAMMAR_LIST=/etc/codebox/omp-grammars.txt
# Browser variant (#415): the harness-agnostic browser prefix. /usr/local,
# not /opt: the sandbox filesystem policy grants /usr read-only and does
# not grant /opt (deny-by-default), so a /opt prefix is unreadable in a
# sandbox (decision A, 2026-12-04).
BROWSER_PREFIX=/usr/local/lib/jukebox-browser
# The binary the image installs; kept distinct from the image's
# CHROMIUM_PATH env var, which check_browser_env must see unshadowed.
CHROMIUM_BIN=/usr/bin/chromium-browser
FONT_TTF=/usr/share/fonts/dejavu-sans-fonts/DejaVuSans.ttf
PLAYWRIGHT_VERSION=1.65.2
# Session host (#357): copied from the digest-pinned #352 OCI image; the
# published checksum is the manifest. Deliberately not a HARNESS_BINARIES
# entry (the MaaS profile); only the channel profile allow-lists it.
SESSION_HOST=/usr/local/bin/jukebox-session-host
SESSION_HOST_SUM=/etc/codebox/session-host.sha256
# Session-host main wrapper (#505, contract entry 16): the canonical main
# process a chat-composed sandbox's create spec runs; equals
# SESSION_HOST_MAIN_PATH in packages/shared/src/sessions.ts.
SESSION_HOST_MAIN=/usr/local/bin/jukebox-session-host-main
# GitHub access (#639, contract entries 17-19): the helper, wrapper and hook
# plus the system git config that wires them. `gh` is deliberately absent —
# the wrapper only delegates to a gh an administrator adds later.
GIT_HELPER=/usr/local/bin/git-credential-jukebox
GH_WRAPPER=/usr/local/bin/gh
COAUTHOR_HOOK=/usr/local/bin/jukebox-coauthor-hook
GH_ACCESS_LIB=/usr/local/lib/jukebox/github-access.sh
GIT_SYSTEM_CONFIG=/etc/gitconfig

fails=0
ROW_CLI=''
ROW_DIRS=()
ROW_BINS=()

# The table lives in an unused heredoc: it is data for `sed`, never a
# sequence of shell commands.
: <<'CONTRACT_TABLE'
# BEGIN HARNESS TABLE
# key|cli|state-dirs (comma-separated)|binaries (comma-separated)
# Exactly one row per HARNESS_NAMES key, in HARNESS_NAMES order. The values
# are the literals of packages/shared/src/index.ts (HARNESS_CLI,
# HARNESS_STATE_DIRS) and packages/shared/src/harness-binaries.ts
# (HARNESS_BINARIES); the drift test fails on any mismatch.
# ocbox is in the contract and its image is built with #357 (terminal
# parity at phase 1, the session host at phase 2); its provider profile
# pins the binaries list.
ccbox|claude|/sandbox/.claude|/usr/bin/curl,/usr/local/bin/curl,/usr/local/bin/claude
ocbox|opencode|/sandbox/.config/opencode,/sandbox/.local/share/opencode,/sandbox/.local/state/opencode,/sandbox/.cache/opencode|/usr/bin/curl,/usr/local/bin/curl,/usr/local/bin/opencode,/usr/local/lib/node_modules/opencode-ai/**
qcbox|qwen|/sandbox/.qwen|/usr/bin/curl,/usr/local/bin/curl,/usr/local/bin/qwen,/usr/local/lib/node_modules/@qwen-code/**,/usr/bin/node-24,/usr/local/bin/node
cxbox|codex|/sandbox/.codex|/usr/bin/curl,/usr/local/bin/curl,/usr/local/bin/codex,/usr/local/lib/node_modules/@openai/codex/**,/usr/local/lib/node_modules/@zed-industries/**
ompbox|omp|/sandbox/.omp|/usr/bin/curl,/usr/local/bin/curl,/usr/local/bin/omp
hmbox|hermes|/sandbox/home/.hermes|/usr/bin/curl,/usr/local/bin/curl,/usr/local/bin/hermes,/usr/local/lib/hermes/**,/usr/local/lib/hermes/venv/bin/python3.12
# END HARNESS TABLE
CONTRACT_TABLE

pass() {
  printf 'PASS  %s\n' "$1"
}

usage() {
  cat <<'USAGE'
usage: contract-check.sh base|harness|browser

  base     checks every entry the shared base image must satisfy
  harness  base entries plus the harness entries; set JUKEBOX_HARNESS=<key>
  browser  base and harness entries plus a real Chromium launch; set
           JUKEBOX_HARNESS=<key>

The harness key must be one of the rows in the HARNESS TABLE in this
script (ccbox, ocbox, qcbox, cxbox, ompbox, hmbox).
USAGE
}

# Usage error: a bad argument is not a contract failure, so exit 2.
die() {
  printf 'contract-check: error: %s\n' "$*" >&2
  exit 2
}

# indent — four-space indented copy of stdin, used for check output.
indent() {
  local line
  while IFS= read -r line; do
    printf '        %s\n' "$line"
  done
}

# run_check <label> <function> [args...] — one PASS/FAIL line per entry;
# the function's stdout becomes the indented detail under FAIL, and also
# under PASS when non-empty (versions, the smoke line — CI evidence).
run_check() {
  local label=$1
  shift
  local out
  if out=$("$@" 2>&1); then
    pass "$label"
    if [ -n "$out" ]; then
      printf '%s\n' "$out" | indent
    fi
    return 0
  fi
  fails=$((fails + 1))
  printf 'FAIL  %s\n' "$label"
  if [ -n "$out" ]; then
    printf '%s\n' "$out" | indent
  fi
}

# version_ge <have> <need> — true when have >= need (sort -V ordering).
version_ge() {
  printf '%s\n%s\n' "$2" "$1" | sort -V -C
}

# load_harness_row <key> — parse the single-source table out of this file
# and set ROW_CLI, ROW_DIRS[] and ROW_BINS[]. An unknown key or an empty
# field is a usage error (exit 2), never a silent pass.
load_harness_row() {
  local key=${1:-} line found=0
  local -a fields=()
  local -a dirs=()
  local -a bins=()
  if [ -z "$key" ]; then
    die 'JUKEBOX_HARNESS is not set (required for the harness and browser stages)'
  fi
  while IFS= read -r line; do
    case "$line" in
      '' | '#'*) continue ;;
    esac
    if [[ "$line" != "$key|"* ]]; then
      continue
    fi
    if [ "$found" -ne 0 ]; then
      die "duplicate harness table row for '$key'"
    fi
    found=1
    IFS='|' read -r -a fields <<< "$line"
    if [ "${#fields[@]}" -ne 4 ]; then
      die "harness table row for '$key' does not have exactly 4 fields"
    fi
    if [ -z "${fields[1]:-}" ] || [ -z "${fields[2]:-}" ] || [ -z "${fields[3]:-}" ]; then
      die "harness table row for '$key' has an empty field"
    fi
    ROW_CLI=${fields[1]}
    IFS=',' read -r -a dirs <<< "${fields[2]}"
    IFS=',' read -r -a bins <<< "${fields[3]}"
    ROW_DIRS=("${dirs[@]}")
    ROW_BINS=("${bins[@]}")
  done < <(sed -n '/^# BEGIN HARNESS TABLE$/,/^# END HARNESS TABLE$/p' "${BASH_SOURCE[0]}")
  if [ "$found" -eq 0 ]; then
    die "unknown harness key '$key' (no row in the HARNESS TABLE)"
  fi
}

# 1. Arbitrary non-root uid; no fixed home directory to depend on;
#    /sandbox stays root-owned 0755 (the per-sandbox read_write grant is
#    what makes it writable, lessons.md:409-412).
check_nonroot() {
  local rc=0 mode
  if [ "$(id -u)" -eq 0 ]; then
    printf 'running as uid 0; run the contract as a non-root uid (docker run --user 1000790000:0)\n'
    rc=1
  fi
  if [ -e /home/coder ]; then
    printf '/home/coder exists; the image must not depend on a fixed home directory\n'
    rc=1
  fi
  if [ ! -d /sandbox ]; then
    printf '/sandbox missing or not a directory\n'
    rc=1
  else
    mode=$(stat -c '%a' /sandbox)
    if [ "$mode" != "755" ]; then
      printf '/sandbox mode is %s, expected 755\n' "$mode"
      rc=1
    fi
  fi
  return "$rc"
}

# 2. The console injects HOME (= /sandbox/home at run time); the image's
#    login shell must keep whatever HOME it is given.
check_home() {
  local rc=0 got
  if [ ! -d /sandbox ]; then
    printf '/sandbox missing\n'
    rc=1
  fi
  got=$(HOME="$TMP_HOME" bash -lc 'printf %s "$HOME"')
  if [ "$got" != "$TMP_HOME" ]; then
    printf 'login shell HOME is %q, expected the supplied %q\n' "$got" "$TMP_HOME"
    rc=1
  fi
  return "$rc"
}

# 3. Harness images only: the state-dir manifest is line-for-line
#    HARNESS_STATE_DIRS, every path is a 0777 dir under /sandbox that the
#    sandbox uid can write, and every manifest line is under /sandbox/.
check_state_dirs() {
  local rc=0 line i dir mode
  local -a lines=()
  if [ ! -r "$STATE_MANIFEST" ]; then
    printf '%s missing or unreadable\n' "$STATE_MANIFEST"
    return 1
  fi
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    lines+=("$line")
  done < "$STATE_MANIFEST"

  for i in "${!lines[@]}"; do
    case "${lines[$i]}" in
      /sandbox/*) ;;
      *)
        printf 'manifest entry %q is not under /sandbox/\n' "${lines[$i]}"
        rc=1
        ;;
    esac
  done

  if [ "${#lines[@]}" -ne "${#ROW_DIRS[@]}" ]; then
    printf 'manifest has %d entries, expected %d (%s)\n' \
      "${#lines[@]}" "${#ROW_DIRS[@]}" "${ROW_DIRS[*]}"
    rc=1
  fi

  for i in "${!ROW_DIRS[@]}"; do
    dir=${ROW_DIRS[$i]}
    if [ "${lines[$i]:-}" != "$dir" ]; then
      printf 'manifest entry %d is %q, expected %q\n' "$((i + 1))" "${lines[$i]:-}" "$dir"
      rc=1
    fi
    if [ ! -d "$dir" ]; then
      printf '%s missing\n' "$dir"
      rc=1
      continue
    fi
    mode=$(stat -c '%a' "$dir")
    if [ "$mode" != "777" ]; then
      printf '%s mode is %s, expected 777\n' "$dir" "$mode"
      rc=1
    fi
    if ! ( : >"$dir/contract-check.probe" ) 2>/dev/null; then
      printf '%s is not writable by uid %s\n' "$dir" "$(id -u)"
      rc=1
    fi
    rm -f "$dir/contract-check.probe"
  done
  return "$rc"
}

# 4. tmux >= 3.3a, a real detached session with a usable pty, and the
#    per-pane pipe-pane tap the terminal bridge installs
#    (term/bootstrap.ts:297-318). The pty start is the proof — no
#    separate `-w /dev/pts` test.
check_tmux() {
  local rc=0 version tap="$TMP_HOME/tmux-tap" i
  if ! command -v tmux >/dev/null 2>&1; then
    printf 'tmux not on PATH\n'
    return 1
  fi
  version=$(tmux -V 2>/dev/null | awk '{print $2}')
  if ! version_ge "$version" 3.3a; then
    printf 'tmux %s is older than 3.3a\n' "$version"
    rc=1
  fi
  if [ ! -e /dev/pts/ptmx ]; then
    printf '/dev/pts/ptmx missing; tmux windows cannot allocate a pty\n'
    rc=1
  fi
  # #522 / spike S25 — the browser terminal's true-colour guarantee. The
  # config is static (the live check runs tmux with -f /dev/null), so assert
  # the shipped file carries the RGB terminal-features line.
  if ! grep -q 'terminal-features.*RGB' /etc/tmux.conf 2>/dev/null; then
    printf '/etc/tmux.conf is missing the RGB terminal-features line (#522)\n'
    rc=1
  fi
  if [ "$rc" -ne 0 ]; then
    return 1
  fi

  # The tmux server and its pipe-pane child run as this uid: point the
  # socket at the writable temp home, and skip user config entirely.
  export TMUX_TMPDIR="$TMP_HOME"
  if ! tmux -L contract-check -f /dev/null new-session -d -s contract; then
    printf 'tmux new-session failed as uid %s\n' "$(id -u)"
    return 1
  fi
  tmux -L contract-check -f /dev/null pipe-pane -o -t contract:0.0 "cat >> $tap"
  tmux -L contract-check -f /dev/null send-keys -t contract:0.0 'echo jukebox-pipe-pane-ok' Enter
  for i in {1..50}; do
    if grep -q jukebox-pipe-pane-ok "$tap" 2>/dev/null; then
      break
    fi
    sleep 0.1
  done
  if ! grep -q jukebox-pipe-pane-ok "$tap" 2>/dev/null; then
    printf 'pipe-pane tap did not record the pane output\n'
    rc=1
  fi
  tmux -L contract-check -f /dev/null kill-server 2>/dev/null || true
  return "$rc"
}

# 5. Harness images only: the CLI word is on PATH at /usr/local/bin/<cli>,
#    it starts as the non-root uid and answers --version, and every
#    HARNESS_BINARIES path exists (a /** entry checks its prefix dir).
check_harness() {
  local rc=0 cli_path="/usr/local/bin/$ROW_CLI" out probe_rc build path
  if [ ! -x "$cli_path" ]; then
    printf '%s missing or not executable\n' "$cli_path"
    return 1
  fi
  build=$(command -v "$ROW_CLI" 2>/dev/null || true)
  if [ "$build" != "$cli_path" ]; then
    printf '%s resolves to %q, expected %s\n' "$ROW_CLI" "$build" "$cli_path"
    rc=1
  fi
  # `hermes --version` writes $HERMES_HOME/.update_check; HOME is the probe
  # home, and the leaf mirrors what hmbox-init creates in the volume.
  mkdir -p "$TMP_HOME/.hermes"
  out=$(HOME="$TMP_HOME" DISABLE_AUTOUPDATER=1 OPENCODE_DISABLE_AUTOUPDATE=1 \
    PI_CONFIG_FILES="$OMP_CONFIG" timeout 120 "$cli_path" --version 2>&1)
  probe_rc=$?
  if [ "$probe_rc" -ne 0 ]; then
    printf '%s --version exited %s\n' "$ROW_CLI" "$probe_rc"
    printf '%s\n' "$out"
    rc=1
  elif [ -n "${JUKEBOX_HARNESS_VERSION:-}" ] && [[ "$out" != *"$JUKEBOX_HARNESS_VERSION"* ]]; then
    printf '%s --version printed %q, expected it to contain %q\n' \
      "$ROW_CLI" "$out" "$JUKEBOX_HARNESS_VERSION"
    rc=1
  fi
  for path in "${ROW_BINS[@]}"; do
    case "$path" in
      */'**')
        path=${path%/\*\*}
        if [ ! -d "$path" ]; then
          printf 'binary prefix %s missing\n' "$path"
          rc=1
        fi
        ;;
      *)
        if [ ! -x "$path" ]; then
          printf 'binary %s missing or not executable\n' "$path"
          rc=1
        fi
        ;;
    esac
  done
  return "$rc"
}

# 6. Login shell plus the profile.d defaults that restore what OpenShell
#    exec sessions drop (lessons.md:105-110): exactly five vars, each with
#    `:=` so an injected value wins, all absent without the guard.
check_login_and_profile() {
  local rc=0 got want
  if [ ! -x /bin/bash ]; then
    printf '/bin/bash missing\n'
    rc=1
  fi
  if [ ! -r "$PROFILE_D" ]; then
    printf '%s missing or unreadable\n' "$PROFILE_D"
    rc=1
  fi

  got=$(env -i OPENSHELL_SANDBOX=1 HOME="$TMP_HOME" /bin/bash -lc \
    'printf "%s|%s|%s|%s|%s" "$DISABLE_AUTOUPDATER" "$OPENCODE_DISABLE_AUTOUPDATE" "$PI_CONFIG_FILES" "$PI_NATIVES_DIR" "$CLAUDE_CONFIG_DIR"')
  want="1|1|$OMP_CONFIG|/usr/local/lib/omp/natives|$TMP_HOME/.claude"
  if [ "$got" != "$want" ]; then
    printf 'guarded profile.d values are %q, expected %q\n' "$got" "$want"
    rc=1
  fi

  got=$(env -i OPENSHELL_SANDBOX=1 HOME="$TMP_HOME" PI_CONFIG_FILES=/tmp/x /bin/bash -lc \
    'printf %s "$PI_CONFIG_FILES"')
  if [ "$got" != "/tmp/x" ]; then
    printf 'a pre-set PI_CONFIG_FILES was %q, expected /tmp/x\n' "$got"
    rc=1
  fi

  got=$(env -i HOME="$TMP_HOME" /bin/bash -lc \
    'printf "%s|%s|%s|%s|%s" "$DISABLE_AUTOUPDATER" "$OPENCODE_DISABLE_AUTOUPDATE" "$PI_CONFIG_FILES" "$PI_NATIVES_DIR" "$CLAUDE_CONFIG_DIR"')
  if [ "$got" != "||||" ]; then
    printf 'values without OPENSHELL_SANDBOX are %q, expected all empty\n' "$got"
    rc=1
  fi

  if [ ! -r "$OMP_CONFIG" ] || ! grep -qxF 'startup:' "$OMP_CONFIG" || ! grep -qxF '  checkUpdate: false' "$OMP_CONFIG"; then
    printf '%s missing or does not pin startup.checkUpdate: false\n' "$OMP_CONFIG"
    rc=1
  fi

  if ! jq -e '.general.enableAutoUpdate == false and .tools.sandbox == false' \
    "$QWEN_SETTINGS" >/dev/null 2>&1; then
    printf '%s missing or does not pin enableAutoUpdate:false and tools.sandbox:false\n' "$QWEN_SETTINGS"
    rc=1
  fi
  return "$rc"
}

# 7. Locale and the everyday toolchain: UTF-8 charmap, git, curl with the
#    system CA bundle, jq, ripgrep.
check_tools() {
  local rc=0 charmap
  charmap=$(LC_ALL=C.UTF-8 locale charmap 2>/dev/null || true)
  if [ "$charmap" != "UTF-8" ]; then
    printf 'LC_ALL=C.UTF-8 locale charmap is %q, expected UTF-8\n' "$charmap"
    rc=1
  fi
  for tool in git curl jq rg; do
    if ! "$tool" --version >/dev/null 2>&1; then
      printf '%s --version failed\n' "$tool"
      rc=1
    fi
  done
  if [ ! -s /etc/pki/tls/certs/ca-bundle.crt ]; then
    printf '/etc/pki/tls/certs/ca-bundle.crt missing or empty\n'
    rc=1
  fi
  return "$rc"
}

# 8. No credential/token in the image filesystem. A baked credential is an
#    assignment (an npm registry auth-token line, or a history command), so
#    the filesystem marker is assignment-shaped: released Claude Code and
#    Oh My Pi binaries legitimately contain the bare npm config-key string,
#    and a bare-string match fails those images for no reason. The marker
#    is split so the installed copy of this script cannot match itself.
#    node_modules is excluded: third-party package source legitimately
#    names the npm config key (pnpm 9.15.9's own bundle does), while a
#    baked credential is a config file (.npmrc) and does not live inside
#    node_modules.
check_no_token() {
  local rc=0 marker='_auth''Token[[:space:]]*[=:]' dir hit
  for dir in /usr/local /etc/codebox /sandbox; do
    if [ ! -e "$dir" ]; then
      printf '%s missing (expected image path)\n' "$dir"
      rc=1
      continue
    fi
    hit=$(grep -rEls --exclude-dir=node_modules -- "$marker" "$dir" 2>/dev/null || true)
    if [ -n "$hit" ]; then
      printf '%s found under %s:\n' "$marker" "$dir"
      printf '%s\n' "$hit"
      rc=1
    fi
  done
  return "$rc"
}

# 9. Node 24.18.0 and the npm global prefix the HARNESS_BINARIES globs
#    assume: /usr/bin/node and /usr/bin/node-24 both resolve to
#    /usr/local/bin/node, npm root -g under /usr/local/lib, pnpm at the
#    pinned version, TypeScript and the language servers on PATH.
check_node_npm() {
  local rc=0 target version name path
  target=$(readlink -f /usr/bin/node 2>/dev/null || true)
  if [ "$target" != "/usr/local/bin/node" ]; then
    printf '/usr/bin/node resolves to %q, expected /usr/local/bin/node\n' "$target"
    rc=1
  fi
  target=$(readlink -f /usr/bin/node-24 2>/dev/null || true)
  if [ "$target" != "/usr/local/bin/node" ]; then
    printf '/usr/bin/node-24 resolves to %q, expected /usr/local/bin/node\n' "$target"
    rc=1
  fi
  version=$(node --version 2>/dev/null || true)
  if [ "$version" != "v$NODE_VERSION" ]; then
    printf 'node --version is %q, expected v%s\n' "$version" "$NODE_VERSION"
    rc=1
  fi
  if [ ! -x /usr/bin/npm ]; then
    printf '/usr/bin/npm missing or not executable\n'
    rc=1
  fi
  if [ "$(npm prefix -g 2>/dev/null)" != "/usr/local" ]; then
    printf 'npm prefix -g is %q, expected /usr/local\n' "$(npm prefix -g 2>/dev/null)"
    rc=1
  fi
  if [ "$(npm root -g 2>/dev/null)" != "/usr/local/lib/node_modules" ]; then
    printf 'npm root -g is %q, expected /usr/local/lib/node_modules\n' "$(npm root -g 2>/dev/null)"
    rc=1
  fi
  if [ "$(pnpm --version 2>/dev/null)" != "9.15.9" ]; then
    printf 'pnpm --version is %q, expected 9.15.9\n' "$(pnpm --version 2>/dev/null)"
    rc=1
  fi
  for name in tsc typescript-language-server yaml-language-server bash-language-server pyright; do
    path=$(command -v "$name" 2>/dev/null || true)
    case "$path" in
      /usr/local/bin/*) ;;
      *)
        printf '%s resolves to %q, expected under /usr/local/bin\n' "$name" "$path"
        rc=1
        continue
        ;;
    esac
    if ! timeout 60 "$path" --version >/dev/null 2>&1; then
      printf '%s --version failed under %s\n' "$name" "$path"
      rc=1
    fi
  done
  return "$rc"
}

# 10. ompbox only (#117): the tree-sitter grammars omp would otherwise
#    download on first use are pre-baked into the derived
#    <PI_NATIVES_DIR>/grammars, and /etc/codebox/omp-grammars.txt records
#    each file's decompressed size and SHA-256. The whole natives tree is
#    root-owned and neither it nor the grammar dir is writable by the
#    sandbox uid. `installed` alone is not a content check (a same-size
#    corrupted file still reports true), so every file is re-hashed against
#    the list and the addon's own pins here. Offline; no network.
check_grammars() {
  local rc=0 addon count hit mode path
  if [ ! -r "$OMP_GRAMMAR_LIST" ]; then
    printf '%s missing or unreadable\n' "$OMP_GRAMMAR_LIST"
    rc=1
  else
    if [ "$(stat -c '%u' "$OMP_GRAMMAR_LIST")" != 0 ]; then
      printf '%s is not root-owned\n' "$OMP_GRAMMAR_LIST"
      rc=1
    fi
    mode=$(stat -c '%a' "$OMP_GRAMMAR_LIST")
    if (( (8#$mode & 8#022) != 0 )); then
      printf '%s mode is %s (group or other writable)\n' "$OMP_GRAMMAR_LIST" "$mode"
      rc=1
    fi
    count=$(wc -l <"$OMP_GRAMMAR_LIST")
    if [ "$count" -lt 39 ]; then
      printf '%s has %s lines, expected at least 39\n' "$OMP_GRAMMAR_LIST" "$count"
      rc=1
    fi
  fi

  if [ ! -d "$OMP_GRAMMARS" ]; then
    printf '%s missing\n' "$OMP_GRAMMARS"
    rc=1
  fi

  addon=$(find "$OMP_NATIVES" -type f -name 'pi_natives.*.node' -print -quit 2>/dev/null)
  if [ -z "$addon" ]; then
    printf 'natives addon (pi_natives.*.node) not found under %s\n' "$OMP_NATIVES"
    rc=1
  fi

  # The recursive find covers the pre-baked grammars too; the per-dir stat
  # and -w checks keep the two directories explicit for the failure text.
  for path in "$OMP_NATIVES" "$OMP_GRAMMARS"; do
    if [ ! -e "$path" ]; then
      continue
    fi
    if [ "$(stat -c '%u' "$path")" != 0 ]; then
      printf '%s is not root-owned\n' "$path"
      rc=1
    fi
    if [ -w "$path" ]; then
      printf '%s is writable by uid %s\n' "$path" "$(id -u)"
      rc=1
    fi
    hit=$(find "$path" \( -perm /022 -o ! -uid 0 \) -print 2>/dev/null)
    if [ -n "$hit" ]; then
      printf 'group/other-writable or non-root entries under %s:\n' "$path"
      printf '%s\n' "$hit"
      rc=1
    fi
  done

  if [ -r "$OMP_GRAMMAR_LIST" ] && [ -d "$OMP_GRAMMARS" ] && [ -n "$addon" ]; then
    if ! OMP_ADDON="$addon" OMP_GRAMMAR_DIR="$OMP_GRAMMARS" OMP_GRAMMAR_LIST="$OMP_GRAMMAR_LIST" node <<'NODE'
const { createHash } = require('node:crypto');
const { readFileSync, statSync } = require('node:fs');
const { join } = require('node:path');

const fail = (message) => {
  throw new Error(message);
};
const digest = (buffer) => createHash('sha256').update(buffer).digest('hex');

const main = () => {
  const addon = require(process.env.OMP_ADDON);
  const dir = process.env.OMP_GRAMMAR_DIR;
  const listPath = process.env.OMP_GRAMMAR_LIST;
  for (const name of ['__ompSetGrammarDir', 'wasmGrammarFor']) {
    if (typeof addon[name] !== 'function') {
      fail(`natives addon does not export ${name}`);
    }
  }
  addon.__ompSetGrammarDir(dir);

  const lines = readFileSync(listPath, 'utf8')
    .split('\n')
    .filter((line) => line !== '');
  if (lines.length < 39) {
    fail(`grammar list has ${lines.length} entries, expected at least 39`);
  }

  const seenLanguages = new Set();
  const seenFiles = new Set();
  let release = null;
  for (const line of lines) {
    const fields = line.split('|');
    if (fields.length !== 5) {
      fail(`malformed grammar list line: ${JSON.stringify(line)}`);
    }
    const [language, file, sizeText, expectedSha, lineRelease] = fields;
    if (!/^[a-z0-9][a-z0-9_+-]*$/.test(language)) {
      fail(`unsafe language name: ${JSON.stringify(language)}`);
    }
    if (!/^[a-z0-9][a-z0-9._-]*\.wasm$/.test(file) || file.includes('..')) {
      fail(`unsafe grammar file: ${JSON.stringify(file)}`);
    }
    if (!/^[1-9][0-9]*$/.test(sizeText)) {
      fail(`${language}: invalid size ${JSON.stringify(sizeText)}`);
    }
    if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
      fail(`${language}: invalid sha256 ${JSON.stringify(expectedSha)}`);
    }
    if (!/^v[0-9][A-Za-z0-9._-]*$/.test(lineRelease)) {
      fail(`${language}: invalid release ${JSON.stringify(lineRelease)}`);
    }
    if (release === null) {
      release = lineRelease;
    } else if (release !== lineRelease) {
      fail(`${language}: release ${lineRelease} differs from ${release}`);
    }
    if (seenLanguages.has(language) || seenFiles.has(file)) {
      fail(`${language}/${file}: duplicate grammar list entry`);
    }
    seenLanguages.add(language);
    seenFiles.add(file);

    const size = Number(sizeText);
    if (!Number.isSafeInteger(size)) {
      fail(`${language}: size ${sizeText} is out of range`);
    }
    const path = join(dir, file);
    const stat = statSync(path);
    if (!stat.isFile()) {
      fail(`${path} is not a regular file`);
    }
    if (stat.size !== size) {
      fail(`${file}: size is ${stat.size}, expected ${size}`);
    }
    const actualSha = digest(readFileSync(path));
    if (actualSha !== expectedSha) {
      fail(`${file}: sha256 is ${actualSha}, expected ${expectedSha}`);
    }
    const spec = addon.wasmGrammarFor({ lang: language });
    if (!spec) {
      fail(`${language}: the addon reports no grammar spec`);
    }
    if (!spec.installed) {
      fail(`${language}: the addon reports the grammar not installed`);
    }
    for (const [key, expected] of [
      ['language', language],
      ['file', file],
      ['size', size],
      ['sha256', expectedSha],
      ['release', release],
    ]) {
      if (spec[key] !== expected) {
        fail(
          `${language}: addon ${key} is ${JSON.stringify(spec[key])}, list says ${JSON.stringify(expected)}`,
        );
      }
    }
  }
};

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
NODE
    then
      rc=1
    fi
  fi
  return "$rc"
}

# Browser add-on (#415): a plain harness image must not carry Chromium.
check_browser_absent() {
  local rc=0 name
  for name in chromium chromium-browser; do
    if command -v "$name" >/dev/null 2>&1; then
      printf '%s is on PATH in a non-browser image\n' "$name"
      rc=1
    fi
  done
  if [ -e "$BROWSER_PREFIX" ]; then
    printf '%s exists in a non-browser image\n' "$BROWSER_PREFIX"
    rc=1
  fi
  return "$rc"
}

# 11. Browser variant: Chromium from EPEL with the font headless pages
#     need. The version line is printed as evidence.
check_browser_chromium() {
  local rc=0 found version
  found=$(command -v chromium-browser 2>/dev/null || true)
  if [ "$found" != "$CHROMIUM_BIN" ]; then
    printf 'chromium-browser resolves to %q, expected %s\n' "$found" "$CHROMIUM_BIN"
    rc=1
  fi
  if [ ! -x "$CHROMIUM_BIN" ]; then
    printf '%s missing or not executable\n' "$CHROMIUM_BIN"
    return 1
  fi
  version=$("$CHROMIUM_BIN" --version 2>&1 || true)
  printf '%s\n' "$version"
  case "$version" in
    "Chromium "*) ;;
    *)
      printf 'chromium version does not start with "Chromium "\n'
      rc=1
      ;;
  esac
  if [ ! -r "$FONT_TTF" ]; then
    printf '%s missing or unreadable\n' "$FONT_TTF"
    rc=1
  fi
  return "$rc"
}

# 12. Browser variant: the pinned Playwright driver under the image
#     prefix, and require.resolve finds that copy, never a user install.
check_browser_playwright() {
  local rc=0 node_path="$BROWSER_PREFIX/node_modules" pkg version resolved
  for pkg in playwright playwright-core; do
    if [ ! -r "$node_path/$pkg/package.json" ]; then
      printf '%s missing\n' "$node_path/$pkg"
      rc=1
      continue
    fi
    version=$(node -p "require('$node_path/$pkg/package.json').version" 2>/dev/null || true)
    printf '%s %s\n' "$pkg" "$version"
    if [ "$version" != "$PLAYWRIGHT_VERSION" ]; then
      printf '%s version is %q, expected %s\n' "$pkg" "$version" "$PLAYWRIGHT_VERSION"
      rc=1
    fi
  done
  resolved=$(node -e \
    'console.log(require.resolve("playwright", { paths: [process.argv[1]] }))' \
    "$BROWSER_PREFIX" 2>/dev/null || true)
  case "$resolved" in
    "$BROWSER_PREFIX"/*) ;;
    *)
      printf 'require.resolve("playwright") is %q, expected under %s\n' \
        "$resolved" "$BROWSER_PREFIX"
      rc=1
      ;;
  esac
  return "$rc"
}

# 13. Browser variant: the image config names the packaged Chromium and
#     skips the browser download. Playwright does not read
#     PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, so a script must pass
#     executablePath; CHROMIUM_PATH is the image's informational name.
check_browser_env() {
  local rc=0
  printf 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=%s\n' "${PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD:-}"
  printf 'CHROMIUM_PATH=%s\n' "${CHROMIUM_PATH:-}"
  if [ "${PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD:-}" != "1" ]; then
    printf 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD is %q, expected 1\n' \
      "${PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD:-}"
    rc=1
  fi
  if [ "${CHROMIUM_PATH:-}" != "$CHROMIUM_BIN" ]; then
    printf 'CHROMIUM_PATH is %q, expected %s\n' "${CHROMIUM_PATH:-}" "$CHROMIUM_BIN"
    rc=1
  fi
  if [ ! -x "$CHROMIUM_BIN" ]; then
    printf '%s missing or not executable\n' "$CHROMIUM_BIN"
    rc=1
  fi
  return "$rc"
}

# 14. Browser variant: a real headless launch as the sandbox uid renders a
#     data: page to a PNG (no network). The smoke line and the file are
#     both checked: the signature, the size it reports, and the path.
check_browser_smoke() {
  local rc=0 shot="$TMP_HOME/shot.png" out status line bytes size signature
  rm -f "$shot"
  out=$(CHROMIUM_PATH="$CHROMIUM_BIN" PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    timeout 180 node "$BROWSER_PREFIX/smoke.cjs" "$shot" 2>&1)
  status=$?
  if [ "$status" -ne 0 ]; then
    printf 'smoke script exited %s\n' "$status"
    printf '%s\n' "$out"
    return 1
  fi
  line=$(printf '%s\n' "$out" | grep -F "browser contract OK: $shot (" | tail -n 1)
  if [ -z "$line" ] ||
    ! [[ "$line" =~ ^browser\ contract\ OK:\ .*\ \(([0-9][0-9]*)\ bytes\)$ ]]; then
    printf 'smoke output has no "browser contract OK: <path> (<n> bytes)" line for %s:\n' "$shot"
    printf '%s\n' "$out"
    return 1
  fi
  bytes=${BASH_REMATCH[1]}
  if [ ! -s "$shot" ]; then
    printf '%s missing or empty\n' "$shot"
    return 1
  fi
  size=$(stat -c '%s' "$shot")
  if [ "$size" != "$bytes" ]; then
    printf 'smoke reported %s bytes, the file is %s bytes\n' "$bytes" "$size"
    rc=1
  fi
  signature=$(od -An -tx1 -N8 "$shot" | tr -d ' \n')
  if [ "$signature" != "89504e470d0a1a0a" ]; then
    printf 'PNG signature is %s, expected 89504e470d0a1a0a\n' "$signature"
    rc=1
  fi
  printf 'browser contract OK: %s (%s bytes)\n' "$shot" "$bytes"
  return "$rc"
}

# 15. ocbox, hmbox, cxbox, ccbox, qcbox and ompbox (#357, #378, #384, #385,
#     #386, #387): the session host is the SEA copied from the digest-pinned
#     #352 image, root-owned 0755, and its installed bytes match the
#     published checksum. The size and hash are the evidence.
check_session_host() {
  local rc=0 expected actual bytes mode
  if [ ! -x "$SESSION_HOST" ]; then
    printf '%s missing or not executable\n' "$SESSION_HOST"
    return 1
  fi
  if [ "$(stat -c '%u' "$SESSION_HOST")" != 0 ]; then
    printf '%s is not root-owned\n' "$SESSION_HOST"
    rc=1
  fi
  mode=$(stat -c '%a' "$SESSION_HOST")
  if [ "$mode" != 755 ]; then
    printf '%s mode is %s, expected 755\n' "$SESSION_HOST" "$mode"
    rc=1
  fi
  if [ ! -r "$SESSION_HOST_SUM" ]; then
    printf '%s missing or unreadable\n' "$SESSION_HOST_SUM"
    return 1
  fi
  if [ "$(stat -c '%u' "$SESSION_HOST_SUM")" != 0 ]; then
    printf '%s is not root-owned\n' "$SESSION_HOST_SUM"
    rc=1
  fi
  mode=$(stat -c '%a' "$SESSION_HOST_SUM")
  if [ "$mode" != 644 ]; then
    printf '%s mode is %s, expected 644\n' "$SESSION_HOST_SUM" "$mode"
    rc=1
  fi
  expected=$(cut -d' ' -f1 "$SESSION_HOST_SUM" 2>/dev/null || true)
  actual=$(sha256sum "$SESSION_HOST" 2>/dev/null | cut -d' ' -f1)
  if [ "$expected" != "$actual" ]; then
    printf 'session host sha256 is %s, manifest says %s\n' "$actual" "$expected"
    rc=1
  fi
  if ! (cd /usr/local/bin && sha256sum -c "$SESSION_HOST_SUM" >/dev/null 2>&1); then
    printf 'sha256sum -c %s failed\n' "$SESSION_HOST_SUM"
    rc=1
  fi
  bytes=$(stat -c '%s' "$SESSION_HOST" 2>/dev/null || echo 0)
  printf 'session host %s bytes, sha256 %s\n' "$bytes" "$actual"
  return "$rc"
}

# 16. ocbox, hmbox, cxbox, ccbox, qcbox and ompbox (#505, #384, #385, #386,
#     #387): the canonical-main-process wrapper is present at the shared
#     constant's path, root-owned 0755, a parseable POSIX shell script, and
#     names the session host it starts. A chat sandbox's create spec runs it
#     in the image (ADR-016 §7).
check_session_host_main() {
  local rc=0 mode bytes
  if [ ! -x "$SESSION_HOST_MAIN" ]; then
    printf '%s missing or not executable\n' "$SESSION_HOST_MAIN"
    return 1
  fi
  if [ "$(stat -c '%u' "$SESSION_HOST_MAIN")" != 0 ]; then
    printf '%s is not root-owned\n' "$SESSION_HOST_MAIN"
    rc=1
  fi
  mode=$(stat -c '%a' "$SESSION_HOST_MAIN")
  if [ "$mode" != 755 ]; then
    printf '%s mode is %s, expected 755\n' "$SESSION_HOST_MAIN" "$mode"
    rc=1
  fi
  if ! sh -n "$SESSION_HOST_MAIN" 2>/dev/null; then
    printf '%s is not a parseable POSIX shell script\n' "$SESSION_HOST_MAIN"
    rc=1
  fi
  if ! grep -qF -- "$SESSION_HOST" "$SESSION_HOST_MAIN"; then
    printf '%s does not name %s\n' "$SESSION_HOST_MAIN" "$SESSION_HOST"
    rc=1
  fi
  bytes=$(stat -c '%s' "$SESSION_HOST_MAIN" 2>/dev/null || echo 0)
  printf 'session host main wrapper %s bytes\n' "$bytes"
  return "$rc"
}

# 17. ocbox, hmbox, cxbox, ccbox, qcbox and ompbox (#639): the git
#     credential helper and the shared socket library exist, are root-owned
#     with the right modes, parse as POSIX sh, and the system git config
#     names them with useHttpPath (S26 Q4) plus the SSH rewrite. No network
#     is touched: the check feeds the helper a missing socket and requires
#     a console-naming refusal.
check_github_access_helper() {
  local rc=0 mode entry path expected
  for entry in "$GIT_HELPER:755" "$GH_ACCESS_LIB:644"; do
    path=${entry%%:*}; expected=${entry##*:}
    if [ ! -e "$path" ]; then
      printf '%s missing\n' "$path"
      rc=1
      continue
    fi
    if [ "$(stat -c '%u' "$path")" != 0 ]; then
      printf '%s is not root-owned\n' "$path"
      rc=1
    fi
    mode=$(stat -c '%a' "$path")
    if [ "$mode" != "$expected" ]; then
      printf '%s mode is %s, expected %s\n' "$path" "$mode" "$expected"
      rc=1
    fi
  done
  if [ ! -x "$GIT_HELPER" ]; then
    printf '%s not executable\n' "$GIT_HELPER"
    rc=1
  fi
  for entry in "$GIT_HELPER" "$GH_ACCESS_LIB"; do
    if ! sh -n "$entry" 2>/dev/null; then
      printf '%s is not a parseable POSIX shell script\n' "$entry"
      rc=1
    fi
  done
  if [ ! -r "$GIT_SYSTEM_CONFIG" ]; then
    printf '%s missing or unreadable\n' "$GIT_SYSTEM_CONFIG"
    rc=1
  else
    local config_dump
    config_dump=$(git config --file "$GIT_SYSTEM_CONFIG" --list 2>/dev/null || true)
    for entry in \
      "credential.https://github.com.helper=$GIT_HELPER" \
      'credential.https://github.com.usehttppath=true' \
      'url.https://github.com/.insteadof=git@github.com:' \
      'url.https://github.com/.insteadof=ssh://git@github.com/'; do
      if ! printf '%s\n' "$config_dump" | grep -qF -- "$entry"; then
        printf '%s does not carry %s\n' "$GIT_SYSTEM_CONFIG" "$entry"
        rc=1
      fi
    done
  fi
  local out
  if out=$(printf 'protocol=https\nhost=github.com\npath=owner/repo.git\n\n' | \
      env GITHUB_TOKEN='openshell:resolve:env:check' JUKEBOX_GH_ACCESS_SOCKET="$TMP_HOME/absent.sock" \
      "$GIT_HELPER" get 2>&1); then
    printf 'helper answered without a reachable host:\n%s\n' "$out"
    rc=1
  else
    case "$out" in
      *agents-jukebox*console*) ;;
      *) printf 'helper refusal does not name the console:\n%s\n' "$out"; rc=1 ;;
    esac
  fi
  return "$rc"
}

# 18. ocbox, hmbox, cxbox, ccbox, qcbox and ompbox (#639): the gh wrapper
#     and the co-author hook exist, are root-owned 0755 and parse as POSIX
#     sh; no real gh binary ships; the system git config wires the hook
#     events; the hook stays silent in PAT mode, adds the composed human
#     trailer in App mode and never credits the author.
check_github_access_gh() {
  local rc=0 mode entry
  for entry in "$GH_WRAPPER" "$COAUTHOR_HOOK"; do
    if [ ! -e "$entry" ]; then
      printf '%s missing\n' "$entry"
      rc=1
      continue
    fi
    if [ "$(stat -c '%u' "$entry")" != 0 ]; then
      printf '%s is not root-owned\n' "$entry"
      rc=1
    fi
    mode=$(stat -c '%a' "$entry")
    if [ "$mode" != 755 ]; then
      printf '%s mode is %s, expected 755\n' "$entry" "$mode"
      rc=1
    fi
    if ! sh -n "$entry" 2>/dev/null; then
      printf '%s is not a parseable POSIX shell script\n' "$entry"
      rc=1
    fi
  done
  if [ -e /usr/bin/gh ] || [ -e /usr/local/bin/gh.real ]; then
    printf 'a gh binary ships in the image; the wrapper must not shadow or delegate to it\n'
    rc=1
  fi
  if [ ! -r "$GIT_SYSTEM_CONFIG" ]; then
    printf '%s missing or unreadable\n' "$GIT_SYSTEM_CONFIG"
    rc=1
  else
    local config_dump
    config_dump=$(git config --file "$GIT_SYSTEM_CONFIG" --list 2>/dev/null || true)
    for entry in 'hook.jukebox.event=prepare-commit-msg' 'hook.jukebox.event=commit-msg' \
      "hook.jukebox.command=$COAUTHOR_HOOK"; do
      if ! printf '%s\n' "$config_dump" | grep -qF -- "$entry"; then
        printf '%s does not carry %s\n' "$GIT_SYSTEM_CONFIG" "$entry"
        rc=1
      fi
    done
  fi
  local msg="$TMP_HOME/COMMIT_EDITMSG"
  printf 'subject\n' > "$msg"
  env JUKEBOX_GITHUB_AUTH=pat JUKEBOX_GIT_COAUTHOR_NAME=Co JUKEBOX_GIT_COAUTHOR_EMAIL=co@example.invalid \
    sh "$COAUTHOR_HOOK" "$msg" ""
  if grep -q 'Co-authored-by' "$msg"; then
    printf 'PAT-mode (AUTH) hook wrote a trailer\n'
    rc=1
  fi
  printf 'subject\n' > "$msg"
  env JUKEBOX_GITHUB_AUTH_MODE=pat JUKEBOX_GIT_COAUTHOR_NAME=Co JUKEBOX_GIT_COAUTHOR_EMAIL=co@example.invalid \
    sh "$COAUTHOR_HOOK" "$msg" ""
  if grep -q 'Co-authored-by' "$msg"; then
    printf 'PAT-mode (AUTH_MODE) hook wrote a trailer\n'
    rc=1
  fi
  printf 'subject\n' > "$msg"
  env JUKEBOX_GITHUB_AUTH=app JUKEBOX_GIT_COAUTHOR_NAME=Co JUKEBOX_GIT_COAUTHOR_EMAIL=co@example.invalid \
    sh "$COAUTHOR_HOOK" "$msg" ""
  if ! grep -qF -- 'Co-authored-by: Co <co@example.invalid>' "$msg"; then
    printf 'App-mode hook did not add the composed co-author trailer\n'
    rc=1
  fi
  printf 'subject\n' > "$msg"
  env JUKEBOX_GITHUB_AUTH=app JUKEBOX_GIT_COAUTHOR_NAME=bot JUKEBOX_GIT_COAUTHOR_EMAIL=bot@users.noreply.github.com \
    GIT_AUTHOR_EMAIL=bot@users.noreply.github.com sh "$COAUTHOR_HOOK" "$msg" ""
  if grep -q 'Co-authored-by' "$msg"; then
    printf 'App-mode hook credited the author as co-author\n'
    rc=1
  fi
  return "$rc"
}

# 19. ocbox, hmbox, cxbox, ccbox, qcbox and ompbox (#639): the relay lives
#     in the session host; this entry pins the shared socket literal so the
#     helper library and any future host-side change cannot drift apart.
check_github_access_relay() {
  local rc=0
  if ! grep -qF '.jukebox/gh-access/helper.sock' "$GH_ACCESS_LIB"; then
    printf '%s does not name the helper socket path\n' "$GH_ACCESS_LIB"
    rc=1
  fi
  return "$rc"
}

run_base_stage() {
  run_check nonroot check_nonroot
  run_check home check_home
  run_check tmux check_tmux
  run_check login_and_profile check_login_and_profile
  run_check tools check_tools
  run_check no_token check_no_token
  run_check node_npm check_node_npm
}

run_harness_stage() {
  load_harness_row "${JUKEBOX_HARNESS:-}"
  run_base_stage
  run_check state_dirs check_state_dirs
  run_check harness check_harness
  if [ "$ROW_CLI" = omp ]; then
    run_check grammars check_grammars
  fi
  if [ "$ROW_CLI" = opencode ] || [ "$ROW_CLI" = hermes ] || [ "$ROW_CLI" = codex ] ||
    [ "$ROW_CLI" = claude ] || [ "$ROW_CLI" = qwen ] || [ "$ROW_CLI" = omp ]; then
    run_check session_host check_session_host
    run_check session_host_main check_session_host_main
    run_check github_access_helper check_github_access_helper
    run_check github_access_gh check_github_access_gh
    run_check github_access_relay check_github_access_relay
  fi
  run_check browser_absent check_browser_absent
}

run_browser_stage() {
  load_harness_row "${JUKEBOX_HARNESS:-}"
  run_base_stage
  run_check state_dirs check_state_dirs
  run_check harness check_harness
  if [ "$ROW_CLI" = omp ]; then
    run_check grammars check_grammars
  fi
  run_check browser_chromium check_browser_chromium
  run_check browser_playwright check_browser_playwright
  run_check browser_env check_browser_env
  run_check browser_smoke check_browser_smoke
}

TMP_HOME=$(mktemp -d)
trap 'rm -rf "$TMP_HOME"' EXIT
export HOME="$TMP_HOME"

case "${1:-}" in
  base)
    run_base_stage
    ;;
  harness)
    if [ -z "${JUKEBOX_HARNESS:-}" ]; then
      usage >&2
      exit 2
    fi
    run_harness_stage
    ;;
  browser)
    if [ -z "${JUKEBOX_HARNESS:-}" ]; then
      usage >&2
      exit 2
    fi
    run_browser_stage
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac

if [ "$fails" -gt 0 ]; then
  printf '\n%d contract entr%s failed\n' "$fails" "$([ "$fails" -eq 1 ] && printf 'y' || printf 'ies')"
  exit 1
fi
printf '\ncontract check passed\n'
exit 0
