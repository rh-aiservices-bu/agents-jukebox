// #369 — the first-task store against a real PostgreSQL schema (CI): the
// delivery is one transaction (session + user message + the two commands +
// the delivered marker), exactly once, and a failed transaction leaves the
// task undelivered for the next confirmation.
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';

import {
  createAgent,
  deliverFirstTask,
  listSessionEvents,
  listSessionsForAgent,
  listUndeliveredOutbox,
  recordFirstTask,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

async function withAgentDb(fn: (pool: Pool, agentId: string) => Promise<void>): Promise<void> {
  const s = await createTestSchema();
  try {
    const pool = s.createPool();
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
    await fn(pool, agentId);
  } finally {
    await s.drop();
  }
}

describeWithDatabase('first-task store (integration, #369)', () => {
  it('delivers once: a session, one user message, session_new then prompt, and the marker', async () => {
    await withAgentDb(async (pool, agentId) => {
      await recordFirstTask(pool, agentId, 'Summarize the repository', 'alice');
      // A resume with the same text (the request hash covers it) is a no-op.
      await recordFirstTask(pool, agentId, 'Summarize the repository', 'alice');

      const delivered = await deliverFirstTask(pool, agentId, { title: 'demo-agent' });
      expect(delivered).toMatchObject({
        type: 'message',
        seq: 1,
        payload: {
          role: 'user',
          text: 'Summarize the repository',
          final: true,
          author: { sub: 'alice' },
        },
      });
      const sessionId = delivered?.sessionId;
      expect(sessionId).toBeDefined();

      const sessions = await listSessionsForAgent(pool, agentId, 10);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({
        id: sessionId,
        title: 'demo-agent',
        createdBy: 'alice',
      });
      const events = await listSessionEvents(pool, sessionId ?? '');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'message',
        payload: { role: 'user', text: 'Summarize the repository' },
      });
      // The replay order is load-bearing: the host needs `session_new` first.
      const outbox = await listUndeliveredOutbox(pool, agentId, 10);
      expect(outbox.map((row) => row.kind)).toEqual(['session_new', 'prompt']);
      expect(outbox[1]?.payload).toMatchObject({ text: 'Summarize the repository' });

      // A second confirmation (a reconnect) writes nothing.
      expect(await deliverFirstTask(pool, agentId, { title: 'demo-agent' })).toBeUndefined();
      expect(await listSessionsForAgent(pool, agentId, 10)).toHaveLength(1);
      expect(await listUndeliveredOutbox(pool, agentId, 10)).toHaveLength(2);
      const marker = await pool.query<{ delivered: boolean }>(
        'SELECT delivered_at IS NOT NULL AS delivered FROM first_tasks WHERE agent_id = $1',
        [agentId],
      );
      expect(marker.rows[0]?.delivered).toBe(true);
    });
  });

  it('a failed transaction leaves the task undelivered and a retry delivers it', async () => {
    await withAgentDb(async (pool, agentId) => {
      await recordFirstTask(pool, agentId, 'Retry me', 'alice');
      // Force the outbox insert (the last write before the marker) to fail:
      // the session and event writes must roll back with it.
      await pool.query('ALTER TABLE session_outbox RENAME TO session_outbox_unavailable');
      try {
        await expect(deliverFirstTask(pool, agentId, { title: 'demo-agent' })).rejects.toThrow();
      } finally {
        await pool.query('ALTER TABLE session_outbox_unavailable RENAME TO session_outbox');
      }
      expect(await listSessionsForAgent(pool, agentId, 10)).toHaveLength(0);
      const pending = await pool.query<{ delivered: boolean }>(
        'SELECT delivered_at IS NOT NULL AS delivered FROM first_tasks WHERE agent_id = $1',
        [agentId],
      );
      expect(pending.rows[0]?.delivered).toBe(false);

      const delivered = await deliverFirstTask(pool, agentId, { title: 'demo-agent' });
      expect(delivered?.payload).toMatchObject({ text: 'Retry me' });
      expect(await listSessionsForAgent(pool, agentId, 10)).toHaveLength(1);
    });
  });
});
