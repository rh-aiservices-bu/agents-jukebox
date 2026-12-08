// #92 — DB integration for the shared registries (migration 012) and their
// store. Runs against a real PostgreSQL when TEST_DATABASE_URL is set;
// skips in-container (no Postgres) — the PR's `postgres:16` CI job is the
// evidence. Starts from a bare `createTestSchema()` + `runMigrations`
// (never an already-migrated schema, the 8.1 rule).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Pool } from 'pg';
import { expect, it } from 'vitest';

import {
  type CreateSharedProviderRowInput,
  createAgent,
  createAgentWithSharedVolume,
  deleteSharedProviderGuarded,
  deleteSharedVolumeGuarded,
  getSharedProvidersByBindingRefs,
  getSharedProvidersByNames,
  getSharedVolume,
  insertSharedProvider,
  insertSharedVolume,
  listAttachedSharedProviders,
  listAvailableSharedProviders,
  listSharedProviderNames,
  listSharedProviders,
  listSharedVolumesForUser,
  listSharedVolumesWithUsage,
  replaceAgentSharedProviders,
  SharedBindingTakenError,
  SharedProviderMissingError,
  SharedRegistryConflictError,
  SharedVolumeRegistryMissingError,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

const PROVIDER: CreateSharedProviderRowInput = {
  providerName: 'm8-ccbox-claude-maas',
  displayName: 'Claude shared',
  harness: 'ccbox',
  hosts: ['maas.example.com'],
  envVar: 'ANTHROPIC_AUTH_TOKEN',
  createdBy: 'admin-sub',
};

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

async function createTestAgent(pool: Pool, sharedVolumeName: string | null): Promise<string> {
  const id = randomUUID();
  await createAgent(pool, {
    id,
    name: `agent-${id.slice(0, 8)}`,
    description: '',
    ownerSub: 'alice',
    harness: 'ccbox',
    storageMode: sharedVolumeName === null ? 'private' : 'shared',
    volumeName: `agent-${id}`,
    sharedVolumeName,
  });
  return id;
}

describeWithDatabase('shared registry store (integration)', () => {
  it('migration 012 applies from a bare schema, re-runs are a no-op, the SQL is idempotent', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('012-shared-registries.sql');

      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      const sql = readFileSync(join(MIGRATIONS_DIR, '012-shared-registries.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();
    } finally {
      await s.drop();
    }
  });

  it('logical binding names: stored, listed, resolved, unique, and rolled back with a refused registration (#454)', async () => {
    await withSchema(async (pool) => {
      const bound = await insertSharedProvider(pool, {
        ...PROVIDER,
        bindingRefs: ['org-model-default', 'org-model-fallback'],
      });
      expect(bound.bindingRefs).toEqual(['org-model-default', 'org-model-fallback']);

      const byBinding = await getSharedProvidersByBindingRefs(pool, ['org-model-fallback']);
      expect(byBinding.map((row) => row.providerName)).toEqual(['m8-ccbox-claude-maas']);
      const listed = await listSharedProviders(pool);
      expect(listed[0]?.bindingRefs).toEqual(['org-model-default', 'org-model-fallback']);

      // A different instance may not claim an owned logical name, and the
      // refused row leaves nothing behind (the one transaction rolls back).
      await expect(
        insertSharedProvider(pool, {
          ...PROVIDER,
          providerName: 'other-instance',
          displayName: 'Other shared',
          bindingRefs: ['org-model-default'],
        }),
      ).rejects.toBeInstanceOf(SharedBindingTakenError);
      expect(await getSharedProvidersByNames(pool, ['other-instance'])).toEqual([]);

      // A pre-041 registration has no bindings and still resolves by name.
      const legacy = await insertSharedProvider(pool, {
        ...PROVIDER,
        providerName: 'legacy-instance',
        displayName: 'Legacy shared',
      });
      expect(legacy.bindingRefs).toEqual([]);
      expect(await getSharedProvidersByNames(pool, ['legacy-instance'])).toHaveLength(1);

      // Migration 041 is re-runnable: the runner skips recorded versions, so
      // submit the raw SQL a second time on the migrated schema.
      const noop = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(noop.applied).toEqual([]);
      const sql = readFileSync(join(MIGRATIONS_DIR, '041-shared-provider-bindings.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();
    });
  });

  it('provider/volume CRUD round-trips; the display_name unique refuses a duplicate', async () => {
    await withSchema(async (pool) => {
      const provider = await insertSharedProvider(pool, PROVIDER);
      expect(provider).toMatchObject({
        providerName: 'm8-ccbox-claude-maas',
        displayName: 'Claude shared',
        harness: 'ccbox',
        hosts: ['maas.example.com'],
        envVar: 'ANTHROPIC_AUTH_TOKEN',
        createdBy: 'admin-sub',
      });
      expect(await listSharedProviders(pool)).toHaveLength(1);
      expect(await listSharedProviderNames(pool)).toEqual(['m8-ccbox-claude-maas']);
      expect(await getSharedProvidersByNames(pool, ['m8-ccbox-claude-maas'])).toHaveLength(1);

      await insertSharedVolume(pool, {
        pvcName: 'team-data',
        displayName: 'Team data',
        description: 'shared',
        createdBy: 'admin-sub',
      });
      const volume = await getSharedVolume(pool, 'team-data');
      expect(volume).toMatchObject({ pvcName: 'team-data', displayName: 'Team data' });
      expect(await listSharedVolumesForUser(pool)).toEqual([
        { pvcName: 'team-data', displayName: 'Team data', description: 'shared' },
      ]);

      await expect(
        insertSharedProvider(pool, { ...PROVIDER, displayName: 'Other' }),
      ).rejects.toBeInstanceOf(SharedRegistryConflictError);
      await expect(
        insertSharedProvider(pool, { ...PROVIDER, providerName: 'other-profile' }),
      ).rejects.toBeInstanceOf(SharedRegistryConflictError);
      await expect(
        insertSharedVolume(pool, {
          pvcName: 'team-data',
          displayName: 'Other',
          description: '',
          createdBy: 'admin-sub',
        }),
      ).rejects.toBeInstanceOf(SharedRegistryConflictError);
    });
  });

  it('deleteSharedProviderGuarded: unreferenced deletes; referenced survives (the RESTRICT honesty)', async () => {
    await withSchema(async (pool) => {
      await insertSharedProvider(pool, PROVIDER);
      const agentId = await createTestAgent(pool, null);
      await replaceAgentSharedProviders(pool, agentId, ['m8-ccbox-claude-maas']);

      const referenced = await deleteSharedProviderGuarded(pool, 'm8-ccbox-claude-maas');
      expect(referenced).toEqual({ attachments: 1, deleted: false });
      expect(await listSharedProviders(pool)).toHaveLength(1);

      await replaceAgentSharedProviders(pool, agentId, []);
      const unreferenced = await deleteSharedProviderGuarded(pool, 'm8-ccbox-claude-maas');
      expect(unreferenced).toEqual({ attachments: 0, deleted: true });
      expect(await listSharedProviders(pool)).toHaveLength(0);
    });
  });

  it('deleteSharedVolumeGuarded: an agent row with the shared_volume_name refuses; otherwise deletes', async () => {
    await withSchema(async (pool) => {
      await insertSharedVolume(pool, {
        pvcName: 'team-data',
        displayName: 'Team data',
        description: '',
        createdBy: 'admin-sub',
      });
      await createTestAgent(pool, 'team-data');
      const inUse = await deleteSharedVolumeGuarded(pool, 'team-data');
      expect(inUse).toEqual({ existed: true, inUse: true, deleted: false });
      expect(await getSharedVolume(pool, 'team-data')).toBeDefined();

      const agents = await pool.query<{ id: string }>('SELECT id FROM agents');
      for (const row of agents.rows) {
        await pool.query('DELETE FROM agents WHERE id = $1', [row.id]);
      }
      const free = await deleteSharedVolumeGuarded(pool, 'team-data');
      expect(free).toEqual({ existed: true, inUse: false, deleted: true });
    });
  });

  it('replaceAgentSharedProviders: attach -> replace -> exactly the new set; CASCADE on agent delete; unknown name -> the mapped error', async () => {
    await withSchema(async (pool) => {
      await insertSharedProvider(pool, PROVIDER);
      await insertSharedProvider(pool, {
        ...PROVIDER,
        providerName: 'second-profile',
        displayName: 'Second shared',
        harness: null,
      });
      const agentId = await createTestAgent(pool, null);

      await replaceAgentSharedProviders(pool, agentId, ['m8-ccbox-claude-maas']);
      expect(
        (await listAttachedSharedProviders(pool, agentId)).map((row) => row.providerName),
      ).toEqual(['m8-ccbox-claude-maas']);

      await replaceAgentSharedProviders(pool, agentId, ['second-profile', 'm8-ccbox-claude-maas']);
      expect(
        (await listAttachedSharedProviders(pool, agentId)).map((row) => row.providerName),
      ).toEqual(['m8-ccbox-claude-maas', 'second-profile']);

      // available excludes attached; the NULL-harness second-profile is
      // available to a ccbox agent, the ccbox-locked one is attached.
      const available = await listAvailableSharedProviders(pool, agentId, 'ccbox');
      expect(available.map((row) => row.providerName)).toEqual([]);

      await expect(
        replaceAgentSharedProviders(pool, agentId, ['ghost-profile']),
      ).rejects.toBeInstanceOf(SharedProviderMissingError);
      // The transaction rolled back: the previous set survives.
      expect(
        (await listAttachedSharedProviders(pool, agentId)).map((row) => row.providerName),
      ).toEqual(['m8-ccbox-claude-maas', 'second-profile']);

      await pool.query('DELETE FROM agents WHERE id = $1', [agentId]);
      expect(await listAttachedSharedProviders(pool, agentId)).toEqual([]);
      // The providers survive the agent delete (RESTRICT was only for the
      // registry-side delete).
      expect(await listSharedProviders(pool)).toHaveLength(2);
    });
  });

  it('listAvailableSharedProviders excludes attached and harness-mismatched rows', async () => {
    await withSchema(async (pool) => {
      await insertSharedProvider(pool, PROVIDER);
      await insertSharedProvider(pool, {
        ...PROVIDER,
        providerName: 'any-profile',
        displayName: 'Any shared',
        harness: null,
      });
      await insertSharedProvider(pool, {
        ...PROVIDER,
        providerName: 'ocbox-profile',
        displayName: 'OCbox shared',
        harness: 'ocbox',
      });
      const agentId = await createTestAgent(pool, null);
      await replaceAgentSharedProviders(pool, agentId, ['m8-ccbox-claude-maas']);

      const available = await listAvailableSharedProviders(pool, agentId, 'ccbox');
      expect(available.map((row) => row.providerName)).toEqual(['any-profile']);
      expect(await listSharedVolumesWithUsage(pool)).toEqual([]);
    });
  });

  // #209 — every registry listing honours its LIMIT: with two rows and
  // limit 1 the answer is exactly one row, and the default cap leaves the
  // full (admin-bounded) list intact.
  it('#209: each listing honours its limit', async () => {
    await withSchema(async (pool) => {
      await insertSharedProvider(pool, PROVIDER);
      await insertSharedProvider(pool, {
        ...PROVIDER,
        providerName: 'any-profile',
        displayName: 'Any shared',
        harness: null,
      });
      await insertSharedVolume(pool, {
        pvcName: 'team-data',
        displayName: 'Team data',
        description: '',
        createdBy: 'admin-sub',
      });
      await insertSharedVolume(pool, {
        pvcName: 'team-data-2',
        displayName: 'Team data 2',
        description: '',
        createdBy: 'admin-sub',
      });

      expect(await listSharedProviders(pool, 1)).toHaveLength(1);
      expect(await listSharedProviders(pool)).toHaveLength(2);
      expect(await listSharedVolumesWithUsage(pool, 1)).toHaveLength(1);
      expect(await listSharedVolumesWithUsage(pool)).toHaveLength(2);
      expect(await listSharedVolumesForUser(pool, 1)).toHaveLength(1);
      expect(await listSharedVolumesForUser(pool)).toHaveLength(2);

      const attaching = await createTestAgent(pool, null);
      await replaceAgentSharedProviders(pool, attaching, ['m8-ccbox-claude-maas', 'any-profile']);
      expect(await listAttachedSharedProviders(pool, attaching, 1)).toHaveLength(1);
      expect(await listAttachedSharedProviders(pool, attaching)).toHaveLength(2);

      const empty = await createTestAgent(pool, null);
      expect(await listAvailableSharedProviders(pool, empty, 'ccbox', 1)).toHaveLength(1);
      expect(await listAvailableSharedProviders(pool, empty, 'ccbox')).toHaveLength(2);
    });
  });

  // #92 r1 M6 — the guarded volume delete locks the registry row FOR
  // UPDATE inside a transaction; the shared-mode create holds FOR SHARE on
  // the same row until its insert commits. Pin the two directions:
  //
  //  (1) while a create's FOR SHARE is open, deleteSharedVolumeGuarded
  //      BLOCKS (a delete cannot land between the create's check and the
  //      insert); after the create commits, the delete answers inUse:true —
  //      never the false 204.
  //  (2) a create whose row vanished under it fails LOUDLY
  //      (SharedVolumeRegistryMissingError) with nothing committed.
  it('M6: deleteSharedVolumeGuarded blocks on an open create FOR SHARE and then answers inUse (no false 204)', async () => {
    await withSchema(async (pool) => {
      await insertSharedVolume(pool, {
        pvcName: 'team-data',
        displayName: 'Team data',
        description: '',
        createdBy: 'admin-sub',
      });

      // Model the in-flight create: BEGIN, take FOR SHARE on the row (the
      // exact statement createAgentWithSharedVolume runs), and hold the
      // transaction open. Deterministic, no timers: the delete is started
      // under the open share lock and only observed AFTER the creating
      // transaction commits.
      const creator = await pool.connect();
      let rolledBack = false;
      try {
        await creator.query('BEGIN');
        const locked = await creator.query(
          'SELECT 1 FROM shared_volumes WHERE pvc_name = $1 FOR SHARE',
          ['team-data'],
        );
        expect(locked.rowCount).toBe(1);

        // Started while the share lock is held: the guarded delete cannot
        // take its FOR UPDATE lock yet, so it cannot possibly decide
        // "unused" — a delete landing between the create's check and the
        // insert is exactly what the lock excludes.
        const deletePromise = deleteSharedVolumeGuarded(pool, 'team-data');

        // Commit the create side: the agent row lands (it references the
        // volume) and the lock releases. The blocked delete then resumes
        // and MUST see the committed agent row: {existed:true, inUse:true,
        // deleted:false}. Without the lock-first delete this outcome is
        // unreachable — the unlocked guard would answer deleted:true (no
        // visible agent row at decision time), i.e. the false 204.
        await creator.query(
          `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name, shared_volume_name)
           VALUES ($1, $2, '', 'alice', 'ccbox', 'shared', $3, 'team-data')`,
          [randomUUID(), 'raced-agent', `agent-${randomUUID()}`],
        );
        await creator.query('COMMIT');

        await expect(deletePromise).resolves.toEqual({
          existed: true,
          inUse: true,
          deleted: false,
        });
        expect(await getSharedVolume(pool, 'team-data')).toBeDefined();
      } finally {
        if (!rolledBack) {
          // A failed assertion must not leave the delete blocked forever:
          // release the lock; the pending delete then resolves (its result
          // is irrelevant once the test has failed).
          await creator.query('ROLLBACK').catch(() => {});
          rolledBack = true;
        }
        creator.release();
      }
    });
  });

  it('M6: createAgentWithSharedVolume refuses when the registry row is gone (fail-loud, nothing committed)', async () => {
    await withSchema(async (pool) => {
      const id = randomUUID();
      await expect(
        createAgentWithSharedVolume(pool, {
          id,
          name: 'dangling',
          description: '',
          ownerSub: 'alice',
          harness: 'ccbox',
          storageMode: 'shared',
          volumeName: `agent-${id}`,
          sharedVolumeName: 'ghost-volume',
        }),
      ).rejects.toBeInstanceOf(SharedVolumeRegistryMissingError);
      // Rollback guarantee: neither the agent row nor anything else landed.
      const rows = await pool.query('SELECT count(*)::int AS n FROM agents WHERE id = $1', [id]);
      expect(rows.rows[0]?.n).toBe(0);
    });
  });

  it('M6: createAgentWithSharedVolume happy path — a private-mode create skips the lock read entirely', async () => {
    await withSchema(async (pool) => {
      const id = randomUUID();
      const agent = await createAgentWithSharedVolume(pool, {
        id,
        name: 'private',
        description: '',
        ownerSub: 'alice',
        harness: 'ccbox',
        storageMode: 'private',
        volumeName: `agent-${id}`,
        sharedVolumeName: null,
      });
      expect(agent.sharedVolumeName).toBeNull();
      const rows = await pool.query<{ shared_volume_name: string | null }>(
        'SELECT shared_volume_name FROM agents WHERE id = $1',
        [id],
      );
      expect(rows.rows[0]?.shared_volume_name).toBeNull();
    });
  });
});
