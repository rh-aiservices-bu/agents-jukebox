// #271 (M28 28.2) — the spec's two-application-instance validation, against
// real PostgreSQL (the CI postgres:16 job; locally the suite skips without
// TEST_DATABASE_URL). Two `createApp` instances share one schema and one
// database, each with its own pool and its own LISTEN connection:
//
// - a prompt accepted by instance B is committed to the outbox there and
//   announced; instance A, which holds the agent's channel, receives the
//   notice and delivers the command (the drain walk is the channel's, pinned
//   by session-channel tests; here the registered callback is its send/ack
//   shape);
// - an event stored through instance A reaches an SSE stream opened on
//   instance B (the cross-pod bus).
import { randomUUID } from 'node:crypto';
import { get, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Agent, SessionFrame } from '@agents-jukebox/shared';
import { agentSessionStreamPath } from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { afterEach, expect, it } from 'vitest';
import { bindAgentStore } from '../agents/index.js';
import { createApp } from '../app.js';
import type { SessionClaims } from '../auth/session.js';
import { bindAgentRuntimeStore, createAgent, upsertUser } from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { listUndeliveredOutbox, markOutboxDelivered } from '../db/stores/session-outbox-store.js';
import type { CrossPodWire } from '../sessions/index.js';
import {
  bindSessionApiStores,
  bindSessionDrainGuard,
  bindSessionPermissionStore,
  bindSessionStores,
  type ChannelRegistry,
} from '../sessions/index.js';
import { createChannelRegistry } from '../sessions/registry.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  NO_AGENT_LIMIT,
} from './helpers/agents.js';
import { sessionHeaders, testAuthDeps } from './helpers/auth.js';
import {
  createTestSchema,
  describeWithDatabase,
  type TestSchema,
} from './helpers/test-database.js';

const OWNER: SessionClaims = { sub: 'owner-sub', username: 'owner', groups: [] };

async function buildPod(
  pool: Pool,
  registry: ChannelRegistry,
  wire: CrossPodWire = {},
): Promise<FastifyInstance> {
  return createApp({
    auth: await testAuthDeps(),
    agents: {
      store: bindAgentStore(pool),
      volumes: createFakeAgentVolumes(),
      limits: NO_AGENT_LIMIT,
      runtime: createFakeAgentRuntime({ statusOf: 'running' }),
    },
    sessions: {
      ...bindSessionStores(pool),
      api: bindSessionApiStores(pool),
      permissions: bindSessionPermissionStore(pool),
      frameRate: 100,
      permissionTimeoutS: 300,
      upsertSession: async () => undefined,
      clearSession: async () => undefined,
      sessionResumeSupported: async () => false,
      drainGuard: bindSessionDrainGuard(pool),
      registry,
      crossPod: { pool, wire },
    },
  });
}

async function seed(pool: Pool): Promise<{ agent: Agent; sessionId: string }> {
  await upsertUser(pool, { sub: OWNER.sub, username: OWNER.username, groups: [] });
  const agentId = randomUUID();
  const agent = await createAgent(pool, {
    id: agentId,
    name: `agent-${agentId.slice(0, 8)}`,
    description: '',
    ownerSub: OWNER.sub,
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: `agent-${agentId}`,
    sharedVolumeName: null,
  });
  // The agent is running: a message accept then flushes the command instead
  // of taking the wake path (this test proves the cross-pod drain announce).
  const runtime = bindAgentRuntimeStore(pool);
  await runtime.setDesiredState(agentId, 'running', { type: 'user', sub: OWNER.sub });
  await pool.query(
    `UPDATE agent_runtime SET observed_state = 'running', applied_generation = 1,
            attempts = 2, next_attempt_at = now()
      WHERE agent_id = $1`,
    [agentId],
  );
  const sessionId = randomUUID();
  await pool.query('INSERT INTO sessions (id, agent_id, created_by) VALUES ($1, $2, $3)', [
    sessionId,
    agentId,
    OWNER.sub,
  ]);
  return { agent, sessionId };
}

async function settle<T>(check: () => T | undefined, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('condition not met within the timeout');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A minimal SSE reader: collects `id:` lines from one open response. */
function openSse(
  app: FastifyInstance,
  url: string,
  cookie: string,
): Promise<{ ids: number[]; close: () => void }> {
  const { port } = app.server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = get(
      { port, host: '127.0.0.1', path: url, headers: { cookie, origin: 'https://console.test' } },
      (res: IncomingMessage) => {
        if (res.statusCode !== 200) {
          reject(new Error(`stream answered ${res.statusCode}`));
          return;
        }
        const ids: number[] = [];
        let buffered = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffered += chunk;
          let at = buffered.indexOf('\n\n');
          while (at >= 0) {
            const block = buffered.slice(0, at);
            buffered = buffered.slice(at + 2);
            const id = /^id: (\d+)$/m.exec(block);
            if (id !== null) ids.push(Number(id[1]));
            at = buffered.indexOf('\n\n');
          }
        });
        resolve({ ids, close: () => req.destroy() });
      },
    );
    req.on('error', reject);
  });
}

describeWithDatabase('#271 two application instances', () => {
  let schema: TestSchema | undefined;

  afterEach(async () => {
    await schema?.drop();
    schema = undefined;
  });

  it('delivers a prompt posted on B through A, which holds the channel', {
    timeout: 30_000,
  }, async () => {
    schema = await createTestSchema();
    const poolA = schema.createPool(6);
    const poolB = schema.createPool(6);
    await runMigrations(poolA, { dir: MIGRATIONS_DIR, log: () => {} });
    const { agent, sessionId } = await seed(poolA);

    // Pod A holds the channel: a fake open socket plus the channel's walk
    // shape (read the outbox, send the command, ack it).
    const registryA = createChannelRegistry();
    const sent: SessionFrame[] = [];
    const socket = {
      readyState: 1,
      send: (payload: string, cb?: (err?: Error | null) => void) => {
        sent.push(JSON.parse(payload) as SessionFrame);
        cb?.(null);
      },
      on: () => {},
      once: () => {},
    };
    // The registry fires the walk detached. Keep its promise and a stop flag
    // so the test can finish the walk before the pools close: a late tick
    // after `schema.drop()` ended the pool is an unhandled rejection that
    // fails the whole suite (seen on the 0.10.0 release run, 2026-12-09).
    let walking: Promise<void> | undefined;
    let stopped = false;
    const walk = async (): Promise<void> => {
      for (;;) {
        if (stopped) return;
        const rows = await listUndeliveredOutbox(poolA, agent.id, sessionId, 10);
        if (stopped || rows.length === 0) return;
        let sentAny = false;
        for (const row of rows) {
          if (registryA.send(agent.id, { type: 'command', id: row.id, command: row.payload })) {
            await markOutboxDelivered(poolA, row.id, agent.id);
            sentAny = true;
          }
        }
        if (!sentAny) return;
      }
    };
    registryA.register(agent.id, socket as unknown as import('ws').WebSocket, () => {
      walking = walk().catch(() => undefined);
    });
    registryA.markReady(agent.id, socket as unknown as import('ws').WebSocket);

    const wireA: CrossPodWire = {};
    const appA = await buildPod(poolA, registryA, wireA);
    const appB = await buildPod(poolB, createChannelRegistry());
    try {
      // Both pods subscribed before the notice is published (production
      // repairs a racily lost notice with the 30 s outbox poll).
      await wireA.listenersReady;

      const asOwnerB = sessionHeaders(appB, OWNER);
      const res = await appB.inject({
        method: 'POST',
        url: `/api/agents/${agent.id}/sessions/${sessionId}/messages`,
        headers: { cookie: asOwnerB.cookie, origin: asOwnerB.origin },
        payload: { text: 'hello from pod B' },
      });
      expect(res.statusCode).toBe(202);
      // B has no channel: its flush announces `drain:<agentId>`; A's listener
      // runs the walk and the fake socket receives the prompt command.
      // The channel's real walk lives in channel.ts (its send/ack shape is
      // registered above); the cross-pod announce is what this proves.
      const command = await settle(() =>
        sent.find((frame) => frame.type === 'command' && frame.command.kind === 'prompt'),
      );
      expect(command).toMatchObject({
        type: 'command',
        command: expect.objectContaining({ kind: 'prompt', text: 'hello from pod B' }),
      });
    } finally {
      stopped = true;
      await appA.close();
      await appB.close();
      await walking;
    }
  });

  it('an event stored through A reaches a stream opened on B', { timeout: 30_000 }, async () => {
    schema = await createTestSchema();
    const poolA = schema.createPool(6);
    const poolB = schema.createPool(6);
    await runMigrations(poolA, { dir: MIGRATIONS_DIR, log: () => {} });
    const { agent, sessionId } = await seed(poolA);
    const wireB: CrossPodWire = {};
    const appA = await buildPod(poolA, createChannelRegistry());
    const appB = await buildPod(poolB, createChannelRegistry(), wireB);
    await appA.listen({ port: 0, host: '127.0.0.1' });
    await appB.listen({ port: 0, host: '127.0.0.1' });
    try {
      // The stream's pod must be subscribed before the event is published.
      await wireB.listenersReady;

      const asOwnerB = sessionHeaders(appB, OWNER);
      const sse = await openSse(appB, agentSessionStreamPath(agent.id, sessionId), asOwnerB.cookie);
      await settle(() => (sse.ids.length === 0 ? true : undefined), 500).catch(() => undefined);
      const asOwnerA = sessionHeaders(appA, OWNER);
      const res = await appA.inject({
        method: 'POST',
        url: `/api/agents/${agent.id}/sessions/${sessionId}/messages`,
        headers: { cookie: asOwnerA.cookie, origin: asOwnerA.origin },
        payload: { text: 'cross-pod event' },
      });
      expect(res.statusCode).toBe(202);
      const seq = (res.json() as { seq: number }).seq;
      await settle(() => (sse.ids.includes(seq) ? true : undefined));
      expect(sse.ids).toContain(seq);
      sse.close();
    } finally {
      await appA.close();
      await appB.close();
    }
  });
});
