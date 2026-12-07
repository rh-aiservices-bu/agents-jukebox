# scripts/orchestra — the coding orchestra's transport (#403)

The distributed mode of `implement-milestone`: GitHub is the bus, each
implementer seat runs one issue per fresh harness session, and the
coordination that used files on one workstation moves to issues, pull
requests and a Kubernetes Lease. The operating contract is
[`docs/development/coding-orchestra.md`](../../docs/development/coding-orchestra.md);
the rules are [`.omp/RULES.md`](../../.omp/RULES.md) § The coding orchestra.

[`worker-loop.sh`](worker-loop.sh) has three commands.

## `next` — run a seat's next issue

```sh
scripts/orchestra/worker-loop.sh next \
  --seat omp-1 \
  --config /path/to/seat-launch.yml \
  --branch milestone/m29-coding-orchestra
```

- Picks the oldest open issue labelled `worker/<seat>` and not
  `worker/in-progress`, claims it by adding `worker/in-progress`, and starts
  **one** fresh session: `omp -p --no-session --config <file>` with a fixed
  prompt naming the issue, the milestone branch and the issue's spec and
  Decision comments. The session follows the `implement` skill's
  Distributed mode, pushes its branch and opens the pull request.
- Repeats until no issue is left for the seat, then exits 0.
- `--config` is **required**: the launch profile owns which model serves the
  seat (item 29.6); the prompt never chooses one.
- `--dry-run` prints the next issue and prompt and changes nothing.
- `--repo owner/name` defaults to the checkout's `origin`.

A failed session exits non-zero and leaves the claim in place for a human.

## `lock` — the cluster lock for live rows

One development gateway means one live sandbox at a time. The lock is a
`coordination.k8s.io/v1` Lease named `agents-jukebox-orchestra-lock` in the
development namespace, with a holder and an expiry; **only the pilot takes
it** and it must be renewed while the pilot runs live rows.

```sh
scripts/orchestra/worker-loop.sh lock acquire --holder <pilot-id>
scripts/orchestra/worker-loop.sh lock renew   --holder <pilot-id>
scripts/orchestra/worker-loop.sh lock release --holder <pilot-id>
```

- `acquire` creates the Lease, renews it when the same holder already owns
  it, and takes it over only from an **expired** holder. A held lock refuses
  with the holder and the expiry, exit non-zero.
- `--namespace` defaults to `JUKEBOX_DEV_NAMESPACE` (`aj-dev`); the stable
  namespace is never taken through this script.
- `--seconds` is the lease duration (default 900).

## `wake` — one fresh pilot session per change

The pilot does not run continuously: it polls the milestone's GitHub state
(open pull requests against the branch and the branch's recent check runs)
and starts **one** `omp -p --config <file>` session when the state hash
changes. Its memory is the milestone tracking issue, so every wake starts
from a clean context.

```sh
scripts/orchestra/worker-loop.sh wake \
  --branch milestone/m29-coding-orchestra \
  --config /path/to/pilot-launch.yml \
  --tracking 1234 \
  --interval 120
```

- The state is the open pull requests against the branch, the branch's
  recent check runs, and — with `--tracking <issue>` — the last comment
  on the milestone's tracking issue.
- `--once` runs one poll (dry run and tests).
- `--state <file>` overrides the state file (default
  `${TMPDIR:-/tmp}/orchestra-wake-<branch>.state`).

## Tests

```sh
bash scripts/orchestra/worker-loop.test.sh
node --test .omp/hooks/pre/safety.test.mjs   # the pilot seat's hook exception
```

The test stubs `gh`, `omp` and `oc` on `PATH`; it needs no network, cluster
or harness.
