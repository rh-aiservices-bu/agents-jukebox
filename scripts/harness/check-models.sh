#!/usr/bin/env bash
# Preflight: one real request to every model the active profile references.
# `omp models` proves a model is listed, not that it answers; this does.
#
#   bash scripts/harness/check-models.sh [config.yml] [selector...]
#
# With no selector, every <provider>/<model> the config names is checked
# (roles, enabled models, per-agent overrides, fallback chains), thinking
# suffixes and comments dropped. Prints `<selector>: OK` or
# `<selector>: FAIL (<reason>)`; exits 1 if any model failed.
# Environment: OMP_BIN (default omp), CHECK_TIMEOUT seconds (default 120).
set -uo pipefail

omp="${OMP_BIN:-omp}"
config="${1:-${HOME}/.omp/agent/config.yml}"
limit="${CHECK_TIMEOUT:-120}"
[ "$#" -gt 0 ] && shift

if [ ! -f "${config}" ]; then
  echo "check-models: config not found: ${config}" >&2
  exit 2
fi

# A selector is <provider>/<model id>. The look-behind keeps filesystem paths
# out (/a/b, ~/a/b, ./a/b); wildcard keys such as "provider/*" do not match.
selectors_in() {
  sed 's/[[:space:]]#.*$//; s/^#.*$//' "$1" |
    perl -ne 'print "$1\n" while m{(?<![\w/.~-])([A-Za-z0-9_.-]+/[A-Za-z0-9_./@-]+)(?![\w/*-])}g' |
    sort -u
}

if [ "$#" -gt 0 ]; then
  models="$(printf '%s\n' "$@")"
else
  models="$(selectors_in "${config}")"
fi
if [ -z "${models}" ]; then
  echo "check-models: no model selector found in ${config}" >&2
  exit 2
fi

failed=0
# The list is read on descriptor 3 and omp gets /dev/null: a harness that
# reads stdin would otherwise swallow the rest of the list.
while IFS= read -r model <&3; do
  out="$(timeout "${limit}" "${omp}" -p "Reply with OK" --model "${model}" \
    --config "${config}" </dev/null 2>&1)"
  rc=$?
  if [ "${rc}" -eq 0 ]; then
    echo "${model}: OK"
  elif [ "${rc}" -eq 124 ]; then
    echo "${model}: FAIL (timeout after ${limit}s)"
    failed=1
  else
    reason="$(printf '%s\n' "${out}" |
      grep -iE 'error|not found|denied|unauthorized|forbidden|limit|quota' | tail -n 1)"
    echo "${model}: FAIL (exit ${rc}${reason:+; ${reason}})"
    failed=1
  fi
done 3<<<"${models}"

exit "${failed}"
