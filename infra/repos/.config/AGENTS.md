# Central worker instructions (console-owned)

Shared instruction file for every sandbox that mounts the repos PVC.
Seeded once by the console's repos-PVC setup; wired into each cloned
repo at clone time as a symlink behind a never-clobber guard — a repo's
own AGENTS.md always wins and is never overwritten.

## Ground rules

- Other directories under /sandbox/repos belong to other sessions:
  read them, don't write to them. (M2 adds the per-sandbox filesystem
  policy that enforces this.)
- Per-harness state (history, sessions) lives under
  `/sandbox/repos/.state/<harness>/` (ccbox layout).
- Credentials are injected by the sandbox runtime for approved
  endpoints only. Do not look for, print, or copy them.
