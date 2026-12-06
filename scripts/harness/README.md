# harness

Checks for the coding harness that works on this repository. They name no
model: which model serves a role is the launch profile's business, outside
the repository
([`docs/development/agent-profile.md`](../../docs/development/agent-profile.md)
§ Models).

| Script | What it proves | Needs |
|---|---|---|
| `profile-agnostic.test.sh` | The agent-facing files name role aliases only, `.omp/config.yml` carries no routing, and writers, reviewers and acceptance use different aliases | nothing |
| `check-models.sh` | Every model the active profile references answers one real request | `omp`, credentials, network |
| `probe-agent.sh` | A model completes a four-step tool-use task, checked on disk | `omp`, credentials, network |

```sh
bash scripts/harness/profile-agnostic.test.sh
bash scripts/harness/check-models.sh                 # the profile at ~/.omp/agent/config.yml
bash scripts/harness/check-models.sh <config.yml>    # another profile
bash scripts/harness/probe-agent.sh                  # the default role
bash scripts/harness/probe-agent.sh --model slow     # one role alias
```

- `check-models.sh` prints `<selector>: OK` or `<selector>: FAIL (<reason>)`
  and exits 1 on any failure. It spends a few tokens on every model,
  paid ones included.
- `probe-agent.sh` switches tool approvals off for its one run and works
  in a throwaway directory under `${TMPDIR:-/tmp}`, kept only on failure.
  It is a smoke test: a pass says the model can call tools in a short
  loop, not that it holds a seat in the pipeline.
- A seat runs both before it starts work and stops on a failure; it
  never edits its configuration to get past one.
