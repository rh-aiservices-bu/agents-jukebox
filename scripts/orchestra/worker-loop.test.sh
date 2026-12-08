#!/usr/bin/env bash
# scripts/orchestra/worker-loop.test.sh — offline tests for the coding
# orchestra's transport (#403): `next` picks and claims the seat's oldest
# labelled issue and runs one fresh session per issue; `lock` acquires,
# refuses, renews and releases the namespace Lease; `wake` starts one pilot
# session per state change. `gh`, `omp` and `oc` are fakes on PATH.
#
# Standalone: bash scripts/orchestra/worker-loop.test.sh
set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
LOOP="$SCRIPT_DIR/worker-loop.sh"
TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT
BIN="$TMPD/bin"
mkdir -p "$BIN"

fail=0
ok() { printf 'ok: %s\n' "$*"; }
bad() {
  printf 'FAIL: %s\n' "$*" >&2
  fail=1
}
check() { # <description> <expected> <actual>
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (want [$2] got [$3])"; fi
}
run_check() { # <description> <command...>
  local description="$1"
  shift
  if "$@" >/dev/null 2>&1; then ok "$description"; else bad "$description"; fi
}

# --- fakes -------------------------------------------------------------------
cat >"$BIN/gh" <<'FAKE'
#!/usr/bin/env bash
set -u
cmd="${1:-} ${2:-}"
jq_expr="."
prev=""
for a in "$@"; do
  [ "$prev" = "--jq" ] && jq_expr="$a"
  prev="$a"
done
case "$cmd" in
  "issue list")
    search=""
    prev=""
    for a in "$@"; do
      [ "$prev" = "--search" ] && search="$a"
      prev="$a"
    done
    seat="${search#label:worker/}"
    seat="${seat%% *}"
    [ -n "$seat" ] || {
      echo "fake gh: no seat label in search" >&2
      exit 2
    }
    selected=$(jq -c --arg seat "$seat" \
      '[.[] | select((.labels | map(.name) | index("worker/" + $seat)) != null)
           | select((.labels | map(.name) | index("worker/in-progress")) == null)]' \
      "$FAKE_ISSUES")
    printf '%s' "$selected" | jq "$jq_expr"
    ;;
  "issue edit")
    number="${3:-}"
    label=""
    prev=""
    for a in "$@"; do
      [ "$prev" = "--add-label" ] && label="$a"
      prev="$a"
    done
    [ -n "$number" ] && [ -n "$label" ] || {
      echo "fake gh: edit needs a number and --add-label" >&2
      exit 2
    }
    jq --argjson n "$number" --arg l "$label" \
      'map(if .number == $n then .labels += [{name: $l}] else . end)' \
      "$FAKE_ISSUES" >"$FAKE_ISSUES.tmp" && mv "$FAKE_ISSUES.tmp" "$FAKE_ISSUES"
    printf 'edited #%s +%s\n' "$number" "$label" >>"${FAKE_GH_LOG:-/dev/null}"
    ;;
  "pr list") printf '%s\n' "${FAKE_PR_STATE:-[]}" ;;
  "issue view") printf '%s\n' "${FAKE_TRACKING_STATE:-}" ;;
  "api "*) printf '%s\n' "${FAKE_RUN_STATE:-[]}" ;;
  *)
    echo "fake gh: unsupported: $*" >&2
    exit 2
    ;;
esac
FAKE
chmod +x "$BIN/gh"

cat >"$BIN/omp" <<'FAKE'
#!/usr/bin/env bash
# One line per call: the argument (a multi-line prompt) is flattened.
{ printf '%s' "$*" | tr '\n' ' '; printf '\n'; } >>"${FAKE_OMP_LOG:?}"
exit "${FAKE_OMP_EXIT:-0}"
FAKE
chmod +x "$BIN/omp"

cat >"$BIN/oc" <<'FAKE'
#!/usr/bin/env bash
set -u
state="${FAKE_LEASE:?}"
verb=""
for a in "$@"; do
  case "$a" in
    get | create | replace) verb="$a" ;;
  esac
done
case "$verb" in
  get) [ -f "$state" ] || exit 1; cat "$state" ;;
  create | replace) cat >"$state" ;;
  *)
    echo "fake oc: unsupported: $*" >&2
    exit 2
    ;;
esac
FAKE
chmod +x "$BIN/oc"

export PATH="$BIN:$PATH"
export FAKE_ISSUES="$TMPD/issues.json"
export FAKE_GH_LOG="$TMPD/gh.log"
export FAKE_OMP_LOG="$TMPD/omp.log"
export FAKE_LEASE="$TMPD/lease.json"
SEAT_CONFIG="$TMPD/seat.yml"
printf 'model: from-the-launch-profile\n' >"$SEAT_CONFIG"

reset_issues() {
  cat >"$FAKE_ISSUES" <<'JSON'
[
  {"number": 3, "title": "first", "state": "open", "labels": [{"name": "worker/omp-1"}]},
  {"number": 4, "title": "claimed", "state": "open",
   "labels": [{"name": "worker/omp-1"}, {"name": "worker/in-progress"}]},
  {"number": 5, "title": "second", "state": "open", "labels": [{"name": "worker/omp-1"}]},
  {"number": 6, "title": "other seat", "state": "open", "labels": [{"name": "worker/strong"}]}
]
JSON
  : >"$FAKE_OMP_LOG"
  : >"$FAKE_GH_LOG"
}

# --- next --------------------------------------------------------------------
reset_issues
run_check "next exits 0 when the queue drains" \
  "$LOOP" next --seat omp-1 --config "$SEAT_CONFIG" --branch milestone/test --repo o/r
check "next ran one session per issue (2)" 2 "$(wc -l <"$FAKE_OMP_LOG")"
check "next kept the issue set" "3,4,5,6" "$(jq -r 'map(.number) | sort | join(",")' "$FAKE_ISSUES")"
check "next claimed #3" "worker/omp-1,worker/in-progress" \
  "$(jq -r '[.[] | select(.number == 3) | .labels[] | .name] | join(",")' "$FAKE_ISSUES")"
check "next claimed #5 after #3" "worker/omp-1,worker/in-progress" \
  "$(jq -r '[.[] | select(.number == 5) | .labels[] | .name] | join(",")' "$FAKE_ISSUES")"
check "next left the already-claimed #4 alone" "worker/omp-1,worker/in-progress" \
  "$(jq -r '[.[] | select(.number == 4) | .labels[] | .name] | join(",")' "$FAKE_ISSUES")"
check "next always passes the seat config" "$(wc -l <"$FAKE_OMP_LOG")" \
  "$(grep -c -- '--config' "$FAKE_OMP_LOG")"
check "next starts with the oldest issue" 1 "$(sed -n '1p' "$FAKE_OMP_LOG" | grep -c 'Issue #3 ')"
check "next runs nothing for the other seat's issues" 0 "$(grep -c 'Issue #6 ' "$FAKE_OMP_LOG")"

reset_issues
if "$LOOP" next --seat omp-1 --config "$SEAT_CONFIG" --branch milestone/test --repo o/r --dry-run \
  >"$TMPD/dry.out" 2>&1; then
  ok "dry run exits 0"
else
  bad "dry run exited non-zero: $(cat "$TMPD/dry.out")"
fi
check "dry run prints the next issue" 1 "$(grep -c 'next: #3 ' "$TMPD/dry.out")"
check "dry run starts no session" 0 "$(wc -l <"$FAKE_OMP_LOG")"
check "dry run claims nothing" "worker/omp-1" \
  "$(jq -r '[.[] | select(.number == 3) | .labels[] | .name] | join(",")' "$FAKE_ISSUES")"

# --- lock --------------------------------------------------------------------
export FAKE_LEASE="$TMPD/lease.json"
rm -f "$FAKE_LEASE"
run_check "lock acquires a fresh lease" "$LOOP" lock acquire --holder pilot-a --namespace aj-dev
check "the lease names the holder" "pilot-a" "$(jq -r '.spec.holderIdentity' "$FAKE_LEASE")"
if "$LOOP" lock acquire --holder pilot-b --namespace aj-dev >/dev/null 2>&1; then
  bad "a second pilot acquired a held lease"
else
  ok "a held lock refuses a second holder"
fi
run_check "the holder renews" "$LOOP" lock renew --holder pilot-a --namespace aj-dev
if "$LOOP" lock renew --holder pilot-b --namespace aj-dev >/dev/null 2>&1; then
  bad "a foreign holder renewed the lease"
else
  ok "a foreign holder cannot renew"
fi
run_check "the holder releases" "$LOOP" lock release --holder pilot-a --namespace aj-dev
check "the released lease has no holder" "" "$(jq -r '.spec.holderIdentity' "$FAKE_LEASE")"
jq '.spec.holderIdentity = "pilot-b" | .spec.renewTime = "not-a-time"' \
  "$FAKE_LEASE" >"$FAKE_LEASE.tmp" && mv "$FAKE_LEASE.tmp" "$FAKE_LEASE"
if "$LOOP" lock acquire --holder pilot-a --namespace aj-dev >/dev/null 2>&1; then
  bad "a held lease with an unparseable renewTime was taken over (must fail closed)"
else
  ok "a held lease with an unparseable renewTime is refused (fail closed)"
fi
check "the refused lease keeps its holder" "pilot-b" "$(jq -r '.spec.holderIdentity' "$FAKE_LEASE")"
jq '.spec.holderIdentity = "pilot-b" | .spec.renewTime = "2000-01-01T00:00:00Z"' \
  "$FAKE_LEASE" >"$FAKE_LEASE.tmp" && mv "$FAKE_LEASE.tmp" "$FAKE_LEASE"
run_check "an expired lease is taken over" "$LOOP" lock acquire --holder pilot-a --namespace aj-dev
check "the takeover names the new holder" "pilot-a" "$(jq -r '.spec.holderIdentity' "$FAKE_LEASE")"

# --- wake --------------------------------------------------------------------
WAKE_STATE="$TMPD/wake.state"
rm -f "$WAKE_STATE"
: >"$FAKE_OMP_LOG"
export FAKE_PR_STATE='[{"number":1,"headRefOid":"aaa","updatedAt":"t1"}]'
export FAKE_RUN_STATE='[{"id":1,"status":"completed","conclusion":"success"}]'
export FAKE_TRACKING_STATE='2026-12-07T00:00:00Z'
run_check "wake completes a poll" \
  "$LOOP" wake --branch milestone/test --config "$SEAT_CONFIG" --repo o/r --tracking 999 \
  --once --state "$WAKE_STATE"
check "wake starts one pilot session on the first poll" 1 "$(wc -l <"$FAKE_OMP_LOG")"
run_check "wake polls again" \
  "$LOOP" wake --branch milestone/test --config "$SEAT_CONFIG" --repo o/r --tracking 999 \
  --once --state "$WAKE_STATE"
check "an unchanged state starts no pilot session" 1 "$(wc -l <"$FAKE_OMP_LOG")"
export FAKE_PR_STATE='[{"number":1,"headRefOid":"bbb","updatedAt":"t2"}]'
export FAKE_RUN_STATE='[{"id":2,"status":"completed","conclusion":"success"}]'
run_check "wake polls after the change" \
  "$LOOP" wake --branch milestone/test --config "$SEAT_CONFIG" --repo o/r --tracking 999 \
  --once --state "$WAKE_STATE"
check "a changed state starts one pilot session" 2 "$(wc -l <"$FAKE_OMP_LOG")"
# A new comment on the tracking issue is a change on its own.
export FAKE_TRACKING_STATE='2026-12-07T01:00:00Z'
run_check "wake polls after a tracking-issue comment" \
  "$LOOP" wake --branch milestone/test --config "$SEAT_CONFIG" --repo o/r --tracking 999 \
  --once --state "$WAKE_STATE"
check "a new tracking-issue comment starts one pilot session" 3 "$(wc -l <"$FAKE_OMP_LOG")"

# --- the script's own shape --------------------------------------------------
if command -v shellcheck >/dev/null 2>&1; then
  if shellcheck -x "$LOOP" "$SCRIPT_DIR/worker-loop.test.sh"; then
    ok "shellcheck passes"
  else
    bad "shellcheck reports findings"
  fi
fi

exit "$fail"
