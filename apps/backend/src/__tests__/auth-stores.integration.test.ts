import { expect, it } from 'vitest';

import {
  consumeOAuthState,
  deleteExpiredOAuthStates,
  getUser,
  saveOAuthState,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

describeWithDatabase('auth stores (integration)', () => {
  it('migrations 002 and 003 apply', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const result = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(result.applied).toContain('002-users.sql');
      expect(result.applied).toContain('003-oauth-states.sql');

      const tables = await pool.query<{ to_regclass: string }>(
        "SELECT to_regclass('users')::text AS to_regclass",
      );
      expect(tables.rows[0]?.to_regclass).not.toBeNull();
    } finally {
      await s.drop();
    }
  });

  it('upsertUser inserts then updates groups and last_login_at', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });

      const inserted = await upsertUser(pool, {
        sub: 'user-1',
        username: 'alice',
        email: 'alice@example.com',
        groups: [],
      });
      expect(inserted.groups).toEqual([]);

      await new Promise((r) => setTimeout(r, 10));
      const updated = await upsertUser(pool, {
        sub: 'user-1',
        username: 'alice',
        email: 'alice@example.com',
        groups: ['/agents-jukebox-admins'],
      });
      expect(updated.groups).toEqual(['/agents-jukebox-admins']);
      expect(updated.lastLoginAt.getTime()).toBeGreaterThan(inserted.lastLoginAt.getTime());

      const fetched = await getUser(pool, 'user-1');
      expect(fetched?.groups).toEqual(['/agents-jukebox-admins']);
    } finally {
      await s.drop();
    }
  });

  it('the groups check constraint rejects a non-array value', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      await expect(
        pool.query(`INSERT INTO users (sub, username, groups) VALUES ($1, $2, $3::jsonb)`, [
          'user-2',
          'bob',
          '"not-an-array"',
        ]),
      ).rejects.toThrow();
    } finally {
      await s.drop();
    }
  });

  it('consumeOAuthState is single-use and reports live=false after expiry', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });

      await saveOAuthState(pool, {
        state: 'state-1',
        codeVerifier: 'verifier-1',
        nonce: 'nonce-1',
        ttlSeconds: 600,
      });
      const first = await consumeOAuthState(pool, 'state-1');
      expect(first).toEqual({ codeVerifier: 'verifier-1', nonce: 'nonce-1', live: true });
      const second = await consumeOAuthState(pool, 'state-1');
      expect(second).toBeUndefined();

      await saveOAuthState(pool, {
        state: 'state-2',
        codeVerifier: 'verifier-2',
        nonce: 'nonce-2',
        ttlSeconds: -1,
      });
      const expired = await consumeOAuthState(pool, 'state-2');
      expect(expired).toEqual({ codeVerifier: 'verifier-2', nonce: 'nonce-2', live: false });
    } finally {
      await s.drop();
    }
  });

  it('caps oauth_states at maxRows, keeping the latest-expiring rows (#105)', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });

      const save = (state: string, ttlSeconds: number) =>
        saveOAuthState(pool, { state, codeVerifier: 'v', nonce: 'n', ttlSeconds, maxRows: 3 });
      const count = async (): Promise<number> => {
        const result = await pool.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM oauth_states',
        );
        return result.rows[0]?.count ?? -1;
      };

      await save('old-1', 60);
      expect(await count()).toBeLessThanOrEqual(3);
      await save('old-2', 90);
      expect(await count()).toBeLessThanOrEqual(3);
      await save('old-3', 120);
      expect(await count()).toBeLessThanOrEqual(3);

      // A longer-lived login must survive the trim: the soonest-to-expire
      // row (old-1) is dropped, not the newest row.
      await save('fresh', 600);
      expect(await count()).toBe(3);
      const remaining = await pool.query<{ state: string }>(
        'SELECT state FROM oauth_states ORDER BY state',
      );
      expect(remaining.rows).toEqual([{ state: 'fresh' }, { state: 'old-2' }, { state: 'old-3' }]);
    } finally {
      await s.drop();
    }
  });

  it('deleteExpiredOAuthStates removes only the expired rows', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });

      await saveOAuthState(pool, {
        state: 'live',
        codeVerifier: 'v',
        nonce: 'n',
        ttlSeconds: 600,
      });
      await saveOAuthState(pool, {
        state: 'expired',
        codeVerifier: 'v',
        nonce: 'n',
        ttlSeconds: -1,
      });

      const deleted = await deleteExpiredOAuthStates(pool);
      expect(deleted).toBe(1);

      const remaining = await pool.query('SELECT state FROM oauth_states');
      expect(remaining.rows).toEqual([{ state: 'live' }]);
    } finally {
      await s.drop();
    }
  });
});
