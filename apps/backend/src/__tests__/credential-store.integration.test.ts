// #87 — integration tests for the credential reference store over
// `agent_credentials` (exemplar: `agent-store.integration.test.ts`:61-73 —
// a bare `createTestSchema()`, never an already-migrated schema), plus the
// DB-absence (anti-leak) test: a credential value relayed through the
// route is scanned over EVERY table/column in the test schema, not just
// "no column named value" (invariant 3: never at rest). Skips without
// TEST_DATABASE_URL; CI's postgres job is the evidence.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';
import { bindAgentStore } from '../agents/index.js';
import { createApp } from '../app.js';
import type { SessionClaims } from '../auth/session.js';
import { bindCredentialStore } from '../credentials/index.js';
import type { AgentCredentialRowInput } from '../db/index.js';
import {
  AgentCredentialConnectionTakenError,
  AgentCredentialLimitError,
  AgentCredentialNameTakenError,
  insertAgentCredential,
  insertAgentCredentialWithinLimit,
  listAgentCredentials,
  listAgentCredentialsWithHarness,
  listAllAgentCredentialProviderNames,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  NO_AGENT_LIMIT,
} from './helpers/agents.js';
import { testAuthDeps, withSession } from './helpers/auth.js';
import { createFakeCredentialGateway } from './helpers/credentials.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

const OWNER: SessionClaims = { sub: 'owner-sub', username: 'owner', groups: [] };

// A value known only to this test; the whole-schema scan asserts no cell
// ever contains it (invariant 3).
const SENTINEL_VALUE = 'sk-integration-sentinel-1a2b3c4d5e6f';

const VALID_BODY = {
  name: 'int-key',
  envVar: 'OPENAI_API_KEY',
  hosts: ['maas.example.com'],
  value: SENTINEL_VALUE,
};

function newCredentialInput(
  overrides: Partial<AgentCredentialRowInput> = {},
): AgentCredentialRowInput {
  return {
    id: randomUUID(),
    agentId: randomUUID(),
    name: 'my-credential',
    providerName: `aj-${randomUUID()}`,
    hosts: ['maas.example.com'],
    // #444 — the database now refuses two credentials with one env var per
    // agent (the route guard's cross-replica backstop), so a test that
    // inserts several rows for one agent needs a distinct name per row.
    envVar: `KEY_${randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase()}`,
    ...overrides,
  };
}

// `AgentCredentialRowInput` names the wire type without importing the
// shared package twice; the SQL function is the unit under test.

async function withCredentialsDb(fn: (pool: Pool) => Promise<void>): Promise<void> {
  const s = await createTestSchema();
  try {
    const pool = s.createPool();
    await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
    await upsertUser(pool, { sub: 'owner-sub', username: 'owner', groups: [] });
    await upsertUser(pool, { sub: 'shared-sub', username: 'shared', groups: [] });
    await fn(pool);
  } finally {
    await s.drop();
  }
}

describeWithDatabase('agent credential store (integration)', () => {
  it('migration 006 creates agent_credentials; insert returns the seven-column shape', async () => {
    await withCredentialsDb(async (pool) => {
      const agentId = randomUUID();
      await pool.query(
        `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name)
         VALUES ($1, 'cred-agent', '', 'owner-sub', 'ccbox', 'private', $2)`,
        [agentId, `agent-${agentId}`],
      );
      const input = newCredentialInput({ agentId, envVar: 'OPENAI_API_KEY' });
      const row = await insertAgentCredential(pool, input);
      expect(row).toEqual({
        id: input.id,
        name: 'my-credential',
        envVar: 'OPENAI_API_KEY',
        hosts: ['maas.example.com'],
        createdAt: expect.any(String),
      });
      // No value column exists at all: the wire type has five keys.
      expect(Object.keys(row).sort()).toEqual(['createdAt', 'envVar', 'hosts', 'id', 'name']);
    });
  });

  it('stores the #455 connection link; one credential per connection; NULL links stay unlimited', async () => {
    await withCredentialsDb(async (pool) => {
      const agentId = randomUUID();
      await pool.query(
        `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name)
         VALUES ($1, 'link-agent', '', 'owner-sub', 'ccbox', 'private', $2)`,
        [agentId, `agent-${agentId}`],
      );
      const linked = await insertAgentCredential(
        pool,
        newCredentialInput({ agentId, name: 'github-link', connectionId: 'github' }),
      );
      expect(linked.connectionId).toBe('github');
      await expect(
        insertAgentCredential(
          pool,
          newCredentialInput({ agentId, name: 'github-second', connectionId: 'github' }),
        ),
      ).rejects.toBeInstanceOf(AgentCredentialConnectionTakenError);
      // Pre-040 rows carry NULL: the partial index leaves them unlimited.
      const unlinkedA = await insertAgentCredential(
        pool,
        newCredentialInput({ agentId, name: 'unlinked-a' }),
      );
      const unlinkedB = await insertAgentCredential(
        pool,
        newCredentialInput({ agentId, name: 'unlinked-b' }),
      );
      expect(unlinkedA.connectionId).toBeUndefined();
      expect(unlinkedB.connectionId).toBeUndefined();
      const rows = await listAgentCredentials(pool, agentId);
      expect(rows.find((row) => row.name === 'github-link')?.connectionId).toBe('github');
      expect(rows.find((row) => row.name === 'unlinked-a')?.connectionId).toBeUndefined();
      expect(rows.find((row) => row.name === 'unlinked-b')?.connectionId).toBeUndefined();
      // Migration 040 is re-runnable: the runner records versions and skips
      // them, so submit the raw SQL a second time on the migrated schema.
      const noop = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(noop.applied).toEqual([]);
      const sql = readFileSync(join(MIGRATIONS_DIR, '040-agent-credential-connection.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();
    });
  });

  it('list orders by created_at, name; listProviderNames orders by created_at; get by (agent_id, id)', async () => {
    await withCredentialsDb(async (pool) => {
      const agentId = randomUUID();
      await pool.query(
        `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name)
         VALUES ($1, 'cred-agent', '', 'owner-sub', 'ccbox', 'private', $2)`,
        [agentId, `agent-${agentId}`],
      );
      const store = bindCredentialStore(pool);
      // The store orders by (created_at, name). created_at comes from
      // now() per statement; rows inserted in a tight loop get distinct
      // microsecond timestamps in an arbitrary-but-fixed order, so the
      // deterministic assertion is set equality on names, and the
      // ORDER BY contract is pinned by listProviderNames returning the
      // SAME rows in the same order as list (matched by name).
      const insertedProviders = new Map<string, string>();
      for (const name of ['b-second', 'a-first', 'b-second-dup']) {
        const providerName = `aj-${randomUUID()}`;
        insertedProviders.set(name, providerName);
        await store.insert(newCredentialInput({ agentId, name, providerName }));
      }
      const listed = await store.list(agentId);
      expect(
        listed
          .map((r) => r.name)
          .slice()
          .sort(),
      ).toEqual(['a-first', 'b-second', 'b-second-dup']);
      expect(new Set(listed.map((r) => r.name)).size).toBe(3);

      const names = await store.listProviderNames(agentId);
      expect(names).toEqual(listed.map((r) => insertedProviders.get(r.name)));
      // The stored provider_name is its own uuid, distinct from the row id.
      expect(names[0]).not.toBe(listed[0]?.id);

      const got = await store.get(agentId, listed[0]?.id ?? '');
      expect(got?.name).toBe(listed[0]?.name);

      // A credential id from another agent -> undefined. The other
      // agent must exist (FK): create it, then insert the credential
      // for it, then verify get(agentId, otherId) is undefined.
      const otherAgent = randomUUID();
      await pool.query(
        `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name)
         VALUES ($1, 'cred-agent-2', '', 'owner-sub', 'ccbox', 'private', $2)`,
        [otherAgent, `agent-${otherAgent}`],
      );
      const other = newCredentialInput({ agentId: otherAgent });
      await insertAgentCredential(pool, other);
      expect(await store.get(agentId, other.id)).toBeUndefined();
    });
  });

  it('duplicate (agent_id, name) -> AgentCredentialNameTakenError; delete + get false; deleting the agent cascades', async () => {
    await withCredentialsDb(async (pool) => {
      const agentId = randomUUID();
      await pool.query(
        `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name)
         VALUES ($1, 'cred-agent', '', 'owner-sub', 'ccbox', 'private', $2)`,
        [agentId, `agent-${agentId}`],
      );
      const input = newCredentialInput({ agentId });
      await insertAgentCredential(pool, input);
      await expect(
        insertAgentCredential(pool, { ...input, id: randomUUID() }),
      ).rejects.toBeInstanceOf(AgentCredentialNameTakenError);

      const store = bindCredentialStore(pool);
      // Duplicate provider_name ACROSS agents is the generator-bug path —
      // a plain throw (a uuid-derived `aj-<uuid>` cannot collide in practice).
      const otherAgent = randomUUID();
      await pool.query(
        `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name)
         VALUES ($1, 'cred-agent-2', '', 'owner-sub', 'ccbox', 'private', $2)`,
        [otherAgent, `agent-${otherAgent}`],
      );
      await expect(
        insertAgentCredential(pool, {
          ...newCredentialInput({ agentId: otherAgent }),
          providerName: input.providerName,
        }),
      ).rejects.toSatisfy((err: unknown) => !(err instanceof AgentCredentialNameTakenError));

      expect(await store.delete(agentId, input.id)).toBe(true);
      expect(await store.get(agentId, input.id)).toBeUndefined();
      expect(await store.delete(agentId, input.id)).toBe(false);

      // Deleting the agent cascades the credential rows.
      await store.insert(newCredentialInput({ agentId }));
      await pool.query('DELETE FROM agents WHERE id = $1', [agentId]);
      expect(await store.list(agentId)).toEqual([]);
    });
  });

  // #176 — the orphan sweep's row side: every agent's provider names, ordered
  // by (agent_id, name), and the agent-delete cascade that makes the memory
  // fixture's missing cascade a real-DB fact.
  it("listAllAgentCredentialProviderNames returns every agent's names and the agent-delete cascade removes them", async () => {
    await withCredentialsDb(async (pool) => {
      // Fixed ids so the (agent_id, name) ordering is deterministic: agent A
      // sorts before agent B.
      const agentA = 'a0000000-0000-4000-8000-00000000000a';
      const agentB = 'b0000000-0000-4000-8000-00000000000b';
      for (const [id, name] of [
        [agentA, 'cred-agent-a'],
        [agentB, 'cred-agent-b'],
      ] as const) {
        await pool.query(
          `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name)
           VALUES ($1, $2, '', 'owner-sub', 'ccbox', 'private', $3)`,
          [id, name, `agent-${id}`],
        );
      }
      const first = newCredentialInput({ agentId: agentA, name: 'alpha' });
      const second = newCredentialInput({ agentId: agentA, name: 'zeta' });
      const other = newCredentialInput({ agentId: agentB, name: 'only' });
      for (const input of [first, other, second]) {
        await insertAgentCredential(pool, input);
      }
      expect(await listAllAgentCredentialProviderNames(pool)).toEqual([
        first.providerName,
        second.providerName,
        other.providerName,
      ]);
      // The row side of the sweep: deleting agent A's row cascades its two
      // credential rows, leaving only agent B's name.
      await pool.query('DELETE FROM agents WHERE id = $1', [agentA]);
      expect(await listAllAgentCredentialProviderNames(pool)).toEqual([other.providerName]);
    });
  });

  // #184 — the counted insert (the createAgentWithinLimit exemplar
  // agent-store.integration.test.ts's race/boundary shape).
  it('counted insert under the cap returns the row; at the cap throws AgentCredentialLimitError with no row added', async () => {
    await withCredentialsDb(async (pool) => {
      const agentId = randomUUID();
      await pool.query(
        `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name)
         VALUES ($1, 'cred-agent', '', 'owner-sub', 'ccbox', 'private', $2)`,
        [agentId, `agent-${agentId}`],
      );
      const first = await insertAgentCredentialWithinLimit(
        pool,
        newCredentialInput({ agentId, name: 'one' }),
        2,
      );
      expect(first.name).toBe('one');
      const second = await insertAgentCredentialWithinLimit(
        pool,
        newCredentialInput({ agentId, name: 'two' }),
        2,
      );
      expect(second.name).toBe('two');
      // AT the cap: the next insert throws (name-discriminated) and adds nothing.
      await expect(
        insertAgentCredentialWithinLimit(pool, newCredentialInput({ agentId, name: 'three' }), 2),
      ).rejects.toMatchObject({ name: 'AgentCredentialLimitError' });
      const listed = await pool.query(
        'SELECT count(*)::int AS n FROM agent_credentials WHERE agent_id = $1',
        [agentId],
      );
      expect(listed.rows[0]?.n).toBe(2);
    });
  });

  it('counted insert boundary: maxPerAgent=1 admits one and rejects the second', async () => {
    await withCredentialsDb(async (pool) => {
      const agentId = randomUUID();
      await pool.query(
        `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name)
         VALUES ($1, 'cred-agent', '', 'owner-sub', 'ccbox', 'private', $2)`,
        [agentId, `agent-${agentId}`],
      );
      await insertAgentCredentialWithinLimit(pool, newCredentialInput({ agentId, name: 'one' }), 1);
      await expect(
        insertAgentCredentialWithinLimit(pool, newCredentialInput({ agentId, name: 'two' }), 1),
      ).rejects.toBeInstanceOf(AgentCredentialLimitError);
    });
  });

  it('counted insert on a MISSING agent row rejects and the pool stays usable', async () => {
    await withCredentialsDb(async (pool) => {
      // No agents row at all: the lock query finds nothing → the plain-Error
      // branch fires before any insert (fail-safe direction).
      await expect(
        insertAgentCredentialWithinLimit(pool, newCredentialInput({ agentId: randomUUID() }), 5),
      ).rejects.toSatisfy(
        (err: unknown) => !(err instanceof AgentCredentialLimitError) && err instanceof Error,
      );
      expect((await pool.query('SELECT 1')).rows.length).toBe(1);
    });
  });

  it('concurrent counted inserts serialize: exactly one fulfils at cap 1', async () => {
    await withCredentialsDb(async (pool) => {
      const agentId = randomUUID();
      await pool.query(
        `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name)
         VALUES ($1, 'cred-agent', '', 'owner-sub', 'ccbox', 'private', $2)`,
        [agentId, `agent-${agentId}`],
      );
      const results = await Promise.allSettled([
        insertAgentCredentialWithinLimit(pool, newCredentialInput({ agentId, name: 'r-one' }), 1),
        insertAgentCredentialWithinLimit(pool, newCredentialInput({ agentId, name: 'r-two' }), 1),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter(
        (r) =>
          r.status === 'rejected' &&
          (r.reason as { name?: string }).name === 'AgentCredentialLimitError',
      );
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const listed = await pool.query(
        'SELECT count(*)::int AS n FROM agent_credentials WHERE agent_id = $1',
        [agentId],
      );
      expect(listed.rows[0]?.n).toBe(1);
    });
  });

  it('DB absence (the anti-leak test): the relayed value never at rest over EVERY table/column', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      await upsertUser(pool, { sub: 'owner-sub', username: 'owner', groups: [] });
      const app: FastifyInstance = await createApp({
        auth: await testAuthDeps(),
        agents: {
          store: bindAgentStore(pool),
          volumes: createFakeAgentVolumes(),
          limits: NO_AGENT_LIMIT,
          runtime: createFakeAgentRuntime(),
          credentials: {
            store: bindCredentialStore(pool),
            gateway: createFakeCredentialGateway(),
            credentialMaxPerAgent: 20,
          },
        },
      });
      try {
        // Create an agent, then relay a credential with the sentinel value.
        const created = await withSession(
          app,
          OWNER,
        )({
          method: 'POST',
          url: '/api/agents',
          payload: { name: 'absence-agent', harness: 'ccbox' },
        });
        expect(created.statusCode).toBe(201);
        const agentId = created.json().id as string;
        const relayed = await withSession(
          app,
          OWNER,
        )({
          method: 'POST',
          url: `/api/agents/${agentId}/credentials`,
          payload: VALID_BODY,
        });
        expect(relayed.statusCode).toBe(201);

        // Whole-schema scan: enumerate every table/column, cast each cell
        // to text, assert no cell contains the sentinel.
        const columns = await pool.query<{
          table_schema: string;
          table_name: string;
          column_name: string;
        }>(
          `SELECT table_schema, table_name, column_name
           FROM information_schema.columns
           WHERE table_schema NOT IN ('pg_catalog', 'information_schema')`,
        );
        expect(columns.rows.length).toBeGreaterThan(0);
        for (const col of columns.rows) {
          const cells = await pool.query<{ cell: string | null }>(
            `SELECT CAST("${col.column_name.replace(
              /"/g,
              '""',
            )}" AS text) AS cell FROM "${col.table_schema.replace(
              /"/g,
              '""',
            )}"."${col.table_name.replace(/"/g, '""')}"`,
          );
          for (const row of cells.rows) {
            expect(row.cell ?? '').not.toContain(SENTINEL_VALUE);
          }
        }
      } finally {
        await app.close();
      }
    } finally {
      await s.drop();
    }
  });
});

// #191 — the regeneration JOIN: `listAgentCredentialsWithHarness` reads the
// credential reference columns plus the harness, which lives on the AGENT
// row. DB-gated; CI's `postgres:16` job is the evidence (the container has
// no Postgres).
describeWithDatabase('listAgentCredentialsWithHarness (integration, #191)', () => {
  async function insertAgent(pool: Pool, harness: 'ccbox' | 'qcbox'): Promise<string> {
    const agentId = randomUUID();
    await pool.query(
      `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name)
       VALUES ($1, $2, '', 'owner-sub', $3, 'private', $4)`,
      [agentId, `agent-${agentId}`, harness, `agent-${agentId}`],
    );
    return agentId;
  }

  it('returns only the requested harness rows with the camelCase shape and the agent harness', async () => {
    await withCredentialsDb(async (pool) => {
      const ccboxAgent = await insertAgent(pool, 'ccbox');
      const qcboxAgent = await insertAgent(pool, 'qcbox');
      const ccboxCred = newCredentialInput({ agentId: ccboxAgent });
      const qcboxCred = newCredentialInput({ agentId: qcboxAgent });
      await insertAgentCredential(pool, ccboxCred);
      await insertAgentCredential(pool, qcboxCred);

      const ccboxRows = await listAgentCredentialsWithHarness(pool, 'ccbox');
      expect(ccboxRows).toEqual([
        {
          id: ccboxCred.id,
          agentId: ccboxAgent,
          name: ccboxCred.name,
          providerName: ccboxCred.providerName,
          hosts: ccboxCred.hosts,
          envVar: ccboxCred.envVar,
          harness: 'ccbox',
        },
      ]);
      // No value key exists anywhere in the regeneration row.
      expect(Object.keys(ccboxRows[0] ?? {}).sort()).toEqual([
        'agentId',
        'envVar',
        'harness',
        'hosts',
        'id',
        'name',
        'providerName',
      ]);
      const qcboxRows = await listAgentCredentialsWithHarness(pool, 'qcbox');
      expect(qcboxRows.map((row) => row.id)).toEqual([qcboxCred.id]);
      expect(qcboxRows[0]?.harness).toBe('qcbox');
    });
  });

  it('all-harness mode is ordered harness, created_at, name', async () => {
    await withCredentialsDb(async (pool) => {
      const qcboxAgent = await insertAgent(pool, 'qcbox');
      const ccboxAgent = await insertAgent(pool, 'ccbox');
      // Insert in reverse of the expected order and backdate created_at so
      // both ordering keys are exercised deterministically.
      const ccboxB = newCredentialInput({ agentId: ccboxAgent, name: 'b-later' });
      const ccboxA = newCredentialInput({ agentId: ccboxAgent, name: 'a-earlier' });
      const qcboxA = newCredentialInput({ agentId: qcboxAgent, name: 'z-first' });
      await insertAgentCredential(pool, ccboxB);
      await insertAgentCredential(pool, ccboxA);
      await insertAgentCredential(pool, qcboxA);
      await pool.query(
        `UPDATE agent_credentials SET created_at = '2026-01-01T00:00:01Z' WHERE id = $1`,
        [ccboxA.id],
      );
      await pool.query(
        `UPDATE agent_credentials SET created_at = '2026-01-01T00:00:02Z' WHERE id = $1`,
        [ccboxB.id],
      );

      const rows = await listAgentCredentialsWithHarness(pool);
      expect(rows.map((row) => `${row.harness}/${row.name}`)).toEqual([
        'ccbox/a-earlier',
        'ccbox/b-later',
        'qcbox/z-first',
      ]);
    });
  });

  it('a harness with no credentials returns [] and deleting an agent cascades the row out', async () => {
    await withCredentialsDb(async (pool) => {
      const agentId = await insertAgent(pool, 'ccbox');
      const cred = newCredentialInput({ agentId });
      await insertAgentCredential(pool, cred);

      expect(await listAgentCredentialsWithHarness(pool, 'qcbox')).toEqual([]);
      expect(await listAgentCredentialsWithHarness(pool, 'ccbox')).toHaveLength(1);

      await pool.query('DELETE FROM agents WHERE id = $1', [agentId]);
      expect(await listAgentCredentialsWithHarness(pool, 'ccbox')).toEqual([]);
    });
  });
});
