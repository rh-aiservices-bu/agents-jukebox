// #390 — the content-free feed against a real PostgreSQL: the projection
// written in the session event's transaction, the permission-state filter
// with the cursor still advancing, fan-out to several linked accounts,
// independent per-link cursors, retention, the FOR UPDATE serialization and
// the per-call limit.
//
// CI-only: `describeWithDatabase` skips without TEST_DATABASE_URL; a skip is
// not a pass. The exact wire item shape is asserted in
// `telegram-console-client.test.ts` (a real route read), and the route's
// grouping is in `telegram-channel-routes.test.ts`.

import { randomUUID } from 'node:crypto';

import type { SessionEventDraft } from '@agents-jukebox/shared';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';

import {
  appendSessionEventWithEffect,
  createAgent,
  createSession,
  deleteSessionContent,
  insertChannelNotification,
  insertPermissionRequest,
  listTelegramFeed,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import {
  createTestSchema,
  describeWithDatabase,
  type TestSchema,
} from './helpers/test-database.js';

interface FeedFixture {
  schema: TestSchema;
  pool: Pool;
  agentId: string;
  sessionId: string;
  linkId: string;
}

async function withFeedDb(
  fn: (fixture: FeedFixture) => Promise<void>,
  opts?: { telegramUserId?: string; max?: number },
): Promise<void> {
  const schema = await createTestSchema();
  try {
    const pool = schema.createPool(opts?.max ?? 4);
    await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
    await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
    const agentId = randomUUID();
    await createAgent(pool, {
      id: agentId,
      name: 'agent-feed',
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
      title: 'feed session',
      createdBy: 'alice',
    });
    const linkId = randomUUID();
    await pool.query(
      `INSERT INTO channel_links (id, agent_id, user_sub, telegram_user_id)
       VALUES ($1, $2, 'alice', $3)`,
      [linkId, agentId, opts?.telegramUserId ?? '11111'],
    );
    await fn({ schema, pool, agentId, sessionId: session.id, linkId });
  } finally {
    await schema.drop();
  }
}

async function addLink(
  pool: Pool,
  agentId: string,
  telegramUserId: string,
  userSub = 'alice',
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO channel_links (id, agent_id, user_sub, telegram_user_id)
     VALUES ($1, $2, $3, $4)`,
    [id, agentId, userSub, telegramUserId],
  );
  return id;
}

async function addAgent(pool: Pool, name: string): Promise<string> {
  const id = randomUUID();
  await createAgent(pool, {
    id,
    name,
    description: '',
    ownerSub: 'alice',
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: `agent-${id}`,
    sharedVolumeName: null,
  });
  return id;
}

async function addSession(pool: Pool, agentId: string): Promise<string> {
  const session = await createSession(pool, {
    id: randomUUID(),
    agentId,
    title: 's',
    createdBy: 'alice',
  });
  return session.id;
}

async function addPermission(
  pool: Pool,
  agentId: string,
  sessionId: string,
  requestId: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO session_permission_requests (session_id, request_id, agent_id, options, expires_at)
     VALUES ($1, $2, $3, ARRAY['allow_once'], now() + interval '300 seconds')`,
    [sessionId, requestId, agentId],
  );
}

function requestedDraft(
  sessionId: string,
  requestId: string,
  hostEventId: string,
): SessionEventDraft {
  return {
    sessionId,
    hostEventId,
    type: 'permission',
    at: new Date().toISOString(),
    payload: { requestId, state: 'requested', options: ['allow_once'] },
  };
}

function turnEndedDraft(sessionId: string, hostEventId: string): SessionEventDraft {
  return {
    sessionId,
    hostEventId,
    type: 'lifecycle',
    at: new Date().toISOString(),
    payload: { state: 'turn_ended' },
  };
}

describeWithDatabase('telegram feed (#390)', () => {
  it('records the permission and turn notifications in the event transactions, one item each', async () => {
    await withFeedDb(async ({ pool, agentId, sessionId }) => {
      await appendSessionEventWithEffect(
        pool,
        requestedDraft(sessionId, 'req-1', 'h1'),
        async (client) => {
          await insertPermissionRequest(client, {
            sessionId,
            agentId,
            requestId: 'req-1',
            options: ['allow_once'],
            timeoutS: 300,
          });
          await insertChannelNotification(client, {
            sessionId,
            kind: 'permission_requested',
            requestId: 'req-1',
          });
        },
      );
      await appendSessionEventWithEffect(pool, turnEndedDraft(sessionId, 'h2'), (client) =>
        insertChannelNotification(client, { sessionId, kind: 'turn_finished' }),
      );

      const rows = await listTelegramFeed(pool, { limit: 20, retentionDays: 7 });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.agentId).toBe(agentId);
      expect(rows[0]?.agentName).toBe('agent-feed');
      expect(rows[0]?.notifications).toHaveLength(2);
      expect(rows[0]?.notifications[0]).toEqual({
        notificationId: expect.any(String),
        kind: 'permission_requested',
        sessionId,
        requestId: 'req-1',
        deliver: true,
      });
      expect(rows[0]?.notifications[1]).toMatchObject({ kind: 'turn_finished', deliver: true });
      // The projection carries ids and a fixed kind only: no content key.
      for (const notification of rows[0]?.notifications ?? []) {
        expect(Object.keys(notification).sort()).toEqual([
          'deliver',
          'kind',
          'notificationId',
          'requestId',
          'sessionId',
        ]);
      }
    });
  });

  it('delivers only agents with an active link', async () => {
    await withFeedDb(async ({ pool, sessionId }) => {
      // A second agent with a session and a notification but no link.
      const unlinkedAgent = await addAgent(pool, 'agent-unlinked');
      const unlinkedSession = await addSession(pool, unlinkedAgent);
      await insertChannelNotification(pool, {
        sessionId: unlinkedSession,
        kind: 'turn_finished',
      });
      await insertChannelNotification(pool, { sessionId, kind: 'turn_finished' });
      const rows = await listTelegramFeed(pool, { limit: 20, retentionDays: 7 });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.notifications).toHaveLength(1);
    });
  });

  it('filters a decided permission out and still advances the cursor past it', async () => {
    await withFeedDb(async ({ pool, agentId, sessionId }) => {
      await addPermission(pool, agentId, sessionId, 'req-1');
      await pool.query(
        `INSERT INTO channel_notifications (agent_id, session_id, kind, request_id)
         VALUES ($1, $2, 'permission_requested', 'req-1')`,
        [agentId, sessionId],
      );
      await pool.query(
        "UPDATE session_permission_requests SET state = 'decided' WHERE session_id = $1 AND request_id = 'req-1'",
        [sessionId],
      );
      await insertChannelNotification(pool, { sessionId, kind: 'turn_finished' });

      const first = await listTelegramFeed(pool, { limit: 20, retentionDays: 7 });
      const notifications = first[0]?.notifications ?? [];
      expect(notifications.map((n) => n.kind)).toEqual(['permission_requested', 'turn_finished']);
      expect(notifications[0]?.deliver).toBe(false);
      expect(notifications[1]?.deliver).toBe(true);
      const second = await listTelegramFeed(pool, { limit: 20, retentionDays: 7 });
      expect(second[0]?.notifications).toEqual([]);
      // The cursor is the last considered row's id, not the last delivered.
      expect(BigInt(second[0]?.cursor ?? '0')).toBeGreaterThan(0n);
    });
  });

  it('filters an expired permission the same way', async () => {
    await withFeedDb(async ({ pool, agentId, sessionId }) => {
      await addPermission(pool, agentId, sessionId, 'req-1');
      await pool.query(
        `INSERT INTO channel_notifications (agent_id, session_id, kind, request_id)
         VALUES ($1, $2, 'permission_requested', 'req-1')`,
        [agentId, sessionId],
      );
      await pool.query(
        "UPDATE session_permission_requests SET state = 'expired' WHERE session_id = $1 AND request_id = 'req-1'",
        [sessionId],
      );
      const rows = await listTelegramFeed(pool, { limit: 20, retentionDays: 7 });
      expect(rows[0]?.notifications).toEqual([
        expect.objectContaining({ kind: 'permission_requested', deliver: false }),
      ]);
      expect(rows[0]?.cursor).not.toBe('0');
    });
  });

  it('fans the same notification out to two accounts with independent cursors; one account follows two agents', async () => {
    await withFeedDb(async ({ pool, agentId, sessionId, linkId }) => {
      await insertChannelNotification(pool, { sessionId, kind: 'turn_finished' });
      const secondLink = await addLink(pool, agentId, '22222');

      // The same account follows a second agent.
      const otherAgent = await addAgent(pool, 'agent-other');
      const otherSession = await addSession(pool, otherAgent);
      await addLink(pool, otherAgent, '11111');
      await insertChannelNotification(pool, { sessionId: otherSession, kind: 'turn_finished' });

      const rows = await listTelegramFeed(pool, { limit: 20, retentionDays: 7 });
      expect(rows).toHaveLength(3);
      const byLink = new Map(rows.map((row) => [row.linkId, row]));
      expect(byLink.get(linkId)?.notifications).toHaveLength(1);
      expect(byLink.get(secondLink)?.notifications).toHaveLength(1);
      expect(byLink.get(secondLink)?.agentId).toBe(agentId);
      // The one account's two links each have their own cursor.
      const accountLinks = rows.filter((row) => row.telegramUserId === '11111');
      expect(accountLinks).toHaveLength(2);
      for (const row of accountLinks) expect(row.cursor).not.toBe('0');

      // A second call is empty for every link: no re-send.
      expect(
        (await listTelegramFeed(pool, { limit: 20, retentionDays: 7 })).every(
          (row) => row.notifications.length === 0,
        ),
      ).toBe(true);
    });
  });

  it('persists the cursor in channel_links.feed_cursor across calls', async () => {
    await withFeedDb(async ({ pool, sessionId, linkId }) => {
      await insertChannelNotification(pool, { sessionId, kind: 'turn_finished' });
      const first = await listTelegramFeed(pool, { limit: 20, retentionDays: 7 });
      const cursor = first[0]?.cursor;
      const stored = await pool.query<{ feed_cursor: string }>(
        'SELECT feed_cursor FROM channel_links WHERE id = $1',
        [linkId],
      );
      expect(String(stored.rows[0]?.feed_cursor)).toBe(cursor);
    });
  });

  it('deletes and never returns a notification past the retention bound', async () => {
    await withFeedDb(async ({ pool, sessionId }) => {
      await insertChannelNotification(pool, { sessionId, kind: 'turn_finished' });
      await pool.query("UPDATE channel_notifications SET created_at = now() - interval '10 days'");
      const rows = await listTelegramFeed(pool, { limit: 20, retentionDays: 7 });
      expect(rows.every((row) => row.notifications.length === 0)).toBe(true);
      expect((await pool.query('SELECT 1 FROM channel_notifications')).rowCount).toBe(0);
    });
  });

  it('two concurrent feed calls on two pools deliver the items exactly once', async () => {
    const schema = await createTestSchema();
    try {
      const setup = schema.createPool(1);
      await runMigrations(setup, { dir: MIGRATIONS_DIR, log: () => {} });
      await upsertUser(setup, { sub: 'alice', username: 'alice', groups: [] });
      const agentId = randomUUID();
      await createAgent(setup, {
        id: agentId,
        name: 'agent-race',
        description: '',
        ownerSub: 'alice',
        harness: 'ccbox',
        storageMode: 'private',
        volumeName: `agent-${agentId}`,
        sharedVolumeName: null,
      });
      const session = await createSession(setup, {
        id: randomUUID(),
        agentId,
        title: 's',
        createdBy: 'alice',
      });
      await setup.query(
        `INSERT INTO channel_links (id, agent_id, user_sub, telegram_user_id) VALUES ($1, $2, 'alice', '11111')`,
        [randomUUID(), agentId],
      );
      for (let i = 0; i < 5; i += 1) {
        await insertChannelNotification(setup, { sessionId: session.id, kind: 'turn_finished' });
      }
      const pool1 = schema.createPool(2);
      const pool2 = schema.createPool(2);
      const [first, second] = await Promise.all([
        listTelegramFeed(pool1, { limit: 20, retentionDays: 7 }),
        listTelegramFeed(pool2, { limit: 20, retentionDays: 7 }),
      ]);
      const delivered =
        (first[0]?.notifications.length ?? 0) + (second[0]?.notifications.length ?? 0);
      expect(delivered).toBe(5);
    } finally {
      await schema.drop();
    }
  });

  it('caps items per link per call; the next call returns the rest', async () => {
    await withFeedDb(async ({ pool, sessionId }) => {
      for (let i = 0; i < 5; i += 1) {
        await insertChannelNotification(pool, { sessionId, kind: 'turn_finished' });
      }
      const first = await listTelegramFeed(pool, { limit: 2, retentionDays: 7 });
      expect(first[0]?.notifications).toHaveLength(2);
      const second = await listTelegramFeed(pool, { limit: 2, retentionDays: 7 });
      expect(second[0]?.notifications).toHaveLength(2);
      const third = await listTelegramFeed(pool, { limit: 2, retentionDays: 7 });
      expect(third[0]?.notifications).toHaveLength(1);
      const fourth = await listTelegramFeed(pool, { limit: 2, retentionDays: 7 });
      expect(fourth[0]?.notifications).toHaveLength(0);
    });
  });

  it('content retention removes the permission notification through the composite FK', async () => {
    await withFeedDb(async ({ pool, agentId, sessionId }) => {
      await addPermission(pool, agentId, sessionId, 'req-1');
      await insertChannelNotification(pool, {
        sessionId,
        kind: 'permission_requested',
        requestId: 'req-1',
      });
      // Retention deletes the session's events, outbox and request rows
      // (the session's last activity must be older than the bound).
      await pool.query("UPDATE sessions SET created_at = now() - interval '2 days' WHERE id = $1", [
        sessionId,
      ]);
      await deleteSessionContent(pool, sessionId, 1);
      expect((await pool.query('SELECT 1 FROM channel_notifications')).rowCount).toBe(0);
    });
  });
});
