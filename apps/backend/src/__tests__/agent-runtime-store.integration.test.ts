// #375 — the message wake's store guard against real PostgreSQL (the CI
// postgres:16 job provides TEST_DATABASE_URL; locally the suite skips when it
// is unset). New file so #372's reconciler suite is not edited while #373/#376
// are in flight. The cases pin the burst guard: one intent write and one
// failure-budget reset per transition, never per message.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { readStartTiming } from '../agents/start-timing.js';
import {
  bindAgentRuntimeStore,
  bindIdleStore,
  createAgent,
  enqueueOutbox,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { claimDueAgents, finishClaim } from '../reconciler/lease.js';
import {
  createTestSchema,
  describeWithDatabase,
  type TestSchema,
} from './helpers/test-database.js';

const ACTOR = { type: 'user', sub: 'alice' } as const;

async function setup(): Promise<{ s: TestSchema; pool: Pool; agentId: string }> {
  const s = await createTestSchema();
  const pool = s.createPool(4);
  await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
  await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
  const agentId = randomUUID();
  await createAgent(pool, {
    id: agentId,
    name: `agent-${agentId.slice(0, 8)}`,
    description: '',
    ownerSub: 'alice',
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: `agent-${agentId}`,
    sharedVolumeName: null,
  });
  return { s, pool, agentId };
}

async function runtimeRow(
  pool: Pool,
  agentId: string,
): Promise<Record<string, unknown> | undefined> {
  const result = await pool.query('SELECT * FROM agent_runtime WHERE agent_id = $1', [agentId]);
  return result.rows[0] as Record<string, unknown> | undefined;
}

async function desiredState(pool: Pool, agentId: string): Promise<string | undefined> {
  const result = await pool.query<{ desired_state: string }>(
    'SELECT desired_state FROM agents WHERE id = $1',
    [agentId],
  );
  return result.rows[0]?.desired_state;
}

describeWithDatabase('agent runtime store — ensureRunning (#375)', () => {
  it('writes the running intent for a stopped agent, then a second call is a no-op', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      const first = await store.ensureRunning(agentId, ACTOR, { attemptBound: 8 });
      expect(first?.state.desiredState).toBe('running');
      expect(first?.state.observedState).toBe('off');
      expect(first?.state.attempts).toBe(0);
      expect(first?.wrote).toBe(true);
      expect(await desiredState(pool, agentId)).toBe('running');
      const inserted = await runtimeRow(pool, agentId);
      expect(inserted).toBeDefined();
      expect(inserted?.attempts).toBe(0);
      expect(inserted?.last_error).toBeNull();

      const before = await runtimeRow(pool, agentId);
      const second = await store.ensureRunning(agentId, ACTOR, { attemptBound: 8 });
      expect(second?.state.desiredState).toBe('running');
      // #375 — the burst guard's no-op: no write, so no audit marker.
      expect(second?.wrote).toBe(false);
      // The burst guard: no intent write, no budget/timestamp touch.
      const after = await runtimeRow(pool, agentId);
      expect(after?.attempts).toBe(before?.attempts);
      expect(after?.next_attempt_at).toEqual(before?.next_attempt_at);
      expect(after?.updated_at).toEqual(before?.updated_at);
    } finally {
      await s.drop();
    }
  });

  it('resets an exhausted failure budget once, then holds the no-op', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      // A row mid-run: desired running, the budget spent, the backoff at one
      // hour (the loop's ceiling).
      await store.setDesiredState(agentId, 'running', ACTOR);
      await pool.query(
        `UPDATE agent_runtime
            SET attempts = 8, last_error = 'agent_runtime_failed',
                next_attempt_at = now() + interval '1 hour'
          WHERE agent_id = $1`,
        [agentId],
      );
      const first = await store.ensureRunning(agentId, ACTOR, { attemptBound: 8 });
      expect(first?.state.attempts).toBe(0);
      expect(first?.state.lastError).toBeNull();
      expect(first?.wrote).toBe(true);
      const reset = await runtimeRow(pool, agentId);
      expect(reset?.attempts).toBe(0);
      expect(reset?.last_error).toBeNull();
      expect(new Date(reset?.next_attempt_at as string).getTime()).toBeLessThanOrEqual(Date.now());

      const before = await runtimeRow(pool, agentId);
      const second = await store.ensureRunning(agentId, ACTOR, { attemptBound: 8 });
      expect(second?.state.attempts).toBe(0);
      expect(second?.wrote).toBe(false);
      const after = await runtimeRow(pool, agentId);
      expect(after?.attempts).toBe(before?.attempts);
      expect(after?.next_attempt_at).toEqual(before?.next_attempt_at);
      expect(after?.updated_at).toEqual(before?.updated_at);
    } finally {
      await s.drop();
    }
  });

  it('returns undefined for an unknown agent id and writes nothing', async () => {
    const { s, pool } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      await expect(
        store.ensureRunning(randomUUID(), ACTOR, { attemptBound: 8 }),
      ).resolves.toBeUndefined();
      const count = await pool.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM agent_runtime',
      );
      expect(count.rows[0]?.n).toBe('0');
    } finally {
      await s.drop();
    }
  });

  it('two concurrent wakes on a stopped agent write one row, one intent', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      // Deterministic interleaving (#375): hold the agents row so both wakes
      // take their burst-guard snapshot before the winner can commit, then
      // release it. The loser's first statement snapshot therefore predates
      // the winner's `agent_runtime` row — the window a bare Promise.all only
      // hits by timing (CI caught the double write that way). The guard must
      // re-read the runtime row after its agents lock, not through the same
      // joined statement.
      const blocker = await pool.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT 1 FROM agents WHERE id = $1 FOR UPDATE', [agentId]);
        const race = Promise.all([
          store.ensureRunning(agentId, ACTOR, { attemptBound: 8 }),
          store.ensureRunning(agentId, ACTOR, { attemptBound: 8 }),
        ]);
        await vi.waitFor(
          async () => {
            const waiting = await pool.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE wait_event_type = 'Lock'
                  AND query LIKE
                    '%SELECT a.id AS agent_id, a.desired_state, a.generation,%FOR UPDATE OF a%'`,
            );
            expect(waiting.rows[0]?.n).toBeGreaterThanOrEqual(2);
          },
          { timeout: 5_000 },
        );
        await blocker.query('COMMIT');
        const results = await race;
        expect(results.every((result) => result?.state.desiredState === 'running')).toBe(true);
        // #375 — exactly one of the two racing calls committed the intent.
        expect(results.filter((result) => result?.wrote === true)).toHaveLength(1);
        expect(await desiredState(pool, agentId)).toBe('running');
        const rows = await pool.query<{ attempts: number }>(
          'SELECT attempts FROM agent_runtime WHERE agent_id = $1',
          [agentId],
        );
        expect(rows.rows).toHaveLength(1);
        expect(rows.rows[0]?.attempts).toBe(0);
      } finally {
        // A throw before COMMIT leaves the blocker's transaction open; a
        // rollback mid-transaction is a notice, never an error.
        await blocker.query('ROLLBACK');
        blocker.release();
      }
    } finally {
      await s.drop();
    }
  });
});

// #374 — the guarded system stop (#374, M26 26.3; ADR-018 amendment). The
// sweep's evidence is read-only; the intent's commit re-checks the volatile
// conditions under the agents row lock, so one writer commits across
// sweeps/replicas and a moved row writes nothing.
describeWithDatabase('agent runtime store — guarded idle stop (#374)', () => {
  const IDLE_SINCE = new Date(Date.now() - 60_000);
  // #374 fix r2 — the published, arrived warning deadline the sweep acts on.
  const WARN_UNTIL = new Date(Date.now() - 30_000);
  const SYSTEM = { type: 'system', reason: 'idle' } as const;
  // The prompt grace is an hour back: no prompt ack can sit inside it in the
  // ordinary cases; a case that wants a grace arranges its own timestamps.
  // A live turn marker never ages (fix r4), so the guard has no turn cutoff.
  const GUARD = {
    idleSince: IDLE_SINCE,
    promptGraceSince: new Date(Date.now() - 3_600_000),
    warnUntil: WARN_UNTIL,
    attached: () => false,
    lastDetachedAt: () => undefined,
  };

  async function runningQuiet(pool: Pool, agentId: string): Promise<void> {
    const store = bindAgentRuntimeStore(pool);
    await store.setDesiredState(agentId, 'running', ACTOR);
    await pool.query(
      `UPDATE agent_runtime SET observed_state = 'running', applied_generation = 1,
              attempts = 2, next_attempt_at = now(), idle_stop_at = $2
        WHERE agent_id = $1`,
      [agentId, WARN_UNTIL],
    );
    // Idempotent: a case that re-arranges a quiet row after a stop calls this
    // again, and one agent has exactly one status row (#374).
    await pool.query(
      `INSERT INTO agent_status (agent_id, session_state, seen_at, last_activity_at)
       VALUES ($1, 'idle', now(), $2)
       ON CONFLICT (agent_id) DO UPDATE
         SET session_state = EXCLUDED.session_state,
             seen_at = EXCLUDED.seen_at,
             last_activity_at = EXCLUDED.last_activity_at`,
      [agentId, IDLE_SINCE],
    );
  }

  async function sessionRow(pool: Pool, agentId: string): Promise<string> {
    const sessionId = randomUUID();
    await pool.query('INSERT INTO sessions (id, agent_id, created_by) VALUES ($1, $2, $3)', [
      sessionId,
      agentId,
      'alice',
    ]);
    return sessionId;
  }

  it('commits with a quiet row: desired stopped, stop_reason idle, deadline cleared, budget reset', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await runningQuiet(pool, agentId);
      const store = bindAgentRuntimeStore(pool);
      const result = await store.setDesiredState(agentId, 'stopped', SYSTEM, GUARD);
      expect(result?.committed).toBe(true);
      expect(result?.stopReason).toBe('idle');
      expect(result?.idleStopAt).toBeNull();
      expect(await desiredState(pool, agentId)).toBe('stopped');
      const row = await runtimeRow(pool, agentId);
      expect(row?.stop_reason).toBe('idle');
      expect(row?.idle_stop_at).toBeNull();
      expect(row?.attempts).toBe(0);
      expect(new Date(row?.next_attempt_at as string).getTime()).toBeLessThanOrEqual(Date.now());
    } finally {
      await s.drop();
    }
  });

  // #510 — the live 0.9.0 defect: agent_status/agent_runtime timestamps carry
  // microseconds, the sweep's evidence is a JS Date (milliseconds), and the
  // guard compared the raw column against that truncated value. A row whose
  // value IS the stamp therefore read as "moved" on every sweep and the stop
  // silently rolled back (six agents stayed running hours past `idle_stop_at`).
  it('commits when the evidence timestamps carry sub-millisecond precision (#510)', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await runningQuiet(pool, agentId);
      // One microsecond stamp shared by last_activity_at and running_since,
      // so the sweep's idleSince is exactly its millisecond truncation.
      await pool.query(
        `UPDATE agent_status
            SET last_activity_at = date_trunc('second', now()) - interval '60 seconds'
                                 + interval '288078 microseconds'
          WHERE agent_id = $1`,
        [agentId],
      );
      await pool.query(
        `UPDATE agent_runtime
            SET running_since = (SELECT last_activity_at FROM agent_status WHERE agent_id = $1)
          WHERE agent_id = $1`,
        [agentId],
      );
      const candidate = (await bindIdleStore(pool).listIdleCandidates(8)).find(
        (entry) => entry.agentId === agentId,
      );
      expect(candidate?.lastActivityAt?.getMilliseconds()).toBe(288);
      const idleSince = candidate?.lastActivityAt;
      expect(idleSince).toBeDefined();
      const store = bindAgentRuntimeStore(pool);
      const result = await store.setDesiredState(agentId, 'stopped', SYSTEM, {
        ...GUARD,
        idleSince: idleSince as Date,
      });
      expect(result?.committed).toBe(true);
      expect(result?.stopReason).toBe('idle');
      expect(await desiredState(pool, agentId)).toBe('stopped');
    } finally {
      await s.drop();
    }
  });

  it('aborts (committed false, nothing written) when the row moved', async () => {
    for (const condition of [
      'undelivered prompt',
      'requested permission',
      'newer activity',
      'future keep-running',
      'already stopped',
      'active turn in another session',
      'restarted since the sweep',
      'warning deadline cleared',
    ] as const) {
      const { s, pool, agentId } = await setup();
      try {
        await runningQuiet(pool, agentId);
        if (condition === 'undelivered prompt') {
          const sessionId = await sessionRow(pool, agentId);
          // The store's enqueue is the only writer: it assigns `accept_seq`
          // under the session row lock (migration 030, #375).
          await enqueueOutbox(pool, {
            agentId,
            sessionId,
            kind: 'prompt',
            payload: { kind: 'prompt', sessionId, text: 'undelivered' },
            createdBy: 'alice',
          });
        } else if (condition === 'requested permission') {
          const sessionId = await sessionRow(pool, agentId);
          await pool.query(
            `INSERT INTO session_permission_requests
               (session_id, request_id, agent_id, options, expires_at)
             VALUES ($1, 'r1', $2, '{allow_once}'::text[], now() + interval '5 minutes')`,
            [sessionId, agentId],
          );
        } else if (condition === 'newer activity') {
          await pool.query('UPDATE agent_status SET last_activity_at = $2 WHERE agent_id = $1', [
            agentId,
            new Date(),
          ]);
        } else if (condition === 'future keep-running') {
          await pool.query(
            "UPDATE agents SET keep_running_until = now() + interval '10 minutes' WHERE id = $1",
            [agentId],
          );
        } else if (condition === 'active turn in another session') {
          // Session B's last word is idle (the store's row says quiet); the
          // turn running in session A is only visible in the lifecycle log.
          const sessionId = await sessionRow(pool, agentId);
          await pool.query(
            `INSERT INTO session_events (session_id, seq, host_event_id, type, payload)
             VALUES ($1, 1, 'turn-1', 'lifecycle', '{"state":"turn_started"}'::jsonb)`,
            [sessionId],
          );
          await pool.query('UPDATE sessions SET next_seq = 2 WHERE id = $1', [sessionId]);
        } else if (condition === 'restarted since the sweep') {
          await pool.query('UPDATE agent_runtime SET running_since = now() WHERE agent_id = $1', [
            agentId,
          ]);
        } else if (condition === 'warning deadline cleared') {
          await pool.query('UPDATE agent_runtime SET idle_stop_at = NULL WHERE agent_id = $1', [
            agentId,
          ]);
        } else {
          await pool.query("UPDATE agents SET desired_state = 'stopped' WHERE id = $1", [agentId]);
        }
        const store = bindAgentRuntimeStore(pool);
        const result = await store.setDesiredState(agentId, 'stopped', SYSTEM, GUARD);
        expect(result?.committed, condition).toBe(false);
        if (condition !== 'already stopped') {
          expect(await desiredState(pool, agentId), condition).toBe('running');
        }
        const row = await runtimeRow(pool, agentId);
        expect(row?.stop_reason, condition).toBeNull();
        if (condition === 'warning deadline cleared') {
          expect(row?.idle_stop_at, condition).toBeNull();
        } else {
          expect(row?.idle_stop_at, condition).toEqual(WARN_UNTIL);
        }
      } finally {
        await s.drop();
      }
    }
  });

  it('a prompt acked inside the grace window aborts; an aged ack still stops (fix r1)', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await runningQuiet(pool, agentId);
      const sessionId = await sessionRow(pool, agentId);
      const promptId = randomUUID();
      // The host acked the prompt five seconds ago: its first `working`
      // status event may still be in flight, so the stop must abort.
      await enqueueOutbox(pool, {
        id: promptId,
        agentId,
        sessionId,
        kind: 'prompt',
        payload: { kind: 'prompt', sessionId, text: 'acked' },
        createdBy: 'alice',
      });
      await pool.query(
        "UPDATE session_outbox SET delivered_at = now() - interval '5 seconds' WHERE id = $1",
        [promptId],
      );
      const store = bindAgentRuntimeStore(pool);
      const guard = { ...GUARD, promptGraceSince: new Date(Date.now() - 60_000) };
      const fresh = await store.setDesiredState(agentId, 'stopped', SYSTEM, guard);
      expect(fresh?.committed).toBe(false);
      expect(await desiredState(pool, agentId)).toBe('running');
      expect((await runtimeRow(pool, agentId))?.stop_reason).toBeNull();

      // The same ack aged out of the twice-per-sweep window without any
      // state-word change: a genuinely abandoned turn still stops.
      await pool.query(
        "UPDATE session_outbox SET delivered_at = now() - interval '2 hours' WHERE id = $1",
        [promptId],
      );
      const aged = await store.setDesiredState(agentId, 'stopped', SYSTEM, guard);
      expect(aged?.committed).toBe(true);
      expect(aged?.stopReason).toBe('idle');
      expect(await desiredState(pool, agentId)).toBe('stopped');
    } finally {
      await s.drop();
    }
  });

  it('a live turn_started blocks regardless of age and a replay ACK (fix r4)', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await runningQuiet(pool, agentId);
      const sessionId = await sessionRow(pool, agentId);
      // A channel reconnect replay-ACKs the prompt (the outbox looks
      // delivered, long outside the prompt grace) while the ACP turn is still
      // running: the turn marker is the only live evidence. It must never age
      // out — a long turn is never stopped. The failed-turn case is closed at
      // the source: host.ts emits `turn_ended` on a recoverable prompt
      // failure (fix r3).
      const prompt = await enqueueOutbox(pool, {
        agentId,
        sessionId,
        kind: 'prompt',
        payload: { kind: 'prompt', sessionId, text: 'replayed' },
        createdBy: 'alice',
      });
      await pool.query(
        "UPDATE session_outbox SET delivered_at = now() - interval '2 hours' WHERE id = $1",
        [prompt.id],
      );
      await pool.query(
        `INSERT INTO session_events (session_id, seq, host_event_id, type, payload, created_at)
         VALUES ($1, 1, 'turn-live', 'lifecycle', '{"state":"turn_started"}'::jsonb,
                 now() - interval '2 hours')`,
        [sessionId],
      );
      await pool.query('UPDATE sessions SET next_seq = 2 WHERE id = $1', [sessionId]);
      const store = bindAgentRuntimeStore(pool);
      const result = await store.setDesiredState(agentId, 'stopped', SYSTEM, GUARD);
      expect(result?.committed).toBe(false);
      expect(await desiredState(pool, agentId)).toBe('running');
      expect((await runtimeRow(pool, agentId))?.stop_reason).toBeNull();
    } finally {
      await s.drop();
    }
  });

  it('a failed turn (turn_ended) stops (fix r3/r4)', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await runningQuiet(pool, agentId);
      const sessionId = await sessionRow(pool, agentId);
      await pool.query(
        `INSERT INTO session_events (session_id, seq, host_event_id, type, payload, created_at)
         VALUES ($1, 1, 'turn-failed-start', 'lifecycle', '{"state":"turn_started"}'::jsonb,
                 now() - interval '10 minutes'),
                ($1, 2, 'turn-failed-end', 'lifecycle', '{"state":"turn_ended"}'::jsonb,
                 now() - interval '9 minutes')`,
        [sessionId],
      );
      await pool.query('UPDATE sessions SET next_seq = 3 WHERE id = $1', [sessionId]);
      const store = bindAgentRuntimeStore(pool);
      const result = await store.setDesiredState(agentId, 'stopped', SYSTEM, GUARD);
      expect(result?.committed).toBe(true);
      expect(result?.stopReason).toBe('idle');
      expect(await desiredState(pool, agentId)).toBe('stopped');
    } finally {
      await s.drop();
    }
  });

  it('an abandoned turn ended by a host restart stops; a new live turn blocks (fix r5)', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await runningQuiet(pool, agentId);
      const sessionId = await sessionRow(pool, agentId);
      // The booted host ends the turn the crashed incarnation left open with
      // `turn_ended` reason `host_restart` (the same append the host makes
      // from its journal at boot): the guarded stop commits.
      await pool.query(
        `INSERT INTO session_events (session_id, seq, host_event_id, type, payload, created_at)
         VALUES ($1, 1, 'turn-abandoned-start', 'lifecycle',
                 '{"state":"turn_started"}'::jsonb, now() - interval '10 minutes'),
                ($1, 2, 'turn-abandoned-end', 'lifecycle',
                 '{"state":"turn_ended","reason":"host_restart"}'::jsonb,
                 now() - interval '9 minutes')`,
        [sessionId],
      );
      await pool.query('UPDATE sessions SET next_seq = 3 WHERE id = $1', [sessionId]);
      const store = bindAgentRuntimeStore(pool);
      const stopped = await store.setDesiredState(agentId, 'stopped', SYSTEM, GUARD);
      expect(stopped?.committed).toBe(true);
      expect(stopped?.stopReason).toBe('idle');

      // The new incarnation starts a live turn: the same guard must abort,
      // never ageing the marker out.
      await runningQuiet(pool, agentId);
      await pool.query(
        `INSERT INTO session_events (session_id, seq, host_event_id, type, payload)
         VALUES ($1, 3, 'turn-new-live', 'lifecycle', '{"state":"turn_started"}'::jsonb)`,
        [sessionId],
      );
      await pool.query('UPDATE sessions SET next_seq = 4 WHERE id = $1', [sessionId]);
      const blocked = await store.setDesiredState(agentId, 'stopped', SYSTEM, GUARD);
      expect(blocked?.committed).toBe(false);
      expect(await desiredState(pool, agentId)).toBe('running');
      expect((await runtimeRow(pool, agentId))?.stop_reason).toBeNull();
    } finally {
      await s.drop();
    }
  });

  it('a stale host_restart end cannot close a newer live turn (fix r6)', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await runningQuiet(pool, agentId);
      const sessionId = await sessionRow(pool, agentId);
      // The current incarnation's live turn.
      await pool.query(
        `INSERT INTO session_events (session_id, seq, host_event_id, type, payload)
         VALUES ($1, 1, 'inc-b-start', 'lifecycle',
                 '{"state":"turn_started","hostId":"inc-b"}'::jsonb)`,
        [sessionId],
      );
      // The previous incarnation's boot end, delivered late: a higher seq than
      // the live start, but it names the dead incarnation.
      await pool.query(
        `INSERT INTO session_events (session_id, seq, host_event_id, type, payload)
         VALUES ($1, 2, 'inc-a-end', 'lifecycle',
                 '{"state":"turn_ended","reason":"host_restart","hostId":"inc-a"}'::jsonb)`,
        [sessionId],
      );
      await pool.query('UPDATE sessions SET next_seq = 3 WHERE id = $1', [sessionId]);
      const store = bindAgentRuntimeStore(pool);
      const blocked = await store.setDesiredState(agentId, 'stopped', SYSTEM, GUARD);
      expect(blocked?.committed).toBe(false);
      expect(await desiredState(pool, agentId)).toBe('running');
      expect((await runtimeRow(pool, agentId))?.stop_reason).toBeNull();

      // The live turn's own end closes it; the stale end above changes nothing.
      await pool.query(
        `INSERT INTO session_events (session_id, seq, host_event_id, type, payload)
         VALUES ($1, 3, 'inc-b-end', 'lifecycle',
                 '{"state":"turn_ended","reason":"end_turn","hostId":"inc-b"}'::jsonb)`,
        [sessionId],
      );
      await pool.query('UPDATE sessions SET next_seq = 4 WHERE id = $1', [sessionId]);
      const stopped = await store.setDesiredState(agentId, 'stopped', SYSTEM, GUARD);
      expect(stopped?.committed).toBe(true);
      expect(stopped?.stopReason).toBe('idle');
    } finally {
      await s.drop();
    }
  });

  it('an in-process terminal attach at the guard aborts the write (fix r1)', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await runningQuiet(pool, agentId);
      const store = bindAgentRuntimeStore(pool);
      let calls = 0;
      const result = await store.setDesiredState(agentId, 'stopped', SYSTEM, {
        ...GUARD,
        attached: () => {
          calls += 1;
          return true;
        },
      });
      expect(result?.committed).toBe(false);
      expect(calls).toBe(1);
      expect(await desiredState(pool, agentId)).toBe('running');
      expect((await runtimeRow(pool, agentId))?.stop_reason).toBeNull();
    } finally {
      await s.drop();
    }
  });

  it('fix r7: a prompt committed under the lock wait blocks the write', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await runningQuiet(pool, agentId);
      const sessionId = await sessionRow(pool, agentId);
      const store = bindAgentRuntimeStore(pool);
      // The message's transaction: its outbox row is uncommitted and holds
      // the outbox FK's key-share lock on the agents row. A one-statement
      // guard would take its snapshot here, wait on that lock, and keep the
      // pre-wait view — the prompt would stay invisible. The guard locks
      // first and reads second, so the committed prompt aborts the write.
      const message = await pool.connect();
      const probe = s.createPool(1);
      let committed = false;
      try {
        const pid = await message.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        const blockerPid = pid.rows[0]?.pid;
        expect(blockerPid).toBeDefined();
        await message.query('BEGIN');
        await enqueueOutbox(message, {
          agentId,
          sessionId,
          kind: 'prompt',
          payload: { kind: 'prompt', sessionId, text: 'queued' },
          createdBy: 'alice',
        });
        const stopping = store.setDesiredState(agentId, 'stopped', SYSTEM, GUARD);
        // Deterministic interleaving: commit only once the stop provably
        // waits on this transaction's lock, so its guard snapshot predates
        // the prompt's commit. (A bare race may commit the prompt before the
        // guard's snapshot, which the old one-statement form also handled.)
        await vi.waitFor(
          async () => {
            const blocked = await probe.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE $1::int = ANY (pg_blocking_pids(pid))`,
              [blockerPid],
            );
            expect(blocked.rows[0]?.n).toBeGreaterThan(0);
          },
          { timeout: 5_000 },
        );
        await message.query('COMMIT');
        committed = true;
        const result = await stopping;
        expect(result?.committed).toBe(false);
        expect(await desiredState(pool, agentId)).toBe('running');
        expect((await runtimeRow(pool, agentId))?.stop_reason).toBeNull();
      } finally {
        if (!committed) {
          await message.query('ROLLBACK').catch(() => {});
        }
        message.release();
      }
    } finally {
      await s.drop();
    }
  });

  it('fix r7: a detach after the idle-since aborts; an older detach still stops', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await runningQuiet(pool, agentId);
      const store = bindAgentRuntimeStore(pool);
      // A terminal attached and dropped after the sweep's idle-since stamp:
      // the socket count is zero again, so only the stamp shows the visit,
      // and the fresh period starts there.
      const fresh = {
        ...GUARD,
        lastDetachedAt: () => new Date(GUARD.idleSince.getTime() + 60_000),
      };
      const blocked = await store.setDesiredState(agentId, 'stopped', SYSTEM, fresh);
      expect(blocked?.committed).toBe(false);
      expect(await desiredState(pool, agentId)).toBe('running');
      expect((await runtimeRow(pool, agentId))?.stop_reason).toBeNull();

      // A detach before the stamp is already part of the sweep's clock.
      const older = {
        ...GUARD,
        lastDetachedAt: () => new Date(GUARD.idleSince.getTime() - 60_000),
      };
      const stopped = await store.setDesiredState(agentId, 'stopped', SYSTEM, older);
      expect(stopped?.committed).toBe(true);
      expect(stopped?.stopReason).toBe('idle');
    } finally {
      await s.drop();
    }
  });

  it('a vanished row answers undefined', async () => {
    const { s, pool } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      await expect(
        store.setDesiredState(randomUUID(), 'stopped', SYSTEM, GUARD),
      ).resolves.toBeUndefined();
    } finally {
      await s.drop();
    }
  });

  it('two concurrent guarded writes commit exactly once', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await runningQuiet(pool, agentId);
      const store = bindAgentRuntimeStore(pool);
      const results = await Promise.all([
        store.setDesiredState(agentId, 'stopped', SYSTEM, GUARD),
        store.setDesiredState(agentId, 'stopped', SYSTEM, GUARD),
      ]);
      expect(results.filter((state) => state?.committed === true)).toHaveLength(1);
      expect(results.filter((state) => state?.committed === false)).toHaveLength(1);
      const count = await pool.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM agent_runtime WHERE agent_id = $1 AND stop_reason = 'idle'",
        [agentId],
      );
      expect(count.rows[0]?.n).toBe('1');
    } finally {
      await s.drop();
    }
  });

  it('every user intent clears stop_reason; a wake and a recreate clear it too', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      await runningQuiet(pool, agentId);
      await store.setDesiredState(agentId, 'stopped', SYSTEM, GUARD);
      const slept = await store.get(agentId);
      expect(slept?.stopReason).toBe('idle');

      await store.setDesiredState(agentId, 'stopped', ACTOR);
      expect((await store.get(agentId))?.stopReason).toBeNull();

      // A wake clears a fresh idle reason.
      await runningQuiet(pool, agentId);
      await store.setDesiredState(agentId, 'stopped', SYSTEM, GUARD);
      expect((await store.get(agentId))?.stopReason).toBe('idle');
      await store.ensureRunning(agentId, ACTOR, { attemptBound: 8 });
      expect((await store.get(agentId))?.stopReason).toBeNull();

      // A recreate clears it as well.
      await store.setDesiredState(agentId, 'stopped', SYSTEM, GUARD);
      await store.requestRecreate(agentId, ACTOR);
      expect((await store.get(agentId))?.stopReason).toBeNull();
    } finally {
      await s.drop();
    }
  });

  it('the upgrade seed inserts a NULL stop_reason', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      await store.seed([
        { agentId, observedState: 'off', desiredState: 'stopped', chatComposed: false },
      ]);
      const row = await runtimeRow(pool, agentId);
      expect(row?.stop_reason).toBeNull();
      expect(row?.idle_stop_at).toBeNull();
    } finally {
      await s.drop();
    }
  });

  it('the upgrade seed writes the derived chat composition with a NULL phase', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      await store.seed([
        { agentId, observedState: 'running', desiredState: 'running', chatComposed: true },
      ]);
      const row = await runtimeRow(pool, agentId);
      expect(row?.chat_composed).toBe(true);
      // The seed starts the absence: supervision spends its grace, then the
      // one ensure.
      expect(row?.channel_state).toBeNull();
    } finally {
      await s.drop();
    }
  });

  it('setKeepRunningUntil sets a future expiry, clears with 0, and a past value never blocks', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      const future = await store.setKeepRunningUntil(agentId, 60);
      expect(future).not.toBeNull();
      expect(new Date(future as string).getTime()).toBeGreaterThan(Date.now());
      await expect(store.setKeepRunningUntil(agentId, 0)).resolves.toBeNull();
      await expect(store.setKeepRunningUntil(randomUUID(), 60)).resolves.toBeUndefined();

      await runningQuiet(pool, agentId);
      await pool.query(
        "UPDATE agents SET keep_running_until = now() - interval '1 minute' WHERE id = $1",
        [agentId],
      );
      const result = await store.setDesiredState(agentId, 'stopped', SYSTEM, GUARD);
      expect(result?.committed).toBe(true);
    } finally {
      await s.drop();
    }
  });
});

describeWithDatabase('agent runtime store — stop-intent marker (#462)', () => {
  const SYSTEM = { type: 'system', reason: 'idle' } as const;
  const HOLDER = 'reconciler-462';
  const DAY = 24 * 60 * 60 * 1000;

  /** A dispatched-stop candidate: desired stopped, observed running. */
  async function stoppedRunning(pool: Pool, agentId: string): Promise<void> {
    const store = bindAgentRuntimeStore(pool);
    await store.setDesiredState(agentId, 'stopped', SYSTEM);
    await pool.query(
      `UPDATE agent_runtime
          SET observed_state = 'running', applied_generation = 1, attempts = 0,
              next_attempt_at = now(), stop_intent = NULL
        WHERE agent_id = $1`,
      [agentId],
    );
    await pool.query(
      `UPDATE agent_runtime SET lease_holder = $2,
              lease_expires_at = now() + interval '60 seconds'
        WHERE agent_id = $1`,
      [agentId, HOLDER],
    );
  }

  async function expectation(
    pool: Pool,
    agentId: string,
  ): Promise<{ desiredState: 'running' | 'stopped'; generation: number; intentVersion: number }> {
    const result = await pool.query<{
      desired_state: string;
      generation: number;
      intent_version: string;
    }>(
      `SELECT a.desired_state, a.generation, ar.intent_version
         FROM agents a JOIN agent_runtime ar ON ar.agent_id = a.id
        WHERE a.id = $1`,
      [agentId],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error('missing runtime row');
    return {
      desiredState: row.desired_state === 'running' ? 'running' : 'stopped',
      generation: row.generation,
      intentVersion: Number(row.intent_version),
    };
  }

  async function sessionRow(pool: Pool, agentId: string): Promise<string> {
    const sessionId = randomUUID();
    await pool.query('INSERT INTO sessions (id, agent_id, created_by) VALUES ($1, $2, $3)', [
      sessionId,
      agentId,
      'alice',
    ]);
    return sessionId;
  }

  it('writes the token under a live lease; the next claim keeps the hint until its finish clears it', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await stoppedRunning(pool, agentId);
      const store = bindAgentRuntimeStore(pool);
      const expect1 = await expectation(pool, agentId);
      await expect(
        store.markStopIntent(agentId, HOLDER, expect1, 'tok-1', new Date(Date.now() - DAY)),
      ).resolves.toEqual({ outcome: 'marked' });
      expect((await runtimeRow(pool, agentId))?.stop_intent).toBe('tok-1');

      // A crashed holder's expired lease: the next claim re-decides the row
      // but KEEPS the token (the accept must stay `stopping` while it
      // observes); its finish clears it.
      await pool.query(
        `UPDATE agent_runtime SET lease_expires_at = now() - interval '1 second'
          WHERE agent_id = $1`,
        [agentId],
      );
      const claimed = await claimDueAgents(pool, { holder: 'reconciler-next' });
      expect(claimed).toHaveLength(1);
      expect(claimed[0]?.stopIntentPending).toBe(true);
      expect((await runtimeRow(pool, agentId))?.stop_intent).toBe('tok-1');
      const claimedRow = claimed[0];
      if (claimedRow === undefined) throw new Error('missing claim');
      await finishClaim(
        pool,
        agentId,
        'reconciler-next',
        {
          desiredState: claimedRow.desiredState,
          generation: claimedRow.generation,
          attempts: claimedRow.attempts,
          intentVersion: claimedRow.intentVersion,
        },
        {
          observedState: 'running',
          attempts: 'keep',
          lastError: null,
          channelState: 'connected',
          nextAttemptAt: new Date(Date.now() + 5_000),
        },
      );
      expect((await runtimeRow(pool, agentId))?.stop_intent).toBeNull();
    } finally {
      await s.drop();
    }
  });

  it('refuses a moved intent and a wrong holder without writing the token', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await stoppedRunning(pool, agentId);
      const store = bindAgentRuntimeStore(pool);
      const expected = await expectation(pool, agentId);
      await expect(
        store.markStopIntent(agentId, 'other-holder', expected, 'tok', new Date(Date.now() - DAY)),
      ).resolves.toEqual({ outcome: 'lost' });
      // A wake committed between the claim and the dispatch.
      await bindAgentRuntimeStore(pool).ensureRunning(agentId, ACTOR, { attemptBound: 8 });
      await expect(
        store.markStopIntent(agentId, HOLDER, expected, 'tok', new Date(Date.now() - DAY)),
      ).resolves.toEqual({ outcome: 'intent_moved' });
      expect((await runtimeRow(pool, agentId))?.stop_intent).toBeNull();
    } finally {
      await s.drop();
    }
  });

  it('refuses an undelivered prompt and a prompt ACKed inside the grace; an old ack marks', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await stoppedRunning(pool, agentId);
      const store = bindAgentRuntimeStore(pool);
      const expected = await expectation(pool, agentId);
      const sessionId = await sessionRow(pool, agentId);
      const outbox = await enqueueOutbox(pool, {
        agentId,
        sessionId,
        kind: 'prompt',
        payload: { kind: 'prompt', sessionId, text: 'raced' },
        createdBy: 'alice',
      });
      await expect(
        store.markStopIntent(agentId, HOLDER, expected, 'tok', new Date(Date.now() - DAY)),
      ).resolves.toEqual({ outcome: 'prompt_pending', undelivered: true });

      // ACKed a moment ago: the turn may be starting on the old host.
      await pool.query('UPDATE session_outbox SET delivered_at = now() WHERE id = $1', [outbox.id]);
      await expect(
        store.markStopIntent(agentId, HOLDER, expected, 'tok', new Date(Date.now() - DAY)),
      ).resolves.toEqual({ outcome: 'prompt_pending', undelivered: false });

      // ACKed long before the grace: the turn cannot still be starting.
      await pool.query(
        `UPDATE session_outbox SET delivered_at = now() - interval '2 days' WHERE id = $1`,
        [outbox.id],
      );
      await expect(
        store.markStopIntent(agentId, HOLDER, expected, 'tok', new Date(Date.now() - DAY)),
      ).resolves.toEqual({ outcome: 'marked' });
    } finally {
      await s.drop();
    }
  });

  it('an explicit user Stop proceeds past a queued prompt; only an idle stop vetoes', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await stoppedRunning(pool, agentId);
      const store = bindAgentRuntimeStore(pool);
      const sessionId = await sessionRow(pool, agentId);
      await enqueueOutbox(pool, {
        agentId,
        sessionId,
        kind: 'prompt',
        payload: { kind: 'prompt', sessionId, text: 'stuck prompt' },
        createdBy: 'alice',
      });
      const idle = await expectation(pool, agentId);
      // The idle sweep's system intent is vetoed by a prompt that cannot ACK.
      await expect(
        store.markStopIntent(agentId, HOLDER, idle, 'tok', new Date(Date.now() - DAY)),
      ).resolves.toEqual({ outcome: 'prompt_pending', undelivered: true });

      // The user asks to stop: the intent is authoritative, the prompt stays
      // queued for the next start, and the stop proceeds.
      await store.setDesiredState(agentId, 'stopped', ACTOR);
      const explicitStop = await expectation(pool, agentId);
      await expect(
        store.markStopIntent(agentId, HOLDER, explicitStop, 'tok', new Date(Date.now() - DAY)),
      ).resolves.toEqual({ outcome: 'marked' });
    } finally {
      await s.drop();
    }
  });

  it('finishClaim clears the token, and ensureRunning reports a stale marker as stopClaimed', async () => {
    const { s, pool, agentId } = await setup();
    try {
      await stoppedRunning(pool, agentId);
      const store = bindAgentRuntimeStore(pool);
      const expected = await expectation(pool, agentId);
      await store.markStopIntent(agentId, HOLDER, expected, 'tok', new Date(Date.now() - DAY));
      // The stop step ran and its finish owns the row.
      const finished = await finishClaim(
        pool,
        agentId,
        HOLDER,
        { ...expected, attempts: 0 },
        {
          observedState: 'stopping',
          appliedGeneration: null,
          attempts: 'reset',
          lastError: null,
          channelState: null,
          nextAttemptAt: new Date(Date.now() + 1_000),
        },
      );
      expect(finished).toBe(true);
      expect((await runtimeRow(pool, agentId))?.stop_intent).toBeNull();

      // A crashed holder's marker (lease gone) must still keep the accept
      // from draining into the old socket until the next claim decides.
      await pool.query(`UPDATE agents SET desired_state = 'running' WHERE id = $1`, [agentId]);
      await pool.query(
        `UPDATE agent_runtime
            SET observed_state = 'running', attempts = 0, lease_holder = NULL,
                lease_expires_at = NULL, stop_intent = 'stale'
          WHERE agent_id = $1`,
        [agentId],
      );
      const wake = await store.ensureRunning(agentId, ACTOR, { attemptBound: 8 });
      expect(wake?.wrote).toBe(false);
      expect(wake?.stopClaimed).toBe(true);
    } finally {
      await s.drop();
    }
  });
});

describeWithDatabase('agent runtime store — composition facts (#505)', () => {
  it('setComposition writes host_start with chat_composed; the pre-create marker resets it', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      await store.setDesiredState(agentId, 'running', ACTOR);
      await store.setComposition(agentId, {
        chatComposed: true,
        hostStart: 'image',
        channelState: null,
      });
      let row = await runtimeRow(pool, agentId);
      expect(row?.chat_composed).toBe(true);
      expect(row?.host_start).toBe('image');
      expect(row?.channel_state).toBeNull();

      // The fail-closed pre-create marker returns the row to the pre-#505
      // exec path in the same statement as the composition drop.
      await store.markCompositionUnknown(agentId);
      row = await runtimeRow(pool, agentId);
      expect(row?.chat_composed).toBe(false);
      expect(row?.host_start).toBe('exec');
      expect(row?.channel_state).toBeNull();

      // An explicit exec composition (a terminal-only create) is recorded
      // as such, never left to the default.
      await store.setComposition(agentId, {
        chatComposed: false,
        hostStart: 'exec',
        channelState: 'none',
      });
      row = await runtimeRow(pool, agentId);
      expect(row?.host_start).toBe('exec');
      expect(row?.channel_state).toBe('none');
    } finally {
      await s.drop();
    }
  });

  it('the upgrade seed leaves the fail-closed exec default', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      await store.seed([
        { agentId, observedState: 'running', desiredState: 'running', chatComposed: true },
      ]);
      expect((await runtimeRow(pool, agentId))?.host_start).toBe('exec');
    } finally {
      await s.drop();
    }
  });
});

// #585 — start-timing stamps (migration 047). The stamps are telemetry: the
// intent path writes them, the create/start accept writes the second, the
// channel hello reads the line's fields, and the completion clears them.
describeWithDatabase('agent runtime store — start timing (#585)', () => {
  it('stamps the intent and accept, reads a channel line, then clears', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      // The intent writes insert the runtime row.
      await store.setDesiredState(agentId, 'running', ACTOR);
      await store.stampStartIntent(agentId, 'wake');
      let row = await runtimeRow(pool, agentId);
      expect(row?.start_intent_trigger).toBe('wake');
      expect(row?.start_intent_at).toBeInstanceOf(Date);
      expect(row?.start_accepted_at).toBeNull();

      await store.markStartAccepted(agentId);
      row = await runtimeRow(pool, agentId);
      expect(row?.start_accepted_at).toBeInstanceOf(Date);

      // finishClaim writes running_since; the hello reads it beside the
      // stamps (the accept is rearranged to sit between intent and run).
      const intentAt = new Date(Date.now() - 5_000);
      await pool.query(
        `UPDATE agent_runtime
            SET running_since = now(),
                start_intent_at = $2,
                start_accepted_at = $3
          WHERE agent_id = $1`,
        [agentId, intentAt, new Date(Date.now() - 3_000)],
      );
      const fields = await readStartTiming(pool, agentId);
      expect(fields).toMatchObject({
        agentId,
        harness: 'ccbox',
        trigger: 'wake',
        outcome: 'channel',
      });
      expect(typeof fields?.requestToChannelMs).toBe('number');
      expect(typeof fields?.intentToStartMs).toBe('number');
      expect(typeof fields?.startToRunningMs).toBe('number');

      await store.clearStartIntent(agentId);
      expect(await readStartTiming(pool, agentId)).toBeUndefined();
    } finally {
      await s.drop();
    }
  });

  it('a fresh claim carries the stamps; an unstamped row reads nothing', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      await store.setDesiredState(agentId, 'running', ACTOR);
      await store.stampStartIntent(agentId, 'manual');
      const claimed = await claimDueAgents(pool, { holder: 'h' });
      const row = claimed.find((entry) => entry.agentId === agentId);
      expect(row?.startIntentTrigger).toBe('manual');
      expect(row?.startIntentAt).toBeInstanceOf(Date);
      expect(row?.startAcceptedAt).toBeNull();

      // A row with no intent stamp (a reconciler-only start) emits no
      // channel line: the loop classifies it instead.
      await store.clearStartIntent(agentId);
      expect(await readStartTiming(pool, agentId)).toBeUndefined();
    } finally {
      await s.drop();
    }
  });

  it('does not stamp a duplicate Start on an already running agent', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      await store.setDesiredState(agentId, 'running', ACTOR);
      await pool.query("UPDATE agent_runtime SET observed_state = 'running' WHERE agent_id = $1", [
        agentId,
      ]);
      await store.stampStartIntent(agentId, 'manual');
      const row = await runtimeRow(pool, agentId);
      expect(row?.start_intent_at).toBeNull();
      expect(row?.start_intent_trigger).toBeNull();
    } finally {
      await s.drop();
    }
  });

  it('rejects a trigger outside the closed vocabulary', async () => {
    const { s, pool, agentId } = await setup();
    try {
      const store = bindAgentRuntimeStore(pool);
      await store.setDesiredState(agentId, 'running', ACTOR);
      await expect(
        pool.query('UPDATE agent_runtime SET start_intent_trigger = $2 WHERE agent_id = $1', [
          agentId,
          'click',
        ]),
      ).rejects.toThrow(/agent_runtime_start_intent_trigger_check/);
    } finally {
      await s.drop();
    }
  });

  it('migration 047 re-runs as a no-op (the CHECK duplicate is caught)', async () => {
    const { s, pool } = await setup();
    try {
      const sql = readFileSync(join(MIGRATIONS_DIR, '047-agent-start-timing.sql'), 'utf8');
      // The ledger never re-applies a migration; a ledgerless hand re-run
      // must still be safe — the columns are IF NOT EXISTS and the named
      // CHECK is caught by the DO block.
      await pool.query(sql);
      await pool.query(sql);
    } finally {
      await s.drop();
    }
  });
});
