#!/usr/bin/env bash
# Guard for the profile-agnostic rule (AGENTS.md § Instructions,
# docs/development/agent-profile.md § Models): the agent-facing files name role
# aliases only, and the three custody tiers stay on different aliases.
# No dependencies, no network:
#   bash scripts/harness/profile-agnostic.test.sh
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="${HARNESS_ROOT:-$(cd "${here}/../.." && pwd)}"

pass=0
fail=0
ok() { pass=$((pass + 1)); printf '  ok   %s\n' "$1"; }
no() { fail=$((fail + 1)); printf '  FAIL %s\n' "$1"; }

# The files a fresh agent reads as instructions. Plans, spikes, lessons and
# product code are history or product behaviour, and are not scanned.
agent_facing() {
  printf '%s\n' \
    "${root}/.omp/config.yml" \
    "${root}/.omp/RULES.md" \
    "${root}/AGENTS.md" \
    "${root}/docs/development/agent-profile.md"
  find "${root}/.omp/agents" "${root}/.omp/skills" -type f -name '*.md' | sort
  find "${root}/apps" -mindepth 2 -maxdepth 2 -type f -name 'AGENTS.md' | sort
}

# none <description> <extended regex> <grep flags> <file>...
none() {
  local description="$1" pattern="$2" flags="$3" hits
  shift 3
  hits="$(grep -nH -E ${flags} -- "${pattern}" "$@" 2>/dev/null | sed "s|^${root}/||" || true)"
  if [ -z "${hits}" ]; then
    ok "${description}"
  else
    no "${description}"
    printf '%s\n' "${hits}" | sed 's/^/         /'
  fi
}

# model_of <agent name>: the frontmatter `model:` value of .omp/agents/<name>.md
model_of() {
  awk '/^---[[:space:]]*$/ { fences++; next }
       fences == 1 && /^model:/ { print $2; exit }' "${root}/.omp/agents/$1.md"
}

echo "profile-agnostic.test.sh: root=${root}"

mapfile -t files < <(agent_facing)

# --- .omp/config.yml carries no routing ---------------------------------------
none "config.yml sets no model routing key" \
  '^[[:space:]]*(modelRoles|enabledModels|modelProviderOrder|agentModelOverrides|fallbackChains|modelFallback|fallbackRevertPolicy)[[:space:]]*:' \
  '' "${root}/.omp/config.yml"

# --- no model, no provider selector ---------------------------------------------
# Model families this project has routed to. Extend the list when a new family
# arrives; the selector check below catches the rest by shape.
families='opus|sonnet|haiku|gpt-?[0-9]|gemini|deepseek|glm-?[0-9]|gemma|llama|qwen|mistral'
none "no model family is named in an agent-facing file" \
  "(^|[^[:alnum:]])(${families})([^[:alpha:]]|\$)" '-i' "${files[@]}"
none "no <provider>/<model>:<thinking level> selector in an agent-facing file" \
  '[[:alnum:]_.-]+/[[:alnum:]_./@-]+:(minimal|low|medium|high|xhigh|max)([^[:alnum:]]|$)' \
  '' "${files[@]}"

# --- agent definitions use role aliases, and the tiers stay apart -------------------
aliases=' default smol task plan slow '
writers='blueprint-implementer implementer'
reviewers='reviewer security-reviewer verifier'
judges='acceptance'

for file in "${root}"/.omp/agents/*.md; do
  name="$(basename "${file}" .md)"
  model="$(model_of "${name}")"
  case "${aliases}" in
    *" ${model} "*) ok "${name}: model '${model}' is a role alias" ;;
    *) no "${name}: model '${model}' is not one of:${aliases}" ;;
  esac
done

tier_aliases() { # tier_aliases <agent>...: the distinct aliases those agents use
  local name
  for name in "$@"; do model_of "${name}"; done | sort -u | tr '\n' ' '
}
# shellcheck disable=SC2086 # the lists are split on purpose
writer_aliases="$(tier_aliases ${writers})"
# shellcheck disable=SC2086
reviewer_aliases="$(tier_aliases ${reviewers})"
# shellcheck disable=SC2086
judge_aliases="$(tier_aliases ${judges})"

disjoint() { # disjoint <description> <aliases a> <aliases b>
  local alias shared=''
  for alias in $2; do
    case " $3 " in *" ${alias} "*) shared="${shared} ${alias}" ;; esac
  done
  if [ -z "${shared}" ]; then ok "$1"; else no "$1 (shared:${shared})"; fi
}
disjoint "writers and reviewers share no alias" "${writer_aliases}" "${reviewer_aliases}"
disjoint "writers and acceptance share no alias" "${writer_aliases}" "${judge_aliases}"
disjoint "reviewers and acceptance share no alias" "${reviewer_aliases}" "${judge_aliases}"

echo "profile-agnostic.test.sh: ${pass} passed, ${fail} failed"
[ "${fail}" -eq 0 ]
