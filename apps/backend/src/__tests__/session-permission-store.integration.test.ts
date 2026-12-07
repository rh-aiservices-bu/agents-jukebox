// #356 — the permission state row against a real PostgreSQL: migration 023
// idempotency, the ONE conditional update (two pools, one winner), the
// decided/expired event + outbox transaction, the sweep predicate, the
// cascade and the requested-row hook's atomicity.
//
// CI-only: `describeWithDatabase` skips without TEST_DATABASE_URL; a skip is
// not a pass. The DB-free route/sweeper behaviour is `session-permissions.test.ts`.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { PermissionOption, SessionCommand, SessionEventDraft } from '@agents-jukebox/shared';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';

import {
  appendSessionEventWithEffect,
  createAgent,
  createSession,
  decidePermissionRequest,
  deleteAgent,
  deleteSessionContent,
  endSession,
  expireDuePermissionRequests,
  insertPermissionRequest,
  listSessionEvents,
  listUndeliveredOutbox,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

const MIGRATION = '023-session-permission-requests.sql';

async function withAgentDb(
  fn: (pool: Pool, agentId: string, sessionId: string) => Promise<void>,
  max = 4,
): Promise<void> {
  const s = await createTestSchema();
  try {
    const pool = s.createPool(max);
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
    const session = await createSession(pool, {
      id: randomUUID(),
      agentId,
      title: 'test session',
      createdBy: 'alice',
    });
    await fn(pool, agentId, session.id);
  } finally {
    await s.drop();
  }
}

function requestInput(
  sessionId: string,
  agentId: string,
  opts?: { requestId?: string; options?: PermissionOption[]; timeoutS?: number },
): {
  sessionId: string;
  agentId: string;
  requestId: string;
  options: PermissionOption[];
  timeoutS: number;
} {
  return {
    sessionId,
    agentId,
    requestId: opts?.requestId ?? `req-${randomUUID()}`,
    options: opts?.options ?? ['allow_once', 'allow_session', 'deny'],
    timeoutS: opts?.timeoutS ?? 300,
  };
}

function decisionInput(
  sessionId: string,
  agentId: string,
  requestId: string,
  option: PermissionOption,
): {
  sessionId: string;
  requestId: string;
  option: PermissionOption;
  decidedBy: string;
  event: SessionEventDraft;
  outbox: {
    id: string;
    agentId: string;
    sessionId: string;
    kind: 'permission_decision';
    payload: SessionCommand;
    createdBy: string;
  };
} {
  const commandId = randomUUID();
  return {
    sessionId,
    requestId,
    option,
    decidedBy: 'alice',
    event: {
      sessionId,
      hostEventId: `console:${randomUUID()}`,
      type: 'permission',
      at: new Date().toISOString(),
      payload: { requestId, state: 'decided', decision: option, decidedBy: 'alice' },
    },
    outbox: {
      id: commandId,
      agentId,
      sessionId,
      kind: 'permission_decision',
      payload: { kind: 'permission_decision', sessionId, requestId, decision: option },
      createdBy: 'alice',
    },
  };
}

describeWithDatabase('session permission store (integration, #356)', () => {
  it('migration 023 applies from a bare schema, re-runs as a no-op and is idempotent by hand', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain(MIGRATION);
      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      const table = await pool.query<{ name: string | null }>(
        `SELECT to_regclass('session_permission_requests')::text AS name`,
      );
      expect(table.rows[0]?.name).toBe('session_permission_requests');
      const indexes = await pool.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE tablename = 'session_permission_requests'`,
      );
      expect(indexes.rows.map((row) => row.indexname)).toContain(
        'session_permission_requests_pending',
      );

      const sql = readFileSync(join(MIGRATIONS_DIR, MIGRATION), 'utf8');
      await pool.query(sql);
      await pool.query(sql);
    } finally {
      await s.drop();
    }
  });

  it('insertPermissionRequest stores the offered options verbatim and expires_at ≈ now + timeout', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const input = requestInput(sessionId, agentId, {
        options: ['allow_once', 'deny'],
        timeoutS: 120,
      });
      await insertPermissionRequest(pool, input);
      const row = await pool.query<{
        state: string;
        options: string[];
        option: string | null;
        decided_by: string | null;
        seconds: number;
      }>(
        `SELECT state, options, option, decided_by,
                EXTRACT(EPOCH FROM (expires_at - requested_at))::int AS seconds
           FROM session_permission_requests WHERE session_id = $1 AND request_id = $2`,
        [sessionId, input.requestId],
      );
      expect(row.rows[0]).toMatchObject({
        state: 'requested',
        options: ['allow_once', 'deny'],
        option: null,
        decided_by: null,
        seconds: 120,
      });
      // ON CONFLICT DO NOTHING: a replayed ask cannot replace the row.
      await insertPermissionRequest(pool, { ...input, options: ['deny'] });
      const again = await pool.query<{ options: string[] }>(
        `SELECT options FROM session_permission_requests WHERE session_id = $1 AND request_id = $2`,
        [sessionId, input.requestId],
      );
      expect(again.rows[0]?.options).toEqual(['allow_once', 'deny']);
    });
  });

  it('decide: offered option commits the state row, one decided event and one permission_decision command', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const request = requestInput(sessionId, agentId);
      await insertPermissionRequest(pool, request);
      const input = decisionInput(sessionId, agentId, request.requestId, 'allow_once');
      const outcome = await decidePermissionRequest(pool, input);
      expect(outcome).toMatchObject({ outcome: 'decided' });
      if (outcome.outcome !== 'decided') throw new Error('expected decided');
      expect(outcome.seq).toBe(1);

      const row = await pool.query<{
        state: string;
        option: string;
        decided_by: string;
      }>(
        `SELECT state, option, decided_by FROM session_permission_requests
          WHERE session_id = $1 AND request_id = $2`,
        [sessionId, request.requestId],
      );
      expect(row.rows[0]).toEqual({
        state: 'decided',
        option: 'allow_once',
        decided_by: 'alice',
      });

      const events = await listSessionEvents(pool, sessionId);
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toMatchObject({
        requestId: request.requestId,
        state: 'decided',
        decision: 'allow_once',
        decidedBy: 'alice',
      });
      const outbox = await listUndeliveredOutbox(pool, agentId, sessionId, 10);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]?.id).toBe(input.outbox.id);
      expect(outbox[0]?.payload).toEqual({
        kind: 'permission_decision',
        sessionId,
        requestId: request.requestId,
        decision: 'allow_once',
      });
    });
  });

  it('decide replay: already_decided, no second event and no second command', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const request = requestInput(sessionId, agentId);
      await insertPermissionRequest(pool, request);
      const first = decisionInput(sessionId, agentId, request.requestId, 'allow_once');
      expect((await decidePermissionRequest(pool, first)).outcome).toBe('decided');
      const replay = decisionInput(sessionId, agentId, request.requestId, 'deny');
      expect(await decidePermissionRequest(pool, replay)).toEqual({ outcome: 'already_decided' });
      expect(
        (await listSessionEvents(pool, sessionId)).filter((e) => e.type === 'permission'),
      ).toHaveLength(1);
      expect(
        (await listUndeliveredOutbox(pool, agentId, sessionId, 10)).filter(
          (r) => r.kind === 'permission_decision',
        ),
      ).toHaveLength(1);
    });
  });

  it('decide outside the offered set: invalid_option, the row is unchanged and nothing is written', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const request = requestInput(sessionId, agentId, { options: ['allow_once', 'deny'] });
      await insertPermissionRequest(pool, request);
      const input = decisionInput(sessionId, agentId, request.requestId, 'allow_session');
      expect(await decidePermissionRequest(pool, input)).toEqual({ outcome: 'invalid_option' });
      const row = await pool.query<{ state: string; option: string | null }>(
        `SELECT state, option FROM session_permission_requests
          WHERE session_id = $1 AND request_id = $2`,
        [sessionId, request.requestId],
      );
      expect(row.rows[0]).toEqual({ state: 'requested', option: null });
      expect(await listSessionEvents(pool, sessionId)).toHaveLength(0);
      expect(await listUndeliveredOutbox(pool, agentId, sessionId, 10)).toHaveLength(0);
    });
  });

  it('decide an unknown request: not_found, nothing written', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const input = decisionInput(sessionId, agentId, 'no-such-request', 'allow_once');
      expect(await decidePermissionRequest(pool, input)).toEqual({ outcome: 'not_found' });
      expect(await listSessionEvents(pool, sessionId)).toHaveLength(0);
      expect(await listUndeliveredOutbox(pool, agentId, sessionId, 10)).toHaveLength(0);
    });
  });

  it('two concurrent decisions on two pools: exactly one decided, one already_decided, one event, one command', async () => {
    const s = await createTestSchema();
    try {
      const setupPool = s.createPool();
      await runMigrations(setupPool, { dir: MIGRATIONS_DIR, log: () => {} });
      await upsertUser(setupPool, { sub: 'alice', username: 'alice', groups: [] });
      const agentId = randomUUID();
      await createAgent(setupPool, {
        id: agentId,
        name: `agent-${agentId.slice(0, 8)}`,
        description: '',
        ownerSub: 'alice',
        harness: 'ccbox',
        storageMode: 'private',
        volumeName: `agent-${agentId}`,
        sharedVolumeName: null,
      });
      const sessionId = randomUUID();
      await createSession(setupPool, { id: sessionId, agentId, title: '', createdBy: 'alice' });
      const request = requestInput(sessionId, agentId);
      await insertPermissionRequest(setupPool, request);

      const poolA = s.createPool(2);
      const poolB = s.createPool(2);
      const [a, b] = await Promise.all([
        decidePermissionRequest(
          poolA,
          decisionInput(sessionId, agentId, request.requestId, 'allow_once'),
        ),
        decidePermissionRequest(
          poolB,
          decisionInput(sessionId, agentId, request.requestId, 'deny'),
        ),
      ]);
      const outcomes = [a.outcome, b.outcome].sort();
      expect(outcomes).toEqual(['already_decided', 'decided']);
      const winner = a.outcome === 'decided' ? a : b;
      if (winner.outcome !== 'decided') throw new Error('expected a winner');
      const expectedDecision = winner === a ? 'allow_once' : 'deny';

      const events = (await listSessionEvents(setupPool, sessionId)).filter(
        (event) => event.type === 'permission',
      );
      expect(events).toHaveLength(1);
      expect(events[0]?.seq).toBe(winner.seq);
      const commands = (await listUndeliveredOutbox(setupPool, agentId, sessionId, 10)).filter(
        (row) => row.kind === 'permission_decision',
      );
      expect(commands).toHaveLength(1);
      expect(commands[0]?.payload).toEqual({
        kind: 'permission_decision',
        sessionId,
        requestId: request.requestId,
        decision: expectedDecision,
      });
      const row = await setupPool.query<{ state: string; option: string }>(
        `SELECT state, option FROM session_permission_requests
          WHERE session_id = $1 AND request_id = $2`,
        [sessionId, request.requestId],
      );
      expect(row.rows[0]?.state).toBe('decided');
      expect(row.rows[0]?.option).toBe(expectedDecision);
    } finally {
      await s.drop();
    }
  });

  it('expireDue: a due row expires with one event and one deny command; decided rows are skipped; a second call returns []', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const due = requestInput(sessionId, agentId, { timeoutS: 1 });
      const decided = requestInput(sessionId, agentId, { timeoutS: 1 });
      await insertPermissionRequest(pool, due);
      await insertPermissionRequest(pool, decided);
      await decidePermissionRequest(
        pool,
        decisionInput(sessionId, agentId, decided.requestId, 'allow_once'),
      );
      await pool.query(
        `UPDATE session_permission_requests SET expires_at = now() - interval '1 second'
          WHERE session_id = $1 AND request_id = $2`,
        [sessionId, due.requestId],
      );
      await pool.query(
        `UPDATE session_permission_requests SET expires_at = now() - interval '1 second'
          WHERE session_id = $1 AND request_id = $2`,
        [sessionId, decided.requestId],
      );

      const expired = await expireDuePermissionRequests(pool, 100);
      expect(expired).toHaveLength(1);
      expect(expired[0]).toMatchObject({ sessionId, requestId: due.requestId });
      expect(expired[0]?.command.payload).toEqual({
        kind: 'permission_decision',
        sessionId,
        requestId: due.requestId,
        decision: 'deny',
      });

      const row = await pool.query<{ state: string; option: string | null }>(
        `SELECT state, option FROM session_permission_requests
          WHERE session_id = $1 AND request_id = $2`,
        [sessionId, due.requestId],
      );
      expect(row.rows[0]).toEqual({ state: 'expired', option: null });
      const events = (await listSessionEvents(pool, sessionId)).filter(
        (event) => event.type === 'permission',
      );
      expect(events.filter((event) => event.payload.state === 'expired')).toHaveLength(1);
      const commands = (await listUndeliveredOutbox(pool, agentId, sessionId, 10)).filter(
        (row) => row.kind === 'permission_decision',
      );
      expect(commands).toHaveLength(2);
      expect(commands.map((command) => command.createdBy)).toContain('system:permission-sweeper');
      expect(await expireDuePermissionRequests(pool, 100)).toEqual([]);
    });
  });

  it('expireDue: a pending row of an ended session expires without waiting for its timeout', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const request = requestInput(sessionId, agentId, { timeoutS: 600 });
      await insertPermissionRequest(pool, request);
      await endSession(pool, sessionId);
      const expired = await expireDuePermissionRequests(pool, 100);
      expect(expired.map((item) => item.requestId)).toEqual([request.requestId]);
    });
  });

  it('a content-deleted session leaves nothing for the sweep and writes nothing (#362 acceptance fix)', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const request = requestInput(sessionId, agentId, { timeoutS: 600 });
      await insertPermissionRequest(pool, request);
      await pool.query(
        `UPDATE sessions
            SET created_at = now() - interval '100 days',
                last_event_at = now() - interval '100 days'
          WHERE id = $1`,
        [sessionId],
      );
      await deleteSessionContent(pool, sessionId, 90);
      const rows = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM session_permission_requests WHERE session_id = $1',
        [sessionId],
      );
      expect(rows.rows[0]?.n).toBe(0);

      // No candidate remains, so the sweep writes neither an `expired` event
      // nor a deny command: content deletion and its permission rows committed
      // together.
      await expect(expireDuePermissionRequests(pool, 10)).resolves.toEqual([]);
      expect(await listSessionEvents(pool, sessionId)).toEqual([]);
      expect(await listUndeliveredOutbox(pool, agentId, sessionId, 10)).toEqual([]);
    });
  });

  it('a decision racing the sweep leaves exactly one terminal state and one terminal event', async () => {
    const s = await createTestSchema();
    try {
      const setupPool = s.createPool();
      await runMigrations(setupPool, { dir: MIGRATIONS_DIR, log: () => {} });
      await upsertUser(setupPool, { sub: 'alice', username: 'alice', groups: [] });
      const agentId = randomUUID();
      await createAgent(setupPool, {
        id: agentId,
        name: `agent-${agentId.slice(0, 8)}`,
        description: '',
        ownerSub: 'alice',
        harness: 'ccbox',
        storageMode: 'private',
        volumeName: `agent-${agentId}`,
        sharedVolumeName: null,
      });
      const sessionId = randomUUID();
      await createSession(setupPool, { id: sessionId, agentId, title: '', createdBy: 'alice' });
      const request = requestInput(sessionId, agentId, { timeoutS: 1 });
      await insertPermissionRequest(setupPool, request);
      await setupPool.query(
        `UPDATE session_permission_requests SET expires_at = now() - interval '1 second'
          WHERE session_id = $1 AND request_id = $2`,
        [sessionId, request.requestId],
      );

      const poolA = s.createPool(2);
      const poolB = s.createPool(2);
      const [decided, expired] = await Promise.all([
        decidePermissionRequest(
          poolA,
          decisionInput(sessionId, agentId, request.requestId, 'deny'),
        ),
        expireDuePermissionRequests(poolB, 100),
      ]);
      const terminalEvents = (await listSessionEvents(setupPool, sessionId)).flatMap((event) =>
        event.type === 'permission' &&
        (event.payload.state === 'decided' || event.payload.state === 'expired')
          ? [event]
          : [],
      );
      expect(terminalEvents).toHaveLength(1);
      const commands = (await listUndeliveredOutbox(setupPool, agentId, sessionId, 10)).filter(
        (row) => row.kind === 'permission_decision',
      );
      expect(commands).toHaveLength(1);
      const row = await setupPool.query<{ state: string }>(
        `SELECT state FROM session_permission_requests WHERE session_id = $1 AND request_id = $2`,
        [sessionId, request.requestId],
      );
      const state = row.rows[0]?.state;
      if (decided.outcome === 'decided') {
        expect(state).toBe('decided');
        expect(expired).toEqual([]);
        expect(terminalEvents[0]?.payload.state).toBe('decided');
      } else {
        expect(state).toBe('expired');
        expect(expired).toHaveLength(1);
        expect(terminalEvents[0]?.payload.state).toBe('expired');
      }
    } finally {
      await s.drop();
    }
  });

  it('deleting the agent cascades its permission rows', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const request = requestInput(sessionId, agentId);
      await insertPermissionRequest(pool, request);
      expect(await deleteAgent(pool, agentId, 'alice')).toBe(true);
      const rows = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM session_permission_requests WHERE session_id = $1`,
        [sessionId],
      );
      expect(rows.rows[0]?.n).toBe(0);
    });
  });

  it('the requested-row hook is atomic: the event and its row commit together, and a duplicate hostEventId inserts neither', async () => {
    await withAgentDb(async (pool, agentId, sessionId) => {
      const request = requestInput(sessionId, agentId);
      const draft: SessionEventDraft = {
        sessionId,
        hostEventId: `host:${randomUUID()}`,
        type: 'permission',
        at: new Date().toISOString(),
        payload: { requestId: request.requestId, state: 'requested', options: request.options },
      };
      expect(
        await appendSessionEventWithEffect(pool, draft, (client) =>
          insertPermissionRequest(client, request),
        ),
      ).toEqual({ seq: 1, duplicate: false });
      const rows = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM session_permission_requests WHERE session_id = $1`,
        [sessionId],
      );
      expect(rows.rows[0]?.n).toBe(1);

      // A duplicate hostEventId is the duplicate branch: no event, no row.
      const replayed = requestInput(sessionId, agentId);
      expect(
        await appendSessionEventWithEffect(pool, draft, (client) =>
          insertPermissionRequest(client, replayed),
        ),
      ).toEqual({ seq: 1, duplicate: true });
      const after = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM session_permission_requests WHERE session_id = $1`,
        [sessionId],
      );
      expect(after.rows[0]?.n).toBe(1);
      expect(await listSessionEvents(pool, sessionId)).toHaveLength(1);
    });
  });
});
