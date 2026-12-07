// #369 — the first-task store against a real PostgreSQL schema (CI): the
// delivery is one transaction (session + user message + the two commands +
// the delivered marker), exactly once, and a failed transaction leaves the
// task undelivered for the next confirmation.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';

import {
  createAgent,
  createSession,
  deleteSession,
  deleteSessionContent,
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
      expect(delivered?.event).toMatchObject({
        type: 'message',
        seq: 1,
        payload: {
          role: 'user',
          text: 'Summarize the repository',
          final: true,
          author: { sub: 'alice' },
        },
      });
      const sessionId = delivered?.event.sessionId;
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
      const outbox = await listUndeliveredOutbox(pool, agentId, sessionId ?? '', 10);
      expect(outbox.map((row) => row.kind)).toEqual(['session_new', 'prompt']);
      expect(outbox[1]?.payload).toMatchObject({ text: 'Summarize the repository' });

      // A second confirmation (a reconnect) writes nothing.
      expect(await deliverFirstTask(pool, agentId, { title: 'demo-agent' })).toBeUndefined();
      expect(await listSessionsForAgent(pool, agentId, 10)).toHaveLength(1);
      expect(await listUndeliveredOutbox(pool, agentId, sessionId ?? '', 10)).toHaveLength(2);
      const marker = await pool.query<{ delivered: boolean }>(
        'SELECT delivered_at IS NOT NULL AS delivered FROM first_tasks WHERE agent_id = $1',
        [agentId],
      );
      expect(marker.rows[0]?.delivered).toBe(true);
    });
  });

  it('content deletion clears the delivered text and keeps the row and its marker', async () => {
    await withAgentDb(async (pool, agentId) => {
      await recordFirstTask(pool, agentId, 'private first task', 'alice');
      const delivered = await deliverFirstTask(pool, agentId, { title: 'demo-agent' });
      const sessionId = delivered?.event.sessionId ?? '';
      expect(sessionId).not.toBe('');

      // Age the session past a one-day retention window (deterministic).
      await pool.query(
        `UPDATE sessions
            SET created_at = now() - interval '2 days',
                last_event_at = now() - interval '2 days'
          WHERE id = $1`,
        [sessionId],
      );
      const deleted = await deleteSessionContent(pool, sessionId, 1);
      expect(deleted).toBeDefined();

      const row = await pool.query<{
        text: string;
        delivered: boolean;
        content_deleted: boolean;
      }>(
        `SELECT text, delivered_at IS NOT NULL AS delivered, content_deleted
           FROM first_tasks WHERE agent_id = $1`,
        [agentId],
      );
      expect(row.rows[0]).toEqual({ text: '', delivered: true, content_deleted: true });
      // A second sweep of the same session is a no-op (content already gone).
      expect(await deleteSessionContent(pool, sessionId, 1)).toBeUndefined();
      const again = await pool.query<{ text: string; content_deleted: boolean }>(
        'SELECT text, content_deleted FROM first_tasks WHERE agent_id = $1',
        [agentId],
      );
      expect(again.rows[0]).toEqual({ text: '', content_deleted: true });
    });
  });

  it('deleting a DIFFERENT session never touches the archived first task', async () => {
    await withAgentDb(async (pool, agentId) => {
      await recordFirstTask(pool, agentId, 'keep me', 'alice');
      const delivered = await deliverFirstTask(pool, agentId, { title: 'demo-agent' });
      expect(delivered).toBeDefined();
      const other = await createSession(pool, {
        id: randomUUID(),
        agentId,
        title: 'another conversation',
        createdBy: 'alice',
      });
      // Both the retention sweep and the owner delete of the other session
      // leave the delivered task's text alone.
      await pool.query(
        `UPDATE sessions
            SET created_at = now() - interval '2 days',
                last_event_at = now() - interval '2 days'
          WHERE id = $1`,
        [other.id],
      );
      expect(await deleteSessionContent(pool, other.id, 1)).toBeDefined();
      expect(await deleteSession(pool, agentId, other.id)).toBe(true);
      const row = await pool.query<{ text: string; content_deleted: boolean }>(
        'SELECT text, content_deleted FROM first_tasks WHERE agent_id = $1',
        [agentId],
      );
      expect(row.rows[0]).toEqual({ text: 'keep me', content_deleted: false });
    });
  });

  it("the owner's immediate delete of the originating session clears the text", async () => {
    await withAgentDb(async (pool, agentId) => {
      await recordFirstTask(pool, agentId, 'delete with me', 'alice');
      const delivered = await deliverFirstTask(pool, agentId, { title: 'demo-agent' });
      const sessionId = delivered?.event.sessionId ?? '';
      expect(sessionId).not.toBe('');
      // The marker carries the originating session (migration 035).
      const linked = await pool.query<{ session_id: string | null }>(
        'SELECT session_id FROM first_tasks WHERE agent_id = $1',
        [agentId],
      );
      expect(linked.rows[0]?.session_id).toBe(sessionId);

      expect(await deleteSession(pool, agentId, sessionId)).toBe(true);
      // The session row is gone; the task row and its marker remain with no
      // text.
      expect(await listSessionsForAgent(pool, agentId, 10)).toHaveLength(0);
      const row = await pool.query<{
        text: string;
        delivered: boolean;
        content_deleted: boolean;
      }>(
        `SELECT text, delivered_at IS NOT NULL AS delivered, content_deleted
           FROM first_tasks WHERE agent_id = $1`,
        [agentId],
      );
      expect(row.rows[0]).toEqual({ text: '', delivered: true, content_deleted: true });
    });
  });

  it('a concurrent owner delete and expiry share the sessions -> first_tasks lock order', async () => {
    await withAgentDb(async (pool, agentId) => {
      await recordFirstTask(pool, agentId, 'race me', 'alice');
      const delivered = await deliverFirstTask(pool, agentId, { title: 'demo-agent' });
      const sessionId = delivered?.event.sessionId ?? '';
      await pool.query(
        `UPDATE sessions
            SET created_at = now() - interval '2 days',
                last_event_at = now() - interval '2 days'
          WHERE id = $1`,
        [sessionId],
      );
      // Both paths take the sessions row first, then `first_tasks`: whichever
      // commits first, neither transaction can be aborted on a deadlock.
      const results = await Promise.allSettled([
        deleteSession(pool, agentId, sessionId),
        deleteSessionContent(pool, sessionId, 1),
      ]);
      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
      const row = await pool.query<{ text: string; content_deleted: boolean }>(
        'SELECT text, content_deleted FROM first_tasks WHERE agent_id = $1',
        [agentId],
      );
      expect(row.rows[0]).toEqual({ text: '', content_deleted: true });
    });
  });

  it('migration 034 re-runs and only a content-deleted row may hold empty text', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      const sql = readFileSync(
        join(MIGRATIONS_DIR, '034-first-tasks-content-deletion.sql'),
        'utf8',
      );
      await expect(pool.query(sql)).resolves.toBeDefined();
      await expect(pool.query(sql)).resolves.toBeDefined();
      const sessionSql = readFileSync(join(MIGRATIONS_DIR, '035-first-tasks-session.sql'), 'utf8');
      await expect(pool.query(sessionSql)).resolves.toBeDefined();
      await expect(pool.query(sessionSql)).resolves.toBeDefined();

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
      await expect(
        pool.query('INSERT INTO first_tasks (agent_id, text, created_by) VALUES ($1, $2, $3)', [
          agentId,
          '',
          'alice',
        ]),
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO first_tasks (agent_id, text, created_by, delivered_at, content_deleted)
           VALUES ($1, '', 'alice', now(), true)`,
          [agentId],
        ),
      ).resolves.toBeDefined();
    } finally {
      await s.drop();
    }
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
      expect(delivered?.event.payload).toMatchObject({ text: 'Retry me' });
      expect(await listSessionsForAgent(pool, agentId, 10)).toHaveLength(1);
    });
  });
});
