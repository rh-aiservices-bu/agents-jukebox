// #353 — the `/agent-channel/` upgrade endpoint over a real ws listener and a
// fake gateway/DB: credential-before-handshake, hello/protocol, one channel
// per agent, per-session revocation, frame/rate caps, resume ack and outbox
// flush. No test prints a frame body; the handler's log lines are captured to
// prove they carry ids/codes/counts only.

import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { AgentOfferingRelease, OfferingSkillRevision } from '@agents-jukebox/shared';
import {
  type Agent,
  type AgentStatus,
  SESSION_CLOSE_FRAME_TOO_LARGE,
  SESSION_CLOSE_PROTOCOL,
  SESSION_CLOSE_RATE_LIMIT,
  SESSION_CLOSE_REPLACED,
  SESSION_FRAME_MAX_BYTES,
  SESSION_PROTOCOL_VERSION,
  type SessionEvent,
} from '@agents-jukebox/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createApp } from '../app.js';
import type { ChannelKeyRow } from '../db/stores/channel-key-store.js';
import {
  SessionContentDeletedError,
  SessionNotFoundError,
} from '../db/stores/session-event-store.js';
import type { OutboxRow } from '../db/stores/session-outbox-store.js';
import type { SessionRow } from '../db/stores/session-store.js';
import type { PreparedSkill } from '../offerings/skills.js';
import { createSessionBus } from '../sessions/bus.js';
import {
  type ChannelKeyStore,
  type ChannelLog,
  createFileTransfers,
  type DeliveredFirstTask,
  type FileTransfers,
  type FirstTaskStore,
  registerSessionChannelRoutes,
  type SessionChannelDeps,
  type SessionOutboxStore,
  type SessionStore,
} from '../sessions/index.js';
import { createChannelRegistry } from '../sessions/registry.js';
import { createSessionService } from '../sessions/service.js';
import { installUpgradeDispatcher, type UpgradeRoute } from '../upgrade.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  NO_AGENT_LIMIT,
  seedAgentFixture,
} from './helpers/agents.js';
import { TEST_PUBLIC_URL } from './helpers/auth.js';
import { deferred } from './helpers/deferred.js';
import { createMemorySessions, permissionsStub } from './helpers/sessions.js';

const SECRET = 'channel-secret-9f8e7d6c5b4a';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sessionRow(agentId: string, id: string, lastSeq = 0): SessionRow {
  return {
    id,
    agentId,
    harnessSessionId: null,
    title: '',
    state: 'active',
    nextSeq: lastSeq + 1,
    lastSeq,
    createdBy: 'owner-sub',
    createdAt: '2026-12-04T00:00:00.000Z',
    lastEventAt: null,
    contentDeletedAt: null,
  };
}

interface ChannelFixture {
  app: FastifyInstance;
  url: (agentId: string) => string;
  agentA: { agent: { id: string } };
  agentB: { agent: { id: string } };
  sessions: Map<string, SessionRow>;
  events: Array<{ sessionId: string; seq: number }>;
  outbox: OutboxRow[];
  published: SessionEvent[];
  logs: string[];
  frameRate: number;
  registry: ReturnType<typeof createChannelRegistry>;
  files: FileTransfers | undefined;
  markedDelivered: string[];
  /** #369 r2 — flip the setup readiness between hello attempts. */
  setSetupReady: (ready: boolean) => void;
  /** How many times a hello evaluated the readiness gate. */
  setupChecks: () => number;
  /** #376 — outbox list calls; 0 proves the gate held the drain. */
  outboxReads: () => number;
}

async function createFixture(opts?: {
  frameRate?: number;
  seededSession?: SessionRow;
  seededOutbox?: OutboxRow;
  /** #376 — the catalog's `sessionResume` for this fixture's agent. */
  resumeSupported?: boolean;
  resumeGateTimeoutMs?: number;
  upsertSession?: (
    agentId: string,
    input: { state: string; kind: string | null },
  ) => Promise<unknown>;
  clearSession?: (agentId: string) => Promise<unknown>;
  /** #362 race: the row disappears between the check and the append (the
   *  owner-delete interleaving); the append then answers the absent row. */
  deleteOnAppend?: string;
  /** #368 — offering skills the agent declares, and the delivery seams. */
  skillRevisions?: OfferingSkillRevision[];
  skillPrepare?: (revisions: readonly OfferingSkillRevision[]) => Promise<PreparedSkill[]>;
  skillConfirms?: Map<string, string>;
  startError?: (agentId: string, error: string | null) => Promise<unknown>;
  /** Seeds the recorded start failure the channel may clear (#368 r2). */
  offeringStartError?: string;
  /** #369 — an undelivered first task for agent A. */
  firstTask?: { text: string; createdBy: string };
  /** #369 r2 — the setup readiness the delivery re-checks; default ready. */
  setupReady?: boolean;
  /** #379 — the file broker the channel dispatches file frames to. */
  files?: FileTransfers;
  /** #585 — the channel hello's start-timing hook (absent = no timing). */
  startTiming?: (agentId: string) => void;
  /** #381 — the memory remote the hello resync hands the host (absent = no row). */
  memoryRemoteConfig?: (
    agentId: string,
  ) => Promise<{ url: string; credentialName: string | null } | undefined>;
  /** #381 r3 — the configured memory remote the credential reply is scoped
   *  to (the channel renders it at hello and authorizes requests with it). */
  memoryRemote?: () => Promise<{ url: string; credentialName: string | null } | undefined>;
  /** #381 r3 — the push-time credential relay. */
  memoryCredential?: (agentId: string, credentialName: string) => string | undefined;
}): Promise<ChannelFixture> {
  const store = createMemoryAgentStore();
  const offering =
    opts?.skillRevisions === undefined
      ? undefined
      : ({ skillRevisions: opts.skillRevisions } as unknown as AgentOfferingRelease);
  const { agentA: a, agentB: b } = await seedAgentFixture(store, offering);
  const agentA = (await store.getAgentWithShares(a.id)) as { agent: { id: string } };
  const agentB = (await store.getAgentWithShares(b.id)) as { agent: { id: string } };
  if (opts?.offeringStartError !== undefined) {
    await store.setOfferingStartError(a.id, opts.offeringStartError);
  }
  const sessions = new Map<string, SessionRow>();
  if (opts?.seededSession !== undefined) {
    sessions.set(opts.seededSession.id, opts.seededSession);
  }
  const events: Array<{ sessionId: string; seq: number }> = [];
  const published: SessionEvent[] = [];
  const outbox = opts?.seededOutbox === undefined ? [] : [opts.seededOutbox];
  const markedDelivered: string[] = [];
  const logs: string[] = [];
  const seq = new Map<string, number>();
  let outboxReads = 0;

  // #369 — the first-task delivery, once: the marker is the map entry's
  // removal, mirroring the SQL row's `delivered_at`.
  const firstTaskRows = new Map<string, { text: string; createdBy: string }>();
  if (opts?.firstTask !== undefined) {
    firstTaskRows.set(a.id, opts.firstTask);
  }
  let setupReady = opts?.setupReady ?? true;
  let setupChecks = 0;
  const firstTasks: FirstTaskStore = {
    async record(agentId, text, createdBy) {
      if (!firstTaskRows.has(agentId)) firstTaskRows.set(agentId, { text, createdBy });
    },
    async deliver(agentId, input) {
      const task = firstTaskRows.get(agentId);
      if (task === undefined) return undefined;
      firstTaskRows.delete(agentId);
      const sessionId = randomUUID();
      const createdAt = new Date().toISOString();
      sessions.set(sessionId, {
        id: sessionId,
        agentId,
        harnessSessionId: null,
        title: input.title,
        state: 'active',
        nextSeq: 2,
        lastSeq: 1,
        createdBy: task.createdBy,
        createdAt,
        lastEventAt: createdAt,
        contentDeletedAt: null,
      });
      events.push({ sessionId, seq: 1 });
      const command = {
        agentId,
        sessionId,
        createdBy: task.createdBy,
        createdAt,
        deliveredAt: null,
      };
      const sessionNew: OutboxRow = {
        ...command,
        id: randomUUID(),
        kind: 'session_new',
        payload: { kind: 'session_new', sessionId },
        acceptSeq: 1,
      };
      const prompt: OutboxRow = {
        ...command,
        id: randomUUID(),
        kind: 'prompt',
        payload: { kind: 'prompt', sessionId, text: task.text },
        acceptSeq: 2,
      };
      outbox.push(sessionNew, prompt);
      const delivered: DeliveredFirstTask = {
        event: {
          sessionId,
          seq: 1,
          hostEventId: `console:${randomUUID()}`,
          type: 'message',
          at: createdAt,
          payload: {
            role: 'user',
            text: task.text,
            final: true,
            author: { sub: task.createdBy, name: task.createdBy },
          },
        } as SessionEvent,
        commands: [
          { id: sessionNew.id, payload: sessionNew.payload },
          { id: prompt.id, payload: prompt.payload },
        ],
      };
      return delivered;
    },
  };

  const keyStore: ChannelKeyStore = {
    async get(agentId: string): Promise<ChannelKeyRow | undefined> {
      if (agentId !== a.id) return undefined;
      return {
        agentId,
        keySha256: sha256(SECRET),
        generation: 1,
        createdAt: '2026-12-04T00:00:00.000Z',
        updatedAt: '2026-12-04T00:00:00.000Z',
      };
    },
    async upsert(): Promise<ChannelKeyRow> {
      throw new Error('not used by the endpoint');
    },
  };

  const sessionStore: SessionStore = {
    async listForAgent(agentId: string, limit: number): Promise<SessionRow[]> {
      return [...sessions.values()].filter((s) => s.agentId === agentId).slice(0, limit);
    },
    async getForAgent(agentId: string, sessionId: string): Promise<SessionRow | undefined> {
      const row = sessions.get(sessionId);
      return row?.agentId === agentId ? row : undefined;
    },
    async bindHarnessSession(sessionId: string, harnessSessionId: string) {
      const row = sessions.get(sessionId);
      if (row !== undefined && row.harnessSessionId === null) {
        row.harnessSessionId = harnessSessionId;
      }
      return row;
    },
    async replaceHarnessSession(sessionId: string, harnessSessionId: string) {
      const row = sessions.get(sessionId);
      if (row !== undefined) {
        row.harnessSessionId = harnessSessionId;
      }
      return row;
    },
    async end(sessionId: string) {
      const row = sessions.get(sessionId);
      if (row !== undefined) row.state = 'ended';
      return row;
    },
  };

  const log: ChannelLog = {
    info(obj, msg) {
      logs.push(`${msg} ${JSON.stringify(obj)}`);
    },
    warn(obj, msg) {
      logs.push(`${msg} ${JSON.stringify(obj)}`);
    },
    error(obj, msg) {
      logs.push(`${msg} ${JSON.stringify(obj)}`);
    },
  };

  const registry = createChannelRegistry();
  const deps: SessionChannelDeps = {
    store,
    keyStore,
    sessionStore,
    eventStore: {
      async append(draft) {
        const row = sessions.get(draft.sessionId);
        if (opts?.deleteOnAppend === draft.sessionId) {
          sessions.delete(draft.sessionId);
          throw new SessionNotFoundError(draft.sessionId);
        }
        if (row !== undefined && row.contentDeletedAt !== null) {
          throw new SessionContentDeletedError(draft.sessionId);
        }
        const next = (seq.get(draft.sessionId) ?? 0) + 1;
        seq.set(draft.sessionId, next);
        events.push({ sessionId: draft.sessionId, seq: next });
        return { seq: next, duplicate: false };
      },
      async appendPermissionRequested(draft) {
        const row = sessions.get(draft.sessionId);
        if (row !== undefined && row.contentDeletedAt !== null) {
          throw new SessionContentDeletedError(draft.sessionId);
        }
        const next = (seq.get(draft.sessionId) ?? 0) + 1;
        seq.set(draft.sessionId, next);
        events.push({ sessionId: draft.sessionId, seq: next });
        return { seq: next, duplicate: false };
      },
    },
    outboxStore: {
      async listPendingSessions(agentId) {
        return [
          ...new Set(
            outbox
              .filter((row) => row.agentId === agentId && row.deliveredAt === null)
              .map((row) => row.sessionId),
          ),
        ].sort();
      },
      async listUndelivered(agentId, sessionId, limit, after) {
        outboxReads += 1;
        return outbox
          .filter(
            (row) =>
              row.agentId === agentId &&
              row.sessionId === sessionId &&
              row.deliveredAt === null &&
              (after === undefined || row.acceptSeq > after),
          )
          .sort((a, b) => a.acceptSeq - b.acceptSeq)
          .slice(0, limit);
      },
      async markDelivered(agentId, id) {
        markedDelivered.push(id);
        const row = outbox.find(
          (candidate) => candidate.id === id && candidate.agentId === agentId,
        );
        if (row === undefined || row.deliveredAt !== null) return false;
        row.deliveredAt = new Date().toISOString();
        return true;
      },
    },
    skillInstalls: {
      async listConfirmed() {
        return new Map<string, string>(opts?.skillConfirms ?? []);
      },
      async record() {},
    },
    firstTasks,
    isSetupReady: async () => {
      setupChecks += 1;
      return setupReady;
    },
    ...(opts?.skillPrepare === undefined
      ? {}
      : {
          skills: {
            bounds: {
              maxBytesPerSkill: 5 * 1024 * 1024,
              maxFilesPerSkill: 200,
              maxDepthPerSkill: 8,
            },
            prepare: (revisions: readonly OfferingSkillRevision[]) =>
              opts.skillPrepare?.(revisions) ?? Promise.resolve([]),
          },
        }),
    ...(opts?.startError === undefined ? {} : { setOfferingStartError: opts.startError }),
    ...(opts?.startTiming === undefined ? {} : { startTiming: opts.startTiming }),
    registry,
    sessionResumeSupported: async () => opts?.resumeSupported ?? false,
    drainGuard: async (_agentId, run) => {
      await run();
      return 'ran' as const;
    },
    ...(opts?.resumeGateTimeoutMs === undefined
      ? {}
      : { resumeGateTimeoutMs: opts.resumeGateTimeoutMs }),
    frameRate: opts?.frameRate ?? 1000,
    permissionTimeoutS: 300,
    publish: (event) => published.push(event),
    upsertSession: opts?.upsertSession ?? (async () => undefined),
    clearSession: opts?.clearSession ?? (async () => undefined),
    upgradeRoutes: [] as UpgradeRoute[],
    log,
    ...(opts?.files === undefined ? {} : { files: opts.files }),
    ...(opts?.memoryRemoteConfig === undefined
      ? {}
      : { memoryRemoteConfig: opts.memoryRemoteConfig }),
    ...(opts?.memoryRemote === undefined ? {} : { memoryRemoteConfig: opts.memoryRemote }),
    ...(opts?.memoryCredential === undefined ? {} : { memoryCredential: opts.memoryCredential }),
  };

  const app = Fastify();
  registerSessionChannelRoutes(deps);
  installUpgradeDispatcher(app, deps.upgradeRoutes, { allowedOrigin: TEST_PUBLIC_URL });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  return {
    app,
    url: (agentId) => `ws://127.0.0.1:${port}/agent-channel/${agentId}`,
    agentA,
    agentB,
    sessions,
    events,
    outbox,
    published,
    logs,
    frameRate: deps.frameRate,
    registry,
    files: opts?.files,
    markedDelivered,
    setSetupReady(ready: boolean) {
      setupReady = ready;
    },
    setupChecks: () => setupChecks,
    outboxReads: () => outboxReads,
  };
}

function open(url: string, opts?: { secret?: string; origin?: string }): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (opts?.secret !== undefined) headers.authorization = `Bearer ${opts.secret}`;
    const socket = new WebSocket(url, {
      headers,
      ...(opts?.origin === undefined ? {} : { origin: opts.origin }),
    });
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

function rejection(url: string, secret?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (secret !== undefined) headers.authorization = `Bearer ${secret}`;
    const socket = new WebSocket(url, { headers });
    socket.once('unexpected-response', (_request, response) => {
      resolve(response.statusCode ?? 0);
      response.resume();
      socket.terminate();
    });
    socket.once('error', () => {
      // A rejected upgrade may surface as an error first; the status is the
      // test's assertion when it arrives.
    });
    socket.once('close', () => reject(new Error('closed without a response')));
  });
}

/** Buffer every frame from the moment the socket opens, and resolve on the
 *  first (already seen or future) frame matching a predicate. */
function collectFrames(socket: WebSocket): {
  frames: Array<Record<string, unknown>>;
  until(predicate: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>>;
} {
  const frames: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    predicate: (frame: Record<string, unknown>) => boolean;
    resolve: (frame: Record<string, unknown>) => void;
  }> = [];
  socket.on('message', (data) => {
    const frame = JSON.parse(data.toString()) as Record<string, unknown>;
    frames.push(frame);
    for (const waiter of [...waiters]) {
      if (waiter.predicate(frame)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(frame);
      }
    }
  });
  return {
    frames,
    until(predicate) {
      const found = frames.find(predicate);
      if (found !== undefined) {
        return Promise.resolve(found);
      }
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('frame timeout')), 2000);
        waiters.push({
          predicate,
          resolve: (frame) => {
            clearTimeout(timer);
            resolve(frame);
          },
        });
      });
    },
  };
}

function nextMessage(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('message timeout')), 2000);
    socket.once('message', (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(data.toString()) as Record<string, unknown>);
    });
  });
}

function nextClose(socket: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    socket.once('close', (code) => resolve(code));
  });
}

function hello(agentId: string, protocol = SESSION_PROTOCOL_VERSION): string {
  return JSON.stringify({ type: 'hello', protocol, agentId });
}

async function waitForOpen(current: ChannelFixture): Promise<void> {
  await vi.waitFor(() =>
    expect(current.logs.some((line) => line.includes('session channel open'))).toBe(true),
  );
}

let fixture: ChannelFixture | undefined;

afterEach(async () => {
  await fixture?.app.close();
  fixture = undefined;
});

describe('session channel endpoint', () => {
  it('#585: a hello invokes startTiming once for that agent', async () => {
    const called = deferred<string>();
    fixture = await createFixture({ startTiming: (agentId) => called.resolve(agentId) });
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    socket.send(hello(fixture.agentA.agent.id));
    // The hook runs synchronously after the "session channel open" log; the
    // hello's own resume flush needs no session here.
    await expect(called.promise).resolves.toBe(fixture.agentA.agent.id);
    socket.close();
  });

  it('accepts a valid credential, acks resume state, stores an event and acks it', async () => {
    fixture = await createFixture();
    const session = sessionRow(fixture.agentA.agent.id, 's0000000-0000-4000-8000-000000000001', 3);
    fixture.sessions.set(session.id, session);
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    socket.send(hello(fixture.agentA.agent.id));
    const resume = await nextMessage(socket);
    expect(resume).toMatchObject({ type: 'ack', sessionId: session.id, upTo: 3 });
    socket.send(
      JSON.stringify({
        type: 'event',
        event: {
          sessionId: session.id,
          hostEventId: 'host-1',
          at: '2026-12-04T00:00:01.000Z',
          type: 'status',
          payload: { state: 'working' },
        },
      }),
    );
    const ack = await nextMessage(socket);
    expect(ack).toMatchObject({
      type: 'ack',
      sessionId: session.id,
      upTo: 1,
      hostEventId: 'host-1',
    });
    expect(fixture.events).toEqual([{ sessionId: session.id, seq: 1 }]);
    socket.close();
  });

  it.each([
    ['missing', undefined],
    ['wrong', 'not-the-secret'],
  ])('refuses a %s bearer before the handshake', async (_label, secret) => {
    fixture = await createFixture();
    await expect(rejection(fixture.url(fixture.agentA.agent.id), secret)).resolves.toBe(401);
  });

  it('refuses an unknown agent with 404', async () => {
    fixture = await createFixture();
    await expect(
      rejection(fixture.url('c0000000-0000-4000-8000-000000000003'), SECRET),
    ).resolves.toBe(404);
  });

  it('closes a second channel with 4414 and keeps the successor registered', async () => {
    fixture = await createFixture();
    const first = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    first.send(hello(fixture.agentA.agent.id));
    await waitForOpen(fixture);
    const firstClosed = nextClose(first);
    const second = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    second.send(hello(fixture.agentA.agent.id));
    await expect(firstClosed).resolves.toBe(SESSION_CLOSE_REPLACED);
    expect(second.readyState).toBe(1);
    second.close();
  });

  it('a session this agent does not have is revoked per session and stores nothing (#362)', async () => {
    fixture = await createFixture();
    const missing = sessionRow(fixture.agentB.agent.id, 's0000000-0000-4000-8000-000000000002');
    const live = sessionRow(fixture.agentA.agent.id, 's0000000-0000-4000-8000-000000000003');
    fixture.sessions.set(missing.id, missing);
    fixture.sessions.set(live.id, live);

    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    socket.send(hello(fixture.agentA.agent.id));
    // The resume flush acks only the live session (the missing row belongs to
    // another agent).
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    socket.send(
      JSON.stringify({
        type: 'event',
        event: {
          sessionId: missing.id,
          hostEventId: 'host-missing-1',
          at: '2026-12-04T00:00:01.000Z',
          type: 'status',
          payload: { state: 'idle' },
        },
      }),
    );
    await vi.waitFor(() =>
      expect(
        messages.some((message) => message.type === 'revoked' && message.sessionId === missing.id),
      ).toBe(true),
    );
    const revoked = messages.find(
      (message) => message.type === 'revoked' && message.sessionId === missing.id,
    );
    expect(revoked).toMatchObject({
      type: 'revoked',
      sessionId: missing.id,
      reason: 'session_not_found',
    });

    // The channel stays open for the agent's other sessions: the live event
    // is stored and acked, the missing one is neither stored nor acked.
    socket.send(
      JSON.stringify({
        type: 'event',
        event: {
          sessionId: live.id,
          hostEventId: 'host-live-1',
          at: '2026-12-04T00:00:02.000Z',
          type: 'status',
          payload: { state: 'working' },
        },
      }),
    );
    await vi.waitFor(() =>
      expect(
        messages.some((message) => message.type === 'ack' && message.hostEventId === 'host-live-1'),
      ).toBe(true),
    );
    expect(
      messages.some(
        (message) => message.type === 'ack' && message.hostEventId === 'host-missing-1',
      ),
    ).toBe(false);
    expect(socket.readyState).toBe(1);
    expect(fixture.events).toEqual([{ sessionId: live.id, seq: 1 }]);

    const logged = fixture.logs.join('\n');
    expect(logged).toContain('session event refused: session not found');
    expect(logged).toContain(missing.id);
    expect(logged).toContain('session_not_found');
    socket.close();
  });

  it('an event whose session is deleted between the check and the append is revoked per session (#362)', async () => {
    const racerId = 's0000000-0000-4000-8000-000000000018';
    const liveId = 's0000000-0000-4000-8000-000000000019';
    fixture = await createFixture({ deleteOnAppend: racerId });
    const racer = sessionRow(fixture.agentA.agent.id, racerId);
    const live = sessionRow(fixture.agentA.agent.id, liveId);
    fixture.sessions.set(racer.id, racer);
    fixture.sessions.set(live.id, live);

    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    socket.send(hello(fixture.agentA.agent.id));
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    // The pre-append check sees the row; the append's row lock does not.
    socket.send(
      JSON.stringify({
        type: 'event',
        event: {
          sessionId: racerId,
          hostEventId: 'host-racer-1',
          at: '2026-12-04T00:00:01.000Z',
          type: 'status',
          payload: { state: 'idle' },
        },
      }),
    );
    await vi.waitFor(() =>
      expect(
        messages.some((message) => message.type === 'revoked' && message.sessionId === racerId),
      ).toBe(true),
    );
    expect(fixture.sessions.has(racerId)).toBe(false);

    // Same channel, live session unaffected.
    socket.send(
      JSON.stringify({
        type: 'event',
        event: {
          sessionId: liveId,
          hostEventId: 'host-live-2',
          at: '2026-12-04T00:00:02.000Z',
          type: 'status',
          payload: { state: 'working' },
        },
      }),
    );
    await vi.waitFor(() =>
      expect(
        messages.some((message) => message.type === 'ack' && message.hostEventId === 'host-live-2'),
      ).toBe(true),
    );
    expect(socket.readyState).toBe(1);
    expect(fixture.events).toEqual([{ sessionId: liveId, seq: 1 }]);
    socket.close();
  });

  it('a late event on a content-deleted session is dropped without closing the channel (#362 acceptance fix)', async () => {
    fixture = await createFixture();
    const deleted = sessionRow(fixture.agentA.agent.id, 's0000000-0000-4000-8000-000000000016');
    deleted.state = 'ended';
    deleted.contentDeletedAt = '2026-12-04T00:00:02.000Z';
    const live = sessionRow(fixture.agentA.agent.id, 's0000000-0000-4000-8000-000000000017');
    fixture.sessions.set(deleted.id, deleted);
    fixture.sessions.set(live.id, live);

    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    socket.send(hello(fixture.agentA.agent.id));
    // The resume flush acks both sessions (frames may arrive back-to-back).
    await vi.waitFor(() => expect(messages).toHaveLength(2));

    const sentinel = 'late-content-sentinel-never-stored';
    socket.send(
      JSON.stringify({
        type: 'event',
        event: {
          sessionId: deleted.id,
          hostEventId: 'host-late-1',
          at: '2026-12-04T00:00:03.000Z',
          type: 'message',
          payload: { role: 'agent', text: sentinel, final: true },
        },
      }),
    );
    // The next frame the client sees is the LIVE session's ack, never the
    // deleted session's: the refused event is not acked, published or stored.
    socket.send(
      JSON.stringify({
        type: 'event',
        event: {
          sessionId: live.id,
          hostEventId: 'host-live-1',
          at: '2026-12-04T00:00:04.000Z',
          type: 'status',
          payload: { state: 'working' },
        },
      }),
    );
    await vi.waitFor(() =>
      expect(
        messages.some((message) => message.type === 'ack' && message.hostEventId === 'host-live-1'),
      ).toBe(true),
    );
    const ack = messages.find((message) => message.hostEventId === 'host-live-1');
    expect(ack).toMatchObject({
      type: 'ack',
      sessionId: live.id,
      upTo: 1,
    });
    // The refused event was never acked, and the live ack came after it in
    // the same frame queue, so this is not a timing guess.
    expect(messages.some((message) => message.hostEventId === 'host-late-1')).toBe(false);
    // #362 — a purged session is terminal like a deleted one: the per-session
    // `revoked` frame drops the host's unacknowledged journal lines, so the
    // replay cannot loop on every reconnect.
    const revoked = messages.find(
      (message) => message.type === 'revoked' && message.sessionId === deleted.id,
    );
    expect(revoked).toMatchObject({
      type: 'revoked',
      sessionId: deleted.id,
      reason: 'session_deleted',
    });
    expect(socket.readyState).toBe(1);
    expect(fixture.events).toEqual([{ sessionId: live.id, seq: 1 }]);
    expect(fixture.published.map((event) => event.sessionId)).toEqual([live.id]);
    expect(fixture.sessions.get(deleted.id)).toMatchObject({ nextSeq: 1, lastSeq: 0 });

    const logged = fixture.logs.join('\n');
    expect(logged).toContain('session event refused: content deleted');
    expect(logged).toContain(deleted.id);
    expect(logged).toContain('content_deleted');
    expect(logged).not.toContain(sentinel);
    socket.close();
  });

  it('closes 4410 for a wrong protocol version', async () => {
    fixture = await createFixture();
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const closed = nextClose(socket);
    socket.send(hello(fixture.agentA.agent.id, SESSION_PROTOCOL_VERSION + 1));
    await expect(closed).resolves.toBe(SESSION_CLOSE_PROTOCOL);
  });

  it('closes 4411 for a frame above the protocol cap', async () => {
    fixture = await createFixture();
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    socket.send(hello(fixture.agentA.agent.id));
    await waitForOpen(fixture);
    const closed = nextClose(socket);
    socket.send('x'.repeat(SESSION_FRAME_MAX_BYTES + 1));
    await expect(closed).resolves.toBe(SESSION_CLOSE_FRAME_TOO_LARGE);
  });

  it('flushes an undelivered command after hello and marks it delivered on command_ack', async () => {
    const session = sessionRow(
      'a0000000-0000-4000-8000-000000000001',
      's0000000-0000-4000-8000-000000000003',
    );
    const row: OutboxRow = {
      id: 'c0000000-0000-4000-8000-000000000004',
      agentId: session.agentId,
      sessionId: session.id,
      kind: 'prompt',
      payload: { kind: 'prompt', sessionId: session.id, text: 'hello' },
      createdBy: 'owner-sub',
      acceptSeq: 1,
      createdAt: '2026-12-04T00:00:00.000Z',
      deliveredAt: null,
    };
    fixture = await createFixture({ seededSession: session, seededOutbox: row });
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    try {
      socket.send(hello(fixture.agentA.agent.id));
      // The resume ack and the queued command are written back-to-back.
      await vi.waitFor(() => expect(messages.length).toBeGreaterThanOrEqual(2));
      expect(messages[0]).toMatchObject({ type: 'ack', sessionId: session.id, upTo: 0 });
      expect(messages[1]).toMatchObject({ type: 'command', id: row.id });
      socket.send(JSON.stringify({ type: 'command_ack', id: row.id }));
      await vi.waitFor(() => expect(row.deliveredAt).not.toBeNull());
      expect(row.deliveredAt).not.toBeNull();
    } finally {
      socket.close();
    }
  });

  it('delivers the first task once as a session with one user message and its two commands', async () => {
    fixture = await createFixture({
      firstTask: { text: 'Summarize the repository', createdBy: 'owner-sub' },
    });
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    try {
      socket.send(hello(fixture.agentA.agent.id));
      // No seeded session means no resume ack — `session_new` and its
      // `prompt` are the two frames.
      await vi.waitFor(() => expect(messages.length).toBeGreaterThanOrEqual(2));
      const commands = messages.filter((message) => message.type === 'command');
      const commandKinds = commands.map((message) => {
        const command = message.command;
        return typeof command === 'object' && command !== null && 'kind' in command
          ? command.kind
          : undefined;
      });
      expect(commandKinds).toEqual(['session_new', 'prompt']);
      expect(commands[1]?.command).toMatchObject({
        kind: 'prompt',
        text: 'Summarize the repository',
      });
      expect(fixture.events).toHaveLength(1);
      expect(fixture.published).toHaveLength(1);
      expect(fixture.published[0]).toMatchObject({
        type: 'message',
        payload: {
          role: 'user',
          text: 'Summarize the repository',
          final: true,
          author: { sub: 'owner-sub' },
        },
      });
      expect(fixture.outbox).toHaveLength(2);

      // A reconnect replays the unacked commands but never delivers a second
      // session or a second user message.
      const second = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
      const secondMessages: Record<string, unknown>[] = [];
      second.on('message', (data) => secondMessages.push(JSON.parse(data.toString())));
      try {
        second.send(hello(fixture.agentA.agent.id));
        await vi.waitFor(() =>
          expect(secondMessages.filter((message) => message.type === 'command')).not.toHaveLength(
            0,
          ),
        );
        expect(fixture.events).toHaveLength(1);
        expect(fixture.published).toHaveLength(1);
        expect(fixture.outbox).toHaveLength(2);
        expect(fixture.sessions.size).toBe(1);
      } finally {
        second.close();
      }
    } finally {
      socket.close();
    }
  });

  it('holds the first task while the setup is not ready and delivers it once later', async () => {
    const fx = await createFixture({
      firstTask: { text: 'Wait for setup', createdBy: 'owner-sub' },
      setupReady: false,
    });
    fixture = fx;
    const first = await open(fx.url(fx.agentA.agent.id), { secret: SECRET });
    try {
      first.send(hello(fx.agentA.agent.id));
      // The hello evaluated the gate; the not-ready answer delivered nothing.
      await vi.waitFor(() => expect(fx.setupChecks()).toBeGreaterThan(0));
      expect(fx.sessions.size).toBe(0);
      expect(fx.events).toHaveLength(0);
      expect(fx.published).toHaveLength(0);
      expect(fx.outbox).toHaveLength(0);

      // The credential save made the setup ready: the next confirmation
      // delivers it exactly once.
      fx.setSetupReady(true);
      const second = await open(fx.url(fx.agentA.agent.id), { secret: SECRET });
      const secondMessages: Record<string, unknown>[] = [];
      second.on('message', (data) => secondMessages.push(JSON.parse(data.toString())));
      try {
        second.send(hello(fx.agentA.agent.id));
        await vi.waitFor(() =>
          expect(secondMessages.filter((message) => message.type === 'command')).toHaveLength(2),
        );
        expect(fx.events).toHaveLength(1);
        expect(fx.published).toHaveLength(1);
        expect(fx.sessions.size).toBe(1);

        // A third hello never delivers a second time.
        const third = await open(fx.url(fx.agentA.agent.id), { secret: SECRET });
        const thirdMessages: Record<string, unknown>[] = [];
        third.on('message', (data) => thirdMessages.push(JSON.parse(data.toString())));
        try {
          third.send(hello(fx.agentA.agent.id));
          await vi.waitFor(() =>
            expect(thirdMessages.filter((message) => message.type === 'command')).not.toHaveLength(
              0,
            ),
          );
          expect(fx.events).toHaveLength(1);
          expect(fx.published).toHaveLength(1);
          expect(fx.sessions.size).toBe(1);
        } finally {
          third.close();
        }
      } finally {
        second.close();
      }
    } finally {
      first.close();
    }
  });

  it('refuses a mismatching Origin with 403', async () => {
    fixture = await createFixture();
    await expect(
      rejectionWithOrigin(fixture.url(fixture.agentA.agent.id), SECRET, 'https://evil.test'),
    ).resolves.toBe(403);
  });

  it('closes 4412 when a burst exceeds the token bucket', async () => {
    fixture = await createFixture({ frameRate: 1 });
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    socket.send(hello(fixture.agentA.agent.id));
    await waitForOpen(fixture);
    const closed = nextClose(socket);
    socket.send(JSON.stringify({ type: 'command_ack', id: 'first' }));
    socket.send(JSON.stringify({ type: 'command_ack', id: 'second' }));
    await expect(closed).resolves.toBe(SESSION_CLOSE_RATE_LIMIT);
  });

  it('logs ids, codes and counts, never the credential', async () => {
    fixture = await createFixture();
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    socket.send(hello(fixture.agentA.agent.id));
    await waitForOpen(fixture);
    socket.close();
    await vi.waitFor(() =>
      expect(fixture?.logs.some((line) => line.includes('session channel closed'))).toBe(true),
    );
    expect(fixture.logs.join('\n')).not.toContain(SECRET);
  });

  it('a channel-only createApp dispatches /agent-channel/ before the handshake', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const app = await createApp({
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
      },
      sessions: {
        keyStore: {
          async get(agentId: string): Promise<ChannelKeyRow | undefined> {
            return agentId === agentA.id
              ? {
                  agentId,
                  keySha256: sha256(SECRET),
                  generation: 1,
                  createdAt: '2026-12-04T00:00:00.000Z',
                  updatedAt: '2026-12-04T00:00:00.000Z',
                }
              : undefined;
          },
          async upsert(): Promise<ChannelKeyRow> {
            throw new Error('not used');
          },
        },
        sessionStore: {
          async listForAgent() {
            return [];
          },
          async getForAgent() {
            return undefined;
          },
          async bindHarnessSession() {
            return undefined;
          },
          async replaceHarnessSession() {
            return undefined;
          },
          async end() {
            return undefined;
          },
        },
        eventStore: {
          async append() {
            throw new Error('not used');
          },
          async appendPermissionRequested() {
            throw new Error('not used');
          },
        },
        outboxStore: {
          async listPendingSessions() {
            return [];
          },
          async listUndelivered() {
            return [];
          },
          async markDelivered() {
            return false;
          },
        },
        skillInstalls: {
          async listConfirmed() {
            return new Map<string, string>();
          },
          async record() {},
        },
        firstTasks: {
          async record() {},
          async deliver() {
            return undefined;
          },
        },
        frameRate: 100,
        permissions: permissionsStub(),
        permissionTimeoutS: 300,
        sessionResumeSupported: async () => false,
        drainGuard: async (_agentId, run) => {
          await run();
          return 'ran' as const;
        },
        upsertSession: async () => undefined,
        clearSession: async () => undefined,
      },
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    try {
      await expect(
        rejection(`ws://127.0.0.1:${port}/agent-channel/${agentA.id}`, 'wrong'),
      ).resolves.toBe(401);
    } finally {
      await app.close();
    }
  });
});

function rejectionWithOrigin(url: string, secret: string, origin: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, {
      headers: { authorization: `Bearer ${secret}` },
      origin,
    });
    socket.once('unexpected-response', (_request, response) => {
      resolve(response.statusCode ?? 0);
      response.resume();
      socket.terminate();
    });
    socket.once('error', () => {
      // Status arrives through unexpected-response.
    });
    socket.once('close', () => reject(new Error('closed without a response')));
  });
}

describe('session presence tier (#361, M24 24.3)', () => {
  it('writes the tier from a stored status event and derives the permission kind', async () => {
    const writes: Array<{ agentId: string; state: string; kind: string | null }> = [];
    fixture = await createFixture({
      upsertSession: async (agentId, input) => {
        writes.push({ agentId, state: input.state, kind: input.kind });
      },
    });
    const session = sessionRow(fixture.agentA.agent.id, 's0000000-0000-4000-8000-000000000003');
    fixture.sessions.set(session.id, session);
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    socket.send(hello(fixture.agentA.agent.id));
    await nextMessage(socket); // resume ack
    socket.send(
      JSON.stringify({
        type: 'event',
        event: {
          sessionId: session.id,
          hostEventId: 'presence-1',
          at: '2026-12-04T00:00:01.000Z',
          type: 'status',
          payload: { state: 'blocked', detail: 'permission_requested' },
        },
      }),
    );
    await nextMessage(socket); // event ack
    await vi.waitFor(() =>
      expect(writes).toEqual([
        {
          agentId: fixture?.agentA.agent.id,
          state: 'blocked',
          kind: 'permission',
        },
      ]),
    );
    socket.close();
  });

  it('clears the tier on close', async () => {
    const cleared: string[] = [];
    fixture = await createFixture({
      clearSession: async (agentId) => {
        cleared.push(agentId);
      },
    });
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    socket.send(hello(fixture.agentA.agent.id));
    await waitForOpen(fixture);
    socket.close();
    await vi.waitFor(() => expect(cleared).toEqual([fixture?.agentA.agent.id]));
  });

  it('the close clear waits for an in-flight status write (queue ordering)', async () => {
    const order: string[] = [];
    // The backend lib target predates Promise.withResolvers (ES2024), so the
    // deferred is manual; the test only gates a promise.
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    fixture = await createFixture({
      upsertSession: async () => {
        order.push('write');
        await gate;
      },
      clearSession: async () => {
        order.push('clear');
      },
    });
    const session = sessionRow(fixture.agentA.agent.id, 's0000000-0000-4000-8000-000000000004');
    fixture.sessions.set(session.id, session);
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    socket.send(hello(fixture.agentA.agent.id));
    await nextMessage(socket); // resume ack
    socket.send(
      JSON.stringify({
        type: 'event',
        event: {
          sessionId: session.id,
          hostEventId: 'presence-order-1',
          at: '2026-12-04T00:00:01.000Z',
          type: 'status',
          payload: { state: 'working' },
        },
      }),
    );
    await vi.waitFor(() => expect(order).toEqual(['write']));
    socket.close();
    // The clear is chained behind the gated write, so it cannot run yet.
    expect(order).toEqual(['write']);
    openGate();
    await vi.waitFor(() => expect(order).toEqual(['write', 'clear']));
  });

  it('a write that lands after its channel left never leaves a tier with no channel', async () => {
    const order: string[] = [];
    // The backend lib target predates Promise.withResolvers; manual deferred.
    let releaseWrite!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    fixture = await createFixture({
      upsertSession: async () => {
        order.push('write');
        await gate;
      },
      clearSession: async () => {
        order.push('clear');
      },
    });
    const session = sessionRow(fixture.agentA.agent.id, 's0000000-0000-4000-8000-000000000005');
    fixture.sessions.set(session.id, session);
    const first = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    first.send(hello(fixture.agentA.agent.id));
    await nextMessage(first); // resume ack
    first.send(
      JSON.stringify({
        type: 'event',
        event: {
          sessionId: session.id,
          hostEventId: 'presence-late-1',
          at: '2026-12-04T00:00:01.000Z',
          type: 'status',
          payload: { state: 'working' },
        },
      }),
    );
    await vi.waitFor(() => expect(order).toEqual(['write']));
    // A successor replaces the first socket, then closes and clears. The
    // first socket's gated write then lands with no live channel: it must
    // clear after it, or an unaged tier outlives its channel.
    const replaced = nextClose(first);
    const second = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    second.send(hello(fixture.agentA.agent.id));
    await replaced;
    second.close();
    // The per-agent chain is FIFO: whatever the interleaving, a clear runs
    // after the late write and no write survives the last clear — the tier
    // cannot outlive its channels.
    releaseWrite();
    await vi.waitFor(() => expect(order.at(-1)).toBe('clear'));
  });

  it('a replaced socket close does not clear its successor', async () => {
    const cleared: string[] = [];
    fixture = await createFixture({
      clearSession: async (agentId) => {
        cleared.push(agentId);
      },
    });
    const first = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    first.send(hello(fixture.agentA.agent.id));
    await waitForOpen(fixture);
    const replaced = nextClose(first);
    const second = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    second.send(hello(fixture.agentA.agent.id));
    await replaced; // the server closed the replaced socket (4414)
    // The replaced socket's server-side close handler has run once the close
    // log line exists; a wrongful clear would have pushed synchronously before
    // that log (the spy body is synchronous), so this is a real signal, not
    // a guess at a duration.
    await vi.waitFor(() =>
      expect(fixture?.logs.some((line) => line.includes('session channel closed'))).toBe(true),
    );
    expect(cleared).toEqual([]);
    second.close();
    await vi.waitFor(() => expect(cleared).toEqual([fixture?.agentA.agent.id]));
  });
});

describe('offering skill delivery gate (#368)', () => {
  const REVISION = 'b60085d2d3c5455499b1a3462e0bac480f6479b6';
  const SKILL_ID = 'demo';
  const revisions: OfferingSkillRevision[] = [
    {
      id: SKILL_ID,
      version: '1.0.0',
      repository: 'https://github.com/example-org/skills',
      revision: REVISION,
      directory: `skills/${SKILL_ID}`,
    },
  ];
  const promptRow = (agentId: string, sessionId: string): OutboxRow => ({
    id: 'c0000000-0000-4000-8000-000000000368',
    agentId,
    sessionId,
    kind: 'prompt',
    payload: { kind: 'prompt', sessionId, text: 'first task' },
    createdBy: 'owner-sub',
    acceptSeq: 1,
    createdAt: '2026-12-06T00:00:00.000Z',
    deliveredAt: null,
  });

  function prepared(): PreparedSkill[] {
    return [
      {
        id: SKILL_ID,
        revision: REVISION,
        files: [{ path: 'SKILL.md', mode: 0o644, bytes: Buffer.from('---\nname: demo\n') }],
      },
    ];
  }

  it('delivers the skill first and releases the queued prompt only after confirmation', async () => {
    const session = sessionRow(
      'a0000000-0000-4000-8000-000000000001',
      's0000000-0000-4000-8000-000000000368',
    );
    const row = promptRow(session.agentId, session.id);
    const prepare = vi.fn(async () => prepared());
    fixture = await createFixture({
      seededSession: session,
      seededOutbox: row,
      skillRevisions: revisions,
      skillPrepare: prepare,
    });
    // The fixture's skillInstalls stub records nothing; spy the store lookup.
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    try {
      socket.send(hello(fixture.agentA.agent.id));
      await vi.waitFor(() =>
        expect(
          messages.some(
            (message) =>
              message.type === 'command' &&
              (message.command as { kind?: string } | undefined)?.kind === 'install_skills',
          ),
        ).toBe(true),
      );
      // No prompt before the confirmation.
      expect(
        messages.some(
          (message) =>
            message.type === 'command' && (message.command as { kind?: string }).kind === 'prompt',
        ),
      ).toBe(false);
      const install = messages.find(
        (message) => (message.command as { kind?: string } | undefined)?.kind === 'install_skills',
      ) as {
        id: string;
        command: {
          installId: string;
          skillId: string;
          revision: string;
          limits?: { maxBytes: number; maxFiles: number; maxDepth: number };
        };
      };
      expect(prepare).toHaveBeenCalledWith(revisions);
      // The first frame carries the console's effective bounds (#368 r1).
      expect(install.command.limits).toEqual({
        maxBytes: 5 * 1024 * 1024,
        maxFiles: 200,
        maxDepth: 8,
      });
      // #368 r2 — a live channel is not executable until the confirmation.
      expect(fixture.registry.canExecute(fixture.agentA.agent.id)).toBe(false);
      // The real host acks every chunk with `<install uuid>:<sequence>`; that
      // id must never reach the UUID-only outbox.
      socket.send(JSON.stringify({ type: 'command_ack', id: install.id }));
      socket.send(
        JSON.stringify({
          type: 'skill_installed',
          installId: install.command.installId,
          skillId: install.command.skillId,
          revision: install.command.revision,
          ok: true,
        }),
      );
      await vi.waitFor(() =>
        expect(
          messages.some(
            (message) =>
              message.type === 'command' &&
              (message.command as { kind?: string } | undefined)?.kind === 'prompt',
          ),
        ).toBe(true),
      );
      expect(row.deliveredAt).toBeNull();
      expect(fixture.markedDelivered).not.toContain(install.id);
      expect(fixture.registry.canExecute(fixture.agentA.agent.id)).toBe(true);
    } finally {
      socket.close();
    }
  });

  it('ignores a confirmation naming another revision, then accepts the real one', async () => {
    const session = sessionRow(
      'a0000000-0000-4000-8000-000000000001',
      's0000000-0000-4000-8000-000000000368',
    );
    const row = promptRow(session.agentId, session.id);
    fixture = await createFixture({
      seededSession: session,
      seededOutbox: row,
      skillRevisions: revisions,
      skillPrepare: async () => prepared(),
    });
    const current = fixture;
    const socket = await open(current.url(current.agentA.agent.id), { secret: SECRET });
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    try {
      socket.send(hello(current.agentA.agent.id));
      await vi.waitFor(() =>
        expect(
          messages.some(
            (message) =>
              (message.command as { kind?: string } | undefined)?.kind === 'install_skills',
          ),
        ).toBe(true),
      );
      const install = messages.find(
        (message) => (message.command as { kind?: string } | undefined)?.kind === 'install_skills',
      ) as { id: string; command: { installId: string; skillId: string } };
      socket.send(
        JSON.stringify({
          type: 'skill_installed',
          installId: install.command.installId,
          skillId: install.command.skillId,
          revision: 'd'.repeat(40),
          ok: true,
        }),
      );
      // A round trip proves the mismatch frame was processed and ignored.
      socket.send(JSON.stringify({ type: 'command_ack', id: 'not-an-install' }));
      await vi.waitFor(() => expect(current.markedDelivered).toContain('not-an-install'));
      expect(
        messages.some(
          (message) => (message.command as { kind?: string } | undefined)?.kind === 'prompt',
        ),
      ).toBe(false);
      expect(row.deliveredAt).toBeNull();

      socket.send(
        JSON.stringify({
          type: 'skill_installed',
          installId: install.command.installId,
          skillId: install.command.skillId,
          revision: REVISION,
          ok: true,
        }),
      );
      await vi.waitFor(() =>
        expect(
          messages.some(
            (message) => (message.command as { kind?: string } | undefined)?.kind === 'prompt',
          ),
        ).toBe(true),
      );
    } finally {
      socket.close();
    }
  });

  it('clears a recorded skill start error only when every skill confirms', async () => {
    const session = sessionRow(
      'a0000000-0000-4000-8000-000000000001',
      's0000000-0000-4000-8000-000000000368',
    );
    const row = promptRow(session.agentId, session.id);
    const errors: Array<string | null> = [];
    fixture = await createFixture({
      seededSession: session,
      seededOutbox: row,
      skillRevisions: revisions,
      skillPrepare: async () => prepared(),
      offeringStartError: 'skill_install_failed',
      startError: async (_agentId, code) => {
        errors.push(code);
      },
    });
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    try {
      socket.send(hello(fixture.agentA.agent.id));
      await vi.waitFor(() =>
        expect(
          messages.some(
            (message) =>
              (message.command as { kind?: string } | undefined)?.kind === 'install_skills',
          ),
        ).toBe(true),
      );
      expect(errors).toEqual([]);
      const install = messages.find(
        (message) => (message.command as { kind?: string } | undefined)?.kind === 'install_skills',
      ) as { command: { installId: string; skillId: string; revision: string } };
      socket.send(
        JSON.stringify({
          type: 'skill_installed',
          installId: install.command.installId,
          skillId: install.command.skillId,
          revision: install.command.revision,
          ok: true,
        }),
      );
      await vi.waitFor(() => expect(errors).toEqual([null]));
    } finally {
      socket.close();
    }
  });

  it("admits a 300-file install's ACK burst at the production rate (100/s)", async () => {
    const session = sessionRow(
      'a0000000-0000-4000-8000-000000000001',
      's0000000-0000-4000-8000-000000000368',
    );
    const row = promptRow(session.agentId, session.id);
    const files = [
      { path: 'SKILL.md', mode: 0o644, bytes: Buffer.from('---\nname: demo\n') },
      ...Array.from({ length: 299 }, (_, index) => ({
        path: `partials/file-${String(index).padStart(3, '0')}.md`,
        mode: 0o644,
        bytes: Buffer.from(`partial ${index}`),
      })),
    ];
    fixture = await createFixture({
      frameRate: 100,
      seededSession: session,
      seededOutbox: row,
      skillRevisions: revisions,
      skillPrepare: async () => [{ id: SKILL_ID, revision: REVISION, files }],
    });
    const current = fixture;
    const socket = await open(current.url(current.agentA.agent.id), { secret: SECRET });
    const messages: Record<string, unknown>[] = [];
    let closeCode: number | undefined;
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    socket.on('close', (code) => {
      closeCode = code;
    });
    const installFrames = (): Array<{
      id: string;
      command: { installId: string; skillId: string; revision: string };
    }> =>
      messages.filter(
        (message) => (message.command as { kind?: string } | undefined)?.kind === 'install_skills',
      ) as Array<{ id: string; command: { installId: string; skillId: string; revision: string } }>;
    try {
      socket.send(hello(current.agentA.agent.id));
      await vi.waitFor(() => expect(installFrames()).toHaveLength(300), { timeout: 15_000 });
      // The host ACKs every chunk; at 100/s this burst used to close 4412.
      for (const frame of installFrames()) {
        socket.send(JSON.stringify({ type: 'command_ack', id: frame.id }));
      }
      const first = installFrames()[0];
      expect(first).toBeDefined();
      if (first === undefined) return;
      socket.send(
        JSON.stringify({
          type: 'skill_installed',
          installId: first.command.installId,
          skillId: first.command.skillId,
          revision: first.command.revision,
          ok: true,
        }),
      );
      await vi.waitFor(() =>
        expect(
          messages.some(
            (message) => (message.command as { kind?: string } | undefined)?.kind === 'prompt',
          ),
        ).toBe(true),
      );
      expect(closeCode).toBeUndefined();
      expect(current.markedDelivered.filter((id) => id.includes(':'))).toEqual([]);
      expect(current.registry.canExecute(current.agentA.agent.id)).toBe(true);
    } finally {
      socket.close();
    }
  });

  it('fails the start with skill_install_failed when the skill FETCH is rejected', async () => {
    const session = sessionRow(
      'a0000000-0000-4000-8000-000000000001',
      's0000000-0000-4000-8000-000000000368',
    );
    const row = promptRow(session.agentId, session.id);
    const errors: Array<string | null> = [];
    fixture = await createFixture({
      seededSession: session,
      seededOutbox: row,
      skillRevisions: revisions,
      // The console-side fetch refuses (e.g. a bound or an unfetchable pin):
      // no install frame is ever sent, so this is never a host `io` reply.
      skillPrepare: async () => {
        throw new Error('skill_too_large');
      },
      startError: async (_agentId, code) => {
        errors.push(code);
      },
    });
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    try {
      socket.send(hello(fixture.agentA.agent.id));
      await vi.waitFor(() => expect(errors).toEqual(['skill_install_failed']));
      expect(
        messages.some(
          (message) =>
            (message.command as { kind?: string } | undefined)?.kind === 'install_skills',
        ),
      ).toBe(false);
      expect(
        messages.some(
          (message) => (message.command as { kind?: string } | undefined)?.kind === 'prompt',
        ),
      ).toBe(false);
      expect(row.deliveredAt).toBeNull();
      // Not executable, so the agent cannot report as running.
      expect(fixture.registry.canExecute(fixture.agentA.agent.id)).toBe(false);
    } finally {
      socket.close();
    }
  });

  it('fails the start and releases no prompt when the host reports a failed install', async () => {
    const session = sessionRow(
      'a0000000-0000-4000-8000-000000000001',
      's0000000-0000-4000-8000-000000000368',
    );
    const row = promptRow(session.agentId, session.id);
    const errors: Array<string | null> = [];
    fixture = await createFixture({
      seededSession: session,
      seededOutbox: row,
      skillRevisions: revisions,
      skillPrepare: async () => prepared(),
      startError: async (_agentId, code) => {
        errors.push(code);
      },
    });
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    try {
      socket.send(hello(fixture.agentA.agent.id));
      await vi.waitFor(() =>
        expect(
          messages.some(
            (message) =>
              (message.command as { kind?: string } | undefined)?.kind === 'install_skills',
          ),
        ).toBe(true),
      );
      const install = messages.find(
        (message) => (message.command as { kind?: string } | undefined)?.kind === 'install_skills',
      ) as { command: { installId: string; skillId: string; revision: string } };
      socket.send(
        JSON.stringify({
          type: 'skill_installed',
          installId: install.command.installId,
          skillId: install.command.skillId,
          revision: install.command.revision,
          ok: false,
          code: 'io',
        }),
      );
      await vi.waitFor(() => expect(errors).toEqual(['skill_install_failed']));
      expect(
        messages.some(
          (message) => (message.command as { kind?: string } | undefined)?.kind === 'prompt',
        ),
      ).toBe(false);
      expect(row.deliveredAt).toBeNull();
    } finally {
      socket.close();
    }
  });

  it('refuses an older protocol at hello for a skills agent with skill_install_unsupported', async () => {
    const session = sessionRow(
      'a0000000-0000-4000-8000-000000000001',
      's0000000-0000-4000-8000-000000000368',
    );
    const row = promptRow(session.agentId, session.id);
    const errors: Array<string | null> = [];
    fixture = await createFixture({
      seededSession: session,
      seededOutbox: row,
      skillRevisions: revisions,
      skillPrepare: async () => prepared(),
      startError: async (_agentId, code) => {
        errors.push(code);
      },
    });
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    try {
      socket.send(hello(fixture.agentA.agent.id, 1));
      await expect(nextClose(socket)).resolves.toBe(SESSION_CLOSE_PROTOCOL);
      await vi.waitFor(() => expect(errors).toEqual(['skill_install_unsupported']));
      expect(
        messages.some(
          (message) => (message.command as { kind?: string } | undefined)?.kind === 'prompt',
        ),
      ).toBe(false);
      expect(row.deliveredAt).toBeNull();
    } finally {
      socket.close();
    }
  });

  it('still accepts a version-1 host for an agent with no recorded skills', async () => {
    fixture = await createFixture();
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    try {
      socket.send(hello(fixture.agentA.agent.id, 1));
      await waitForOpen(fixture);
    } finally {
      socket.close();
    }
  });

  it('does not reinstall a confirmed skill on a reconnect at the same generation', async () => {
    const session = sessionRow(
      'a0000000-0000-4000-8000-000000000001',
      's0000000-0000-4000-8000-000000000368',
    );
    const row = promptRow(session.agentId, session.id);
    const prepare = vi.fn(async () => prepared());
    fixture = await createFixture({
      seededSession: session,
      seededOutbox: row,
      skillRevisions: revisions,
      skillConfirms: new Map([[SKILL_ID, REVISION]]),
      skillPrepare: prepare,
    });
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    try {
      socket.send(hello(fixture.agentA.agent.id));
      await vi.waitFor(() =>
        expect(
          messages.some(
            (message) => (message.command as { kind?: string } | undefined)?.kind === 'prompt',
          ),
        ).toBe(true),
      );
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      socket.close();
    }
  });
});

// #375 acceptance round 2 — the replay/live handoff. A prompt A committed
// while the agent was stopped is pending when the socket registers; the
// hello replay is held while a second prompt B commits. B must not be sent
// directly (the host would run it before A): it stays in the outbox and the
// drain delivers A then B, once each.
describe('session channel — replay/live ordering (#375)', () => {
  interface OrderingFixture {
    app: FastifyInstance;
    service: ReturnType<typeof createSessionService>;
    memory: ReturnType<typeof createMemorySessions>;
    agent: Agent;
    agentId: string;
    sessionId: string;
    url: string;
    registry: ReturnType<typeof createChannelRegistry>;
    /** Resolves when the hello's first outbox read starts (and is held). */
    firstRead: Promise<void>;
    release(): void;
    setProjection(status: AgentStatus): void;
    /** #374 (fix r10) — the accept's wake outcome for the next messages. */
    setWake(intent: { status: AgentStatus; wrote: boolean; stopClaimed: boolean }): void;
    /** #462 — a stop dispatch in flight: the ordered drain must hold. */
    setStopPending(value: boolean): void;
    message(text: string): ReturnType<ReturnType<typeof createSessionService>['message']>;
  }

  const AGENT_ID = 'a0000000-0000-4000-8000-000000000001';
  const SESSION_ID = '11111111-1111-4111-8111-111111111111';

  async function createOrderingFixture(): Promise<OrderingFixture> {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    let clock = Date.parse('2026-12-04T00:00:00.000Z');
    let projection: AgentStatus = 'off';
    const memory = createMemorySessions({
      now: () => (clock += 1000),
      // #374 (fix r8) — the accept's decision is the append's locked
      // projection, the same value the cancel pre-check reads.
      agentStatusOf: () => projection,
    });
    await memory.api.create(
      { id: SESSION_ID, agentId: AGENT_ID, createdBy: 'owner-sub' },
      {
        agentId: AGENT_ID,
        sessionId: SESSION_ID,
        kind: 'session_new',
        payload: { kind: 'session_new', sessionId: SESSION_ID },
        createdBy: 'owner-sub',
      },
    );
    // The session's own create command is delivered; this fixture tests
    // prompts only.
    for (const row of memory.outbox) {
      memory.markDelivered(AGENT_ID, row.id);
    }

    const firstReadStarted = deferred<void>();
    const gate = deferred<void>();
    let reads = 0;
    const outboxStore: SessionOutboxStore = {
      async listPendingSessions(agentId) {
        return memory.outboxStore.listPendingSessions(agentId);
      },
      async listUndelivered(agentId, sessionId, limit, after) {
        // Snapshot BEFORE the gate: a command committed while it is held is
        // not in this pass and must arrive through the drain's retry. `after`
        // is the page keyset the channel walked to.
        const rows = await memory.outboxStore.listUndelivered(agentId, sessionId, limit, after);
        reads += 1;
        if (reads === 1) {
          firstReadStarted.resolve();
          await gate.promise;
        }
        return rows;
      },
      async markDelivered(agentId, id) {
        return memory.markDelivered(agentId, id);
      },
    };

    const registry = createChannelRegistry();
    let stopPending = false;
    let wake: { status: AgentStatus; wrote: boolean; stopClaimed: boolean } = {
      status: 'starting',
      wrote: true,
      stopClaimed: false,
    };
    const service = createSessionService({
      stores: memory.api,
      bus: createSessionBus(),
      channels: registry,
      projectionOf: async () => projection,
      wakeAgent: async () => wake,
      wakeTimeoutMs: 60_000,
      log: { warn() {} },
    });

    const deps: SessionChannelDeps = {
      store,
      keyStore: {
        async get(agentId: string): Promise<ChannelKeyRow | undefined> {
          if (agentId !== AGENT_ID) return undefined;
          return {
            agentId,
            keySha256: sha256(SECRET),
            generation: 1,
            createdAt: '2026-12-04T00:00:00.000Z',
            updatedAt: '2026-12-04T00:00:00.000Z',
          };
        },
        async upsert(): Promise<ChannelKeyRow> {
          throw new Error('not used by the endpoint');
        },
      },
      sessionStore: memory.sessionStore,
      eventStore: memory.eventStore,
      outboxStore,
      skillInstalls: memory.skillInstalls,
      frameRate: 1000,
      permissionTimeoutS: 300,
      sessionResumeSupported: async () => false,
      drainGuard: async (_agentId, run) => {
        if (stopPending) return 'stopped' as const;
        await run();
        return 'ran' as const;
      },
      upsertSession: async () => undefined,
      clearSession: async () => undefined,
      upgradeRoutes: [] as UpgradeRoute[],
      log: { info() {}, warn() {}, error() {} } satisfies ChannelLog,
      registry,
    };

    const app = Fastify();
    registerSessionChannelRoutes(deps);
    installUpgradeDispatcher(app, deps.upgradeRoutes, { allowedOrigin: TEST_PUBLIC_URL });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    return {
      app,
      service,
      memory,
      agent: agentA,
      agentId: agentA.id,
      sessionId: SESSION_ID,
      url: `ws://127.0.0.1:${port}/agent-channel/${AGENT_ID}`,
      registry,
      firstRead: firstReadStarted.promise,
      release: () => gate.resolve(),
      setProjection(status) {
        projection = status;
      },
      setWake(intent) {
        wake = intent;
      },
      setStopPending(value) {
        stopPending = value;
      },
      message: (text) =>
        service.message({
          agent: agentA,
          sessionId: SESSION_ID,
          text,
          author: { sub: 'owner-sub', name: 'owner' },
          caller: { sub: 'owner-sub', groups: [], admin: false },
        }),
    };
  }

  const commandsOf = (messages: Array<Record<string, unknown>>) =>
    messages.filter((message) => message.type === 'command');

  it('delivers A then B exactly once when B commits during the hello replay', async () => {
    const f = await createOrderingFixture();
    const socket = await open(f.url, { secret: SECRET });
    const messages: Array<Record<string, unknown>> = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    try {
      // A: committed while stopped — a durable outbox row, no channel.
      const a = await f.message('one');
      expect(a.ok).toBe(true);
      expect(f.registry.has(f.agentId)).toBe(false);

      socket.send(hello(f.agentId));
      await f.firstRead; // registered, first backlog read held
      expect(f.registry.has(f.agentId)).toBe(true);

      // B: commits in the replay window. The flush path must queue it (the
      // channel is not ready) instead of sending it ahead of A.
      f.setProjection('starting');
      const b = await f.message('two');
      expect(b.ok).toBe(true);
      expect(commandsOf(messages)).toEqual([]);

      f.release();
      await vi.waitFor(() => expect(commandsOf(messages)).toHaveLength(2));
      const commands = commandsOf(messages);
      const prompts = f.memory.outbox.filter((row) => row.payload.kind === 'prompt');
      expect(commands.map((command) => command.id)).toEqual([prompts[0]?.id, prompts[1]?.id]);
      expect(
        commands.map((command) => (command.command as { kind: string; text?: string }).text),
      ).toEqual(['one', 'two']);
      expect(new Set(commands.map((command) => command.id)).size).toBe(2);

      for (const command of commands) {
        socket.send(JSON.stringify({ type: 'command_ack', id: command.id }));
      }
      await vi.waitFor(() => expect(prompts.every((row) => row.deliveredAt !== null)).toBe(true));
      // The prompt rows committed before their first send and the ack is
      // agent-scoped: the same one-shot flip the host retries against.
      expect(f.memory.markDelivered(f.agentId, prompts[0]?.id ?? '')).toBe(false);
    } finally {
      socket.close();
      await f.app.close();
    }
  });

  it('a post-wake drain request delivers a queued prompt with no second hello (#374 fix r10)', async () => {
    const f = await createOrderingFixture();
    const socket = await open(f.url, { secret: SECRET });
    const messages: Array<Record<string, unknown>> = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    try {
      // ONE hello for the whole test. The first prompt is queued before it
      // and rides the hello replay.
      const first = await f.message('one');
      expect(first.ok).toBe(true);
      socket.send(hello(f.agentId));
      await f.firstRead;
      f.release();
      await vi.waitFor(() => expect(commandsOf(messages)).toHaveLength(1));
      // Retire the replayed row first: an un-ACKed row is legitimately
      // re-offered by any later walk (the host deduplicates by id), and this
      // test asserts the drain's own delivery, not the replay overlap.
      const firstId = commandsOf(messages)[0]?.id as string;
      socket.send(JSON.stringify({ type: 'command_ack', id: firstId }));
      const firstRow = f.memory.outbox.find((row) => row.id === firstId);
      await vi.waitFor(() => expect(firstRow?.deliveredAt).not.toBeNull());
      // The wakeable accept: a stopping projection, and the wake restores
      // running on the same sandbox (no claim, no restart, no hello). The
      // accept must ask this channel for the ordered walk itself.
      f.setProjection('stopping');
      f.setWake({ status: 'running', wrote: true, stopClaimed: false });
      const second = await f.message('two');
      expect(second.ok).toBe(true);
      await vi.waitFor(() => expect(commandsOf(messages)).toHaveLength(2));
      const commands = commandsOf(messages);
      expect(
        commands.map((command) => (command.command as { kind: string; text?: string }).text),
      ).toEqual(['one', 'two']);
      expect(new Set(commands.map((command) => command.id)).size).toBe(2);
    } finally {
      socket.close();
      await f.app.close();
    }
  });

  it('a reconnect hello holds the backlog while a stop dispatch is in flight (#462)', async () => {
    const f = await createOrderingFixture();
    // The reconciler wrote its stop token: the old host is being retired, so
    // even its reconnect hello must not receive the queued prompt.
    f.setStopPending(true);
    expect((await f.message('one')).ok).toBe(true);
    const socket = await open(f.url, { secret: SECRET });
    const messages: Array<Record<string, unknown>> = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    try {
      socket.send(hello(f.agentId));
      // Give the hello's drain every chance to run; it must read no outbox.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(commandsOf(messages)).toEqual([]);
      // The stop aborted; its finish cleared the token and the loop asks for
      // the ordered walk. Only now may the prompt go out on this socket.
      f.setStopPending(false);
      f.registry.requestDrain(f.agentId);
      await f.firstRead;
      f.release();
      await vi.waitFor(() => expect(commandsOf(messages)).toHaveLength(1));
      const delivered = commandsOf(messages)[0]?.command as { text?: string } | undefined;
      expect(delivered?.text).toBe('one');
    } finally {
      socket.close();
      await f.app.close();
    }
  });

  it('keeps a burst committed during the replay in commit order', async () => {
    const f = await createOrderingFixture();
    const socket = await open(f.url, { secret: SECRET });
    const messages: Array<Record<string, unknown>> = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    try {
      expect((await f.message('one')).ok).toBe(true);
      socket.send(hello(f.agentId));
      await f.firstRead;
      f.setProjection('starting');
      for (const text of ['two', 'three']) {
        expect((await f.message(text)).ok).toBe(true);
      }
      expect(commandsOf(messages)).toEqual([]);

      f.release();
      await vi.waitFor(() => expect(commandsOf(messages)).toHaveLength(3));
      const commands = commandsOf(messages);
      const prompts = f.memory.outbox.filter((row) => row.payload.kind === 'prompt');
      expect(commands.map((command) => command.id)).toEqual(prompts.map((row) => row.id));
      expect(
        commands.map((command) => (command.command as { kind: string; text?: string }).text),
      ).toEqual(['one', 'two', 'three']);
      // Exactly once each: the retry pass re-listed the unacked rows and
      // skipped every id it had already sent.
      expect(new Set(commands.map((command) => command.id)).size).toBe(3);
    } finally {
      socket.close();
      await f.app.close();
    }
  });

  it('drains every page before a live prompt may follow the backlog', async () => {
    const f = await createOrderingFixture();
    const socket = await open(f.url, { secret: SECRET });
    const messages: Array<Record<string, unknown>> = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    try {
      // A full page plus one: a drain that stopped at the first page left
      // the current row unsent and turned the socket ready, so a live
      // prompt could overtake it.
      for (let i = 1; i <= 1001; i += 1) {
        expect((await f.message(`q${i}`)).ok).toBe(true);
      }
      socket.send(hello(f.agentId));
      await f.firstRead; // page one is held from here
      f.setProjection('starting');
      // Committed while the first page is in flight: the registry must
      // refuse the direct send and the drain must still deliver it last.
      expect((await f.message('live')).ok).toBe(true);
      f.release();
      await vi.waitFor(() => expect(commandsOf(messages)).toHaveLength(1002), { timeout: 10_000 });

      // A prompt committed after the drain follows the whole backlog: the
      // socket could only accept it because the drain marked ready at its end.
      expect((await f.message('after')).ok).toBe(true);
      await vi.waitFor(() => expect(commandsOf(messages)).toHaveLength(1003), { timeout: 10_000 });

      const commands = commandsOf(messages);
      expect(
        commands.map((command) => (command.command as { kind: string; text?: string }).text),
      ).toEqual([...Array.from({ length: 1001 }, (_, i) => `q${i + 1}`), 'live', 'after']);
      expect(new Set(commands.map((command) => command.id)).size).toBe(1003);

      for (const command of commands) {
        socket.send(JSON.stringify({ type: 'command_ack', id: command.id }));
      }
      const prompts = f.memory.outbox.filter((row) => row.payload.kind === 'prompt');
      expect(prompts).toHaveLength(1003);
      await vi.waitFor(() => expect(prompts.every((row) => row.deliveredAt !== null)).toBe(true));
      // One-shot: a replayed ACK for an already delivered row is a no-op.
      expect(f.memory.markDelivered(f.agentId, prompts[0]?.id ?? '')).toBe(false);
    } finally {
      socket.close();
      await f.app.close();
    }
  });

  it('keeps a burst committed at the page boundary in commit order', async () => {
    const f = await createOrderingFixture();
    const socket = await open(f.url, { secret: SECRET });
    const messages: Array<Record<string, unknown>> = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    try {
      // Exactly one full page: the burst lands after the cursor, so only the
      // page-by-page walk can see it — a re-read of page one cannot.
      for (let i = 1; i <= 1000; i += 1) {
        expect((await f.message(`q${i}`)).ok).toBe(true);
      }
      socket.send(hello(f.agentId));
      await f.firstRead;
      f.setProjection('starting');
      for (const text of ['b1', 'b2', 'b3']) {
        expect((await f.message(text)).ok).toBe(true);
      }
      expect(commandsOf(messages)).toEqual([]);

      f.release();
      await vi.waitFor(() => expect(commandsOf(messages)).toHaveLength(1003), { timeout: 10_000 });
      const commands = commandsOf(messages);
      expect(
        commands.map((command) => (command.command as { kind: string; text?: string }).text),
      ).toEqual([...Array.from({ length: 1000 }, (_, i) => `q${i + 1}`), 'b1', 'b2', 'b3']);
      expect(new Set(commands.map((command) => command.id)).size).toBe(1003);
    } finally {
      socket.close();
      await f.app.close();
    }
  });

  // The late-commit interleaving (a prompt accepted first whose transaction
  // commits behind the first-page snapshot, with the later acceptance
  // queued on the session row lock) needs two live PostgreSQL transactions;
  // it lives in `session-store.integration.test.ts` (#375 acceptance fix).
});

// #376 — the connect gate. After the resume acks the console sends ONE
// synthesized command (never an outbox row) for the agent's most recently
// active resumable session and holds the outbox drain until its ack, so a
// queued prompt can never reach a fresh host before the load.
describe('session channel — resume gate (#376)', () => {
  const GATE_SESSION = 's0000000-0000-4000-8000-0000000000a1';
  const OTHER_SESSION = 's0000000-0000-4000-8000-0000000000a2';

  function outboxRow(agentId: string, sessionId: string, text = 'queued question'): OutboxRow {
    return {
      id: 'c0000000-0000-4000-8000-0000000000b1',
      agentId,
      sessionId,
      kind: 'prompt',
      payload: { kind: 'prompt', sessionId, text },
      createdBy: 'owner-sub',
      acceptSeq: 1,
      createdAt: '2026-12-04T00:00:00.000Z',
      deliveredAt: null,
    };
  }

  function resumeSession(
    agentId: string,
    id: string,
    harnessSessionId: string | null,
    lastSeq = 0,
  ): SessionRow {
    const row = sessionRow(agentId, id, lastSeq);
    row.harnessSessionId = harnessSessionId;
    return row;
  }

  function collect(socket: WebSocket): Array<Record<string, unknown>> {
    const messages: Array<Record<string, unknown>> = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    return messages;
  }

  it('sends one session_load before the drain when the catalog supports resume', async () => {
    fixture = await createFixture({ resumeSupported: true });
    const session = resumeSession(fixture.agentA.agent.id, GATE_SESSION, 'ses_stored', 3);
    fixture.sessions.set(session.id, session);
    const row = outboxRow(fixture.agentA.agent.id, session.id);
    fixture.outbox.push(row);
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages = collect(socket);
    try {
      socket.send(hello(fixture.agentA.agent.id));
      await vi.waitFor(() => expect(messages.length).toBeGreaterThanOrEqual(2));
      expect(messages[0]).toMatchObject({ type: 'ack', sessionId: session.id, upTo: 3 });
      const gate = messages[1] as { id: string; command: Record<string, unknown> };
      expect(gate).toMatchObject({
        type: 'command',
        command: {
          kind: 'session_load',
          sessionId: session.id,
          harnessSessionId: 'ses_stored',
        },
      });
      // The gate is synthesized, not an outbox row, and the drain has not
      // read the outbox yet.
      expect(gate.id).not.toBe(row.id);
      expect(fixture.outboxReads()).toBe(0);
      expect(row.deliveredAt).toBeNull();

      socket.send(JSON.stringify({ type: 'command_ack', id: gate.id }));
      await vi.waitFor(() => expect(messages.some((message) => message.id === row.id)).toBe(true));
      expect(fixture.outboxReads()).toBeGreaterThan(0);
      const gateIndex = messages.findIndex((message) => message.id === gate.id);
      const promptIndex = messages.findIndex((message) => message.id === row.id);
      expect(promptIndex).toBeGreaterThan(gateIndex);
      expect(row.deliveredAt).toBeNull();
    } finally {
      socket.close();
    }
  });

  it('asks for a new session with continuesFrom when the catalog declines resume', async () => {
    fixture = await createFixture({ resumeSupported: false });
    const session = resumeSession(fixture.agentA.agent.id, GATE_SESSION, 'ses_stored');
    fixture.sessions.set(session.id, session);
    const row = outboxRow(fixture.agentA.agent.id, session.id);
    fixture.outbox.push(row);
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages = collect(socket);
    try {
      socket.send(hello(fixture.agentA.agent.id));
      await vi.waitFor(() => expect(messages.length).toBeGreaterThanOrEqual(2));
      const gate = messages[1] as { id: string; command: Record<string, unknown> };
      expect(gate).toMatchObject({
        type: 'command',
        command: { kind: 'session_new', sessionId: session.id, continuesFrom: 'ses_stored' },
      });
      expect(fixture.outboxReads()).toBe(0);
      socket.send(JSON.stringify({ type: 'command_ack', id: gate.id }));
      await vi.waitFor(() => expect(messages.some((message) => message.id === row.id)).toBe(true));
    } finally {
      socket.close();
    }
  });

  it('sends no gate command when the most recent session has no harness id', async () => {
    fixture = await createFixture({ resumeSupported: true });
    const session = resumeSession(fixture.agentA.agent.id, GATE_SESSION, null);
    fixture.sessions.set(session.id, session);
    const row: OutboxRow = {
      ...outboxRow(fixture.agentA.agent.id, session.id),
      id: 'c0000000-0000-4000-8000-0000000000b2',
      kind: 'session_new',
      payload: { kind: 'session_new', sessionId: session.id },
    };
    fixture.outbox.push(row);
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages = collect(socket);
    try {
      socket.send(hello(fixture.agentA.agent.id));
      await vi.waitFor(() => expect(messages.length).toBeGreaterThanOrEqual(2));
      expect(messages[0]).toMatchObject({ type: 'ack', sessionId: session.id, upTo: 0 });
      // The queued session_new arrives directly: there is nothing to load.
      expect(messages[1]).toMatchObject({ type: 'command', id: row.id });
      const commandIds = messages
        .filter((message) => message.type === 'command')
        .map((message) => message.id);
      expect(commandIds).toEqual([row.id]);
    } finally {
      socket.close();
    }
  });

  it('sends no gate command for an ended or content-deleted session', async () => {
    fixture = await createFixture({ resumeSupported: true });
    const ended = resumeSession(fixture.agentA.agent.id, GATE_SESSION, 'ses_ended');
    ended.state = 'ended';
    const purged = resumeSession(fixture.agentA.agent.id, OTHER_SESSION, 'ses_purged');
    purged.contentDeletedAt = '2026-12-04T00:00:00.000Z';
    fixture.sessions.set(ended.id, ended);
    fixture.sessions.set(purged.id, purged);
    const row = outboxRow(fixture.agentA.agent.id, ended.id);
    fixture.outbox.push(row);
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages = collect(socket);
    try {
      socket.send(hello(fixture.agentA.agent.id));
      await vi.waitFor(() => expect(messages.length).toBeGreaterThanOrEqual(3));
      const commandIds = messages
        .filter((message) => message.type === 'command')
        .map((message) => message.id);
      expect(commandIds).toEqual([row.id]);
      expect(fixture.outboxReads()).toBeGreaterThan(0);
    } finally {
      socket.close();
    }
  });

  it('targets the most recently active eligible session', async () => {
    fixture = await createFixture({ resumeSupported: true });
    const older = resumeSession(fixture.agentA.agent.id, GATE_SESSION, 'ses_older', 1);
    older.lastEventAt = '2026-12-04T01:00:00.000Z';
    const newer = resumeSession(fixture.agentA.agent.id, OTHER_SESSION, 'ses_newer', 1);
    newer.lastEventAt = '2026-12-04T02:00:00.000Z';
    const tie = resumeSession(
      fixture.agentA.agent.id,
      's0000000-0000-4000-8000-0000000000a3',
      'ses_tie',
      5,
    );
    tie.lastEventAt = '2026-12-04T02:00:00.000Z';
    for (const session of [older, newer, tie]) {
      fixture.sessions.set(session.id, session);
    }
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages = collect(socket);
    try {
      socket.send(hello(fixture.agentA.agent.id));
      await vi.waitFor(() => expect(messages.length).toBeGreaterThanOrEqual(4));
      const gate = messages.find((message) => message.type === 'command' && 'command' in message);
      expect(gate).toMatchObject({
        command: {
          kind: 'session_load',
          sessionId: tie.id,
          harnessSessionId: 'ses_tie',
        },
      });
    } finally {
      socket.close();
    }
  });

  it('fails open to the drain when the gate ack never arrives', async () => {
    fixture = await createFixture({ resumeSupported: true, resumeGateTimeoutMs: 20 });
    const session = resumeSession(fixture.agentA.agent.id, GATE_SESSION, 'ses_stored');
    fixture.sessions.set(session.id, session);
    const row = outboxRow(fixture.agentA.agent.id, session.id);
    fixture.outbox.push(row);
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages = collect(socket);
    try {
      socket.send(hello(fixture.agentA.agent.id));
      await vi.waitFor(() =>
        expect(
          messages.some((message) => message.type === 'command' && message.id === row.id),
        ).toBe(true),
      );
      await vi.waitFor(() =>
        expect(fixture?.logs.some((line) => line.includes('resume gate timed out'))).toBe(true),
      );
      const line = fixture.logs.find((entry) => entry.includes('resume gate timed out')) ?? '';
      expect(line).toContain(session.id);
      expect(line).not.toContain('ses_stored');
      expect(line).not.toContain('queued question');
    } finally {
      socket.close();
    }
  });

  it('a started event carrying continuesFrom replaces the stored harness id', async () => {
    fixture = await createFixture();
    const session = resumeSession(fixture.agentA.agent.id, GATE_SESSION, 'ses_old');
    fixture.sessions.set(session.id, session);
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages = collect(socket);
    try {
      socket.send(hello(fixture.agentA.agent.id));
      await vi.waitFor(() => expect(messages.length).toBeGreaterThanOrEqual(2));
      socket.send(
        JSON.stringify({
          type: 'event',
          event: {
            sessionId: session.id,
            hostEventId: 'marker-1',
            at: '2026-12-04T00:00:01.000Z',
            type: 'lifecycle',
            payload: {
              state: 'started',
              harnessSessionId: 'ses_new',
              continuesFrom: 'ses_old',
            },
          },
        }),
      );
      await vi.waitFor(() =>
        expect(messages.some((message) => message.hostEventId === 'marker-1')).toBe(true),
      );
      expect(fixture.sessions.get(session.id)?.harnessSessionId).toBe('ses_new');
      expect(
        fixture.published.some(
          (event) =>
            event.type === 'lifecycle' &&
            event.payload.state === 'started' &&
            event.payload.continuesFrom === 'ses_old',
        ),
      ).toBe(true);

      // A started WITHOUT continuesFrom keeps the first-wins bind: a replayed
      // create-route echo can never clobber the replacement.
      socket.send(
        JSON.stringify({
          type: 'event',
          event: {
            sessionId: session.id,
            hostEventId: 'marker-2',
            at: '2026-12-04T00:00:02.000Z',
            type: 'lifecycle',
            payload: { state: 'started', harnessSessionId: 'ses_other' },
          },
        }),
      );
      await vi.waitFor(() =>
        expect(messages.some((message) => message.hostEventId === 'marker-2')).toBe(true),
      );
      expect(fixture.sessions.get(session.id)?.harnessSessionId).toBe('ses_new');
    } finally {
      socket.close();
    }
  });

  it('the gate command never carries stored prompt text', async () => {
    fixture = await createFixture({ resumeSupported: true });
    const session = resumeSession(fixture.agentA.agent.id, GATE_SESSION, 'ses_stored');
    fixture.sessions.set(session.id, session);
    const row = outboxRow(fixture.agentA.agent.id, session.id, 'TOP-SECRET-PROMPT');
    fixture.outbox.push(row);
    const socket = await open(fixture.url(fixture.agentA.agent.id), { secret: SECRET });
    const messages = collect(socket);
    try {
      socket.send(hello(fixture.agentA.agent.id));
      await vi.waitFor(() => expect(messages.length).toBeGreaterThanOrEqual(2));
      const gate = messages[1] as { id: string; command: { kind: string } };
      expect(['session_load', 'session_new']).toContain(gate.command.kind);
      expect(JSON.stringify(messages.slice(0, 2))).not.toContain('TOP-SECRET-PROMPT');
      socket.send(JSON.stringify({ type: 'command_ack', id: gate.id }));
      await vi.waitFor(() => expect(messages.some((message) => message.id === row.id)).toBe(true));
      expect(JSON.stringify(messages.find((message) => message.id === row.id))).toContain(
        'TOP-SECRET-PROMPT',
      );
    } finally {
      socket.close();
    }
  });
});

describe('session channel — file frames (#379)', () => {
  function fileBroker(): {
    calls: {
      supported: Array<[string, boolean]>;
      aborted: string[];
      owns: boolean;
      handled: number;
    };
    files: FileTransfers;
  } {
    const calls = {
      supported: [] as Array<[string, boolean]>,
      aborted: [] as string[],
      owns: true,
      handled: 0,
    };
    const files: FileTransfers = {
      limits: { maxBytes: 1024, maxPerRequest: 20, ratePerMinute: 60 },
      supports: () => true,
      setSupported(agentId, supported) {
        calls.supported.push([agentId, supported]);
      },
      startUpload: async () => ({ ok: false, code: 'unavailable' }),
      startDownload: async () => ({ ok: false, code: 'unavailable' }),
      startExport: async () => ({ ok: false, code: 'unavailable' }),
      startImport: async () => ({ ok: false, code: 'unavailable' }),
      list: async () => ({ ok: true, value: { entries: [], truncated: false } }),
      handleFrame: () => {
        calls.handled += 1;
        return true;
      },
      ownsTransfer: () => calls.owns,
      abortAgent(agentId) {
        calls.aborted.push(agentId);
      },
    };
    return { calls, files };
  }

  const helloWithFeatures = (agentId: string): string =>
    JSON.stringify({
      type: 'hello',
      protocol: SESSION_PROTOCOL_VERSION,
      agentId,
      features: ['files'],
    });

  it('a hello carrying features marks the agent file-capable and a replacement aborts its transfer', async () => {
    const broker = fileBroker();
    fixture = await createFixture({ files: broker.files });
    const agentId = fixture.agentA.agent.id;
    const first = await open(fixture.url(agentId), { secret: SECRET });
    try {
      first.send(helloWithFeatures(agentId));
      await vi.waitFor(() => expect(broker.calls.supported).toEqual([[agentId, true]]));
      const second = await open(fixture.url(agentId), { secret: SECRET });
      try {
        // The successor carries no features: the replacement aborts the old
        // transfer and clears support.
        second.send(hello(agentId));
        await vi.waitFor(() => expect(broker.calls.aborted).toEqual([agentId]));
        await vi.waitFor(() => expect(broker.calls.supported.at(-1)).toEqual([agentId, false]));
      } finally {
        second.close();
      }
    } finally {
      first.close();
    }
  });

  it('file_chunk frames are refunded only while a matching download is active', async () => {
    const broker = fileBroker();
    fixture = await createFixture({ frameRate: 1, files: broker.files });
    const agentId = fixture.agentA.agent.id;
    const chunk = JSON.stringify({
      type: 'file_chunk',
      transferId: 'file-1',
      chunkIndex: 0,
      data: 'aGk=',
    });

    // A matching transfer: eight chunks (four times the 2-frame burst) are
    // all refunded, so the channel survives to answer the next frame with
    // the PROTOCOL close (4410), never the rate-limit one (4412).
    const matched = await open(fixture.url(agentId), { secret: SECRET });
    try {
      matched.send(helloWithFeatures(agentId));
      for (let index = 0; index < 8; index += 1) {
        matched.send(chunk);
      }
      matched.send(JSON.stringify({ type: 'not_a_frame' }));
      expect(await nextClose(matched)).toBe(SESSION_CLOSE_PROTOCOL);
      expect(broker.calls.handled).toBeGreaterThanOrEqual(8);
    } finally {
      matched.close();
    }

    // No matching transfer: the same burst trips 4412.
    broker.calls.owns = false;
    const unmatched = await open(fixture.url(agentId), { secret: SECRET });
    try {
      unmatched.send(hello(agentId));
      const closed = nextClose(unmatched);
      unmatched.send(chunk);
      unmatched.send(chunk);
      expect(await closed).toBe(SESSION_CLOSE_RATE_LIMIT);
    } finally {
      unmatched.close();
    }
  });

  // #488 — the defect: a host file result with no pending request (a late
  // answer after the route timed out or the send was refused) closed the
  // channel with 4410. The real broker must consume it; the chat, the
  // terminals and every file route stay live.
  it('consumes a host file result with no pending request instead of closing 4410 (#488)', async () => {
    const brokerLogs: string[] = [];
    const files = createFileTransfers({
      send: async () => true,
      limits: { maxBytes: 1024, maxPerRequest: 20, ratePerMinute: 60 },
      log: (fields, message) => {
        brokerLogs.push(`${message} ${fields.code} ${fields.frameType ?? ''}`);
      },
    });
    fixture = await createFixture({ files });
    const agentId = fixture.agentA.agent.id;
    const session = sessionRow(agentId, 's0000000-0000-4000-8000-0000000000f4', 0);
    fixture.sessions.set(session.id, session);
    const socket = await open(fixture.url(agentId), { secret: SECRET });
    let closed: number | undefined;
    socket.on('close', (code) => {
      closed = code;
    });
    try {
      socket.send(helloWithFeatures(agentId));
      // The resume ack proves the channel is up before the stale frames.
      expect(await nextMessage(socket)).toMatchObject({ type: 'ack', sessionId: session.id });
      socket.send(
        JSON.stringify({
          type: 'file_list_result',
          requestId: randomUUID(),
          ok: true,
          entries: [],
        }),
      );
      socket.send(
        JSON.stringify({ type: 'file_result', transferId: randomUUID(), ok: false, code: 'io' }),
      );
      socket.send(JSON.stringify({ type: 'file_end', transferId: randomUUID() }));
      // A normal event still flows, which it cannot after a 4410 close.
      socket.send(
        JSON.stringify({
          type: 'event',
          event: {
            sessionId: session.id,
            hostEventId: 'host-488',
            at: '2026-12-08T00:00:00.000Z',
            type: 'status',
            payload: { state: 'idle' },
          },
        }),
      );
      expect(await nextMessage(socket)).toMatchObject({
        type: 'ack',
        sessionId: session.id,
        hostEventId: 'host-488',
      });
      expect(closed).toBeUndefined();
      expect(brokerLogs.filter((line) => line.includes('file_frame_stale'))).toHaveLength(3);
    } finally {
      socket.close();
    }
  });
});

// #381 (M27 acceptance) / #271 — the hello resync sends the current remote to
// a memory-declaring host, and a NULL reset when none is configured: a clear
// on another replica deletes the row while the host process keeps its cached
// remote across a channel reconnect, and only the null frame stops it. A host
// WITHOUT the memory feature is never sent the frame (older carriers close on
// it); `helloWithMemory` is the capability gate every case below exercises.
describe('session channel — memory remote resync (#381)', () => {
  type Remote = { url: string; credentialName: string | null };

  function collectFrames(socket: WebSocket): Array<Record<string, unknown>> {
    const messages: Array<Record<string, unknown>> = [];
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    return messages;
  }

  const helloWithMemory = (agentId: string): string =>
    JSON.stringify({
      type: 'hello',
      protocol: SESSION_PROTOCOL_VERSION,
      agentId,
      features: ['memory'],
    });

  const remoteFrames = (messages: Array<Record<string, unknown>>) =>
    messages.filter((message) => message.type === 'memory_remote_set');

  /** Yields one macrotask turn: every microtask continuation of the resolved
   *  `memoryRemoteConfig` promise has run by the time it settles. */
  const nextTurn = async (): Promise<void> => {
    const turn = deferred<void>();
    setImmediate(() => turn.resolve());
    await turn.promise;
  };

  const resetCases: Array<{ label: string; value: Remote | undefined }> = [
    // No row — also the "cleared" case: migration 039 clears by DELETE.
    { label: 'no remote row', value: undefined },
    { label: 'an empty URL', value: { url: '', credentialName: null } },
  ];
  for (const { label, value } of resetCases) {
    it(`${label} sends the NULL memory_remote_set at hello`, async () => {
      const remote = deferred<Remote | undefined>();
      let requested = false;
      fixture = await createFixture({
        memoryRemoteConfig: () => {
          requested = true;
          return remote.promise;
        },
      });
      const agentId = fixture.agentA.agent.id;
      const socket = await open(fixture.url(agentId), { secret: SECRET });
      const messages = collectFrames(socket);
      try {
        socket.send(helloWithMemory(agentId));
        await vi.waitFor(() => expect(requested).toBe(true));
        remote.resolve(value);
        await nextTurn();
        // The close flushes anything the channel wrote before it (TCP order),
        // so a would-be frame can never arrive after this assertion.
        const closed = nextClose(socket);
        socket.close();
        await closed;
        expect(remoteFrames(messages)).toEqual([
          { type: 'memory_remote_set', url: null, credentialName: null },
        ]);
        // Nothing else is due either: no sessions and no skills to deliver.
        expect(messages).toHaveLength(1);
      } finally {
        socket.close();
      }
    });
  }

  it('a configured remote is sent exactly once with its URL and credential name', async () => {
    const remote: Remote = {
      url: 'https://git.example.com/team/memory.git',
      credentialName: 'memory-push-token',
    };
    fixture = await createFixture({ memoryRemoteConfig: async () => remote });
    const agentId = fixture.agentA.agent.id;
    const socket = await open(fixture.url(agentId), { secret: SECRET });
    const messages = collectFrames(socket);
    try {
      socket.send(helloWithMemory(agentId));
      await vi.waitFor(() => expect(remoteFrames(messages)).toHaveLength(1));
      expect(remoteFrames(messages)[0]).toMatchObject({
        type: 'memory_remote_set',
        url: remote.url,
        credentialName: remote.credentialName,
      });
    } finally {
      socket.close();
    }
  });
});

describe('#381 — the memory credential reply is scoped to the configured remote', () => {
  type Remote = { url: string; credentialName: string | null } | undefined;
  const CONFIGURED_URL = 'https://git.example.test/memory.git';
  async function ask(
    remote: () => Promise<Remote>,
    credentialName: string,
    url = CONFIGURED_URL,
  ): Promise<{
    reply: Record<string, unknown>;
    calls: Array<{ agentId: string; name: string }>;
  }> {
    const calls: Array<{ agentId: string; name: string }> = [];
    fixture = await createFixture({
      memoryRemote: remote,
      memoryCredential: (agentId, name) => {
        calls.push({ agentId, name });
        return 'relayed-secret';
      },
    });
    const agentId = fixture.agentA.agent.id;
    const socket = await open(fixture.url(agentId), { secret: SECRET });
    const frames = collectFrames(socket);
    try {
      socket.send(
        JSON.stringify({
          type: 'hello',
          protocol: SESSION_PROTOCOL_VERSION,
          agentId,
          features: ['memory'],
        }),
      );
      // The hello's remote projection settles before the request is sent.
      // #381 r3 — a channel with no configured (URL-bearing) remote sends no
      // `memory_remote_set` frame at all, so only wait for it when the remote
      // will produce one; otherwise let the hello settle on a tick.
      const resolved = await remote();
      if (resolved !== undefined && resolved.url.length > 0) {
        await frames.until((frame) => frame.type === 'memory_remote_set');
      } else {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      socket.send(
        JSON.stringify({
          type: 'memory_credential_request',
          requestId: randomUUID(),
          credentialName,
          url,
        }),
      );
      const reply = await frames.until((frame) => frame.type === 'memory_credential_reply');
      return { reply, calls };
    } finally {
      socket.close();
    }
  }

  it('answers the configured credential name with the relayed value', async () => {
    const { reply, calls } = await ask(
      async () => ({ url: CONFIGURED_URL, credentialName: 'memory-token' }),
      'memory-token',
    );
    expect(reply).toMatchObject({ type: 'memory_credential_reply', credential: 'relayed-secret' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe('memory-token');
  });

  it.each([
    [
      'another name',
      async () => ({ url: CONFIGURED_URL, credentialName: 'memory-token' }),
      'other-token',
    ],
    [
      'the same name in another case',
      async () => ({ url: CONFIGURED_URL, credentialName: 'Memory-Token' }),
      'memory-token',
    ],
    ['no configured remote', async () => undefined, 'memory-token'],
    [
      'a remote with an empty URL',
      async () => ({ url: '', credentialName: 'memory-token' }),
      'memory-token',
    ],
    [
      'a remote with no credential name',
      async () => ({ url: CONFIGURED_URL, credentialName: null }),
      'memory-token',
    ],
  ])('refuses %s without reading the relay', async (_label, remote, name) => {
    const { reply, calls } = await ask(remote, name);
    expect(reply.type).toBe('memory_credential_reply');
    expect('credential' in reply).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['a different URL', 'https://git.example.test/other.git'],
    ['a URL that only differs by a trailing slash', `${CONFIGURED_URL}/`],
  ])('refuses the same name for %s without reading the relay', async (_label, url) => {
    const { reply, calls } = await ask(
      async () => ({ url: CONFIGURED_URL, credentialName: 'memory-token' }),
      'memory-token',
      url,
    );
    expect(reply.type).toBe('memory_credential_reply');
    expect('credential' in reply).toBe(false);
    expect(calls).toHaveLength(0);
  });
});
