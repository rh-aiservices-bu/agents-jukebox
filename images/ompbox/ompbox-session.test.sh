#!/usr/bin/env bash
# images/ompbox/ompbox-session.test.sh — #387 (M28 28.1d) assertions for the
# ompbox ACP launch wrapper. The real wrapper runs unmodified: BASH_ENV
# defines an `exec` shell function that records the omp argv instead of
# starting it (bash resolves functions before builtins), so the image
# carries no test seam. Standalone:
# `bash images/ompbox/ompbox-session.test.sh`.
set -uo pipefail

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
WRAPPER="$HERE/ompbox-session"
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
exec() { printf '%s\n' "$*" > "$OMPBOX_EXEC_LOG"; exit 0; }
SHIM
EXEC_LOG="$TMPD/exec.log"

# run_wrapper <home> [NAME=VALUE...] — a clean inference environment, then
# the caller's values; HOME and the shim are always set.
run_wrapper() {
  local home="$1"
  shift
  env -u JUKEBOX_LLM_MODEL -u JUKEBOX_LLM_BASE_URL -u JUKEBOX_ANTHROPIC_BASE_URL \
    -u OPENAI_API_KEY -u HOME HOME="$home" BASH_ENV="$SHIM" OMPBOX_EXEC_LOG="$EXEC_LOG" \
    "$@" bash "$WRAPPER"
}

# 1. execs omp with the model expanded from the environment.
home="$TMPD/home-model"
mkdir -p "$home"
rm -f "$EXEC_LOG"
if run_wrapper "$home" JUKEBOX_LLM_MODEL=test-model; then
  got=$(cat "$EXEC_LOG" 2>/dev/null || true)
  if [ "$got" = "/usr/local/bin/omp --allow-home --model aiand/test-model acp" ]; then
    pass "the wrapper execs omp with the expanded model"
  else
    die "exec argv = '$got'"
  fi
else
  die "the wrapper exited $? with a full environment"
fi

# 2. a second model value changes the argv — the expansion is live, never a
#    baked-in model.
home="$TMPD/home-model2"
mkdir -p "$home"
if run_wrapper "$home" JUKEBOX_LLM_MODEL=model-two; then
  got=$(cat "$EXEC_LOG" 2>/dev/null || true)
  if [ "$got" = "/usr/local/bin/omp --allow-home --model aiand/model-two acp" ]; then
    pass "a second model value expands too"
  else
    die "exec argv with a second model = '$got'"
  fi
else
  die "the wrapper exited $? with a second model"
fi

# 3. a missing JUKEBOX_LLM_MODEL exits 78, prints only the NAME, and never
#    runs omp.
home="$TMPD/home-nomodel"
mkdir -p "$home"
rm -f "$EXEC_LOG"
out=$(run_wrapper "$home" JUKEBOX_LLM_BASE_URL=https://secret.example.invalid/v1 2>&1)
rc=$?
if [ "$rc" = 78 ]; then
  pass "a missing JUKEBOX_LLM_MODEL exits 78"
else
  die "missing model exit $rc (want 78)"
fi
if [ "$out" = 'ompbox-session: JUKEBOX_LLM_MODEL is not set' ]; then
  pass "the failure names only JUKEBOX_LLM_MODEL"
else
  die "missing-model stderr: $out"
fi
case "$out" in
  *secret.example.invalid*) die "the failure printed an unrelated env value" ;;
  *) pass "the failure prints no env value" ;;
esac
if [ -e "$EXEC_LOG" ]; then
  die "a failed start ran omp"
else
  pass "a failed start never runs omp"
fi

# 4. a missing HOME exits 78 and names it, with the model present.
home="$TMPD/home-nohome"
mkdir -p "$home"
rm -f "$EXEC_LOG"
out=$(env -u HOME -u JUKEBOX_LLM_MODEL BASH_ENV="$SHIM" OMPBOX_EXEC_LOG="$EXEC_LOG" \
  JUKEBOX_LLM_MODEL=test-model bash "$WRAPPER" 2>&1)
rc=$?
if [ "$rc" = 78 ]; then
  pass "a missing HOME exits 78"
else
  die "missing HOME exit $rc (want 78)"
fi
if [ "$out" = 'ompbox-session: HOME is not set' ]; then
  pass "the failure names only HOME"
else
  die "missing-HOME stderr: $out"
fi
if [ -e "$EXEC_LOG" ]; then
  die "a missing HOME still ran omp"
else
  pass "a missing HOME never runs omp"
fi

exit "$fail"
