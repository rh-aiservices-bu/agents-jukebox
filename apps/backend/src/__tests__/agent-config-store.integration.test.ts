import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Pool } from 'pg';
import { expect, it } from 'vitest';
import {
  bumpAgentConfigVersion,
  createAgent,
  getAgentConfig,
  markAgentConfigApplied,
  replaceAgentConfig,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

async function withAgentsDb(fn: (pool: Pool) => Promise<void>): Promise<void> {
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

async function createTestAgent(pool: Pool, name: string): Promise<string> {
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

describeWithDatabase('agent config store (integration)', () => {
  it('migration 006 applies from a bare schema, re-runs are a no-op, the SQL is idempotent', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('006-agent-config.sql');

      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      const sql = readFileSync(join(MIGRATIONS_DIR, '006-agent-config.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();
    } finally {
      await s.drop();
    }
  });

  it('getAgentConfig with no row returns the documented defaults', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'no-config');
      await expect(getAgentConfig(pool, id)).resolves.toEqual({
        allowedHosts: [],
        env: {},
        configVersion: 0,
        appliedGeneration: 0,
        restartRequired: false,
        updatedAt: null,
      });
    });
  });

  it('replaceAgentConfig: insert writes version 1, identical resend is a no-op, changes bump', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'bumpy');

      const first = await replaceAgentConfig(pool, id, {
        allowedHosts: ['example.com'],
        env: { FOO: 'bar' },
      });
      expect(first).toMatchObject({
        allowedHosts: ['example.com'],
        env: { FOO: 'bar' },
        configVersion: 1,
        restartRequired: true,
      });
      expect(first?.updatedAt).not.toBeNull();

      const unchangedAt = first?.updatedAt;
      const same = await replaceAgentConfig(pool, id, {
        allowedHosts: ['example.com'],
        env: { FOO: 'bar' },
      });
      expect(same?.configVersion).toBe(1);
      expect(same?.updatedAt).toBe(unchangedAt);

      const envBumped = await replaceAgentConfig(pool, id, {
        allowedHosts: ['example.com'],
        env: { FOO: 'baz' },
      });
      expect(envBumped?.configVersion).toBe(2);

      const hostsBumped = await replaceAgentConfig(pool, id, {
        allowedHosts: ['example.com', 'api.example.com'],
        env: { FOO: 'baz' },
      });
      expect(hostsBumped?.configVersion).toBe(3);
    });
  });

  it('replaceAgentConfig: reordered hosts / reordered env keys do not bump (jsonb + canonical order)', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'reorder');

      // The route canonicalizes both sends (sorted hosts, env as-is), so
      // a reordered RESEND arrives at the store in the same canonical
      // order and must not bump; the store additionally canonicalizes
      // direct callers. Reordered env KEYS are a jsonb structural no-op
      // regardless of key order.
      const first = await replaceAgentConfig(pool, id, {
        allowedHosts: ['a.example.com', 'b.example.com'],
        env: { ALPHA: '1', BETA: '2' },
      });
      expect(first?.configVersion).toBe(1);
      const updatedAt = first?.updatedAt;

      const reordered = await replaceAgentConfig(pool, id, {
        allowedHosts: ['a.example.com', 'b.example.com'],
        env: { BETA: '2', ALPHA: '1' },
      });
      expect(reordered?.configVersion).toBe(1);
      expect(reordered?.updatedAt).toBe(updatedAt);
      expect(reordered?.allowedHosts).toEqual(['a.example.com', 'b.example.com']);
      expect(reordered?.env).toEqual({ ALPHA: '1', BETA: '2' });

      // The store canonicalizes unsorted direct callers instead of
      // bumping on element order (text[] IS DISTINCT FROM is
      // order-sensitive): same hosts, unsorted input -> still a no-op.
      const unsorted = await replaceAgentConfig(pool, id, {
        allowedHosts: ['b.example.com', 'a.example.com'],
        env: { ALPHA: '1', BETA: '2' },
      });
      expect(unsorted?.configVersion).toBe(1);
      expect(unsorted?.updatedAt).toBe(updatedAt);
      expect(unsorted?.allowedHosts).toEqual(['a.example.com', 'b.example.com']);
    });
  });

  it('bumpAgentConfigVersion: no row -> 1, twice -> 2', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'bump-only');

      const first = await bumpAgentConfigVersion(pool, id);
      expect(first?.configVersion).toBe(1);
      expect(first?.restartRequired).toBe(true);

      const second = await bumpAgentConfigVersion(pool, id);
      expect(second?.configVersion).toBe(2);
    });
  });

  it('markAgentConfigApplied clears restartRequired; a later change re-sets it', async () => {
    await withAgentsDb(async (pool) => {
      const id = await createTestAgent(pool, 'applied');

      await replaceAgentConfig(pool, id, { allowedHosts: [], env: { FOO: 'bar' } });
      const agent = await pool.query<{ generation: number }>(
        'SELECT generation FROM agents WHERE id = $1',
        [id],
      );
      const generation = agent.rows[0]?.generation as number;

      const applied = await markAgentConfigApplied(pool, id, generation);
      expect(applied?.appliedGeneration).toBe(generation);
      expect(applied?.restartRequired).toBe(false);

      const changed = await replaceAgentConfig(pool, id, {
        allowedHosts: ['api.example.com'],
        env: { FOO: 'bar' },
      });
      expect(changed?.restartRequired).toBe(true);
    });
  });

  it('agent_credentials: per-agent name unique, provider globally unique, env_var CHECK, cascade', async () => {
    await withAgentsDb(async (pool) => {
      const agentA = await createTestAgent(pool, 'cred-a');
      const agentB = await createTestAgent(pool, 'cred-b');

      const insert = (agentId: string, name: string, provider: string, envVar: string) =>
        pool.query(
          `INSERT INTO agent_credentials (id, agent_id, name, provider_name, env_var)
           VALUES ($1, $2, $3, $4, $5)`,
          [randomUUID(), agentId, name, provider, envVar],
        );

      await insert(agentA, 'primary', 'provider-one', 'PROVIDER_ONE_KEY');

      // duplicate (agent_id, name) -> 23505
      await expect(
        insert(agentA, 'primary', 'provider-two', 'PROVIDER_TWO_KEY'),
      ).rejects.toMatchObject({ code: '23505' });

      // duplicate provider_name across two agents -> 23505
      await expect(
        insert(agentB, 'primary', 'provider-one', 'PROVIDER_ONE_KEY'),
      ).rejects.toMatchObject({ code: '23505' });

      // env_var not matching the CHECK -> 23514 (inline CHECK, generated name)
      await expect(
        insert(agentB, 'secondary', 'provider-three', 'bad-env-var'),
      ).rejects.toMatchObject({ code: '23514' });

      // Config rows first, so the cascade assertion is not vacuous.
      await replaceAgentConfig(pool, agentA, { allowedHosts: [], env: { A: '1' } });
      await replaceAgentConfig(pool, agentB, { allowedHosts: [], env: { B: '2' } });
      const before = await pool.query('SELECT * FROM agent_config');
      expect(before.rowCount).toBe(2);

      // DELETE FROM agents cascades away both tables' rows.
      await pool.query('DELETE FROM agents');
      const config = await pool.query('SELECT * FROM agent_config');
      const creds = await pool.query('SELECT * FROM agent_credentials');
      expect(config.rowCount).toBe(0);
      expect(creds.rowCount).toBe(0);
    });
  });

  it('unknown and malformed agent ids: get returns defaults, the writers return undefined', async () => {
    await withAgentsDb(async (pool) => {
      const unknown = randomUUID();
      await expect(getAgentConfig(pool, unknown)).resolves.toMatchObject({
        configVersion: 0,
        restartRequired: false,
        updatedAt: null,
      });
      await expect(
        replaceAgentConfig(pool, unknown, { allowedHosts: [], env: {} }),
      ).resolves.toBeUndefined();
      await expect(bumpAgentConfigVersion(pool, unknown)).resolves.toBeUndefined();
      await expect(markAgentConfigApplied(pool, unknown, 1)).resolves.toBeUndefined();

      const malformed = 'not-a-uuid';
      await expect(getAgentConfig(pool, malformed)).resolves.toMatchObject({
        configVersion: 0,
        restartRequired: false,
        updatedAt: null,
      });
      await expect(
        replaceAgentConfig(pool, malformed, { allowedHosts: [], env: {} }),
      ).resolves.toBeUndefined();
      await expect(bumpAgentConfigVersion(pool, malformed)).resolves.toBeUndefined();
      await expect(markAgentConfigApplied(pool, malformed, 1)).resolves.toBeUndefined();
    });
  });
});
