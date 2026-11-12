import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { expect, it } from 'vitest';
import { bindAgentStore } from '../agents/index.js';
import { createApp } from '../app.js';
import type { SessionClaims } from '../auth/session.js';
import { upsertUser } from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  NO_AGENT_LIMIT,
} from './helpers/agents.js';
import { testAuthDeps, withSession } from './helpers/auth.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

const OWNER: SessionClaims = { sub: 'owner-sub', username: 'owner', groups: [] };
const MEMBER: SessionClaims = { sub: 'member-sub', username: 'member', groups: ['team-a'] };
const STRANGER: SessionClaims = { sub: 'stranger-sub', username: 'stranger', groups: [] };
const ADMIN_SUB = 'admin-sub';

async function withApiDb(
  fn: (
    app: FastifyInstance,
    pool: Pool,
    volumes: ReturnType<typeof createFakeAgentVolumes>,
  ) => Promise<void>,
  opts?: { maxAgentsPerUser?: number; poolMax?: number },
): Promise<void> {
  const s = await createTestSchema();
  const pool = s.createPool(opts?.poolMax);
  await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
  await upsertUser(pool, { sub: 'owner-sub', username: 'owner', groups: [] });
  await upsertUser(pool, { sub: 'shared-sub', username: 'shared', groups: [] });
  await upsertUser(pool, { sub: 'member-sub', username: 'member', groups: ['team-a'] });
  await upsertUser(pool, { sub: 'stranger-sub', username: 'stranger', groups: [] });
  await upsertUser(pool, { sub: ADMIN_SUB, username: 'admin', groups: ['agents-jukebox-admins'] });
  const volumes = createFakeAgentVolumes();
  // createApp without { db: pool }: onClose would end the pool and s.drop() would end it again.
  const app = await createApp({
    auth: await testAuthDeps(),
    agents: {
      store: bindAgentStore(pool),
      volumes,
      limits:
        opts?.maxAgentsPerUser === undefined
          ? NO_AGENT_LIMIT
          : { maxAgentsPerUser: opts.maxAgentsPerUser },
      runtime: createFakeAgentRuntime(),
    },
  });
  try {
    await fn(app, pool, volumes);
  } finally {
    await app.close();
    await s.drop();
  }
}

const ADMIN: SessionClaims = {
  sub: ADMIN_SUB,
  username: 'admin',
  groups: ['agents-jukebox-admins'],
};

describeWithDatabase('agent API (integration)', () => {
  it('owner creates and shares with a group; member reads, stranger 404, admin lists', async () => {
    await withApiDb(async (app) => {
      const create = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'int-agent', harness: 'ccbox' },
      });
      expect(create.statusCode).toBe(201);
      const id = create.json().id;

      const put = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${id}/shares`,
        payload: { shares: [{ principalType: 'group', principal: 'team-a' }] },
      });
      expect(put.statusCode).toBe(200);

      const memberGet = await withSession(app, MEMBER)({ method: 'GET', url: `/api/agents/${id}` });
      expect(memberGet.statusCode).toBe(200);
      expect(memberGet.json().role).toBe('shared');

      const strangerGet = await withSession(
        app,
        STRANGER,
      )({
        method: 'GET',
        url: `/api/agents/${id}`,
      });
      expect(strangerGet.statusCode).toBe(404);

      const adminList = await withSession(app, ADMIN)({ method: 'GET', url: '/api/agents' });
      expect(adminList.statusCode).toBe(200);
      expect(adminList.json().agents.some((a: { id: string }) => a.id === id)).toBe(true);
    });
  });

  it('a sub without a users row gets 401 on create', async () => {
    await withApiDb(async (app) => {
      const res = await withSession(app, { sub: 'ghost-sub', username: 'ghost', groups: [] })({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'ghost-agent', harness: 'ccbox' },
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('unauthenticated');
    });
  });

  it('rename onto an existing name is 409 from the real unique constraint', async () => {
    await withApiDb(async (app) => {
      await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'first', harness: 'ccbox' },
      });
      const second = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'second', harness: 'ccbox' },
      });
      const id = second.json().id;

      const rename = await withSession(
        app,
        OWNER,
      )({
        method: 'PATCH',
        url: `/api/agents/${id}`,
        payload: { name: 'first' },
      });
      expect(rename.statusCode).toBe(409);
      expect(rename.json().error.code).toBe('agent_name_taken');
    });
  });

  it('delete removes the row and cascades shares; PUT shares afterwards is 404', async () => {
    await withApiDb(async (app, pool) => {
      const create = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'to-delete', harness: 'ccbox' },
      });
      const id = create.json().id;
      await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${id}/shares`,
        payload: { shares: [{ principalType: 'group', principal: 'team-a' }] },
      });

      const del = await withSession(
        app,
        OWNER,
      )({
        method: 'DELETE',
        url: `/api/agents/${id}?deleteData=false`,
      });
      expect(del.statusCode).toBe(204);

      const sharesLeft = await pool.query('SELECT count(*) FROM agent_shares WHERE agent_id = $1', [
        id,
      ]);
      expect(Number(sharesLeft.rows[0].count)).toBe(0);

      const put = await withSession(
        app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${id}/shares`,
        payload: { shares: [] },
      });
      expect(put.statusCode).toBe(404);
    });
  });

  // #139 D6: route-level race against the real per-user-cap transaction —
  // the row lock on the owner's users row must serialize concurrent
  // creates so the cap is never exceeded, even under real PostgreSQL
  // concurrency.
  it('concurrent creates never exceed the per-user cap (#139 race)', async () => {
    await withApiDb(
      async (app, _pool, volumes) => {
        const results = await Promise.all(
          Array.from({ length: 5 }, (_, i) =>
            withSession(
              app,
              OWNER,
            )({
              method: 'POST',
              url: '/api/agents',
              payload: { name: `race-${i}`, harness: 'ccbox' },
            }),
          ),
        );
        const statuses = results.map((r) => r.statusCode).sort();
        expect(statuses).toEqual([201, 201, 409, 409, 409]);
        for (const r of results) {
          if (r.statusCode === 409) {
            expect(r.json().error.code).toBe('agent_limit_reached');
          }
        }
        expect(volumes.calls.filter((c) => c.op === 'provision')).toHaveLength(2);
      },
      { maxAgentsPerUser: 2, poolMax: 8 },
    );
  });
});
