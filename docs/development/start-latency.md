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

A start emits **one** terminal line: the connected supervision tick for a
chat sandbox (it carries the registry's hello timestamp, so the phases are
the real ones), the observed running transition for a terminal-only one, or
the attempt bound. A reconnect after that line is not a new start (the
intent was cleared); a drop before the first line keeps the intent and still
emits once.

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
  has no intent time; the running line times it from the claim and says
  `trigger: reconcile`. A **chat** reconciler-only start emits no channel
  line today: the connected-tick line keys on a durable intent so a later
  reconnect cannot be mistaken for a start. #596 proposes the phase-NULL
  variant; the normal request path is unaffected.
- **A same-state Start on an already running agent is not stamped**
  (`stampStartIntent` skips `observed_state = 'running'`), so a later
  reconciler-only restart cannot inherit an old intent.
- **The channel line is the pod that observes the connection** (the same
  `channelState = 'connected'` projection the UI calls chat-ready), carrying
  the registry's hello stamp. With one console replica (ADR-016 D7) that is
  the pod that terminated the hello; a second replica would need a cross-pod
  connected signal (the existing #271 limitation), and today its claim would
  see the row's phase without the local socket and emit no line.
- **A same-tick start carries the start→running split; running→channel
  follows the recorded order** (#603). The connected-tick line takes
  `runningAt` from the `running_since` its own `finish` wrote (the same
  `UPDATE` that records `channel_state = 'connected'`, read back with
  `RETURNING`), so a start whose running observation and channel hello land
  in one tick reports `startToRunningMs` (tick-bounded, as above) and an
  exact `requestToChannelMs`. `runningToChannelMs` is omitted when either
  endpoint is missing (no recorded running stamp for this run) or when the
  recorded running stamp is later than the hello — `delta` refuses an
  incomplete or negative segment (`apps/backend/src/agents/start-timing.ts`,
  `ms >= 0`); a running stamp and hello in the same millisecond are a valid
  order and print `0`. The 2026-12-15 row below recorded the negative
  ordering: its sampler trace shows the split-less wakes staying `starting`
  until one finish wrote running and connected together, after the hello.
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

### The 2026-12-09 row (revision 48, console `dev-0a4f107`)

Two fresh agents (one per harness) were created, started once and stopped,
then woken five times each through `POST /api/agents/<id>/start` with a
stop between runs; the agents were deleted with their data after the row.
The aggregator ran on the filtered console log:

| harness | n | intent→start | start→running | running→channel | p50 request→channel | p90 |
|---|---|---|---|---|---|---|
| ocbox | 5 | 0.38 s | — | — | 12.24 s | 12.62 s |
| hmbox | 5 | 0.37 s | 9.40 s | 0.97 s | 11.16 s | 11.43 s |

`ocbox`'s split is absent because its hello (the channel open) arrived
before the loop's running observation, so the row's `running_since` was not
yet this run's at hello time; `requestToChannelMs` is still exact. The
fix for that ordering is the channel line now emitted at the connected
supervision tick (see above). Against the M37 gate the warm wake is ~2×
slower on the current node, and the hmbox split puts the cost in
start→running (sandbox bring-up), matching the parallel startup lane's
node-side finding (volume publish 1.3–7.7 s per wake); it is not
console-side. The cold-image row remains OWED (one warm node).

### The 2026-12-15 row (fresh dev cluster, console `dev-bda206e`)

Re-run on the replacement dev cluster (single node, OpenShell 0.1.11) to
close the #595 OWED split. One agent per harness, warm start, then five
wakes through `POST /api/agents/<id>/start` (the connected channel waited
for, then stopped); the image was checked in the running pod, not by tag:

| harness | n | intent→start | start→running | running→channel | p50 request→channel | p90 |
|---|---|---|---|---|---|---|
| ocbox | 6 | 0.28 s | 3.05 s (1/6) | 5.29 s (1/6) | 8.58 s | 11.31 s |
| hmbox | 5 | 0.31 s | — (0/5) | — (0/5) | 11.38 s | 31.91 s |

The ocbox `n=6` includes the warm-up start. Line placement and gating
are correct — exactly one `outcome: channel` line per start, the intent
cleared at emission, no repeat on later ticks, `requestToChannelMs` exact
in every sample. The **split is not reliable**: present only when the
reconciler had observed running on an earlier tick (the 1/6 sample:
2 954 + 305 + 5 287 ms). A 300 ms `agent_runtime` sampler showed the
split-less wakes stay `starting` until one finish writes running **and**
connected **and** `running_since` — the ordering #603 fixes. For the
22:00:41 wake the hello landed 7 051 ms after the intent (41.572 s +
7 051 ms = 48.62 s) while the finish stamped `running_since` at 48.97 s,
so the observation postdates the connect by ≈0.35 s. So #595
replaced "always missing" with a tick-alignment dependency; do not read
this row as clearing the split.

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
browser rows on revision 48 (2026-12-09) saw "Starting the agent…" 48–90 ms
after the gesture — well inside one follow interval — with the chat ready in
2.0–5.1 s; the sandbox bring-up dominates, and no poll-side delay is visible.
