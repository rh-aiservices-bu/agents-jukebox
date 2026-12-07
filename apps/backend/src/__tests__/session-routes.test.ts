// #355 — the session API authorization matrix, the exactly-once message
// flow, validation, audit lines and the route-level stream refusals. The
// wire stream itself (backlog/live, caps, revocation, shutdown) is
// `session-stream.test.ts` over a real listener.
//
// Invariant 9 assertions live here too: the audit line names ids and the
// text's byte length, and no captured log line contains the sentinel text.
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import {
  type Agent,
  type AgentStatus,
  SESSION_MESSAGE_MAX_BYTES,
  type SessionEvent,
  type SessionEventDraft,
  type SessionFrame,
} from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import type { AgentVolumes } from '../agents/volumes.js';
import { createApp } from '../app.js';
import type { LifecycleState } from '../db/index.js';
import { buildLoggerOptions } from '../logging.js';
import { type ChannelRegistry, createSessionBus, type SessionBus } from '../sessions/index.js';
import {
  agentLifecycleStates,
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  GROUP_MEMBER,
  NO_AGENT_LIMIT,
  OWNER,
  SHARED_USER,
  STRANGER,
  seedAgentFixture,
} from './helpers/agents.js';
import {
  sessionHeaders,
  TEST_ADMIN,
  TEST_PUBLIC_URL,
  testAuthDeps,
  withSession,
} from './helpers/auth.js';
import { deferred } from './helpers/deferred.js';
import { createMemoryQuotasStore, type MemoryQuotasStore } from './helpers/quotas.js';
import { createMemorySessions, type MemorySessions } from './helpers/sessions.js';

interface CapturedLogs {
  stream: Writable;
  text: () => string;
  lines: () => Array<Record<string, unknown>>;
}

function captureLogger(): CapturedLogs {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return {
    stream,
    text: () => chunks.join(''),
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

function createFakeRegistry(): {
  registry: ChannelRegistry;
  live: Set<string>;
  blocked: Set<string>;
  sent: Array<{ agentId: string; frame: SessionFrame }>;
} {
  const live = new Set<string>();
  const blocked = new Set<string>();
  const sent: Array<{ agentId: string; frame: SessionFrame }> = [];
  return {
    live,
    blocked,
    sent,
    registry: {
      register() {
        return undefined;
      },
      remove() {
        return false;
      },
      isCurrent() {
        return false;
      },
      has(agentId) {
        return live.has(agentId);
      },
      canExecute(agentId) {
        return live.has(agentId) && !blocked.has(agentId);
      },
      setExecuteAllowed() {},
      connectedSince() {
        return undefined;
      },
      send(agentId, frame) {
        if (!live.has(agentId) || blocked.has(agentId)) return false;
        sent.push({ agentId, frame });
        return true;
      },
      sendAsync(agentId, frame) {
        if (!live.has(agentId) || blocked.has(agentId)) return Promise.resolve(false);
        sent.push({ agentId, frame });
        return Promise.resolve(true);
      },
      markReady() {
        return false;
      },
      takeQueued() {
        return false;
      },
      requestDrain() {
        return false;
      },
      markStopHeld() {},
    },
  };
}

interface RouteFixture {
  app: FastifyInstance;
  memory: MemorySessions;
  /** The fake `AgentRuntime` (call recording + late lifecycle injection). */
  runtime: ReturnType<typeof createFakeAgentRuntime>;
  live: Set<string>;
  /** #368 — agents whose channel must not execute yet (skills unconfirmed). */
  blocked: Set<string>;
  sent: Array<{ agentId: string; frame: SessionFrame }>;
  publishes: Array<{ sessionId: string; event: SessionEvent; beforeResponse: boolean }>;
  timing: { responseSeen: boolean };
  logs: CapturedLogs;
  agentA: Agent;
  agentB: Agent;
  agentC: Agent;
}

async function createRouteFixture(opts?: {
  statusOf?: AgentStatus;
  lifecycleStates?: Map<string, LifecycleState>;
  projectionThrows?: boolean;
  wakeTimeoutS?: number;
  quotas?: MemoryQuotasStore;
  /** #375 — the #180 heal's store (a fake that can answer exists:false or
   *  throw); defaults to the healthy fake. */
  volumes?: AgentVolumes;
  /** #375 — the wake intent's write outcome (false = the burst guard's
   *  no-op; the message must carry no `woke` marker). */
  wakeWrote?: boolean;
}): Promise<RouteFixture> {
  const store = createMemoryAgentStore();
  const { agentA, agentB } = await seedAgentFixture(store);
  const agentC = await store.createAgent({
    id: 'c0000000-0000-4000-8000-000000000003',
    name: 'agent-c',
    description: '',
    ownerSub: OWNER.sub,
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: 'agent-c0000000-0000-4000-8000-000000000003',
    sharedVolumeName: null,
  });
  let nowMs = Date.parse('2026-12-04T00:00:00.000Z');
  const runtime = createFakeAgentRuntime({
    statusOf: opts?.statusOf ?? 'running',
    ...(opts?.lifecycleStates === undefined ? {} : { lifecycleStates: opts.lifecycleStates }),
    ...(opts?.projectionThrows === undefined ? {} : { projectionThrows: opts.projectionThrows }),
    ...(opts?.wakeWrote === undefined ? {} : { wakeWrote: opts.wakeWrote }),
  });
  // #374 (fix r8) — the message accept's decision is the append's locked
  // projection; the double reads the fake runtime's (the production store
  // reads the same rows under the agents row lock).
  const memory = createMemorySessions({
    now: () => (nowMs += 1000),
    agentStatusOf: (agentId) => runtime.projectionOf(agentId),
  });
  const busImpl = createSessionBus();
  const timing = { responseSeen: false };
  const publishes: Array<{ sessionId: string; event: SessionEvent; beforeResponse: boolean }> = [];
  const bus: SessionBus = {
    publish(sessionId, event) {
      publishes.push({ sessionId, event, beforeResponse: !timing.responseSeen });
      busImpl.publish(sessionId, event);
    },
    subscribe: (sessionId, listener) => busImpl.subscribe(sessionId, listener),
  };
  const fake = createFakeRegistry();
  const logs = captureLogger();
  const app = await createApp({
    auth: await testAuthDeps(),
    agents: {
      store,
      volumes: opts?.volumes ?? createFakeAgentVolumes(),
      limits: NO_AGENT_LIMIT,
      runtime,
      ...(opts?.quotas === undefined ? {} : { quotas: opts.quotas }),
    },
    sessions: {
      ...memory,
      frameRate: 100,
      permissionTimeoutS: 300,
      sessionResumeSupported: async () => false,
      drainGuard: async (_agentId, run) => {
        await run();
        return 'ran' as const;
      },
      ...(opts?.wakeTimeoutS === undefined ? {} : { wakeTimeoutS: opts.wakeTimeoutS }),
      upsertSession: async () => undefined,
      clearSession: async () => undefined,
      bus,
      registry: fake.registry,
      streamLimits: { maxPerAgent: 3, maxPerUser: 8 },
    },
    logger: buildLoggerOptions('info', logs.stream),
  });
  // Marks the send stage so a test can prove the publish happened inside the
  // handler, before the 202 reached the caller.
  app.addHook('onSend', (_req, _reply, payload, done) => {
    timing.responseSeen = true;
    done(null, payload);
  });
  return {
    app,
    memory,
    runtime,
    live: fake.live,
    blocked: fake.blocked,
    sent: fake.sent,
    publishes,
    timing,
    logs,
    agentA,
    agentB,
    agentC,
  };
}

const sessionsUrl = (agentId: string): string => `/api/agents/${agentId}/sessions`;
const sessionUrl = (agentId: string, sessionId: string, suffix: string): string =>
  `/api/agents/${agentId}/sessions/${sessionId}${suffix}`;

function expectError(body: unknown, code: string): void {
  expect(body).toMatchObject({ error: { code } });
}

async function seedEvents(
  memory: MemorySessions,
  agentId: string,
  sessionId: string,
  texts: string[],
): Promise<void> {
  for (const text of texts) {
    await memory.api.appendEvent(
      {
        sessionId,
        hostEventId: `seed:${randomUUID()}`,
        type: 'message',
        at: new Date().toISOString(),
        payload: { role: 'agent', text, final: true },
      },
      {
        agentId,
        sessionId,
        kind: 'prompt',
        payload: { kind: 'prompt', sessionId, text },
        createdBy: OWNER.sub,
      },
    );
  }
}

async function seedSessionWithId(
  memory: MemorySessions,
  agentId: string,
  sessionId: string,
): Promise<void> {
  await memory.api.create(
    { id: sessionId, agentId, createdBy: OWNER.sub },
    {
      agentId,
      sessionId,
      kind: 'session_new',
      payload: { kind: 'session_new', sessionId },
      createdBy: OWNER.sub,
    },
  );
}

describe('#355 session API authorization', () => {
  it('GET /sessions: owner/shared/group 200, admin metadata-only, stranger 404, anonymous 401', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({
        method: 'POST',
        url: sessionsUrl(f.agentA.id),
        payload: { title: 'visible' },
      });
      expect(created.statusCode).toBe(201);

      for (const user of [OWNER, SHARED_USER, GROUP_MEMBER]) {
        const res = await withSession(
          f.app,
          user,
        )({
          method: 'GET',
          url: sessionsUrl(f.agentA.id),
        });
        expect(res.statusCode).toBe(200);
        expect((res.json() as { sessions: unknown[] }).sessions).toHaveLength(1);
      }

      const adminRes = await withSession(
        f.app,
        TEST_ADMIN,
      )({
        method: 'GET',
        url: sessionsUrl(f.agentA.id),
      });
      expect(adminRes.statusCode).toBe(200);
      const adminBody = adminRes.json() as { sessions: Array<Record<string, unknown>> };
      expect(adminBody.sessions).toHaveLength(1);
      // Metadata only: the contract's SessionSummary fields, no harness id.
      expect(Object.keys(adminBody.sessions[0] ?? {}).sort()).toEqual(
        [
          'agentId',
          'createdAt',
          'createdBy',
          'id',
          'lastEventAt',
          'lastSeq',
          'state',
          'title',
        ].sort(),
      );

      const stranger = await withSession(
        f.app,
        STRANGER,
      )({
        method: 'GET',
        url: sessionsUrl(f.agentA.id),
      });
      expect(stranger.statusCode).toBe(404);
      expectError(stranger.json(), 'agent_not_found');

      const anonymous = await f.app.inject({ method: 'GET', url: sessionsUrl(f.agentA.id) });
      expect(anonymous.statusCode).toBe(401);
      expectError(anonymous.json(), 'unauthenticated');
    } finally {
      await f.app.close();
    }
  });

  it("GET /sessions: a non-owner admin sees title '' (#362)", async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      const sentinel = 'adminsentinel';
      const message = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: sentinel },
      });
      expect(message.statusCode).toBe(202);
      expect(f.memory.rows.get(sessionId)?.title).toBe(sentinel);

      for (const user of [OWNER, SHARED_USER]) {
        const res = await withSession(
          f.app,
          user,
        )({ method: 'GET', url: sessionsUrl(f.agentA.id) });
        expect(res.statusCode).toBe(200);
        const body = res.json() as { sessions: Array<{ title: string }> };
        expect(body.sessions[0]?.title).toBe(sentinel);
      }

      const adminRes = await withSession(
        f.app,
        TEST_ADMIN,
      )({ method: 'GET', url: sessionsUrl(f.agentA.id) });
      expect(adminRes.statusCode).toBe(200);
      const adminBody = adminRes.json() as { sessions: Array<Record<string, unknown>> };
      // The prompt-derived title is content-derived metadata: the admin key
      // set is unchanged, but the value is blanked at the list boundary.
      expect(adminBody.sessions[0]?.title).toBe('');
      expect(Object.keys(adminBody.sessions[0] ?? {}).sort()).toEqual(
        [
          'agentId',
          'createdAt',
          'createdBy',
          'id',
          'lastEventAt',
          'lastSeq',
          'state',
          'title',
        ].sort(),
      );
      expect(adminRes.body).not.toContain(sentinel);
    } finally {
      await f.app.close();
    }
  });

  it('POST /sessions: owner/shared/group 201, admin 403, stranger 404, anonymous 401, one session_new row', async () => {
    const f = await createRouteFixture();
    try {
      for (const user of [OWNER, SHARED_USER, GROUP_MEMBER]) {
        const res = await withSession(
          f.app,
          user,
        )({
          method: 'POST',
          url: sessionsUrl(f.agentA.id),
        });
        expect(res.statusCode).toBe(201);
        const body = res.json() as Record<string, unknown>;
        expect(body).toMatchObject({ agentId: f.agentA.id, state: 'active', lastSeq: 0 });
        expect(body.title).toBe('');
      }
      expect(f.memory.outbox).toHaveLength(3);
      for (const row of f.memory.outbox) {
        expect(row.kind).toBe('session_new');
        expect(row.payload).toEqual({ kind: 'session_new', sessionId: row.sessionId });
        expect(row.agentId).toBe(f.agentA.id);
      }

      const adminRes = await withSession(
        f.app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: sessionsUrl(f.agentA.id),
      });
      expect(adminRes.statusCode).toBe(403);
      expectError(adminRes.json(), 'admin_metadata_only');

      const stranger = await withSession(
        f.app,
        STRANGER,
      )({
        method: 'POST',
        url: sessionsUrl(f.agentA.id),
      });
      expect(stranger.statusCode).toBe(404);
      expectError(stranger.json(), 'agent_not_found');

      const anonymous = await f.app.inject({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      expect(anonymous.statusCode).toBe(401);
    } finally {
      await f.app.close();
    }
  });

  it('create body: title accepted, invalid titles 400, extra keys ignored, absent body accepted', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const titled = await owner({
        method: 'POST',
        url: sessionsUrl(f.agentA.id),
        payload: { title: 'x' },
      });
      expect(titled.statusCode).toBe(201);
      expect((titled.json() as { title: string }).title).toBe('x');

      const badType = await owner({
        method: 'POST',
        url: sessionsUrl(f.agentA.id),
        payload: { title: 1 },
      });
      expect(badType.statusCode).toBe(400);
      expectError(badType.json(), 'invalid_body');

      const tooLong = await owner({
        method: 'POST',
        url: sessionsUrl(f.agentA.id),
        payload: { title: 'x'.repeat(201) },
      });
      expect(tooLong.statusCode).toBe(400);
      expectError(tooLong.json(), 'invalid_body');

      const extra = await owner({
        method: 'POST',
        url: sessionsUrl(f.agentA.id),
        payload: { title: 'ok', ignored: true },
      });
      expect(extra.statusCode).toBe(201);

      const absent = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      expect(absent.statusCode).toBe(201);
      expect((absent.json() as { title: string }).title).toBe('');
    } finally {
      await f.app.close();
    }
  });

  it('emits exactly one session.create audit line with ids only', async () => {
    const f = await createRouteFixture();
    try {
      const res = await withSession(
        f.app,
        OWNER,
      )({
        method: 'POST',
        url: sessionsUrl(f.agentA.id),
        payload: { title: 'audited' },
      });
      expect(res.statusCode).toBe(201);
      const sessionId = (res.json() as { id: string }).id;
      const audits = f.logs
        .lines()
        .filter((line) => line.msg === 'audit' && line.event === 'session.create');
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ audit: true, agentId: f.agentA.id, sessionId });
      expect(JSON.stringify(audits[0])).not.toContain('audited');
    } finally {
      await f.app.close();
    }
  });

  it('GET …/events: after/limit window, nextSeq echo, admin 403, stranger 404, invalid params 400', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      await seedEvents(f.memory, f.agentA.id, sessionId, ['one', 'two', 'three']);

      const window = await owner({
        method: 'GET',
        url: `${sessionUrl(f.agentA.id, sessionId, '/events')}?after=1`,
      });
      expect(window.statusCode).toBe(200);
      const windowBody = window.json() as { events: Array<{ seq: number }>; nextSeq: number };
      expect(windowBody.events.map((event) => event.seq)).toEqual([2, 3]);
      expect(windowBody.nextSeq).toBe(3);

      const limited = await owner({
        method: 'GET',
        url: `${sessionUrl(f.agentA.id, sessionId, '/events')}?limit=2`,
      });
      expect(limited.statusCode).toBe(200);
      const limitedBody = limited.json() as { events: Array<{ seq: number }>; nextSeq: number };
      expect(limitedBody.events.map((event) => event.seq)).toEqual([1, 2]);
      expect(limitedBody.nextSeq).toBe(2);

      const empty = await owner({
        method: 'GET',
        url: `${sessionUrl(f.agentA.id, sessionId, '/events')}?after=3`,
      });
      expect(empty.statusCode).toBe(200);
      expect(empty.json()).toEqual({ events: [], nextSeq: 3 });

      const shared = await withSession(
        f.app,
        SHARED_USER,
      )({
        method: 'GET',
        url: sessionUrl(f.agentA.id, sessionId, '/events'),
      });
      expect(shared.statusCode).toBe(200);

      const admin = await withSession(
        f.app,
        TEST_ADMIN,
      )({
        method: 'GET',
        url: sessionUrl(f.agentA.id, sessionId, '/events'),
      });
      expect(admin.statusCode).toBe(403);
      expectError(admin.json(), 'admin_metadata_only');

      // The admin gate runs BEFORE the session lookup: an unknown or foreign
      // id still answers 403, never 404 (no session-id enumeration).
      const foreign = (await owner({ method: 'POST', url: sessionsUrl(f.agentB.id) })).json() as {
        id: string;
      };
      for (const sid of [randomUUID(), foreign.id]) {
        const probed = await withSession(
          f.app,
          TEST_ADMIN,
        )({
          method: 'GET',
          url: sessionUrl(f.agentA.id, sid, '/events'),
        });
        expect(probed.statusCode).toBe(403);
        expectError(probed.json(), 'admin_metadata_only');
      }

      const stranger = await withSession(
        f.app,
        STRANGER,
      )({
        method: 'GET',
        url: sessionUrl(f.agentA.id, sessionId, '/events'),
      });
      expect(stranger.statusCode).toBe(404);
      expectError(stranger.json(), 'agent_not_found');

      const badAfter = await owner({
        method: 'GET',
        url: `${sessionUrl(f.agentA.id, sessionId, '/events')}?after=abc`,
      });
      expect(badAfter.statusCode).toBe(400);
      expectError(badAfter.json(), 'invalid_after');

      const badLimit = await owner({
        method: 'GET',
        url: `${sessionUrl(f.agentA.id, sessionId, '/events')}?limit=0`,
      });
      expect(badLimit.statusCode).toBe(400);
      expectError(badLimit.json(), 'invalid_limit');
    } finally {
      await f.app.close();
    }
  });

  it('GET …/stream refusals: admin 403, stranger 404, anonymous 401, unknown/malformed/foreign 404 with one body', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      const foreign = await owner({ method: 'POST', url: sessionsUrl(f.agentC.id) });
      const foreignId = (foreign.json() as { id: string }).id;

      const admin = await withSession(
        f.app,
        TEST_ADMIN,
      )({
        method: 'GET',
        url: sessionUrl(f.agentA.id, sessionId, '/stream'),
      });
      expect(admin.statusCode).toBe(403);
      expectError(admin.json(), 'admin_metadata_only');

      // The admin gate runs BEFORE the session lookup: an unknown or foreign
      // id still answers 403, never 404 (no session-id enumeration).
      for (const sid of [randomUUID(), foreignId]) {
        const probed = await withSession(
          f.app,
          TEST_ADMIN,
        )({
          method: 'GET',
          url: sessionUrl(f.agentA.id, sid, '/stream'),
        });
        expect(probed.statusCode).toBe(403);
        expectError(probed.json(), 'admin_metadata_only');
      }

      const stranger = await withSession(
        f.app,
        STRANGER,
      )({
        method: 'GET',
        url: sessionUrl(f.agentA.id, sessionId, '/stream'),
      });
      expect(stranger.statusCode).toBe(404);
      expectError(stranger.json(), 'agent_not_found');

      const anonymous = await f.app.inject({
        method: 'GET',
        url: sessionUrl(f.agentA.id, sessionId, '/stream'),
      });
      expect(anonymous.statusCode).toBe(401);

      const bodies = [];
      for (const sid of [randomUUID(), 'not-a-uuid', foreignId]) {
        const res = await owner({
          method: 'GET',
          url: sessionUrl(f.agentA.id, sid, '/stream'),
        });
        expect(res.statusCode).toBe(404);
        expectError(res.json(), 'session_not_found');
        bodies.push(res.body);
      }
      expect(new Set(bodies).size).toBe(1);
    } finally {
      await f.app.close();
    }
  });

  it('POST …/messages, channel up: stored event, flushed prompt, delivery on ack, bus before 202, audit without text', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      f.live.add(f.agentA.id);
      f.timing.responseSeen = false;
      const sentinel = 'sentinel-message-text-never-logged';
      const res = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: sentinel },
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ sessionId, seq: 1, agentStatus: 'running' });

      const events = f.memory.eventsBySession.get(sessionId) ?? [];
      expect(events).toHaveLength(1);
      const event = events[0];
      expect(event?.type).toBe('message');
      expect(event?.hostEventId).toMatch(/^console:[0-9a-f-]{36}$/);
      expect(event?.payload).toMatchObject({
        role: 'user',
        text: sentinel,
        final: true,
        author: { sub: OWNER.sub, name: 'owner' },
      });

      const prompts = f.memory.outbox.filter((row) => row.kind === 'prompt');
      expect(prompts).toHaveLength(1);
      const prompt = prompts[0];
      expect(prompt?.payload).toEqual({ kind: 'prompt', sessionId, text: sentinel });

      expect(f.sent).toHaveLength(1);
      const frame = f.sent[0]?.frame;
      expect(frame).toMatchObject({
        type: 'command',
        id: prompt?.id,
        command: { kind: 'prompt', sessionId, text: sentinel },
      });

      // Delivered only on the host's ack, and at most once.
      expect(prompt?.deliveredAt).toBeNull();
      expect(f.memory.markDelivered(f.agentA.id, prompt?.id ?? '')).toBe(true);
      expect(f.memory.markDelivered(f.agentA.id, prompt?.id ?? '')).toBe(false);

      // On the bus inside the handler, before the 202 reached the caller.
      const published = f.publishes.filter((entry) => entry.event.sessionId === sessionId);
      expect(published).toHaveLength(1);
      expect(published[0]?.beforeResponse).toBe(true);

      const audits = f.logs
        .lines()
        .filter((line) => line.msg === 'audit' && line.event === 'session.message');
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        agentId: f.agentA.id,
        sessionId,
        textBytes: Buffer.byteLength(sentinel, 'utf8'),
      });
      // #375 — a message to a running agent commits no lifecycle intent.
      expect(audits[0]?.woke).toBeUndefined();
      expect(f.logs.text()).not.toContain(sentinel);
    } finally {
      await f.app.close();
    }
  });

  it('the first user message titles an untitled session once', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      const sentinel = 'titlesentinel';
      const first = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: `  ${sentinel}\n\n  world  ` },
      });
      expect(first.statusCode).toBe(202);
      // Whitespace collapses to one line.
      expect(f.memory.rows.get(sessionId)?.title).toBe(`${sentinel} world`);

      // A second message never re-titles.
      await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: 'second message' },
      });
      expect(f.memory.rows.get(sessionId)?.title).toBe(`${sentinel} world`);

      // A whitespace-only first message yields no title.
      const blank = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const blankId = (blank.json() as { id: string }).id;
      await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, blankId, '/messages'),
        payload: { text: '   \n\t  ' },
      });
      expect(f.memory.rows.get(blankId)?.title).toBe('');

      // A title supplied at creation is never overwritten.
      const titled = await owner({
        method: 'POST',
        url: sessionsUrl(f.agentA.id),
        payload: { title: 'Keep' },
      });
      const titledId = (titled.json() as { id: string }).id;
      await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, titledId, '/messages'),
        payload: { text: 'new title candidate' },
      });
      expect(f.memory.rows.get(titledId)?.title).toBe('Keep');

      // 200 code points, never a split surrogate pair (the emoji survives).
      const long = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const longId = (long.json() as { id: string }).id;
      await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, longId, '/messages'),
        payload: { text: `${'a'.repeat(199)}😀${'b'.repeat(100)}` },
      });
      const longTitle = f.memory.rows.get(longId)?.title ?? '';
      expect(Array.from(longTitle)).toHaveLength(200);
      expect(longTitle.endsWith('😀')).toBe(true);
      expect(longTitle).not.toContain('\uFFFD');

      // Invariant 9: neither the message text nor a title (the derived one
      // included) reaches a log or audit line.
      const logged = f.logs.text();
      expect(logged).not.toContain(sentinel);
      expect(logged).not.toContain(`${sentinel} world`);
      expect(logged).not.toContain('new title candidate');
    } finally {
      await f.app.close();
    }
  });

  it('POST …/messages, channel up but skills unconfirmed: queued, delivered only once executable', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;

      // The channel is live but its offering skills are not confirmed yet:
      // the service must queue, never send the prompt.
      f.live.add(f.agentA.id);
      f.blocked.add(f.agentA.id);
      const res = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: 'before confirmation' },
      });
      expect(res.statusCode).toBe(202);
      expect(
        f.sent.filter(
          (entry) => (entry.frame as { command?: { kind?: string } }).command?.kind === 'prompt',
        ),
      ).toHaveLength(0);
      const prompt = f.memory.outbox.find((row) => row.kind === 'prompt');
      expect(prompt?.deliveredAt).toBeNull();

      // The confirmation marks the socket executable; the same prompt is now
      // what the channel's post-confirmation flush delivers.
      f.blocked.delete(f.agentA.id);
      const pending = f.memory.listUndelivered(f.agentA.id).filter((row) => row.kind === 'prompt');
      expect(pending.map((row) => row.id)).toContain(prompt?.id);
    } finally {
      await f.app.close();
    }
  });

  it('POST …/messages, channel down: queued, replayed once on reconnect, a duplicate never inserts twice', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;

      const res = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: 'queued' },
      });
      expect(res.statusCode).toBe(202);
      expect(f.sent).toHaveLength(0);
      const prompt = f.memory.outbox.find((row) => row.kind === 'prompt');
      expect(prompt?.deliveredAt).toBeNull();

      // The reconnect flush (#353 `hello`) reads the undelivered list,
      // sends it, and the host's ack flips delivered_at.
      f.live.add(f.agentA.id);
      const pending = f.memory.listUndelivered(f.agentA.id);
      // Both the queued prompt and the still-unacked `session_new` replay.
      expect(pending.map((row) => row.id)).toContain(prompt?.id);
      expect(pending.length).toBeGreaterThanOrEqual(1);
      for (const row of pending) {
        f.sent.push({
          agentId: f.agentA.id,
          frame: { type: 'command', id: row.id, command: row.payload },
        });
        expect(f.memory.markDelivered(row.agentId, row.id)).toBe(true);
      }
      expect(f.memory.markDelivered(f.agentA.id, prompt?.id ?? '')).toBe(false);
      expect(f.memory.listUndelivered(f.agentA.id)).toEqual([]);

      // A replayed append with the same hostEventId is a duplicate: no second
      // event and no second prompt row.
      const stored = (f.memory.eventsBySession.get(sessionId) ?? [])[0];
      expect(stored).toBeDefined();
      if (stored !== undefined) {
        const { seq: _seq, ...draft } = stored as SessionEvent & SessionEventDraft;
        const replay = await f.memory.api.appendEvent(draft, {
          agentId: f.agentA.id,
          sessionId,
          kind: 'prompt',
          payload: { kind: 'prompt', sessionId, text: 'queued' },
          createdBy: OWNER.sub,
        });
        expect(replay).toEqual({ seq: 1, duplicate: true });
      }
      expect(f.memory.eventsBySession.get(sessionId)).toHaveLength(1);
      expect(f.memory.outbox.filter((row) => row.kind === 'prompt')).toHaveLength(1);
    } finally {
      await f.app.close();
    }
  });

  it('two sessions on one agent: each prompt carries its own harnessSessionId and events stay separate', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const first = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const second = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const firstId = (first.json() as { id: string }).id;
      const secondId = (second.json() as { id: string }).id;
      const firstRow = f.memory.rows.get(firstId);
      const secondRow = f.memory.rows.get(secondId);
      if (firstRow !== undefined) firstRow.harnessSessionId = 'harness-first';
      if (secondRow !== undefined) secondRow.harnessSessionId = 'harness-second';
      f.live.add(f.agentA.id);

      expect(
        (
          await owner({
            method: 'POST',
            url: sessionUrl(f.agentA.id, firstId, '/messages'),
            payload: { text: 'first-message' },
          })
        ).statusCode,
      ).toBe(202);
      expect(
        (
          await owner({
            method: 'POST',
            url: sessionUrl(f.agentA.id, secondId, '/messages'),
            payload: { text: 'second-message' },
          })
        ).statusCode,
      ).toBe(202);

      const prompts = f.memory.outbox.filter((row) => row.kind === 'prompt');
      const firstPrompt = prompts.find((row) => row.sessionId === firstId);
      const secondPrompt = prompts.find((row) => row.sessionId === secondId);
      expect(firstPrompt?.payload).toMatchObject({ harnessSessionId: 'harness-first' });
      expect(secondPrompt?.payload).toMatchObject({ harnessSessionId: 'harness-second' });

      const secondEvents = await owner({
        method: 'GET',
        url: sessionUrl(f.agentA.id, secondId, '/events'),
      });
      const body = secondEvents.json() as { events: Array<{ sessionId: string; seq: number }> };
      expect(body.events).toHaveLength(1);
      expect(body.events[0]).toMatchObject({ sessionId: secondId, seq: 1 });
    } finally {
      await f.app.close();
    }
  });

  it('a stopped agent wakes: 202 starting, event + undelivered prompt, one wake, one audit (#375)', async () => {
    const f = await createRouteFixture({ statusOf: 'off', wakeTimeoutS: 60 });
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      f.timing.responseSeen = false;
      const res = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: 'wake-on-message' },
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({
        sessionId,
        seq: 1,
        agentStatus: 'starting',
        wakeTimeoutMs: 60_000,
      });
      expect(f.memory.eventsBySession.get(sessionId)).toHaveLength(1);
      const prompts = f.memory.outbox.filter((row) => row.kind === 'prompt');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.deliveredAt).toBeNull();
      expect(f.sent).toHaveLength(0); // no live channel
      const wakes = f.runtime.calls.filter((call) => call.op === 'requestWake');
      expect(wakes).toHaveLength(1);
      expect(f.runtime.calls.some((call) => call.op === 'requestStart')).toBe(false);
      const published = f.publishes.filter((entry) => entry.sessionId === sessionId);
      expect(published).toHaveLength(1);
      expect(published[0]?.beforeResponse).toBe(true);
      const audits = f.logs
        .lines()
        .filter((line) => line.msg === 'audit' && line.event === 'session.message');
      expect(audits).toHaveLength(1);
      // #375 — the wake rides the one message line: the marker, the sender
      // as actor (the gate's binding), and no second lifecycle event.
      expect(audits[0]).toMatchObject({
        agentId: f.agentA.id,
        sessionId,
        textBytes: Buffer.byteLength('wake-on-message', 'utf8'),
        woke: true,
        actor: OWNER.sub,
        actorName: OWNER.username,
      });
      expect(
        f.logs.lines().filter((line) => line.msg === 'audit' && line.event === 'agent.start'),
      ).toHaveLength(0);
    } finally {
      await f.app.close();
    }
  });

  it('a wake no-op (another message won the intent) adds no marker (#375)', async () => {
    const f = await createRouteFixture({ statusOf: 'off', wakeWrote: false });
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      const res = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: 'lost the race' },
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ sessionId, seq: 1, agentStatus: 'starting' });
      // The message took the wake path, but its locked transaction wrote
      // nothing: ADR-015's marker means this message committed the intent.
      expect(f.runtime.calls.filter((call) => call.op === 'requestWake')).toHaveLength(1);
      const audits = f.logs
        .lines()
        .filter((line) => line.msg === 'audit' && line.event === 'session.message');
      expect(audits).toHaveLength(1);
      expect(audits[0]?.woke).toBeUndefined();
    } finally {
      await f.app.close();
    }
  });

  it('a wake heals a missing agent PVC before the intent (#375/#180)', async () => {
    const volumes = createFakeAgentVolumes({ missingAgentPvc: true });
    const f = await createRouteFixture({ statusOf: 'off', volumes });
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      const res = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: 'heal me' },
      });
      expect(res.statusCode).toBe(202);
      expect(volumes.provisionCalls).toEqual([
        { agentId: f.agentA.id, volumeName: f.agentA.volumeName },
      ]);
      expect(f.runtime.calls.filter((call) => call.op === 'requestWake')).toHaveLength(1);
      const audits = f.logs
        .lines()
        .filter((line) => line.msg === 'audit' && line.event === 'session.message');
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ woke: true });
    } finally {
      await f.app.close();
    }
  });

  it('a failed PVC heal does not wake: 202 starting, no intent, no marker (#375/#180)', async () => {
    const volumes = createFakeAgentVolumes({ failGetPvc: true });
    const f = await createRouteFixture({ statusOf: 'off', volumes });
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      const res = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: 'no storage' },
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ sessionId, seq: 1, agentStatus: 'starting' });
      expect(f.runtime.calls.some((call) => call.op === 'requestWake')).toBe(false);
      const prompts = f.memory.outbox.filter((row) => row.kind === 'prompt');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.deliveredAt).toBeNull();
      const audits = f.logs
        .lines()
        .filter((line) => line.msg === 'audit' && line.event === 'session.message');
      expect(audits).toHaveLength(1);
      expect(audits[0]?.woke).toBeUndefined();
    } finally {
      await f.app.close();
    }
  });

  it('a starting agent accepts without a second wake (#375)', async () => {
    const f = await createRouteFixture({ statusOf: 'off' });
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      f.runtime.setLifecycleStates(agentLifecycleStates([{ agent: f.agentA, status: 'starting' }]));
      const res = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: 'still starting' },
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({
        sessionId,
        seq: 1,
        agentStatus: 'starting',
        wakeTimeoutMs: 300_000,
      });
      expect(f.runtime.calls.some((call) => call.op === 'requestWake')).toBe(false);
      expect(f.runtime.calls.some((call) => call.op === 'lifecycleStates')).toBe(false);
      // #375 — no wake call means no transition to claim: no marker.
      const audits = f.logs
        .lines()
        .filter((line) => line.msg === 'audit' && line.event === 'session.message');
      expect(audits).toHaveLength(1);
      expect(audits[0]?.woke).toBeUndefined();
    } finally {
      await f.app.close();
    }
  });

  it('over the running cap: 409 keeps the message undelivered, writes no wake, audits (#375)', async () => {
    const quotas = createMemoryQuotasStore({ maxRunningAgentsPerUser: 1 });
    const f = await createRouteFixture({ lifecycleStates: new Map(), quotas });
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      // agentA is off; agentB (a different owner) does not count. A second
      // OWNER agent is running and occupies the one slot.
      f.runtime.setLifecycleStates(
        agentLifecycleStates([
          { agent: f.agentA, status: 'off' },
          { agent: f.agentC, status: 'running' },
        ]),
      );
      f.live.add(f.agentA.id);
      f.timing.responseSeen = false;
      const res = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: 'capped message' },
      });
      expect(res.statusCode).toBe(409);
      expectError(res.json(), 'running_limit_reached');
      // #375 fix — the refusal carries the deploy-time wait so the client's
      // Retry (a start) is bounded even when the gateway never answers.
      expect(res.json()).toMatchObject({ wakeTimeoutMs: 300_000 });
      // The message is kept: event + prompt row, delivered_at NULL.
      expect(f.memory.eventsBySession.get(sessionId)).toHaveLength(1);
      const prompts = f.memory.outbox.filter((row) => row.kind === 'prompt');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.deliveredAt).toBeNull();
      // Refused, never flushed even though the channel is live.
      expect(f.sent).toHaveLength(0);
      expect(f.runtime.calls.some((call) => call.op === 'requestWake')).toBe(false);
      const published = f.publishes.filter((entry) => entry.sessionId === sessionId);
      expect(published).toHaveLength(1);
      expect(published[0]?.beforeResponse).toBe(true);
      const audits = f.logs
        .lines()
        .filter((line) => line.msg === 'audit' && line.event === 'session.message');
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        agentId: f.agentA.id,
        sessionId,
        textBytes: Buffer.byteLength('capped message', 'utf8'),
      });
      // #375 — the refusal wrote no wake: the line carries no marker.
      expect(audits[0]?.woke).toBeUndefined();
    } finally {
      await f.app.close();
    }
  });

  it('a burst across one transition wakes once and keeps three prompts in order (#375)', async () => {
    const f = await createRouteFixture({ statusOf: 'off' });
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      const first = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: 'one' },
      });
      expect(first.statusCode).toBe(202);
      // The wake's intent landed; the durable projection reports starting.
      f.runtime.setLifecycleStates(agentLifecycleStates([{ agent: f.agentA, status: 'starting' }]));
      for (const text of ['two', 'three']) {
        expect(
          (
            await owner({
              method: 'POST',
              url: sessionUrl(f.agentA.id, sessionId, '/messages'),
              payload: { text },
            })
          ).statusCode,
        ).toBe(202);
      }
      expect(f.runtime.calls.filter((call) => call.op === 'requestWake')).toHaveLength(1);
      const events = f.memory.eventsBySession.get(sessionId) ?? [];
      expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
      const prompts = f.memory.outbox.filter((row) => row.kind === 'prompt');
      expect(prompts.map((row) => (row.payload.kind === 'prompt' ? row.payload.text : ''))).toEqual(
        ['one', 'two', 'three'],
      );
      // #375 — exactly the message that committed the intent carries the
      // marker; the burst's followers found it current.
      const audits = f.logs
        .lines()
        .filter((line) => line.msg === 'audit' && line.event === 'session.message');
      expect(audits.map((line) => line.woke)).toEqual([true, undefined, undefined]);
    } finally {
      await f.app.close();
    }
  });

  it('message rate limit: 30 accepted, the 31st is 429 and writes nothing (#375)', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      for (let i = 0; i < 30; i += 1) {
        expect(
          (
            await owner({
              method: 'POST',
              url: sessionUrl(f.agentA.id, sessionId, '/messages'),
              payload: { text: `m${i}` },
            })
          ).statusCode,
        ).toBe(202);
      }
      const limited = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: 'refused' },
      });
      expect(limited.statusCode).toBe(429);
      expectError(limited.json(), 'rate_limited');
      expect(f.memory.eventsBySession.get(sessionId)).toHaveLength(30);
      expect(f.memory.outbox.filter((row) => row.kind === 'prompt')).toHaveLength(30);
    } finally {
      await f.app.close();
    }
  });

  it('a projection read failure is 500 internal and writes nothing (#375)', async () => {
    const f = await createRouteFixture({ projectionThrows: true });
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      const res = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: 'never' },
      });
      expect(res.statusCode).toBe(500);
      expectError(res.json(), 'internal');
      expect(f.memory.eventsBySession.get(sessionId)).toEqual([]);
      expect(f.memory.outbox.filter((row) => row.kind === 'prompt')).toHaveLength(0);
    } finally {
      await f.app.close();
    }
  });

  it('cancel on a stopped agent stays 409 agent_not_running and writes nothing (#375)', async () => {
    const f = await createRouteFixture({ statusOf: 'off' });
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      const res = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/cancel'),
      });
      expect(res.statusCode).toBe(409);
      expectError(res.json(), 'agent_not_running');
      expect(f.memory.outbox.filter((row) => row.kind === 'cancel')).toHaveLength(0);
    } finally {
      await f.app.close();
    }
  });

  it('an ended session refuses message/cancel with session_ended but keeps history readable', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      await seedEvents(f.memory, f.agentA.id, sessionId, ['history']);
      const row = f.memory.rows.get(sessionId);
      if (row !== undefined) row.state = 'ended';

      const message = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: 'late' },
      });
      expect(message.statusCode).toBe(409);
      expectError(message.json(), 'session_ended');

      const cancel = await owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/cancel'),
      });
      expect(cancel.statusCode).toBe(409);
      expectError(cancel.json(), 'session_ended');

      const events = await owner({
        method: 'GET',
        url: sessionUrl(f.agentA.id, sessionId, '/events'),
      });
      expect(events.statusCode).toBe(200);
      expect((events.json() as { events: unknown[] }).events).toHaveLength(1);
    } finally {
      await f.app.close();
    }
  });

  it('a session that ends between the read and the append answers session_ended and stores nothing (#362 review)', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      // JSON boundary of the inject response; the route returns `{ id }`.
      const { id: sessionId } = created.json() as { id: string };
      const release = deferred<void>();
      f.memory.deferNextAppend(release.promise);
      const pending = owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: 'raced' },
      });
      // The pre-check already passed: the append is parked at its gate, the
      // point where the SQL bump re-checks `state` under the row lock.
      await f.memory.appendStarted;
      const row = f.memory.rows.get(sessionId);
      if (row !== undefined) row.state = 'ended';
      release.resolve();

      const res = await pending;
      expect(res.statusCode).toBe(409);
      expectError(res.json(), 'session_ended');
      // No event, no prompt command (only the create's session_new row), no
      // seq consumed, nothing published.
      expect(f.memory.eventsBySession.get(sessionId)).toEqual([]);
      expect(f.memory.outbox.filter((row) => row.kind === 'prompt')).toEqual([]);
      expect(f.memory.rows.get(sessionId)?.nextSeq).toBe(1);
      expect(f.publishes).toEqual([]);
    } finally {
      await f.app.close();
    }
  });

  it('a message racing the owner delete answers 404 session_not_found, not 500 (#362 review)', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const shared = withSession(f.app, SHARED_USER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const { id: sessionId } = created.json() as { id: string };
      const release = deferred<void>();
      f.memory.deferNextAppend(release.promise);
      const pending = shared({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/messages'),
        payload: { text: 'raced' },
      });
      // The shared user's pre-check passed; the append is parked at its gate
      // while the owner deletes the row.
      await f.memory.appendStarted;
      const deleted = await owner({
        method: 'DELETE',
        url: sessionUrl(f.agentA.id, sessionId, ''),
      });
      expect(deleted.statusCode).toBe(204);
      release.resolve();

      const res = await pending;
      expect(res.statusCode).toBe(404);
      expectError(res.json(), 'session_not_found');
      // The append matched no row: no event, no prompt command, nothing
      // published.
      expect(f.memory.eventsBySession.get(sessionId)).toBeUndefined();
      expect(f.memory.outbox.filter((row) => row.kind === 'prompt')).toEqual([]);
      expect(f.publishes).toEqual([]);
    } finally {
      await f.app.close();
    }
  });

  it('a cancel racing expiry answers 409 session_ended and queues nothing (#362 acceptance fix)', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const { id: sessionId } = created.json() as { id: string };
      const release = deferred<void>();
      f.memory.deferNextOutbox(release.promise);
      const pending = owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/cancel'),
      });
      // The route's read and status check already passed; the guarded write
      // is parked at the point where the SQL re-checks the row under its lock.
      await f.memory.outboxStarted;
      const row = f.memory.rows.get(sessionId);
      if (row !== undefined) {
        row.state = 'ended';
        row.contentDeletedAt = new Date().toISOString();
      }
      release.resolve();

      const res = await pending;
      expect(res.statusCode).toBe(409);
      expectError(res.json(), 'session_ended');
      // No queued command survives the expiry and no audit line is written
      // for the refused cancel.
      expect(f.memory.outbox.filter((row) => row.kind === 'cancel')).toEqual([]);
      expect(
        f.logs.lines().filter((line) => line.msg === 'audit' && line.event === 'session.cancel'),
      ).toEqual([]);
    } finally {
      await f.app.close();
    }
  });

  it('a cancel racing the owner delete answers 404 session_not_found, not 500 (#362 acceptance fix)', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const { id: sessionId } = created.json() as { id: string };
      const release = deferred<void>();
      f.memory.deferNextOutbox(release.promise);
      const pending = owner({
        method: 'POST',
        url: sessionUrl(f.agentA.id, sessionId, '/cancel'),
      });
      await f.memory.outboxStarted;
      // The owner's DELETE commits while the cancel is parked: the guarded
      // insert finds no row instead of failing the outbox FK with a 500.
      await expect(f.memory.api.remove(f.agentA.id, sessionId)).resolves.toBe(true);
      release.resolve();

      const res = await pending;
      expect(res.statusCode).toBe(404);
      expectError(res.json(), 'session_not_found');
      expect(f.memory.outbox.filter((row) => row.kind === 'cancel')).toEqual([]);
    } finally {
      await f.app.close();
    }
  });

  it('message validation: empty/non-string/missing/oversized 400, the exact bound passes', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      const url = sessionUrl(f.agentA.id, sessionId, '/messages');

      for (const payload of [{ text: '' }, { text: 1 }, {}]) {
        const res = await owner({ method: 'POST', url, payload });
        expect(res.statusCode).toBe(400);
        expectError(res.json(), 'invalid_message');
      }
      const oversized = await owner({
        method: 'POST',
        url,
        payload: { text: 'a'.repeat(SESSION_MESSAGE_MAX_BYTES + 1) },
      });
      expect(oversized.statusCode).toBe(400);
      expectError(oversized.json(), 'invalid_message');

      const exact = await owner({
        method: 'POST',
        url,
        payload: { text: 'a'.repeat(SESSION_MESSAGE_MAX_BYTES) },
      });
      expect(exact.statusCode).toBe(202);
    } finally {
      await f.app.close();
    }
  });

  it('cancel: 202 with one cancel row and one audit line; over 30/min answers 429 rate_limited', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      const url = sessionUrl(f.agentA.id, sessionId, '/cancel');

      const first = await owner({ method: 'POST', url });
      expect(first.statusCode).toBe(202);
      expect(first.json()).toEqual({ sessionId });
      const cancels = f.memory.outbox.filter((row) => row.kind === 'cancel');
      expect(cancels).toHaveLength(1);
      expect(cancels[0]?.payload).toEqual({ kind: 'cancel', sessionId });
      const audits = f.logs
        .lines()
        .filter((line) => line.msg === 'audit' && line.event === 'session.cancel');
      expect(audits).toHaveLength(1);

      // 30/min: 29 more pass, the 31st is refused through the shared handler.
      for (let i = 0; i < 29; i += 1) {
        expect((await owner({ method: 'POST', url })).statusCode).toBe(202);
      }
      const limited = await owner({ method: 'POST', url });
      expect(limited.statusCode).toBe(429);
      expectError(limited.json(), 'rate_limited');
      expect(limited.headers['retry-after']).toBeDefined();
    } finally {
      await f.app.close();
    }
  });

  it('create rate limit: 10/min then 429 rate_limited', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      for (let i = 0; i < 10; i += 1) {
        expect((await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) })).statusCode).toBe(
          201,
        );
      }
      const limited = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      expect(limited.statusCode).toBe(429);
      expectError(limited.json(), 'rate_limited');
      expect(limited.headers['retry-after']).toBeDefined();
    } finally {
      await f.app.close();
    }
  });

  it('origin: a wrong Origin is 403 origin_mismatch; same-origin and Sec-Fetch-Site pass', async () => {
    const f = await createRouteFixture();
    try {
      const { cookie } = sessionHeaders(f.app, OWNER);
      const evil = await f.app.inject({
        method: 'POST',
        url: sessionsUrl(f.agentA.id),
        headers: { cookie, origin: 'https://evil.test' },
        payload: {},
      });
      expect(evil.statusCode).toBe(403);
      expectError(evil.json(), 'origin_mismatch');

      const matching = await f.app.inject({
        method: 'POST',
        url: sessionsUrl(f.agentA.id),
        headers: { cookie, origin: TEST_PUBLIC_URL },
        payload: {},
      });
      expect(matching.statusCode).toBe(201);

      const fetchMeta = await f.app.inject({
        method: 'POST',
        url: sessionsUrl(f.agentA.id),
        headers: { cookie, 'sec-fetch-site': 'same-origin' },
        payload: {},
      });
      expect(fetchMeta.statusCode).toBe(201);
    } finally {
      await f.app.close();
    }
  });

  it('404 uniformity: unknown/foreign/malformed sessions share one body; stranger and unknown-agent share another', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      const foreign = await owner({ method: 'POST', url: sessionsUrl(f.agentC.id) });
      const foreignId = (foreign.json() as { id: string }).id;

      const bodies = new Set<string>();
      for (const sid of [randomUUID(), foreignId, 'not-a-uuid']) {
        const res = await owner({
          method: 'POST',
          url: sessionUrl(f.agentA.id, sid, '/messages'),
          payload: { text: 'x' },
        });
        expect(res.statusCode).toBe(404);
        expectError(res.json(), 'session_not_found');
        bodies.add(res.body);
      }
      expect(bodies.size).toBe(1);

      const strangerProbe = await withSession(
        f.app,
        STRANGER,
      )({
        method: 'GET',
        url: sessionsUrl(f.agentA.id),
      });
      const unknownAgent = await owner({
        method: 'GET',
        url: sessionsUrl(randomUUID()),
      });
      expect(strangerProbe.statusCode).toBe(404);
      expect(unknownAgent.statusCode).toBe(404);
      expectError(strangerProbe.json(), 'agent_not_found');
      expect(strangerProbe.body).toBe(unknownAgent.body);

      const malformedSessionOk = await owner({
        method: 'GET',
        url: sessionUrl(f.agentA.id, sessionId, '/events'),
      });
      expect(malformedSessionOk.statusCode).toBe(200);
    } finally {
      await f.app.close();
    }
  });

  it('DELETE /sessions/:sid: owner 204 and the row/cascade disappear', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      await seedEvents(f.memory, f.agentA.id, sessionId, ['history']);
      f.memory.permissions.insert({
        sessionId,
        agentId: f.agentA.id,
        requestId: 'req-delete',
        options: ['deny'],
        timeoutS: 300,
      });

      f.live.add(f.agentA.id);
      const res = await owner({
        method: 'DELETE',
        url: sessionUrl(f.agentA.id, sessionId, ''),
      });
      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
      // The host is told the session is terminal so it drops the journal.
      expect(f.sent).toEqual([
        {
          agentId: f.agentA.id,
          frame: { type: 'revoked', sessionId, reason: 'session_deleted' },
        },
      ]);
      expect(f.memory.rows.has(sessionId)).toBe(false);
      expect(f.memory.eventsBySession.has(sessionId)).toBe(false);
      expect(f.memory.outbox.filter((row) => row.sessionId === sessionId)).toEqual([]);
      expect(
        [...f.memory.permissions.rows.keys()].filter((key) => key.startsWith(`${sessionId}:`)),
      ).toEqual([]);

      const list = await owner({ method: 'GET', url: sessionsUrl(f.agentA.id) });
      expect((list.json() as { sessions: unknown[] }).sessions).toEqual([]);
    } finally {
      await f.app.close();
    }
  });

  it('DELETE owner matrix: shared 403 agent_owner_required, admin 403 admin_metadata_only, stranger 404 agent_not_found, anonymous 401', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      const url = sessionUrl(f.agentA.id, sessionId, '');
      f.live.add(f.agentA.id);

      for (const user of [SHARED_USER, GROUP_MEMBER]) {
        const res = await withSession(f.app, user)({ method: 'DELETE', url });
        expect(res.statusCode).toBe(403);
        expectError(res.json(), 'agent_owner_required');
      }
      const admin = await withSession(f.app, TEST_ADMIN)({ method: 'DELETE', url });
      expect(admin.statusCode).toBe(403);
      expectError(admin.json(), 'admin_metadata_only');

      const stranger = await withSession(f.app, STRANGER)({ method: 'DELETE', url });
      expect(stranger.statusCode).toBe(404);
      expectError(stranger.json(), 'agent_not_found');

      const anonymous = await f.app.inject({ method: 'DELETE', url });
      expect(anonymous.statusCode).toBe(401);
      expectError(anonymous.json(), 'unauthenticated');

      // Every refusal keeps the row and audits nothing, and the host is not
      // told to revoke a session that still exists.
      expect(f.memory.rows.has(sessionId)).toBe(true);
      expect(f.sent).toEqual([]);
      expect(
        f.logs.lines().filter((line) => line.msg === 'audit' && line.event === 'session.delete'),
      ).toEqual([]);
    } finally {
      await f.app.close();
    }
  });

  it('DELETE session id errors: malformed, unknown, another agent’s, second delete → 404 session_not_found; the gate runs first', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      const foreign = await owner({ method: 'POST', url: sessionsUrl(f.agentC.id) });
      const foreignId = (foreign.json() as { id: string }).id;

      const bodies = new Set<string>();
      for (const sid of [randomUUID(), 'not-a-uuid', foreignId]) {
        const res = await owner({ method: 'DELETE', url: sessionUrl(f.agentA.id, sid, '') });
        expect(res.statusCode).toBe(404);
        expectError(res.json(), 'session_not_found');
        bodies.add(res.body);
      }
      // One body for every unknown/foreign/malformed id, and the foreign
      // agent's session was never touched.
      expect(bodies.size).toBe(1);
      expect(f.memory.rows.has(foreignId)).toBe(true);

      // The gate runs before the session lookup: a non-owner admin probing
      // any sid still gets 403, never 404.
      const adminProbe = await withSession(
        f.app,
        TEST_ADMIN,
      )({ method: 'DELETE', url: sessionUrl(f.agentA.id, randomUUID(), '') });
      expect(adminProbe.statusCode).toBe(403);
      expectError(adminProbe.json(), 'admin_metadata_only');

      expect(
        (await owner({ method: 'DELETE', url: sessionUrl(f.agentA.id, sessionId, '') })).statusCode,
      ).toBe(204);
      const second = await owner({
        method: 'DELETE',
        url: sessionUrl(f.agentA.id, sessionId, ''),
      });
      expect(second.statusCode).toBe(404);
      expectError(second.json(), 'session_not_found');
    } finally {
      await f.app.close();
    }
  });

  it('DELETE a content-deleted session → 204 (the owner delete is unconditional)', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const created = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const sessionId = (created.json() as { id: string }).id;
      const row = f.memory.rows.get(sessionId);
      if (row !== undefined) {
        row.state = 'ended';
        row.contentDeletedAt = new Date().toISOString();
        row.title = '';
      }

      const res = await owner({ method: 'DELETE', url: sessionUrl(f.agentA.id, sessionId, '') });
      expect(res.statusCode).toBe(204);
      expect(f.memory.rows.has(sessionId)).toBe(false);
    } finally {
      await f.app.close();
    }
  });

  it('DELETE emits exactly one session.delete audit line with ids only', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const sentinel = 'deletesentinel';
      const created = await owner({
        method: 'POST',
        url: sessionsUrl(f.agentA.id),
        payload: { title: sentinel },
      });
      const sessionId = (created.json() as { id: string }).id;
      await seedEvents(f.memory, f.agentA.id, sessionId, ['deletesentinel-message']);

      const res = await owner({ method: 'DELETE', url: sessionUrl(f.agentA.id, sessionId, '') });
      expect(res.statusCode).toBe(204);

      const audits = f.logs
        .lines()
        .filter((line) => line.msg === 'audit' && line.event === 'session.delete');
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ audit: true, agentId: f.agentA.id, sessionId });
      expect(JSON.stringify(audits[0])).not.toContain(sentinel);
    } finally {
      await f.app.close();
    }
  });

  it('a message POST with an upper-case id spelling stores and publishes under the canonical id (#362 acceptance fix)', async () => {
    const f = await createRouteFixture();
    try {
      const sessionId = 'ab12cd34-0000-4000-8000-00000000abcd';
      const upper = sessionId.toUpperCase();
      expect(upper).not.toBe(sessionId);
      await seedSessionWithId(f.memory, f.agentA.id, sessionId);

      const res = await withSession(
        f.app,
        OWNER,
      )({
        method: 'POST',
        url: sessionUrl(f.agentA.id, upper, '/messages'),
        payload: { text: 'canonical message' },
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ sessionId, seq: 1, agentStatus: 'running' });
      // The event, the store row and the bus key all use the stored spelling,
      // so a stream opened on the canonical id receives the message.
      expect(f.publishes).toHaveLength(1);
      expect(f.publishes[0]).toMatchObject({ sessionId });
      expect(f.publishes[0]?.event).toMatchObject({ sessionId, seq: 1 });
      const stored = await f.memory.api.listEvents(sessionId);
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ sessionId, seq: 1 });
      expect(f.memory.outbox.some((row) => row.sessionId === upper)).toBe(false);
    } finally {
      await f.app.close();
    }
  });

  it('DELETE an upper-case id spelling revokes and audits the canonical id (#362 acceptance fix)', async () => {
    const f = await createRouteFixture();
    try {
      const sessionId = 'ab12cd34-0000-4000-8000-00000000abcd';
      const upper = sessionId.toUpperCase();
      expect(upper).not.toBe(sessionId);
      await seedSessionWithId(f.memory, f.agentA.id, sessionId);

      f.live.add(f.agentA.id);
      const res = await withSession(
        f.app,
        OWNER,
      )({
        method: 'DELETE',
        url: sessionUrl(f.agentA.id, upper, ''),
      });
      expect(res.statusCode).toBe(204);
      // The host's per-session revocation and the audit line carry the
      // stored spelling, never the caller's raw path segment.
      expect(f.sent).toEqual([
        {
          agentId: f.agentA.id,
          frame: { type: 'revoked', sessionId, reason: 'session_deleted' },
        },
      ]);
      expect(f.memory.rows.has(sessionId)).toBe(false);
      const audits = f.logs
        .lines()
        .filter((line) => line.msg === 'audit' && line.event === 'session.delete');
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ audit: true, agentId: f.agentA.id, sessionId });
    } finally {
      await f.app.close();
    }
  });

  it('create flushes session_new only when a channel is live and never marks it delivered', async () => {
    const f = await createRouteFixture();
    try {
      const owner = withSession(f.app, OWNER);
      const queued = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      expect(queued.statusCode).toBe(201);
      expect(f.sent).toHaveLength(0);
      const queuedId = (queued.json() as { id: string }).id;
      const queuedRow = f.memory.outbox.find((row) => row.sessionId === queuedId);
      expect(queuedRow?.deliveredAt).toBeNull();

      f.live.add(f.agentA.id);
      const flushed = await owner({ method: 'POST', url: sessionsUrl(f.agentA.id) });
      const flushedId = (flushed.json() as { id: string }).id;
      expect(f.sent).toHaveLength(1);
      const frame = f.sent[0]?.frame;
      expect(frame).toMatchObject({
        type: 'command',
        command: { kind: 'session_new', sessionId: flushedId },
      });
      const flushedRow = f.memory.outbox.find((row) => row.sessionId === flushedId);
      expect(flushedRow?.deliveredAt).toBeNull();
    } finally {
      await f.app.close();
    }
  });
});
