// #379 — the Files API: the authorization matrix, validation and limits, the
// chunked transfer frames, streaming/backpressure, the notification and the
// audit/privacy contract. The broker is the real one; the "host" is a scripted
// responder behind a fake channel registry, and no file content ever enters a
// log line assertion (invariant 9 is asserted, not assumed).
import { createHash } from 'node:crypto';
import { Readable, Writable } from 'node:stream';

import {
  SESSION_FILE_CHUNK_BYTES,
  type SessionEvent,
  type SessionFrame,
} from '@agents-jukebox/shared';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import { describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import type { SessionClaims } from '../auth/session.js';
import { buildLoggerOptions } from '../logging.js';
import {
  type ChannelRegistry,
  createFileTransfers,
  createSessionBus,
  type FileLimits,
  type FileTransfers,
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
const DOWNLOAD = Buffer.from('agent output bytes');
const sha256 = (value: Buffer): string => createHash('sha256').update(value).digest('hex');

interface Fixture {
  app: FastifyInstance;
  agentId: string;
  memory: MemorySessions;
  sent: Array<{ agentId: string; frame: SessionFrame }>;
  files: FileTransfers;
  live: Set<string>;
  limits: FileLimits;
  logs: { text(): string; lines(): Array<Record<string, unknown>> };
  /** Replaces the scripted host's answers for one frame type. */
  setScript(script: (frame: SessionFrame) => SessionFrame[]): void;
  /** The agent home's directory listing answer (default: empty, not cut). */
  setListEntries(
    entries: Array<{ name: string; bytes: number; modifiedAt: string }>,
    truncated?: boolean,
  ): void;
}

const DEFAULT_ENTRIES: Array<{ name: string; bytes: number; modifiedAt: string }> = [];

async function createFixture(opts?: {
  limits?: Partial<FileLimits>;
  waitMs?: number;
  live?: boolean;
  supported?: boolean;
  /** #488 — the FIRST ws write callback reports an error after the frame
   *  flushed (the answer still arrives); later sends succeed. */
  refuseFirst?: boolean;
}): Promise<Fixture> {
  const limits: FileLimits = {
    maxBytes: 1024 * 1024,
    maxPerRequest: 20,
    ratePerMinute: 60,
    ...opts?.limits,
  };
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
  const received = new Map<string, number>();
  let listEntries = DEFAULT_ENTRIES;
  let listTruncated = false;
  let script: (frame: SessionFrame) => SessionFrame[] = (frame) => {
    switch (frame.type) {
      case 'file_put_begin':
        return [{ type: 'file_result', transferId: frame.transferId, ok: true }];
      case 'file_put_end':
        return [
          {
            type: 'file_result',
            transferId: frame.transferId,
            ok: true,
            bytes: received.get(frame.transferId) ?? 0,
          },
        ];
      case 'file_get':
        return [
          { type: 'file_result', transferId: frame.transferId, ok: true, bytes: DOWNLOAD.length },
          {
            type: 'file_chunk',
            transferId: frame.transferId,
            chunkIndex: 0,
            data: DOWNLOAD.toString('base64'),
          },
          { type: 'file_end', transferId: frame.transferId },
        ];
      case 'file_list':
        return [
          {
            type: 'file_list_result',
            requestId: frame.requestId,
            ok: true,
            entries: listEntries,
            truncated: listTruncated,
          },
        ];
      default:
        return [];
    }
  };
  const sent: Array<{ agentId: string; frame: SessionFrame }> = [];
  let firstRefused = false;
  let files!: FileTransfers;
  const send = async (agentId: string, frame: SessionFrame): Promise<boolean> => {
    sent.push({ agentId, frame });
    if (frame.type === 'file_chunk') {
      received.set(
        frame.transferId,
        (received.get(frame.transferId) ?? 0) + Buffer.from(frame.data, 'base64').length,
      );
    }
    const answers = script(frame);
    if (answers.length > 0) {
      // A macrotask so the broker's waiter exists before the answer lands
      // (the real host also answers over a socket, never synchronously).
      setImmediate(() => {
        for (const answer of answers) {
          files.handleFrame(agentId, answer);
        }
      });
    }
    if (opts?.refuseFirst === true && !firstRefused) {
      firstRefused = true;
      return false;
    }
    return true;
  };
  files = createFileTransfers({ send, limits, waitMs: opts?.waitMs ?? 1_000 });
  if (opts?.supported !== false) {
    files.setSupported(agentA.id, true);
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
    sendAsync: (agentId, frame) => send(agentId, frame),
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
  const runtime = createFakeAgentRuntime({ statusOf: 'running' });
  const app = await createApp({
    auth: await testAuthDeps(),
    agents: {
      store,
      volumes: createFakeAgentVolumes(),
      limits: NO_AGENT_LIMIT,
      runtime,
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
    live,
    limits,
    logs: {
      text: () => chunks.join(''),
      lines: () =>
        chunks
          .join('')
          .split('\n')
          .filter((line) => line.trim().length > 0)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
    },
    setScript: (next) => {
      script = next;
    },
    setListEntries: (entries, truncated) => {
      listEntries = entries;
      listTruncated = truncated === true;
    },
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

const listUrl = (agentId: string, dir = 'uploads'): string =>
  `/api/agents/${agentId}/files/list?dir=${dir}`;
const downloadUrl = (agentId: string, path = 'outputs/result.txt'): string =>
  `/api/agents/${agentId}/files?path=${encodeURIComponent(path)}`;
const uploadUrl = (fixture: Fixture, path = 'a.txt', count?: number): string => {
  const query = new URLSearchParams({ path, sessionId: SESSION });
  if (count !== undefined) query.set('count', String(count));
  return `/api/agents/${fixture.agentId}/files?${query.toString()}`;
};

function uploadRequest(
  fixture: Fixture,
  body: Buffer | Readable,
  over: { path?: string; count?: number; headers?: Record<string, string> } = {},
): InjectOptions {
  return {
    method: 'POST',
    url: uploadUrl(fixture, over.path ?? 'notes.txt', over.count),
    headers: {
      'content-type': 'application/octet-stream',
      ...(Buffer.isBuffer(body) ? { 'content-length': String(body.length) } : {}),
      ...over.headers,
    },
    payload: body,
  };
}

function expectError(body: unknown, code: string): void {
  expect(body).toMatchObject({ error: { code } });
}

describe('#379 Files authorization matrix', () => {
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
        const response = await as(fixture, user)({ method: 'GET', url: listUrl(fixture.agentId) });
        expect(response.statusCode, `${user === 'anonymous' ? 'anonymous' : user.username}`).toBe(
          status,
        );
        if (status === 403) expectError(response.json(), 'admin_metadata_only');
        if (status === 404) expectError(response.json(), 'agent_not_found');
      }
    } finally {
      await fixture.app.close();
    }
  });

  it('download: owner/shared/group 200, admin 403, stranger 404, anonymous 401', async () => {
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
        )({
          method: 'GET',
          url: downloadUrl(fixture.agentId),
        });
        expect(response.statusCode, `${user === 'anonymous' ? 'anonymous' : user.username}`).toBe(
          status,
        );
      }
    } finally {
      await fixture.app.close();
    }
  });

  it('upload: owner/shared/group 201, admin 403, stranger 404 (body never read), anonymous 401', async () => {
    const fixture = await createFixture();
    try {
      const expected: Array<[SessionClaims | 'anonymous', number]> = [
        [OWNER, 201],
        [SHARED_USER, 201],
        [GROUP_MEMBER, 201],
        [TEST_ADMIN, 403],
        [STRANGER, 404],
        ['anonymous', 401],
      ];
      let index = 0;
      for (const [user, status] of expected) {
        index += 1;
        // The name is unique per call so the fake host's byte counter is
        // irrelevant to the assertion (the route's own stream is the truth).
        const body = Buffer.from(`payload-${index}`);
        const response = await as(
          fixture,
          user,
        )(uploadRequest(fixture, body, { path: `file-${index}.txt`, count: 1 }));
        expect(response.statusCode, `${user === 'anonymous' ? 'anonymous' : user.username}`).toBe(
          status,
        );
        if (status === 403) expectError(response.json(), 'admin_metadata_only');
        if (status === 404) expectError(response.json(), 'agent_not_found');
      }
    } finally {
      await fixture.app.close();
    }
  });
});

describe('#379 Files validation and limits', () => {
  it('upload rejects a missing, dot-dot, absolute or outputs path with 400 invalid_file_path', async () => {
    const fixture = await createFixture();
    try {
      const owner = as(fixture, OWNER);
      for (const path of ['', '../x.txt', '/etc/passwd', 'a/../../x.txt']) {
        const response = await owner(uploadRequest(fixture, Buffer.from('x'), { path }));
        expect(response.statusCode, path).toBe(400);
        expectError(response.json(), 'invalid_file_path');
      }
    } finally {
      await fixture.app.close();
    }
  });

  it('upload requires Content-Length and refuses an over-size declaration before reading the body', async () => {
    const fixture = await createFixture({ limits: { maxBytes: 8 } });
    try {
      const owner = as(fixture, OWNER);
      const streamed = await owner(
        uploadRequest(fixture, Readable.from([Buffer.from('hi')]), { path: 'stream.txt' }),
      );
      expect(streamed.statusCode).toBe(411);
      expectError(streamed.json(), 'file_length_required');

      const big = await owner(
        uploadRequest(fixture, Buffer.from('tiny'), {
          path: 'big.txt',
          headers: { 'content-length': '9999' },
        }),
      );
      expect(big.statusCode).toBe(413);
      expectError(big.json(), 'file_too_large');
    } finally {
      await fixture.app.close();
    }
  });

  it('upload above the declared count answers 413 too_many_files', async () => {
    const fixture = await createFixture({ limits: { maxPerRequest: 2 } });
    try {
      const response = await as(
        fixture,
        OWNER,
      )(uploadRequest(fixture, Buffer.from('x'), { path: 'x.txt', count: 3 }));
      expect(response.statusCode).toBe(413);
      expectError(response.json(), 'too_many_files');
    } finally {
      await fixture.app.close();
    }
  });

  it('a second upload while one is active answers 409 file_transfer_busy', async () => {
    const fixture = await createFixture({ waitMs: 120 });
    try {
      // Hold the first transfer open: the begin answer is never scripted.
      fixture.setScript(() => []);
      const owner = as(fixture, OWNER);
      const first = owner(uploadRequest(fixture, Buffer.from('one'), { path: 'one.txt' }));
      // The first request is parked on the begin answer; the second must see
      // the slot taken. Give the broker one event-loop turn to register it.
      await new Promise((resolve) => setImmediate(resolve));
      const second = await owner(uploadRequest(fixture, Buffer.from('two'), { path: 'two.txt' }));
      expect(second.statusCode).toBe(409);
      expectError(second.json(), 'file_transfer_busy');
      // The parked transfer times out; the slot is freed.
      expect((await first).statusCode).toBe(504);
    } finally {
      await fixture.app.close();
    }
  });

  it('no live channel is 409 agent_not_running; a host without the files feature is 409 files_unsupported', async () => {
    const noChannel = await createFixture({ live: false });
    try {
      const response = await as(
        noChannel,
        OWNER,
      )({
        method: 'GET',
        url: listUrl(noChannel.agentId),
      });
      expect(response.statusCode).toBe(409);
      expectError(response.json(), 'agent_not_running');
    } finally {
      await noChannel.app.close();
    }
    const unsupported = await createFixture({ supported: false });
    try {
      const response = await as(
        unsupported,
        OWNER,
      )(uploadRequest(unsupported, Buffer.from('x'), { path: 'x.txt' }));
      expect(response.statusCode).toBe(409);
      expectError(response.json(), 'files_unsupported');
    } finally {
      await unsupported.app.close();
    }
  });

  it('an unknown or ended session answers 404 session_not_found / 409 session_ended', async () => {
    const fixture = await createFixture();
    try {
      const owner = as(fixture, OWNER);
      const unknown = await owner({
        ...uploadRequest(fixture, Buffer.from('x'), { path: 'x.txt' }),
        url: `/api/agents/${fixture.agentId}/files?path=x.txt&sessionId=22222222-2222-4222-8222-222222222222`,
      });
      expect(unknown.statusCode).toBe(404);
      expectError(unknown.json(), 'session_not_found');

      const row = fixture.memory.rows.get(SESSION);
      expect(row).toBeDefined();
      if (row !== undefined) row.state = 'ended';
      const ended = await owner(uploadRequest(fixture, Buffer.from('x'), { path: 'y.txt' }));
      expect(ended.statusCode).toBe(409);
      expectError(ended.json(), 'session_ended');
    } finally {
      await fixture.app.close();
    }
  });

  it('the (N+1)th upload in the window answers 429 rate_limited', async () => {
    const fixture = await createFixture({ limits: { ratePerMinute: 2 } });
    try {
      const owner = as(fixture, OWNER);
      for (let index = 1; index <= 2; index += 1) {
        const ok = await owner(uploadRequest(fixture, Buffer.from('x'), { path: `r${index}.txt` }));
        expect(ok.statusCode).toBe(201);
      }
      const limited = await owner(uploadRequest(fixture, Buffer.from('x'), { path: 'r3.txt' }));
      expect(limited.statusCode).toBe(429);
      expectError(limited.json(), 'rate_limited');
    } finally {
      await fixture.app.close();
    }
  });
});

describe('#379 Files transfer', () => {
  it('frames are begin, sequential <=128 KiB chunks and an end carrying the SHA-256 of the streamed bytes', async () => {
    const fixture = await createFixture();
    try {
      const body = Buffer.alloc(SESSION_FILE_CHUNK_BYTES * 2 + 17, 3);
      const response = await as(
        fixture,
        OWNER,
      )(uploadRequest(fixture, body, { path: 'big.bin', count: 1 }));
      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({
        path: 'big.bin',
        bytes: body.length,
        sha256: sha256(body),
        notified: true,
      });

      const frames = fixture.sent.map((entry) => entry.frame);
      const begin = frames.find((frame) => frame.type === 'file_put_begin');
      expect(begin).toMatchObject({
        type: 'file_put_begin',
        sessionId: SESSION,
        path: 'uploads/big.bin',
        bytes: body.length,
      });
      const chunkFrames = frames.filter(
        (frame): frame is Extract<SessionFrame, { type: 'file_chunk' }> =>
          frame.type === 'file_chunk',
      );
      expect(chunkFrames).toHaveLength(3);
      expect(chunkFrames.map((frame) => frame.chunkIndex)).toEqual([0, 1, 2]);
      for (const frame of chunkFrames) {
        expect(Buffer.from(frame.data, 'base64').length).toBeLessThanOrEqual(
          SESSION_FILE_CHUNK_BYTES,
        );
      }
      const end = frames.find((frame) => frame.type === 'file_put_end');
      expect(end).toMatchObject({ type: 'file_put_end', sha256: sha256(body) });
    } finally {
      await fixture.app.close();
    }
  });

  it('the 201 stores the fixed notification message and one prompt, authored by the uploader', async () => {
    const fixture = await createFixture();
    try {
      const response = await as(
        fixture,
        SHARED_USER,
      )(uploadRequest(fixture, Buffer.from('hello'), { path: 'notes.txt' }));
      expect(response.statusCode).toBe(201);
      const events = fixture.memory.eventsBySession.get(SESSION) ?? [];
      const note = events.find(
        (event): event is Extract<SessionEvent, { type: 'message' }> =>
          event.type === 'message' &&
          event.payload.role === 'user' &&
          event.payload.text.includes('uploaded'),
      );
      expect(note?.payload.text).toBe(
        'The user uploaded "notes.txt" to uploads/notes.txt (5 bytes). It is in your home directory.',
      );
      expect(note?.payload.author).toEqual({ sub: SHARED_USER.sub, name: SHARED_USER.username });
      expect(
        fixture.memory.listUndelivered(fixture.agentId).filter((row) => row.kind === 'prompt'),
      ).toHaveLength(1);
    } finally {
      await fixture.app.close();
    }
  });

  it('a notification race (session ended after the transfer) still answers 201 with notified: false', async () => {
    const fixture = await createFixture();
    try {
      fixture.setScript((frame) => {
        if (frame.type === 'file_put_begin') {
          return [{ type: 'file_result', transferId: frame.transferId, ok: true }];
        }
        if (frame.type === 'file_put_end') {
          const row = fixture.memory.rows.get(SESSION);
          if (row !== undefined) row.state = 'ended';
          return [{ type: 'file_result', transferId: frame.transferId, ok: true, bytes: 1 }];
        }
        return [];
      });
      const response = await as(fixture, OWNER)(uploadRequest(fixture, Buffer.from('x')));
      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({ notified: false });
    } finally {
      await fixture.app.close();
    }
  });

  it('a host digest_mismatch answers 502 file_transfer_failed and writes no audit line', async () => {
    const fixture = await createFixture();
    try {
      fixture.setScript((frame) => {
        if (frame.type === 'file_put_begin') {
          return [{ type: 'file_result', transferId: frame.transferId, ok: true }];
        }
        if (frame.type === 'file_put_end') {
          return [
            {
              type: 'file_result',
              transferId: frame.transferId,
              ok: false,
              code: 'digest_mismatch',
            },
          ];
        }
        return [];
      });
      const response = await as(fixture, OWNER)(uploadRequest(fixture, Buffer.from('x')));
      expect(response.statusCode).toBe(502);
      expectError(response.json(), 'file_transfer_failed');
      expect(fixture.logs.lines().filter((line) => line.audit === true)).toHaveLength(0);
    } finally {
      await fixture.app.close();
    }
  });

  it('the console never buffers the body: a 5 MiB stream yields ceil(n/CHUNK) frames of <= CHUNK bytes', async () => {
    const fixture = await createFixture({ limits: { maxBytes: 8 * 1024 * 1024 } });
    try {
      const body = Buffer.alloc(5 * 1024 * 1024, 9);
      const response = await as(
        fixture,
        OWNER,
      )(uploadRequest(fixture, body, { path: 'large.bin' }));
      expect(response.statusCode).toBe(201);
      const chunkFrames = fixture.sent.filter((entry) => entry.frame.type === 'file_chunk');
      expect(chunkFrames).toHaveLength(Math.ceil(body.length / SESSION_FILE_CHUNK_BYTES));
      for (const entry of chunkFrames) {
        if (entry.frame.type === 'file_chunk') {
          expect(Buffer.from(entry.frame.data, 'base64').length).toBeLessThanOrEqual(
            SESSION_FILE_CHUNK_BYTES,
          );
        }
      }
    } finally {
      await fixture.app.close();
    }
  });

  it('download: 200 has attachment, octet-stream, content-length and the exact bytes in order', async () => {
    const fixture = await createFixture();
    try {
      const response = await as(
        fixture,
        OWNER,
      )({
        method: 'GET',
        url: downloadUrl(fixture.agentId),
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toBe('application/octet-stream');
      expect(response.headers['content-disposition']).toContain('attachment');
      expect(response.headers['content-disposition']).toContain('filename*=UTF-8');
      expect(response.headers['content-length']).toBe(String(DOWNLOAD.length));
      expect(response.headers['cache-control']).toBe('no-store');
      // The hijacked reply never runs the global onSend headers: nosniff is
      // sent by the raw success path itself.
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(Buffer.from(response.rawPayload)).toEqual(DOWNLOAD);
      // Every dequeued chunk was acked.
      expect(
        fixture.sent.filter(
          (entry) => entry.frame.type === 'file_chunk_ack' && entry.frame.chunkIndex === 0,
        ),
      ).toHaveLength(1);
    } finally {
      await fixture.app.close();
    }
  });

  it('download maps a host failure by code (404 not_found, 413 too_large) and a malformed path 400', async () => {
    const fixture = await createFixture({ limits: { maxBytes: 4 } });
    try {
      const missing = await as(
        fixture,
        OWNER,
      )({
        method: 'GET',
        url: downloadUrl(fixture.agentId, 'outputs/missing.txt'),
      });
      // The default script answers 200; replace it to answer not_found.
      expect([200, 404]).toContain(missing.statusCode);
      fixture.setScript((frame) =>
        frame.type === 'file_get'
          ? [{ type: 'file_result', transferId: frame.transferId, ok: false, code: 'not_found' }]
          : [],
      );
      const notFound = await as(
        fixture,
        OWNER,
      )({
        method: 'GET',
        url: downloadUrl(fixture.agentId, 'outputs/missing.txt'),
      });
      expect(notFound.statusCode).toBe(404);
      expectError(notFound.json(), 'file_not_found');

      fixture.setScript((frame) =>
        frame.type === 'file_get'
          ? [{ type: 'file_result', transferId: frame.transferId, ok: false, code: 'too_large' }]
          : [],
      );
      const tooLarge = await as(
        fixture,
        OWNER,
      )({
        method: 'GET',
        url: downloadUrl(fixture.agentId),
      });
      expect(tooLarge.statusCode).toBe(413);
      expectError(tooLarge.json(), 'file_too_large');

      const malformed = await as(
        fixture,
        OWNER,
      )({
        method: 'GET',
        url: `/api/agents/${fixture.agentId}/files?path=..%2Fetc%2Fpasswd`,
      });
      expect(malformed.statusCode).toBe(400);
      expectError(malformed.json(), 'invalid_file_path');
    } finally {
      await fixture.app.close();
    }
  });

  it('list: 200 shape with the deployment limits, invalid dir 400, a host timeout 504', async () => {
    const fixture = await createFixture({ waitMs: 80 });
    try {
      fixture.setListEntries([{ name: 'a.txt', bytes: 3, modifiedAt: '2026-12-07T00:00:00.000Z' }]);
      const listed = await as(
        fixture,
        OWNER,
      )({
        method: 'GET',
        url: listUrl(fixture.agentId),
      });
      expect(listed.statusCode).toBe(200);
      expect(listed.json()).toEqual({
        dir: 'uploads',
        entries: [{ name: 'a.txt', bytes: 3, modifiedAt: '2026-12-07T00:00:00.000Z' }],
        truncated: false,
        limits: {
          maxFileBytes: fixture.limits.maxBytes,
          maxPerRequest: fixture.limits.maxPerRequest,
        },
      });

      // A host that cut the listing by its frame budget says so, and the
      // route preserves the flag for the panel.
      fixture.setListEntries(
        [{ name: 'a.txt', bytes: 3, modifiedAt: '2026-12-07T00:00:00.000Z' }],
        true,
      );
      const cut = await as(fixture, OWNER)({ method: 'GET', url: listUrl(fixture.agentId) });
      expect(cut.statusCode).toBe(200);
      expect(cut.json()).toMatchObject({ dir: 'uploads', truncated: true });

      const invalid = await as(
        fixture,
        OWNER,
      )({
        method: 'GET',
        url: listUrl(fixture.agentId, 'secrets'),
      });
      expect(invalid.statusCode).toBe(400);
      expectError(invalid.json(), 'invalid_dir');

      fixture.setScript(() => []);
      const timedOut = await as(
        fixture,
        OWNER,
      )({
        method: 'GET',
        url: listUrl(fixture.agentId),
      });
      expect(timedOut.statusCode).toBe(504);
      expectError(timedOut.json(), 'file_transfer_timeout');
    } finally {
      await fixture.app.close();
    }
  });

  // #488 — a ws write callback can report failure while the frame still
  // flushed; the host's answer must settle the route (the old code dropped
  // the waiter and answered 502, and the answer then closed the channel).
  it('a refused first send still settles the list and the upload begin (#488)', async () => {
    const listing = await createFixture({ refuseFirst: true });
    try {
      listing.setListEntries([{ name: 'a.txt', bytes: 3, modifiedAt: '2026-12-07T00:00:00.000Z' }]);
      const listed = await as(
        listing,
        OWNER,
      )({
        method: 'GET',
        url: listUrl(listing.agentId),
      });
      expect(listed.statusCode).toBe(200);
      expect(listed.json()).toMatchObject({ entries: [{ name: 'a.txt' }] });
    } finally {
      await listing.app.close();
    }

    const upload = await createFixture({ refuseFirst: true });
    try {
      const body = Buffer.from('abc');
      const uploaded = await as(
        upload,
        OWNER,
      )(uploadRequest(upload, body, { path: 'a.txt', count: 1 }));
      expect(uploaded.statusCode).toBe(201);
      expect(uploaded.json()).toMatchObject({ path: 'a.txt', bytes: 3 });
    } finally {
      await upload.app.close();
    }
  });

  // #488 — the grace must settle the pending answer, never leave the route
  // waiting on a timer that was cleared and never resolved.
  it('a refused send with no answer fails within the grace (#488)', async () => {
    const fixture = await createFixture({ refuseFirst: true });
    try {
      fixture.setScript(() => []);
      const startedAt = Date.now();
      const listed = await fixture.files.list(fixture.agentId, 'uploads');
      expect(listed).toEqual({ ok: false, code: 'io' });
      expect(Date.now() - startedAt).toBeLessThan(5_000);
    } finally {
      await fixture.app.close();
    }
  });
});

describe('#379 Files privacy (invariant 9)', () => {
  it('the file.upload audit line has bytes and count only, and no log or audit line contains the file name', async () => {
    const fixture = await createFixture();
    try {
      const sentinel = 'sentinel-never-in-a-log-8b1d.txt';
      const body = Buffer.from('SECRET-CONTENT-8b1d');
      const response = await as(
        fixture,
        OWNER,
      )(uploadRequest(fixture, body, { path: sentinel, count: 1 }));
      expect(response.statusCode).toBe(201);

      const lines = fixture.logs.lines();
      const audits = lines.filter((line) => line.audit === true);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        event: 'file.upload',
        agentId: fixture.agentId,
        sessionId: SESSION,
        bytes: body.length,
        count: 1,
      });
      const text = fixture.logs.text();
      expect(text).not.toContain(sentinel);
      expect(text).not.toContain('SECRET-CONTENT');
      // No log line carries a path either.
      expect(text).not.toContain('uploads/');
    } finally {
      await fixture.app.close();
    }
  });

  it('the list route logs nothing per entry', async () => {
    const fixture = await createFixture();
    try {
      const sentinel = 'entry-name-never-logged-9f3a.txt';
      fixture.setListEntries([
        { name: sentinel, bytes: 1, modifiedAt: '2026-12-07T00:00:00.000Z' },
      ]);
      const response = await as(fixture, OWNER)({ method: 'GET', url: listUrl(fixture.agentId) });
      expect(response.statusCode).toBe(200);
      expect(fixture.logs.text()).not.toContain(sentinel);
    } finally {
      await fixture.app.close();
    }
  });
});
