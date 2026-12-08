// #355 — the session SSE stream over a real listener: backlog-then-live with
// subscribe-before-backlog ordering, resume by header/query, headers and
// no-compression, heartbeats, per-agent/per-user caps (admins exempt from the
// per-user bound only), revocation mid-stream, shutdown, client disconnect,
// the wire authorization matrix and the no-content-in-logs rule.
//
// The routes' refusals are also unit-tested in `session-routes.test.ts`; here
// every assertion is on bytes a real HTTP client received.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { get, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';

import {
  type Agent,
  agentSessionStreamPath,
  type SessionEvent,
  type SessionEventDraft,
} from '@agents-jukebox/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import { createApp } from '../app.js';
import type { SessionClaims } from '../auth/session.js';
import { buildLoggerOptions } from '../logging.js';
import {
  type ChannelRegistry,
  createSessionBus,
  createSessionStreams,
  type SessionBus,
  type SessionStreamLimits,
} from '../sessions/index.js';
import {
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
import { sessionHeaders, TEST_ADMIN, testAuthDeps, withSession } from './helpers/auth.js';
import { deferred } from './helpers/deferred.js';
import {
  channelStubs,
  createMemorySessions,
  type MemorySessions,
  permissionsStub,
} from './helpers/sessions.js';

interface CapturedLogs {
  stream: Writable;
  text: () => string;
}

function captureLogger(): CapturedLogs {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return { stream, text: () => chunks.join('') };
}

function createFakeRegistry(): { registry: ChannelRegistry; live: Set<string> } {
  const live = new Set<string>();
  return {
    live,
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
        return live.has(agentId);
      },
      setExecuteAllowed() {},
      connectedSince() {
        return undefined;
      },
      sendAsync() {
        return Promise.resolve(false);
      },
      send() {
        return false;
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

interface StreamFixture {
  app: FastifyInstance;
  memory: MemorySessions;
  bus: SessionBus;
  live: Set<string>;
  logs: CapturedLogs;
  agentA: Agent;
  agentC: Agent;
  agentD: Agent;
  base: string;
  cookieFor: (user: SessionClaims) => Record<string, string>;
  close: () => Promise<void>;
}

async function createStreamFixture(opts?: {
  streamLimits?: SessionStreamLimits;
  heartbeatMs?: number;
}): Promise<StreamFixture> {
  const store = createMemoryAgentStore();
  const { agentA } = await seedAgentFixture(store);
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
  // An administrator-owned agent proves the per-user exemption (the owner
  // projection wins over `admin`).
  const agentD = await store.createAgent({
    id: 'd0000000-0000-4000-8000-000000000004',
    name: 'agent-d',
    description: '',
    ownerSub: TEST_ADMIN.sub,
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: 'agent-d0000000-0000-4000-8000-000000000004',
    sharedVolumeName: null,
  });
  const memory = createMemorySessions();
  const bus = createSessionBus();
  const fake = createFakeRegistry();
  const logs = captureLogger();
  const app = await createApp({
    auth: await testAuthDeps(),
    agents: {
      store,
      volumes: createFakeAgentVolumes(),
      limits: NO_AGENT_LIMIT,
      runtime: createFakeAgentRuntime({ statusOf: 'running' }),
    },
    sessions: {
      ...channelStubs(),
      api: memory.api,
      permissions: permissionsStub(),
      permissionTimeoutS: 300,
      sessionResumeSupported: async () => false,
      drainGuard: async (_agentId, run) => {
        await run();
        return 'ran' as const;
      },
      upsertSession: async () => undefined,
      clearSession: async () => undefined,
      frameRate: 100,
      bus,
      registry: fake.registry,
      streamLimits: opts?.streamLimits ?? { maxPerAgent: 3, maxPerUser: 8 },
      streamHeartbeatMs: opts?.heartbeatMs,
      streamMaxSeq: async (sessionId) =>
        (memory.eventsBySession.get(sessionId) ?? []).reduce(
          (max, event) => Math.max(max, event.seq),
          0,
        ) || undefined,
    },
    logger: buildLoggerOptions('info', logs.stream),
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  return {
    app,
    memory,
    bus,
    live: fake.live,
    logs,
    agentA,
    agentC,
    agentD,
    base: `http://127.0.0.1:${port}`,
    cookieFor(user) {
      const { cookie } = sessionHeaders(app, user);
      return { cookie };
    },
    close: () => app.close(),
  };
}

interface HttpResult {
  status: number;
  headers: IncomingHttpHeaders;
  res: IncomingMessage;
}

function request(url: string, headers: Record<string, string>): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = get(url, { headers }, (res) => {
      resolve({ status: res.statusCode ?? 0, headers: res.headers, res });
    });
    req.on('error', reject);
  });
}

async function readAll(res: IncomingMessage): Promise<string> {
  const chunks: string[] = [];
  res.setEncoding('utf8');
  for await (const chunk of res) {
    chunks.push(chunk as string);
  }
  return chunks.join('');
}

interface SseConnection {
  res: IncomingMessage;
  frames: string[];
  ended: Promise<void>;
  waitFor: (predicate: (frames: string[]) => boolean, timeoutMs?: number) => Promise<void>;
  close: () => void;
}

function frameIds(frames: string[]): number[] {
  const ids: number[] = [];
  for (const frame of frames) {
    const match = /^id: (\d+)$/m.exec(frame);
    if (match !== null) ids.push(Number(match[1]));
  }
  return ids;
}

async function openSse(url: string, headers: Record<string, string>): Promise<SseConnection> {
  const { status, res } = await request(url, headers);
  expect(status).toBe(200);
  const frames: string[] = [];
  let buffer = '';
  interface Waiter {
    predicate: (frames: string[]) => boolean;
    resolve: () => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }
  const waiters = new Set<Waiter>();
  // Event-driven: every parsed chunk re-checks the pending predicates, so a
  // wait resolves on the arrival that satisfies it (no polling delay).
  const settle = (): void => {
    for (const waiter of [...waiters]) {
      if (!waiter.predicate(frames)) continue;
      clearTimeout(waiter.timer);
      waiters.delete(waiter);
      waiter.resolve();
    }
  };
  res.setEncoding('utf8');
  res.on('data', (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf('\n\n');
    while (index >= 0) {
      frames.push(buffer.slice(0, index));
      buffer = buffer.slice(index + 2);
      index = buffer.indexOf('\n\n');
    }
    settle();
  });
  const ended = new Promise<void>((resolve) => {
    res.on('end', () => {
      for (const waiter of [...waiters]) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        waiter.reject(new Error('stream ended before the condition held'));
      }
      resolve();
    });
  });
  res.on('error', () => {
    // A destroyed client socket is a test teardown, not a failure.
  });
  const waitFor = (predicate: (current: string[]) => boolean, timeoutMs = 3000): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          waiters.delete(waiter);
          reject(new Error(`SSE wait timed out (${frames.length} frames received)`));
        }, timeoutMs),
      };
      waiters.add(waiter);
      settle();
    });
  return {
    res,
    frames,
    ended,
    waitFor,
    close: () => res.destroy(),
  };
}

interface SessionIds {
  id: string;
}

async function createSession(
  memory: MemorySessions,
  agentId: string,
  createdBy = OWNER.sub,
  id = randomUUID(),
): Promise<SessionIds> {
  await memory.api.create(
    { id, agentId, createdBy },
    {
      agentId,
      sessionId: id,
      kind: 'session_new',
      payload: { kind: 'session_new', sessionId: id },
      createdBy,
    },
  );
  return { id };
}

function draftFor(
  sessionId: string,
  text: string,
  role: 'user' | 'agent' = 'agent',
): SessionEventDraft {
  return {
    sessionId,
    hostEventId: `seed:${randomUUID()}`,
    type: 'message',
    at: new Date().toISOString(),
    payload: { role, text, final: true },
  };
}

async function seedEvents(
  memory: MemorySessions,
  agentId: string,
  sessionId: string,
  texts: string[],
): Promise<SessionEvent[]> {
  const events: SessionEvent[] = [];
  for (const text of texts) {
    const draft = draftFor(sessionId, text);
    await memory.api.appendEvent(draft, {
      agentId,
      sessionId,
      kind: 'prompt',
      payload: { kind: 'prompt', sessionId, text },
      createdBy: OWNER.sub,
    });
    const stored = (memory.eventsBySession.get(sessionId) ?? []).find(
      (event) => event.hostEventId === draft.hostEventId,
    );
    if (stored !== undefined) events.push(stored);
  }
  return events;
}

function liveEvent(sessionId: string, seq: number, text: string): SessionEvent {
  return {
    sessionId,
    seq,
    hostEventId: `live:${randomUUID()}`,
    type: 'message',
    at: new Date().toISOString(),
    payload: { role: 'agent', text, final: true },
  };
}

function streamUrl(base: string, agentId: string, sessionId: string, after?: number): string {
  return `${base}${agentSessionStreamPath(agentId, sessionId, after)}`;
}

function expectError(body: string, code: string): void {
  expect(JSON.parse(body)).toMatchObject({ error: { code } });
}

async function eventually<T>(check: () => Promise<T | undefined>): Promise<T> {
  return vi.waitFor(
    async () => {
      const value = await check();
      if (value === undefined) throw new Error('condition not held yet');
      return value;
    },
    { timeout: 2000, interval: 10 },
  );
}

describe('#355 session stream', () => {
  it('sends the backlog after `after` then live events with no gap or duplicate', async () => {
    const f = await createStreamFixture();
    try {
      const session = await createSession(f.memory, f.agentA.id);
      await seedEvents(f.memory, f.agentA.id, session.id, ['one', 'two', 'three']);
      const conn = await openSse(streamUrl(f.base, f.agentA.id, session.id, 1), f.cookieFor(OWNER));
      await conn.waitFor((frames) => frameIds(frames).length >= 2);
      expect(frameIds(conn.frames)).toEqual([2, 3]);

      f.bus.publish(session.id, liveEvent(session.id, 4, 'live'));
      await conn.waitFor((frames) => frameIds(frames).includes(4));
      expect(frameIds(conn.frames)).toEqual([2, 3, 4]);
      conn.close();
    } finally {
      await f.close();
    }
  });

  it('fills a skipped live seq from the backlog (#271 — a lost cross-pod notice)', async () => {
    const f = await createStreamFixture();
    try {
      const session = await createSession(f.memory, f.agentA.id);
      // The stream resumes after 4 (no backlog). Event 5 is then stored
      // WITHOUT its notice (the lost cross-pod notice) and a live event 6
      // arrives: the stream must read 5 from the backlog before it sends 6,
      // never skip it.
      await seedEvents(f.memory, f.agentA.id, session.id, ['one', 'two', 'three', 'four']);
      const conn = await openSse(streamUrl(f.base, f.agentA.id, session.id), f.cookieFor(OWNER));
      await conn.waitFor((frames) => frameIds(frames).length === 4);
      expect(frameIds(conn.frames)).toEqual([1, 2, 3, 4]);
      await seedEvents(f.memory, f.agentA.id, session.id, ['five']);
      f.bus.publish(session.id, liveEvent(session.id, 6, 'six'));
      await conn.waitFor((frames) => frameIds(frames).includes(6));
      expect(frameIds(conn.frames)).toEqual([1, 2, 3, 4, 5, 6]);
      conn.close();
    } finally {
      await f.close();
    }
  });

  it('repairs a missing LAST notice on the heartbeat (#271)', async () => {
    const f = await createStreamFixture({ heartbeatMs: 20 });
    try {
      const session = await createSession(f.memory, f.agentA.id);
      const conn = await openSse(streamUrl(f.base, f.agentA.id, session.id), f.cookieFor(OWNER));
      await conn.waitFor((frames) => frames.some((frame) => frame.includes('keep-alive')));
      // Event 1 is stored but its notice never arrives; the heartbeat's
      // max-seq check must fill it without a later event.
      await seedEvents(f.memory, f.agentA.id, session.id, ['one']);
      await conn.waitFor((frames) => frameIds(frames).includes(1));
      expect(frameIds(conn.frames)).toEqual([1]);
      conn.close();
    } finally {
      await f.close();
    }
  });

  it('subscribes before the backlog: a racing duplicate and a new event arrive exactly once, in order', async () => {
    const f = await createStreamFixture();
    try {
      const session = await createSession(f.memory, f.agentA.id);
      const events = await seedEvents(f.memory, f.agentA.id, session.id, ['one', 'two', 'three']);
      const gate = deferred();
      f.memory.deferNextListEvents(gate.promise);
      const pending = openSse(streamUrl(f.base, f.agentA.id, session.id), f.cookieFor(OWNER));
      await f.memory.listEventsStarted;
      // The stream has subscribed; these publish while the backlog read is
      // blocked. One duplicates a backlog row, one is new.
      f.bus.publish(session.id, events[1] as SessionEvent);
      f.bus.publish(session.id, liveEvent(session.id, 4, 'racing'));
      gate.resolve();
      const conn = await pending;
      await conn.waitFor((frames) => frameIds(frames).includes(4));
      expect(frameIds(conn.frames)).toEqual([1, 2, 3, 4]);
      conn.close();
    } finally {
      await f.close();
    }
  });

  it('resumes by Last-Event-ID and by ?after=, header first, malformed header 400', async () => {
    const f = await createStreamFixture();
    try {
      const session = await createSession(f.memory, f.agentA.id);
      await seedEvents(f.memory, f.agentA.id, session.id, ['one', 'two', 'three']);

      const byHeader = await openSse(streamUrl(f.base, f.agentA.id, session.id), {
        ...f.cookieFor(OWNER),
        'last-event-id': '2',
      });
      await byHeader.waitFor((frames) => frameIds(frames).length >= 1);
      expect(frameIds(byHeader.frames)).toEqual([3]);
      byHeader.close();

      const byQuery = await openSse(
        streamUrl(f.base, f.agentA.id, session.id, 2),
        f.cookieFor(OWNER),
      );
      await byQuery.waitFor((frames) => frameIds(frames).length >= 1);
      expect(frameIds(byQuery.frames)).toEqual([3]);
      byQuery.close();

      const headerWins = await openSse(streamUrl(f.base, f.agentA.id, session.id, 1), {
        ...f.cookieFor(OWNER),
        'last-event-id': '2',
      });
      await headerWins.waitFor((frames) => frameIds(frames).length >= 1);
      expect(frameIds(headerWins.frames)).toEqual([3]);
      headerWins.close();

      const malformed = await request(streamUrl(f.base, f.agentA.id, session.id), {
        ...f.cookieFor(OWNER),
        'last-event-id': 'abc',
      });
      expect(malformed.status).toBe(400);
      expectError(await readAll(malformed.res), 'invalid_after');
    } finally {
      await f.close();
    }
  });

  it('sets the SSE headers and never compresses', async () => {
    const f = await createStreamFixture();
    try {
      const session = await createSession(f.memory, f.agentA.id);
      const conn = await openSse(streamUrl(f.base, f.agentA.id, session.id), {
        ...f.cookieFor(OWNER),
        'accept-encoding': 'gzip',
      });
      expect(conn.res.headers['content-type']).toBe('text/event-stream; charset=utf-8');
      expect(conn.res.headers['cache-control']).toBe('no-store');
      expect(conn.res.headers['x-accel-buffering']).toBe('no');
      expect(conn.res.headers.connection).toBe('keep-alive');
      expect(conn.res.headers['content-encoding']).toBeUndefined();
      conn.close();
    } finally {
      await f.close();
    }
  });

  it('emits a keep-alive comment when idle and a live event on its own', async () => {
    const f = await createStreamFixture({ heartbeatMs: 20 });
    try {
      const session = await createSession(f.memory, f.agentA.id);
      const conn = await openSse(streamUrl(f.base, f.agentA.id, session.id), f.cookieFor(OWNER));
      await conn.waitFor((frames) => frames.some((frame) => frame === ': keep-alive'));
      f.bus.publish(session.id, liveEvent(session.id, 1, 'after-heartbeat'));
      await conn.waitFor((frames) => frameIds(frames).includes(1));
      conn.close();
    } finally {
      await f.close();
    }
  });

  it('bounds streams per agent and per user; closing frees a slot', async () => {
    const f = await createStreamFixture({ streamLimits: { maxPerAgent: 1, maxPerUser: 8 } });
    try {
      const first = await createSession(f.memory, f.agentA.id);
      const second = await createSession(f.memory, f.agentA.id);
      const conn = await openSse(streamUrl(f.base, f.agentA.id, first.id), f.cookieFor(OWNER));
      const refused = await request(streamUrl(f.base, f.agentA.id, second.id), f.cookieFor(OWNER));
      expect(refused.status).toBe(429);
      expectError(await readAll(refused.res), 'stream_limit_reached');
      conn.close();
      await eventually(async () => {
        const reopened = await request(
          streamUrl(f.base, f.agentA.id, second.id),
          f.cookieFor(OWNER),
        );
        if (reopened.status === 200) {
          reopened.res.destroy();
          return true;
        }
        expect(reopened.status).toBe(429);
        await readAll(reopened.res);
        return undefined;
      });
    } finally {
      await f.close();
    }
  });

  it('bounds streams per user across agents; admins are exempt from the per-user bound only', async () => {
    const perUser = await createStreamFixture({ streamLimits: { maxPerAgent: 2, maxPerUser: 1 } });
    try {
      const onA = await createSession(perUser.memory, perUser.agentA.id);
      const onC = await createSession(perUser.memory, perUser.agentC.id);
      const conn = await openSse(
        streamUrl(perUser.base, perUser.agentA.id, onA.id),
        perUser.cookieFor(OWNER),
      );
      const refused = await request(
        streamUrl(perUser.base, perUser.agentC.id, onC.id),
        perUser.cookieFor(OWNER),
      );
      expect(refused.status).toBe(429);
      expectError(await readAll(refused.res), 'stream_limit_reached');
      conn.close();
    } finally {
      await perUser.close();
    }

    const admin = await createStreamFixture({ streamLimits: { maxPerAgent: 2, maxPerUser: 1 } });
    try {
      const one = await createSession(admin.memory, admin.agentD.id, TEST_ADMIN.sub);
      const two = await createSession(admin.memory, admin.agentD.id, TEST_ADMIN.sub);
      const first = await openSse(
        streamUrl(admin.base, admin.agentD.id, one.id),
        admin.cookieFor(TEST_ADMIN),
      );
      const secondConn = await openSse(
        streamUrl(admin.base, admin.agentD.id, two.id),
        admin.cookieFor(TEST_ADMIN),
      );
      first.close();
      secondConn.close();
    } finally {
      await admin.close();
    }
  });

  it('a share removal closes an open stream with the final revoked frame and frees the slot', async () => {
    const f = await createStreamFixture();
    try {
      const session = await createSession(f.memory, f.agentA.id);
      const conn = await openSse(
        streamUrl(f.base, f.agentA.id, session.id),
        f.cookieFor(SHARED_USER),
      );
      const revoked = await withSession(
        f.app,
        OWNER,
      )({
        method: 'PUT',
        url: `/api/agents/${f.agentA.id}/shares`,
        payload: { shares: [] },
      });
      expect(revoked.statusCode).toBe(200);
      await conn.waitFor((frames) => frames.some((frame) => /^event: revoked$/m.test(frame)));
      const frame = conn.frames.find((candidate) => /^event: revoked$/m.test(candidate));
      expect(frame).toContain(`"sessionId":"${session.id}"`);
      expect(frame).toContain('"reason":"revoked"');
      await conn.ended;

      // The slot is released: the owner may open a new stream.
      const reopened = await openSse(
        streamUrl(f.base, f.agentA.id, session.id),
        f.cookieFor(OWNER),
      );
      reopened.close();
    } finally {
      await f.close();
    }
  });

  it('the owner DELETE revokes only that session’s open stream through the real route (#362)', async () => {
    const f = await createStreamFixture();
    try {
      const target = await createSession(f.memory, f.agentA.id);
      const other = await createSession(f.memory, f.agentA.id);
      const targetConn = await openSse(
        streamUrl(f.base, f.agentA.id, target.id),
        f.cookieFor(OWNER),
      );
      const otherConn = await openSse(streamUrl(f.base, f.agentA.id, other.id), f.cookieFor(OWNER));

      const deleted = await withSession(
        f.app,
        OWNER,
      )({
        method: 'DELETE',
        url: `/api/agents/${f.agentA.id}/sessions/${target.id}`,
      });
      expect(deleted.statusCode).toBe(204);
      await targetConn.waitFor((frames) => frames.some((frame) => /^event: revoked$/m.test(frame)));
      const frame = targetConn.frames.find((candidate) => /^event: revoked$/m.test(candidate));
      expect(frame).toContain(`"sessionId":"${target.id}"`);
      expect(frame).toContain('"reason":"revoked"');
      await targetConn.ended;

      // The other session's stream is untouched and still receives events.
      expect(otherConn.frames.some((candidate) => /^event: revoked$/m.test(candidate))).toBe(false);
      f.bus.publish(other.id, liveEvent(other.id, 1, 'still-live'));
      await otherConn.waitFor((frames) => frames.join('\n').includes('still-live'));
      otherConn.close();
    } finally {
      await f.close();
    }
  });

  it('a delete committed between the route lookup and stream registration is closed by the re-check (#362 acceptance fix)', async () => {
    const f = await createStreamFixture({ streamLimits: { maxPerAgent: 1, maxPerUser: 8 } });
    try {
      const session = await createSession(f.memory, f.agentA.id);
      const original = f.memory.api.get.bind(f.memory.api);
      let calls = 0;
      f.memory.api.get = async (agentId, sessionId) => {
        calls += 1;
        if (calls === 2) {
          // The owner DELETE committed after the route's lookup and before
          // this stream registered: `closeSession` already ran and missed it.
          f.memory.rows.delete(session.id);
          return undefined;
        }
        return original(agentId, sessionId);
      };
      const conn = await openSse(streamUrl(f.base, f.agentA.id, session.id), f.cookieFor(OWNER));
      await conn.waitFor((frames) => frames.some((frame) => /^event: revoked$/m.test(frame)));
      const frame = conn.frames.find((candidate) => /^event: revoked$/m.test(candidate));
      expect(frame).toContain(`"sessionId":"${session.id}"`);
      expect(frame).toContain('"reason":"revoked"');
      await conn.ended;

      // The leaked entry would still hold the only per-agent slot (429).
      const other = await createSession(f.memory, f.agentA.id);
      const reopened = await openSse(streamUrl(f.base, f.agentA.id, other.id), f.cookieFor(OWNER));
      reopened.close();
    } finally {
      await f.close();
    }
  });

  it('an upper-case id spelling reaches the canonical stream and revocation (#362 acceptance fix)', async () => {
    const f = await createStreamFixture();
    try {
      const session = await createSession(
        f.memory,
        f.agentA.id,
        OWNER.sub,
        'ab12cd34-0000-4000-8000-00000000abcd',
      );
      const upper = session.id.toUpperCase();
      expect(upper).not.toBe(session.id);
      const conn = await openSse(streamUrl(f.base, f.agentA.id, session.id), f.cookieFor(OWNER));

      // The message route publishes on the stored spelling, so this stream
      // (subscribed with the canonical id) receives it.
      const sent = await withSession(
        f.app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${f.agentA.id}/sessions/${upper}/messages`,
        payload: { text: 'canonical-hello' },
      });
      expect(sent.statusCode).toBe(202);
      expect(sent.json()).toMatchObject({ sessionId: session.id, seq: 1 });
      await conn.waitFor((frames) => frames.join('\n').includes('canonical-hello'));

      const deleted = await withSession(
        f.app,
        OWNER,
      )({
        method: 'DELETE',
        url: `/api/agents/${f.agentA.id}/sessions/${upper}`,
      });
      expect(deleted.statusCode).toBe(204);
      await conn.waitFor((frames) => frames.some((frame) => /^event: revoked$/m.test(frame)));
      const frame = conn.frames.find((candidate) => /^event: revoked$/m.test(candidate));
      expect(frame).toContain(`"sessionId":"${session.id}"`);
      expect(frame).toContain('"reason":"revoked"');
      await conn.ended;
    } finally {
      await f.close();
    }
  });

  it('shutdown closes every open stream with reason shutdown and lets app.close() resolve', async () => {
    const f = await createStreamFixture();
    try {
      const session = await createSession(f.memory, f.agentA.id);
      const conn = await openSse(streamUrl(f.base, f.agentA.id, session.id), f.cookieFor(OWNER));
      const closing = f.app.close();
      await conn.waitFor((frames) => frames.some((frame) => /^event: revoked$/m.test(frame)));
      const frame = conn.frames.find((candidate) => /^event: revoked$/m.test(candidate));
      expect(frame).toContain('"reason":"shutdown"');
      await conn.ended;
      await closing;
    } finally {
      await f.app.close();
    }
  });

  it('a client disconnect releases its slot', async () => {
    const f = await createStreamFixture({ streamLimits: { maxPerAgent: 1, maxPerUser: 8 } });
    try {
      const session = await createSession(f.memory, f.agentA.id);
      const conn = await openSse(streamUrl(f.base, f.agentA.id, session.id), f.cookieFor(OWNER));
      conn.close();
      await eventually(async () => {
        const reopened = await request(
          streamUrl(f.base, f.agentA.id, session.id),
          f.cookieFor(OWNER),
        );
        if (reopened.status === 200) {
          reopened.res.destroy();
          return true;
        }
        await readAll(reopened.res);
        return undefined;
      });
    } finally {
      await f.close();
    }
  });

  it('wire auth: owner/shared/group 200; anonymous 401, admin 403, stranger 404, unknown session 404', async () => {
    const f = await createStreamFixture();
    try {
      const session = await createSession(f.memory, f.agentA.id);
      const url = streamUrl(f.base, f.agentA.id, session.id);
      for (const user of [OWNER, SHARED_USER, GROUP_MEMBER]) {
        const opened = await request(url, f.cookieFor(user));
        expect(opened.status).toBe(200);
        opened.res.destroy();
      }

      const anonymous = await request(url, {});
      expect(anonymous.status).toBe(401);
      expectError(await readAll(anonymous.res), 'unauthenticated');

      const admin = await request(url, f.cookieFor(TEST_ADMIN));
      expect(admin.status).toBe(403);
      expectError(await readAll(admin.res), 'admin_metadata_only');

      const stranger = await request(url, f.cookieFor(STRANGER));
      expect(stranger.status).toBe(404);
      expectError(await readAll(stranger.res), 'agent_not_found');

      const unknown = await request(
        streamUrl(f.base, f.agentA.id, randomUUID()),
        f.cookieFor(OWNER),
      );
      expect(unknown.status).toBe(404);
      expectError(await readAll(unknown.res), 'session_not_found');
    } finally {
      await f.close();
    }
  });

  it('two sessions on one agent: no cross-talk on the bus, the stream or the backlog', async () => {
    const f = await createStreamFixture();
    try {
      const sessionA = await createSession(f.memory, f.agentA.id);
      const sessionB = await createSession(f.memory, f.agentA.id);
      await seedEvents(f.memory, f.agentA.id, sessionA.id, ['only-a']);
      await seedEvents(f.memory, f.agentA.id, sessionB.id, ['only-b']);

      const leaked: SessionEvent[] = [];
      f.bus.subscribe(sessionA.id, (event) => leaked.push(event));
      const conn = await openSse(streamUrl(f.base, f.agentA.id, sessionB.id), f.cookieFor(OWNER));
      await conn.waitFor((frames) => frameIds(frames).includes(1));

      f.bus.publish(sessionA.id, liveEvent(sessionA.id, 2, 'a-live'));
      f.bus.publish(sessionB.id, liveEvent(sessionB.id, 2, 'b-live'));
      await conn.waitFor((frames) => frameIds(frames).includes(2));

      const joined = conn.frames.join('\n');
      expect(joined).toContain('only-b');
      expect(joined).toContain('b-live');
      expect(joined).not.toContain('only-a');
      expect(joined).not.toContain('a-live');
      expect(leaked.map((event) => event.seq)).toEqual([2]);
      expect(leaked[0]?.payload).toMatchObject({ text: 'a-live' });
      conn.close();
    } finally {
      await f.close();
    }
  });

  it('never logs event content', async () => {
    const f = await createStreamFixture();
    try {
      const sentinel = 'stream-sentinel-content-never-logged';
      const session = await createSession(f.memory, f.agentA.id);
      await seedEvents(f.memory, f.agentA.id, session.id, [sentinel]);
      const conn = await openSse(streamUrl(f.base, f.agentA.id, session.id), f.cookieFor(OWNER));
      await conn.waitFor((frames) => frameIds(frames).includes(1));
      expect(conn.frames.join('\n')).toContain(sentinel);
      expect(f.logs.text()).not.toContain(sentinel);
      conn.close();
    } finally {
      await f.close();
    }
  });
});

// The stream's admission slots are process-wide counters, so a teardown path
// that forgets `release()` refuses every later caller until restart. These
// unit tests drive the two failure paths a real client cannot provoke
// (`reply.hijack()` throwing, and a client falling more than the byte cap
// behind) and prove the slot is reusable afterwards with `maxPerAgent: 1`.
class FakeRaw extends EventEmitter {
  destroyed = false;
  writableEnded = false;
  shouldKeepAlive = true;
  writeHead = vi.fn();
  flushHeaders = vi.fn();
  write = vi.fn((_frame: string): boolean => !this.parkWrites);
  end = vi.fn((): void => {
    this.writableEnded = true;
  });

  /** `parkWrites` makes every `write()` return false, so the pump waits on a
   *  drain that never comes and frames pile up in the queue. */
  constructor(private readonly parkWrites = false) {
    super();
  }

  destroy = (): void => {
    this.destroyed = true;
    this.emit('close');
  };
}

function fakeReply(raw: FakeRaw): FastifyReply {
  return { hijack() {}, raw } as unknown as FastifyReply;
}

const UNIT_AGENT_ID = 'a0000000-0000-4000-8000-000000000001';
const UNIT_PRINCIPAL = { sub: OWNER.sub, groups: [], admin: false };

function openInput(raw: FastifyReply) {
  return {
    req: {} as never,
    reply: raw,
    agentId: UNIT_AGENT_ID,
    sessionId: randomUUID(),
    principal: UNIT_PRINCIPAL,
    after: 0,
  };
}

describe('#355 session stream teardown bounds (unit)', () => {
  it('closeSession revokes only that session’s streams (#362)', async () => {
    const bus = createSessionBus();
    const streams = createSessionStreams({
      listEvents: async () => [],
      bus,
      limits: { maxPerAgent: 2, maxPerUser: 8 },
      log: { warn: vi.fn() },
    });
    const rawA = new FakeRaw();
    const rawB = new FakeRaw();
    const inputA = openInput(fakeReply(rawA));
    const inputB = openInput(fakeReply(rawB));
    await expect(streams.open(inputA)).resolves.toEqual({ ok: true });
    await expect(streams.open(inputB)).resolves.toEqual({ ok: true });

    streams.closeSession(UNIT_AGENT_ID, inputA.sessionId);

    expect(rawA.writableEnded).toBe(true);
    const revoked = rawA.write.mock.calls.map(([frame]) => frame).join('\n');
    expect(revoked).toContain('event: revoked');
    expect(revoked).toContain('"reason":"revoked"');
    expect(revoked).toContain(`"sessionId":"${inputA.sessionId}"`);
    // The other session's stream is untouched and still receives its events.
    expect(rawB.writableEnded).toBe(false);
    expect(rawB.write.mock.calls.some(([frame]) => frame.includes('revoked'))).toBe(false);
    bus.publish(inputB.sessionId, liveEvent(inputB.sessionId, 1, 'still-live'));
    expect(rawB.write.mock.calls.some(([frame]) => frame.includes('still-live'))).toBe(true);

    // A's agent slot was released: maxPerAgent is 2, B still holds one.
    const rawC = new FakeRaw();
    await expect(streams.open(openInput(fakeReply(rawC)))).resolves.toEqual({ ok: true });
    streams.closeAll('shutdown');
    expect(rawC.writableEnded).toBe(true);
  });

  it('a session that vanished before registration is closed by the existence re-check (#362 acceptance fix)', async () => {
    let first = true;
    const streams = createSessionStreams({
      listEvents: async () => [],
      bus: createSessionBus(),
      limits: { maxPerAgent: 1, maxPerUser: 8 },
      log: { warn: vi.fn() },
      sessionExists: async () => {
        if (first) {
          first = false;
          return false;
        }
        return true;
      },
    });
    const raw = new FakeRaw();
    await expect(streams.open(openInput(fakeReply(raw)))).resolves.toEqual({ ok: true });
    expect(raw.writableEnded).toBe(true);
    const frames = raw.write.mock.calls.map(([frame]) => frame).join('\n');
    expect(frames).toContain('event: revoked');
    expect(frames).toContain('"reason":"revoked"');

    // maxPerAgent is 1: a leaked entry would answer 429 here.
    const reopened = new FakeRaw();
    await expect(streams.open(openInput(fakeReply(reopened)))).resolves.toEqual({ ok: true });
    expect(reopened.writableEnded).toBe(false);
    streams.closeAll('shutdown');
  });

  it('a rejected existence re-check tears the stream down without a revoked frame and frees the slot (#362 acceptance fix)', async () => {
    const warn = vi.fn();
    const streams = createSessionStreams({
      listEvents: async () => [],
      bus: createSessionBus(),
      limits: { maxPerAgent: 1, maxPerUser: 8 },
      log: { warn },
      sessionExists: async () => {
        throw new Error('db unavailable');
      },
    });
    const raw = new FakeRaw();
    await expect(streams.open(openInput(fakeReply(raw)))).resolves.toEqual({ ok: true });
    // Fail closed: the socket is destroyed and no protocol frame claims a
    // deletion (a transient read error is not a revoke).
    expect(raw.destroyed).toBe(true);
    expect(raw.write.mock.calls.some(([frame]) => frame.includes('revoked'))).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);

    // maxPerAgent is 1: a leaked entry would answer 429 here.
    const reopened = new FakeRaw();
    await expect(streams.open(openInput(fakeReply(reopened)))).resolves.toEqual({ ok: true });
    expect(reopened.writableEnded).toBe(false);
    streams.closeAll('shutdown');
  });

  it('a hijack failure destroys the reply and releases the admission slot', async () => {
    const streams = createSessionStreams({
      listEvents: async () => [],
      bus: createSessionBus(),
      limits: { maxPerAgent: 1, maxPerUser: 8 },
      log: { warn: vi.fn() },
    });
    const destroy = vi.fn();
    const failedReply = {
      hijack() {
        throw new Error('reply already sent');
      },
      raw: { destroy },
    } as unknown as FastifyReply;

    await expect(streams.open(openInput(failedReply))).resolves.toEqual({ ok: true });
    expect(destroy).toHaveBeenCalledTimes(1);

    // maxPerAgent is 1: a leaked first slot would answer 429 here.
    const raw = new FakeRaw();
    await expect(streams.open(openInput(fakeReply(raw)))).resolves.toEqual({ ok: true });
    streams.closeAll('shutdown');
    expect(raw.writableEnded).toBe(true);
  });

  it('a client more than the byte cap behind is destroyed and its slot released', async () => {
    const bus = createSessionBus();
    const streams = createSessionStreams({
      listEvents: async () => [],
      bus,
      limits: { maxPerAgent: 1, maxPerUser: 8 },
      log: { warn: vi.fn() },
    });
    const raw = new FakeRaw(true);
    const input = openInput(fakeReply(raw));
    await expect(streams.open(input)).resolves.toEqual({ ok: true });

    // The first frame parks the pump; every later frame only grows the queue.
    const text = 'x'.repeat(64 * 1024);
    for (let seq = 1; seq <= 32 && !raw.destroyed; seq += 1) {
      bus.publish(input.sessionId, liveEvent(input.sessionId, seq, text));
    }
    expect(raw.destroyed).toBe(true);

    const reopened = new FakeRaw();
    await expect(streams.open(openInput(fakeReply(reopened)))).resolves.toEqual({ ok: true });
    streams.closeAll('shutdown');
  });

  it('a pre-backlog flood above the byte cap closes the stream instead of buffering forever', async () => {
    const listeners = new Set<(event: SessionEvent) => void>();
    const bus: SessionBus = {
      publish(_sessionId, event) {
        for (const listener of [...listeners]) listener(event);
      },
      subscribe(_sessionId, listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
    const gate = deferred();
    let firstRead = true;
    const streams = createSessionStreams({
      listEvents: async () => {
        if (firstRead) {
          firstRead = false;
          await gate.promise;
        }
        return [];
      },
      bus,
      limits: { maxPerAgent: 1, maxPerUser: 8 },
      log: { warn: vi.fn() },
    });
    const raw = new FakeRaw();
    const input = openInput(fakeReply(raw));
    const opening = streams.open(input);
    // `open()` has already subscribed before it awaits the backlog read.
    expect(listeners.size).toBe(1);

    const text = 'x'.repeat(64 * 1024);
    for (let seq = 1; seq <= 32 && !raw.destroyed; seq += 1) {
      bus.publish(input.sessionId, liveEvent(input.sessionId, seq, text));
    }
    expect(raw.destroyed).toBe(true);
    expect(listeners.size).toBe(0);

    gate.resolve();
    await expect(opening).resolves.toEqual({ ok: true });

    const reopened = new FakeRaw();
    await expect(streams.open(openInput(fakeReply(reopened)))).resolves.toEqual({ ok: true });
    streams.closeAll('shutdown');
  });
});
