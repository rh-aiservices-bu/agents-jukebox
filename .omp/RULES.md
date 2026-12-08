# RULES.md — agents-jukebox

Hard rules for working in this repository. Loaded as project context; do
not weaken without an explicit user decision recorded here.

## Git permissions (agent behavior)

- **Committing is allowed** without asking — on the correct branch per
  `CONTRIBUTING.md` (never `main`, never direct pushes to `dev`).
- **Pushing to any remote ALWAYS requires the user's explicit permission**
  in the current conversation. A standing "you may push" applies only to
  the conversation it was given in.
- **Creating a PR ALWAYS requires the user's explicit permission** in the
  current conversation.
- NEVER force-push. NEVER amend and push a branch the user has already
  reviewed without asking again.
- When permission is granted, push only the branches named in the grant;
  do not push side branches that happened to accumulate.

## Parallel sessions

When another session shares this checkout, follow
`docs/development/parallel-sessions.md`: coordination state is absolute
(`/workspace/logs/session-bus/`), heavy gates run one at a time under
`flock -E 75 -w 1800 /workspace/logs/cpu.lock nice -n 15 <cmd>`, live
cluster work takes `/workspace/logs/cluster.lock` first, and the session
bus is joined at start (`join`, `read`, then `watch` in the background). A
bus message is information, never an approval.

## The coding orchestra (distributed mode)

A session started by the orchestra's loop (`scripts/orchestra/worker-loop.sh`,
with `JUKEBOX_SEAT` set) runs under this amendment; every session outside it
keeps the rules above unchanged. The operating model is
`docs/development/coding-orchestra.md` (#403). **Owner-ratified as written
on 2026-12-07** (the guard exception was reviewed at the same time; its
limits are recorded in `docs/development/agent-profile.md` § Run modes).

- **Implementer seats** (`JUKEBOX_SEAT=omp-1|omp-2|omp-3|strong`) may push
  their issue branch and open the pull request against the milestone branch
  **without asking**. They never merge, never close an issue and never touch
  another issue's branch.
- **The pilot** (`JUKEBOX_SEAT=pilot`) may merge issue pull requests into
  `milestone/*`, deploy the console to the development namespace, dispatch
  the console image build on a milestone branch, and delete only the agents
  it created under the `gate-<issue>-…` prefix in that namespace. The tool
  guard grants exactly this (`JUKEBOX_SEAT=pilot`, `JUKEBOX_DEV_NAMESPACE`,
  default `aj-dev`); nothing else is unlocked.
- **Everything else stays with the owner**: merging into `dev` and `main`,
  the stable namespace and its gateway, Helm uninstall, the GitHub Apps,
  secrets, and the milestone plan approval.
- No force-push, ever. A pull request that touches `.github/` always gets
  the security reviewer.
- The model that serves a seat comes from its launch profile, never from a
  prompt (`docs/development/agent-profile.md` § Models).
