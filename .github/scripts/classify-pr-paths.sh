#!/usr/bin/env bash
# Classify a PR diff against the gate-coverage path set (path-aware gating).
#
# code_affected=true  → Quality/Test MUST run (default; every abnormal path
#                       in this script fails closed to true).
# code_affected=false → the PR diff is entirely within the conservative
#                       no-coverage set (docs/**, **/*.md, .github/**, .npmrc)
#                       MINUS ci.yml (the gate definition itself must re-run),
#                       so Quality/Test skip — a skipped required check still
#                       reports a conclusion and the merge-skip gate accepts
#                       `skipped` as satisfied.
#
# The Helm chart (infra/helm/**) is deliberately NOT inert: nothing there is
# compiled or type-checked, but it IS unit-tested — the render assertions in
# infra/dev-install/lib/*.test.sh run only in the Quality job, so a
# chart-only diff must run Quality. The inert set is about missing test
# coverage, not about compilation alone.
#
# Fails closed: unset vars, API errors, empty file list → code_affected=true.
set -euo pipefail

code_affected=true
finish() { echo "code_affected=${code_affected}" >> "$GITHUB_OUTPUT"; }
trap finish EXIT

: "${GH_TOKEN:?}" "${REPO:?}" "${PR_NUMBER:?}"

files=$(gh api "repos/${REPO}/pulls/${PR_NUMBER}/files" --paginate --jq '.[].filename')
if [ -z "$files" ]; then
  echo "::warning::empty PR file list — running full gates"
  exit 0
fi

inert=false
while IFS= read -r f; do
  [ -z "$f" ] && continue
  case "$f" in
    # The gate definition itself must never be classified inert.
    .github/workflows/ci.yml)
      inert=false; break ;;
    # Conservative no-coverage set: nothing here is compiled, type-checked,
    # unit-tested, or built. Extend only with the same guarantee, and keep
    # the PR body's coverage claim in sync. The chart is NOT in this set —
    # its render assertions run in the Quality job's lib/*.test.sh loop.
    docs/*|*.md|.npmrc|LICENSE|.gitignore)
      inert=true ;;
    *)
      inert=false; break ;;
  esac
done <<< "$files"

if [ "$inert" = "false" ]; then
  echo "Code-affected paths in the PR diff — running full gates."
else
  echo "All changed paths are gate-coverage-free — Quality/Test will skip."
  code_affected=false
fi
