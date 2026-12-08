// #356 — the permission decision route and the timeout sweeper: the D-F
// authorization matrix, the offered-option check, first-decision-wins, the
// one-event/one-command/one-audit-line contract, the sweep's expiry and the
// invariant-9 guarantee (the request's description never leaves the payload).
//
// The compare-and-set lives in the store; this suite pins the route-level
// outcome over the in-memory double (`helpers/sessions.ts`, whose `decide`
// claims synchronously so it cannot double-decide). The real Postgres CAS and
// sweep race are `session-permission-store.integration.test.ts`.
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import type {
  Agent,
  AgentStatus,
  PermissionOption,
  SessionEvent,
  SessionEventDraft,
  SessionFrame,
} from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import { AUDIT_EVENTS, type AuditValue } from '../audit.js';
import { buildLoggerOptions } from '../logging.js';
import {
  type ChannelRegistry,
  createPermissionSweeper,
  createSessionBus,
  type PermissionSweeper,
  permissionSweepIntervalMs,
  type SessionBus,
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
import { TEST_ADMIN, testAuthDeps, withSession } from './helpers/auth.js';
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

function createFakeRegistry(order: string[]): {
  registry: ChannelRegistry;
  live: Set<string>;
  sent: Array<{ agentId: string; frame: SessionFrame }>;
} {
  const live = new Set<string>();
  const sent: Array<{ agentId: string; frame: SessionFrame }> = [];
  return {
    live,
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
        return live.has(agentId);
      },
      setExecuteAllowed() {},
      connectedSince() {
        return undefined;
      },
      send(agentId, frame) {
        if (!live.has(agentId)) return false;
        order.push(`send:${frame.type}`);
        sent.push({ agentId, frame });
        return true;
      },
      sendAsync(agentId, frame) {
        if (!live.has(agentId)) return Promise.resolve(false);
        order.push(`send:${frame.type}`);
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

interface PermissionFixture {
  app: FastifyInstance;
  memory: MemorySessions;
  live: Set<string>;
  sent: Array<{ agentId: string; frame: SessionFrame }>;
  publishes: SessionEvent[];
  order: string[];
  logs: CapturedLogs;
  auditLines: Array<Record<string, AuditValue>>;
  sweeper: PermissionSweeper;
  agentA: Agent;
  agentB: Agent;
  advance(ms: number): void;
}

async function createPermissionFixture(opts?: {
  permissionTimeoutS?: number;
}): Promise<PermissionFixture> {
  const store = createMemoryAgentStore();
  const { agentA, agentB } = await seedAgentFixture(store);
  const clock = { now: Date.parse('2026-12-04T00:00:00.000Z') };
  const memory = createMemorySessions({ now: () => clock.now });
  const busImpl = createSessionBus();
  const order: string[] = [];
  const publishes: SessionEvent[] = [];
  const bus: SessionBus = {
    publish(sessionId, event) {
      order.push(`publish:${event.seq}`);
      publishes.push(event);
      busImpl.publish(sessionId, event);
    },
    subscribe: (sessionId, listener) => busImpl.subscribe(sessionId, listener),
  };
  const fake = createFakeRegistry(order);
  const logs = captureLogger();
  const timeoutS = opts?.permissionTimeoutS ?? 300;
  const app = await createApp({
    auth: await testAuthDeps(),
    agents: {
      store,
      volumes: createFakeAgentVolumes(),
      limits: NO_AGENT_LIMIT,
      runtime: createFakeAgentRuntime({ statusOf: 'running' as AgentStatus }),
    },
    sessions: {
      ...memory,
      frameRate: 100,
      permissionTimeoutS: timeoutS,
      sessionResumeSupported: async () => false,
      drainGuard: async (_agentId, run) => {
        await run();
        return 'ran' as const;
      },
      upsertSession: async () => undefined,
      clearSession: async () => undefined,
      bus,
      registry: fake.registry,
      streamLimits: { maxPerAgent: 3, maxPerUser: 8 },
    },
    logger: buildLoggerOptions('info', logs.stream),
  });
  const auditLines: Array<Record<string, AuditValue>> = [];
  const sweeper = createPermissionSweeper({
    stores: memory.permissions,
    bus,
    channels: fake.registry,
    log: { warn() {} },
    audit: (fields) => auditLines.push(fields),
    timeoutS,
  });
  return {
    app,
    memory,
    live: fake.live,
    sent: fake.sent,
    publishes,
    order,
    logs,
    auditLines,
    sweeper,
    agentA,
    agentB,
    advance(ms) {
      clock.now += ms;
    },
  };
}

const sessionsUrl = (agentId: string): string => `/api/agents/${agentId}/sessions`;
const decisionUrl = (agentId: string, sessionId: string, requestId: string): string =>
  `/api/agents/${agentId}/sessions/${sessionId}/permissions/${encodeURIComponent(requestId)}`;

function expectError(body: unknown, code: string): void {
  expect(body).toMatchObject({ error: { code } });
}

async function createOwnerSession(f: PermissionFixture, agentId = f.agentA.id): Promise<string> {
  const res = await withSession(
    f.app,
    OWNER,
  )({
    method: 'POST',
    url: sessionsUrl(agentId),
    payload: { title: 'permissions' },
  });
  expect(res.statusCode).toBe(201);
  const created = res.json() as { id: string };
  return created.id;
}

/** Seed a `requested` permission event and its state row through the channel's
 *  one append path (the same call the channel makes). */
async function seedRequest(
  f: PermissionFixture,
  sessionId: string,
  opts?: {
    agentId?: string;
    requestId?: string;
    options?: PermissionOption[];
    description?: string;
    timeoutS?: number;
  },
): Promise<string> {
  const requestId = opts?.requestId ?? `req-${randomUUID()}`;
  const options = opts?.options ?? ['allow_once', 'allow_session', 'deny'];
  const agentId = opts?.agentId ?? f.agentA.id;
  const draft: SessionEventDraft = {
    sessionId,
    hostEventId: `host:${randomUUID()}`,
    type: 'permission',
    at: new Date().toISOString(),
    payload: {
      requestId,
      state: 'requested',
      options,
      ...(opts?.description === undefined ? {} : { description: opts.description }),
    },
  };
  await f.memory.eventStore.appendPermissionRequested(draft, {
    sessionId,
    agentId,
    requestId,
    options,
    timeoutS: opts?.timeoutS ?? 300,
  });
  return requestId;
}

function decidedEvents(f: PermissionFixture, sessionId: string): SessionEvent[] {
  return (f.memory.eventsBySession.get(sessionId) ?? []).filter(
    (event) => event.type === 'permission' && event.payload.state === 'decided',
  );
}

function expiredEvents(f: PermissionFixture, sessionId: string): SessionEvent[] {
  return (f.memory.eventsBySession.get(sessionId) ?? []).filter(
    (event) => event.type === 'permission' && event.payload.state === 'expired',
  );
}

function permissionCommands(f: PermissionFixture): Array<{ createdBy: string; payload: unknown }> {
  return f.memory.outbox
    .filter((row) => row.kind === 'permission_decision')
    .map((row) => ({ createdBy: row.createdBy, payload: row.payload }));
}

function auditLines(f: PermissionFixture): Array<Record<string, unknown>> {
  return f.logs
    .lines()
    .filter((line) => line.msg === 'audit' && line.event === AUDIT_EVENTS.sessionPermission);
}

describe('#356 permission decisions', () => {
  it('allow once: 200 { requestId, option, seq }, row decided, one event, one command, one audit line', async () => {
    const f = await createPermissionFixture();
    try {
      const sessionId = await createOwnerSession(f);
      const requestId = await seedRequest(f, sessionId);
      const res = await withSession(
        f.app,
        OWNER,
      )({
        method: 'POST',
        url: decisionUrl(f.agentA.id, sessionId, requestId),
        payload: { decision: 'allow_once' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { requestId: string; option: string; seq: number };
      expect(body).toMatchObject({ requestId, option: 'allow_once' });
      expect(body.seq).toBeGreaterThan(0);

      const row = f.memory.permissions.rows.get(`${sessionId}:${requestId}`);
      expect(row).toMatchObject({
        state: 'decided',
        option: 'allow_once',
        decidedBy: OWNER.sub,
      });
      expect(row?.decidedAt).not.toBeNull();

      const events = decidedEvents(f, sessionId);
      expect(events).toHaveLength(1);
      expect(events[0]?.seq).toBe(body.seq);
      expect(events[0]?.payload).toMatchObject({
        requestId,
        state: 'decided',
        decision: 'allow_once',
        decidedBy: OWNER.sub,
        decidedByName: OWNER.username,
      });

      const commands = permissionCommands(f);
      expect(commands).toHaveLength(1);
      expect(commands[0]?.createdBy).toBe(OWNER.sub);
      expect(commands[0]?.payload).toEqual({
        kind: 'permission_decision',
        sessionId,
        requestId,
        decision: 'allow_once',
      });

      const audits = auditLines(f);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        audit: true,
        agentId: f.agentA.id,
        sessionId,
        requestId,
        option: 'allow_once',
      });
    } finally {
      await f.app.close();
    }
  });

  it('allow session and deny decide with the chosen option', async () => {
    const f = await createPermissionFixture();
    try {
      const sessionId = await createOwnerSession(f);
      for (const option of ['allow_session', 'deny'] as const) {
        const requestId = await seedRequest(f, sessionId);
        const res = await withSession(
          f.app,
          OWNER,
        )({
          method: 'POST',
          url: decisionUrl(f.agentA.id, sessionId, requestId),
          payload: { decision: option },
        });
        expect(res.statusCode).toBe(200);
        const decided = res.json() as { option: string };
        expect(decided.option).toBe(option);
        const row = f.memory.permissions.rows.get(`${sessionId}:${requestId}`);
        expect(row).toMatchObject({ state: 'decided', option });
      }
      expect(decidedEvents(f, sessionId)).toHaveLength(2);
      expect(permissionCommands(f)).toHaveLength(2);
      expect(auditLines(f).map((line) => line.option)).toEqual(['allow_session', 'deny']);
    } finally {
      await f.app.close();
    }
  });

  it('refuses every malformed body and every unoffered option with 400 invalid_decision, writing nothing', async () => {
    const f = await createPermissionFixture();
    try {
      const sessionId = await createOwnerSession(f);
      const requestId = await seedRequest(f, sessionId, {
        options: ['allow_once', 'deny'],
      });
      const url = decisionUrl(f.agentA.id, sessionId, requestId);
      const owner = withSession(f.app, OWNER);
      // An absent body, then every malformed/unoffered body. The last one is
      // inside the three but never offered for this request.
      const absent = await owner({ method: 'POST', url });
      expect(absent.statusCode).toBe(400);
      expectError(absent.json(), 'invalid_decision');
      const bodies: Array<Record<string, unknown> | unknown[]> = [
        {},
        [],
        { decision: 'allow_always' },
        { decision: 'nope' },
        { decision: 'allow_session' },
      ];
      for (const payload of bodies) {
        const res = await owner({ method: 'POST', url, payload });
        expect(res.statusCode, JSON.stringify(payload)).toBe(400);
        expectError(res.json(), 'invalid_decision');
      }
      expect(f.memory.permissions.rows.get(`${sessionId}:${requestId}`)?.state).toBe('requested');
      expect(
        (f.memory.eventsBySession.get(sessionId) ?? []).filter(
          (event) => event.type === 'permission' && event.payload.state === 'decided',
        ),
      ).toHaveLength(0);
      expect(permissionCommands(f)).toHaveLength(0);
      expect(auditLines(f)).toHaveLength(0);
    } finally {
      await f.app.close();
    }
  });

  it('first decision wins: a replay answers 409 with one event, one command and one audit line', async () => {
    const f = await createPermissionFixture();
    try {
      const sessionId = await createOwnerSession(f);
      const requestId = await seedRequest(f, sessionId);
      const url = decisionUrl(f.agentA.id, sessionId, requestId);
      const owner = withSession(f.app, OWNER);
      const first = await owner({ method: 'POST', url, payload: { decision: 'allow_once' } });
      expect(first.statusCode).toBe(200);
      const second = await owner({ method: 'POST', url, payload: { decision: 'deny' } });
      expect(second.statusCode).toBe(409);
      expectError(second.json(), 'permission_already_decided');
      expect(f.memory.permissions.rows.get(`${sessionId}:${requestId}`)?.option).toBe('allow_once');
      expect(decidedEvents(f, sessionId)).toHaveLength(1);
      expect(permissionCommands(f)).toHaveLength(1);
      expect(auditLines(f)).toHaveLength(1);
    } finally {
      await f.app.close();
    }
  });

  it('two concurrent decisions: one 200, one 409, one command, one decided event', async () => {
    const f = await createPermissionFixture();
    try {
      const sessionId = await createOwnerSession(f);
      const requestId = await seedRequest(f, sessionId);
      const url = decisionUrl(f.agentA.id, sessionId, requestId);
      const owner = withSession(f.app, OWNER);
      const [a, b] = await Promise.all([
        owner({ method: 'POST', url, payload: { decision: 'allow_once' } }),
        owner({ method: 'POST', url, payload: { decision: 'deny' } }),
      ]);
      expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
      expect(decidedEvents(f, sessionId)).toHaveLength(1);
      expect(permissionCommands(f)).toHaveLength(1);
      expect(auditLines(f)).toHaveLength(1);
    } finally {
      await f.app.close();
    }
  });

  it('authorization: owner/shared user/shared group decide; a non-owner admin is 403; a stranger 404; anonymous 401', async () => {
    const f = await createPermissionFixture();
    try {
      const sessionId = await createOwnerSession(f);
      for (const user of [OWNER, SHARED_USER, GROUP_MEMBER]) {
        const requestId = await seedRequest(f, sessionId);
        const res = await withSession(
          f.app,
          user,
        )({
          method: 'POST',
          url: decisionUrl(f.agentA.id, sessionId, requestId),
          payload: { decision: 'allow_once' },
        });
        expect(res.statusCode, user.sub).toBe(200);
      }
      // D-F: `decideAgentAccess` collapses an administrator — even a shared
      // one — to role `admin`, so every non-owner admin is refused exactly
      // like #355's content routes (a decision requires reading what the
      // harness asked). A shared admin deciding would be an ADR-011 change.
      const adminRequest = await seedRequest(f, sessionId);
      const admin = await withSession(
        f.app,
        TEST_ADMIN,
      )({
        method: 'POST',
        url: decisionUrl(f.agentA.id, sessionId, adminRequest),
        payload: { decision: 'allow_once' },
      });
      expect(admin.statusCode).toBe(403);
      expectError(admin.json(), 'admin_metadata_only');

      const strangerRequest = await seedRequest(f, sessionId);
      const stranger = await withSession(
        f.app,
        STRANGER,
      )({
        method: 'POST',
        url: decisionUrl(f.agentA.id, sessionId, strangerRequest),
        payload: { decision: 'allow_once' },
      });
      expect(stranger.statusCode).toBe(404);
      expectError(stranger.json(), 'agent_not_found');

      const anonymousRequest = await seedRequest(f, sessionId);
      const anonymous = await f.app.inject({
        method: 'POST',
        url: decisionUrl(f.agentA.id, sessionId, anonymousRequest),
        payload: { decision: 'allow_once' },
      });
      expect(anonymous.statusCode).toBe(401);
    } finally {
      await f.app.close();
    }
  });

  it("a shared user's decision records their own username", async () => {
    const f = await createPermissionFixture();
    try {
      const sessionId = await createOwnerSession(f);
      const requestId = await seedRequest(f, sessionId);
      const res = await withSession(
        f.app,
        SHARED_USER,
      )({
        method: 'POST',
        url: decisionUrl(f.agentA.id, sessionId, requestId),
        payload: { decision: 'deny' },
      });
      expect(res.statusCode).toBe(200);
      expect(decidedEvents(f, sessionId)[0]?.payload).toMatchObject({
        decidedBy: 'shared-sub',
        decidedByName: 'shared',
      });
    } finally {
      await f.app.close();
    }
  });

  it('unknown and foreign request ids answer the identical 404 permission_request_not_found body', async () => {
    const f = await createPermissionFixture();
    try {
      const sessionId = await createOwnerSession(f);
      const otherSession = await createOwnerSession(f);
      const foreign = await seedRequest(f, otherSession);
      const owner = withSession(f.app, OWNER);
      const unknown = await owner({
        method: 'POST',
        url: decisionUrl(f.agentA.id, sessionId, 'no-such-request'),
        payload: { decision: 'allow_once' },
      });
      const other = await owner({
        method: 'POST',
        url: decisionUrl(f.agentA.id, sessionId, foreign),
        payload: { decision: 'allow_once' },
      });
      expect(unknown.statusCode).toBe(404);
      expect(other.statusCode).toBe(404);
      expect(unknown.json()).toEqual(other.json());
      expectError(unknown.json(), 'permission_request_not_found');
      expect(f.memory.permissions.rows.get(`${otherSession}:${foreign}`)?.state).toBe('requested');
    } finally {
      await f.app.close();
    }
  });

  it('another agent’s session id answers 404 session_not_found (agent scoping first)', async () => {
    const f = await createPermissionFixture();
    try {
      // agentB is owned by STRANGER; OWNER is a stranger there.
      const created = await withSession(
        f.app,
        STRANGER,
      )({
        method: 'POST',
        url: sessionsUrl(f.agentB.id),
        payload: { title: 'b' },
      });
      expect(created.statusCode).toBe(201);
      const createdBody = created.json() as { id: string };
      const sessionB = createdBody.id;
      const res = await withSession(
        f.app,
        OWNER,
      )({
        method: 'POST',
        url: decisionUrl(f.agentA.id, sessionB, 'any-request'),
        payload: { decision: 'allow_once' },
      });
      expect(res.statusCode).toBe(404);
      expectError(res.json(), 'session_not_found');
    } finally {
      await f.app.close();
    }
  });

  it('sweepOnce expires a due request: expired row, one expired event, one deny command, audit expired, live frame', async () => {
    const f = await createPermissionFixture();
    try {
      const sessionId = await createOwnerSession(f);
      const requestId = await seedRequest(f, sessionId, { timeoutS: 1, description: 'expiring' });
      f.advance(2_000);
      f.live.add(f.agentA.id);
      const swept = await f.sweeper.sweepOnce();
      expect(swept).toBe(1);

      const row = f.memory.permissions.rows.get(`${sessionId}:${requestId}`);
      expect(row).toMatchObject({ state: 'expired', option: null, decidedBy: null });
      expect(row?.decidedAt).not.toBeNull();

      const events = expiredEvents(f, sessionId);
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toMatchObject({ requestId, state: 'expired' });

      const commands = permissionCommands(f);
      expect(commands).toHaveLength(1);
      expect(commands[0]?.createdBy).toBe('system:permission-sweeper');
      expect(commands[0]?.payload).toEqual({
        kind: 'permission_decision',
        sessionId,
        requestId,
        decision: 'deny',
      });

      expect(f.auditLines).toHaveLength(1);
      expect(f.auditLines[0]).toMatchObject({
        agentId: f.agentA.id,
        sessionId,
        requestId,
        option: 'expired',
      });

      // The committed event is published before the command is flushed.
      expect(f.order).toEqual(['publish:2', 'send:command']);
      expect(f.sent).toHaveLength(1);
      expect(f.sent[0]).toMatchObject({
        agentId: f.agentA.id,
        frame: { type: 'command', command: { kind: 'permission_decision', decision: 'deny' } },
      });
    } finally {
      await f.app.close();
    }
  });

  it('a decided request is not swept; a decision after the sweep answers 409', async () => {
    const f = await createPermissionFixture();
    try {
      const sessionId = await createOwnerSession(f);
      const decided = await seedRequest(f, sessionId, { timeoutS: 1 });
      await withSession(
        f.app,
        OWNER,
      )({
        method: 'POST',
        url: decisionUrl(f.agentA.id, sessionId, decided),
        payload: { decision: 'deny' },
      });
      f.advance(2_000);
      expect(await f.sweeper.sweepOnce()).toBe(0);
      expect(expiredEvents(f, sessionId)).toHaveLength(0);
      expect(f.memory.permissions.rows.get(`${sessionId}:${decided}`)?.state).toBe('decided');

      const expired = await seedRequest(f, sessionId, { timeoutS: 1 });
      f.advance(2_000);
      expect(await f.sweeper.sweepOnce()).toBe(1);
      const late = await withSession(
        f.app,
        OWNER,
      )({
        method: 'POST',
        url: decisionUrl(f.agentA.id, sessionId, expired),
        payload: { decision: 'allow_once' },
      });
      expect(late.statusCode).toBe(409);
      expectError(late.json(), 'permission_already_decided');
      expect(f.memory.permissions.rows.get(`${sessionId}:${expired}`)?.state).toBe('expired');
    } finally {
      await f.app.close();
    }
  });

  it('a session closed while a request is pending expires it on the next tick', async () => {
    const f = await createPermissionFixture();
    try {
      const sessionId = await createOwnerSession(f);
      const requestId = await seedRequest(f, sessionId, { timeoutS: 600 });
      await withSession(
        f.app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${f.agentA.id}/sessions/${sessionId}/cancel`,
        payload: {},
      });
      // `cancel` only cancels the turn; `ended` comes from the host lifecycle
      // event. Drive the store directly (the channel path is the integration
      // suite's).
      await f.memory.sessionStore.end(sessionId);
      expect(await f.sweeper.sweepOnce()).toBe(1);
      expect(f.memory.permissions.rows.get(`${sessionId}:${requestId}`)?.state).toBe('expired');
    } finally {
      await f.app.close();
    }
  });

  it('no conversation content: the description sentinel never reaches a log or the audit line; the decided event carries decision + decidedBy', async () => {
    const sentinel = 'PRIVATE_DESCRIPTION_SENTINEL_356';
    const f = await createPermissionFixture();
    try {
      const sessionId = await createOwnerSession(f);
      const requestId = await seedRequest(f, sessionId, {
        description: sentinel,
        timeoutS: 1,
      });
      await withSession(
        f.app,
        OWNER,
      )({
        method: 'POST',
        url: decisionUrl(f.agentA.id, sessionId, requestId),
        payload: { decision: 'allow_once' },
      });
      const pending = await seedRequest(f, sessionId, { description: sentinel, timeoutS: 1 });
      f.advance(2_000);
      expect(await f.sweeper.sweepOnce()).toBe(1);

      expect(f.logs.text()).not.toContain(sentinel);
      const routeAudits = auditLines(f);
      expect(routeAudits).toHaveLength(1);
      expect(routeAudits[0]).toMatchObject({
        agentId: f.agentA.id,
        sessionId,
        requestId,
        option: 'allow_once',
      });
      // The sweeper's line goes through the injected audit sink (index.ts
      // wires it to the same `auditLog`; the route's goes through the gate's
      // actor-bound logger).
      expect(f.auditLines).toHaveLength(1);
      expect(f.auditLines[0]).toMatchObject({ requestId: pending, option: 'expired' });
      for (const audit of [...routeAudits, ...f.auditLines]) {
        expect(audit).not.toHaveProperty('decidedBy');
        expect(audit).not.toHaveProperty('decidedByName');
        expect(audit).not.toHaveProperty('description');
        expect(audit).not.toHaveProperty('toolName');
      }
      const decided = decidedEvents(f, sessionId)[0];
      expect(Object.keys(decided?.payload ?? {}).sort()).toEqual([
        'decidedBy',
        'decidedByName',
        'decision',
        'requestId',
        'state',
      ]);
    } finally {
      await f.app.close();
    }
  });

  it('delivery does not gate the response: 200 while the command is still queued', async () => {
    const f = await createPermissionFixture();
    try {
      const sessionId = await createOwnerSession(f);
      const requestId = await seedRequest(f, sessionId);
      // No live channel: the row stays undelivered and #353 replays it.
      const res = await withSession(
        f.app,
        OWNER,
      )({
        method: 'POST',
        url: decisionUrl(f.agentA.id, sessionId, requestId),
        payload: { decision: 'allow_once' },
      });
      expect(res.statusCode).toBe(200);
      const command = f.memory.outbox.find((row) => row.kind === 'permission_decision');
      expect(command?.deliveredAt).toBeNull();
    } finally {
      await f.app.close();
    }
  });

  it('over 30 decisions/min answers 429 rate_limited', async () => {
    const f = await createPermissionFixture();
    try {
      const sessionId = await createOwnerSession(f);
      const owner = withSession(f.app, OWNER);
      for (let i = 0; i < 30; i += 1) {
        const requestId = await seedRequest(f, sessionId);
        const res = await owner({
          method: 'POST',
          url: decisionUrl(f.agentA.id, sessionId, requestId),
          payload: { decision: 'allow_once' },
        });
        expect(res.statusCode).toBe(200);
      }
      const limitedRequest = await seedRequest(f, sessionId);
      const limited = await owner({
        method: 'POST',
        url: decisionUrl(f.agentA.id, sessionId, limitedRequest),
        payload: { decision: 'allow_once' },
      });
      expect(limited.statusCode).toBe(429);
      expectError(limited.json(), 'rate_limited');
      expect(limited.headers['retry-after']).toBeDefined();
    } finally {
      await f.app.close();
    }
  });

  it('derives the sweep cadence as clamp(timeout/4, 1 s, 30 s)', () => {
    expect(permissionSweepIntervalMs(1)).toBe(1_000);
    expect(permissionSweepIntervalMs(300)).toBe(30_000);
    expect(permissionSweepIntervalMs(120)).toBe(30_000);
    expect(permissionSweepIntervalMs(8)).toBe(2_000);
  });
});
