import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Pool } from 'pg';
import { expect, it } from 'vitest';
import {
  createAgent,
  deleteApprovedNetworkRules,
  listApprovedNetworkRules,
  listApprovedRuleAudit,
  listApprovedRuleRows,
  recordApprovedNetworkRule,
  upsertUser,
} from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { composeEffectiveNetworkPolicy } from '../policy/network.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

// #111 — DB integration for `agent_approved_rules` (migration 007) and the
// store. Runs against a real PostgreSQL when TEST_DATABASE_URL is set;
// skips in-container (no Postgres) — the PR's `postgres:16` CI job is the
// evidence. Starts from a bare `createTestSchema()` + `runMigrations`
// (never an already-migrated schema).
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

describeWithDatabase('approved network rules store (integration)', () => {
  it('migration 007 applies from a bare schema, re-runs are a no-op, the SQL is idempotent', async () => {
    const s = await createTestSchema();
    try {
      const pool = s.createPool();
      const first = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(first.applied).toContain('007-agent-approved-rules.sql');

      const second = await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
      expect(second.applied).toEqual([]);

      const sql = readFileSync(join(MIGRATIONS_DIR, '007-agent-approved-rules.sql'), 'utf8');
      await expect(pool.query(sql)).resolves.toBeDefined();
    } finally {
      await s.drop();
    }
  });

  it('recordApprovedNetworkRule inserts a multi-endpoint row set idempotently; list reads them back ordered', async () => {
    await withAgentsDb(async (pool) => {
      const agentId = await createTestAgent(pool, 'approved-rules');
      await recordApprovedNetworkRule(pool, {
        agentId,
        chunkId: 'allow_github_com_80',
        ruleName: 'allow_github_com_80',
        endpoints: [
          { host: 'github.com', port: 80 },
          { host: 'github.com', port: 443 },
        ],
        binaries: ['/usr/bin/curl', '/usr/local/bin/claude'],
        approvedBy: 'owner-sub',
        origin: 'denial',
      });
      // Idempotent re-run (ON CONFLICT DO NOTHING).
      await recordApprovedNetworkRule(pool, {
        agentId,
        chunkId: 'allow_github_com_80',
        ruleName: 'allow_github_com_80',
        endpoints: [{ host: 'github.com', port: 80 }],
        binaries: ['/usr/bin/curl'],
        approvedBy: 'owner-sub',
        origin: 'denial',
      });
      const rows = await listApprovedNetworkRules(pool, agentId);
      expect(rows).toEqual([
        {
          host: 'github.com',
          port: 80,
          binaries: ['/usr/bin/curl', '/usr/local/bin/claude'],
          origin: 'denial',
        },
        {
          host: 'github.com',
          port: 443,
          binaries: ['/usr/bin/curl', '/usr/local/bin/claude'],
          origin: 'denial',
        },
      ]);
    });
  });

  it('list merges duplicate (host, port) rows across chunk ids by unioning binaries, stable order', async () => {
    await withAgentsDb(async (pool) => {
      const agentId = await createTestAgent(pool, 'merge-rules');
      await recordApprovedNetworkRule(pool, {
        agentId,
        chunkId: 'chunk_a',
        ruleName: 'a',
        endpoints: [{ host: 'api.example.com', port: 443 }],
        binaries: ['/usr/bin/curl'],
        approvedBy: 'owner-sub',
        origin: 'denial',
      });
      await recordApprovedNetworkRule(pool, {
        agentId,
        chunkId: 'chunk_b',
        ruleName: 'b',
        endpoints: [{ host: 'api.example.com', port: 443 }],
        binaries: ['/usr/local/bin/claude'],
        approvedBy: 'owner-sub',
        origin: 'denial',
      });
      const rows = await listApprovedNetworkRules(pool, agentId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({
        host: 'api.example.com',
        port: 443,
        binaries: ['/usr/bin/curl', '/usr/local/bin/claude'],
        origin: 'denial',
      });
    });
  });

  it('an endpoint the CHECK would refuse is filtered, not fatal: the valid row survives', async () => {
    await withAgentsDb(async (pool) => {
      const agentId = await createTestAgent(pool, 'partial-insert');
      await recordApprovedNetworkRule(pool, {
        agentId,
        chunkId: 'chunk_mixed',
        ruleName: 'mixed',
        // The second endpoint violates the port CHECK and the composer's
        // host rule — one bad row must not abort the atomic multi-row
        // INSERT and lose the valid endpoint with it (round-1 M6/L2).
        endpoints: [
          { host: 'api.example.com', port: 443 },
          { host: '', port: 0 },
        ],
        binaries: ['/usr/bin/curl'],
        approvedBy: 'owner-sub',
        origin: 'denial',
      });
      const rows = await listApprovedNetworkRules(pool, agentId);
      expect(rows).toEqual([
        { host: 'api.example.com', port: 443, binaries: ['/usr/bin/curl'], origin: 'denial' },
      ]);
    });
  });

  it('a port outside 1..65535 violates the CHECK', async () => {
    await withAgentsDb(async (pool) => {
      const agentId = await createTestAgent(pool, 'port-check');
      await expect(
        pool.query(
          `INSERT INTO agent_approved_rules (agent_id, chunk_id, host, port, binaries, rule_name, approved_by)
           VALUES ($1, 'c', 'h.example.com', 0, '{}', 'r', 'owner-sub')`,
          [agentId],
        ),
      ).rejects.toThrow();
    });
  });

  it('the agent FK CASCADEs on delete', async () => {
    await withAgentsDb(async (pool) => {
      const agentId = await createTestAgent(pool, 'cascade-rules');
      await recordApprovedNetworkRule(pool, {
        agentId,
        chunkId: 'allow_github_com_80',
        ruleName: 'r',
        endpoints: [{ host: 'github.com', port: 80 }],
        binaries: ['/usr/bin/curl'],
        approvedBy: 'owner-sub',
        origin: 'denial',
      });
      await pool.query('DELETE FROM agents WHERE id = $1', [agentId]);
      const remaining = await listApprovedNetworkRules(pool, agentId);
      expect(remaining).toEqual([]);
    });
  });

  it('unknown and malformed agent ids: list returns [], the writer is a no-op', async () => {
    await withAgentsDb(async (pool) => {
      await expect(listApprovedNetworkRules(pool, randomUUID())).resolves.toEqual([]);
      await expect(listApprovedNetworkRules(pool, 'not-a-uuid')).resolves.toEqual([]);
      await expect(
        recordApprovedNetworkRule(pool, {
          agentId: 'not-a-uuid',
          chunkId: 'c',
          ruleName: 'r',
          endpoints: [{ host: 'h', port: 80 }],
          binaries: [],
          approvedBy: 'x',
          origin: 'denial',
        }),
      ).resolves.toBeUndefined();
    });
  });

  // #171 acceptance case: a DIRECT INSERT bypasses the store's endpoint
  // filter (the column CHECK is port-only), so the row survives — and the
  // composer must drop it with a report instead of throwing, which is
  // what keeps the effective-policy report, the PUT live apply and every
  // recreate alive.
  it('a directly inserted 8.8.8.8 row is listed and the composer drops it with a report (#171)', async () => {
    await withAgentsDb(async (pool) => {
      const agentId = await createTestAgent(pool, 'direct-insert-bad-row');
      await pool.query(
        `INSERT INTO agent_approved_rules (agent_id, chunk_id, host, port, binaries, rule_name, approved_by)
         VALUES ($1, 'manual', '8.8.8.8', 53, '{}', 'manual', 'owner-sub')`,
        [agentId],
      );
      const rows = await listApprovedNetworkRules(pool, agentId);
      expect(rows).toEqual([{ host: '8.8.8.8', port: 53, binaries: [], origin: 'denial' }]);
      const drops: Array<{ host: string; port: number; reason: string }> = [];
      const composed = composeEffectiveNetworkPolicy({
        harness: 'ccbox',
        agentHosts: [],
        approvedRules: rows,
        globalAllow: ['*'],
        onDroppedRule: (drop) => drops.push(drop),
      });
      expect(drops).toEqual([{ host: '8.8.8.8', port: 53, reason: 'invalid-host' }]);
      expect(composed.network.hosts.find((h) => h.host === '8.8.8.8')).toBeUndefined();
      expect(composed.network.rules.find((r) => r.host === '8.8.8.8')).toBeUndefined();
    });
  });

  // #193 — the revoke's delete: every chunk row for ONE (agent, host,
  // port); another port and another agent survive.
  it('deleteApprovedNetworkRules removes every chunk row for one endpoint and returns the count', async () => {
    await withAgentsDb(async (pool) => {
      const agentId = await createTestAgent(pool, 'revoke-rules');
      const otherId = await createTestAgent(pool, 'revoke-rules-other');
      for (const chunkId of ['chunk_a', 'chunk_b']) {
        await recordApprovedNetworkRule(pool, {
          agentId,
          chunkId,
          ruleName: chunkId,
          endpoints: [{ host: 'api.example.com', port: 443 }],
          binaries: ['/usr/bin/curl'],
          approvedBy: `approver-${chunkId}`,
          origin: 'denial',
        });
      }
      await recordApprovedNetworkRule(pool, {
        agentId,
        chunkId: 'chunk_c',
        ruleName: 'chunk_c',
        endpoints: [{ host: 'api.example.com', port: 8443 }],
        binaries: ['/usr/bin/curl'],
        approvedBy: 'approver-c',
        origin: 'advisor',
      });
      // Another agent's identical endpoint must not be touched.
      await recordApprovedNetworkRule(pool, {
        agentId: otherId,
        chunkId: 'chunk_other',
        ruleName: 'chunk_other',
        endpoints: [{ host: 'api.example.com', port: 443 }],
        binaries: [],
        approvedBy: 'other-owner',
        origin: 'denial',
      });

      await expect(deleteApprovedNetworkRules(pool, agentId, 'api.example.com', 443)).resolves.toBe(
        2,
      );
      const remaining = await listApprovedRuleRows(pool, agentId);
      expect(remaining.map((row) => `${row.host}:${row.port}:${row.chunkId}`)).toEqual([
        'api.example.com:8443:chunk_c',
      ]);
      // Absent rule and malformed agent id both answer 0 (no query effect).
      await expect(
        deleteApprovedNetworkRules(pool, agentId, 'absent.example.com', 443),
      ).resolves.toBe(0);
      await expect(
        deleteApprovedNetworkRules(pool, 'not-a-uuid', 'api.example.com', 8443),
      ).resolves.toBe(0);
      await expect(listApprovedRuleRows(pool, otherId)).resolves.toHaveLength(1);
    });
  });

  // #193 — the chunk-scoped row read: approver/date per row, ordered by
  // host, port, approved_at (separate inserts so the timestamps differ).
  it('listApprovedRuleRows returns chunk-scoped rows with approver and date in host, port, approved_at order', async () => {
    await withAgentsDb(async (pool) => {
      const agentId = await createTestAgent(pool, 'rule-rows');
      await recordApprovedNetworkRule(pool, {
        agentId,
        chunkId: 'chunk_late',
        ruleName: 'late',
        endpoints: [{ host: 'z.example.com', port: 443 }],
        binaries: ['/usr/bin/curl'],
        approvedBy: 'approver-z',
        origin: 'denial',
      });
      await recordApprovedNetworkRule(pool, {
        agentId,
        chunkId: 'chunk_early',
        ruleName: 'early',
        endpoints: [{ host: 'a.example.com', port: 8443 }],
        binaries: ['/usr/bin/gh'],
        approvedBy: 'approver-a',
        origin: 'advisor',
      });
      const rows = await listApprovedRuleRows(pool, agentId);
      expect(rows.map((row) => `${row.host}:${row.port}`)).toEqual([
        'a.example.com:8443',
        'z.example.com:443',
      ]);
      expect(rows[0]).toMatchObject({
        chunkId: 'chunk_early',
        ruleName: 'early',
        binaries: ['/usr/bin/gh'],
        origin: 'advisor',
        approvedBy: 'approver-a',
      });
      expect(rows[0]?.approvedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(rows[1]).toMatchObject({ origin: 'denial', approvedBy: 'approver-z' });
      await expect(listApprovedRuleRows(pool, 'not-a-uuid')).resolves.toEqual([]);
    });
  });

  // #193 — the #93 audit read is now a projection of the row read: one
  // entry per chunk (its earliest approval). Both inserts run inside the
  // harness transaction, so PostgreSQL's `now()` gives them the SAME
  // `approved_at` and the order between the two chunks is the store's
  // `chunkId` tie-break (`chunk_later` sorts first) — assert the set and
  // the non-decreasing-time contract, never one tie's outcome.
  it('listApprovedRuleAudit projects the row read: one entry per chunk, earliest approval', async () => {
    await withAgentsDb(async (pool) => {
      const agentId = await createTestAgent(pool, 'audit-projection');
      await recordApprovedNetworkRule(pool, {
        agentId,
        chunkId: 'chunk_multi',
        ruleName: 'multi',
        endpoints: [
          { host: 'api.example.com', port: 443 },
          { host: 'api.example.com', port: 8443 },
        ],
        binaries: ['/usr/bin/curl'],
        approvedBy: 'owner-sub',
        origin: 'denial',
      });
      await recordApprovedNetworkRule(pool, {
        agentId,
        chunkId: 'chunk_later',
        ruleName: 'later',
        endpoints: [{ host: 'later.example.com', port: 443 }],
        binaries: [],
        approvedBy: 'other-sub',
        origin: 'advisor',
      });
      const audit = await listApprovedRuleAudit(pool, agentId);
      expect(audit).toHaveLength(2);
      // Exact set, sorted so the identical timestamps cannot fix an order.
      expect(audit.map((row) => row.chunkId).sort()).toEqual(['chunk_later', 'chunk_multi']);
      // The contract is non-decreasing approval time (ISO strings compare
      // chronologically).
      const approvedTimes = audit.map((row) => row.approvedAt);
      expect(approvedTimes).toEqual([...approvedTimes].sort());
      const multi = audit.find((row) => row.chunkId === 'chunk_multi');
      expect(multi).toMatchObject({ ruleName: 'multi', approvedBy: 'owner-sub' });
      const later = audit.find((row) => row.chunkId === 'chunk_later');
      expect(later).toMatchObject({ ruleName: 'later', approvedBy: 'other-sub' });
    });
  });
});
