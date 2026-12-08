// #388 — DB integration for the usage rollup (migration 044) and its store,
// against real PostgreSQL when TEST_DATABASE_URL is set; skips in-container
// (the PR's `postgres:16` CI job is the evidence). Starts from a bare
// `createTestSchema()` + `runMigrations` (never an already-migrated schema,
// the 8.1 rule). Counts only: the column-list case proves no content column
// can appear silently (invariant 9).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  type Harness,
  type SessionEventDraft,
  USAGE_MAX_COUNT,
  USAGE_MAX_TURNS,
  USAGE_MODEL_MAX_LENGTH,
} from '@agents-jukebox/shared';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';

import {
  appendSessionEvent,
  appendSessionEventWithEffect,
  createAgent,
  saturatingCount,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { bindUsageStore } from '../usage/store.js';
import {
  createTestSchema,
  describeWithDatabase,
  type TestSchema,
} from './helpers/test-database.js';

type UsageDraft = Extract<SessionEventDraft, { type: 'usage' }>;

interface UsageDbRow {
  day: string;
  source: string;
  agent_key: string;
  agent_id: string | null;
  owner_sub: string | null;
  harness: string | null;
  model: string;
  input_tokens: string;
  output_tokens: string;
  total_tokens: string;
  turns: number;
}

async function withSchema(fn: (s: TestSchema) => Promise<void>): Promise<void> {
  const s = await createTestSchema();
  try {
    await fn(s);
  } finally {
    await s.drop();
  }
}

async function migratedPool(s: TestSchema): Promise<Pool> {
  const pool = s.createPool();
  await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
  return pool;
}

interface SeededAgent {
  agentId: string;
  sessionId: string;
}

async function seedAgent(
  pool: Pool,
  owner: string,
  harness: Harness = 'ccbox',
): Promise<SeededAgent> {
  await upsertUser(pool, { sub: owner, username: owner, groups: [] });
  const agentId = randomUUID();
  await createAgent(pool, {
    id: agentId,
    name: `agent-${agentId.slice(0, 8)}`,
    description: '',
    ownerSub: owner,
    harness,
    storageMode: 'private',
    volumeName: `agent-${agentId}`,
    sharedVolumeName: null,
  });
  const sessionId = randomUUID();
  await pool.query('INSERT INTO sessions (id, agent_id, created_by) VALUES ($1, $2, $3)', [
    sessionId,
    agentId,
    owner,
  ]);
  return { agentId, sessionId };
}

async function base(s: TestSchema): Promise<SeededAgent & { pool: Pool }> {
  const pool = await migratedPool(s);
  return { ...(await seedAgent(pool, 'alice')), pool };
}

function usageDraft(
  sessionId: string,
  over: { hostEventId?: string; at?: string; payload?: UsageDraft['payload'] } = {},
): UsageDraft {
  return {
    sessionId,
    hostEventId: over.hostEventId ?? randomUUID(),
    type: 'usage',
    at: over.at ?? '2026-03-05T10:00:00.000Z',
    payload: over.payload ?? {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      model: 'model-a',
    },
  };
}

async function rows(pool: Pool): Promise<UsageDbRow[]> {
  const result = await pool.query<UsageDbRow>(
    `SELECT day::text AS day, source, agent_key, agent_id, owner_sub, harness, model,
            input_tokens::text AS input_tokens, output_tokens::text AS output_tokens,
            total_tokens::text AS total_tokens, turns
       FROM agent_usage_daily
      ORDER BY day, source, agent_key, model`,
  );
  return result.rows;
}

const FROM = '2026-03-01';
const TO = '2026-03-07';

describeWithDatabase('#388 usage metering store (integration)', () => {
  it('migration 044 applies from a bare schema, re-runs are a no-op, the SQL is idempotent', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('044-agent-usage.sql');

      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      const sql = readFileSync(join(MIGRATIONS_DIR, '044-agent-usage.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();
    } finally {
      await s.drop();
    }
  });

  it('three usage events for one agent/day aggregate into the rollup, total falls back to input+output', async () => {
    await withSchema(async (s) => {
      const { pool, agentId, sessionId } = await base(s);
      await appendSessionEvent(
        pool,
        usageDraft(sessionId, {
          at: '2026-03-05T10:00:00.000Z',
          payload: { inputTokens: 10, outputTokens: 5, totalTokens: 15, model: 'model-a' },
        }),
      );
      await appendSessionEvent(
        pool,
        usageDraft(sessionId, {
          at: '2026-03-05T12:00:00.000Z',
          payload: { inputTokens: 7, outputTokens: 3, totalTokens: 10, model: 'model-a' },
        }),
      );
      await appendSessionEvent(
        pool,
        usageDraft(sessionId, {
          at: '2026-03-05T18:00:00.000Z',
          payload: { inputTokens: 2, outputTokens: 1 },
        }),
      );

      const all = await rows(pool);
      expect(all).toHaveLength(2);
      const modelA = all.find((row) => row.model === 'model-a');
      expect(modelA).toMatchObject({
        day: '2026-03-05',
        source: 'session',
        agent_key: agentId,
        agent_id: agentId,
        owner_sub: 'alice',
        harness: 'ccbox',
        input_tokens: '17',
        output_tokens: '8',
        total_tokens: '25',
        turns: 2,
      });
      const unknown = all.find((row) => row.model === 'unknown');
      expect(unknown).toMatchObject({
        day: '2026-03-05',
        source: 'session',
        agent_key: agentId,
        input_tokens: '2',
        output_tokens: '1',
        total_tokens: '3',
        turns: 1,
      });
      expect(all.reduce((sum, row) => sum + Number(row.turns), 0)).toBe(3);
    });
  });

  it('caps an over-long model id at the shared bound (the rollup key stays bounded)', async () => {
    await withSchema(async (s) => {
      const { pool, sessionId } = await base(s);
      await appendSessionEvent(
        pool,
        usageDraft(sessionId, {
          payload: { inputTokens: 1, outputTokens: 1, model: 'x'.repeat(5000) },
        }),
      );
      const all = await rows(pool);
      expect(all).toHaveLength(1);
      expect(all[0]?.model).toBe('x'.repeat(USAGE_MODEL_MAX_LENGTH));
    });
  });

  it('clamps a hostile 1e21 count and leaves the event that carried it committed', async () => {
    await withSchema(async (s) => {
      const { pool, sessionId } = await base(s);
      const draft = usageDraft(sessionId, {
        payload: { inputTokens: 1e21, outputTokens: 1.9, totalTokens: 1e21, model: 'hostile' },
      });
      // The shared event validator accepts any finite number, so the store's
      // clamp — not validation — is what prevents a bigint insert failure.
      await appendSessionEvent(pool, draft);

      const events = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM session_events WHERE host_event_id = $1',
        [draft.hostEventId],
      );
      expect(events.rows[0]?.n).toBe(1);
      const [row] = await rows(pool);
      expect(row).toMatchObject({
        model: 'hostile',
        input_tokens: String(Number.MAX_SAFE_INTEGER),
        output_tokens: '1',
        total_tokens: String(Number.MAX_SAFE_INTEGER),
        turns: 1,
      });
    });
  });

  it('saturates accumulated counters at write: two safe-maximum contributions never overflow', async () => {
    await withSchema(async (s) => {
      const { pool, sessionId } = await base(s);
      // Primary feed: each event's counts are individually in range, their
      // sum is not — the LEAST in the upsert keeps the stored value at the
      // bound instead of failing the event's transaction.
      for (const hostEventId of [randomUUID(), randomUUID()]) {
        await appendSessionEvent(
          pool,
          usageDraft(sessionId, {
            hostEventId,
            payload: {
              inputTokens: USAGE_MAX_COUNT,
              outputTokens: USAGE_MAX_COUNT,
              totalTokens: USAGE_MAX_COUNT,
              model: 'saturating-session',
            },
          }),
        );
      }
      // Secondary feed: two batches already at the turns column bound (the
      // upsert's `::bigint` cast is what keeps the intermediate addition from
      // erroring) and at the token bound.
      const store = bindUsageStore(pool);
      const counts = [
        {
          day: '2026-03-05',
          model: 'saturating-proxy',
          inputTokens: USAGE_MAX_COUNT,
          outputTokens: USAGE_MAX_COUNT,
          totalTokens: USAGE_MAX_COUNT,
          turns: USAGE_MAX_TURNS,
        },
      ];
      expect(await store.ingestUsageBatch(randomUUID(), counts)).toBe(1);
      expect(await store.ingestUsageBatch(randomUUID(), counts)).toBe(1);

      const all = await rows(pool);
      expect(all.find((row) => row.model === 'saturating-session')).toMatchObject({
        input_tokens: String(USAGE_MAX_COUNT),
        output_tokens: String(USAGE_MAX_COUNT),
        total_tokens: String(USAGE_MAX_COUNT),
        turns: 2,
      });
      expect(all.find((row) => row.model === 'saturating-proxy')).toMatchObject({
        input_tokens: String(USAGE_MAX_COUNT),
        output_tokens: String(USAGE_MAX_COUNT),
        total_tokens: String(USAGE_MAX_COUNT),
        turns: USAGE_MAX_TURNS,
      });
    });
  });

  it('admin groupings sum turns past the integer range and convert oversized sums saturating', async () => {
    await withSchema(async (s) => {
      const pool = await migratedPool(s);
      const alice = await seedAgent(pool, 'alice');
      // Every placeholder carries its own cast: one value reaching both a
      // `text` and a `uuid` context must be two positions, never one `$n`
      // whose type PostgreSQL would have to infer twice.
      const insert = (model: string, inputTokens: string, turns: number): Promise<unknown> =>
        pool.query(
          `INSERT INTO agent_usage_daily
             (day, source, agent_key, agent_id, owner_sub, harness, model,
              input_tokens, output_tokens, total_tokens, turns)
           VALUES ('2026-03-05', 'session', $1::text, $2::uuid, 'alice', 'ccbox',
                   $3::text, $4::bigint, 0, $4::bigint, $5::integer)`,
          [alice.agentId, alice.agentId, model, inputTokens, turns],
        );
      // Two rows each within the integer column bound whose grouped sum
      // (4e9) is not: the read must sum and return bigint, never narrow to int.
      await insert('turns-a', String(USAGE_MAX_COUNT), 2_000_000_000);
      await insert('turns-b', String(USAGE_MAX_COUNT), 2_000_000_000);
      // A durable row above 2^53 (the bigint column allows it): both reads
      // convert it saturating — no throw, no off-by-one float.
      await insert('above-2^53', '9007199254740993', 0);

      const store = bindUsageStore(pool);
      expect(await store.listAdminUsage('user', FROM, TO)).toEqual([
        {
          key: 'alice',
          source: 'session',
          inputTokens: USAGE_MAX_COUNT,
          outputTokens: 0,
          totalTokens: USAGE_MAX_COUNT,
          turns: 4_000_000_000,
        },
      ]);
      expect(await store.listAdminUsage('day', FROM, TO)).toEqual([
        {
          key: '2026-03-05',
          day: '2026-03-05',
          source: 'session',
          inputTokens: USAGE_MAX_COUNT,
          outputTokens: 0,
          totalTokens: USAGE_MAX_COUNT,
          turns: 4_000_000_000,
        },
      ]);
      const own = await store.listOwnUsage('alice', FROM, TO);
      expect(own.find((row) => row.model === 'above-2^53')).toMatchObject({
        inputTokens: USAGE_MAX_COUNT,
        totalTokens: USAGE_MAX_COUNT,
      });
      expect(own.find((row) => row.model === 'turns-a')).toMatchObject({
        inputTokens: USAGE_MAX_COUNT,
        turns: 2_000_000_000,
      });
    });
  });

  it('the saturating converter maps any text at or above 2^53 onto the safe maximum', () => {
    // Number('9007199254740993') rounds to 2^53 (one past the maximum); the
    // clamp still lands exactly on it — exactness is lost, saturation is not.
    expect(saturatingCount('9007199254740993')).toBe(USAGE_MAX_COUNT);
    expect(saturatingCount('9007199254740992')).toBe(USAGE_MAX_COUNT);
    expect(saturatingCount('999999999999999999999999999999')).toBe(USAGE_MAX_COUNT);
    expect(saturatingCount(String(USAGE_MAX_COUNT))).toBe(USAGE_MAX_COUNT);
    expect(saturatingCount('42')).toBe(42);
    expect(saturatingCount('NaN')).toBe(USAGE_MAX_COUNT);
  });

  it('replaying the same host_event_id changes nothing (event and counters)', async () => {
    await withSchema(async (s) => {
      const { pool, sessionId } = await base(s);
      const draft = usageDraft(sessionId);
      await appendSessionEvent(pool, draft);
      const replay = await appendSessionEvent(pool, draft);
      expect(replay.duplicate).toBe(true);

      const events = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM session_events',
      );
      expect(events.rows[0]?.n).toBe(1);
      const [row] = await rows(pool);
      expect(row).toMatchObject({
        input_tokens: '10',
        output_tokens: '5',
        total_tokens: '15',
        turns: 1,
      });
    });
  });

  it('an effect failure rolls the event AND its rollup back (one transaction)', async () => {
    await withSchema(async (s) => {
      const { pool, sessionId } = await base(s);
      const draft = usageDraft(sessionId, {
        payload: { inputTokens: 1, outputTokens: 1, totalTokens: 2, model: 'atomic-model' },
      });
      await expect(
        appendSessionEventWithEffect(pool, draft, async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      const events = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM session_events WHERE host_event_id = $1',
        [draft.hostEventId],
      );
      expect(events.rows[0]?.n).toBe(0);
      expect(await rows(pool)).toEqual([]);
    });
  });

  it('splits rows on the UTC day and on the model', async () => {
    await withSchema(async (s) => {
      const { pool, sessionId } = await base(s);
      await appendSessionEvent(pool, usageDraft(sessionId, { at: '2026-03-05T10:00:00.000Z' }));
      await appendSessionEvent(pool, usageDraft(sessionId, { at: '2026-03-06T10:00:00.000Z' }));
      await appendSessionEvent(
        pool,
        usageDraft(sessionId, {
          at: '2026-03-05T11:00:00.000Z',
          payload: { inputTokens: 1, outputTokens: 1, totalTokens: 2, model: 'model-b' },
        }),
      );
      const all = await rows(pool);
      expect(all.map((row) => `${row.day}|${row.model}`)).toEqual([
        '2026-03-05|model-a',
        '2026-03-05|model-b',
        '2026-03-06|model-a',
      ]);
    });
  });

  it('keeps the attribution snapshot after the agent is deleted (agent_id goes NULL)', async () => {
    await withSchema(async (s) => {
      const { pool, agentId, sessionId } = await base(s);
      await appendSessionEvent(pool, usageDraft(sessionId));
      await pool.query('DELETE FROM agents WHERE id = $1', [agentId]);
      const all = await rows(pool);
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({
        agent_key: agentId,
        agent_id: null,
        owner_sub: 'alice',
        harness: 'ccbox',
        turns: 1,
      });
    });
  });

  it('sanitizes fractional/negative/missing counts instead of failing the event that carried them', async () => {
    await withSchema(async (s) => {
      const { pool, sessionId } = await base(s);
      await appendSessionEvent(
        pool,
        usageDraft(sessionId, {
          payload: { inputTokens: 1.5, outputTokens: -3, model: 'fractional-model' },
        }),
      );
      const all = await rows(pool);
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({
        model: 'fractional-model',
        input_tokens: '1',
        output_tokens: '0',
        total_tokens: '1',
        turns: 1,
      });
    });
  });

  it('proxy batches are idempotent on the batch id and insert unattributed rows', async () => {
    await withSchema(async (s) => {
      const pool = await migratedPool(s);
      const store = bindUsageStore(pool);
      const counts = [
        {
          day: '2026-03-05',
          model: 'proxy-model',
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          turns: 1,
        },
      ];
      const batchId = randomUUID();
      expect(await store.ingestUsageBatch(batchId, counts)).toBe(1);
      expect(await store.ingestUsageBatch(batchId, counts)).toBe(0);
      const [first] = await rows(pool);
      expect(first).toMatchObject({
        source: 'maas-proxy',
        agent_key: '',
        agent_id: null,
        owner_sub: null,
        harness: null,
        model: 'proxy-model',
        input_tokens: '100',
        output_tokens: '50',
        total_tokens: '150',
        turns: 1,
      });

      expect(await store.ingestUsageBatch(randomUUID(), counts)).toBe(1);
      const [second] = await rows(pool);
      expect(second?.turns).toBe(2);

      const emptyId = randomUUID();
      expect(await store.ingestUsageBatch(emptyId, [])).toBe(0);
      const batches = await pool.query<{ batch_id: string }>(
        'SELECT batch_id FROM usage_ingest_batches ORDER BY batch_id',
      );
      expect(batches.rows).toHaveLength(3);
    });
  });

  it('the own read returns exactly the caller session rows (never a stranger, never proxy)', async () => {
    await withSchema(async (s) => {
      const pool = await migratedPool(s);
      const alice = await seedAgent(pool, 'alice');
      const bob = await seedAgent(pool, 'bob');
      await appendSessionEvent(
        pool,
        usageDraft(alice.sessionId, {
          payload: { inputTokens: 10, outputTokens: 5, totalTokens: 15, model: 'model-a' },
        }),
      );
      await appendSessionEvent(
        pool,
        usageDraft(bob.sessionId, {
          payload: { inputTokens: 20, outputTokens: 10, totalTokens: 30, model: 'model-b' },
        }),
      );
      await bindUsageStore(pool).ingestUsageBatch(randomUUID(), [
        {
          day: '2026-03-05',
          model: 'proxy-model',
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          turns: 1,
        },
      ]);

      const own = await bindUsageStore(pool).listOwnUsage('alice', FROM, TO);
      expect(own).toEqual([
        {
          day: '2026-03-05',
          key: alice.agentId,
          source: 'session',
          model: 'model-a',
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          turns: 1,
        },
      ]);
      expect(await bindUsageStore(pool).listOwnUsage('nobody', FROM, TO)).toEqual([]);
    });
  });

  it('admin groupings aggregate the right key and include proxy rows only where meaningful', async () => {
    await withSchema(async (s) => {
      const pool = await migratedPool(s);
      const alice = await seedAgent(pool, 'alice');
      const bob = await seedAgent(pool, 'bob');
      await appendSessionEvent(
        pool,
        usageDraft(alice.sessionId, {
          payload: { inputTokens: 10, outputTokens: 5, totalTokens: 15, model: 'model-a' },
        }),
      );
      await appendSessionEvent(
        pool,
        usageDraft(bob.sessionId, {
          payload: { inputTokens: 20, outputTokens: 10, totalTokens: 30, model: 'model-b' },
        }),
      );
      const store = bindUsageStore(pool);
      await store.ingestUsageBatch(randomUUID(), [
        {
          day: '2026-03-05',
          model: 'proxy-model',
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          turns: 1,
        },
      ]);

      expect(await store.listAdminUsage('user', FROM, TO)).toEqual([
        {
          key: 'alice',
          source: 'session',
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          turns: 1,
        },
        {
          key: 'bob',
          source: 'session',
          inputTokens: 20,
          outputTokens: 10,
          totalTokens: 30,
          turns: 1,
        },
      ]);

      const agents = await store.listAdminUsage('agent', FROM, TO);
      expect(agents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: alice.agentId, inputTokens: 10, turns: 1 }),
          expect.objectContaining({ key: bob.agentId, inputTokens: 20, turns: 1 }),
        ]),
      );
      expect(agents).toHaveLength(2);

      expect(await store.listAdminUsage('harness', FROM, TO)).toEqual([
        {
          key: 'ccbox',
          source: 'session',
          inputTokens: 30,
          outputTokens: 15,
          totalTokens: 45,
          turns: 2,
        },
      ]);

      expect(await store.listAdminUsage('model', FROM, TO)).toEqual([
        {
          key: 'model-a',
          source: 'session',
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          turns: 1,
        },
        {
          key: 'model-b',
          source: 'session',
          inputTokens: 20,
          outputTokens: 10,
          totalTokens: 30,
          turns: 1,
        },
        {
          key: 'proxy-model',
          source: 'maas-proxy',
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          turns: 1,
        },
      ]);

      expect(await store.listAdminUsage('day', FROM, TO)).toEqual([
        {
          key: '2026-03-05',
          day: '2026-03-05',
          source: 'maas-proxy',
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          turns: 1,
        },
        {
          key: '2026-03-05',
          day: '2026-03-05',
          source: 'session',
          inputTokens: 30,
          outputTokens: 15,
          totalTokens: 45,
          turns: 2,
        },
      ]);
    });
  });

  it('has no content column: the rollup and batch tables are exactly counts/ids/attribution', async () => {
    await withSchema(async (s) => {
      const pool = await migratedPool(s);
      const columns = async (table: string): Promise<string[]> => {
        const result = await pool.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = $1
            ORDER BY column_name`,
          [table],
        );
        return result.rows.map((row) => row.column_name);
      };
      expect(await columns('agent_usage_daily')).toEqual([
        'agent_id',
        'agent_key',
        'day',
        'harness',
        'input_tokens',
        'model',
        'output_tokens',
        'owner_sub',
        'source',
        'total_tokens',
        'turns',
        'updated_at',
      ]);
      expect(await columns('usage_ingest_batches')).toEqual(['batch_id', 'received_at']);
    });
  });

  it('prunes batch ids older than 7 days in the ingest transaction', async () => {
    await withSchema(async (s) => {
      const pool = await migratedPool(s);
      const oldId = randomUUID();
      await pool.query(
        "INSERT INTO usage_ingest_batches (batch_id, received_at) VALUES ($1, now() - interval '8 days')",
        [oldId],
      );
      await bindUsageStore(pool).ingestUsageBatch(randomUUID(), [
        {
          day: '2026-03-05',
          model: 'proxy-model',
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          turns: 1,
        },
      ]);
      const old = await pool.query('SELECT 1 FROM usage_ingest_batches WHERE batch_id = $1', [
        oldId,
      ]);
      expect(old.rowCount).toBe(0);
    });
  });
});
