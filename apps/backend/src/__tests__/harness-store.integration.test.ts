// #90 — DB integration for `harnesses` (migration 008) and its store. Runs
// against a real PostgreSQL when TEST_DATABASE_URL is set; skips in-container
// (no Postgres) — the PR's `postgres:16` CI job is the evidence. Starts from a
// bare `createTestSchema()` + `runMigrations` (never an already-migrated
// schema, the 8.1 rule).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  type Harness,
  type HarnessCatalogEntry,
  isChatCatalogDeclared,
  parseImagePin,
} from '@agents-jukebox/shared';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';

import { DEFAULT_HARNESS_CATALOG } from '../config.js';
import {
  countAgentsForHarness,
  createAgent,
  deleteHarness,
  getHarness,
  HarnessExistsError,
  insertHarness,
  listEnabledHarnesses,
  listHarnesses,
  seedHarnessCatalog,
  updateHarness,
  upsertUser,
} from '../db/index.js';
import { listMigrations, MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

/** A migrated-but-unseeded schema (the migration's own state). */
async function withSchema(fn: (pool: Pool) => Promise<void>): Promise<void> {
  const s = await createTestSchema();
  try {
    const pool = s.createPool();
    await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
    await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
    await fn(pool);
  } finally {
    await s.drop();
  }
}

async function createTestAgent(pool: Pool, name: string, harness: Harness): Promise<string> {
  const id = randomUUID();
  await createAgent(pool, {
    id,
    name,
    description: '',
    ownerSub: 'alice',
    harness,
    storageMode: 'private',
    volumeName: `agent-${id}`,
    sharedVolumeName: null,
  });
  return id;
}

describeWithDatabase('harness catalog store (integration)', () => {
  it('migration 008 applies from a bare schema, re-runs are a no-op, the SQL is idempotent', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('008-harness-catalog.sql');
      expect(first.applied).toContain('022-harness-interfaces.sql');

      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      const sql = readFileSync(join(MIGRATIONS_DIR, '008-harness-catalog.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();

      // #354 — 022 is additive + IF NOT EXISTS: a hand re-run is a no-op.
      const interfacesSql = readFileSync(
        join(MIGRATIONS_DIR, '022-harness-interfaces.sql'),
        'utf8',
      );
      await expect(pool.query(interfacesSql)).resolves.toBeDefined();
      await expect(pool.query(interfacesSql)).resolves.toBeDefined();
    } finally {
      await s.drop();
    }
  });

  it('seedHarnessCatalog seeds exactly the six keys from DEFAULT_HARNESS_CATALOG', async () => {
    await withSchema(async (pool) => {
      await seedHarnessCatalog(pool, DEFAULT_HARNESS_CATALOG);
      const rows = await listHarnesses(pool);
      expect(rows.map((row) => row.key)).toEqual([
        'ccbox',
        'cxbox',
        'hmbox',
        'ocbox',
        'ompbox',
        'qcbox',
      ]);
      for (const row of rows) {
        const seeded = DEFAULT_HARNESS_CATALOG[row.key];
        expect(row.image).toBe(seeded.image);
        expect(row.cpu).toBe(seeded.cpu);
        expect(row.memory).toBe(seeded.memory);
        // The pin metadata is parsed, the rest is column defaults.
        expect(row.tag).toBe(parseImagePin(seeded.image)?.tag);
        expect(row.digest).toMatch(/^[0-9a-f]{64}$/);
        expect(row.displayName).toBeNull();
        expect(row.defaultCommand).toEqual([]);
        expect(row.volumeSize).toBeNull();
        expect(row.profileTemplate).toBeNull();
        expect(row.exposedPort).toBeNull();
        expect(row.serviceName).toBeNull();
        // #194 — a boot-seeded row has no console provenance.
        expect(row.updatedBy).toBeNull();
        expect(row.enabled).toBe(true);
      }
      expect(await listEnabledHarnesses(pool)).toHaveLength(6);
    });
  });

  // #354 — the existing-row upgrade path: a deployment that predates 022
  // gets terminal-only defaults backfilled, and a hand re-run stays a no-op.
  it('migration 022 upgrades a pre-022 row to terminal-only defaults', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      for (const migration of listMigrations(MIGRATIONS_DIR).filter((m) => m.version < 22)) {
        await pool.query(readFileSync(migration.path, 'utf8'));
      }
      await pool.query(
        `INSERT INTO harnesses (key, image, cpu, memory) VALUES ('ccbox', $1, '2', '4Gi')`,
        [DEFAULT_HARNESS_CATALOG.ccbox.image],
      );

      const sql = readFileSync(join(MIGRATIONS_DIR, '022-harness-interfaces.sql'), 'utf8');
      await pool.query(sql);
      await pool.query(sql);

      const row = await getHarness(pool, 'ccbox');
      if (row === undefined) throw new Error('ccbox row missing after migration 022');
      expect(row).toMatchObject({
        interfaces: ['terminal'],
        sessionCommand: [],
        sessionResume: false,
      });
      expect(isChatCatalogDeclared(row)).toBe(false);
    } finally {
      await s.drop();
    }
  });

  // #354 — the admin PUT's store half round-trips the chat declaration and a
  // boot re-seed (ON CONFLICT DO NOTHING) never rewrites it.
  it('an admin chat declaration round-trips and survives a re-seed', async () => {
    await withSchema(async (pool) => {
      await seedHarnessCatalog(pool, DEFAULT_HARNESS_CATALOG);
      const seeded = new Map((await listHarnesses(pool)).map((row) => [row.key, row]));
      // Every shipped row lands exactly as compiled (ccbox chat since #385).
      for (const key of Object.keys(DEFAULT_HARNESS_CATALOG) as Array<
        keyof typeof DEFAULT_HARNESS_CATALOG
      >) {
        const compiled = DEFAULT_HARNESS_CATALOG[key];
        expect(seeded.get(key)).toMatchObject({
          interfaces: [...compiled.interfaces],
          sessionCommand: [...compiled.sessionCommand],
          sessionResume: compiled.sessionResume,
        });
      }
      expect(isChatCatalogDeclared(seeded.get('ccbox') as HarnessCatalogEntry)).toBe(true);

      // The reverse direction: an admin terminal-only declaration survives a
      // re-seed (the seed never clobbers an existing row).
      await updateHarness(pool, 'ccbox', {
        interfaces: ['terminal'],
        sessionCommand: [],
        sessionResume: false,
      });
      await seedHarnessCatalog(pool, DEFAULT_HARNESS_CATALOG);
      const terminal = await getHarness(pool, 'ccbox');
      if (terminal === undefined) throw new Error('ccbox row missing after the re-seed');
      expect(terminal).toMatchObject({
        interfaces: ['terminal'],
        sessionCommand: [],
        sessionResume: false,
      });
      expect(isChatCatalogDeclared(terminal)).toBe(false);

      // A declared chat row round-trips and survives the re-seed too.
      await updateHarness(pool, 'ccbox', {
        interfaces: ['terminal', 'chat'],
        sessionCommand: ['opencode', 'acp'],
        sessionResume: true,
      });
      const edited = await getHarness(pool, 'ccbox');
      if (edited === undefined) throw new Error('ccbox row missing after the admin edit');
      expect(edited).toMatchObject({
        interfaces: ['terminal', 'chat'],
        sessionCommand: ['opencode', 'acp'],
        sessionResume: true,
      });
      expect(isChatCatalogDeclared(edited)).toBe(true);

      await seedHarnessCatalog(pool, DEFAULT_HARNESS_CATALOG);
      const reseeded = await getHarness(pool, 'ccbox');
      if (reseeded === undefined) throw new Error('ccbox row missing after the re-seed');
      expect(reseeded).toMatchObject({
        interfaces: ['terminal', 'chat'],
        sessionCommand: ['opencode', 'acp'],
        sessionResume: true,
      });
      expect(isChatCatalogDeclared(reseeded)).toBe(true);
    });
  });

  it('re-seeding does not clobber an admin edit', async () => {
    await withSchema(async (pool) => {
      await seedHarnessCatalog(pool, DEFAULT_HARNESS_CATALOG);
      await updateHarness(pool, 'qcbox', {
        displayName: 'Qwen Code box',
        enabled: false,
        cpu: '1',
        profileTemplate: { displayName: 'Qwen profile' },
      });
      await seedHarnessCatalog(pool, DEFAULT_HARNESS_CATALOG);
      const row = await getHarness(pool, 'qcbox');
      expect(row).toMatchObject({
        displayName: 'Qwen Code box',
        enabled: false,
        cpu: '1',
        profileTemplate: { displayName: 'Qwen profile' },
      });
      expect(await listEnabledHarnesses(pool)).toHaveLength(5);
    });
  });

  it('insertHarness refuses a duplicate key with HarnessExistsError', async () => {
    await withSchema(async (pool) => {
      await seedHarnessCatalog(pool, DEFAULT_HARNESS_CATALOG);
      await expect(
        insertHarness(pool, {
          key: 'ccbox',
          displayName: null,
          image: DEFAULT_HARNESS_CATALOG.ccbox.image,
          tag: null,
          digest: null,
          defaultCommand: [],
          cpu: '2',
          memory: '4Gi',
          volumeSize: null,
          enabled: true,
          profileTemplate: null,
          exposedPort: null,
          serviceName: null,
        }),
      ).rejects.toBeInstanceOf(HarnessExistsError);
    });
  });

  it('updateHarness: unknown key -> undefined; a known key updates fields and bumps updated_at', async () => {
    await withSchema(async (pool) => {
      await seedHarnessCatalog(pool, DEFAULT_HARNESS_CATALOG);
      expect(await updateHarness(pool, 'foobox' as Harness, { enabled: false })).toBeUndefined();
      // A known "old" marker makes the bump deterministic (now() has
      // microsecond resolution and two statements could share it).
      await pool.query(
        "UPDATE harnesses SET updated_at = '2020-01-01T00:00:00Z' WHERE key = 'qcbox'",
      );
      const updated = await updateHarness(pool, 'qcbox', {
        enabled: false,
        displayName: 'Qwen Code box',
      });
      expect(updated).toMatchObject({ key: 'qcbox', enabled: false, displayName: 'Qwen Code box' });
      expect(new Date(String(updated?.updatedAt)).getTime()).toBeGreaterThan(
        Date.parse('2020-01-01T00:00:00Z'),
      );
    });
  });

  it('insertHarness/updateHarness stamp updated_by; the boot seed leaves it NULL', async () => {
    await withSchema(async (pool) => {
      await seedHarnessCatalog(pool, DEFAULT_HARNESS_CATALOG);
      // The create path (a harness deleted earlier, then re-created).
      await deleteHarness(pool, 'ocbox');
      const inserted = await insertHarness(pool, {
        key: 'ocbox',
        displayName: null,
        image: DEFAULT_HARNESS_CATALOG.ocbox.image,
        tag: null,
        digest: null,
        defaultCommand: [],
        cpu: DEFAULT_HARNESS_CATALOG.ocbox.cpu,
        memory: DEFAULT_HARNESS_CATALOG.ocbox.memory,
        volumeSize: null,
        enabled: true,
        profileTemplate: null,
        exposedPort: null,
        serviceName: null,
        updatedBy: 'admin-sub',
      });
      expect(inserted.updatedBy).toBe('admin-sub');
      expect((await getHarness(pool, 'ocbox'))?.updatedBy).toBe('admin-sub');

      // The update path stamps the editing administrator and moves the date.
      await pool.query(
        "UPDATE harnesses SET updated_at = '2020-01-01T00:00:00Z' WHERE key = 'qcbox'",
      );
      const updated = await updateHarness(pool, 'qcbox', {
        enabled: false,
        updatedBy: 'other-admin',
      });
      expect(updated?.updatedBy).toBe('other-admin');
      expect(new Date(String(updated?.updatedAt)).getTime()).toBeGreaterThan(
        Date.parse('2020-01-01T00:00:00Z'),
      );

      // Re-seeding never invents provenance: every boot-seeded row stays NULL.
      await seedHarnessCatalog(pool, DEFAULT_HARNESS_CATALOG);
      for (const row of await listHarnesses(pool)) {
        if (row.key === 'ccbox' || row.key === 'cxbox' || row.key === 'ompbox') {
          expect(row.updatedBy, row.key).toBeNull();
        }
      }
    });
  });

  it('countAgentsForHarness counts the agents referencing the key; deleteHarness reports the row', async () => {
    await withSchema(async (pool) => {
      await seedHarnessCatalog(pool, DEFAULT_HARNESS_CATALOG);
      await createTestAgent(pool, 'agent-one', 'qcbox');
      await createTestAgent(pool, 'agent-two', 'qcbox');
      await createTestAgent(pool, 'agent-three', 'ccbox');
      expect(await countAgentsForHarness(pool, 'qcbox')).toBe(2);
      expect(await countAgentsForHarness(pool, 'ocbox')).toBe(0);

      expect(await deleteHarness(pool, 'foobox' as Harness)).toBe(false);
      expect(await deleteHarness(pool, 'ocbox')).toBe(true);
      expect(await getHarness(pool, 'ocbox')).toBeUndefined();
    });
  });

  it('the CHECKs hold: profile_template must be a JSON object, exposed_port 1..65535', async () => {
    await withSchema(async (pool) => {
      await seedHarnessCatalog(pool, DEFAULT_HARNESS_CATALOG);
      await expect(
        pool.query("UPDATE harnesses SET profile_template = '[1]'::jsonb WHERE key = 'ccbox'"),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query("UPDATE harnesses SET exposed_port = 0 WHERE key = 'ccbox'"),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query("UPDATE harnesses SET exposed_port = 65536 WHERE key = 'ccbox'"),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });
});
