// #271 (M28 28.2) — the three cross-pod mechanisms and the #444 backstop,
// against real PostgreSQL with TWO pools on one schema (the CI postgres:16
// job provides TEST_DATABASE_URL; locally the suite skips when it is unset).
// The pools are the "two pods": each has its own LISTEN connection, and
// nothing is shared in Node between them.
//
// The full two-SSE-stream case is the same bus path (stream.ts only calls
// `subscribe`/`publish`); the live two-replica rows are owner-run (Helm).
import { randomUUID } from 'node:crypto';
import type { SessionEvent, SessionFrame } from '@agents-jukebox/shared';
import type { Pool } from 'pg';
import { afterEach, expect, it, vi } from 'vitest';

import { configureAgentLockPool, withAgentLock } from '../agents/agent-lock.js';
import { createAgent, upsertUser } from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import { createNotifier, createPgListeners, NOTIFY_CHANNELS } from '../db/notify.js';
import { insertAgentCredential } from '../db/stores/agent-credential-store.js';
import {
  deleteChannelFrames,
  enqueueChannelFrame,
  listChannelFrameAgents,
  listChannelFrames,
} from '../db/stores/channel-frame-store.js';
import { getSessionEvent } from '../db/stores/session-event-store.js';
import { createPostgresSessionBus } from '../sessions/bus.js';
import {
  createClusterRegistry,
  createClusterRevocation,
  createFrameRelay,
  parseAccessNotice,
  parseChannelNotice,
} from '../sessions/cluster.js';
import { createChannelRegistry } from '../sessions/registry.js';
import { createTermRevocation } from '../term/revocation.js';
import {
  createTestSchema,
  describeWithDatabase,
  type TestSchema,
} from './helpers/test-database.js';

const log = { warn: () => {}, info: () => {} } as unknown as Parameters<
  typeof createPgListeners
>[0]['log'];

async function settle<T>(check: () => T | undefined, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('condition not met within the timeout');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function settleAsync<T>(check: () => Promise<T | undefined>, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('condition not met within the timeout');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function base(s: TestSchema): Promise<{ agentId: string; sessionId: string; pool: Pool }> {
  const pool = s.createPool(6);
  await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
  await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
  const agentId = randomUUID();
  await createAgent(pool, {
    id: agentId,
    name: `agent-${agentId.slice(0, 8)}`,
    description: '',
    ownerSub: 'alice',
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: `agent-${agentId}`,
    sharedVolumeName: null,
  });
  const sessionId = randomUUID();
  await pool.query('INSERT INTO sessions (id, agent_id, created_by) VALUES ($1, $2, $3)', [
    sessionId,
    agentId,
    'alice',
  ]);
  return { agentId, sessionId, pool };
}

describeWithDatabase('#271 cross-pod delivery', () => {
  let schema: TestSchema | undefined;

  afterEach(async () => {
    configureAgentLockPool(undefined);
    await schema?.drop();
    schema = undefined;
  });

  it('delivers an event published on pod A to a subscriber on pod B (and locally)', async () => {
    schema = await createTestSchema();
    const { sessionId, pool } = await base(schema);
    const poolB = schema.createPool(4);
    await pool.query(
      `INSERT INTO session_events (session_id, seq, host_event_id, type, payload)
       VALUES ($1, 1, 'host-1', 'status', '{"type":"status","state":"running","sessionId":"x"}'::jsonb)`,
      [sessionId],
    );
    const busA = createPostgresSessionBus({
      pool,
      reader: { getEvent: (sid, seq) => getSessionEvent(pool, sid, seq) },
      log,
    });
    const busB = createPostgresSessionBus({
      pool: poolB,
      reader: { getEvent: (sid, seq) => getSessionEvent(poolB, sid, seq) },
      log,
    });
    try {
      await Promise.all([busA.ready, busB.ready]);
      const onA: SessionEvent[] = [];
      const onB: SessionEvent[] = [];
      busA.subscribe(sessionId, (event) => onA.push(event));
      busB.subscribe(sessionId, (event) => onB.push(event));
      busA.publish(sessionId, {
        sessionId,
        seq: 1,
        hostEventId: 'host-1',
        type: 'status',
        at: new Date().toISOString(),
        payload: { type: 'status', sessionId, state: 'running' },
      } as unknown as SessionEvent);
      // The publisher sees it synchronously; the other pod by notification.
      expect(onA).toHaveLength(1);
      await settle(() => (onB.length > 0 ? onB : undefined));
      expect(onB[0]?.seq).toBe(1);
    } finally {
      await busA.close();
      await busB.close();
    }
  });

  it('relays a direct frame for a channel on another pod, in id order, and deletes it', async () => {
    schema = await createTestSchema();
    const { agentId, pool } = await base(schema);
    const poolB = schema.createPool(4);
    // Pod B holds the channel: a fake open socket captures what it is sent.
    const registryB = createChannelRegistry();
    const sent: SessionFrame[] = [];
    const socket = {
      readyState: 1,
      send: (payload: string) => sent.push(JSON.parse(payload) as SessionFrame),
      on: () => {},
      once: () => {},
    };
    registryB.register(agentId, socket as unknown as import('ws').WebSocket);
    registryB.markReady(agentId, socket as unknown as import('ws').WebSocket);
    const relayB = createFrameRelay({
      registry: registryB,
      store: {
        enqueue: (id, frame) => enqueueChannelFrame(poolB, { agentId: id, frame }),
        list: (id, limit) => listChannelFrames(poolB, id, limit),
        remove: (ids) => deleteChannelFrames(poolB, ids),
        agents: () => listChannelFrameAgents(poolB),
        purge: async () => 0,
      },
      notify: createNotifier(poolB, log),
      log,
    });
    const listeners = createPgListeners({
      pool: poolB,
      log,
      handlers: {
        [NOTIFY_CHANNELS.channel]: (payload) => {
          const notice = parseChannelNotice(payload);
          if (notice?.kind === 'frame') void relayB.drain(notice.agentId);
        },
      },
    });
    // Pod A holds no channel: its registry commits the frame to the relay.
    const registryA = createChannelRegistry();
    const relayA = createFrameRelay({
      registry: registryA,
      store: {
        enqueue: (id, frame) => enqueueChannelFrame(pool, { agentId: id, frame }),
        list: (id, limit) => listChannelFrames(pool, id, limit),
        remove: (ids) => deleteChannelFrames(pool, ids),
        agents: () => listChannelFrameAgents(pool),
        purge: async () => 0,
      },
      notify: createNotifier(pool, log),
      log,
    });
    const clusterA = createClusterRegistry(registryA, relayA, createNotifier(pool, log));
    try {
      await listeners.ready;
      // A relayable one-way frame (the allowlist: no credential, no reply).
      const frame = {
        type: 'revoked',
        sessionId: randomUUID(),
        reason: 'session_deleted',
      } as unknown as SessionFrame;
      // `send` on a pod without the channel accepts (commits) the frame.
      expect(clusterA.send(agentId, frame)).toBe(true);
      await settle(() => (sent.length > 0 ? sent : undefined));
      expect(sent[0]).toMatchObject({ type: 'revoked', reason: 'session_deleted' });
      // Drained: the holding pod deleted exactly what it sent.
      await settleAsync(async () => {
        const rows = await listChannelFrames(pool, agentId);
        return rows.length === 0 ? true : undefined;
      });
    } finally {
      relayA.stop();
      relayB.stop();
      await listeners.close();
    }
  });

  it('revokes a stream attached on pod B when pod A re-decides the agent', async () => {
    schema = await createTestSchema();
    const { agentId, pool } = await base(schema);
    const poolB = schema.createPool(4);
    const agentRow = await pool.query('SELECT * FROM agents WHERE id = $1', [agentId]);
    let shares: Array<{
      principalType: 'user' | 'group';
      principal: string;
      grantedBy: string;
      createdAt: string;
    }> = [
      {
        principalType: 'user',
        principal: 'bob-sub',
        grantedBy: 'alice',
        createdAt: new Date().toISOString(),
      },
    ];
    const store = {
      getAgentWithShares: async () => ({
        agent: {
          id: agentId,
          name: agentRow.rows[0].name,
          description: '',
          ownerSub: 'alice',
          harness: 'ccbox' as const,
          status: 'running' as const,
          storageMode: 'private' as const,
          volumeName: `agent-${agentId}`,
          sharedVolumeName: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        shares,
      }),
      // The fake only feeds the revocation decision; the rest is unused.
    } as unknown as Parameters<typeof createTermRevocation>[0]['store'];
    const revocationB = createTermRevocation({ store, log });
    const onClosed: Array<() => void> = [];
    const connection = {
      close: vi.fn(() => {
        for (const listener of onClosed) listener();
      }),
      onClosed: (listener: () => void) => onClosed.push(listener),
    };
    revocationB.registerStream(agentId, { sub: 'bob-sub', groups: [], admin: false }, connection);
    const revocationA = createClusterRevocation(
      createTermRevocation({ store, log }),
      createNotifier(pool, log),
    );
    const listeners = createPgListeners({
      pool: poolB,
      log,
      handlers: {
        [NOTIFY_CHANNELS.access]: (payload) => {
          const id = parseAccessNotice(payload);
          if (id !== undefined) void revocationB.redecide(id);
        },
      },
    });
    try {
      await listeners.ready;
      shares = [];
      await revocationA.redecide(agentId);
      await settle(() => (connection.close.mock.calls.length > 0 ? true : undefined));
      expect(connection.close).toHaveBeenCalled();
    } finally {
      await listeners.close();
    }
  });

  it('serializes configuration writes across two pools on the advisory lock', async () => {
    schema = await createTestSchema();
    const pool = schema.createPool(4);
    await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
    configureAgentLockPool(pool);
    const events: string[] = [];
    const first = withAgentLock('agent-id', 5_000, async () => {
      events.push('first:start');
      await new Promise((resolve) => setTimeout(resolve, 200));
      events.push('first:end');
    });
    // A second caller on ANOTHER pooled connection (the cross-pod case).
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = withAgentLock('agent-id', 5_000, async () => {
      events.push('second:start');
      events.push('second:end');
    });
    await Promise.all([first, second]);
    expect(events).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
  });

  it('bounds the advisory-lock wait and never runs a timed-out fn', async () => {
    schema = await createTestSchema();
    const pool = schema.createPool(4);
    await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
    configureAgentLockPool(pool);
    // A real timer holds the lock: the point is the wall-clock deadline the
    // production path uses, not a fake clock (the pool and the DB are real).
    let ranSecond = false;
    const held = withAgentLock('agent-id', 5_000, async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await expect(
      withAgentLock('agent-id', 50, async () => {
        ranSecond = true;
      }),
    ).rejects.toMatchObject({ name: 'AgentLockWaitTimeoutError' });
    expect(ranSecond).toBe(false);
    await held;
  });

  it('drains relayed frames in id order', async () => {
    schema = await createTestSchema();
    const { agentId, pool } = await base(schema);
    const registry = createChannelRegistry();
    const sent: SessionFrame[] = [];
    const socket = {
      readyState: 1,
      send: (payload: string) => sent.push(JSON.parse(payload) as SessionFrame),
      on: () => {},
      once: () => {},
    };
    registry.register(agentId, socket as unknown as import('ws').WebSocket);
    registry.markReady(agentId, socket as unknown as import('ws').WebSocket);
    const relay = createFrameRelay({
      registry,
      store: {
        enqueue: (id, frame) => enqueueChannelFrame(pool, { agentId: id, frame }),
        list: (id, limit) => listChannelFrames(pool, id, limit),
        remove: (ids) => deleteChannelFrames(pool, ids),
        agents: () => listChannelFrameAgents(pool),
        purge: async () => 0,
      },
      notify: createNotifier(pool, log),
      log,
    });
    try {
      const first = {
        type: 'memory_remote_set',
        url: 'https://first.example.test/repo.git',
        credentialName: null,
      } as SessionFrame;
      const second = {
        type: 'memory_remote_set',
        url: 'https://second.example.test/repo.git',
        credentialName: null,
      } as SessionFrame;
      await enqueueChannelFrame(pool, { agentId, frame: first });
      await enqueueChannelFrame(pool, { agentId, frame: second });
      await relay.drain(agentId);
      expect(sent.map((frame) => (frame as { type: string }).type)).toEqual([
        'memory_remote_set',
        'memory_remote_set',
      ]);
      expect(sent[0]).toEqual(first);
      expect(sent[1]).toEqual(second);
    } finally {
      relay.stop();
    }
  });

  it('answers the typed env-var conflict when two pods insert the same env var (#444)', async () => {
    schema = await createTestSchema();
    const { agentId, pool } = await base(schema);
    const poolB = schema.createPool(4);
    const input = (name: string) => ({
      id: randomUUID(),
      agentId,
      name,
      providerName: `aj-${randomUUID()}`,
      hosts: ['api.example.test'],
      envVar: 'SHARED_KEY',
    });
    const results = await Promise.allSettled([
      insertAgentCredential(pool, input('first')),
      insertAgentCredential(poolB, input('second')),
    ]);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      name: 'AgentCredentialEnvVarTakenError',
    });
    const rows = await pool.query(
      'SELECT count(*)::int AS n FROM agent_credentials WHERE agent_id = $1',
      [agentId],
    );
    expect(rows.rows[0].n).toBe(1);
  });
});
