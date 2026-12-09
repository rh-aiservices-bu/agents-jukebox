// #381 — the save-point, memory-remote and archive API: the authorization
// matrix, validation before any frame, the push credential contract and the
// audit/privacy rules. The real broker runs against a scripted fake host; the
// remote row store and the credential relay are in-memory fakes.
import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';

import type { MemoryRemote, SessionFrame } from '@agents-jukebox/shared';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import type { SessionClaims } from '../auth/session.js';
import { buildLoggerOptions } from '../logging.js';
import {
  type ChannelRegistry,
  createFileTransfers,
  createMemoryBroker,
  createSessionBus,
  type FileLimits,
  type FileTransfers,
  type MemoryBroker,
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
import { sessionHeaders, TEST_ADMIN, testAuthDeps } from './helpers/auth.js';
import { createMemorySessions, type MemorySessions } from './helpers/sessions.js';

const SESSION = '11111111-1111-4111-8111-111111111111';
const COMMIT = 'abcdef1234567890abcdef1234567890abcdef12';
const TAR = Buffer.from('fake-tar-body-bytes');

interface Fixture {
  app: FastifyInstance;
  agentId: string;
  memory: MemorySessions;
  sent: Array<{ agentId: string; frame: SessionFrame }>;
  files: FileTransfers;
  memoryBroker: MemoryBroker;
  remote: Map<string, MemoryRemote>;
  credentials: Map<string, string>;
  /** #514 — every agent id the PUT asked to live-apply (order kept). */
  applied: string[];
  logs: { text(): string; lines(): Array<Record<string, unknown>> };
  live: Set<string>;
}

async function createFixture(opts?: {
  live?: boolean;
  supported?: boolean;
  bootStatus?: boolean;
  /** #514 — make the memory-remote live apply throw (the PUT must not fail). */
  applyThrows?: boolean;
}): Promise<Fixture> {
  const store = createMemoryAgentStore();
  const { agentA } = await seedAgentFixture(store);
  const memory = createMemorySessions({ agentStatusOf: () => 'running' });
  await memory.api.create(
    { id: SESSION, agentId: agentA.id, title: 'chat', createdBy: OWNER.sub },
    {
      agentId: agentA.id,
      sessionId: SESSION,
      kind: 'session_new',
      payload: { kind: 'session_new', sessionId: SESSION },
      createdBy: OWNER.sub,
    },
  );
  const live = new Set<string>(opts?.live === false ? [] : [agentA.id]);
  const sent: Array<{ agentId: string; frame: SessionFrame }> = [];
  const remote = new Map<string, MemoryRemote>();
  const credentials = new Map<string, string>();
  const applied: string[] = [];
  const received = new Map<string, number>();
  const limits: FileLimits = { maxBytes: 1024 * 1024, maxPerRequest: 20, ratePerMinute: 60 };

  let memoryBroker!: MemoryBroker;
  let files!: FileTransfers;

  const script = (_agentId: string, frame: SessionFrame): SessionFrame[] => {
    switch (frame.type) {
      case 'save_point_list':
        return [
          {
            type: 'save_point_list_result',
            requestId: frame.requestId,
            ok: true,
            savePoints: [
              {
                id: COMMIT,
                time: '2026-12-03T10:00:00.000Z',
                sessionId: SESSION,
                turn: 1,
                filesChanged: 2,
                tags: ['baseline'],
              },
            ],
            memory: { ready: true, lastErrorCode: null },
          },
        ];
      case 'save_point_revert':
      case 'save_point_tag':
        return [
          {
            type: 'save_point_op_result',
            requestId: frame.requestId,
            ok: true,
            commit: COMMIT,
            ...(frame.type === 'save_point_tag' ? { tag: frame.name } : {}),
          },
        ];
      case 'memory_push':
        return [{ type: 'memory_push_result', requestId: frame.requestId, ok: true }];
      case 'file_export':
        return [
          {
            type: 'file_export_begin',
            transferId: frame.transferId,
            ok: true,
            bytes: TAR.length,
            entries: 1,
          },
          {
            type: 'file_chunk',
            transferId: frame.transferId,
            chunkIndex: 0,
            data: TAR.toString('base64'),
          },
          { type: 'file_end', transferId: frame.transferId },
        ];
      case 'file_import_begin':
        return [{ type: 'file_result', transferId: frame.transferId, ok: true }];
      case 'file_put_end':
        return [
          {
            type: 'file_import_result',
            transferId: frame.transferId,
            ok: true,
            bytes: received.get(frame.transferId) ?? 0,
            entries: 2,
          },
        ];
      default:
        return [];
    }
  };

  const fileSend = async (agentId: string, frame: SessionFrame): Promise<boolean> => {
    sent.push({ agentId, frame });
    if (frame.type === 'file_chunk') {
      received.set(
        frame.transferId,
        (received.get(frame.transferId) ?? 0) + Buffer.from(frame.data, 'base64').length,
      );
    }
    const answers = script(agentId, frame);
    if (answers.length > 0) {
      setImmediate(() => {
        for (const answer of answers) {
          files.handleFrame(agentId, answer);
        }
      });
    }
    return true;
  };
  const memorySend = (agentId: string, frame: SessionFrame): boolean => {
    sent.push({ agentId, frame });
    const answers = script(agentId, frame);
    setImmediate(() => {
      for (const answer of answers) {
        memoryBroker.handleFrame(agentId, answer);
      }
    });
    return true;
  };

  files = createFileTransfers({ send: fileSend, limits, waitMs: 1_000 });
  files.setSupported(agentA.id, true);
  memoryBroker = createMemoryBroker({
    send: memorySend,
    log: () => undefined,
    metadataTimeoutMs: 1_000,
    pushTimeoutMs: 1_000,
  });
  if (opts?.supported !== false) {
    memoryBroker.setSupported(agentA.id, true);
  }
  if (opts?.bootStatus !== false) {
    // The host's boot status frame (`memory_status ready` after `git status`).
    memoryBroker.handleFrame(agentA.id, { type: 'memory_status', state: 'ready' });
  }

  const registry: ChannelRegistry = {
    register: () => undefined,
    remove: () => false,
    isCurrent: () => false,
    has: (agentId) => live.has(agentId),
    canExecute: (agentId) => live.has(agentId),
    setExecuteAllowed: () => undefined,
    connectedSince: () => undefined,
    send: (agentId, frame) => {
      if (!live.has(agentId)) return false;
      sent.push({ agentId, frame });
      return true;
    },
    sendAsync: (agentId, frame) => fileSend(agentId, frame),
    markReady: () => false,
    takeQueued: () => false,
    requestDrain: () => false,
    markStopHeld: () => undefined,
  };
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  const app = await createApp({
    auth: await testAuthDeps(),
    agents: {
      store,
      volumes: createFakeAgentVolumes(),
      limits: NO_AGENT_LIMIT,
      runtime: createFakeAgentRuntime({ statusOf: 'running' }),
    },
    sessions: {
      ...memory,
      frameRate: 100,
      permissionTimeoutS: 300,
      sessionResumeSupported: async () => false,
      upsertSession: async () => undefined,
      clearSession: async () => undefined,
      bus: createSessionBus(),
      registry,
      files,
      memory: memoryBroker,
      memoryRemote: {
        get: async (agentId) => remote.get(agentId),
        set: async (agentId, input) => {
          const row: MemoryRemote = {
            url: input.url,
            credentialName: input.credentialName,
            lastPushAt: null,
            lastErrorCode: null,
          };
          remote.set(agentId, row);
          return row;
        },
        clear: async (agentId) => {
          remote.delete(agentId);
        },
        record: async (agentId, outcome) => {
          const row = remote.get(agentId);
          if (row !== undefined) {
            remote.set(agentId, {
              ...row,
              lastErrorCode: outcome.errorCode,
              lastPushAt: outcome.at.toISOString(),
            });
          }
        },
      },
      credentialValue: (agentId, name) => credentials.get(`${agentId}\u0000${name}`),
      // #514 — the remote PUT asks for the live policy apply (the route must
      // never fail the durable write when the apply throws).
      applyMemoryRemotePolicy: async (agentId) => {
        if (opts?.applyThrows === true) {
          throw new Error('gateway unavailable');
        }
        applied.push(agentId);
      },
      streamLimits: { maxPerAgent: 3, maxPerUser: 8 },
      drainGuard: async (_agentId, run) => {
        await run();
        return 'ran' as const;
      },
    },
    logger: buildLoggerOptions('info', stream),
  });
  return {
    app,
    agentId: agentA.id,
    memory,
    sent,
    files,
    memoryBroker,
    remote,
    credentials,
    applied,
    logs: {
      text: () => chunks.join(''),
      lines: () =>
        chunks
          .join('')
          .split('\n')
          .filter((line) => line.trim().length > 0)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
    },
    live,
  };
}

function as(
  fixture: Fixture,
  user: SessionClaims | 'anonymous',
): (opts: InjectOptions) => Promise<LightMyRequestResponse> {
  if (user === 'anonymous') {
    return (opts) => fixture.app.inject(opts);
  }
  const { cookie, origin } = sessionHeaders(fixture.app, user);
  return (opts) => fixture.app.inject({ ...opts, headers: { ...opts.headers, cookie, origin } });
}

const savePointsUrl = (agentId: string): string => `/api/agents/${agentId}/save-points`;
const revertUrl = (agentId: string, commit = COMMIT): string =>
  `/api/agents/${agentId}/save-points/${commit}/revert`;
const tagUrl = (agentId: string, commit = COMMIT): string =>
  `/api/agents/${agentId}/save-points/${commit}/tag`;
const remoteUrl = (agentId: string): string => `/api/agents/${agentId}/memory-remote`;
const pushUrl = (agentId: string): string => `${remoteUrl(agentId)}/push`;
const exportUrl = (agentId: string, dir = '.hermes'): string =>
  `/api/agents/${agentId}/files/export?dir=${encodeURIComponent(dir)}`;
const importUrl = (agentId: string, dir = '.hermes'): string =>
  `/api/agents/${agentId}/files/import?dir=${encodeURIComponent(dir)}`;

function expectError(body: unknown, code: string): void {
  expect(body).toMatchObject({ error: { code } });
}

describe('#381 save-point authorization matrix', () => {
  it('list: owner/shared/group 200, admin 403 admin_metadata_only, stranger 404, anonymous 401', async () => {
    const fixture = await createFixture();
    try {
      const expected: Array<[SessionClaims | 'anonymous', number]> = [
        [OWNER, 200],
        [SHARED_USER, 200],
        [GROUP_MEMBER, 200],
        [TEST_ADMIN, 403],
        [STRANGER, 404],
        ['anonymous', 401],
      ];
      for (const [user, status] of expected) {
        const response = await as(
          fixture,
          user,
        )({ method: 'GET', url: savePointsUrl(fixture.agentId) });
        expect(response.statusCode, user === 'anonymous' ? 'anonymous' : user.username).toBe(
          status,
        );
        if (status === 404) expectError(response.json(), 'agent_not_found');
        if (status === 403) expectError(response.json(), 'admin_metadata_only');
      }
      const ok = await as(fixture, OWNER)({ method: 'GET', url: savePointsUrl(fixture.agentId) });
      expect(ok.json()).toMatchObject({
        savePoints: [{ id: COMMIT, turn: 1, filesChanged: 2, tags: ['baseline'] }],
        memory: { ready: true, lastErrorCode: null },
      });
    } finally {
      await fixture.app.close();
    }
  });

  it('reports the host memory status: unknown by default, healthy after ready, failed with its code', async () => {
    const fixture = await createFixture({ bootStatus: false });
    try {
      const list = async () =>
        (await as(fixture, OWNER)({ method: 'GET', url: savePointsUrl(fixture.agentId) })).json()
          .memory;
      // Unknown until the host says otherwise: never a hardcoded ready.
      expect(await list()).toEqual({ ready: false, lastErrorCode: null });
      fixture.memoryBroker.handleFrame(fixture.agentId, {
        type: 'memory_status',
        state: 'ready',
      });
      expect(await list()).toEqual({ ready: true, lastErrorCode: null });
      fixture.memoryBroker.handleFrame(fixture.agentId, {
        type: 'memory_status',
        state: 'push_failed',
        code: 'auth',
      });
      expect(await list()).toEqual({ ready: false, lastErrorCode: 'auth' });
    } finally {
      await fixture.app.close();
    }
  });

  it('owner-only writes: revert and tag are 200 for the owner and 403 for shared/admin; stranger 404', async () => {
    const fixture = await createFixture();
    try {
      const revert = await as(fixture, OWNER)({ method: 'POST', url: revertUrl(fixture.agentId) });
      expect(revert.statusCode).toBe(200);
      expect(revert.json()).toMatchObject({ commit: COMMIT });
      const tag = await as(
        fixture,
        OWNER,
      )({
        method: 'POST',
        url: tagUrl(fixture.agentId),
        headers: { 'content-type': 'application/json' },
        payload: { name: 'release-1' },
      });
      expect(tag.statusCode).toBe(200);
      expect(tag.json()).toMatchObject({ commit: COMMIT, tag: 'release-1' });

      for (const [user, status, code] of [
        [SHARED_USER, 403, 'agent_owner_required'],
        [TEST_ADMIN, 403, 'admin_metadata_only'],
        [STRANGER, 404, 'agent_not_found'],
      ] as const) {
        const response = await as(
          fixture,
          user,
        )({ method: 'POST', url: revertUrl(fixture.agentId) });
        expect(response.statusCode).toBe(status);
        expectError(response.json(), code);
      }
    } finally {
      await fixture.app.close();
    }
  });

  it('validates commit/tag/dir before sending any frame', async () => {
    const fixture = await createFixture();
    try {
      const before = fixture.sent.length;
      const badCommit = await as(
        fixture,
        OWNER,
      )({
        method: 'POST',
        url: revertUrl(fixture.agentId, 'not-a-commit'),
      });
      expect(badCommit.statusCode).toBe(400);
      expectError(badCommit.json(), 'invalid_commit');
      const badTag = await as(
        fixture,
        OWNER,
      )({
        method: 'POST',
        url: tagUrl(fixture.agentId),
        headers: { 'content-type': 'application/json' },
        payload: { name: '-leading-dash' },
      });
      expect(badTag.statusCode).toBe(400);
      expectError(badTag.json(), 'invalid_tag');
      const badDir = await as(
        fixture,
        OWNER,
      )({
        method: 'GET',
        url: exportUrl(fixture.agentId, '../outside'),
      });
      expect(badDir.statusCode).toBe(400);
      expectError(badDir.json(), 'invalid_dir');
      expect(fixture.sent.length).toBe(before);
    } finally {
      await fixture.app.close();
    }
  });

  it('answers 409 agent_not_running without a live channel and 409 memory_unsupported without the feature', async () => {
    const offline = await createFixture({ live: false });
    try {
      const response = await as(
        offline,
        OWNER,
      )({ method: 'GET', url: savePointsUrl(offline.agentId) });
      expect(response.statusCode).toBe(409);
      expectError(response.json(), 'agent_not_running');
    } finally {
      await offline.app.close();
    }
    const unsupported = await createFixture({ supported: false });
    try {
      const response = await as(
        unsupported,
        OWNER,
      )({
        method: 'GET',
        url: savePointsUrl(unsupported.agentId),
      });
      expect(response.statusCode).toBe(409);
      expectError(response.json(), 'memory_unsupported');
    } finally {
      await unsupported.app.close();
    }
  });
});

describe('#381 memory remote', () => {
  it('GET is readable by owner and shared, refused for admin; PUT round-trips and null clears', async () => {
    const fixture = await createFixture();
    try {
      const empty = await as(fixture, OWNER)({ method: 'GET', url: remoteUrl(fixture.agentId) });
      expect(empty.statusCode).toBe(200);
      expect(empty.json()).toMatchObject({ url: null, credentialName: null });

      const saved = await as(
        fixture,
        OWNER,
      )({
        method: 'PUT',
        url: remoteUrl(fixture.agentId),
        headers: { 'content-type': 'application/json' },
        payload: {
          url: 'https://example.invalid/owner/memory.git',
          credentialName: 'github-token',
        },
      });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({
        url: 'https://example.invalid/owner/memory.git',
        credentialName: 'github-token',
      });
      const setAudit = fixture.logs.lines().filter((line) => line.audit === true);
      expect(setAudit.some((line) => line.event === 'memory.remote.set')).toBe(true);
      expect(fixture.logs.text()).not.toContain('example.invalid');

      const shared = await as(
        fixture,
        SHARED_USER,
      )({ method: 'GET', url: remoteUrl(fixture.agentId) });
      expect(shared.statusCode).toBe(200);
      const admin = await as(
        fixture,
        TEST_ADMIN,
      )({ method: 'GET', url: remoteUrl(fixture.agentId) });
      expect(admin.statusCode).toBe(403);
      expectError(admin.json(), 'admin_metadata_only');

      const cleared = await as(
        fixture,
        OWNER,
      )({
        method: 'PUT',
        url: remoteUrl(fixture.agentId),
        headers: { 'content-type': 'application/json' },
        payload: { url: null },
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json()).toMatchObject({ url: null });
      expect(fixture.remote.has(fixture.agentId)).toBe(false);
    } finally {
      await fixture.app.close();
    }
  });

  // #514 — the remote PUT recomposes and live-applies the push endpoint so a
  // RUNNING agent gets the git-helper rule without a recreate; a failed apply
  // never fails the durable write.
  it('PUT asks for the live push-policy apply (set and clear); an apply failure still answers 200', async () => {
    const fixture = await createFixture();
    try {
      const set = await as(
        fixture,
        OWNER,
      )({
        method: 'PUT',
        url: remoteUrl(fixture.agentId),
        headers: { 'content-type': 'application/json' },
        payload: { url: 'https://github.com/owner/memory.git' },
      });
      expect(set.statusCode).toBe(200);
      const clear = await as(
        fixture,
        OWNER,
      )({
        method: 'PUT',
        url: remoteUrl(fixture.agentId),
        headers: { 'content-type': 'application/json' },
        payload: { url: null },
      });
      expect(clear.statusCode).toBe(200);
      expect(fixture.applied).toEqual([fixture.agentId, fixture.agentId]);
    } finally {
      await fixture.app.close();
    }

    const failing = await createFixture({ applyThrows: true });
    try {
      const set = await as(
        failing,
        OWNER,
      )({
        method: 'PUT',
        url: remoteUrl(failing.agentId),
        headers: { 'content-type': 'application/json' },
        payload: { url: 'https://github.com/owner/memory.git' },
      });
      expect(set.statusCode).toBe(200);
      expect(set.json()).toMatchObject({ url: 'https://github.com/owner/memory.git' });
      const warn = failing.logs
        .lines()
        .find((line) => String(line.msg ?? '').includes('live policy apply failed'));
      expect(warn).toBeDefined();
      // The cause never rides the log line (only the agent id + fixed text).
      expect(failing.logs.text()).not.toContain('gateway unavailable');
    } finally {
      await failing.app.close();
    }
  });

  it('push: no row → 409 no_remote and no frame; a missing credential value → 409 and lastErrorCode persisted', async () => {
    const fixture = await createFixture();
    try {
      const before = fixture.sent.filter((entry) => entry.frame.type === 'memory_push').length;
      const noRemote = await as(fixture, OWNER)({ method: 'POST', url: pushUrl(fixture.agentId) });
      expect(noRemote.statusCode).toBe(409);
      expectError(noRemote.json(), 'no_remote');

      fixture.remote.set(fixture.agentId, {
        url: 'https://example.invalid/owner/memory.git',
        credentialName: 'github-token',
        lastPushAt: null,
        lastErrorCode: null,
      });
      const noValue = await as(fixture, OWNER)({ method: 'POST', url: pushUrl(fixture.agentId) });
      expect(noValue.statusCode).toBe(409);
      expectError(noValue.json(), 'credential_unavailable');
      expect(fixture.remote.get(fixture.agentId)?.lastErrorCode).toBe('credential_unavailable');
      const after = fixture.sent.filter((entry) => entry.frame.type === 'memory_push').length;
      expect(after).toBe(before);
    } finally {
      await fixture.app.close();
    }
  });

  it('push sends the value only inside the memory_push frame, never to the audit line or logs', async () => {
    const fixture = await createFixture();
    try {
      fixture.remote.set(fixture.agentId, {
        url: 'https://example.invalid/owner/memory.git',
        credentialName: 'github-token',
        lastPushAt: null,
        lastErrorCode: null,
      });
      fixture.credentials.set(`${fixture.agentId}\u0000github-token`, 'super-secret-value');
      const response = await as(fixture, OWNER)({ method: 'POST', url: pushUrl(fixture.agentId) });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ pushed: true });
      const frame = fixture.sent.find((entry) => entry.frame.type === 'memory_push')?.frame;
      expect(frame).toMatchObject({
        type: 'memory_push',
        url: 'https://example.invalid/owner/memory.git',
        credential: 'super-secret-value',
      });
      const pushAudit = fixture.logs.lines().find((line) => line.event === 'memory.remote.push');
      expect(pushAudit).toMatchObject({ agentId: fixture.agentId, outcome: 'pushed' });
      expect(fixture.logs.text()).not.toContain('super-secret-value');
      expect(fixture.remote.get(fixture.agentId)?.lastErrorCode).toBeNull();
    } finally {
      await fixture.app.close();
    }
  });

  it('push is owner-only: shared and admin 403, stranger 404', async () => {
    const fixture = await createFixture();
    try {
      fixture.remote.set(fixture.agentId, {
        url: 'https://example.invalid/owner/memory.git',
        credentialName: null,
        lastPushAt: null,
        lastErrorCode: null,
      });
      for (const [user, status, code] of [
        [SHARED_USER, 403, 'agent_owner_required'],
        [TEST_ADMIN, 403, 'admin_metadata_only'],
        [STRANGER, 404, 'agent_not_found'],
      ] as const) {
        const response = await as(fixture, user)({ method: 'POST', url: pushUrl(fixture.agentId) });
        expect(response.statusCode).toBe(status);
        expectError(response.json(), code);
      }
    } finally {
      await fixture.app.close();
    }
  });
});

describe('#381 archives', () => {
  it('export streams application/x-tar for owner and shared; admin 403', async () => {
    const fixture = await createFixture();
    try {
      const response = await as(fixture, OWNER)({ method: 'GET', url: exportUrl(fixture.agentId) });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toBe('application/x-tar');
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(Buffer.from(response.rawPayload)).toEqual(TAR);
      const shared = await as(
        fixture,
        SHARED_USER,
      )({ method: 'GET', url: exportUrl(fixture.agentId) });
      expect(shared.statusCode).toBe(200);
      const admin = await as(
        fixture,
        TEST_ADMIN,
      )({ method: 'GET', url: exportUrl(fixture.agentId) });
      expect(admin.statusCode).toBe(403);
      expect(
        fixture.logs.lines().some((line) => line.audit === true && line.event === 'file.export'),
      ).toBe(true);
    } finally {
      await fixture.app.close();
    }
  });

  it('import: owner 201 with entries/sha256 and one audit line; shared/admin 403; no Content-Length 411; above the cap 413', async () => {
    const fixture = await createFixture();
    try {
      const sha256 = createHash('sha256').update(TAR).digest('hex');
      const owner = await as(
        fixture,
        OWNER,
      )({
        method: 'POST',
        url: importUrl(fixture.agentId),
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(TAR.length),
        },
        payload: TAR,
      });
      expect(owner.statusCode).toBe(201);
      expect(owner.json()).toEqual({
        dir: '.hermes',
        bytes: TAR.length,
        entries: 2,
        sha256,
      });
      const importAudit = fixture.logs
        .lines()
        .find((line) => line.audit === true && line.event === 'file.import');
      expect(importAudit).toMatchObject({ agentId: fixture.agentId, entries: 2 });

      for (const [user, status, code] of [
        [SHARED_USER, 403, 'agent_owner_required'],
        [TEST_ADMIN, 403, 'admin_metadata_only'],
        [STRANGER, 404, 'agent_not_found'],
      ] as const) {
        const response = await as(
          fixture,
          user,
        )({
          method: 'POST',
          url: importUrl(fixture.agentId),
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(TAR.length),
          },
          payload: TAR,
        });
        expect(response.statusCode).toBe(status);
        expectError(response.json(), code);
      }

      const noLength = await as(
        fixture,
        OWNER,
      )({
        method: 'POST',
        url: importUrl(fixture.agentId),
        headers: { 'content-type': 'application/octet-stream' },
        payload: '',
      });
      expect(noLength.statusCode).toBe(411);
      expectError(noLength.json(), 'file_length_required');

      const tooLarge = await as(
        fixture,
        OWNER,
      )({
        method: 'POST',
        url: importUrl(fixture.agentId),
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(2 * 1024 * 1024),
        },
        payload: '',
      });
      expect(tooLarge.statusCode).toBe(413);
      expectError(tooLarge.json(), 'file_too_large');
    } finally {
      await fixture.app.close();
    }
  });

  it('refuses an unsupported files feature with 409 files_unsupported', async () => {
    const fixture = await createFixture();
    try {
      fixture.files.setSupported(fixture.agentId, false);
      const response = await as(fixture, OWNER)({ method: 'GET', url: exportUrl(fixture.agentId) });
      expect(response.statusCode).toBe(409);
      expectError(response.json(), 'files_unsupported');
    } finally {
      await fixture.app.close();
    }
  });
});
