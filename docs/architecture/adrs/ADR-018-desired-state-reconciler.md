# ADR-018 — Declarative agent lifecycle: a desired-state column, a PostgreSQL-leased reconciler

Status: decided (2026-12-06, M26) · implements #372 · builds on ADR-009
(gateway request ids), ADR-011 (authorization) and ADR-015 (structured audit
lines) · spec: issue #372 (Spec 2026-12-03 + decisions + Audit 2026-12-06)

## Context

Lifecycle was imperative: the start/stop/recreate routes took the per-agent
in-process lock, called the gateway inside the request, and answered with the
gateway's outcome. That model has three costs the milestone must remove:

1. **One replica only.** `agents/agent-lock.ts` is a per-process mutex, so a
   second console replica could run the same agent operation twice (issue
   #271 lists it among the per-pod facts).
2. **Committed-but-failed changes.** A route that has already written state and
   then fails its live call leaves the two out of step until a retry.
3. **Nobody in flight.** Idle stop (#374) and wake-on-message (#375) need
   lifecycle to advance with no HTTP request at all.

The [target architecture](../target-architecture.md) § Lifecycle and the phase-5
plan (item 26.1) ask for a desired-state model: routes write what the user
wants and return; a reconciler observes the sandbox, runs one existing runtime
operation toward the intent, and records the outcome with backoff.

## Options

1. **Keep the imperative routes, add a background retry.** Rejected: the
   routes still wait for the gateway, so the request latency and the
   committed-then-failed window stay, and a retry loop without a durable claim
   would still double-act across replicas.
2. **Desired state + a reconciler with PostgreSQL leases (chosen).** The
   intent is a column (`agents.desired_state`), the observed state and the
   lease live in one `agent_runtime` row per started/intended agent, and the
   loops claim due rows with `FOR UPDATE SKIP LOCKED`. The routes answer from
   the durable projection and signal the loop.
3. **An advisory-lock leader election for the loop.** Rejected for this item:
   it serializes whole ticks, so one slow step (a delete, up to 80 s) would
   block every other agent; the per-row `SKIP LOCKED` claim keeps the loop's
   concurrency. A leader is still needed for other per-pod facts (#271) but
   not for lifecycle.
4. **The route waits ≤500 ms for the loop's first observation.** Rejected —
   see the 0 ms bound below.

## Decision

1. **State model.** `agents.desired_state text NOT NULL DEFAULT 'stopped'
   CHECK (desired_state IN ('running','stopped'))` is the user's intent; only
   routes (and later the idle-stop rule) write it, always through
   `setDesiredState(agentId, desired, actor)` — one statement that inserts a
   baseline `agent_runtime` row or resets the existing one's failure budget.
   `agent_runtime` holds one row per started/intended agent:
   `observed_state` (the coarse sandbox phase bucket — `off | starting |
   running | stopping | error`, the same five words as `AgentStatus`),
   `applied_generation`, the lease (`lease_holder`/`lease_expires_at`),
   `attempts`/`next_attempt_at`/`last_error`, and the reserved
   `channel_state`/`stop_reason` columns for #373/#374. No shared-type change:
   the projection still answers with the five shipped words.
2. **Observed state is the phase bucket.** One `getSandbox` read maps to
   `off`/`starting`/`running`/`stopping`/`error` (`observedStateOf`); the
   generation comparison (applied vs the agent's current generation) is the
   second axis. Storing a finer phase would duplicate the gateway's state
   machine; storing the projection would lose the ability to re-derive.
3. **One loop, leases in PostgreSQL.** Each console replica runs one loop.
   Every poll (1 s since #507, or immediately on a route's signal) claims up
   to 20 due rows with `FOR UPDATE SKIP LOCKED` + a time lease, runs one step
   per row in a 4-worker pool, and records the outcome only if the lease is
   still its own (holder-checked `finishClaim`). The TTL is derived at boot from
   the deployment's configured deadlines (`reconciler/lease.ts`) and covers
   the FULL supported step envelope without any renewal: the supported worst
   case is one chat-declared recreate, with its outcome write, and the sum
   prices EVERY awaited call on that path, not a margin:
   - both `deleteAndWait` legs — the delete admission
     (`AGENT_SANDBOX_DELETE_TIMEOUT_MS`) and the `waitDeleted` leg (the SDK
     takes whole seconds, so the ceil);
   - seven create-class deadlines (`GATEWAY_RPC_CREATE_TIMEOUT_MS` each: the
     two `createAgentSandbox` calls, the D5 stale-replay one included, with
     the facade's bump-once retry each; the profile update/import; and
     `createProvider`'s `already_exists` retry);
   - six read-class deadlines (`GATEWAY_RPC_TIMEOUT_MS` each: the two
     sandbox reads, the rotation's two provider deletes and the credential
     cleanup's two deletes), plus the paginated `listPlatformProfiles` at
     one per-page `GATEWAY_RPC_TIMEOUT_MS` deadline up to its 100-page cap;
   - the awaited shared-env ConfigMap GET (`KUBERNETES_TIMEOUT_MS`, a
     compiled 10 s WALL-CLOCK deadline over the whole call, not only the
     socket-inactivity timeout; a trickling response cannot outlive it);
   - nineteen awaited database statements — the 15 step statements (the
     fresh-agent and two config reads, the harness/shared-provider/ceiling/
     approved-rule/override/credential reads, the channel key read + upsert,
     the two #373 composition writes — the fail-closed pre-create marker and
     the accepted-composition record — and `markConfigApplied`; the ceiling
     read counted twice for its cold re-read race) plus `finishClaim`'s
     BEGIN/SELECT/UPDATE/COMMIT — each
     bounded by BOTH `DATABASE_STATEMENT_TIMEOUT_MS` (the server timer,
     which also bounds lock waits) and `DATABASE_QUERY_TIMEOUT_MS` (the
     independent client timer), and sixteen pool checkouts bounded by
     `DATABASE_CONNECT_TIMEOUT_MS`. These are the pool's EFFECTIVE timers:
     the loader drops a `statement_timeout`/`query_timeout` query parameter
     from `DATABASE_URL`, so pg's URI-over-options precedence cannot raise
     the deadlines the sum is priced from;
   - a fixed one-minute slack for the unpriced tail (SA-token/CA file reads,
     JSON parsing, crypto, event-loop dispatch).

   A configurable deadline added to this path must be added to
   `ReconcileStepBounds` and priced there. A bound the step does NOT await —
   `AGENT_LOCK_WAIT_TIMEOUT_MS`, since the reconciler takes no in-process
   lock — is deliberately absent. The loop's separate session-host
   supervision path awaits at most one sandbox read, one harness read, the
   fixed 5 s exec and the same finish write — all below this envelope; a
   supervision deadline that ever becomes configurable belongs in the same
   sum. The TTL is the next whole minute strictly
   above that sum (3 000 000 ms at the compiled fallback bounds: the delete
   loader maximum plus the compiled RPC and database defaults; it scales
   with any raised bound at boot, including the database timeouts the
   workload pool applies to the step's own queries). The guarantee: no
   second actor before the step's own deadlines, even if every heartbeat
   renewal fails. The heartbeat remains as a second line for pathological
   scheduling only — a stalled DB call or a long process pause — renewing
   every TTL/3 and discarding the step's outcome on the first failed renewal
   (holder lost or DB error): no finish write, the lease is left to expire
   for the next claim. No abort is threaded into the in-flight gateway
   calls: the facade exposes per-call deadlines only and the SDK's
   `waitDeleted` has no signal option, so the envelope, not cancellation, is
   what prevents an overlap. Renew is also the fencing check, run once before
   the observation and again immediately before a mutating step. An expired
   lease is claimable by any loop: a crashed worker strands an agent for at
   most one TTL (the derived envelope plus slack; longer when the operator
   raises a deadline bound). The claim parks `next_attempt_at` at
   the lease expiry (a crashed worker's row is due again there);
   `finishClaim` re-locks the row and re-reads the intent
   in one transaction: only an unchanged intent takes the step's
   attempts/`last_error`/next due time. The intent is the desired state, the
   generation, the attempt budget **and `intent_version`** (migration 028) —
   every intent upsert bumps the marker, which is what catches the
   same-state Start (desired already running, generation unchanged, attempts
   already 0) that the first three fields cannot see. A route write landing
   mid-step has already reset the budget and set the row due now — the
   finish keeps that reset. The observed state is
   recorded either way. The applied-generation marker names the generation
   the step actually ran at (a recreate's fresh, possibly newer generation)
   and is recorded monotonically even when the intent moved mid-step:
   recording it is what stops the next tick from deleting and recreating a
   replacement that was already applied; a newer intent still wins on the
   next comparison.
   One console replica still runs today (#271's config-lock, revocation and
   socket-cap facts are untouched); the leases are what make item 28.2's
   multi-replica lifecycle safe.
4. **Converged rows are re-observed.** The loop claims every due row, not
   only "desired ≠ observed" rows: a converged row is re-observed on a 5 s
   interval so an out-of-band sandbox death still surfaces with the list's
   freshness. The action decision stays "one step toward the desired state";
   nothing acts on a converged row.
5. **The routes answer 200 immediately; the fast-transition wait is 0 ms.**
   The answer is computed from durable state; waiting cannot improve accuracy
   and would couple HTTP latency to loop scheduling. The intent write signals
   the loop, so a stale no-op (a stop of an already-stopped sandbox) answers
   `stopping` for at most one tick and the UI's 500 ms poll picks it up. The
   rejected alternative (≤500 ms wait for the loop's first observation) is
   recorded here as the bound the owner left to the blueprint.
6. **Attempts and backoff.** 8 consecutive failed steps per agent: attempts
   1–7 back off exponentially 2 s, 4 s, 8 s, 16 s, 32 s, 64 s, 128 s; the
   8th failure sets `next_attempt_at = now + 1 h` and the projection is
   `error`. A successful observation/step resets the
   budget; a new intent resets it. `last_error` carries a code only —
   `AgentRuntimeErrorCode` | `agent_not_found` | `unexpected_error` — never
   gateway text (invariant 3). An observation failure (a gateway outage)
   consumes no attempt: the read retries in 10 s with the last observed
   state. This bounds the loop well inside the gateway's 1000 request ids per
   caller per 24 h admission ceiling (issue #145, ADR-009 amendment).
7. **Recreate = an atomic generation bump + intent, then a replace step.**
   The route commits `generation = generation + 1` and
   `desired_state = 'running'` in one transaction and inserts a baseline
   `applied_generation = generation - 1` when no row exists, so the step is a
   delete-then-create at the bumped generation. `agentRequestId` and the
   facade's create path are untouched: the step's create folds the fresh
   row's bumped generation — byte-identical to the pre-#372 request id. The
   route audits the committed intent; the step never audits.
8. **Delete stays synchronous and locked.** Inside the existing per-agent
   lock, after `runtime.remove` succeeds, the route clears the agent's
   `agent_runtime` row (`DELETE … RETURNING` gives the prior state) so the
   loop stops touching the agent; if a later delete step fails, a `finally`
   restores it (observed `off`, the failure budget kept, due now). Delete
   writes no desired state.
9. **Configuration writes keep the in-process lock.** Only lifecycle moved.
   The lock still covers DELETE, the config PUT, the credential create and
   the approval key space (`agent-lock.ts`).
10. **The upgrade seed runs until its durable marker.** No SQL can know a
    sandbox phase, so every tick until `reconciler_state.seed_completed_at`
    is set reads one `statusMap` sweep and inserts a baseline row
    (`observed = desired = the current phase`, `applied_generation =
    generation`) for every agent that still lacks one — one atomic
    `INSERT … SELECT … WHERE NOT EXISTS`. #373 — that insert also records
    the sandbox COMPOSITION the legacy agent was built under, derived from
    its harness catalog declaration at upgrade time (`enabled &&
    isChatCatalogDeclared`); a missing or disabled catalog row is
    fail-closed `false`. The catalog is read once per seed tick, and a
    failed catalog read retries the seed like a failed gateway sweep (it is
    a database fault, never an unknown composition). Only the seed reads
    the catalog: a later admin edit applies to the next create/recreate.
    The marker is written only after
    the sweep and that insert both succeeded; a failed sweep plus an
    unrelated intent row (which inserts one runtime row) therefore cannot
    end the seed and strand the remaining legacy agents. Nothing is started
    or stopped: the next tick's action is `converged` or `pending`. The
    seed takes the agents rows in id order before its inserts (the store's
    one lock order) and only updates the rows it inserted, so a user intent
    that won the race is never clobbered.
11. **Audit.** One line per committed intent, written by the route after the
    intent write: `agent.start`/`agent.stop` `{agentId, status}`;
    `agent.recreate` `{agentId, generation, status}`. The reconciler emits no
    audit lines (retries are not commits). `agent.recreate`'s
    `outcome: 'create-failed'` variant is retired (ADR-015 amendment
    2026-12-06).

## Consequences

- **Running cap.** Counted from the durable projection (one `lifecycleStates`
  read, no gateway call), checked before the intent write; 409 immediate.
  A slot is occupied while the projection is `running`/`starting` or the
  observed sandbox state is `running`/`starting` (`occupiesRunningSlot`), so
  a display `error` — the attempt bound, including #373's
  `session_channel_unavailable` — never releases a physically running
  sandbox; a genuinely `off`/`error` sandbox occupies nothing. The display
  status stays the UI word (never rewritten for the cap).
  Advisory strength is unchanged (count-then-write without a row lock): a
  concurrent start can still overshoot by one.
- **Residuals.** (a) A config PUT and a reconcile step can still overlap —
  the config lock is per-process and the step does not take it; the
  conditional `markConfigApplied` write keeps the applied marker honest.
  (b) A DELETE can race a step that was already claimed: the discard narrows
  the window, and the leftover is the orphan-sandbox class the RollingUpdate
  residual in `agent-lock.ts` already documents. (c) Observed freshness is the
  loop's interval: the list can show a state up to the poll + batch latency
  old (converged rows every 5 s). (d) A projection read failure degrades the
  list to `error` per agent (200) but fails enforced reads (a start's cap, the
  quotas route) with 500 — fail-closed.
- **No env knob, no chart change.** The loop constants are compiled and
  injectable in deps for tests (the `statusMapCacheMs` shape).
- **The status words keep their meaning.** `starting` covers a pending
  recreate and every desired-running-not-yet-running case; `stopping` is the
  reverse; `error` covers the attempt bound and an errored/mismatched
  sandbox. `last_error` is never on the wire.

## References

- Issue #372 — spec, the 2026-12-03 decisions and the 2026-12-06 audit.
- ADR-009 — request ids and the replay/bump-once contract (unchanged).
- ADR-010 — the agent volume and filesystem policy (unchanged create path).
- ADR-011 — authorization (invariants 4/8; no new route).
- ADR-015 — structured audit lines (the 2026-12-06 amendment).
- `docs/architecture/api.md` § Status projection, § start/stop/recreate/delete.
- `docs/project/plans/phase-5.md` (item 26.1), `docs/project/lessons.md`
  § OpenShell gateway behaviour (the admission ceiling).
- `apps/backend/src/reconciler/` (`lease.ts`, `steps.ts`, `loop.ts`),
  `apps/backend/src/db/stores/agent-runtime-store.ts`,
  migration `026-agent-runtime.sql`.

## Amendment (2026-12-06, #375 — wake on message)

A user message is a running intent. Its route (`sessions/service.ts`), not an
`agents/` route, is the second intent writer ADR-018 anticipated ("routes and
the idle-stop rule"): after the user event and its `prompt` outbox row commit,
the service calls `runtime.requestWake` → `agentRuntimeStore.ensureRunning`,
which writes `desired_state = 'running'` **only** when the intent is not
current (or the runtime row is missing, or `attempts` reached
`RECONCILE_MAX_ATTEMPTS`). One burst of messages therefore writes one intent
and resets the failure budget at most once; an explicit Start/Retry keeps
`setDesiredState`'s unconditional reset. The check runs in one transaction on
the locked `agents` row (the module's lock order), so concurrent messages
cannot reset twice.

The wake decision reads the durable projection, not the gateway. The
agent-owner running cap is checked before the append for a wakeable agent;
over it the event + prompt still commit — the outbox row with
`delivered_at IS NULL` is the durable "undelivered" mark — and the route
answers 409 `running_limit_reached` without a wake. The 202 is
`{ sessionId, seq, agentStatus, wakeTimeoutMs? }`; `wakeTimeoutMs` is
`SESSION_WAKE_TIMEOUT_S` (deploy-time, default 300 s), served to the client
that renders the waking state; the server never expires the stored message.
The cap 409 keeps its unified `{ error: { code, message } }` body and adds
the same `wakeTimeoutMs`: no wake was written, so the client's Retry (a
start) carries the identical bound instead of waiting on an unreachable
gateway.
The reconciler is unchanged: the wake only calls the existing `notify` signal.
No migration, route or command kind is added.

## Amendment (2026-12-06, #374 — the idle path)

Idle stop is the loop's **third path**, after the lifecycle step and #373's
session-host supervision. Every 30 s the tick sweeps the agents whose durable
row is desired `running`, observed `running`, applied at the current
generation and not at the attempt bound, and decides per agent from one
cached catalog read (class), the administrator's period shortened only by the
offering, the stored idle evidence, and the two holds (the owner's
`agents.keep_running_until` switch and the agent-side `aj-hold` file).

The sweep takes **no lease**: its evidence read is read-only and its write is
the guarded system form of `setDesiredState` (same `agents` row lock as every
intent), which re-checks the desired state, the keep-running expiry, a queued
prompt, a requested permission and the activity stamp. A message wake, a
keep-running switch or an activity change therefore serializes on the row and
no intent is clobbered; one writer commits across sweeps and replicas. The
terminal-attachment registry and the hold cache are in-process (one replica,
residual). The warning deadline (`agent_runtime.idle_stop_at`) is republished
by the sweep and cleared by every intent. The audit line is the committed
intent's, never a retry's (ADR-015 amendment 2026-12-06). No env knob, no
chart value: the cadence, the 24 h hold cap and the 5 s hold-exec bound are
compiled constants with test seams.

**Amendment 2026-12-06, fix r2 (#374 acceptance gaps).** Four evidence gaps
in the first landing are closed:

- **Baseline without a session word.** Migration `031-idle-baseline.sql` adds
  `agent_runtime.running_since`, written by the reconciler's finish on the
  observed → `running` transition (cleared when the row leaves running, set
  by the upgrade seed, backfilled from `updated_at` for already-running
  rows). Chat with no live session tier is idle from the latest of that
  stamp and `last_activity_at`, so an agent started and never prompted warns
  and sleeps at the period. An activity stamp older than the current run is
  clamped to the run start: a wake never inherits a stale idle age.
- **All sessions, not the last reporter.** `agent_status.session_state` is
  overwritten by whichever session reported last. The sweep and the guarded
  stop both test every session's last lifecycle event: a session whose last
  transition is `turn_started` in the current run (the event is not older
  than `running_since`) blocks the stop. A `turn_started` left by a previous
  run whose host died mid-turn is ignored, so a restart cannot pin the agent
  running forever.
- **Provisioned interfaces.** `agents.runtime_resources->'interface'->'supported'`
  refines the catalog class: an offering that declares only `web` on a
  terminal-capable harness is web-only and never stops; an agent with no
  offering declaration keeps its catalog class. The cached class read stays
  per harness.
- **A visible warning always precedes the stop.** A due decision with no
  published deadline, or one more than the warning grace away (a period
  shortened while the agent was idle), republishes `idle_stop_at` at
  now + two sweeps and defers; a deadline within the grace is waited out.
  The guarded stop also requires the deadline it acted on to still be the
  stored value, so a concurrent intent that cleared the warning aborts the
  write. The SQL `has_active_turn` predicate is duplicated in the guard on
  purpose (sweep snapshot vs. row-lock re-check); keep the two in step.

**Amendment 2026-12-06, fix r3 (#374 acceptance — the failed-turn block).**
A recoverable prompt failure does not leave the turn open: the session host's
failure path emits the final message slice, the `status: error` word and a
`lifecycle` event `{ state: 'turn_ended', reason: 'prompt_failed' }` (fixed
codes only). Before that, the last lifecycle event stayed `turn_started` and
the agent never slept. Both ends are defended:

- **Turn evidence ages.** The candidate read's `hasActiveTurn` and the
  guarded stop's duplicate predicate require the `turn_started` to be newer
  than the sweep's turn grace (two sweeps, `IDLE_TURN_GRACE_MS`, like the
  prompt and warning graces). A host that died mid-turn, or an event
  persisted by a host predating this fix, is stale after the grace and no
  longer blocks.
- **The session word ages.** `error` is terminal evidence: the idle clock
  starts at the error stamp and the period still has to elapse. `working` /
  `blocked` block only while the state word is fresh; past the same grace a
  genuinely stuck word is idle evidence and the period runs from its stamp.
  A live turn therefore stays protected for the whole idle period after its
  last state word — a turn with no status change for the period is the
  documented limit. The M12 screen tiers keep their no-aging contract.
- **The session-host image must be rebuilt for the live gate.** The fix is in
  `apps/session-host/src/host.ts`; the host ships inside the ocbox image via
  `images/ocbox/session-host.pin`, so the live gate needs the session-host
  build → pin → harness-images ocbox build → catalog pin → console image
  chain, not just a console rebuild.

**Amendment 2026-12-06, fix r4 (#374 acceptance — a live turn never ages
out).** Fix r3's turn-freshness cut is removed from both SQL sites (the
candidate read's `hasActiveTurn` and the guarded stop's duplicate): a
`turn_started` that is the last lifecycle event in the current run blocks
the idle stop **regardless of age**. A long ACP turn whose host channel
reconnected (the replay ACK marks its prompt delivered, so no queued prompt
remains) must never be stopped under a shorter policy — acceptance's
five-minute turn under a two-minute policy is the regression. The r3
"stuck forever" case is closed at the source instead: a recoverable prompt
failure emits `turn_ended` (`reason: 'prompt_failed'`), and a host killed
mid-turn is #373 session-host supervision's case, not an evidence-ageing
case. The candidate read's second argument is removed with the cutoff; keep
the sweep and the guarded stop's predicates in step, as before. Fix r3's
session-word half stays: `error` is terminal evidence and a `working` /
`blocked` word with **no live turn marker** still ages past the two-sweep
grace (`IDLE_STALE_WORD_GRACE_MS`), which now applies to status words only.

**Amendment 2026-12-06, fix r5 (#374 acceptance — the abandoned turn after an
in-place host restart).** A host incarnation boundary ends every turn started
before it. On boot the host reads its journal — the new process's only memory
— and, for each session whose last journaled `lifecycle` event is
`turn_started`, appends one `lifecycle` event `{ state: 'turn_ended', reason:
'host_restart' }` before serving any frame (fixed codes only; the journal
write precedes the send like every event). The append is itself journaled, so
the journal now ends that session with `turn_ended`: a second boot emits
nothing and a replay of the boot event keeps its one id (idempotent). A live
turn the new incarnation starts afterwards appends its own `turn_started`
and blocks the idle stop normally — the r4 never-age rule is unchanged. The
evidence basis is the unacknowledged journal, the state a replacement process
actually inherits; the console ACKs persisted events, so a turn that was
already ACKed before the crash leaves no boot record. The session-host image
must be rebuilt for the live gate (session-host build → `session-host.pin` →
harness-images ocbox build → catalog pin → console image), exactly as with
r3.

**Amendment 2026-12-06, fix r6 (#374 acceptance — the ACKed abandoned turn
and the replay order).** Two journal-scope races close at once:

- **An ACKed start must stay evidence.** The console ACKs a persisted
  `turn_started`, and the ACK trims its event line, so r5's event-only boot
  scan no longer saw a turn the console still held open. The host now appends
  a turn-ownership record `turn: { sessionId, hostId, open }` before the start
  event and a closing record after the end event; event ACKs never trim it
  (a crash between the end event and the closing record re-emits the end next
  boot instead of losing it). `hostId` is the starting process's boot id. At
  boot the latest record per session is the evidence: an `open` record from
  another incarnation is dead and gets one `turn_ended` reason `host_restart`
  stamped with that incarnation's id; an `open` record of the current
  incarnation is a live turn and is never ended. A journal written before r6
  (events only) keeps the r5 scan.
- **The idle predicate pairs the end with its start.** The candidate read and
  the guarded stop select the newest `turn_started` in the run and treat it as
  open unless a later `turn_ended` carries the same `hostId`. A delayed replay
  of a boot's `host_restart` end therefore cannot close a newer live turn
  whatever order the two rows arrive in; the boot end repeats the dead
  incarnation's id for exactly this pairing. A start without the field keeps
  the legacy any-end rule, a session-level `ended` also closes the turn (a
  harness exit), and a harness exit mid-turn now emits `turn_ended` reason
  `harness_exited` before `ended`.
- **The boot replay precedes live frames.** From hello until the replay flush
  the host journals new events without sending them; the flush sends the whole
  journal oldest-first. The console's per-session `seq` order is then the
  host's emission order, so a stale boot end cannot be stored after a live
  start. The 50 ms window and its resume-ack purpose are unchanged.

The session-host image must be rebuilt for the live gate (session-host build
→ `session-host.pin` → harness-images ocbox build → catalog pin → console
image), exactly as with r3. The ledger keeps r5's idempotence: a second boot
sees the closing record and appends nothing.

**Amendment 2026-12-06, fix r7 (#374 acceptance — the two guarded-stop
interleavings).** The guarded system stop keeps two ordering guarantees:

- **The lock precedes the guard reads.** A message's `session_outbox` row
  holds the outbox FK's key-share lock on the `agents` row until its
  transaction commits. A guard that selected its evidence and locked the row
  in one statement took its snapshot before waiting, so a prompt committed
  under the wait stayed invisible and the stop could commit with a message
  queued. The guard now locks the agents row first (`FOR UPDATE` conflicts
  with the FK's key-share lock, so an in-flight prompt is waited for) and
  reads every volatile predicate in a second statement with a fresh snapshot;
  once the lock is held no outbox row can commit, so the evidence is stable
  to the write.
- **A fresh detach restarts the idle period.** A terminal that attaches and
  detaches during the sweep's bounded hold read leaves the in-process socket
  count at zero, so the count alone cannot see the visit. The guard re-reads
  the last detach under the lock and aborts when it is newer than the
  `idleSince` stamp the sweep decided on: the clock starts at the latest
  detach, exactly as with an attach that is still open. The next sweep
  re-decides from the detach and publishes the deadline a full period out;
  a detach older than the stamp changes nothing.

**Amendment 2026-12-06, fix r8 (#374 acceptance — the stop-first accept).**
The message accept and the guarded idle stop serialize on the `agents` row,
and the accept does not decide before it locks:

- **The accept locks before it decides and appends.** The message's
  transaction takes the agent's `agents` row `FOR NO KEY UPDATE` as its first
  statement, reads the desired/observed projection in a second statement (a
  fresh snapshot after any lock wait), appends the user event and the prompt
  under that lock, and returns the projection with the commit. The caller
  takes the transport decision on that value afterwards: `running`/`starting`
  accept without a wake; `off`/`error`/`stopping` take the wake branch. The
  old read-before-append left a window in which the stop committed between
  the projection read and the append: the prompt then committed after the
  stop and the route still answered `202 running` with no wake — a prompt
  stranded on the old channel.
- **The lock modes compose with the other writers.** `FOR NO KEY UPDATE`
  conflicts with every lifecycle intent's `FOR UPDATE` (the guarded stop's
  lock-first read therefore waits and re-reads the committed prompt — its
  `has_prompt`/grace re-check is unchanged from r7) and with another accept,
  but not with the outbox FK's key-share check: a cancel's session-row lock
  followed by its outbox insert cannot deadlock against the accept's
  agents-row-then-session-row order. The agent-owner running cap is now read
  after the durable commit (a refusal withholds only the wake; the message
  stays queued).
- **The projection rule has one pure home.** `projectAgentStatus` and its
  attempt bound moved to `agents/lifecycle-projection.ts` (re-exported by
  `runtime.ts`), so the store can project the rows it read under its own lock
  without importing the gateway. The regression pair — a stop committed while
  the accept waits on its lock, and an accept parked mid-transaction while
  the stop waits on the same row — runs on the CI `postgres:16` job.

**Amendment 2026-12-06, fix r9 (#374 acceptance — the old-socket flush and
the host's at-least-once command).** The r8 accept decides the wake from the
locked projection but still flushed the prompt to a live channel before the
wake branch ran, and the host journaled a command id before execution and
then ACKed a replay without running it. Both could lose an accepted message;
the fix has two halves:

- **The locked projection decides the flush too.** Only `running`/`starting`
  flush the committed prompt to the live channel. An `off`/`error`/`stopping`
  projection is the wake branch: a socket still registered there belongs to
  the sandbox the reconciler claimed or is about to replace, so the prompt
  stays undelivered (`delivered_at IS NULL`) and the wake's new host replays
  it on its hello, exactly like the cap refusal. Delivering into the old
  sandbox could lose the prompt with that host while its ACK retired the
  outbox row. The healthy path is unchanged: a running projection flushes
  once and only the host's `command_ack` marks delivery.
- **The host command is at-least-once with a durable dedupe point.** The
  journal was append-before-execute under an at-most-once replay rule: a host
  killed between the record and the execution had its replay ACKed without
  running anything. A command now gets a `started` record before it runs and
  a `completed` record after it returned and before the `command_ack` that
  retires the console's outbox row. A replay executes a `started` id exactly
  once (the console replays only un-ACKed outbox rows, in `accept_seq`
  order, and the per-session chains preserve that order), and only re-acks a
  `completed` id. An id this process is already running is never started
  twice; a pre-r9 record has no phase and is read as `started`, so the
  upgrade re-executes an interrupted command rather than presuming it ran,
  and the ACK is sent only after the completion record is durable on disk.
  The console's per-`seq` event dedupe is unchanged.

**Amendment 2026-12-06, fix r10 (#374 acceptance — the accepted prompt must
not depend on a future hello).** r9 leaves a wake-branch prompt undelivered
for "the wake's new host hello", but a wake that supersedes an UNCLAIMED stop
does not restart the host: `ensureRunning` writes `desired = running` with
`observed = running` and the socket stays, the next claim converges and
supervision keeps the live channel, and the only pending-outbox walker is the
hello drain. The prompt then waits for an unrelated reconnect. Two additions
close the loop:

- **The accept drains after the wake.** `ensureRunning` reports
  `stopClaimed`: a live reconciler lease owned the runtime row it took over.
  Without one the wakeable intent was a stop no claim ever picked, so the
  still-running sandbox keeps its socket; the accept answers the 202 and asks
  the registry for the SAME ordered outbox drain the hello/gate-arming path
  runs (`requestDrain`). The walk is idempotent — un-ACKed rows are re-offered
  in `accept_seq` order and the host deduplicates by command id — and a
  replay-pending socket records the existing nudge instead of starting a
  second walk. With a lease (`stopClaimed`) the prompt stays queued: the
  claimed stop may already be dispatching, so the old host can be retiring,
  and a closing/absent channel is never woken. The healthy `running` flush
  and the hello path are unchanged.
- **The reconciler aborts a stale stop.** A claim captured `desired =
  stopped`; a wake can commit `desired = running` while the claim observes.
  Before dispatching the stop (the one step that destroys the session host
  with its sandbox) the loop re-reads the intent (`readPreExecState`, the
  supervision path's pre-exec check) and, when it moved to `running`, aborts:
  no step runs, no attempt is charged, the finish's intent guard keeps the
  wake's reset (phase, budget, due time), the running sandbox and its socket
  stay, and the loop asks the channel for the ordered drain because the
  prompts the `stopping` projection held back now have a live executor. A
  stop whose intent did not move dispatches exactly as before.

**Amendment 2026-12-07, fix r11 (#462 — the stop's dispatch window).** The
r10 abort re-read the intent once, right before `runtime.stop`, but the step
then performs its own agent and sandbox reads before `gateway.stopSandbox`.
Two interleavings survived, both found by the #374 acceptance round 9:

- a wake that committed *after* the re-read flips `desired` to `running`
  while the old observed word still says `running`, so a second prompt reads
  `running`, flushes into the socket the stop is about to cut, and loses the
  turn (the accept's locked projection could not see a stop in flight);
- a failed sandbox observation on a claimed stop finished the claim without
  a drain, stranding a prompt whose 202 had deliberately stayed queued
  because a live lease owned the row.

The fix makes the dispatch window durable and serialized on the same
`agents` row lock the accept already takes:

- **`agent_runtime.stop_intent`** (migration `036`, additive, nullable) is
  an opaque per-claim token. `markStopIntent` writes it in one transaction
  after locking the agents row: it verifies lease ownership and the claimed
  intent tuple, refuses when any prompt is undelivered or was ACKed after
  the idle sweep's own prompt grace, and otherwise writes the token. A
  prompt row is the send's in-flight marker — the accept commits it before
  its flush — so the guard either aborts the stop (a live turn is never
  cut) or provably precedes the accept (the accept's projection read runs
  under the same lock).
- **The accept reads the token as `stopping`** (`lockAgentAndProject`), so
  a post-wake accept takes the wake branch and leaves its prompt for the
  replacement host's hello. `ensureRunning` reports a token (not only a
  live lease) as `stopClaimed`, so a token left by a crashed holder cannot
  be bypassed by a drain either.
- **The token dies with its claim**: `finishClaim` clears it, and
  `claimDueAgents` clears a stale one before re-deciding the row. A claim
  that drops a stale token records it (`droppedStopIntent`) and the
  converged, connected supervision pass drains — the prompts that token held
  back have a live executor and no stop behind them.
- **A failed observation on a stopped claim drains** the queued prompt
  when a channel is connected: no stop dispatched and the socket proves the
  host is alive.
- A `prompt_pending` abort charges no attempt and backs off one observe
  interval (the prompt's own turn/existing intent drives the next claim).

The marker is console-side state; the session-host protocol and the image
chain are unchanged.

**Amendment 2026-12-07, fix r12 (#462 acceptance round 1 — the drain paths).**
The r11 token closed the accept's own flush window, but two ways to reach the
old host with a prompt remained:

- **A reconnect hello drained past the token.** The ordered outbox walk ran
  on every hello without asking whether a stop was in flight, so an old host
  that reconnected while `stopSandbox` was dispatching received the backlog.
  The channel now reads the durable token (`isStopPending`) before every
  walk; the walk returns and the registry records `stopHeld` for that socket.
  A later drain request — the claim's aborted-stop drain after its finish
  clears the token — starts the walk again instead of leaving a nudge no
  walk would read.
- **A stop step that failed before the gateway dispatch stranded its
  prompt.** The step's own agent/sandbox reads can fail after the token is
  written; the generic failure path finished (clearing the token) without a
  drain, and the next healthy convergence left the prompt parked. `stop` now
  throws `AgentStopError` with `dispatched = false` for every failure before
  `stopSandbox` and `dispatched = true` for a dispatch whose outcome is
  unknown. A pre-dispatch failure finishes and drains (the old host is still
  the executor). An unknown dispatch does **not** finish: the lease and the
  token stay until the lease expires, the accept keeps reading `stopping`,
  and the next claim clears them and decides from the observed state (a
  stopping/off sandbox routes the prompt to the replacement host's hello; a
  still-running one is drained by the supervision path).

`stopPending` is a token-presence read (`agent_runtime.stop_intent IS NOT
NULL`); like the projection it deliberately ignores lease liveness, because a
token left by a crashed holder still means the stop may have been dispatched
and the next claim clears it before re-deciding.

**Amendment 2026-12-07, fix r13 (#462 acceptance round 2 — the drain is
serialized, not sampled).** r12 checked the token once before the outbox
walk and cleared it at the claim; both were unsound:

- **The walk's send is now under the same row lock as the marker write.**
  `bindSessionDrainGuard` takes the agents row `FOR NO KEY UPDATE` (the
  accept's lock) and re-reads the token inside that transaction; the channel
  reads a page first and then sends it inside the guard. `markStopIntent`
  takes `FOR UPDATE` on the same row, so a marker either precedes the page's
  guard (the walk refuses) or waits for it, and its own prompt guard then
  sees the delivered row. The callback is frame-only, so no second pool
  connection is needed while the lock is held. A refused walk is remembered
  (`registry.stopHeld`) so the claim's post-finish request starts it instead
  of leaving a nudge no walk reads.
- **The claim keeps an inherited token; the finish resolves it.** Dropping
  it at the claim left an observation-failure window in which the accept saw
  no marker and the hint was lost. `claimDueAgents` now keeps it and returns
  `stopIntentPending`; `finishClaim` clears it unless the outcome asks to
  keep it. The observation-failure, grace, ensure and disconnected branches
  keep it (the accept keeps queueing, the next claim re-sees the hint); a
  converged, connected supervision pass clears it **first** and then drains.
  The token therefore never outlives the decision it guarded.
- **An observed stopping sandbox is a delivery fence too.** After a
  successful stop RPC the finish clears the token while the old socket may
  still be open; the locked projection and `ensureRunning`'s `stopClaimed`
  now also treat `observed_state = 'stopping'` as `stopping`, so the accept
  queues and never drains until the row is observed off/running. The drain
  guard refuses on the same condition.
- **The prompt veto is for idle stops only.** An explicit user Stop is
  authoritative: it dispatches even with an undelivered prompt (the prompt
  stays queued for the next start), so a prompt that cannot ACK can no
  longer veto a human's Stop forever. The idle stop keeps the veto — its
  whole premise is "no work in progress".

**Amendment 2026-12-07, fix r17 (#462 acceptance round 3 — release only what
this claim wrote).** The r16 resolve path re-ran the stop on an inherited
token, but its failure branches still released the fence: a resolve whose own
`getSandbox` failed pre-dispatch finished with the token cleared and drained,
even though the INHERITED token named an earlier dispatch that could still
land; an `intent_moved` abort on an inherited token did the same. The release
rule is now explicit:

- **A pre-dispatch failure or an intent abort proves only that THIS attempt
  sent nothing.** It licenses `finish` + `requestDrain` only when the claim
  wrote the token itself. When the token was inherited
  (`stopIntentPending`), the finish keeps it (`keepStopIntent`), no drain
  runs, and the next claim resolves the ambiguity again (a running
  observation under a running intent re-runs the stop; a stopping/off
  observation or a successful stop is the authoritative release).
- A resolve that SUCCEEDS is authoritative: the gateway's phase says the
  sandbox is stopping/off, so the finish clears the token and no prompt can
  be delivered to that socket; the queued prompt follows the replacement
  host's hello.

**Amendment 2026-12-07, fix r18 (#462 acceptance round 4 — resolve before
anything else).** Restricting the resolve to a *running* observation left a
late stop able to cut a sandbox that a start/recreate of the same agent
brought up (the inherited dispatch is not tied to a phase). Any claim that
carries an inherited stop token now runs the stop step FIRST, whatever the
observed phase: the gateway phase is authoritative, the token is cleared by
that outcome, and only the next claim decides start/pending/recreate. A
failure of the resolve keeps the token (r17's rule) and the next claim
retries; no other step can run while the ambiguity exists.

**Amendment 2026-12-08, #505 — the second durable composition fact.** The
composition record beside `chat_composed` gains `host_start` (`'image'` =
the create composed the image's canonical main process that starts the
session host with the sandbox, `'exec'` = the pre-#505 empty command; the
pre-create marker fails closed to `'exec'`). Like `chat_composed` it is
written only by the create step's accepted record (`setComposition`, the
same statement as the runtime status) and the fail-closed pre-create
marker (`markCompositionUnknown`), never by an intent, a claim, a renewal,
`finishClaim`, the upgrade seed, a discard or a restore; every default is
`'exec'`. It is read at claim time only and selects the short image-start
settle instead of the 20 s grace for a fresh absence; the grace stays the
dropped channel's. It is not part of the projection or `readPreExecState`.
