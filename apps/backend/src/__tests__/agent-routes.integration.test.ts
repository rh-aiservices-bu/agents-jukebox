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
import { deferred } from './helpers/deferred.js';
import { createTestSchema, describeWithDatabase } from './helpers/test-database.js';

const OWNER: SessionClaims = { sub: 'owner-sub', username: 'owner', groups: [] };
const MEMBER: SessionClaims = { sub: 'member-sub', username: 'member', groups: ['/team-a'] };
const STRANGER: SessionClaims = { sub: 'stranger-sub', username: 'stranger', groups: [] };
const ADMIN_SUB = 'admin-sub';

async function withApiDb(
  fn: (
    app: FastifyInstance,
    pool: Pool,
    volumes: ReturnType<typeof createFakeAgentVolumes>,
  ) => Promise<void>,
  opts?: { maxAgentsPerUser?: number; maxKeptVolumesPerUser?: number; poolMax?: number },
): Promise<void> {
  const s = await createTestSchema();
  const pool = s.createPool(opts?.poolMax);
  await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
  await upsertUser(pool, { sub: 'owner-sub', username: 'owner', groups: [] });
  await upsertUser(pool, { sub: 'shared-sub', username: 'shared', groups: [] });
  await upsertUser(pool, { sub: 'member-sub', username: 'member', groups: ['/team-a'] });
  await upsertUser(pool, { sub: 'stranger-sub', username: 'stranger', groups: [] });
  await upsertUser(pool, {
    sub: ADMIN_SUB,
    username: 'admin',
    groups: ['/agents-jukebox-admins'],
  });
  const volumes = createFakeAgentVolumes();
  // createApp without { db: pool }: onClose would end the pool and s.drop() would end it again.
  const app = await createApp({
    auth: await testAuthDeps(),
    agents: {
      store: bindAgentStore(pool),
      volumes,
      limits:
        opts?.maxAgentsPerUser === undefined && opts?.maxKeptVolumesPerUser === undefined
          ? NO_AGENT_LIMIT
          : {
              maxAgentsPerUser: opts?.maxAgentsPerUser ?? 0,
              maxKeptVolumesPerUser: opts?.maxKeptVolumesPerUser ?? 0,
            },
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
  groups: ['/agents-jukebox-admins'],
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
        payload: { shares: [{ principalType: 'group', principal: '/team-a' }] },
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
        payload: { shares: [{ principalType: 'group', principal: '/team-a' }] },
      });

      const del = await withSession(
        app,
        OWNER,
      )({
        method: 'DELETE',
        url: `/api/agents/${id}?deleteData=false`,
      });
      expect(del.statusCode).toBe(204);

      // #143 — the keep-data delete wrote exactly one ledger row for the
      // agent's own PVC, after the orphan PATCH (the fake records the
      // order), and the agent row is gone.
      const kept = await pool.query(
        'SELECT pvc_name, owner_sub, agent_id, agent_name FROM agent_kept_volumes',
      );
      expect(kept.rows).toEqual([
        {
          pvc_name: `agent-${id}`,
          owner_sub: 'owner-sub',
          agent_id: id,
          agent_name: 'to-delete',
        },
      ]);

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

  it('a keep-data delete writes the ledger row AFTER the orphan label (#143)', async () => {
    await withApiDb(async (app, pool, volumes) => {
      const create = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: '/api/agents',
        payload: { name: 'kept-order', harness: 'ccbox' },
      });
      const id = create.json().id;
      const del = await withSession(
        app,
        OWNER,
      )({ method: 'DELETE', url: `/api/agents/${id}?deleteData=false` });
      expect(del.statusCode).toBe(204);
      expect(volumes.calls.map((c) => c.op)).toEqual(['provision', 'orphan']);
      expect(volumes.calls[1]?.volumeName).toBe(`agent-${id}`);
      const kept = await pool.query(
        'SELECT count(*)::int AS n FROM agent_kept_volumes WHERE pvc_name = $1',
        [`agent-${id}`],
      );
      expect(kept.rows[0]?.n).toBe(1);
    });
  });

  it('a keep-data delete at the bound is 409 with the agent row and ledger unchanged (#143)', async () => {
    await withApiDb(
      async (app, pool) => {
        const create = await withSession(
          app,
          OWNER,
        )({
          method: 'POST',
          url: '/api/agents',
          payload: { name: 'at-bound', harness: 'ccbox' },
        });
        const id = create.json().id;
        // Seed the owner's ledger to the limit (1).
        await pool.query(
          `INSERT INTO agent_kept_volumes (pvc_name, owner_sub, agent_id, agent_name)
           VALUES ($1, 'owner-sub', $2, 'seeded')`,
          ['agent-00000000-0000-4000-8000-000000000099', '00000000-0000-4000-8000-000000000099'],
        );
        const del = await withSession(
          app,
          OWNER,
        )({ method: 'DELETE', url: `/api/agents/${id}?deleteData=false` });
        expect(del.statusCode).toBe(409);
        expect(del.json().error.code).toBe('kept_volume_limit_reached');
        const agent = await pool.query('SELECT count(*)::int AS n FROM agents WHERE id = $1', [id]);
        expect(agent.rows[0]?.n).toBe(1);
        const ledger = await pool.query('SELECT count(*)::int AS n FROM agent_kept_volumes');
        expect(ledger.rows[0]?.n).toBe(1);
      },
      { maxKeptVolumesPerUser: 1, poolMax: 8 },
    );
  });

  it('the documented concurrency residual: two keep-data deletes at limit-1 both pass (#143)', async () => {
    await withApiDb(
      async (app, pool, volumes) => {
        const ids: string[] = [];
        for (const name of ['race-kept-a', 'race-kept-b']) {
          const create = await withSession(
            app,
            OWNER,
          )({ method: 'POST', url: '/api/agents', payload: { name, harness: 'ccbox' } });
          ids.push(create.json().id);
        }
        await pool.query(
          `INSERT INTO agent_kept_volumes (pvc_name, owner_sub, agent_id, agent_name)
           VALUES ($1, 'owner-sub', $2, 'seeded')`,
          ['agent-00000000-0000-4000-8000-000000000098', '00000000-0000-4000-8000-000000000098'],
        );
        // Limit 2 with 1 seeded row: both preflights read 1 < 2 and both
        // insert -> 3 rows. This is the plan's accepted residual (the lock
        // is per agent, the count and insert are separate statements); a
        // future serializing fix must change this test deliberately.
        //
        // The interleaving is FORCED, not hoped for: `orphan` is the step
        // between the bound preflight and the ledger insert, so parking both
        // deletes there proves both preflights already read 1. A bare
        // `Promise.all` schedules the race by pool luck — CI once answered
        // [204, 409] because the second preflight happened to see the first
        // row. No timeout guard on purpose: if a future change serializes
        // the pair, the second delete never reaches `orphan` and this test
        // fails as a timeout instead of silently passing on a guess.
        const orphan = volumes.orphan.bind(volumes);
        const bothArrived = deferred();
        let arrived = 0;
        volumes.orphan = async (volumeName: string) => {
          arrived += 1;
          if (arrived === 2) {
            bothArrived.resolve();
          }
          await bothArrived.promise;
          await orphan(volumeName);
        };
        const results = await Promise.all(
          ids.map((id) =>
            withSession(
              app,
              OWNER,
            )({ method: 'DELETE', url: `/api/agents/${id}?deleteData=false` }),
          ),
        );
        expect(results.map((r) => r.statusCode)).toEqual([204, 204]);
        const ledger = await pool.query(
          "SELECT count(*)::int AS n FROM agent_kept_volumes WHERE owner_sub = 'owner-sub'",
        );
        expect(ledger.rows[0]?.n).toBe(3);
      },
      { maxKeptVolumesPerUser: 2, poolMax: 8 },
    );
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
