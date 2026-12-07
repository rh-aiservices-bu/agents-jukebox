import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type AgentOfferingRelease, agentSandboxName } from '@agents-jukebox/shared';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentLimitReachedError,
  AgentNameTakenError,
  AgentNotFoundError,
  AgentOwnerUnknownError,
  AgentSandboxNameTakenError,
  bumpAgentGeneration,
  type CreateAgentInput,
  countAgentsByOwner,
  countKeptVolumes,
  countVisibleAgents,
  createAgent,
  createAgentWithinLimit,
  deleteAgent,
  deleteKeptVolume,
  getAgent,
  getAgentWithShares,
  getKeptVolume,
  listAgentShares,
  listAgentsByOwner,
  listAllAgents,
  listAllKeptVolumes,
  listKeptVolumes,
  listVisibleAgents,
  type RecordKeptVolumeInput,
  recordKeptVolume,
  replaceShares,
  resolveAgentAccess,
  stampAgentUpdatedAt,
  updateAgent,
  upsertUser,
} from '../db/index.js';
import { listMigrations, MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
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

/** #366 — one recorded release in the unverified-source form (a supplied
 *  document with its SHA-256), a web interface and one skill revision. */
function newOffering(): AgentOfferingRelease {
  return {
    id: 'example-offering',
    version: '1.0.0',
    source: { source: 'unverified', sha256: 'a'.repeat(64) },
    image: `quay.io/rh-aiservices-bu/agents-jukebox-images/ccbox:1.0.0-9@sha256:${'b'.repeat(64)}`,
    imageDigest: `sha256:${'b'.repeat(64)}`,
    name: 'Ringo',
    role: 'Data Analysis Assistant',
    skillRevisions: [
      {
        id: 'example-skill',
        version: '0.1.0',
        repository: 'https://github.com/rh-aiservices-bu/record-store',
        revision: 'c'.repeat(40),
        directory: 'skills/example-skill',
      },
    ],
    runtime: {
      cpu: '1',
      memory: '2Gi',
      volumeSize: '5Gi',
      interface: {
        primary: 'web',
        supported: ['web', 'terminal'],
        web: { serviceName: 'app', port: 8080 },
      },
    },
    policyBaseline: {
      version: 1,
      filesystem: { readOnly: ['/bin'], readWrite: ['/sandbox'] },
      landlock: { compatibility: 'hard_requirement' },
      networkPolicies: {},
    },
  };
}

async function withAgentsDb(fn: (pool: Pool) => Promise<void>): Promise<void> {
  const s = await createTestSchema();
  try {
    const pool = s.createPool();
    await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
    await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
    await upsertUser(pool, { sub: 'bob', username: 'bob', groups: [] });
    await upsertUser(pool, { sub: 'carol', username: 'carol', groups: ['/team-a'] });
    await upsertUser(pool, { sub: 'dave', username: 'dave', groups: ['/team-b'] });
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

  // #80 round-1 fix (cq-r1 HIGH): migration 005 (`sandbox_name`) had no
  // integration coverage — it was never run against a real PostgreSQL
  // anywhere, so a rejection of `GENERATED ALWAYS AS (… id::text …)` as
  // non-immutable (42P17, the fallback the blueprint anticipated) would
  // first surface as a crash-looping console pod on the first live
  // deploy. Runs twice cleanly, matches the shared `agentSandboxName`
  // mirror, and an old-image-shaped INSERT (no sandbox_name in the column
  // list) backfills automatically (it is GENERATED, not app-written).
  it('migration 005 applies 004-shaped rows, backfills sandbox_name, re-runs cleanly', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('005-agent-sandbox-name.sql');

      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
      const id = randomUUID();
      // The old (pre-#80) image's column list — no `sandbox_name`, since
      // that image does not know the column exists.
      await pool.query(
        `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name, shared_volume_name)
         VALUES ($1, 'old-shape', '', 'alice', 'ccbox', 'private', $2, NULL)`,
        [id, `agent-${id}`],
      );
      const row = await pool.query<{ sandbox_name: string }>(
        'SELECT sandbox_name FROM agents WHERE id = $1',
        [id],
      );
      expect(row.rows[0]?.sandbox_name).toBe(agentSandboxName(id));
    } finally {
      await s.drop();
    }
  });

  // #196 — migration 015: rewrite legacy group principals name -> /name,
  // dedupe the PK collision (keep the full-path row), drop a stored '/',
  // leave user principals untouched, and add the full-path CHECK. The
  // 001-014 baseline is built in a temp dir so legacy rows exist BEFORE
  // the constraint is created; the shipped 015 text is then re-executed
  // (the project's re-runnability convention) and the runner confirms the
  // hand-run outcome matches the shipped version.
  it('migration 015 rewrites legacy group shares, drops a colliding short row, and re-runs cleanly (#196)', async () => {
    const s = await createTestSchema();
    const dir = await mkdtemp(join(tmpdir(), 'mig-015-'));
    try {
      const pool = s.createPool();
      for (const migration of listMigrations(MIGRATIONS_DIR).filter((m) => m.version <= 14)) {
        await copyFile(migration.path, join(dir, migration.filename));
      }
      const baseline = await runMigrations(pool, { dir, log: () => {} });
      expect(baseline.applied).not.toContain('015-full-path-groups.sql');

      await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
      // The 001-014 baseline predates migration 025, so the CURRENT
      // createAgent (it writes the seven offering columns) cannot run here:
      // seed the rows with the pre-025 image's column list — the same
      // old-shape INSERT as the 005 case above. `sandbox_name` is GENERATED
      // (005) and backfills.
      async function seedLegacyAgent(name: string): Promise<string> {
        const id = randomUUID();
        await pool.query(
          `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name, shared_volume_name)
           VALUES ($1, $2, '', 'alice', 'ccbox', 'private', $3, NULL)`,
          [id, name, `agent-${id}`],
        );
        return id;
      }
      const agentA = await seedLegacyAgent('a');
      const agentB = await seedLegacyAgent('b');
      const agentC = await seedLegacyAgent('c');
      // Legacy rows inserted directly (the API rejects these shapes now):
      // A holds the PK collision 'devs' + '/devs', B a full path, C a bare
      // '/', and A's user row proves user principals are never rewritten.
      await pool.query(
        `INSERT INTO agent_shares (agent_id, principal_type, principal, granted_by)
         VALUES ($1, 'group', 'devs', 'alice'),
                ($1, 'group', '/devs', 'alice'),
                ($1, 'user', 'devs', 'alice'),
                ($2, 'group', '/solo', 'alice'),
                ($3, 'group', '/', 'alice')`,
        [agentA, agentB, agentC],
      );

      const sql = readFileSync(join(MIGRATIONS_DIR, '015-full-path-groups.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();

      const rows = await pool.query<{
        agent_id: string;
        principal_type: string;
        principal: string;
      }>('SELECT agent_id, principal_type, principal FROM agent_shares');
      // Sorted by principal in JS: the agent ids are random UUIDs, so a SQL
      // ORDER BY would depend on generated values.
      expect(rows.rows.sort((a, b) => (a.principal < b.principal ? -1 : 1))).toEqual([
        { agent_id: agentA, principal_type: 'group', principal: '/devs' },
        { agent_id: agentB, principal_type: 'group', principal: '/solo' },
        { agent_id: agentA, principal_type: 'user', principal: 'devs' },
      ]);

      // Re-running the text is a no-op (the runner may retry a deploy).
      await expect(pool.query(sql)).resolves.toBeDefined();

      // The CHECK is the fail-closed guard: an old pod's short-name write
      // and the documented leaf-name rollback UPDATE both reject with the
      // named constraint, while user principals stay unconstrained.
      await expect(
        pool.query(
          `INSERT INTO agent_shares (agent_id, principal_type, principal, granted_by)
           VALUES ($1, 'group', 'devs', 'alice')`,
          [agentA],
        ),
      ).rejects.toMatchObject({
        code: '23514',
        constraint: 'agent_shares_group_full_path_ck',
      });
      await expect(
        pool.query(
          `UPDATE agent_shares SET principal = 'devs'
            WHERE agent_id = $1 AND principal_type = 'group'`,
          [agentB],
        ),
      ).rejects.toMatchObject({
        code: '23514',
        constraint: 'agent_shares_group_full_path_ck',
      });
      await expect(
        pool.query(
          `INSERT INTO agent_shares (agent_id, principal_type, principal, granted_by)
           VALUES ($1, 'user', 'carol', 'alice')`,
          [agentB],
        ),
      ).resolves.toBeDefined();

      // The shipped runner agrees with the hand-run text: it applies the
      // whole remainder (015 and every later migration), never the baseline.
      const pending = listMigrations(MIGRATIONS_DIR)
        .filter((m) => m.version > 14)
        .map((m) => m.filename);
      const rest = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(rest.applied).toEqual(pending);
    } finally {
      await s.drop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // D1: two ids whose first 13 hex digits (after stripping hyphens)
  // collide map to the SAME generated sandbox_name; the UNIQUE index
  // must reject the second INSERT as 23505, mapped to
  // `AgentSandboxNameTakenError` both directly (`createAgent`) and
  // through the capped path (`createAgentWithinLimit`) — the route's
  // one-time id-regeneration retry (routes.ts) depends on this mapping.
  it('a sandbox-name collision -> AgentSandboxNameTakenError, direct and capped', async () => {
    await withAgentsDb(async (pool) => {
      // Both ids share hex digits 1-13 ('0123456789abc'): group 1+2 are
      // identical (01234567-89ab) and group 3 both start with 'c'.
      const idA = '01234567-89ab-cdef-8000-000000000001';
      const idB = '01234567-89ab-cdff-8000-000000000002';
      expect(agentSandboxName(idA)).toBe(agentSandboxName(idB));

      await createAgent(pool, newAgent({ id: idA, name: 'first' }));
      await expect(createAgent(pool, newAgent({ id: idB, name: 'second' }))).rejects.toThrow(
        AgentSandboxNameTakenError,
      );

      const idC = '01234567-89ab-cdaa-8000-000000000003';
      await expect(
        createAgentWithinLimit(pool, newAgent({ id: idC, name: 'third' }), 10),
      ).rejects.toThrow(AgentSandboxNameTakenError);
    });
  });

  // cq-r1 HIGH: `bumpAgentGeneration` had no test anywhere (unit or
  // integration) — the recreate path (D6) depends on it bumping by
  // exactly one and returning `undefined` for an unknown/malformed id
  // without throwing.
  describe('bumpAgentGeneration', () => {
    it('bumps the generation by one and returns the updated row', async () => {
      await withAgentsDb(async (pool) => {
        const created = await createAgent(pool, newAgent());
        expect(created.generation).toBe(1);
        const bumped = await bumpAgentGeneration(pool, created.id);
        expect(bumped?.generation).toBe(2);
        const bumpedAgain = await bumpAgentGeneration(pool, created.id);
        expect(bumpedAgain?.generation).toBe(3);
      });
    });

    it('an unknown id -> undefined, no row changed', async () => {
      await withAgentsDb(async (pool) => {
        const result = await bumpAgentGeneration(pool, randomUUID());
        expect(result).toBeUndefined();
      });
    });

    it('a malformed id -> undefined without issuing a query', async () => {
      await withAgentsDb(async (pool) => {
        const result = await bumpAgentGeneration(pool, 'not-a-uuid');
        expect(result).toBeUndefined();
      });
    });
  });

  // #224 — the lifecycle-attempt stamp: `updated_at` moves strictly newer and
  // nothing else changes; unknown/malformed ids return undefined.
  describe('stampAgentUpdatedAt', () => {
    it('stamps updated_at strictly newer and changes nothing else', async () => {
      await withAgentsDb(async (pool) => {
        const created = await createAgent(pool, newAgent());
        await pool.query(`UPDATE agents SET updated_at = now() - interval '1 day' WHERE id = $1`, [
          created.id,
        ]);
        const past = await getAgent(pool, created.id);
        if (!past) throw new Error('agent row missing after create');
        const stamped = await stampAgentUpdatedAt(pool, created.id);
        if (!stamped) throw new Error('stampAgentUpdatedAt returned undefined for an existing row');
        expect(stamped.generation).toBe(past.generation);
        expect(Date.parse(stamped.updatedAt)).toBeGreaterThan(Date.parse(past.updatedAt));
        const reread = await getAgent(pool, created.id);
        if (!reread) throw new Error('agent row missing after the stamp');
        expect(reread.updatedAt).toBe(stamped.updatedAt);
      });
    });

    it('an unknown id -> undefined, no row changed', async () => {
      await withAgentsDb(async (pool) => {
        const result = await stampAgentUpdatedAt(pool, randomUUID());
        expect(result).toBeUndefined();
      });
    });

    it('a malformed id -> undefined without issuing a query', async () => {
      await withAgentsDb(async (pool) => {
        const result = await stampAgentUpdatedAt(pool, 'not-a-uuid');
        expect(result).toBeUndefined();
      });
    });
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

  // #366 — the recorded offering release round-trips through every read path,
  // an old-way agent carries no `offering` key, and migration 025's CHECK
  // refuses a half-filled row.
  describe('recorded offering release (#366, migration 025)', () => {
    it('round-trips the seven recorded fields and leaves old-way agents unchanged', async () => {
      await withAgentsDb(async (pool) => {
        const offering = newOffering();
        const created = await createAgent(pool, newAgent({ offering }));
        expect(created.offering).toEqual(offering);
        expect(created.offering?.imageDigest).toBe(offering.imageDigest);

        const fetched = await getAgent(pool, created.id);
        expect(fetched?.offering).toEqual(offering);
        const withShares = await getAgentWithShares(pool, created.id);
        expect(withShares?.agent.offering).toEqual(offering);

        const oldWay = await createAgent(pool, newAgent({ name: 'old-way' }));
        expect('offering' in oldWay).toBe(false);
        expect((await getAgent(pool, oldWay.id))?.offering).toBeUndefined();
      });
    });

    it('migration 025 re-runs cleanly and the CHECK refuses a half-filled row', async () => {
      await withAgentsDb(async (pool) => {
        const sql = readFileSync(join(MIGRATIONS_DIR, '025-agent-offering.sql'), 'utf8');
        await expect(pool.query(sql)).resolves.toBeDefined();
        await expect(pool.query(sql)).resolves.toBeDefined();

        const id = randomUUID();
        await expect(
          pool.query(
            `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name,
                                 shared_volume_name, offering_id)
             VALUES ($1, 'half-filled', '', 'alice', 'ccbox', 'private', $2, NULL, 'example-offering')`,
            [id, `agent-${id}`],
          ),
        ).rejects.toMatchObject({
          code: '23514',
          constraint: 'agents_offering_complete_ck',
        });

        // Round 5 — `jsonb 'null'` is not SQL NULL: the CHECK now also
        // requires a JSON object (and an array for the skill revisions), so a
        // hand-edited whole-column null/non-object is refused at the write.
        const offeringAgent = await createAgent(
          pool,
          newAgent({ name: 'offering-row', offering: newOffering() }),
        );
        await expect(
          pool.query(`UPDATE agents SET runtime_resources = 'null'::jsonb WHERE id = $1`, [
            offeringAgent.id,
          ]),
        ).rejects.toMatchObject({
          code: '23514',
          constraint: 'agents_offering_complete_ck',
        });
        await expect(
          pool.query(`UPDATE agents SET offering_source = '[]'::jsonb WHERE id = $1`, [
            offeringAgent.id,
          ]),
        ).rejects.toMatchObject({
          code: '23514',
          constraint: 'agents_offering_complete_ck',
        });
        await expect(
          pool.query(`UPDATE agents SET skill_revisions = '{}'::jsonb WHERE id = $1`, [
            offeringAgent.id,
          ]),
        ).rejects.toMatchObject({
          code: '23514',
          constraint: 'agents_offering_complete_ck',
        });
      });
    });
  });

  // #380 — migration 037's display labels: set together on an offering row,
  // absent (NULL) on a pre-037 row, refused half-filled or on a manual agent.
  describe('offering labels (#380, migration 037)', () => {
    it('recorded offering release round-trips the label fields', async () => {
      await withAgentsDb(async (pool) => {
        const offering = newOffering();
        const created = await createAgent(pool, newAgent({ offering }));
        expect(created.offering).toMatchObject({
          name: 'Ringo',
          role: 'Data Analysis Assistant',
        });
        const fetched = await getAgent(pool, created.id);
        expect(fetched?.offering).toMatchObject({
          name: 'Ringo',
          role: 'Data Analysis Assistant',
        });
      });
    });

    it('migration 037 re-runs cleanly; a half-label row is refused', async () => {
      await withAgentsDb(async (pool) => {
        const sql = readFileSync(join(MIGRATIONS_DIR, '037-agent-offering-labels.sql'), 'utf8');
        await expect(pool.query(sql)).resolves.toBeDefined();
        await expect(pool.query(sql)).resolves.toBeDefined();

        const agent = await createAgent(pool, newAgent({ offering: newOffering() }));
        await expect(
          pool.query(`UPDATE agents SET offering_name = NULL WHERE id = $1`, [agent.id]),
        ).rejects.toMatchObject({ code: '23514', constraint: 'agents_offering_labels_ck' });
      });
    });

    it('a pre-037-shaped offering row with NULL labels is still accepted', async () => {
      await withAgentsDb(async (pool) => {
        const id = randomUUID();
        await pool.query(
          `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name,
                               shared_volume_name, offering_id, offering_version, offering_source,
                               image_pin, runtime_resources, policy_baseline, skill_revisions)
           VALUES ($1, 'pre-037', '', 'alice', 'ccbox', 'private', $2, NULL,
                   'example-offering', '1.0.0',
                   '{"source":"unverified","sha256":"${'a'.repeat(64)}"}'::jsonb,
                   'quay.io/example/ccbox:1@sha256:${'b'.repeat(64)}', '{}'::jsonb, '{}'::jsonb, '[]'::jsonb)`,
          [id, `agent-${id}`],
        );
        const fetched = await getAgent(pool, id);
        expect(fetched?.offering?.id).toBe('example-offering');
        expect(fetched?.offering).not.toHaveProperty('name');
        expect(fetched?.offering).not.toHaveProperty('role');
      });
    });

    it('a manual agent cannot carry labels without offering_id', async () => {
      await withAgentsDb(async (pool) => {
        const agent = await createAgent(pool, newAgent({ name: 'manual' }));
        await expect(
          pool.query(`UPDATE agents SET offering_name = 'X', offering_role = 'Y' WHERE id = $1`, [
            agent.id,
          ]),
        ).rejects.toMatchObject({ code: '23514', constraint: 'agents_offering_labels_ck' });
      });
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
      await replaceShares(
        pool,
        a1.id,
        [{ principalType: 'user', principal: 'bob' }],
        'alice',
        'alice',
      );

      const visible = await listVisibleAgents(pool, { sub: 'bob', groups: [] });
      expect(visible.map((a) => a.id)).toEqual([a1.id]);
    });
  });

  it('visibility: group share', async () => {
    await withAgentsDb(async (pool) => {
      const a1 = await createAgent(pool, newAgent({ name: 'a1', ownerSub: 'alice' }));
      await replaceShares(
        pool,
        a1.id,
        [{ principalType: 'group', principal: '/team-a' }],
        'alice',
        'alice',
      );

      const visible = await listVisibleAgents(pool, { sub: 'carol', groups: ['/team-a'] });
      expect(visible.map((a) => a.id)).toEqual([a1.id]);
    });
  });

  // #196 — a group share is an exact full-path match: a nested path the
  // caller could mint under a managed group and a legacy leaf name both
  // see nothing, in the list and the paired count alike.
  it('visibility: group shares are exact full paths (#196)', async () => {
    await withAgentsDb(async (pool) => {
      const a1 = await createAgent(pool, newAgent({ name: 'a1', ownerSub: 'alice' }));
      await replaceShares(
        pool,
        a1.id,
        [{ principalType: 'group', principal: '/team-a' }],
        'alice',
        'alice',
      );

      for (const groups of [['/team-a'], ['/team-a', '/team-b']]) {
        const visible = await listVisibleAgents(pool, { sub: 'carol', groups });
        expect(visible.map((a) => a.id)).toEqual([a1.id]);
        expect(await countVisibleAgents(pool, { sub: 'carol', groups })).toBe(1);
      }
      for (const groups of [['/team-x/team-a'], ['team-a'], []]) {
        const visible = await listVisibleAgents(pool, { sub: 'carol', groups });
        expect(visible).toEqual([]);
        expect(await countVisibleAgents(pool, { sub: 'carol', groups })).toBe(0);
      }
    });
  });

  it('visibility: stranger sees only own', async () => {
    await withAgentsDb(async (pool) => {
      const a1 = await createAgent(pool, newAgent({ name: 'a1', ownerSub: 'alice' }));
      await replaceShares(
        pool,
        a1.id,
        [{ principalType: 'group', principal: '/team-a' }],
        'alice',
        'alice',
      );
      const a3 = await createAgent(pool, newAgent({ name: 'a3', ownerSub: 'dave' }));

      // dave is in /team-b, not /team-a, so a1's group share does not reach him either.
      const visible = await listVisibleAgents(pool, { sub: 'dave', groups: ['/team-b'] });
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
          { principalType: 'group', principal: '/team-a' },
        ],
        'alice',
        'alice',
      );

      const visible = await listVisibleAgents(pool, { sub: 'bob', groups: ['/team-a'] });
      expect(visible.map((a) => a.id)).toEqual([a1.id]);
    });
  });

  it('visibility: user and group principals are not conflated', async () => {
    await withAgentsDb(async (pool) => {
      const a2 = await createAgent(pool, newAgent({ name: 'a2', ownerSub: 'alice' }));
      await replaceShares(
        pool,
        a2.id,
        [{ principalType: 'user', principal: 'team-x' }],
        'alice',
        'alice',
      );
      const eveVisible = await listVisibleAgents(pool, { sub: 'eve', groups: ['team-x'] });
      expect(eveVisible.map((a) => a.id)).not.toContain(a2.id);

      const a3 = await createAgent(pool, newAgent({ name: 'a3', ownerSub: 'dave' }));
      await replaceShares(
        pool,
        a3.id,
        [{ principalType: 'group', principal: '/frank' }],
        'dave',
        'dave',
      );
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
          { principalType: 'group', principal: '/team-a' },
        ],
        'alice',
        'alice',
      );

      const withShares = await getAgentWithShares(pool, a1.id);
      expect(withShares).toBeDefined();
      if (withShares === undefined) {
        throw new Error('unreachable: asserted above');
      }
      const { agent, shares } = withShares;

      expect(shares.map((s) => [s.principalType, s.principal])).toEqual([
        ['group', '/team-a'],
        ['user', 'bob'],
      ]);

      expect(resolveAgentAccess(agent, shares, { sub: 'alice', groups: [] })).toBe('owner');
      expect(resolveAgentAccess(agent, shares, { sub: 'bob', groups: [] })).toBe('shared');
      expect(resolveAgentAccess(agent, shares, { sub: 'carol', groups: ['/team-a'] })).toBe(
        'shared',
      );
      expect(resolveAgentAccess(agent, shares, { sub: 'dave', groups: ['/team-b'] })).toBe('none');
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

  it('getAgentWithShares reads agent and shares in one query, byte-identical to the pair', async () => {
    await withAgentsDb(async (pool) => {
      const shared = await createAgent(pool, newAgent({ name: 'shared', ownerSub: 'alice' }));
      await replaceShares(
        pool,
        shared.id,
        [
          { principalType: 'user', principal: 'bob' },
          { principalType: 'group', principal: '/team-a' },
          { principalType: 'user', principal: 'alice' },
        ],
        'alice',
        'alice',
      );
      const bare = await createAgent(pool, newAgent({ name: 'bare', ownerSub: 'alice' }));

      expect(await getAgentWithShares(pool, shared.id)).toEqual({
        agent: await getAgent(pool, shared.id),
        shares: await listAgentShares(pool, shared.id),
      });
      expect(await getAgentWithShares(pool, bare.id)).toEqual({
        agent: await getAgent(pool, bare.id),
        shares: [],
      });

      const withShares = await getAgentWithShares(pool, shared.id);
      if (withShares === undefined) {
        throw new Error('unreachable: asserted above');
      }
      expect(withShares.shares.map((s) => [s.principalType, s.principal])).toEqual([
        ['group', '/team-a'],
        ['user', 'alice'],
        ['user', 'bob'],
      ]);

      const spy = vi.spyOn(pool, 'query');
      try {
        expect(await getAgentWithShares(pool, shared.id)).toBeDefined();
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockClear();
        expect(await getAgentWithShares(pool, bare.id)).toBeDefined();
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockClear();
        expect(await getAgentWithShares(pool, randomUUID())).toBeUndefined();
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockClear();
        expect(await getAgentWithShares(pool, 'not-a-uuid')).toBeUndefined();
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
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
      const updated = await updateAgent(
        pool,
        created.id,
        { name: 'renamed', description: 'new desc' },
        'alice',
      );
      expect(updated?.name).toBe('renamed');
      expect(updated?.description).toBe('new desc');
      if (updated === undefined) {
        throw new Error('unreachable: asserted above');
      }
      expect(new Date(updated.updatedAt).getTime()).toBeGreaterThan(
        new Date(created.createdAt).getTime(),
      );

      const descOnly = await updateAgent(pool, created.id, { description: 'another' }, 'alice');
      expect(descOnly?.name).toBe('renamed');
      expect(descOnly?.description).toBe('another');

      await expect(updateAgent(pool, created.id, { name: 'taken' }, 'alice')).rejects.toThrow(
        AgentNameTakenError,
      );

      expect(await updateAgent(pool, randomUUID(), { name: 'x' }, 'alice')).toBeUndefined();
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
      await replaceShares(
        pool,
        a1.id,
        [{ principalType: 'user', principal: 'bob' }],
        'alice',
        'alice',
      );

      expect(await deleteAgent(pool, a1.id, 'alice')).toBe(true);
      const sharesLeft = await pool.query('SELECT count(*) FROM agent_shares WHERE agent_id = $1', [
        a1.id,
      ]);
      expect(Number(sharesLeft.rows[0].count)).toBe(0);
      expect(await getAgent(pool, a1.id)).toBeUndefined();
      expect(await deleteAgent(pool, a1.id, 'alice')).toBe(false);
      expect(await deleteAgent(pool, 'not-a-uuid', 'alice')).toBe(false);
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
          { principalType: 'group', principal: '/team-a' },
        ],
        'alice',
        'alice',
      );
      expect(first).toHaveLength(2);
      const teamAFirst = first.find((s) => s.principal === '/team-a');
      expect(teamAFirst).toBeDefined();

      const second = await replaceShares(
        pool,
        a1.id,
        [
          { principalType: 'group', principal: '/team-a' },
          { principalType: 'group', principal: '/team-b' },
          { principalType: 'group', principal: '/team-b' },
        ],
        'admin-sub',
        'alice',
      );
      expect(second.map((s) => s.principal).sort()).toEqual(['/team-a', '/team-b']);
      const teamA = second.find((s) => s.principal === '/team-a');
      const teamB = second.find((s) => s.principal === '/team-b');
      expect(teamA?.grantedBy).toBe('alice');
      expect(teamA?.createdAt).toBe(teamAFirst?.createdAt);
      expect(teamB?.grantedBy).toBe('admin-sub');
      expect(second.some((s) => s.principal === 'bob')).toBe(false);

      const cleared = await replaceShares(pool, a1.id, [], 'alice', 'alice');
      expect(cleared).toEqual([]);
    });
  });

  it('replaceShares on a missing agent rejects', async () => {
    await withAgentsDb(async (pool) => {
      await expect(
        replaceShares(
          pool,
          randomUUID(),
          [{ principalType: 'user', principal: 'bob' }],
          'alice',
          'alice',
        ),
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

  // #195 — the admin list filter's pair: one owner's rows and its untruncated
  // count, with the limit on the list only and the owner predicate (not the
  // visibility set) on both.
  it('listAgentsByOwner / countAgentsByOwner pair', async () => {
    await withAgentsDb(async (pool) => {
      const a1 = await createAgent(pool, newAgent({ name: 'a1', ownerSub: 'alice' }));
      await new Promise((r) => setTimeout(r, 10));
      const a2 = await createAgent(pool, newAgent({ name: 'a2', ownerSub: 'alice' }));
      await new Promise((r) => setTimeout(r, 10));
      const b1 = await createAgent(pool, newAgent({ name: 'b1', ownerSub: 'bob' }));
      await replaceShares(
        pool,
        a2.id,
        [{ principalType: 'user', principal: 'bob' }],
        'alice',
        'alice',
      );

      const all = await listAgentsByOwner(pool, 'alice');
      expect(all.map((a) => a.id)).toEqual([a1.id, a2.id]);
      expect(all.some((a) => a.id === b1.id)).toBe(false);

      const limited = await listAgentsByOwner(pool, 'alice', 1);
      expect(limited.map((a) => a.id)).toEqual([a1.id]);
      expect(await countAgentsByOwner(pool, 'alice')).toBe(2);

      // Ownership-only: bob's share of a2 does not enter bob's owner reads.
      expect((await listAgentsByOwner(pool, 'bob')).map((a) => a.id)).toEqual([b1.id]);
      expect(await countAgentsByOwner(pool, 'bob')).toBe(1);

      expect(await listAgentsByOwner(pool, 'nobody')).toEqual([]);
      expect(await countAgentsByOwner(pool, 'nobody')).toBe(0);
    });
  });

  // #139 D6
  describe('createAgentWithinLimit', () => {
    it('creates under the limit', async () => {
      await withAgentsDb(async (pool) => {
        const created = await createAgentWithinLimit(pool, newAgent({ ownerSub: 'alice' }), 5);
        expect(created.ownerSub).toBe('alice');
        const all = await listAllAgents(pool);
        expect(all).toHaveLength(1);
      });
    });

    it('throws AgentLimitReachedError at the limit', async () => {
      await withAgentsDb(async (pool) => {
        await createAgentWithinLimit(pool, newAgent({ name: 'a1', ownerSub: 'alice' }), 1);
        await expect(
          createAgentWithinLimit(pool, newAgent({ name: 'a2', ownerSub: 'alice' }), 1),
        ).rejects.toThrow(AgentLimitReachedError);
        const all = await listAllAgents(pool);
        expect(all).toHaveLength(1);
      });
    });

    it('counts only owned rows — other users and shares to the caller are ignored', async () => {
      await withAgentsDb(async (pool) => {
        // bob owns one agent and shares it with alice; alice owns none.
        const bobAgent = await createAgent(pool, newAgent({ name: 'bob-a', ownerSub: 'bob' }));
        await replaceShares(
          pool,
          bobAgent.id,
          [{ principalType: 'user', principal: 'alice' }],
          'bob',
          'bob',
        );

        const created = await createAgentWithinLimit(
          pool,
          newAgent({ name: 'alice-a', ownerSub: 'alice' }),
          1,
        );
        expect(created.ownerSub).toBe('alice');

        await expect(
          createAgentWithinLimit(pool, newAgent({ name: 'alice-b', ownerSub: 'alice' }), 1),
        ).rejects.toThrow(AgentLimitReachedError);
      });
    });

    it('owner has no users row -> AgentOwnerUnknownError, pool stays usable', async () => {
      await withAgentsDb(async (pool) => {
        await expect(
          createAgentWithinLimit(pool, newAgent({ ownerSub: 'nobody' }), 5),
        ).rejects.toThrow(AgentOwnerUnknownError);
        // The client was released (not destroyed) — a fresh query on the
        // same pool must still succeed.
        await expect(pool.query('SELECT 1')).resolves.toBeDefined();
      });
    });

    it('name collision -> AgentNameTakenError, pool stays usable', async () => {
      await withAgentsDb(async (pool) => {
        await createAgentWithinLimit(pool, newAgent({ name: 'dup', ownerSub: 'alice' }), 5);
        await expect(
          createAgentWithinLimit(pool, newAgent({ name: 'dup', ownerSub: 'alice' }), 5),
        ).rejects.toThrow(AgentNameTakenError);
        await expect(pool.query('SELECT 1')).resolves.toBeDefined();
      });
    });

    it('throws a plain Error when maxOwnedAgents < 1 (route never calls it with 0)', async () => {
      await withAgentsDb(async (pool) => {
        await expect(
          createAgentWithinLimit(pool, newAgent({ ownerSub: 'alice' }), 0),
        ).rejects.toThrow(/maxOwnedAgents/);
      });
    });

    // Race: a row lock on the owner's `users` row must serialize concurrent
    // creates by the same user so the limit is never exceeded, even under
    // real PostgreSQL concurrency. Repeated several times to make a
    // regression (e.g. dropping the lock) fail reliably.
    it.each([1, 2, 3, 4, 5])('concurrent creates never exceed the limit (run %i/5)', async () => {
      const s = await createTestSchema();
      try {
        const pool = s.createPool(8);
        await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
        await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
        await createAgentWithinLimit(pool, newAgent({ name: 'seed', ownerSub: 'alice' }), 2);

        const results = await Promise.allSettled(
          Array.from({ length: 6 }, (_, i) =>
            createAgentWithinLimit(pool, newAgent({ name: `race-${i}`, ownerSub: 'alice' }), 2),
          ),
        );
        const fulfilled = results.filter((r) => r.status === 'fulfilled');
        const rejected = results.filter((r) => r.status === 'rejected');
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(5);
        for (const r of rejected) {
          expect((r as PromiseRejectedResult).reason).toBeInstanceOf(AgentLimitReachedError);
        }

        const countResult = await pool.query(
          'SELECT count(*)::int AS n FROM agents WHERE owner_sub = $1',
          ['alice'],
        );
        expect(countResult.rows[0].n).toBe(2);
      } finally {
        await s.drop();
      }
    });
  });

  // #143 — the kept-volume ledger (migration 014). The row is a historical
  // record: no FK ties it to the agent it names, so the agent-row delete
  // never cascades it.
  describe('kept volumes (#143)', () => {
    const keptRow = (over: Partial<RecordKeptVolumeInput> = {}) => ({
      pvcName: `agent-${randomUUID()}`,
      ownerSub: 'alice',
      agentId: randomUUID(),
      agentName: 'kept',
      ...over,
    });

    it('recordKeptVolume is idempotent per pvc_name and a second owner cannot claim it', async () => {
      await withAgentsDb(async (pool) => {
        const row = keptRow();
        await recordKeptVolume(pool, row);
        await recordKeptVolume(pool, { ...row, ownerSub: 'bob', agentName: 'other' });
        await expect(countKeptVolumes(pool, 'alice')).resolves.toBe(1);
        await expect(countKeptVolumes(pool, 'bob')).resolves.toBe(0);
        await expect(getKeptVolume(pool, row.pvcName)).resolves.toMatchObject({
          pvcName: row.pvcName,
          ownerSub: 'alice',
          agentName: 'kept',
        });
      });
    });

    it('count/list are owner-scoped and ordered; both lists truncate; delete reports the row', async () => {
      await withAgentsDb(async (pool) => {
        const first = keptRow({ ownerSub: 'alice', agentName: 'first' });
        const second = keptRow({ ownerSub: 'alice', agentName: 'second' });
        const other = keptRow({ ownerSub: 'bob', agentName: 'other' });
        await recordKeptVolume(pool, first);
        await recordKeptVolume(pool, second);
        await recordKeptVolume(pool, other);

        await expect(countKeptVolumes(pool, 'alice')).resolves.toBe(2);
        // #143 r1 — the DELETE preflight excludes the agent's own PVC: the
        // row a failed attempt wrote neither wedges its retry nor hides a
        // genuine bound (owner-scoped, per name).
        await expect(countKeptVolumes(pool, 'alice', second.pvcName)).resolves.toBe(1);
        await expect(countKeptVolumes(pool, 'alice', other.pvcName)).resolves.toBe(2);
        await expect(countKeptVolumes(pool, 'alice', `agent-${randomUUID()}`)).resolves.toBe(2);
        await expect(countKeptVolumes(pool, 'bob', other.pvcName)).resolves.toBe(0);
        // Newest first (recorded order: second after first).
        await expect(listKeptVolumes(pool, 'alice', 10)).resolves.toMatchObject([
          { pvcName: second.pvcName },
          { pvcName: first.pvcName },
        ]);
        // #251 — the owner list is bounded like the admin list: more rows
        // than the limit yields exactly `limit` rows, newest first.
        await expect(listKeptVolumes(pool, 'alice', 1)).resolves.toMatchObject([
          { pvcName: second.pvcName },
        ]);
        await expect(listAllKeptVolumes(pool, 2)).resolves.toHaveLength(2);
        await expect(listAllKeptVolumes(pool, 10)).resolves.toHaveLength(3);
        await expect(getKeptVolume(pool, `agent-${randomUUID()}`)).resolves.toBeUndefined();
        await expect(deleteKeptVolume(pool, first.pvcName)).resolves.toBe(true);
        await expect(deleteKeptVolume(pool, first.pvcName)).resolves.toBe(false);
        await expect(countKeptVolumes(pool, 'alice')).resolves.toBe(1);
      });
    });

    it('deleteAgent leaves the ledger row (no FK, no cascade)', async () => {
      await withAgentsDb(async (pool) => {
        await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
        const agent = await createAgent(pool, newAgent({ ownerSub: 'alice' }));
        await recordKeptVolume(pool, {
          pvcName: agent.volumeName,
          ownerSub: 'alice',
          agentId: agent.id,
          agentName: agent.name,
        });
        await expect(deleteAgent(pool, agent.id, 'alice')).resolves.toBe(true);
        await expect(getAgent(pool, agent.id)).resolves.toBeUndefined();
        await expect(getKeptVolume(pool, agent.volumeName)).resolves.toMatchObject({
          agentId: agent.id,
          ownerSub: 'alice',
        });
      });
    });
  });

  // #133 — the check-then-act window: the row is loaded (as the agent
  // object), an ownership change then commits out of band, and the mutator
  // runs with the owner the route authorized. The write's own predicate must
  // refuse it and leave the row (and its shares) untouched.
  describe('#133 owner-scoped mutations', () => {
    it('updateAgent: an owner change after the load makes the write a no-op', async () => {
      await withAgentsDb(async (pool) => {
        const created = await createAgent(pool, newAgent({ name: 'orig', ownerSub: 'alice' }));
        await pool.query('UPDATE agents SET owner_sub = $2 WHERE id = $1', [created.id, 'bob']);

        await expect(
          updateAgent(pool, created.id, { name: 'stolen' }, 'alice'),
        ).resolves.toBeUndefined();
        const after = await getAgent(pool, created.id);
        expect(after?.name).toBe('orig');
        expect(after?.ownerSub).toBe('bob');

        // The predicate is the owner, not the id: the new owner can write.
        await expect(updateAgent(pool, created.id, { name: 'bobs' }, 'bob')).resolves.toMatchObject(
          { name: 'bobs' },
        );

        // The empty-patch read is owner-scoped too.
        await expect(updateAgent(pool, created.id, {}, 'alice')).resolves.toBeUndefined();
      });
    });

    it('deleteAgent: an owner change after the load refuses the delete', async () => {
      await withAgentsDb(async (pool) => {
        const created = await createAgent(pool, newAgent({ name: 'a1', ownerSub: 'alice' }));
        await replaceShares(
          pool,
          created.id,
          [{ principalType: 'user', principal: 'bob' }],
          'alice',
          'alice',
        );
        await pool.query('UPDATE agents SET owner_sub = $2 WHERE id = $1', [created.id, 'bob']);

        await expect(deleteAgent(pool, created.id, 'alice')).resolves.toBe(false);
        await expect(getAgent(pool, created.id)).resolves.toBeDefined();
        const withShares = await getAgentWithShares(pool, created.id);
        expect(withShares?.shares.map((s) => s.principal)).toEqual(['bob']);

        // The new owner can delete, and the shares still cascade.
        await expect(deleteAgent(pool, created.id, 'bob')).resolves.toBe(true);
        await expect(getAgent(pool, created.id)).resolves.toBeUndefined();
        const sharesLeft = await pool.query(
          'SELECT count(*) FROM agent_shares WHERE agent_id = $1',
          [created.id],
        );
        expect(Number(sharesLeft.rows[0].count)).toBe(0);
      });
    });

    it('replaceShares: an owner change after the load throws and leaves the list untouched', async () => {
      await withAgentsDb(async (pool) => {
        const created = await createAgent(pool, newAgent({ name: 'a1', ownerSub: 'alice' }));
        await replaceShares(
          pool,
          created.id,
          [{ principalType: 'user', principal: 'bob' }],
          'alice',
          'alice',
        );
        await pool.query('UPDATE agents SET owner_sub = $2 WHERE id = $1', [created.id, 'bob']);

        await expect(
          replaceShares(
            pool,
            created.id,
            [{ principalType: 'user', principal: 'carol' }],
            'alice',
            'alice',
          ),
        ).rejects.toThrow(AgentNotFoundError);
        const unchanged = await getAgentWithShares(pool, created.id);
        expect(unchanged?.shares.map((s) => s.principal)).toEqual(['bob']);

        // The new owner's empty replace clears it (and resolves, not throws).
        await expect(replaceShares(pool, created.id, [], 'bob', 'bob')).resolves.toEqual([]);
        const cleared = await getAgentWithShares(pool, created.id);
        expect(cleared?.shares).toEqual([]);
      });
    });

    it('replaceShares with an empty list on a foreign or missing row still 404s', async () => {
      await withAgentsDb(async (pool) => {
        const bobOwned = await createAgent(pool, newAgent({ name: 'b1', ownerSub: 'bob' }));
        await expect(replaceShares(pool, bobOwned.id, [], 'alice', 'alice')).rejects.toThrow(
          AgentNotFoundError,
        );
        await expect(replaceShares(pool, randomUUID(), [], 'alice', 'alice')).rejects.toThrow(
          AgentNotFoundError,
        );
      });
    });
  });
});
