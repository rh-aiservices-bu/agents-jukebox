// #135 — the exact username lookup and the one-batch display-name read
// against a real PostgreSQL (CI-only: TEST_DATABASE_URL gates the suite).
import type { Pool } from 'pg';
import { expect, it } from 'vitest';
import { findUsersByUsername, upsertUser, usernamesForSubs } from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

async function withUsersDb(fn: (pool: Pool) => Promise<void>): Promise<void> {
  const s = await createTestSchema();
  try {
    const pool = s.createPool();
    await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
    await fn(pool);
  } finally {
    await s.drop();
  }
}

describeWithDatabase('user-store username lookup (#135)', () => {
  it('S1 an exact stored username resolves to its principal', async () => {
    await withUsersDb(async (pool) => {
      await upsertUser(pool, { sub: 'alice-sub', username: 'alice', groups: [] });
      await expect(findUsersByUsername(pool, 'alice')).resolves.toEqual([
        { sub: 'alice-sub', username: 'alice' },
      ]);
    });
  });

  it('S2 prefix, wildcard, empty and case variants are non-matches', async () => {
    await withUsersDb(async (pool) => {
      await upsertUser(pool, { sub: 'alice-sub', username: 'alice', groups: [] });
      for (const value of ['al', '%', 'alice%', '', 'Alice']) {
        await expect(findUsersByUsername(pool, value)).resolves.toEqual([]);
      }
    });
  });

  it('S3 duplicate usernames return both rows (LIMIT 2); the route maps that to 404', async () => {
    await withUsersDb(async (pool) => {
      await upsertUser(pool, { sub: 'alice-sub', username: 'alice', groups: [] });
      await upsertUser(pool, { sub: 'alice-sub-2', username: 'alice', groups: [] });
      const rows = await findUsersByUsername(pool, 'alice');
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((r) => r.sub))).toEqual(new Set(['alice-sub', 'alice-sub-2']));
    });
  });

  it('S4 a rename (upsert) moves the match to the new snapshot', async () => {
    await withUsersDb(async (pool) => {
      await upsertUser(pool, { sub: 'alice-sub', username: 'alice', groups: [] });
      await upsertUser(pool, { sub: 'alice-sub', username: 'alice2', groups: [] });
      await expect(findUsersByUsername(pool, 'alice')).resolves.toEqual([]);
      await expect(findUsersByUsername(pool, 'alice2')).resolves.toEqual([
        { sub: 'alice-sub', username: 'alice2' },
      ]);
    });
  });

  it('S5 the batch read dedupes its input and returns one entry per existing row', async () => {
    await withUsersDb(async (pool) => {
      await upsertUser(pool, { sub: 'alice-sub', username: 'alice', groups: [] });
      await upsertUser(pool, { sub: 'bob-sub', username: 'bob', groups: [] });
      const names = await usernamesForSubs(pool, ['alice-sub', 'bob-sub', 'missing', 'alice-sub']);
      expect(names).toEqual(
        new Map([
          ['alice-sub', 'alice'],
          ['bob-sub', 'bob'],
        ]),
      );
      await expect(usernamesForSubs(pool, [])).resolves.toEqual(new Map());
    });
  });
});
