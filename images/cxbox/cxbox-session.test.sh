#!/usr/bin/env bash
# images/cxbox/cxbox-session.test.sh — #384 (M28 28.1a) assertions for the
# cxbox launch wrapper. The real wrapper runs unmodified: BASH_ENV defines an
# `exec` shell function that records the adapter path instead of starting it
# (bash resolves functions before builtins), so the image carries no test
# seam. Standalone: `bash images/cxbox/cxbox-session.test.sh`.
set -uo pipefail

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
WRAPPER="$HERE/cxbox-session"
TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
fail=0

pass() { echo "ok: $1"; }
die() {
  echo "FAIL: $1" >&2
  fail=1
}

bash -n "$WRAPPER" || {
  echo "FAIL: bash -n $WRAPPER" >&2
  exit 1
}
pass "the wrapper parses"

SHIM="$TMPD/exec-shim.bash"
cat >"$SHIM" <<'SHIM'
exec() { printf '%s\n' "$*" > "$CXBOX_EXEC_LOG"; exit 0; }
SHIM
EXEC_LOG="$TMPD/exec.log"

# run_wrapper <home> [NAME=VALUE...] — a clean inference environment, then
# the caller's values; HOME and the shim are always set.
run_wrapper() {
  local home="$1"
  shift
  env -u JUKEBOX_LLM_MODEL -u JUKEBOX_ANTHROPIC_BASE_URL -u JUKEBOX_LLM_BASE_URL \
    -u CODEX_API_KEY HOME="$home" BASH_ENV="$SHIM" CXBOX_EXEC_LOG="$EXEC_LOG" \
    "$@" bash "$WRAPPER"
}

# 1. writes the references-only config and execs the pinned adapter.
home="$TMPD/home-write"
mkdir -p "$home"
rm -f "$EXEC_LOG"
if run_wrapper "$home" JUKEBOX_LLM_MODEL=test-model \
  JUKEBOX_ANTHROPIC_BASE_URL=https://proxy.example.invalid/maas/v1 \
  CODEX_API_KEY=super-secret-value; then
  cfg="$home/.codex/config.toml"
  want='model_provider = "maas"
model = "test-model"
[model_providers.maas]
name = "MaaS"
base_url = "https://proxy.example.invalid/maas/v1"
env_key = "CODEX_API_KEY"
wire_api = "responses"'
  got=$(cat "$cfg")
  if [ "$got" = "$want" ]; then
    pass "config.toml has the references-only MaaS wiring"
  else
    die "config.toml content: $got"
  fi
  if grep -q 'super-secret-value' "$cfg"; then
    die "config.toml contains the CODEX_API_KEY value"
  else
    pass "config.toml never carries the credential value"
  fi
  got=$(cat "$EXEC_LOG" 2>/dev/null || true)
  if [ "$got" = "/usr/local/bin/codex-acp" ]; then
    pass "the wrapper execs the pinned adapter"
  else
    die "exec target = '$got'"
  fi
else
  die "the wrapper exited $? with a full environment"
fi

# 2. JUKEBOX_ANTHROPIC_BASE_URL wins, JUKEBOX_LLM_BASE_URL is the fallback.
home="$TMPD/home-fallback"
mkdir -p "$home"
if run_wrapper "$home" JUKEBOX_LLM_MODEL=fallback-model \
  JUKEBOX_LLM_BASE_URL=https://maas.example.invalid/v1; then
  if grep -qx 'base_url = "https://maas.example.invalid/v1"' "$home/.codex/config.toml"; then
    pass "the MaaS base falls back to JUKEBOX_LLM_BASE_URL"
  else
    die "base_url did not fall back: $(cat "$home/.codex/config.toml")"
  fi
else
  die "the wrapper exited $? without JUKEBOX_ANTHROPIC_BASE_URL"
fi

# 3. a missing required name exits 78, names it, writes no config and never
#    runs the adapter.
home="$TMPD/home-nomodel"
mkdir -p "$home"
rm -f "$EXEC_LOG"
out=$(run_wrapper "$home" JUKEBOX_ANTHROPIC_BASE_URL=https://proxy.example.invalid/maas/v1 2>&1)
rc=$?
if [ "$rc" = 78 ]; then
  pass "a missing JUKEBOX_LLM_MODEL exits 78"
else
  die "missing model exit $rc (want 78)"
fi
case "$out" in
  *'cxbox-session: JUKEBOX_LLM_MODEL is not set'*) pass "the failure names JUKEBOX_LLM_MODEL" ;;
  *) die "missing-model stderr: $out" ;;
esac
if [ -e "$home/.codex/config.toml" ]; then
  die "a failed start wrote a config"
else
  pass "a failed start writes no config"
fi
if [ -e "$EXEC_LOG" ]; then
  die "a failed start ran the adapter"
else
  pass "a failed start never runs the adapter"
fi

home="$TMPD/home-nobase"
mkdir -p "$home"
out=$(run_wrapper "$home" JUKEBOX_LLM_MODEL=test-model 2>&1)
rc=$?
if [ "$rc" = 78 ]; then
  pass "a missing base URL exits 78"
else
  die "missing base exit $rc (want 78)"
fi
case "$out" in
  *'cxbox-session: JUKEBOX_ANTHROPIC_BASE_URL or JUKEBOX_LLM_BASE_URL is not set'*)
    pass "the failure names both base URL variables"
    ;;
  *) die "missing-base stderr: $out" ;;
esac

# 4. an existing config is never overwritten, and the env pair is still
#    required (a config alone does not prove the sandbox has inference).
home="$TMPD/home-keep"
mkdir -p "$home/.codex"
printf 'owned-by-user\n' >"$home/.codex/config.toml"
if run_wrapper "$home" JUKEBOX_LLM_MODEL=test-model \
  JUKEBOX_ANTHROPIC_BASE_URL=https://proxy.example.invalid/maas/v1; then
  got=$(cat "$home/.codex/config.toml")
  if [ "$got" = 'owned-by-user' ]; then
    pass "an existing config.toml survives untouched"
  else
    die "an existing config.toml was overwritten: $got"
  fi
else
  die "the wrapper exited $? with an existing config and the env pair"
fi
out=$(run_wrapper "$home" 2>&1)
rc=$?
if [ "$rc" = 78 ]; then
  pass "an existing config still fails loud without the env pair"
else
  die "existing-config missing-env exit $rc (want 78)"
fi

exit "$fail"
