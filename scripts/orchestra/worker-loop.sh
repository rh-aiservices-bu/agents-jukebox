#!/usr/bin/env bash
# scripts/orchestra/worker-loop.sh — the coding orchestra's transport (#403,
# M29 29.5).
#
# GitHub is the bus: an implementer seat's work is its labelled issue and its
# pull request; the pilot's state is the milestone tracking issue. This script
# carries the three machine-side pieces of that model:
#
#   next   take the seat's oldest labelled issue, claim it, run one fresh
#          harness session (`omp -p`) for it, repeat until none remain;
#   lock   hold the cluster lock for live rows — a Kubernetes Lease in the
#          development namespace, held and released only by the pilot;
#   wake   poll the milestone branch's GitHub state and start one fresh pilot
#          session when something changed (the pilot never runs continuously).
#
# It never merges, closes, approves or pushes: the seat sessions do their own
# push and pull request under `.omp/RULES.md` § The coding orchestra. Offline
# tests: scripts/orchestra/worker-loop.test.sh.
set -uo pipefail

readonly LEASE_NAME="agents-jukebox-orchestra-lock"
readonly DEFAULT_LEASE_SECONDS=900

log() { printf 'worker-loop: %s\n' "$*" >&2; }
die() {
  log "$*"
  exit 1
}

usage() {
  cat <<'EOF'
usage: worker-loop.sh <command> [options]

  next   run the seat's next labelled issue in a fresh harness session
         --seat <omp-1|omp-2|omp-3|strong>  required
         --config <file>                    required: the seat's launch overlay (#404)
         --branch <milestone/name>          required: the integration branch
         --repo <owner/name>                default: derived from `git remote get-url origin`
         --dry-run                          print the next issue and prompt, change nothing
  lock   hold the cluster lock for live rows (a Lease in the development namespace)
         acquire|renew|release --holder <id> [--namespace <ns>] [--seconds <n>]
  wake   poll the milestone state and start one fresh pilot session per change
         --branch <milestone/name>          required
         --config <file>                    required: the pilot seat's launch overlay
         --repo <owner/name>                default: derived from origin
         --interval <seconds>               default: 120 (only with --once absent)
         --once                             one poll, for a dry run or a test
         --state <file>                     default: ${TMPDIR:-/tmp}/orchestra-wake-<branch>.state

The seat's model never comes from the prompt: `next` and `wake` always pass
`omp --config <file>` (the launch profile owns which model serves a seat).
EOF
}

repo_from_origin() {
  git remote get-url origin 2>/dev/null | sed -E 's#^.*[:/]([^/]+/[^/]+?)(\.git)?$#\1#'
}

require_arg() {
  [ -n "${2:-}" ] || die "$1 is required"
}

issue_prompt() {
  local issue="$1" seat="$2" branch="$3" repo="$4"
  cat <<EOF
Issue #${issue} in ${repo}. You are implementer seat ${seat} of the coding orchestra.

Read the issue and every comment: the latest Spec comment is the construction contract and the dated Decision comments are authoritative. Then follow the \`implement\` skill's Distributed mode: work in this checkout on a branch cut from ${branch}, run the pipeline the issue's pipeline/* label names, push the branch and open a pull request against ${branch} (the orchestra rules allow both without asking). Post the status as a comment on the issue. Do not merge, do not close the issue, do not touch another issue's branch. One issue, then stop.
EOF
}

pilot_prompt() {
  local branch="$1" repo="$2"
  cat <<EOF
You are the pilot seat of the coding orchestra for ${repo}, milestone branch ${branch}.

Read docs/development/coding-orchestra.md and the distributed mode of .omp/skills/implement-milestone/SKILL.md. Your state is the milestone's tracking issue: post there, never write files on the milestone branch. Review the open pull requests against ${branch} with fresh reviewer sub-agents, merge the ones whose reviews and gates pass (squash, one commit per issue), and send a pull request back to its author only for a real conflict or a failed gate. Never merge into dev, never uninstall Helm, never touch the stable namespace.
EOF
}

cmd_next() {
  local seat="" config="" branch="" repo="" dry_run=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --seat) seat="$2"; shift 2 ;;
      --config) config="$2"; shift 2 ;;
      --branch) branch="$2"; shift 2 ;;
      --repo) repo="$2"; shift 2 ;;
      --dry-run) dry_run=1; shift ;;
      *) die "unknown option: $1" ;;
    esac
  done
  require_arg --seat "$seat"
  require_arg --config "$config"
  require_arg --branch "$branch"
  [ -r "$config" ] || die "seat config not readable: $config"
  [ -n "$repo" ] || repo="$(repo_from_origin)"
  require_arg --repo "$repo"

  local issue title prompt runs=0
  while :; do
    issue=$(gh issue list --repo "$repo" --state open --limit 100 \
      --search "label:worker/${seat} -label:worker/in-progress" \
      --json number,title --jq 'sort_by(.number) | .[0] // empty') ||
      die "gh issue list failed"
    if [ -z "$issue" ] || [ "$issue" = "null" ]; then
      log "no issue left for seat ${seat}"
      break
    fi
    local number
    number=$(printf '%s' "$issue" | jq -r '.number')
    title=$(printf '%s' "$issue" | jq -r '.title')
    prompt=$(issue_prompt "$number" "$seat" "$branch" "$repo")
    if [ "$dry_run" = 1 ]; then
      printf 'next: #%s %s\n--- prompt ---\n%s\n' "$number" "$title" "$prompt"
      return 0
    fi
    log "claiming #${number} ${title} for seat ${seat}"
    gh issue edit "$number" --repo "$repo" --add-label worker/in-progress >/dev/null ||
      die "could not claim #${number}"
    log "starting a fresh harness session for #${number}"
    if ! omp -p --no-session --config "$config" "$prompt"; then
      die "the implementer session for #${number} failed; the claim stays so a human can look"
    fi
    runs=$((runs + 1))
  done
  log "done: ${runs} issue(s) run"
}

lease_manifest() {
  local holder="$1" seconds="$2" now="$3"
  cat <<EOF
{"apiVersion":"coordination.k8s.io/v1","kind":"Lease",
 "metadata":{"name":"${LEASE_NAME}"},
 "spec":{"holderIdentity":"${holder}","leaseDurationSeconds":${seconds},
         "acquireTime":"${now}","renewTime":"${now}"}}
EOF
}

cmd_lock() {
  local action="${1:-}"
  shift || true
  local holder="" namespace="" seconds="$DEFAULT_LEASE_SECONDS"
  while [ $# -gt 0 ]; do
    case "$1" in
      --holder) holder="$2"; shift 2 ;;
      --namespace) namespace="$2"; shift 2 ;;
      --seconds) seconds="$2"; shift 2 ;;
      *) die "unknown option: $1" ;;
    esac
  done
  [ -n "$action" ] || die "lock needs acquire, renew or release"
  require_arg --holder "$holder"
  [ -n "$namespace" ] || namespace="${JUKEBOX_DEV_NAMESPACE:-aj-dev}"
  local now
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ)

  local existing
  existing=$(oc -n "$namespace" get lease "$LEASE_NAME" -o json 2>/dev/null) || existing=""
  case "$action" in
    acquire)
      if [ -z "$existing" ]; then
        lease_manifest "$holder" "$seconds" "$now" |
          oc -n "$namespace" create -f - >/dev/null ||
          die "could not create the lease in ${namespace}"
        log "acquired ${LEASE_NAME} in ${namespace} (fresh)"
        return 0
      fi
      local current renew_ts duration renew_epoch now_epoch
      current=$(printf '%s' "$existing" | jq -r '.spec.holderIdentity // ""')
      renew_ts=$(printf '%s' "$existing" | jq -r '.spec.renewTime // .spec.acquireTime // ""')
      duration=$(printf '%s' "$existing" | jq -r '.spec.leaseDurationSeconds // 0')
      if [ "$current" = "$holder" ]; then
        lease_manifest "$holder" "$seconds" "$now" |
          oc -n "$namespace" replace -f - >/dev/null || die "could not renew the lease"
        log "renewed ${LEASE_NAME} in ${namespace}"
        return 0
      fi
      if [ "$current" != "" ]; then
        # A held lease with an unreadable renewTime fails CLOSED: never take
        # over a lease whose expiry cannot be proven.
        renew_epoch=$(date -u -d "$renew_ts" +%s 2>/dev/null) ||
          die "the lease's renewTime ('$renew_ts') is unparseable; refusing to take it over"
        now_epoch=$(date -u -d "$now" +%s)
        if [ $((renew_epoch + duration)) -gt "$now_epoch" ]; then
          die "the cluster lock is held by ${current} until $((renew_epoch + duration)) (epoch)"
        fi
      fi
      lease_manifest "$holder" "$seconds" "$now" |
        oc -n "$namespace" replace -f - >/dev/null || die "could not take over the lease"
      log "acquired ${LEASE_NAME} in ${namespace} (expired lease taken over)"
      ;;
    renew)
      [ -n "$existing" ] || die "no lease to renew in ${namespace}"
      local current
      current=$(printf '%s' "$existing" | jq -r '.spec.holderIdentity // ""')
      [ "$current" = "$holder" ] || die "the lease is held by ${current}, not ${holder}"
      lease_manifest "$holder" "$seconds" "$now" |
        oc -n "$namespace" replace -f - >/dev/null || die "could not renew the lease"
      log "renewed ${LEASE_NAME} in ${namespace}"
      ;;
    release)
      [ -n "$existing" ] || {
        log "no lease to release in ${namespace}"
        return 0
      }
      local current
      current=$(printf '%s' "$existing" | jq -r '.spec.holderIdentity // ""')
      [ "$current" = "$holder" ] || die "the lease is held by ${current}, not ${holder}"
      lease_manifest "" "$seconds" "$now" |
        oc -n "$namespace" replace -f - >/dev/null || die "could not release the lease"
      log "released ${LEASE_NAME} in ${namespace}"
      ;;
    *) die "lock needs acquire, renew or release" ;;
  esac
}

milestone_state() {
  local repo="$1" branch="$2" tracking="${3:-}"
  {
    gh pr list --repo "$repo" --base "$branch" --state open --limit 50 \
      --json number,headRefOid,updatedAt --jq 'sort_by(.number) | tostring'
    gh api "repos/${repo}/actions/runs?branch=${branch}&per_page=5" \
      --jq '[.workflow_runs[] | {id,status,conclusion,head_sha}] | tostring'
    # The pilot's own state is the tracking issue: a new comment there is a
    # reason to wake (the 2026-12-03 polling decision).
    if [ -n "$tracking" ]; then
      gh issue view "$tracking" --repo "$repo" --json comments \
        --jq '.comments | last | .createdAt // ""'
    fi
  } 2>/dev/null
}

cmd_wake() {
  local branch="" config="" repo="" interval=120 once=0 state="" tracking=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --branch) branch="$2"; shift 2 ;;
      --config) config="$2"; shift 2 ;;
      --repo) repo="$2"; shift 2 ;;
      --interval) interval="$2"; shift 2 ;;
      --once) once=1; shift ;;
      --state) state="$2"; shift 2 ;;
      --tracking) tracking="$2"; shift 2 ;;
      *) die "unknown option: $1" ;;
    esac
  done
  require_arg --branch "$branch"
  require_arg --config "$config"
  [ -r "$config" ] || die "pilot config not readable: $config"
  [ -n "$repo" ] || repo="$(repo_from_origin)"
  require_arg --repo "$repo"
  [ -n "$state" ] || state="${TMPDIR:-/tmp}/orchestra-wake-$(printf '%s' "$branch" | tr '/' '-').state"

  local hash previous prompt
  prompt=$(pilot_prompt "$branch" "$repo")
  while :; do
    hash=$(milestone_state "$repo" "$branch" "$tracking" | sha256sum | cut -d' ' -f1)
    previous=$(cat "$state" 2>/dev/null || true)
    if [ -z "$previous" ] || [ "$hash" != "$previous" ]; then
      log "milestone state changed; starting one fresh pilot session"
      omp -p --no-session --config "$config" "$prompt" ||
        log "the pilot session failed; the next poll retries on the next change"
      printf '%s\n' "$hash" >"$state"
    fi
    [ "$once" = 1 ] && return 0
    sleep "$interval"
  done
}

main() {
  local command="${1:-}"
  [ $# -gt 0 ] && shift
  case "$command" in
    next) cmd_next "$@" ;;
    lock) cmd_lock "$@" ;;
    wake) cmd_wake "$@" ;;
    "" | -h | --help | help) usage ;;
    *) usage; die "unknown command: $command" ;;
  esac
}

main "$@"
