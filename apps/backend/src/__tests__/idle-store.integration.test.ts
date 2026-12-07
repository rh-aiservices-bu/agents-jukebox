// #374 — the idle sweep's SQL against real PostgreSQL (the PR's postgres:16
// CI job is the evidence; the suite skips in-container when TEST_DATABASE_URL
// is unset). Covers migration 029's additive defaults and the candidate
// query's filters, evidence booleans and idempotent deadline write. The
// guarded intent itself is covered in agent-runtime-store.integration.test.ts.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  type AgentOfferingRelease,
  DEFAULT_IDLE_STOP_MINUTES,
  DEFAULT_IDLE_STOP_TERMINAL_MINUTES,
  DEFAULT_MAX_KEEP_RUNNING_MINUTES,
} from '@agents-jukebox/shared';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';

import {
  bindIdleStore,
  createAgent,
  enqueueOutbox,
  getQuotas,
  runMigrations,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR } from '../db/migrate.js';
import {
  createTestSchema,
  describeWithDatabase,
  type TestSchema,
} from './helpers/test-database.js';

const IDLE_SINCE = new Date(Date.now() - 120_000);

async function setup(): Promise<{ s: TestSchema; pool: Pool }> {
  const s = await createTestSchema();
  const pool = s.createPool(4);
  await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
  await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
  return { s, pool };
}

async function makeAgent(
  pool: Pool,
  label: string,
  offering?: AgentOfferingRelease,
): Promise<string> {
  const id = randomUUID();
  await createAgent(pool, {
    id,
    name: `${label}-${id.slice(0, 8)}`,
    description: '',
    ownerSub: 'alice',
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: `agent-${id}`,
    sharedVolumeName: null,
    ...(offering === undefined ? {} : { offering }),
  });
  return id;
}

/** #374 fix r2 — a recorded release declaring the given interfaces. */
function offeringWith(supported: AgentOfferingRelease['runtime']['interface']['supported']) {
  const release: AgentOfferingRelease = {
    id: 'idle-offering',
    version: '1.0.0',
    source: { source: 'unverified', sha256: 'a'.repeat(64) },
    image: `quay.io/rh-aiservices-bu/agents-jukebox-images/ccbox:1.0.0-9@sha256:${'b'.repeat(64)}`,
    imageDigest: `sha256:${'b'.repeat(64)}`,
    runtime: {
      cpu: '1',
      memory: '2Gi',
      volumeSize: '5Gi',
      interface: { primary: 'web', supported },
    },
    policyBaseline: {
      version: 1,
      filesystem: { readOnly: ['/bin'], readWrite: ['/sandbox'] },
      landlock: { compatibility: 'hard_requirement' },
      networkPolicies: {},
    },
    skillRevisions: [],
  };
  return release;
}

async function arrange(
  pool: Pool,
  id: string,
  opts: {
    desired?: 'running' | 'stopped';
    observed?: 'off' | 'starting' | 'running' | 'stopping' | 'error';
    applied?: number | null;
    attempts?: number;
    keepRunningUntil?: Date | null;
    offering?: number | null;
    runningSince?: Date | null;
    status?: { sessionState?: string | null; reportedState?: string | null } | null;
  } = {},
): Promise<void> {
  const desired = opts.desired ?? 'running';
  const observed = opts.observed ?? 'running';
  const applied = opts.applied === undefined ? 1 : opts.applied;
  const attempts = opts.attempts ?? 0;
  await pool.query(
    `UPDATE agents
        SET desired_state = $2, keep_running_until = $3, offering_idle_stop_minutes = $4
      WHERE id = $1`,
    [id, desired, opts.keepRunningUntil ?? null, opts.offering ?? null],
  );
  await pool.query(
    `INSERT INTO agent_runtime
       (agent_id, observed_state, applied_generation, attempts, next_attempt_at, updated_at,
        running_since)
     VALUES ($1, $2, $3, $4, now(), now(), $5)
     ON CONFLICT (agent_id) DO UPDATE
       SET observed_state = EXCLUDED.observed_state,
           applied_generation = EXCLUDED.applied_generation,
           attempts = EXCLUDED.attempts,
           running_since = EXCLUDED.running_since`,
    [id, observed, applied, attempts, opts.runningSince ?? null],
  );
  if (opts.status !== null) {
    await pool.query(
      `INSERT INTO agent_status
         (agent_id, session_state, reported_state, seen_at, last_activity_at)
       VALUES ($1, $2, $3, now(), $4)
       ON CONFLICT (agent_id) DO UPDATE
         SET session_state = EXCLUDED.session_state,
             reported_state = EXCLUDED.reported_state,
             last_activity_at = EXCLUDED.last_activity_at`,
      [id, opts.status?.sessionState ?? null, opts.status?.reportedState ?? null, IDLE_SINCE],
    );
  }
}

describeWithDatabase('idle store (integration, #374)', () => {
  it('migration 029 applies from a bare schema, re-runs as a no-op, and pins the shared defaults', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('029-idle-stop.sql');
      expect(first.applied).toContain('031-idle-baseline.sql');

      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      const sql = readFileSync(join(MIGRATIONS_DIR, '029-idle-stop.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();

      const quotas = await getQuotas(pool);
      expect(quotas.idleStopMinutes).toBe(DEFAULT_IDLE_STOP_MINUTES);
      expect(quotas.idleStopTerminalMinutes).toBe(DEFAULT_IDLE_STOP_TERMINAL_MINUTES);
      expect(quotas.maxKeepRunningMinutes).toBe(DEFAULT_MAX_KEEP_RUNNING_MINUTES);

      // The new agents/agent_runtime columns accept their values.
      const agentId = randomUUID();
      await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
      await createAgent(pool, {
        id: agentId,
        name: 'migration-probe',
        description: '',
        ownerSub: 'alice',
        harness: 'ccbox',
        storageMode: 'private',
        volumeName: `agent-${agentId}`,
        sharedVolumeName: null,
      });
      await pool.query(
        `UPDATE agents SET keep_running_until = now() + interval '1 hour',
                offering_idle_stop_minutes = 15 WHERE id = $1`,
        [agentId],
      );
      await pool.query(
        `INSERT INTO agent_runtime (agent_id, idle_stop_at) VALUES ($1, now())
         ON CONFLICT (agent_id) DO UPDATE SET idle_stop_at = EXCLUDED.idle_stop_at`,
        [agentId],
      );
    } finally {
      await s.drop();
    }
  });

  it('listIdleCandidates filters to running/current/not-errored rows with the evidence', async () => {
    const { s, pool } = await setup();
    try {
      // fix r2 — the provisioned web+terminal declaration and the run start.
      const current = await makeAgent(pool, 'current', offeringWith(['web', 'terminal']));
      await arrange(pool, current, {
        keepRunningUntil: new Date(Date.now() + 600_000),
        offering: 15,
        runningSince: IDLE_SINCE,
        status: { sessionState: 'working', reportedState: 'idle' },
      });
      const stopped = await makeAgent(pool, 'stopped');
      await arrange(pool, stopped, { desired: 'stopped' });
      const offObserved = await makeAgent(pool, 'off-observed');
      await arrange(pool, offObserved, { observed: 'off' });
      const starting = await makeAgent(pool, 'starting');
      await arrange(pool, starting, { observed: 'starting' });
      const errored = await makeAgent(pool, 'errored');
      await arrange(pool, errored, { observed: 'error' });
      const stale = await makeAgent(pool, 'stale-generation');
      await arrange(pool, stale, { applied: 0 });
      const exhausted = await makeAgent(pool, 'exhausted');
      await arrange(pool, exhausted, { attempts: 8 });

      // A requested permission and an undelivered prompt on the current row.
      const sessionId = randomUUID();
      await pool.query('INSERT INTO sessions (id, agent_id, created_by) VALUES ($1, $2, $3)', [
        sessionId,
        current,
        'alice',
      ]);
      await enqueueOutbox(pool, {
        agentId: current,
        sessionId,
        kind: 'prompt',
        payload: { kind: 'prompt', sessionId, text: 'undelivered' },
        createdBy: 'alice',
      });
      await pool.query(
        `INSERT INTO session_permission_requests
           (session_id, request_id, agent_id, options, expires_at)
         VALUES ($1, 'r1', $2, '{allow_once}'::text[], now() + interval '5 minutes')`,
        [sessionId, current],
      );

      const store = bindIdleStore(pool);
      const candidates = await store.listIdleCandidates(8);
      expect(candidates.map((c) => c.agentId)).toEqual([current]);
      const row = candidates[0];
      expect(row?.harness).toBe('ccbox');
      expect(row?.observedState).toBe('running');
      expect(row?.appliedGeneration).toBe(1);
      expect(row?.offeringIdleStopMinutes).toBe(15);
      expect(row?.keepRunningUntil).toBeInstanceOf(Date);
      expect(row?.sessionState).toBe('working');
      expect(row?.reportedState).toBe('idle');
      expect(row?.lastActivityAt).toEqual(IDLE_SINCE);
      expect(row?.runningSince).toEqual(IDLE_SINCE);
      expect(row?.provisionedInterfaces).toEqual(['web', 'terminal']);
      expect(row?.hasActiveTurn).toBe(false);
      expect(row?.hasPendingPermission).toBe(true);
      expect(row?.hasUndeliveredPrompt).toBe(true);

      // fix r2 — the per-session turn evidence: a turn started in this run
      // blocks, its end clears, and a turn_started older than the run start
      // (a previous run whose host died mid-turn) is ignored.
      const lifecycle = async (
        seq: number,
        payload: Record<string, unknown>,
        createdAt: string,
      ): Promise<void> => {
        await pool.query(
          `INSERT INTO session_events (session_id, seq, host_event_id, type, payload, created_at)
           VALUES ($1, $2, $3, 'lifecycle', $4::jsonb, $5::timestamptz)`,
          [sessionId, seq, `h${seq}`, JSON.stringify(payload), createdAt],
        );
        await pool.query('UPDATE sessions SET next_seq = $2 WHERE id = $1', [sessionId, seq + 1]);
      };
      await lifecycle(1, { state: 'turn_started' }, new Date().toISOString());
      expect((await store.listIdleCandidates(8))[0]?.hasActiveTurn).toBe(true);
      await lifecycle(2, { state: 'turn_ended' }, new Date().toISOString());
      expect((await store.listIdleCandidates(8))[0]?.hasActiveTurn).toBe(false);
      await lifecycle(
        3,
        { state: 'turn_started' },
        new Date(IDLE_SINCE.getTime() - 3_600_000).toISOString(),
      );
      expect((await store.listIdleCandidates(8))[0]?.hasActiveTurn).toBe(false);
      // fix r4 — a turn_started IN the current run blocks regardless of age:
      // a long turn is never stopped, however old its marker (no ageing
      // cutoff). Only a turn_started older than the run start is ignored.
      await pool.query(
        "UPDATE agent_runtime SET running_since = now() - interval '3 hours' WHERE agent_id = $1",
        [current],
      );
      await lifecycle(4, { state: 'turn_started' }, new Date(Date.now() - 7_200_000).toISOString());
      expect((await store.listIdleCandidates(8))[0]?.hasActiveTurn).toBe(true);
      // fix r5 — a booted host ends an abandoned turn from the previous
      // incarnation with `turn_ended` reason `host_restart`: the candidate no
      // longer blocks, so the reconciler may stop it. A turn the NEW
      // incarnation starts blocks again.
      await lifecycle(5, { state: 'turn_ended', reason: 'host_restart' }, new Date().toISOString());
      expect((await store.listIdleCandidates(8))[0]?.hasActiveTurn).toBe(false);
      await lifecycle(6, { state: 'turn_started' }, new Date().toISOString());
      expect((await store.listIdleCandidates(8))[0]?.hasActiveTurn).toBe(true);
    } finally {
      await s.drop();
    }
  });

  it('pairs a turn end with the incarnation that started the turn (#374 fix r6)', async () => {
    const { s, pool } = await setup();
    try {
      const agentId = await makeAgent(pool, 'incarnations');
      await arrange(pool, agentId, {
        runningSince: new Date(Date.now() - 600_000),
        status: { sessionState: 'working' },
      });
      const sessionId = randomUUID();
      await pool.query('INSERT INTO sessions (id, agent_id, created_by) VALUES ($1, $2, $3)', [
        sessionId,
        agentId,
        'alice',
      ]);
      const store = bindIdleStore(pool);
      let seq = 0;
      const lifecycle = async (payload: Record<string, unknown>): Promise<void> => {
        seq += 1;
        await pool.query(
          `INSERT INTO session_events (session_id, seq, host_event_id, type, payload, created_at)
           VALUES ($1, $2, $3, 'lifecycle', $4::jsonb, now())`,
          [sessionId, seq, `h${seq}`, JSON.stringify(payload)],
        );
        await pool.query('UPDATE sessions SET next_seq = $2 WHERE id = $1', [sessionId, seq + 1]);
      };
      const active = async (): Promise<boolean | undefined> =>
        (await store.listIdleCandidates(8)).find((candidate) => candidate.agentId === agentId)
          ?.hasActiveTurn;

      // The dead incarnation's turn and the boot end that closes it: idle.
      await lifecycle({ state: 'turn_started', hostId: 'inc-a' });
      await lifecycle({ state: 'turn_ended', reason: 'host_restart', hostId: 'inc-a' });
      expect(await active()).toBe(false);

      // The live incarnation's turn blocks.
      await lifecycle({ state: 'turn_started', hostId: 'inc-b' });
      expect(await active()).toBe(true);

      // The exact wire inversion: the old boot end is replayed after the new
      // start. It names the dead incarnation, so it cannot close a live turn.
      await lifecycle({ state: 'turn_ended', reason: 'host_restart', hostId: 'inc-a' });
      expect(await active()).toBe(true);

      // The turn's own end (same incarnation) closes it; the stale end above
      // stays behind it in seq order and changes nothing.
      await lifecycle({ state: 'turn_ended', reason: 'end_turn', hostId: 'inc-b' });
      expect(await active()).toBe(false);

      // A session-level `ended` is also a turn terminal (a host predating the
      // stamp leaves no turn end after its last start).
      await lifecycle({ state: 'turn_started', hostId: 'inc-c' });
      expect(await active()).toBe(true);
      await lifecycle({ state: 'ended', harnessSessionId: 'ses_ended' });
      expect(await active()).toBe(false);
    } finally {
      await s.drop();
    }
  });

  it('setDeadline is idempotent and clears', async () => {
    const { s, pool } = await setup();
    try {
      const agentId = await makeAgent(pool, 'deadline');
      await arrange(pool, agentId);
      const store = bindIdleStore(pool);
      const deadline = new Date(Date.now() + 30 * 60_000);
      await store.setDeadline(agentId, deadline);
      const first = await pool.query<{ idle_stop_at: Date; xmin: string }>(
        'SELECT idle_stop_at, xmin::text AS xmin FROM agent_runtime WHERE agent_id = $1',
        [agentId],
      );
      await store.setDeadline(agentId, deadline);
      const second = await pool.query<{ idle_stop_at: Date; xmin: string }>(
        'SELECT idle_stop_at, xmin::text AS xmin FROM agent_runtime WHERE agent_id = $1',
        [agentId],
      );
      expect(second.rows[0]?.idle_stop_at).toEqual(first.rows[0]?.idle_stop_at);
      // The no-op write leaves the row version untouched (`IS DISTINCT FROM`).
      expect(second.rows[0]?.xmin).toBe(first.rows[0]?.xmin);

      await store.setDeadline(agentId, null);
      const cleared = await pool.query<{ idle_stop_at: Date | null }>(
        'SELECT idle_stop_at FROM agent_runtime WHERE agent_id = $1',
        [agentId],
      );
      expect(cleared.rows[0]?.idle_stop_at).toBeNull();
    } finally {
      await s.drop();
    }
  });
});
