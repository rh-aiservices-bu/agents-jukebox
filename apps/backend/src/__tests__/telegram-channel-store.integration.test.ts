// #390 — the Telegram channel's SQL against a real PostgreSQL: migration
// 046 idempotency, the hash-only code, the atomic single-use claim under two
// pools, the caps and partial uniques, confirm/deny/unlink, the cascades and
// the content-free notification projection.
//
// CI-only: `describeWithDatabase` skips without TEST_DATABASE_URL; a skip is
// not a pass. The DB-free route behaviour is `telegram-channel-routes.test.ts`.

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Pool } from 'pg';
import { expect, it } from 'vitest';

import {
  claimTelegramLinkCode,
  confirmTelegramClaim,
  createAgent,
  createSession,
  deleteAgent,
  deleteSession,
  denyTelegramClaim,
  getTelegramChannelState,
  getTelegramLinkStatus,
  insertChannelNotification,
  mintTelegramLinkCode,
  peekTelegramLinkCode,
  purgeExpiredChannelNotifications,
  unlinkTelegramChannel,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

const MIGRATION = '046-agent-telegram-channel.sql';
const CLAIM_TTL = 900;
const MAX_PENDING = 3;

interface Fixture {
  pool: Pool;
  agentId: string;
  sessionId: string;
}

async function withAgentDb(fn: (fixture: Fixture) => Promise<void>, max = 4): Promise<void> {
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
    await fn({ pool, agentId, sessionId: session.id });
  } finally {
    await s.drop();
  }
}

function hash(seed: string): string {
  return `${seed}`.padEnd(64, '0').slice(0, 64);
}

async function mint(pool: Pool, agentId: string, codeHash: string, ttl = 600) {
  return mintTelegramLinkCode(pool, { agentId, userSub: 'alice', codeHash, ttlSeconds: ttl });
}

async function claim(
  pool: Pool,
  codeHash: string,
  telegramUserId: string,
  telegramUsername: string | null = null,
) {
  return claimTelegramLinkCode(pool, {
    codeHash,
    telegramUserId,
    telegramUsername,
    claimTtlSeconds: CLAIM_TTL,
    maxPendingPerAgent: MAX_PENDING,
  });
}

async function linkAccount(pool: Pool, agentId: string, telegramUserId: string) {
  const codeHash = hash(randomUUID().replaceAll('-', ''));
  await mint(pool, agentId, codeHash);
  const claimed = await claim(pool, codeHash, telegramUserId);
  if (claimed.outcome !== 'claimed') throw new Error(`claim failed: ${claimed.outcome}`);
  const confirmed = await confirmTelegramClaim(pool, {
    agentId,
    claimId: claimed.claimId,
    userSub: 'alice',
  });
  if (confirmed.outcome !== 'confirmed') throw new Error(`confirm failed: ${confirmed.outcome}`);
  return confirmed.link;
}

describeWithDatabase('telegram channel store (#390)', () => {
  it('migration 046 re-runs as a no-op, twice, when submitted directly', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool(1);
      await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      const sql = readFileSync(join(MIGRATIONS_DIR, MIGRATION), 'utf8');
      // Submitted directly: runMigrations would skip the recorded version.
      await pool.query(sql);
      await pool.query(sql);
      const tables = await pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = current_schema()
            AND table_name IN ('channel_link_codes', 'channel_link_claims', 'channel_links', 'channel_notifications')
          ORDER BY table_name`,
      );
      expect(tables.rows.map((row) => row.table_name)).toEqual([
        'channel_link_claims',
        'channel_link_codes',
        'channel_links',
        'channel_notifications',
      ]);
    } finally {
      await s.drop();
    }
  });

  it("channel_notifications' column set is exactly ids, kind and created_at (invariant 9)", async () => {
    await withAgentDb(async ({ pool }) => {
      const columns = await pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'channel_notifications'
          ORDER BY column_name`,
      );
      expect(columns.rows.map((row) => row.column_name)).toEqual([
        'agent_id',
        'created_at',
        'id',
        'kind',
        'request_id',
        'session_id',
      ]);
    });
  });

  it('mints a hash only, replaces the previous code and purges expired codes globally', async () => {
    await withAgentDb(async ({ pool, agentId }) => {
      const first = hash('a'.repeat(64));
      await mint(pool, agentId, first);
      const peeked = await peekTelegramLinkCode(pool, first);
      expect(peeked).toEqual({ agentId, userSub: 'alice' });

      const second = hash('b'.repeat(64));
      await mint(pool, agentId, second);
      expect(await peekTelegramLinkCode(pool, first)).toBeUndefined();
      expect(await peekTelegramLinkCode(pool, second)).toEqual({ agentId, userSub: 'alice' });

      // An expired row from another agent is purged on the next mint.
      const otherAgent = randomUUID();
      await createAgent(pool, {
        id: otherAgent,
        name: `agent-${otherAgent.slice(0, 8)}`,
        description: '',
        ownerSub: 'alice',
        harness: 'ccbox',
        storageMode: 'private',
        volumeName: `agent-${otherAgent}`,
        sharedVolumeName: null,
      });
      const expired = hash('c'.repeat(64));
      await mint(pool, otherAgent, expired, 0);
      await mint(pool, agentId, hash('d'.repeat(64)));
      const remaining = await pool.query('SELECT 1 FROM channel_link_codes WHERE code_hash = $1', [
        expired,
      ]);
      expect(remaining.rowCount).toBe(0);
    });
  });

  it('two pools claim one code: exactly one wins', async () => {
    const s = await createTestSchema();
    try {
      const setup = s.createPool(1);
      await runMigrations(setup, { dir: MIGRATIONS_DIR, log: () => {} });
      await upsertUser(setup, { sub: 'alice', username: 'alice', groups: [] });
      const agentId = randomUUID();
      await createAgent(setup, {
        id: agentId,
        name: `agent-${agentId.slice(0, 8)}`,
        description: '',
        ownerSub: 'alice',
        harness: 'ccbox',
        storageMode: 'private',
        volumeName: `agent-${agentId}`,
        sharedVolumeName: null,
      });
      const codeHash = hash('e'.repeat(64));
      await mint(setup, agentId, codeHash);
      const pool1 = s.createPool(2);
      const pool2 = s.createPool(2);
      const outcomes = await Promise.all([
        claim(pool1, codeHash, '11111'),
        claim(pool2, codeHash, '22222'),
      ]);
      expect(outcomes.map((outcome) => outcome.outcome).sort()).toEqual(['claimed', 'not_found']);
    } finally {
      await s.drop();
    }
  });

  it('refuses an expired code, an already-linked account (code survives) and a fourth pending claim', async () => {
    await withAgentDb(async ({ pool, agentId }) => {
      const expiredHash = hash('f'.repeat(64));
      await mint(pool, agentId, expiredHash, 0);
      expect((await claim(pool, expiredHash, '11111')).outcome).toBe('not_found');

      await linkAccount(pool, agentId, '22222');
      const retryHash = hash('1'.repeat(64));
      await mint(pool, agentId, retryHash);
      expect((await claim(pool, retryHash, '22222')).outcome).toBe('already_linked');
      // The rollback kept the code: a different account can still claim it.
      expect((await claim(pool, retryHash, '33333')).outcome).toBe('claimed');

      const second = hash('2'.repeat(64));
      await mint(pool, agentId, second);
      expect((await claim(pool, second, '44444')).outcome).toBe('claimed');
      const third = hash('3'.repeat(64));
      await mint(pool, agentId, third);
      expect((await claim(pool, third, '55555')).outcome).toBe('claimed');

      // 3 pending now (33333, 44444, 55555).
      const fourth = hash('4'.repeat(64));
      await mint(pool, agentId, fourth);
      expect((await claim(pool, fourth, '66666')).outcome).toBe('claim_limit');

      // The same account's second pending claim is refused before the cap.
      const fifth = hash('5'.repeat(64));
      await mint(pool, agentId, fifth);
      expect((await claim(pool, fifth, '33333')).outcome).toBe('already_linked');
    });
  });

  it('confirms per account, leaves the other claims pending, and refuses an already-linked account', async () => {
    await withAgentDb(async ({ pool, agentId }) => {
      const code1 = hash('6'.repeat(64));
      const code2 = hash('7'.repeat(64));
      await mint(pool, agentId, code1);
      const claim1 = await claim(pool, code1, '11111', 'one_tg');
      await mint(pool, agentId, code2);
      const claim2 = await claim(pool, code2, '22222');
      if (claim1.outcome !== 'claimed' || claim2.outcome !== 'claimed') {
        throw new Error('claims failed');
      }
      const confirmed = await confirmTelegramClaim(pool, {
        agentId,
        claimId: claim1.claimId,
        userSub: 'alice',
      });
      expect(confirmed.outcome).toBe('confirmed');

      const state = await getTelegramChannelState(pool, agentId);
      expect(state.links).toHaveLength(1);
      expect(state.pendingClaims.map((c) => c.id)).toEqual([claim2.claimId]);
      expect(await getTelegramLinkStatus(pool, '11111')).toEqual({ pending: false, linked: true });
      expect(await getTelegramLinkStatus(pool, '22222')).toEqual({ pending: true, linked: false });

      const second = await confirmTelegramClaim(pool, {
        agentId,
        claimId: claim2.claimId,
        userSub: 'alice',
      });
      expect(second.outcome).toBe('confirmed');
      expect((await getTelegramChannelState(pool, agentId)).links).toHaveLength(2);

      // The same account cannot link twice: a fresh code + claim + confirm is
      // refused at the composite unique.
      const code3 = hash('8'.repeat(64));
      await mint(pool, agentId, code3);
      expect((await claim(pool, code3, '11111')).outcome).toBe('already_linked');
    });
  });

  it('the status read re-asserts the owner: an ownership transfer turns both booleans false', async () => {
    await withAgentDb(async ({ pool, agentId }) => {
      await linkAccount(pool, agentId, '11111');
      const pendingCode = hash('a'.repeat(64));
      await mint(pool, agentId, pendingCode);
      const pending = await claim(pool, pendingCode, '22222');
      if (pending.outcome !== 'claimed') throw new Error('claim failed');
      expect(await getTelegramLinkStatus(pool, '11111')).toEqual({ pending: false, linked: true });
      expect(await getTelegramLinkStatus(pool, '22222')).toEqual({ pending: true, linked: false });

      await upsertUser(pool, { sub: 'bob', username: 'bob', groups: [] });
      await pool.query("UPDATE agents SET owner_sub = 'bob' WHERE id = $1", [agentId]);

      // The link and claim rows still name alice, but the feed's join would
      // serve neither: the status must not advertise a stale binding.
      expect(await getTelegramLinkStatus(pool, '11111')).toEqual({ pending: false, linked: false });
      expect(await getTelegramLinkStatus(pool, '22222')).toEqual({ pending: false, linked: false });
    });
  });

  it('purges an old notification with no link left (channel off or unlinked)', async () => {
    await withAgentDb(async ({ pool, agentId, sessionId }) => {
      await pool.query(
        `INSERT INTO channel_notifications (agent_id, session_id, kind)
         VALUES ($1, $2, 'turn_finished')`,
        [agentId, sessionId],
      );
      await pool.query("UPDATE channel_notifications SET created_at = now() - interval '10 days'");
      // No channel_links row: the channel is off / the link was removed, so
      // the bot's feed read can never run this purge.
      expect(await purgeExpiredChannelNotifications(pool, 7)).toBe(1);
      expect((await pool.query('SELECT 1 FROM channel_notifications')).rowCount).toBe(0);

      // A row inside the bound is kept (and the purge is a plain DELETE).
      await pool.query(
        `INSERT INTO channel_notifications (agent_id, session_id, kind)
         VALUES ($1, $2, 'turn_finished')`,
        [agentId, sessionId],
      );
      expect(await purgeExpiredChannelNotifications(pool, 7)).toBe(0);
      expect((await pool.query('SELECT 1 FROM channel_notifications')).rowCount).toBe(1);
    });
  });

  it('denies, deletes on unlink, and removes nothing on a second unlink', async () => {
    await withAgentDb(async ({ pool, agentId }) => {
      const deniedCode = hash('9'.repeat(64));
      await mint(pool, agentId, deniedCode);
      const pending = await claim(pool, deniedCode, '11111');
      if (pending.outcome !== 'claimed') throw new Error('claim failed');
      expect(await denyTelegramClaim(pool, { agentId, claimId: pending.claimId })).toBe('denied');
      expect(await denyTelegramClaim(pool, { agentId, claimId: pending.claimId })).toBe(
        'not_found',
      );

      const link = await linkAccount(pool, agentId, '22222');
      expect(await unlinkTelegramChannel(pool, { agentId, linkId: link.id })).toBe(true);
      expect(await unlinkTelegramChannel(pool, { agentId, linkId: link.id })).toBe(false);
      expect((await getTelegramChannelState(pool, agentId)).links).toEqual([]);
    });
  });

  it('cascades: agent delete clears the four tables; user, session and request deletes clear their rows', async () => {
    await withAgentDb(async ({ pool, agentId, sessionId }) => {
      const link = await linkAccount(pool, agentId, '11111');
      await pool.query(
        `INSERT INTO session_permission_requests (session_id, request_id, agent_id, options, expires_at)
         VALUES ($1, 'req-1', $2, ARRAY['allow_once'], now() + interval '300 seconds')`,
        [sessionId, agentId],
      );
      await insertChannelNotification(pool, {
        sessionId,
        kind: 'permission_requested',
        requestId: 'req-1',
      });
      await insertChannelNotification(pool, { sessionId, kind: 'turn_finished' });

      // Deleting the permission request removes its notification only.
      await pool.query(
        "DELETE FROM session_permission_requests WHERE session_id = $1 AND request_id = 'req-1'",
        [sessionId],
      );
      let notifications = await pool.query('SELECT kind FROM channel_notifications ORDER BY kind');
      expect(notifications.rows).toEqual([{ kind: 'turn_finished' }]);

      // A session delete removes its notifications. The permission request
      // row must exist first (the FK; the real writer inserts after it).
      await pool.query(
        `INSERT INTO session_permission_requests (session_id, request_id, agent_id, options, expires_at)
         VALUES ($1, 'req-1', $2, ARRAY['allow_once'], now() + interval '300 seconds')`,
        [sessionId, agentId],
      );
      await insertChannelNotification(pool, {
        sessionId,
        kind: 'permission_requested',
        requestId: 'req-1',
      });
      await deleteSession(pool, agentId, sessionId);
      notifications = await pool.query('SELECT 1 FROM channel_notifications');
      expect(notifications.rowCount).toBe(0);

      // A user delete cascades channel rows that reference that user.
      await upsertUser(pool, { sub: 'bob', username: 'bob', groups: [] });
      await pool.query(
        `INSERT INTO channel_links (id, agent_id, user_sub, telegram_user_id)
         VALUES ($1, $2, 'bob', '99999')`,
        [randomUUID(), agentId],
      );
      await pool.query("DELETE FROM users WHERE sub = 'bob'");
      expect(await pool.query("SELECT 1 FROM channel_links WHERE user_sub = 'bob'")).toHaveProperty(
        'rowCount',
        0,
      );

      // An agent delete cascades codes, claims, links and notifications.
      await deleteAgent(pool, agentId, 'alice');
      for (const table of [
        'channel_link_codes',
        'channel_link_claims',
        'channel_links',
        'channel_notifications',
      ]) {
        const result = await pool.query(`SELECT 1 FROM ${table}`);
        expect(result.rowCount, table).toBe(0);
      }
      expect(link.id).toBeDefined();
    });
  });

  it('insertChannelNotification writes nothing without a link, one row per kind with one, and no duplicate permission row', async () => {
    await withAgentDb(async ({ pool, agentId, sessionId }) => {
      await insertChannelNotification(pool, { sessionId, kind: 'turn_finished' });
      expect((await pool.query('SELECT 1 FROM channel_notifications')).rowCount).toBe(0);

      await linkAccount(pool, agentId, '11111');
      await pool.query(
        `INSERT INTO session_permission_requests (session_id, request_id, agent_id, options, expires_at)
         VALUES ($1, 'req-1', $2, ARRAY['allow_once'], now() + interval '300 seconds')`,
        [sessionId, agentId],
      );
      await insertChannelNotification(pool, {
        sessionId,
        kind: 'permission_requested',
        requestId: 'req-1',
      });
      await insertChannelNotification(pool, {
        sessionId,
        kind: 'permission_requested',
        requestId: 'req-1',
      });
      await insertChannelNotification(pool, { sessionId, kind: 'turn_finished' });

      const rows = await pool.query<{ kind: string }>(
        'SELECT kind FROM channel_notifications ORDER BY kind',
      );
      expect(rows.rows).toEqual([{ kind: 'permission_requested' }, { kind: 'turn_finished' }]);

      // The CHECK rejects a permission row without a request id and a turn
      // row with one; the kind CHECK rejects anything else.
      await expect(
        pool.query(
          `INSERT INTO channel_notifications (agent_id, session_id, kind) VALUES ($1, $2, 'permission_requested')`,
          [agentId, sessionId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(
          `INSERT INTO channel_notifications (agent_id, session_id, kind, request_id) VALUES ($1, $2, 'turn_finished', 'req-1')`,
          [agentId, sessionId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(
          `INSERT INTO channel_notifications (agent_id, session_id, kind) VALUES ($1, $2, 'unknown')`,
          [agentId, sessionId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });
});
