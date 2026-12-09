// The declarative lifecycle store (#372, M26 26.1; ADR-018): the intent
// column (`agents.desired_state`) and the reconciler's one row per
// started/intended agent (`agent_runtime`) — observed phase, applied
// generation, lease, failure budget. Every lifecycle route writes the
// intent here and returns; the reconciler claims/leases/steps through
// `reconciler/lease.ts`.
//
// Invariant 3: `last_error` holds an `AgentRuntimeErrorCode` word | the two
// store-local words (`agent_not_found`, `unexpected_error`) — never gateway
// text. #373 splits supervision into two columns: `chat_composed` is the
// DURABLE composition a create/recreate recorded (written only by the create
// step's two markers below, never by an intent, a claim or a finish — and,
// for a legacy agent with no row yet, by the upgrade seed from the harness
// catalog declaration at upgrade time), and `channel_state` is the
// resettable supervision PHASE (grace/recheck/bound). #505 adds the second
// durable composition fact beside `chat_composed`: `host_start` (`'image'` =
// the composed canonical main process starts the host with the sandbox,
// `'exec'` = the pre-#505 exec path; the same two writers, default
// `'exec'`). It records what the CREATE composed, never what the image does
// at runtime.
// #374 adds the idle projection: `stop_reason` (reserved by migration 026;
// `'idle'` only from the guarded system stop) and `idle_stop_at` (the
// published warning deadline), with the owner switch on
// `agents.keep_running_until`.
//
// Composition rule (fail-closed, #373): the marker always describes the
// sandbox the row currently observes. Because the gateway accept is an
// external side effect, the create step brackets it with two writes:
// `markCompositionUnknown` BEFORE the create (the row may not keep a
// PREVIOUS sandbox's `true` for a replacement whose request is not recorded)
// and `setComposition` AFTER the gateway accepted it — in the same statement
// as the accepted create's runtime status (`observed_state = 'starting'`), so
// a row never shows an accepted replacement's status with the old
// composition. A failed record can therefore only under-claim chat (the
// pre-create marker already replaced `true`) until the next accepted
// create/recreate; supervision never execs a row still marked false.
//
// Lock order — one order everywhere so concurrent intents cannot deadlock:
// the `agents` row FIRST, then its `agent_runtime` row. `setDesiredState`,
// `ensureRunning` and `requestRecreate` take `FOR UPDATE` on the parent, the
// seed takes it in id order, and `restore` takes a `FOR KEY SHARE` (the same
// share lock its insert's FK check needs, taken before the child row exists).
// The reconciler never closes a cycle: `finishClaim` locks only the runtime
// row while reading `agents` under MVCC, and claims take runtime rows with
// SKIP LOCKED.
import { AGENT_ID_PATTERN, type Agent, type AgentStatus } from '@agents-jukebox/shared';

import type { TransactionalDb } from '../connection.js';
import { bumpAgentGeneration } from './agent-store.js';

export type LifecycleDesiredState = 'running' | 'stopped';

/** #505 — the durable composition FACT of the sandbox's canonical main
 *  process: `'image'` = the create/recreate composed the image wrapper that
 *  starts the session host with the sandbox, `'exec'` = the pre-#505
 *  composition (grace + reconciler exec). Written only by `setComposition`
 *  (the accepted record) and `markCompositionUnknown` (the fail-closed
 *  pre-create marker, `'exec'`); every default — seed, restored row,
 *  hand-inserted row — is `'exec'`. */
export type SessionHostStart = 'image' | 'exec';

/** #585 — the closed start-intent trigger vocabulary (migration 047). The
 *  wire/log word only; no content and no actor id. */
export type StartTimingTrigger = 'manual' | 'wake' | 'reconcile';

/** #374/#375 reuse the system form for the audit line (ADR-015 system-actor
 *  amendment is #374's); #372 persists nothing from it. */
export type LifecycleActor =
  | { readonly type: 'user'; readonly sub: string }
  | { readonly type: 'system'; readonly reason: string };

export interface LifecycleState {
  agentId: string;
  desiredState: LifecycleDesiredState;
  observedState: AgentStatus;
  appliedGeneration: number | null;
  generation: number;
  attempts: number;
  lastError: string | null;
  /** #373 — the durable composition: true = the sandbox was created/recreated
   *  with the chat channel env/provider, false = terminal-only or unknown
   *  (fail-closed). Never reset by a lifecycle intent. */
  chatComposed: boolean;
  /** #373 — the resettable supervision phase. NULL = an absence just began
   *  (a fresh composition or an intent reset: spend the grace); `connecting`
   *  = the grace elapsed / ensure due; `connected` = a live channel was
   *  recorded; `disconnected` = an ensure ran, recheck due; `unavailable` =
   *  the attempt bound; `none` = not a chat composition. An intent resets
   *  it; it is not the composition. */
  channelState: string | null;
  /** #374 — `'idle'` after a platform idle stop; NULL for a user stop/start
   *  (closed vocabulary, written by the intent path only). */
  stopReason: 'idle' | null;
  /** #374 — the projected stop deadline (ISO) while running; NULL otherwise. */
  idleStopAt: string | null;
  /** #374 — the owner switch's expiry (ISO); NULL/expired = off. */
  keepRunningUntil: string | null;
}

/** #374 — the guarded system stop's volatile re-check (D7). */
export interface IdleStopGuard {
  /** The sweep's idle-since stamp: `agent_status.last_activity_at` must
   *  still be at or before it, i.e. no state-word change since the read,
   *  and the observed -> running transition must not be newer (a restart
   *  resets the clock). */
  idleSince: Date;
  /** #374 fix r1 — the delivered-prompt grace: a prompt the host ACKED
   *  (`session_outbox.delivered_at`) after this instant blocks the stop.
   *  The ack lands a channel round-trip before the turn's first `working`
   *  status event, so without the grace the guard sees no queued prompt and
   *  a quiet stamp and stops a just-delivered turn. */
  promptGraceSince: Date;
  /** #374 fix r2 — the warning deadline the sweep acted on. A concurrent
   *  intent (wake/start/stop) clears `idle_stop_at`, so a changed value
   *  means the visible warning is gone: write nothing. */
  warnUntil: Date;
  /** #374 fix r1 — the sweep's in-process terminal evidence, re-read here
   *  under the lock: the sweep's snapshot predates the hold exec (up to 5 s)
   *  and a socket attached in that window must abort the stop. Synchronous
   *  by contract — it runs inside the open transaction. */
  attached: () => boolean;
  /** #374 fix r7 — the latest terminal detach, re-read under the lock: a
   *  terminal that attached AND detached during the sweep's hold exec leaves
   *  the socket count at zero again, so only this stamp shows the visit. A
   *  detach newer than `idleSince` restarts the idle period there and the
   *  arrived deadline predates it. Synchronous by contract, read after
   *  `attached`. */
  lastDetachedAt: () => Date | undefined;
}

export interface DesiredStateResult extends LifecycleState {
  /** false = a guarded system stop found the row moved and wrote nothing. */
  committed: boolean;
}

/** #375 — the wake intent's outcome. `wrote` is true only when THIS call
 *  wrote/reset the running intent inside the locked transaction; the
 *  session's `woke` audit marker keys on it (ADR-015: the marker means the
 *  message committed the intent, not that it found one current). */
export interface WakeIntentState {
  state: LifecycleState;
  wrote: boolean;
  /** #374 (fix r10) — a live reconciler lease owned the runtime row when the
   *  wake wrote (or found) the `running` intent. On the wakeable path the
   *  pre-wake intent was `stopped`, so that claim is processing a stopped
   *  token is set or the sandbox is OBSERVED stopping: a stop may already be
   *  dispatching and the old session host may be retiring. The accept then
   *  leaves the committed prompt to the claim's own aborted-stop drain or the
   *  replacement's hello; without a token the stop was never claimed, the
   *  wake supersedes it, and the live channel drains now. A live lease alone
   *  is NOT this signal: the token is written under the same agents-row lock
   *  the wake's read takes, so a dispatching stop is always visible as the
   *  token; a tokenless lease is an observation/start/converge claim. (An
   *  earlier wake's lease used to justify skipping, but an explicit Start —
   *  no drain of its own — disproved that assumption: its prompt stranded.) */
  stopClaimed: boolean;
}

/** #462 — the stop dispatch's durable pre-dispatch guard and token write. The
 *  accept's locked projection reports `stopping` while a token is set, and
 *  the token is cleared by this claim's finish or by the next claim after a
 *  crash. `intent_moved` = a wake committed between the claim and dispatch
 *  (abort, the r10 behavior); `prompt_pending` = a prompt was committed or
 *  ACKed since the idle sweep (a live turn must not be cut, abort and drain);
 *  `lost` = the lease/row is no longer this holder's (do not finish). */
export type StopIntentResult =
  | { outcome: 'marked' }
  | { outcome: 'intent_moved' }
  | { outcome: 'prompt_pending'; undelivered: boolean }
  | { outcome: 'lost' };

export interface AgentRuntimeStore {
  get(agentId: string): Promise<LifecycleState | undefined>;
  list(agentIds: readonly string[]): Promise<Map<string, LifecycleState>>;
  isSeeded(): Promise<boolean>;
  markSeeded(): Promise<void>;
  setDesiredState(
    agentId: string,
    desired: LifecycleDesiredState,
    actor: LifecycleActor,
    guard?: IdleStopGuard,
  ): Promise<DesiredStateResult | undefined>;
  /** #374 — the owner keep-running switch: 0 clears; > 0 sets
   *  `now() + minutes`. undefined = no agent row. The route clamps the
   *  minutes against the admin cap before calling. */
  setKeepRunningUntil(agentId: string, minutes: number): Promise<string | null | undefined>;
  /** #375 — the message wake. Writes `desired_state = 'running'` only when
   *  the intent is not already current (`desired_state <> 'running'`, a
   *  missing runtime row, or an exhausted failure budget), so a burst of
   *  messages writes/reset-attempts at most once. One transaction; the
   *  `agents` row is locked first (the module's lock order). `attemptBound`
   *  is passed by the lifecycle layer (`RECONCILE_MAX_ATTEMPTS`) so this
   *  store never imports the runtime. Returns the joined state plus whether
   *  this call wrote/reset the intent; undefined = no agent row. `actor` is
   *  the #372 reuse contract (#374's audit), unused here. */
  ensureRunning(
    agentId: string,
    actor: LifecycleActor,
    opts: { attemptBound: number },
  ): Promise<WakeIntentState | undefined>;
  /** #462 — the stop dispatch's token write, in one transaction that takes the
   *  agents row lock BEFORE its reads (the accept's lock order, so the two
   *  serialize). Verifies lease ownership and the claimed intent tuple, then
   *  refuses when a prompt is undelivered or was ACKed after
   *  `promptGraceSince`; otherwise writes `stop_intent = token`.
   *  `intentVersion` is the claim's value (migration 028). */
  markStopIntent(
    agentId: string,
    holder: string,
    expect: {
      desiredState: LifecycleDesiredState;
      generation: number;
      intentVersion: number;
    },
    token: string,
    promptGraceSince: Date,
  ): Promise<StopIntentResult>;
  requestRecreate(
    agentId: string,
    actor: LifecycleActor,
  ): Promise<{ agent: Agent; state: LifecycleState } | undefined>;
  /** #373 — fail-closed pre-create marker, written immediately BEFORE the
   *  gateway create: `chat_composed = false` (unknown/not-chat) with a NULL
   *  phase and `host_start = 'exec'` (#505). A replacement must never inherit
   *  the previous sandbox's `true` while its own request is not yet recorded
   *  — a crash or a failed record between here and `setComposition` then
   *  leaves the row non-chat and on the exec path, so supervision cannot
   *  exec a terminal-only replacement and never assumes an image start it
   *  did not compose. Written by the create step only; not an intent (no
   *  `intent_version` bump). */
  markCompositionUnknown(agentId: string): Promise<void>;
  /** #373 — the accepted create/recreate record: the composition this step
   *  ACTUALLY composed, written in the SAME statement as the accepted
   *  create's runtime status (`observed_state = 'starting'`). `chatComposed`
   *  true with a NULL phase when the create composed the chat channel
   *  environment (the absence begins, so supervision settles), false with
   *  `'none'` for a terminal-only sandbox. #505 — `hostStart` records
   *  whether that composition set the canonical main process to the image
   *  wrapper (`'image'`: the host starts with the sandbox, so supervision's
   *  first absence spends a short settle instead of the 20 s grace) or left
   *  it empty (`'exec'`: the pre-#505 grace + exec path). It records what
   *  the CREATE composed, not what the image does at runtime: the wrapper's
   *  hold fallback for an older image is still `'image'`, and the exec
   *  ensure is its fallback. The lifecycle intents reset the PHASE
   *  (`channel_state`) and deliberately never these columns, so a Start on
   *  an existing chat sandbox keeps its composition and supervision
   *  resumes. Not an intent: it does not bump `intent_version`. */
  setComposition(
    agentId: string,
    composition: {
      readonly chatComposed: boolean;
      readonly hostStart: SessionHostStart;
      readonly channelState: string | null;
      /** #585 — when the gateway ACCEPTED this create/recreate (the
       *  `createSandboxWaitingForPodReap` return). Written only by this
       *  record, so a failed or replay-collided create leaves the column
       *  untouched (fail-closed telemetry). Absent = no accept recorded
       *  (direct store callers/tests). */
      readonly acceptedAt?: Date;
    },
  ): Promise<void>;
  /** #585 — the current start's intent stamp: `start_intent_at = now()`,
   *  the closed trigger word, and a cleared accept (a new intent starts a
   *  new run). Written by the intent paths only (Start = 'manual', a
   *  message wake = 'wake'); a reconciler-only start leaves it NULL and the
   *  loop classifies that start as 'reconcile'. Not part of the intent
   *  transaction: telemetry, never a lifecycle gate. */
  stampStartIntent(agentId: string, trigger: StartTimingTrigger): Promise<void>;
  /** #585 — the StartSandbox RPC accept for an EXISTING sandbox (the create
   *  accept rides `setComposition`). Telemetry only. */
  markStartAccepted(agentId: string): Promise<void>;
  /** #585 — the start's lifecycle ended (completed, failed at the attempt
   *  bound, or the channel bound): drop the stamps so a later
   *  reconciler-only start classifies as 'reconcile'. */
  clearStartIntent(agentId: string): Promise<void>;
  discard(agentId: string): Promise<LifecycleState | undefined>;
  restore(state: LifecycleState): Promise<void>;
  seed(
    rows: ReadonlyArray<{
      agentId: string;
      observedState: AgentStatus;
      desiredState: LifecycleDesiredState;
      /** #373 — the composition derived at upgrade time from the agent's
       *  harness catalog declaration (the sandbox was composed under that
       *  row); false when the row is missing or disabled (fail-closed). */
      chatComposed: boolean;
    }>,
  ): Promise<number>;
}

interface LifecycleRow {
  agent_id: string;
  desired_state: string;
  generation: number;
  observed_state: string;
  applied_generation: number | null;
  attempts: number;
  last_error: string | null;
  chat_composed: boolean;
  channel_state: string | null;
  stop_reason: string | null;
  idle_stop_at: Date | null;
  keep_running_until: Date | null;
}

function toLifecycleState(row: LifecycleRow): LifecycleState {
  return {
    agentId: row.agent_id,
    desiredState: row.desired_state === 'running' ? 'running' : 'stopped',
    observedState: row.observed_state as AgentStatus,
    appliedGeneration: row.applied_generation,
    generation: row.generation,
    attempts: row.attempts,
    lastError: row.last_error,
    chatComposed: row.chat_composed,
    channelState: row.channel_state,
    // #374 — a closed vocabulary: a future word degrades to null rather
    // than reaching the wire.
    stopReason: row.stop_reason === 'idle' ? 'idle' : null,
    idleStopAt: row.idle_stop_at === null ? null : row.idle_stop_at.toISOString(),
    keepRunningUntil: row.keep_running_until === null ? null : row.keep_running_until.toISOString(),
  };
}

/** A row plus the agent's desired/generation; a missing `agent_runtime` row
 *  reads as the defaults (observed `off`, applied NULL, attempts 0). */
const LIFECYCLE_SELECT = `
  SELECT a.id AS agent_id, a.desired_state, a.generation,
         COALESCE(ar.observed_state, 'off') AS observed_state,
         ar.applied_generation,
         COALESCE(ar.attempts, 0) AS attempts,
         ar.last_error,
         COALESCE(ar.chat_composed, false) AS chat_composed,
         ar.channel_state,
         ar.stop_reason,
         ar.idle_stop_at,
         a.keep_running_until
    FROM agents a
    LEFT JOIN agent_runtime ar ON ar.agent_id = a.id`;

/** The upsert head reused by the intent writes: insert a baseline row
 *  (observed `off`, applied = the current generation — "the sandbox baseline
 *  is this generation") or keep the existing one, and reset the failure
 *  budget. `requestRecreate` binds a generation one behind the bump instead,
 *  which is what makes its step a recreate. The conflict branch resets the
 *  PHASE only: a composed row goes back to NULL (a fresh absence, so the next
 *  evaluation spends its grace before an ensure) and a terminal-only row to
 *  `'none'`; `chat_composed` is never written here. The wake/recreate
 *  branches also clear the idle projection (#374: `stop_reason`/`idle_stop_at`
 *  — any intent wakes the agent out of "Sleeping"; `setDesiredState` writes
 *  the markers in its own statement and the sweep republishes the deadline).
 *  The inserted row's phase is NULL (no composition recorded yet; the create
 *  writes both). */
const INTENT_UPSERT_HEAD = `
  INSERT INTO agent_runtime (agent_id, observed_state, applied_generation, next_attempt_at, updated_at)`;

export function bindAgentRuntimeStore(db: TransactionalDb): AgentRuntimeStore {
  return {
    async get(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const result = await db.query<LifecycleRow>(`${LIFECYCLE_SELECT} WHERE a.id = $1`, [agentId]);
      const row = result.rows[0];
      return row === undefined ? undefined : toLifecycleState(row);
    },

    async list(agentIds) {
      const out = new Map<string, LifecycleState>();
      if (agentIds.length === 0) {
        return out;
      }
      const result = await db.query<LifecycleRow>(
        `${LIFECYCLE_SELECT} WHERE a.id = ANY($1::uuid[]) ORDER BY a.id`,
        [agentIds],
      );
      for (const row of result.rows) {
        out.set(row.agent_id, toLifecycleState(row));
      }
      return out;
    },

    async isSeeded() {
      const result = await db.query<{ seeded: boolean }>(
        'SELECT seed_completed_at IS NOT NULL AS seeded FROM reconciler_state WHERE singleton',
      );
      return result.rows[0]?.seeded ?? false;
    },

    // Written only after a fully successful sweep (and the insert of every
    // missing runtime row); a second replica's write is a no-op.
    async markSeeded() {
      await db.query(
        `INSERT INTO reconciler_state (singleton, seed_completed_at)
         VALUES (true, now())
         ON CONFLICT (singleton) DO NOTHING`,
      );
    },

    // The intent write (#372; #374's guarded system stop). Lock order: the
    // agents row first, then the runtime upsert. The single-statement CTE
    // this replaced locked the runtime row before the agents row, which
    // deadlocked a concurrent requestRecreate (agents → runtime) on the same
    // agent. A guarded call (only a system stop) locks the agents row first
    // and then re-checks the volatile conditions under it — the delivered
    // prompt, the outbox prompt committed during the lock wait, and the
    // in-process terminal attachment/detach included (#374 fix r1/r7) — and
    // writes nothing when the row moved: one commit across sweeps/replicas
    // (ADR-018 amendment #374).
    async setDesiredState(agentId, desired, actor, guard) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const guarded = desired === 'stopped' && actor.type === 'system' && guard !== undefined;
      const stopReason =
        actor.type === 'system' && desired === 'stopped' && actor.reason === 'idle' ? 'idle' : null;
      const client = await db.connect();
      let destroy = false;
      try {
        await client.query('BEGIN');
        try {
          let generation: number;
          if (guarded) {
            // #374 fix r7 — the lock BEFORE the guard reads, as two
            // statements. A message's outbox row holds the outbox FK's
            // key-share lock on this agents row until its transaction
            // commits, and FOR UPDATE conflicts with it. Read together with
            // the lock, the guard would take its snapshot first, wait for
            // that transaction, and then keep the pre-wait view: the prompt
            // committed under the wait stayed invisible. Locking first makes
            // the wait explicit, and the second statement's fresh snapshot
            // sees the prompt. Once the lock is held no outbox row can
            // commit (the FK check blocks too), so the guard stays true to
            // the write.
            const locked = await client.query<{ generation: number }>(
              'SELECT generation FROM agents WHERE id = $1 FOR UPDATE',
              [agentId],
            );
            if (locked.rows[0] === undefined) {
              await client.query('ROLLBACK');
              return undefined;
            }
            const checked = await client.query<{
              generation: number;
              desired_state: string;
              keep_running: boolean;
              has_prompt: boolean;
              recent_prompt: boolean;
              has_permission: boolean;
              quiet: boolean;
              running_since_current: boolean;
              deadline_current: boolean;
              has_active_turn: boolean;
            }>(
              `SELECT a.generation, a.desired_state,
                      (a.keep_running_until IS NOT NULL AND a.keep_running_until > now())
                        AS keep_running,
                      EXISTS (SELECT 1 FROM session_outbox o
                               WHERE o.agent_id = a.id AND o.delivered_at IS NULL
                                 AND o.kind = 'prompt') AS has_prompt,
                      -- #374 fix r1 — a prompt the host acked inside the grace
                      -- window may be mid-turn: its first working status
                      -- event has not moved the activity stamp yet.
                      EXISTS (SELECT 1 FROM session_outbox o
                               WHERE o.agent_id = a.id AND o.kind = 'prompt'
                                 AND o.delivered_at IS NOT NULL
                                 AND o.delivered_at > $3::timestamptz) AS recent_prompt,
                      EXISTS (SELECT 1 FROM session_permission_requests p
                               WHERE p.agent_id = a.id AND p.state = 'requested')
                        AS has_permission,
                      -- fix r2: no state-word change after the sweep's stamp.
                      -- An absent row is quiet; the old EXISTS form required
                      -- a row at exactly the stamp and aborted a never-used
                      -- agent with no presence row.
                      -- #510: compare at the sweep's millisecond precision
                      -- (the evidence Date is truncated; the column is not).
                      NOT EXISTS (SELECT 1 FROM agent_status s
                                   WHERE s.agent_id = a.id
                                     AND date_trunc('milliseconds', s.last_activity_at)
                                           > $2::timestamptz)
                        AS quiet,
                      -- fix r2: a restart after the sweep read resets the clock.
                      -- #510: the sweep's evidence is a JS Date (millisecond
                      -- precision), while these columns carry microseconds.
                      -- Comparing the raw column with a <=/> test against the
                      -- sweep's truncated value made a row whose value IS the
                      -- stamp look "moved" forever; compare both sides at the
                      -- sweep's precision.
                      (ar.running_since IS NULL
                       OR date_trunc('milliseconds', ar.running_since) <= $2::timestamptz)
                        AS running_since_current,
                      -- fix r2: the visible warning must still be the one the
                      -- sweep acted on (any intent clears it). Same #510
                      -- precision rule as above.
                      (date_trunc('milliseconds', ar.idle_stop_at)
                         IS NOT DISTINCT FROM date_trunc('milliseconds', $4::timestamptz))
                        AS deadline_current,
                      -- fix r2: any session's in-progress turn in THIS run.
                      -- The single agent_status.session_state is overwritten
                      -- by whichever session reported last, so a turn running
                      -- in another session would otherwise look idle. The
                      -- running_since scope ignores a turn_started left by a
                      -- previous run whose host died mid-turn (session events
                      -- persist across stops).
                      -- fix r4: the marker never ages. A turn_started with no
                      -- closing turn_ended in this run blocks however old it
                      -- is — a long turn is never stopped. The host ends
                      -- turns at the source: turn_ended on a recoverable
                      -- prompt failure (fix r3), when the harness exits
                      -- mid-turn, and, at boot, turn_ended reason
                      -- host_restart for a turn another incarnation left open
                      -- (fix r5/r6).
                      -- fix r6: a turn belongs to the incarnation that
                      -- started it. The newest turn_started is open unless a
                      -- later turn_ended carries the same hostId (the boot
                      -- end repeats the dead incarnation's id), so a delayed
                      -- replay of a stale end cannot close a newer live turn
                      -- whatever order the rows arrive in. A start without
                      -- the field keeps the legacy any-end pairing; a
                      -- session-level ended also closes the turn. Keep this
                      -- predicate in step with idle-store.ts.
                      EXISTS (
                        SELECT 1 FROM sessions se
                        JOIN LATERAL (
                          SELECT e.seq, e.payload->>'hostId' AS host_id, e.created_at
                            FROM session_events e
                           WHERE e.session_id = se.id AND e.type = 'lifecycle'
                             AND e.payload->>'state' = 'turn_started'
                           ORDER BY e.seq DESC
                           LIMIT 1
                        ) started ON true
                        WHERE se.agent_id = a.id
                          AND (ar.running_since IS NULL OR started.created_at >= ar.running_since)
                          AND NOT EXISTS (
                            SELECT 1 FROM session_events ended
                             WHERE ended.session_id = se.id
                               AND ended.type = 'lifecycle'
                               AND ended.seq > started.seq
                               AND (
                                 ended.payload->>'state' = 'ended'
                                 OR (
                                   ended.payload->>'state' = 'turn_ended'
                                   AND (
                                     started.host_id IS NULL
                                     OR ended.payload->>'hostId' = started.host_id
                                   )
                                 )
                               )
                          )
                      ) AS has_active_turn
                 FROM agents a
                 LEFT JOIN agent_runtime ar ON ar.agent_id = a.id
                WHERE a.id = $1`,
              [agentId, guard.idleSince, guard.promptGraceSince, guard.warnUntil],
            );
            const row = checked.rows[0];
            if (row === undefined) {
              await client.query('ROLLBACK');
              return undefined;
            }
            // The in-process terminal predicates run last, under the lock and
            // immediately before the write: a terminal attached during the
            // sweep's gateway hold read aborts the stop (fix r1), and one
            // that attached AND detached leaves the count at zero again — the
            // detach stamp proves the visit and the idle period restarts
            // there, so an arrived deadline that predates it is premature
            // (fix r7). `attached` is read first: a detach landing between
            // the two reads is still seen by the stamp.
            const attached = guard.attached();
            const lastDetachedAt = guard.lastDetachedAt();
            if (
              row.desired_state !== 'running' ||
              row.keep_running ||
              row.has_prompt ||
              row.recent_prompt ||
              row.has_permission ||
              row.has_active_turn ||
              !row.quiet ||
              !row.running_since_current ||
              !row.deadline_current ||
              attached ||
              (lastDetachedAt !== undefined && lastDetachedAt.getTime() > guard.idleSince.getTime())
            ) {
              await client.query('ROLLBACK');
              const current = await client.query<LifecycleRow>(
                `${LIFECYCLE_SELECT} WHERE a.id = $1`,
                [agentId],
              );
              const stale = current.rows[0];
              return stale === undefined
                ? undefined
                : { ...toLifecycleState(stale), committed: false };
            }
            generation = row.generation;
          } else {
            const locked = await client.query<{ generation: number }>(
              'SELECT generation FROM agents WHERE id = $1 FOR UPDATE',
              [agentId],
            );
            const agent = locked.rows[0];
            if (agent === undefined) {
              await client.query('ROLLBACK');
              return undefined;
            }
            generation = agent.generation;
          }
          const upserted = await client.query<{
            observed_state: string;
            applied_generation: number | null;
            attempts: number;
            last_error: string | null;
            chat_composed: boolean;
            channel_state: string | null;
            stop_reason: string | null;
            idle_stop_at: Date | null;
          }>(
            `${INTENT_UPSERT_HEAD}
             VALUES ($1, 'off', $2, now(), now())
             ON CONFLICT (agent_id) DO UPDATE
               SET next_attempt_at = now(), attempts = 0, last_error = NULL,
                   channel_state = CASE
                     WHEN agent_runtime.chat_composed THEN NULL ELSE 'none'
                   END,
                   intent_version = agent_runtime.intent_version + 1,
                   updated_at = now()
             RETURNING observed_state, applied_generation, attempts, last_error,
                       chat_composed, channel_state,
                       stop_reason, idle_stop_at`,
            [agentId, generation],
          );
          const updated = await client.query<{
            generation: number;
            keep_running_until: Date | null;
          }>(
            `UPDATE agents SET desired_state = $2 WHERE id = $1
             RETURNING generation, keep_running_until`,
            [agentId, desired],
          );
          // #374 — the closed stop_reason vocabulary: 'idle' only from the
          // guarded system stop; every user intent clears it. The warning
          // deadline is always cleared (the sweep republishes it). #585 — a
          // stop ends the start's clock for EVERY stop writer (route, idle
          // sweep): a later reconciler-only start classifies as 'reconcile'
          // instead of inheriting a stale intent.
          const runtimeState = await client.query<{
            stop_reason: string | null;
            idle_stop_at: Date | null;
          }>(
            `UPDATE agent_runtime
                SET stop_reason = $2,
                    idle_stop_at = NULL,
                    start_intent_at = CASE WHEN $3 = 'stopped' THEN NULL ELSE start_intent_at END,
                    start_intent_trigger = CASE WHEN $3 = 'stopped' THEN NULL ELSE start_intent_trigger END,
                    start_accepted_at = CASE WHEN $3 = 'stopped' THEN NULL ELSE start_accepted_at END
              WHERE agent_id = $1
              RETURNING stop_reason, idle_stop_at`,
            [agentId, stopReason, desired],
          );
          const runtime = upserted.rows[0];
          const row = updated.rows[0];
          const markers = runtimeState.rows[0];
          if (runtime === undefined || row === undefined || markers === undefined) {
            await client.query('ROLLBACK');
            return undefined;
          }
          await client.query('COMMIT');
          return {
            agentId,
            desiredState: desired,
            observedState: runtime.observed_state as AgentStatus,
            appliedGeneration: runtime.applied_generation,
            generation: row.generation,
            attempts: runtime.attempts,
            lastError: runtime.last_error,
            chatComposed: runtime.chat_composed,
            channelState: runtime.channel_state,
            stopReason: markers.stop_reason === 'idle' ? 'idle' : null,
            idleStopAt: markers.idle_stop_at === null ? null : markers.idle_stop_at.toISOString(),
            keepRunningUntil:
              row.keep_running_until === null ? null : row.keep_running_until.toISOString(),
            committed: true,
          };
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch {
            destroy = true;
          }
          throw err;
        }
      } finally {
        client.release(destroy ? true : undefined);
      }
    },

    // #374 — the owner keep-running switch. Clamped in SQL so the route and
    // the store share the clock (`now() + make_interval`); 0 clears. The
    // date is semantic (an expired value is off), so it serializes as ISO.
    async setKeepRunningUntil(agentId, minutes) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const result = await db.query<{ keep_running_until: Date | null }>(
        `UPDATE agents
            SET keep_running_until = CASE WHEN $2::int > 0
                  THEN now() + make_interval(mins => $2::int) ELSE NULL END,
                updated_at = now()
          WHERE id = $1
          RETURNING keep_running_until`,
        [agentId, minutes],
      );
      const row = result.rows[0];
      if (row === undefined) {
        return undefined;
      }
      return row.keep_running_until === null ? null : row.keep_running_until.toISOString();
    },

    async ensureRunning(agentId, _actor, opts) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const client = await db.connect();
      let destroy = false;
      try {
        await client.query('BEGIN');
        try {
          // Two statements, not one joined read: READ COMMITTED takes a
          // statement's snapshot when it starts, and a lock wait re-checks
          // only the row the statement LOCKED. A single `agents LEFT JOIN
          // agent_runtime ... FOR UPDATE OF a` therefore kept the pre-wait
          // view of `agent_runtime` after the racing wake ahead of it
          // committed, so both wakes read `has_runtime = false` and wrote
          // the intent (one double `woke` audit marker, two budget resets).
          // Taking the agents lock first and reading the runtime row in the
          // next statement gives that read a snapshot taken after the
          // winner committed — the burst guard then sees exactly one write.
          const locked = await client.query<{
            agent_id: string;
            desired_state: string;
            generation: number;
            keep_running_until: Date | null;
          }>(
            `SELECT a.id AS agent_id, a.desired_state, a.generation,
                    a.keep_running_until
               FROM agents a
              WHERE a.id = $1
                FOR UPDATE OF a`,
            [agentId],
          );
          const agent = locked.rows[0];
          if (agent === undefined) {
            await client.query('ROLLBACK');
            return undefined;
          }
          const runtimeResult = await client.query<{
            observed_state: string;
            applied_generation: number | null;
            attempts: number;
            last_error: string | null;
            chat_composed: boolean;
            channel_state: string | null;
            stop_reason: string | null;
            idle_stop_at: Date | null;
            stop_intent: string | null;
          }>(
            `SELECT observed_state, applied_generation, attempts, last_error,
                    chat_composed, channel_state, stop_reason, idle_stop_at,
                    stop_intent
               FROM agent_runtime
              WHERE agent_id = $1`,
            [agentId],
          );
          const runtimeRow = runtimeResult.rows[0];
          // A missing `agent_runtime` row reads as the defaults (observed
          // `off`, applied NULL, attempts 0).
          const current: LifecycleRow = {
            agent_id: agent.agent_id,
            desired_state: agent.desired_state,
            generation: agent.generation,
            observed_state: runtimeRow?.observed_state ?? 'off',
            applied_generation: runtimeRow?.applied_generation ?? null,
            attempts: runtimeRow?.attempts ?? 0,
            last_error: runtimeRow?.last_error ?? null,
            chat_composed: runtimeRow?.chat_composed ?? false,
            channel_state: runtimeRow?.channel_state ?? null,
            stop_reason: runtimeRow?.stop_reason ?? null,
            idle_stop_at: runtimeRow?.idle_stop_at ?? null,
            keep_running_until: agent.keep_running_until,
          };
          // The intent is current and the budget is not exhausted: no write,
          // no reset. This is the burst guard.
          // #462 — a marker outlives its holder's lease only until the next
          // claim clears it; while it is set a stop may be in flight, so the
          // accept must not drain either.
          if (
            current.desired_state === 'running' &&
            runtimeRow !== undefined &&
            current.attempts < opts.attemptBound
          ) {
            await client.query('ROLLBACK');
            // #462 — a live lease alone is NOT a stop claim: the stop's
            // dispatch writes the durable token under the same agents row
            // lock this read takes, so a dispatching stop is visible as the
            // token (the lock wait orders the reads). A lease without a
            // token is an observation/start/converge claim; reporting it as
            // a stop would suppress the accept's own drain and strand the
            // prompt whenever an explicit Start (not a message wake) set the
            // running intent.
            return {
              state: toLifecycleState(current),
              wrote: false,
              stopClaimed:
                runtimeRow.stop_intent !== null || runtimeRow.observed_state === 'stopping',
            };
          }
          // The same upsert/update as setDesiredState, under the already-held
          // agents lock: insert a baseline row or reset the budget, then set
          // the intent. #374 — a wake clears the sleeping markers (a
          // user-visible wake is never still "Sleeping").
          const upserted = await client.query<{
            observed_state: string;
            applied_generation: number | null;
            attempts: number;
            last_error: string | null;
            chat_composed: boolean;
            channel_state: string | null;
            stop_intent: string | null;
          }>(
            `${INTENT_UPSERT_HEAD}
             VALUES ($1, 'off', $2, now(), now())
             ON CONFLICT (agent_id) DO UPDATE
               SET next_attempt_at = now(), attempts = 0, last_error = NULL,
                   channel_state = CASE
                     WHEN agent_runtime.chat_composed THEN NULL ELSE 'none'
                   END,
                   intent_version = agent_runtime.intent_version + 1,
                   stop_reason = NULL, idle_stop_at = NULL,
                   updated_at = now()
             RETURNING observed_state, applied_generation, attempts, last_error,
                       chat_composed, channel_state, stop_intent`,
            [agentId, current.generation],
          );
          await client.query("UPDATE agents SET desired_state = 'running' WHERE id = $1", [
            agentId,
          ]);
          const runtime = upserted.rows[0];
          if (runtime === undefined) {
            await client.query('ROLLBACK');
            return undefined;
          }
          await client.query('COMMIT');
          return {
            state: {
              agentId,
              desiredState: 'running',
              observedState: runtime.observed_state as AgentStatus,
              appliedGeneration: runtime.applied_generation,
              generation: current.generation,
              attempts: runtime.attempts,
              lastError: runtime.last_error,
              chatComposed: runtime.chat_composed,
              channelState: runtime.channel_state,
              stopReason: null,
              idleStopAt: null,
              keepRunningUntil:
                current.keep_running_until === null
                  ? null
                  : current.keep_running_until.toISOString(),
            },
            wrote: true,
            // #462 — a non-NULL marker means a stop is (or was, before its
            // holder crashed) dispatching; an OBSERVED stopping sandbox is
            // the post-finish window where the token is gone but the old
            // socket may still be open. A live lease alone is not a stop (see
            // the burst path above).
            stopClaimed: runtime.stop_intent !== null || runtime.observed_state === 'stopping',
          };
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch {
            destroy = true;
          }
          throw err;
        }
      } finally {
        client.release(destroy ? true : undefined);
      }
    },

    async markStopIntent(agentId, holder, expect, token, promptGraceSince) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return { outcome: 'lost' };
      }
      const client = await db.connect();
      let destroy = false;
      try {
        await client.query('BEGIN');
        try {
          // The agents row FIRST (the accept's lock order): every message
          // accept commits its prompt under `FOR NO KEY UPDATE` on this row,
          // so the guard below either sees that committed prompt or the
          // accept's projection read sees this marker.
          const locked = await client.query<{ desired_state: string; generation: number }>(
            `SELECT a.desired_state, a.generation
               FROM agents a
              WHERE a.id = $1
                FOR UPDATE OF a`,
            [agentId],
          );
          const agent = locked.rows[0];
          if (agent === undefined) {
            await client.query('ROLLBACK');
            return { outcome: 'lost' };
          }
          const owned = await client.query<{
            intent_version: string;
            stop_reason: string | null;
          }>(
            `SELECT intent_version, stop_reason
               FROM agent_runtime
              WHERE agent_id = $1 AND lease_holder = $2
              FOR UPDATE`,
            [agentId, holder],
          );
          const runtime = owned.rows[0];
          if (runtime === undefined) {
            await client.query('ROLLBACK');
            return { outcome: 'lost' };
          }
          // The claim's intent tuple: a wake (or a same-state Start) between
          // the claim and here is what r10 aborts on; a changed generation is
          // a recreate's.
          if (
            (agent.desired_state === 'running' ? 'running' : 'stopped') !== expect.desiredState ||
            agent.generation !== expect.generation ||
            Number(runtime.intent_version) !== expect.intentVersion
          ) {
            await client.query('ROLLBACK');
            return { outcome: 'intent_moved' };
          }
          // The send is the accept's committed outbox row; the flush follows
          // the commit. Undelivered = a prompt not yet ACKed (it may already
          // be in the socket); recently delivered = an ACK inside the idle
          // sweep's own grace, whose turn may be starting. Either aborts an
          // IDLE stop. An explicit user Stop is authoritative: it proceeds and
          // the prompt stays queued for the next start (never vetoed forever
          // by a prompt that cannot ACK).
          const idleStop = runtime.stop_reason === 'idle';
          if (idleStop) {
            const prompts = await client.query<{ undelivered: boolean; recent: boolean }>(
              `SELECT
                  EXISTS (SELECT 1 FROM session_outbox o
                           WHERE o.agent_id = $1 AND o.kind = 'prompt'
                             AND o.delivered_at IS NULL) AS undelivered,
                  EXISTS (SELECT 1 FROM session_outbox o
                           WHERE o.agent_id = $1 AND o.kind = 'prompt'
                             AND o.delivered_at IS NOT NULL
                             AND o.delivered_at > $2::timestamptz) AS recent`,
              [agentId, promptGraceSince],
            );
            const evidence = prompts.rows[0];
            if (evidence === undefined || evidence.undelivered || evidence.recent) {
              await client.query('ROLLBACK');
              return { outcome: 'prompt_pending', undelivered: evidence?.undelivered ?? false };
            }
          }
          const marked = await client.query(
            `UPDATE agent_runtime
                SET stop_intent = $3, updated_at = now()
              WHERE agent_id = $1 AND lease_holder = $2`,
            [agentId, holder, token],
          );
          if ((marked.rowCount ?? 0) === 0) {
            await client.query('ROLLBACK');
            return { outcome: 'lost' };
          }
          await client.query('COMMIT');
          return { outcome: 'marked' };
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch {
            destroy = true;
          }
          throw err;
        }
      } finally {
        client.release(destroy ? true : undefined);
      }
    },

    async requestRecreate(agentId, _actor) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const client = await db.connect();
      let destroy = false;
      try {
        await client.query('BEGIN');
        try {
          // The generation bump + Agent mapping stays the shipped helper
          // (one UPDATE .. RETURNING): a vanished row yields undefined → 404.
          // Lock order: the bump locks the agents row before the runtime
          // upsert below — the store's one order (see the file header).
          const bumped = await bumpAgentGeneration(client, agentId);
          if (bumped === undefined) {
            await client.query('ROLLBACK');
            return undefined;
          }
          const result = await client.query<LifecycleRow>(
            `WITH upsert AS (
               ${INTENT_UPSERT_HEAD}
               VALUES ($1, 'off', $2, now(), now())
               ON CONFLICT (agent_id) DO UPDATE
                 SET next_attempt_at = now(), attempts = 0, last_error = NULL,
                     channel_state = CASE
                       WHEN agent_runtime.chat_composed THEN NULL ELSE 'none'
                     END,
                     intent_version = agent_runtime.intent_version + 1,
                     stop_reason = NULL, idle_stop_at = NULL,
                     updated_at = now()
               RETURNING agent_id, observed_state, applied_generation, attempts, last_error,
                         chat_composed, channel_state, stop_reason, idle_stop_at
             )
             UPDATE agents a SET desired_state = 'running'
               FROM upsert u WHERE a.id = u.agent_id
             RETURNING a.id AS agent_id, a.desired_state, a.generation, u.observed_state,
                       u.applied_generation, u.attempts, u.last_error, u.chat_composed,
                       u.channel_state, u.stop_reason, u.idle_stop_at, a.keep_running_until`,
            [agentId, bumped.generation - 1],
          );
          const row = result.rows[0];
          if (row === undefined) {
            await client.query('ROLLBACK');
            return undefined;
          }
          await client.query('COMMIT');
          return { agent: bumped, state: toLifecycleState(row) };
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch {
            destroy = true;
          }
          throw err;
        }
      } finally {
        client.release(destroy ? true : undefined);
      }
    },

    // The fail-closed pre-create marker: before the gateway call the row
    // stops claiming any composition, so a crash or a failed record after the
    // accept can only under-claim chat. One statement, no transaction: the
    // create step holds the reconciler lease that fences every other writer,
    // and the write is not an intent (no `intent_version` bump).
    async markCompositionUnknown(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return;
      }
      await db.query(
        `UPDATE agent_runtime
            SET chat_composed = false, host_start = 'exec', channel_state = NULL,
                updated_at = now()
          WHERE agent_id = $1`,
        [agentId],
      );
    },

    // The create/recreate step's accepted-request record: the composition it
    // actually composed, in ONE statement with the runtime status of that
    // accepted create (`observed_state = 'starting'`). The two can therefore
    // never diverge — a row never shows the replacement's status with the
    // previous sandbox's composition. A chat composition begins with a NULL
    // phase (an absence, so supervision settles); a terminal-only one
    // records `none`. #505 — `host_start` records whether the composed
    // canonical main process starts the host in the image (`'image'`) or the
    // reconciler's exec does (`'exec'`). The write is not an intent (no
    // `intent_version` bump, so the finish's intent guard ignores it), and
    // the create step holds the lease that fences every other writer.
    async setComposition(agentId, composition) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return;
      }
      await db.query(
        `UPDATE agent_runtime
            SET chat_composed = $2,
                host_start = $4,
                channel_state = $3,
                observed_state = 'starting',
                -- #585 — the gateway accept of THIS create/recreate, written
                -- only by an accepted record (a replay collision leaves it
                -- untouched). The start-timing line reads it.
                start_accepted_at = $5,
                -- #374 fix r2 — the run's clock starts only at the observed
                -- running transition (finishClaim); a create/recreate is not
                -- a running run yet.
                running_since = NULL,
                updated_at = now()
          WHERE agent_id = $1`,
        [
          agentId,
          composition.chatComposed,
          composition.channelState,
          composition.hostStart,
          composition.acceptedAt ?? null,
        ],
      );
    },

    // #585 — start-timing telemetry. These writes are additive metadata for
    // one log line; no lifecycle decision reads them, and a failure is the
    // caller's to warn about (it must never fail a start).
    async stampStartIntent(agentId, trigger) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return;
      }
      await db.query(
        `UPDATE agent_runtime
            SET start_intent_at = now(),
                start_intent_trigger = $2,
                start_accepted_at = NULL
          WHERE agent_id = $1
            -- A Start/wake on an ALREADY running agent is not a new start:
            -- stamping it would let a later reconciler-only restart inherit
            -- this intent and mis-attribute a long idle gap as start latency.
            AND observed_state IS DISTINCT FROM 'running'`,
        [agentId, trigger],
      );
    },

    async markStartAccepted(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return;
      }
      await db.query(`UPDATE agent_runtime SET start_accepted_at = now() WHERE agent_id = $1`, [
        agentId,
      ]);
    },

    async clearStartIntent(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return;
      }
      await db.query(
        `UPDATE agent_runtime
            SET start_intent_at = NULL,
                start_intent_trigger = NULL,
                start_accepted_at = NULL
          WHERE agent_id = $1`,
        [agentId],
      );
    },

    async discard(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return undefined;
      }
      const result = await db.query<LifecycleRow>(
        `WITH del AS (
           DELETE FROM agent_runtime WHERE agent_id = $1
           RETURNING agent_id, observed_state, applied_generation, attempts, last_error,
                     chat_composed, channel_state, stop_reason, idle_stop_at
         )
         SELECT a.id AS agent_id, a.desired_state, a.generation, d.observed_state,
                d.applied_generation, d.attempts, d.last_error, d.chat_composed,
                d.channel_state, d.stop_reason, d.idle_stop_at, a.keep_running_until
           FROM del d JOIN agents a ON a.id = d.agent_id`,
        [agentId],
      );
      const row = result.rows[0];
      return row === undefined ? undefined : toLifecycleState(row);
    },

    // The failed-DELETE restore. Lock order: the agents row first, with the
    // `FOR KEY SHARE` the insert's FK check itself needs — taking it before
    // the child insert keeps a concurrent Start/Stop (agents `FOR UPDATE`,
    // then the runtime upsert) from deadlocking: the old child-first insert
    // held the new agent_runtime row while waiting for this share lock, and
    // the Start's upsert then waited on that row (40P01).
    async restore(state) {
      const client = await db.connect();
      let destroy = false;
      try {
        await client.query('BEGIN');
        try {
          const parent = await client.query('SELECT id FROM agents WHERE id = $1 FOR KEY SHARE', [
            state.agentId,
          ]);
          if (parent.rowCount === 0) {
            // The agent row vanished between the discard and the restore (a
            // concurrent delete won): nothing to restore, the cascade will.
            await client.query('ROLLBACK');
            return;
          }
          // Neither the composition marker nor the channel phase is restored:
          // the sandbox was removed, so the row starts `chat_composed = false`
          // (the insert's default — fail-closed, no exec) with a NULL phase;
          // the next create/recreate records what it actually composes. #374 —
          // the insert omits `stop_reason`/`idle_stop_at` too: a failed delete
          // restores `off` and drops the idle reason (the sandbox is gone).
          await client.query(
            `INSERT INTO agent_runtime
               (agent_id, observed_state, applied_generation, attempts, last_error, next_attempt_at, updated_at)
             VALUES ($1, 'off', $2, $3, $4, now(), now())
             ON CONFLICT (agent_id) DO NOTHING`,
            [state.agentId, state.appliedGeneration, state.attempts, state.lastError],
          );
          await client.query('COMMIT');
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch {
            destroy = true;
          }
          throw err;
        }
      } finally {
        client.release(destroy ? true : undefined);
      }
    },

    // The upgrade seed's write. Runs on every tick until `markSeeded` — not
    // only when the table is empty — and inserts a baseline row for exactly
    // the agents that still lack one (one atomic INSERT … SELECT), so a
    // partly-seeded table converges instead of being treated as done. #373 —
    // a seeded legacy row records the composition the caller derived from
    // the agent's harness catalog declaration at upgrade time (the sandbox
    // was composed under that row; false for a missing/disabled row is
    // fail-closed), with a NULL phase so a composed row spends its grace
    // before the one ensure.
    // Lock order: every listed agents row first (id order, so two replicas
    // cannot cycle), then the runtime insert; a concurrent intent write on
    // one of these agents either committed before the locks (its row makes
    // NOT EXISTS skip it) or waits and re-applies after the seed.
    async seed(rows) {
      if (rows.length === 0) {
        return 0;
      }
      const ids = rows.map((row) => row.agentId);
      const observed = rows.map((row) => row.observedState);
      const desired = rows.map((row) => row.desiredState);
      const chatComposed = rows.map((row) => row.chatComposed);
      const client = await db.connect();
      let destroy = false;
      try {
        await client.query('BEGIN');
        try {
          await client.query(
            'SELECT id FROM agents WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
            [ids],
          );
          // Only rows this statement inserted have their `desired_state`
          // written, so an intent that won the race is never clobbered.
          // rowCount = the UPDATE's affected rows = exactly the inserted rows.
          const result = await client.query(
            `WITH ins AS (
               INSERT INTO agent_runtime
                 (agent_id, observed_state, applied_generation, chat_composed,
                  next_attempt_at, updated_at, running_since)
               SELECT s.id, s.observed, a.generation, s.chat_composed, now(), now(),
                      CASE WHEN s.observed = 'running' THEN now() ELSE NULL END
                 FROM unnest($1::uuid[], $2::text[], $4::boolean[])
                        AS s(id, observed, chat_composed)
                 JOIN agents a ON a.id = s.id
                WHERE NOT EXISTS (SELECT 1 FROM agent_runtime ar WHERE ar.agent_id = s.id)
               ON CONFLICT (agent_id) DO NOTHING
               RETURNING agent_id
             )
             UPDATE agents a
                SET desired_state = s.desired
               FROM unnest($1::uuid[], $3::text[]) AS s(id, desired)
              WHERE a.id = s.id
                AND a.id IN (SELECT agent_id FROM ins)`,
            [ids, observed, desired, chatComposed],
          );
          await client.query('COMMIT');
          return result.rowCount ?? 0;
        } catch (err) {
          try {
            await client.query('ROLLBACK');
          } catch {
            destroy = true;
          }
          throw err;
        }
      } finally {
        client.release(destroy ? true : undefined);
      }
    },
  };
}
