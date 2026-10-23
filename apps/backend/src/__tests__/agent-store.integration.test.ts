import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Pool } from 'pg';
import { expect, it } from 'vitest';
import {
  AgentNameTakenError,
  AgentNotFoundError,
  AgentOwnerUnknownError,
  type CreateAgentInput,
  createAgent,
  deleteAgent,
  getAgent,
  getAgentWithShares,
  listAllAgents,
  listVisibleAgents,
  replaceShares,
  resolveAgentAccess,
  updateAgent,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

function newAgent(overrides: Partial<CreateAgentInput> = {}): CreateAgentInput {
  const id = overrides.id ?? randomUUID();
  return {
    id,
    name: 'my-agent',
    description: '',
    ownerSub: 'alice',
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: `agent-${id}`,
    sharedVolumeName: null,
    ...overrides,
  };
}

async function withAgentsDb(fn: (pool: Pool) => Promise<void>): Promise<void> {
  const s = await createTestSchema();
  try {
    const pool = s.createPool();
    await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
    await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
    await upsertUser(pool, { sub: 'bob', username: 'bob', groups: [] });
    await upsertUser(pool, { sub: 'carol', username: 'carol', groups: ['team-a'] });
    await upsertUser(pool, { sub: 'dave', username: 'dave', groups: ['team-b'] });
    await fn(pool);
  } finally {
    await s.drop();
  }
}

describeWithDatabase('agent store (integration)', () => {
  it('migration 004 applies and re-running the migrations is a no-op', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('004-agents.sql');

      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      const sql = readFileSync(join(MIGRATIONS_DIR, '004-agents.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();
    } finally {
      await s.drop();
    }
  });

  it('createAgent returns the row with defaults', async () => {
    await withAgentsDb(async (pool) => {
      const input = newAgent();
      const created = await createAgent(pool, input);
      expect(created.generation).toBe(1);
      expect(created.sharedVolumeName).toBeNull();
      expect(new Date(created.createdAt).toString()).not.toBe('Invalid Date');
      expect(new Date(created.updatedAt).toString()).not.toBe('Invalid Date');

      const fetched = await getAgent(pool, created.id);
      expect(fetched).toEqual(created);
    });
  });

  it('visibility: owner sees own agents', async () => {
    await withAgentsDb(async (pool) => {
      const a1 = await createAgent(pool, newAgent({ name: 'a1', ownerSub: 'alice' }));
      // A real gap between inserts so the ORDER BY created_at, id tie-break
      // is not exercising the id half on a timestamp tie.
      await new Promise((r) => setTimeout(r, 10));
      const a2 = await createAgent(pool, newAgent({ name: 'a2', ownerSub: 'alice' }));

      const visible = await listVisibleAgents(pool, { sub: 'alice', groups: [] });
      expect(visible.map((a) => a.id)).toEqual([a1.id, a2.id]);
    });
  });

  it('visibility: user share', async () => {
    await withAgentsDb(async (pool) => {
      const a1 = await createAgent(pool, newAgent({ name: 'a1', ownerSub: 'alice' }));
      await replaceShares(pool, a1.id, [{ principalType: 'user', principal: 'bob' }], 'alice');

      const visible = await listVisibleAgents(pool, { sub: 'bob', groups: [] });
      expect(visible.map((a) => a.id)).toEqual([a1.id]);
    });
  });

  it('visibility: group share', async () => {
    await withAgentsDb(async (pool) => {
      const a1 = await createAgent(pool, newAgent({ name: 'a1', ownerSub: 'alice' }));
      await replaceShares(pool, a1.id, [{ principalType: 'group', principal: 'team-a' }], 'alice');

      const visible = await listVisibleAgents(pool, { sub: 'carol', groups: ['team-a'] });
      expect(visible.map((a) => a.id)).toEqual([a1.id]);
    });
  });

  it('visibility: stranger sees only own', async () => {
    await withAgentsDb(async (pool) => {
      const a1 = await createAgent(pool, newAgent({ name: 'a1', ownerSub: 'alice' }));
      await replaceShares(pool, a1.id, [{ principalType: 'group', principal: 'team-a' }], 'alice');
      const a3 = await createAgent(pool, newAgent({ name: 'a3', ownerSub: 'dave' }));

      // dave is in team-b, not team-a, so a1's group share does not reach him either.
      const visible = await listVisibleAgents(pool, { sub: 'dave', groups: ['team-b'] });
      expect(visible.map((a) => a.id)).toEqual([a3.id]);

      const nobody = await listVisibleAgents(pool, { sub: 'ghost', groups: ['no-such-group'] });
      expect(nobody).toEqual([]);
    });
  });

  it('visibility: no duplicates when several shares match', async () => {
    await withAgentsDb(async (pool) => {
      const a1 = await createAgent(pool, newAgent({ name: 'a1', ownerSub: 'alice' }));
      await replaceShares(
        pool,
        a1.id,
        [
          { principalType: 'user', principal: 'bob' },
          { principalType: 'group', principal: 'team-a' },
        ],
        'alice',
      );

      const visible = await listVisibleAgents(pool, { sub: 'bob', groups: ['team-a'] });
      expect(visible.map((a) => a.id)).toEqual([a1.id]);
    });
  });

  it('visibility: user and group principals are not conflated', async () => {
    await withAgentsDb(async (pool) => {
      const a2 = await createAgent(pool, newAgent({ name: 'a2', ownerSub: 'alice' }));
      await replaceShares(pool, a2.id, [{ principalType: 'user', principal: 'team-x' }], 'alice');
      const eveVisible = await listVisibleAgents(pool, { sub: 'eve', groups: ['team-x'] });
      expect(eveVisible.map((a) => a.id)).not.toContain(a2.id);

      const a3 = await createAgent(pool, newAgent({ name: 'a3', ownerSub: 'dave' }));
      await replaceShares(pool, a3.id, [{ principalType: 'group', principal: 'frank' }], 'dave');
      const frankVisible = await listVisibleAgents(pool, { sub: 'frank', groups: [] });
      expect(frankVisible.map((a) => a.id)).not.toContain(a3.id);
    });
  });

  it('getAgentWithShares + resolveAgentAccess matrix', async () => {
    await withAgentsDb(async (pool) => {
      const a1 = await createAgent(pool, newAgent({ name: 'a1', ownerSub: 'alice' }));
      await replaceShares(
        pool,
        a1.id,
        [
          { principalType: 'user', principal: 'bob' },
          { principalType: 'group', principal: 'team-a' },
        ],
        'alice',
      );

      const withShares = await getAgentWithShares(pool, a1.id);
      expect(withShares).toBeDefined();
      if (withShares === undefined) {
        throw new Error('unreachable: asserted above');
      }
      const { agent, shares } = withShares;

      expect(shares.map((s) => [s.principalType, s.principal])).toEqual([
        ['group', 'team-a'],
        ['user', 'bob'],
      ]);

      expect(resolveAgentAccess(agent, shares, { sub: 'alice', groups: [] })).toBe('owner');
      expect(resolveAgentAccess(agent, shares, { sub: 'bob', groups: [] })).toBe('shared');
      expect(resolveAgentAccess(agent, shares, { sub: 'carol', groups: ['team-a'] })).toBe(
        'shared',
      );
      expect(resolveAgentAccess(agent, shares, { sub: 'dave', groups: ['team-b'] })).toBe('none');
    });
  });

  it('getAgent / getAgentWithShares return undefined for an unknown or malformed id', async () => {
    await withAgentsDb(async (pool) => {
      expect(await getAgent(pool, randomUUID())).toBeUndefined();
      expect(await getAgent(pool, 'not-a-uuid')).toBeUndefined();
      expect(await getAgent(pool, 'A0000000-0000-4000-8000-000000000001')).toBeUndefined();
      expect(await getAgentWithShares(pool, 'not-a-uuid')).toBeUndefined();
    });
  });

  it('unique name per owner', async () => {
    await withAgentsDb(async (pool) => {
      await createAgent(pool, newAgent({ name: 'dup', ownerSub: 'alice' }));
      await expect(createAgent(pool, newAgent({ name: 'dup', ownerSub: 'alice' }))).rejects.toThrow(
        AgentNameTakenError,
      );
      await expect(
        createAgent(pool, newAgent({ name: 'dup', ownerSub: 'dave' })),
      ).resolves.toBeDefined();
    });
  });

  it('updateAgent renames, edits description, bumps updated_at', async () => {
    await withAgentsDb(async (pool) => {
      const created = await createAgent(pool, newAgent({ name: 'orig', ownerSub: 'alice' }));
      await createAgent(pool, newAgent({ name: 'taken', ownerSub: 'alice' }));

      await new Promise((r) => setTimeout(r, 10));
      const updated = await updateAgent(pool, created.id, {
        name: 'renamed',
        description: 'new desc',
      });
      expect(updated?.name).toBe('renamed');
      expect(updated?.description).toBe('new desc');
      if (updated === undefined) {
        throw new Error('unreachable: asserted above');
      }
      expect(new Date(updated.updatedAt).getTime()).toBeGreaterThan(
        new Date(created.createdAt).getTime(),
      );

      const descOnly = await updateAgent(pool, created.id, { description: 'another' });
      expect(descOnly?.name).toBe('renamed');
      expect(descOnly?.description).toBe('another');

      await expect(updateAgent(pool, created.id, { name: 'taken' })).rejects.toThrow(
        AgentNameTakenError,
      );

      expect(await updateAgent(pool, randomUUID(), { name: 'x' })).toBeUndefined();
    });
  });

  it('createAgent with an owner that has no users row', async () => {
    await withAgentsDb(async (pool) => {
      await expect(createAgent(pool, newAgent({ ownerSub: 'nobody' }))).rejects.toThrow(
        AgentOwnerUnknownError,
      );
    });
  });

  it('storage mode constraint', async () => {
    await withAgentsDb(async (pool) => {
      await expect(
        createAgent(
          pool,
          newAgent({ name: 'bad1', storageMode: 'shared', sharedVolumeName: null }),
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'agents_shared_volume_ck' });
      await expect(
        createAgent(
          pool,
          newAgent({ name: 'bad2', storageMode: 'private', sharedVolumeName: 'team-data' }),
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'agents_shared_volume_ck' });
      await expect(
        createAgent(
          pool,
          newAgent({ name: 'good', storageMode: 'shared', sharedVolumeName: 'team-data' }),
        ),
      ).resolves.toBeDefined();
    });
  });

  it('principal_type and generation CHECKs', async () => {
    await withAgentsDb(async (pool) => {
      const agent = await createAgent(pool, newAgent());
      await expect(
        pool.query(
          `INSERT INTO agent_shares (agent_id, principal_type, principal, granted_by)
           VALUES ($1, 'role', 'x', 'alice')`,
          [agent.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query('UPDATE agents SET generation = 0 WHERE id = $1', [agent.id]),
      ).rejects.toMatchObject({ code: '23514', constraint: 'agents_generation_check' });
    });
  });

  it('deleteAgent cascades shares', async () => {
    await withAgentsDb(async (pool) => {
      const a1 = await createAgent(pool, newAgent({ name: 'a1' }));
      await replaceShares(pool, a1.id, [{ principalType: 'user', principal: 'bob' }], 'alice');

      expect(await deleteAgent(pool, a1.id)).toBe(true);
      const sharesLeft = await pool.query('SELECT count(*) FROM agent_shares WHERE agent_id = $1', [
        a1.id,
      ]);
      expect(Number(sharesLeft.rows[0].count)).toBe(0);
      expect(await getAgent(pool, a1.id)).toBeUndefined();
      expect(await deleteAgent(pool, a1.id)).toBe(false);
      expect(await deleteAgent(pool, 'not-a-uuid')).toBe(false);
    });
  });

  it('replaceShares sets, keeps, removes and clears', async () => {
    await withAgentsDb(async (pool) => {
      const a1 = await createAgent(pool, newAgent({ name: 'a1' }));
      const first = await replaceShares(
        pool,
        a1.id,
        [
          { principalType: 'user', principal: 'bob' },
          { principalType: 'group', principal: 'team-a' },
        ],
        'alice',
      );
      expect(first).toHaveLength(2);
      const teamAFirst = first.find((s) => s.principal === 'team-a');
      expect(teamAFirst).toBeDefined();

      const second = await replaceShares(
        pool,
        a1.id,
        [
          { principalType: 'group', principal: 'team-a' },
          { principalType: 'group', principal: 'team-b' },
          { principalType: 'group', principal: 'team-b' },
        ],
        'admin-sub',
      );
      expect(second.map((s) => s.principal).sort()).toEqual(['team-a', 'team-b']);
      const teamA = second.find((s) => s.principal === 'team-a');
      const teamB = second.find((s) => s.principal === 'team-b');
      expect(teamA?.grantedBy).toBe('alice');
      expect(teamA?.createdAt).toBe(teamAFirst?.createdAt);
      expect(teamB?.grantedBy).toBe('admin-sub');
      expect(second.some((s) => s.principal === 'bob')).toBe(false);

      const cleared = await replaceShares(pool, a1.id, [], 'alice');
      expect(cleared).toEqual([]);
    });
  });

  it('replaceShares on a missing agent rejects', async () => {
    await withAgentsDb(async (pool) => {
      await expect(
        replaceShares(pool, randomUUID(), [{ principalType: 'user', principal: 'bob' }], 'alice'),
      ).rejects.toThrow(AgentNotFoundError);
    });
  });

  it('listAllAgents returns every agent in creation order', async () => {
    await withAgentsDb(async (pool) => {
      const a1 = await createAgent(pool, newAgent({ name: 'a1', ownerSub: 'alice' }));
      await new Promise((r) => setTimeout(r, 10));
      const a2 = await createAgent(pool, newAgent({ name: 'a2', ownerSub: 'alice' }));
      await new Promise((r) => setTimeout(r, 10));
      const a3 = await createAgent(pool, newAgent({ name: 'a3', ownerSub: 'dave' }));

      const all = await listAllAgents(pool);
      expect(all.map((a) => a.id)).toEqual([a1.id, a2.id, a3.id]);
    });
  });
});
