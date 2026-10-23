# S14 — Session continuity across Stop/Start on 0.1.5 (spike S-B)

Status: done (2026-10-22, #69) · verdict: **no continuity — Stop deletes
the pod**; only the repos PVC survives, so #69's criterion became "Start
gives a fresh harness session on attach" and continuity moved to the
agent volume (8.3) · gates: M6 item 6.2 (#69), M8 item 8.3

Referred to as "spike S-B" in M6 issues and commits.

## Question

On gateway 0.1.5, does a sandbox's tmux session, and the harness
running in it, survive a Stop followed by a Start?

## Method

One qcbox sandbox created through the console's launch path on the dev
cluster: start the tmux session, write a marker to `/tmp`, Stop through
the facade, watch the Sandbox CR and the pod, Start, then check tmux,
`/tmp` and `/sandbox/repos`.

## Success criteria

The tmux session (or at least the harness state) is still there after
Start.

## Findings

- **Stop deletes the pod.** The Sandbox CR reports
  `PodTerminated` / `SandboxSuspended`; Start creates a new pod in about
  4 s.
- The tmux server, the session and `/tmp` are gone after Start. Only
  `/sandbox/repos` (the PVC) persists.

## Design impact

- #69's acceptance criterion became "Start gives a fresh harness
  session on attach": the next attach after Start re-bootstraps tmux and
  the harness (ADR-004 as amended).
- Session and harness-state continuity wait for the per-agent volume
  (ADR-010, plan item 8.3).
- Recorded in [`lessons.md`](../lessons.md) ("Stop deletes the pod").
