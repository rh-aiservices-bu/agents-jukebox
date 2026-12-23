# session-bus

Coordination between parallel agent sessions on this checkout: a message bus, a dev-merge claim,
and a join banner. Plain files plus `flock`, no server.

- Rules and rationale: [`docs/development/parallel-sessions.md`](../../docs/development/parallel-sessions.md).
- Default state directory: `<main checkout>/.session-bus/` (gitignored), overridable with
  `BUS_DIR`. **Always the main checkout's** — a worktree has its own untracked `.session-bus/`, and
  a lock or bus log there is invisible to the other sessions.
- `bash bus.sh` with no arguments prints the command list.
- Self-check: `bash bus.test.sh` (throwaway `BUS_DIR`, no state left behind).

Typical session start:

```sh
bash /workspace/scripts/session-bus/bus.sh join m19b
bash /workspace/scripts/session-bus/bus.sh read m19b
# then, as a background job that the harness wakes you from when it exits:
bash /workspace/scripts/session-bus/bus.sh watch m19b
```
