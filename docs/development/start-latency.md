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
- **A same-state Start on an already running agent is not stamped**
  (`stampStartIntent` skips `observed_state = 'running'`), so a later
  reconciler-only restart cannot inherit an old intent. A reconnect whose
  intent was never cleared (chat) may add a `channel` line whose phase
  medians use the previous run's `running_since`; the aggregator's per-start
  dedupe already keeps the first line, and `requestToChannelMs` (the p50/p90
  sample) is unaffected.
- **The channel line is exact across pods** because it reads the row, not
  memory; a read failure logs one warning and is repaired by the next
  start's line.
- **TLS/network time is included** in each delta (the timestamps are the
  console's own clock).

## Live row (N=5 wakes per harness)

The row proves the line works on the deployed console and compares it with
the M37 gate:

1. Create one agent per harness (`ocbox`, `hmbox`), start it once so its
   image is warm, then stop it.
2. Wake each agent five times through the product's own path (the agent
   page Start or `POST /api/agents/<id>/start`), letting it reach
   `running`/channel-open and idle down between runs.
3. Capture the console log for the window and aggregate:
   `kubectl -n aj-dev logs deploy/agents-jukebox-console --since=2h | node scripts/start-latency.mjs`
4. Quote the table beside `m37-gate.md`'s start→running **6.57 s** and
   start→channel **5.93 s** (warm-node p50); state any regression honestly.
   The cold-image comparison stays OWED unless a genuinely image-less node
   exists — never fake it by deleting node images.

## Perceived latency — the transition fast follow (#586)

The agent store polls `GET /api/agents` every **500 ms**
(`packages/client-logic/src/agentStore.ts`, `POLL_INTERVAL_MS = 500`); that
interval is #361's sub-second freshness bound for every page and is unchanged.
(An earlier lane note said 250 ms — the code says 500.)

On top of that poll, an open agent page follows a transition at **250 ms**
(`packages/client-logic/src/useTransitionRefresh.ts`):

- active while the agent is `starting`, or its `channelState` is
  `connecting`/`disconnected`;
- one immediate refresh on activation, then one every `TRANSITION_POLL_MS`
  (250 ms); `refresh()` single-flights, so a slow request never overlaps;
- the timer is cleared on unmount and as soon as the agent is
  `running`/`connected` (or `off`/`error`), leaving only the 500 ms poll.

Both frontends use the same spelling (`isTransitionPhase`): the classic
`AgentPage` and the console-next `Workspace`. A pushed status stream
(a new cross-pod channel, an authenticated SSE route, fan-out on every
runtime write) was assessed as more than the lane's one-day gate and is
issue #589 with a design note.

The perceived delta: up to ~250 ms less poll wait while a start or a channel
connect is in flight, on top of the reconciler's ≤1 s observation. The live
browser measurement (start → chat-ready vs the channel line) is OWED until
the console image carrying #585/#586 is deployed.
