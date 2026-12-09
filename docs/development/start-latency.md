# Start latency — the console's one comparable metric (#585)

The console emits one structured, content-free log line per agent start/wake
when the start completes, plus a small aggregator that prints p50/p90 per
harness. The M37 gate's warm numbers (start→running p50 **6.57 s**,
start→channel **5.93 s**, [`m37-gate.md`](m37-gate.md)) were assembled
externally; this page replaces that method.

## The line

```text
"agent start timing" { agentId, harness, trigger, outcome, intentAt,
                       intentToStartMs?, startToRunningMs?, runningToChannelMs?,
                       requestToRunningMs?, requestToChannelMs? }
```

Invariant 9: ids, closed enums and numbers only — never a message, a tool
output, a file name, gateway text or an error string.

| Field | Meaning |
| --- | --- |
| `trigger` | `manual` (the Start route), `wake` (a message wake), `reconcile` (a start no request wrote — timed from the claim) |
| `outcome` | `channel` (a chat sandbox's session channel opened), `running` (a terminal-only sandbox observed running), `failed` (the lifecycle attempt bound), `unavailable` (the channel attempt bound) |
| `intentAt` | the intent stamp; the key that groups one start's lines |
| `intentToStartMs` | intent → the gateway accept (create or `StartSandbox`) |
| `startToRunningMs` | accept → the reconciler's observed `running` |
| `runningToChannelMs` | running → the session channel hello (chat only) |
| `requestToRunningMs` / `requestToChannelMs` | intent → running / intent → channel |

A start emits **one** terminal line: the channel hello for a chat sandbox
(the pod that terminates the hello reads `agent_runtime`), the observed
running transition for a terminal-only one, or the attempt bound. A
reconnecting chat sandbox may emit further `channel` lines with the same
`intentAt`; the aggregator keeps the first.

## Where the stamps live

Migration `047-agent-start-timing.sql` adds three nullable columns to
`agent_runtime`: `start_intent_at`, `start_intent_trigger` (closed `CHECK`)
and `start_accepted_at`. They are written by the intent paths
(`stampStartIntent`), the accepted create (`setComposition`) and the accepted
`StartSandbox` RPC (`markStartAccepted`); the completion reads
`running_since` (migration 031). The columns are telemetry only — no
lifecycle decision reads them — and are additive/inert on rollback.

## Capture and aggregate

```bash
kubectl -n aj-dev logs deploy/agents-jukebox-console --since=2h \
  | node scripts/start-latency.mjs
```

The aggregator (nearest-rank percentiles) prints one row per harness:
`samples, intent→start, start→running, running→channel` medians and
`p50`/`p90` of `requestToChannelMs` (chat) or `requestToRunningMs`
(terminal-only). `--input <file>` reads a saved log; `--phase channel|running`
forces one completion kind. Its unit tests are
`node --test scripts/start-latency.test.mjs`.

## Limitations (documented, not guessed)

- **`running` is the reconciler's observation**, not `SandboxReady`: the 1 s
  tick and its leases bound the stamp (M37 measured 0–3 s of jitter under the
  pre-#507 3 s tick).
- **A reconciler-only start** (no route intent — e.g. after a console crash)
  has no intent time; the loop times it from its claim and says
  `trigger: reconcile`. That is the earliest moment the loop can know it.
- **The channel line is exact across pods** because it reads the row, not
  memory; a read failure logs one warning and is repaired by the next
  start's line.
- **TLS/network time is included** in each delta (the timestamps are the
  console's own clock).
