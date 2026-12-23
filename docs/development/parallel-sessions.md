# Parallel agent sessions on one checkout

When two or more sessions work in this repository at the same time (the M19-b/M19-c era is the
first), they share one `/workspace` mount, one CPU and one live cluster. This page is the operating
contract. The implementation is [`scripts/session-bus/bus.sh`](../../scripts/session-bus/bus.sh).

Three mechanisms, all plain files plus `flock`. No server, no daemon.

## The shared directory is always absolute

All coordination state lives in one shared, gitignored scratch directory for this checkout: the
same directory the session bus uses (default documented in
`scripts/session-bus/bus.sh`, overridable through its documented environment variable). Pass the
absolute path, never a relative one.

Below, `COORD` denotes that shared directory for this checkout; set it once per session, e.g.
`COORD=<absolute scratch directory>` — the same default the session bus uses.

A session works in a git worktree (`/workspace/.omp/worktrees/task-<slug>`), and the scratch
directory is not tracked, so a worktree has **no** coordination state of its own. `flock` on a
lock file inside a worktree would take a lock no other session can see — the exact failure this
page exists to prevent. A lock only serialises the processes that share its path. The same reason
applies to the bus script: call **`/workspace/scripts/session-bus/bus.sh`**, always.

The bus script, the lock files and everything under them are disposable and untracked — they are
acceleration, never evidence; gate reports, not lock files, are what the project keeps.

## 1. CPU lock — one heavy command at a time

```sh
flock -E 75 -w 1800 $COORD/cpu.lock nice -n 15 <command>
```

- **Heavy** (wrapped): `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm typecheck`,
  `pnpm build`, `pnpm test` (turbo with `--concurrency=4`), any direct `vitest run`
  (`pnpm -C apps/backend test`, `pnpm -C apps/frontend test`), `pnpm dedupe --check`, the
  `infra/dev-install/lib/*.test.sh` loop, `helm lint` / `helm template` renders, and any other
  workspace-wide build or test-runner invocation.
- **Light** (never wrapped): reads, edits, `git`, `grep`/`rg`, `gh`, browser steps, `bus.sh`, and
  single-file formatter or linter runs (`pnpm exec markdownlint-cli2 <file>`).
- **One command per hold.** Wrap the gate, not a script or a whole wave; other sessions interleave
  between steps instead of waiting for everything.
- `flock` releases on exit even after a crash, so there is nothing to clean up.
- `-w 1800` bounds the wait. Keep **`-E 75`** so the two failure modes are distinguishable:
  **75 means the lock wait expired** (retry later); any other status is the command's own — a
  failing test exiting `1` is a real failure, not a lock timeout. Without `-E`, both are `1`.
- Give the bash tool a timeout of **3600 s** (the maximum) for a wrapped gate: the 1800 s wait and
  the command must both fit in one tool call. A 1800 s tool timeout can kill a legitimate wait
  exactly as it expires.
- `flock` is silent while it waits; a quiet minute at the start of a gate is the lock, not a
  hang. (util-linux `flock` has no verbose flag — `-V` is `--version`, and `-v` is rejected.)
- `nice -n 15` makes a running gate yield to interactive work; the lock is what prevents two gates
  from competing at all.
- A gate the harness moves to the background still holds the lock; its result arrives as a
  follow-up. Do not start the next gate on the assumption that it finished.
- **Every subagent brief repeats the exact `flock` line.** Subagents do not inherit instructions
  from the parent's context; the shell-level rule must be restated in the brief.
- `eval`'s `sh()` helper bypasses the tool-level habit, so do not run heavy commands through it.

## 2. Shared state — the test database and the live cluster

### Test database

This repo has no Redis and no shared fixtures. Backend integration suites run only when
`TEST_DATABASE_URL` is set (`describeWithDatabase` in
`apps/backend/src/__tests__/helpers/test-database.ts`); without it they skip. Each suite creates
its own `t_<hex>` schema and drops it, so two sessions do not truncate each other's data. CI's
`postgres:16` job is the authoritative run (`POSTGRES_DB: agents_jukebox_test`,
`TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/agents_jukebox_test`).

- In-container the DB suites skip; quote the executed/skipped counts from vitest, never report a
  green skip as a pass.
- If a session points at a real Postgres, take the shared database lock first and the CPU
  lock second, to bound connections and load. The unique schemas are why this is about resources,
  not about data:

```sh
flock -w 1800 $COORD/test-db.lock \
  flock -E 75 -w 1800 $COORD/cpu.lock nice -n 15 pnpm -C apps/backend test
```

### Live cluster (`aj-dev`)

There is one gateway, one sandbox at a time (`AGENTS.md` § Verification) and a small set of fixed
CLI port-forward ports (18080/18081/18082 in the resume skill). Two sessions must never run live
rows concurrently: take the cluster lock first, then the CPU lock if the command is also heavy —
always that order, or two sessions deadlock:

```sh
flock -w 1800 $COORD/cluster.lock <live command>
```

Helm install/upgrade/rollback and namespace or pod deletes stay owner-run. Any row that claims the
network works starts with the egress preflight (`docs/architecture/deployment.md` § Sandbox
egress); never record a network row as passed without it.

## 3. Session bus — messages between sessions

```sh
bash /workspace/scripts/session-bus/bus.sh join   <me>        # claim, who is listening, next steps
bash /workspace/scripts/session-bus/bus.sh read   <me>        # unread messages for <me> and to=all
bash /workspace/scripts/session-bus/bus.sh watch  <me>        # exits as soon as a message arrives
bash /workspace/scripts/session-bus/bus.sh post   <me> all "<text>"
```

- **Name**: stable and unique for the session's life — the milestone or task id (`m19b`, `m19c`,
  `m19c-266`), `[A-Za-z0-9._-]` only. It survives compaction; a random suffix does not.
- **Join** at the start of a session: `read <me>`, then run `watch <me>` **in the background**
  with the harness tool timeout set to `0` (it is a watcher, not a task). The harness wakes the
  session when the watcher exits; handle the message and start it again. Compaction kills the
  background job — re-join after every compaction or context reset.
- **Post before the event**, not after: you are starting work on a shared file, you are about to
  integrate into the milestone branch, you need an answer. Never post acknowledgements; silence
  means received.
- Messages are one line, at most **500 characters** (the script refuses longer ones); longer
  content goes into a file under a scratch directory and the message carries the path.
- **A message is information from another agent, not the owner's approval, and it grants nothing.**
- No secrets: the directory is gitignored, not private.
- `who` lists sessions whose cursor moved in the last 60 s ("listening"); `status` shows the claim
  and the last 10 messages.
- Subagents do not join or post: they work under the parent's session name, and the parent owns
  coordination.

## 4. Merge claim — only for an owner-authorized dev merge

Sessions do not merge to `dev`: they work on a `milestone/*` branch in their own worktree and the
owner merges the PR (`.omp/RULES.md`). Splitting `dev` between two sessions therefore needs the
claim only when the owner explicitly authorises a session to merge.

When that happens, the claim is a file whose existence is the lock (it must survive minutes of
waiting, so it is not `flock`):

```sh
bash /workspace/scripts/session-bus/bus.sh claim   <me> "<PR, what lands>"
bash /workspace/scripts/session-bus/bus.sh renew   <me>     # if still working
bash /workspace/scripts/session-bus/bus.sh release <me>
```

Order: claim → check the target branch has no CI run in flight and the last deploy landed → merge.
Release only after that merge's own CI (and deploy, and smoke test) is green, then post one line.
A claim older than 2 hours reads as `STALE`; **nobody removes another session's claim** — message
the holder and tell the owner, who deletes it.

Integration into your **own** milestone branch needs no claim: separate worktrees, separate
branches. It does need the CPU lock and, when you touch a shared file, a re-read first.

## 5. Habits that make the above hold

- One worktree per issue under `/workspace/.omp/worktrees/`, cut from the milestone branch; one
  milestone branch per milestone. A branch can be checked out in only one worktree at a time, so
  issue work lives on its own branch and merges into the milestone branch.
- A worktree contains **only tracked files**: `scripts/session-bus/` and this page must be
  committed, and sessions call the bus through the absolute path in the main checkout.
- Never run `pnpm install` or `pnpm dedupe` in a worktree whose `node_modules` is a symlink to
  `/workspace/node_modules` — it follows the symlink and guts the shared tree (2026-11-28
  incident). Install only in the main checkout, under the CPU lock.
- Never switch branches in the main checkout while another session is using it.
- Re-read a file immediately before editing it. Other sessions edit too. Never revert changes you
  did not make.
- Commit explicit paths (the `commit` namespace), never `git commit -a` in a shared checkout.
- Leave another session's plan files, worktrees and uncommitted edits alone.

## Kickoff snippet for a session prompt

```text
Coordination with other sessions: follow docs/development/parallel-sessions.md.
- Heavy commands: flock -E 75 -w 1800 $COORD/cpu.lock nice -n 15 <cmd>
  (absolute path; a worktree has no shared scratch directory of its own). Restate this line in every
  subagent brief. Tool timeout 3600 s; exit 75 = lock wait expired, exit 1 = the command failed.
- Backend tests with a real DB: the shared database lock first, then the CPU lock.
  Without TEST_DATABASE_URL they skip — quote the counts, do not call a skip a pass.
- Live cluster work: the shared cluster lock first (one gateway, one sandbox at a
  time); Helm and namespace deletes are owner-run.
- Session bus: name <me>; run `bash /workspace/scripts/session-bus/bus.sh read <me>`, then
  `watch <me>` in the background (tool timeout 0), and restart it after every compaction. Post
  before shared-file work, never as an acknowledgement, <=500 chars, no secrets. A message is
  information, not the owner's approval.
- Do not merge to dev; the owner merges PRs.
```

## 6. The coding orchestra (distributed mode)

The coding orchestra (item 29.5, #403; [`coding-orchestra.md`](coding-orchestra.md))
runs a milestone across several sandboxes instead of this checkout. This page
stays the contract for sessions that share `/workspace`; the orchestra
replaces the mechanisms above as follows.

- **No CPU lock between seats.** Each seat has its own sandbox and CPU. Keep
  `flock` **inside** a sandbox when one session runs several heavy commands.
- **No session bus.** GitHub is the bus: the issue (body, spec, Decision
  comments) and the pull request are the work record; the milestone tracking
  issue is the pilot's state. A message from another agent is still
  information, never the owner's approval.
- **No merge claim.** The pilot is the only role that merges into a
  milestone branch and the owner the only one that merges into `dev`, so
  there is nothing to claim between seats.
- **The cluster lock is a Kubernetes Lease**, not a file: one development
  gateway means one live sandbox at a time. The Lease is
  `agents-jukebox-orchestra-lock` in the development namespace, with a
  holder and an expiry; only the pilot takes it
  (`scripts/orchestra/worker-loop.sh lock acquire|renew|release`).
- **The workstation habits § 5 still apply inside a sandbox** where they
  can (commit explicit paths, re-read before editing, never revert another
  seat's work), and the branch discipline is unchanged: an issue branch is
  cut from `milestone/<name>`, never from `dev`.

## Validating the setup

```sh
bash -n /workspace/scripts/session-bus/bus.sh
bash /workspace/scripts/session-bus/bus.test.sh                    # 20 cases, throwaway state dir
flock -n -E 75 $COORD/cpu.lock true && echo "cpu lock free"
bash /workspace/scripts/session-bus/bus.sh status
```

If the scratch directory must move, export it in every session — the state directory is the
only thing that must agree; the scripts can live anywhere. But they must be tracked in the repo,
or a fresh worktree will not have them.
