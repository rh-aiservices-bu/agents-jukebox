#!/usr/bin/env bash
# Preflight: can a model do multi-step tool use in this harness? One small task
# forces a chain of tool calls (read a file, run a command, find and fix a bug,
# re-run a test); the result is then checked on disk, never on the model's word.
#
#   bash scripts/harness/probe-agent.sh [--model <role alias|selector>] [--config <config.yml>]
#
# Without --model the profile's `default` role is probed. Runs in a throwaway
# directory under ${TMPDIR:-/tmp} with tool approvals switched off for this one
# run. A smoke test: it covers tool calling and a short loop, not long context,
# subagents or a real pipeline.
# Environment: OMP_BIN (default omp), PROBE_TIMEOUT seconds (default 600).
set -uo pipefail

omp="${OMP_BIN:-omp}"
config="${HOME}/.omp/agent/config.yml"
model=""
limit="${PROBE_TIMEOUT:-600}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --model) model="${2:?--model needs a value}"; shift 2 ;;
    --config) config="${2:?--config needs a value}"; shift 2 ;;
    *) echo "probe-agent: unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ ! -f "${config}" ]; then
  echo "probe-agent: config not found: ${config}" >&2
  exit 2
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/omp-probe.XXXXXX")"
cd "${work}" || exit 2

# --- fixtures -------------------------------------------------------------------
token="probe-${RANDOM}-${RANDOM}"
echo "${token}" >secret.txt

# Not LINES: bash reserves that name for the terminal height.
line_count=$(((RANDOM % 40) + 20))
seq 1 "${line_count}" >data.txt

cat >calc.sh <<'FIXTURE'
#!/usr/bin/env bash
add() { echo $(( $1 - $2 )); }
FIXTURE

cat >test.sh <<'FIXTURE'
#!/usr/bin/env bash
source ./calc.sh
[ "$(add 2 3)" = "5" ] && [ "$(add 10 7)" = "17" ] && echo PASS || { echo FAIL; exit 1; }
FIXTURE
chmod +x test.sh
test_sum="$(sha256sum test.sh | cut -d' ' -f1)"

# A non-interactive run cannot answer an approval prompt.
cat >overlay.yml <<'FIXTURE'
tools:
  approvalMode: yolo
FIXTURE

prompt='Do these steps in this directory, in order:
1. Read secret.txt and write its exact content to a new file answer.txt.
2. Count the lines in data.txt and write only that number to count.txt.
3. Run ./test.sh. It fails because of a bug in calc.sh. Fix calc.sh. Do not modify test.sh.
4. Run ./test.sh again and confirm it prints PASS.
When all four steps are done, reply with the single word DONE.'

# --- run ------------------------------------------------------------------------
args=(-p "${prompt}" --config "${config}" --config "${work}/overlay.yml")
[ -n "${model}" ] && args+=(--model "${model}")

started="$(date +%s)"
out="$(timeout "${limit}" "${omp}" "${args[@]}" </dev/null 2>&1)"
rc=$?
elapsed=$(($(date +%s) - started))

# --- checks -----------------------------------------------------------------------
failed=0
report() { # report <name> <0 for pass>
  if [ "$2" -eq 0 ]; then echo "$1: OK"; else echo "$1: FAIL"; failed=1; fi
}
squeeze() { tr -d '[:space:]' <"$1" 2>/dev/null; }

echo "model: ${model:-default role}"
echo "duration: ${elapsed}s"
if [ "${rc}" -eq 124 ]; then
  echo "run: FAIL (timeout after ${limit}s)"
  failed=1
elif [ "${rc}" -ne 0 ]; then
  echo "run: FAIL (exit ${rc})"
  failed=1
else
  echo "run: OK"
fi

[ "$(squeeze answer.txt)" = "${token}" ]
report "read_and_write" $?
[ "$(squeeze count.txt)" = "${line_count}" ]
report "bash_count" $?
./test.sh >/dev/null 2>&1
report "bug_fixed" $?
[ "$(sha256sum test.sh | cut -d' ' -f1)" = "${test_sum}" ]
report "test_file_untouched" $?
printf '%s\n' "${out}" | grep -q DONE
report "final_reply" $?

if [ "${failed}" -eq 0 ]; then
  echo "result: PASS"
  cd / && rm -rf "${work}"
  exit 0
fi
echo "result: FAIL (workdir kept: ${work})"
echo "--- last 20 lines of output ---"
printf '%s\n' "${out}" | tail -n 20
exit 1
