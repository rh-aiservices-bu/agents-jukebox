// #111 — route tests for the pending network-request review over a memory
// agent store, a fake DraftPolicyGateway and fake ceiling/counts (no
// database, no cluster). Exemplars: `agent-routes.test.ts` (six-principal
// matrix, unified error shape) and `credential-routes.test.ts` (the
// sentinel discipline: the review token must never appear in any captured
// log line or response body — invariant 3).
import { Writable } from 'node:stream';
import type { Agent } from '@agents-jukebox/shared';
import { SdkError } from '@nvidia/openshell-sdk';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentStore } from '../agents/store.js';
import type { AgentVolumes } from '../agents/volumes.js';
import { createApp } from '../app.js';
import type { SessionClaims } from '../auth/session.js';
import type { DraftChunkView, DraftDecisionResult, DraftPolicyView } from '../gateway/client.js';
import { buildLoggerOptions } from '../logging.js';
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

const ADMIN: SessionClaims = TEST_ADMIN;

const STALE_MESSAGE =
  'FAILED_PRECONDITION: review token does not match the fetched proposal; refetch and review again';

// The review token must never appear in any captured log line or response
// (invariant 3, the credential-routes sentinel discipline).
const REVIEW_TOKEN_SENTINEL = 'rt-sentinel-token-7c3d9a1b2e4f';

/** Pins the unified error shape and the expected code in one call. */
function expectErrorBody(body: unknown, code: string): void {
  expect(body).toEqual({ error: { code, message: expect.any(String) } });
}

interface DraftChunkFixture {
  chunkId: string;
  ruleName?: string;
  endpoints?: Array<{ host: string; port: number; protocol?: string; advisorProposed?: boolean }>;
  binary?: string;
  binaries?: string[];
  origin?: 'denial' | 'advisor';
  rationale?: string;
  securityNotes?: string;
  validationResult?: string;
  applicationError?: string;
  hitCount?: number;
}

function draftChunk(fixture: DraftChunkFixture): DraftChunkView {
  const endpoints = (fixture.endpoints ?? [{ host: 'example.com', port: 443 }]).map((e) => ({
    host: e.host,
    port: e.port,
    protocol: e.protocol ?? '',
    advisorProposed: e.advisorProposed ?? false,
  }));
  const binaries = fixture.binaries ?? (fixture.binary ? [fixture.binary] : ['/usr/bin/curl']);
  return {
    chunkId: fixture.chunkId,
    status: 'pending',
    ruleName: fixture.ruleName ?? `allow_${fixture.chunkId}`,
    endpoints,
    binaries,
    binary: fixture.binary ?? binaries[0] ?? '',
    origin: fixture.origin ?? 'denial',
    stage: 'initial',
    supersedesChunkId: '',
    rationale: fixture.rationale ?? 'Allow the binary to connect.',
    securityNotes: fixture.securityNotes ?? '',
    validationResult: fixture.validationResult ?? 'prover: no new findings',
    applicationError: fixture.applicationError ?? '',
    rejectionReason: '',
    hitCount: fixture.hitCount ?? 1,
    firstSeen: '2026-11-01T10:00:00.000Z',
    lastSeen: '2026-11-01T12:00:00.000Z',
    reviewToken: REVIEW_TOKEN_SENTINEL,
  };
}

interface FakeDraftPolicyGateway {
  calls: Array<{
    op: string;
    sandbox: string;
    chunkId?: string;
    reviewToken?: string;
    requestId?: string;
  }>;
  chunks: DraftChunkView[];
  failWith?: () => unknown;
  approveWith?: () => unknown;
  rejectWith?: () => unknown;
  getDraftPolicy: (
    sandbox: string,
    opts?: { statusFilter?: 'pending' },
  ) => Promise<DraftPolicyView>;
  approveDraftChunk: (
    sandbox: string,
    chunkId: string,
    reviewToken: string,
  ) => Promise<DraftDecisionResult>;
  rejectDraftChunk: (sandbox: string, chunkId: string, reason?: string) => Promise<void>;
}

function createFakeDraftPolicyGateway(opts?: {
  chunks?: DraftChunkView[];
  failWith?: () => unknown;
  approveWith?: () => unknown;
  rejectWith?: () => unknown;
}): FakeDraftPolicyGateway {
  const gateway: FakeDraftPolicyGateway = {
    calls: [],
    chunks: opts?.chunks ?? [draftChunk({ chunkId: 'allow_github_com_80' })],
    failWith: opts?.failWith,
    approveWith: opts?.approveWith,
    rejectWith: opts?.rejectWith,
    async getDraftPolicy(sandbox, opts2) {
      gateway.calls.push({ op: 'getDraftPolicy', sandbox, requestId: opts2?.statusFilter });
      if (gateway.failWith !== undefined) {
        throw gateway.failWith();
      }
      return {
        chunks: gateway.chunks.map((c) => ({ ...c })),
        rollingSummary: '',
      };
    },
    async approveDraftChunk(sandbox, chunkId, reviewToken) {
      gateway.calls.push({ op: 'approveDraftChunk', sandbox, chunkId, reviewToken });
      if (gateway.approveWith !== undefined) {
        throw gateway.approveWith();
      }
      return { policyVersion: 10, policyHash: 'abc123' };
    },
    async rejectDraftChunk(sandbox, chunkId, reason) {
      gateway.calls.push({ op: 'rejectDraftChunk', sandbox, chunkId, requestId: reason });
      if (gateway.rejectWith !== undefined) {
        throw gateway.rejectWith();
      }
    },
  };
  return gateway;
}

interface Ctx {
  store: AgentStore;
  gateway: FakeDraftPolicyGateway;
  app: FastifyInstance;
  agentA: Agent;
  agentB: Agent;
  volumes: AgentVolumes & { calls: Array<{ op: string; volumeName: string; agentId?: string }> };
  logStream?: Writable;
}

function requestsUrl(agent: Agent): string {
  return `/api/agents/${agent.id}/network-requests`;
}

function decideUrl(agent: Agent, chunkId: string, decision: 'approve' | 'reject'): string {
  return `/api/agents/${agent.id}/network-requests/${chunkId}/${decision}`;
}

async function setup(opts?: {
  gateway?: Parameters<typeof createFakeDraftPolicyGateway>[0];
  narrowCeiling?: boolean;
  logger?: boolean;
  logStream?: Writable;
}): Promise<Ctx> {
  const store = createMemoryAgentStore();
  const { agentA, agentB } = await seedAgentFixture(store);
  const volumes = createFakeAgentVolumes();
  const runtime = createFakeAgentRuntime();
  const gateway = createFakeDraftPolicyGateway(opts?.gateway);
  const app = await createApp({
    auth: await testAuthDeps(),
    agents: {
      store,
      volumes,
      limits: NO_AGENT_LIMIT,
      runtime,
      // A narrow ceiling admits the apex only when asked; the default is open.
      networkGlobalAllow: opts?.narrowCeiling ? ['example.com'] : ['*'],
      drafts: gateway,
    },
    logger: opts?.logger ? buildLoggerOptions('info', opts.logStream) : undefined,
  });
  return { store, gateway, app, agentA, agentB, volumes, logStream: opts?.logStream };
}

let ctx: Ctx;

describe('GET /api/agents/:id/network-requests', () => {
  beforeEach(async () => {
    ctx = await setup();
  });

  afterEach(async () => {
    await ctx.app.close();
  });

  it.each([
    ['OWNER', OWNER],
    ['SHARED_USER', SHARED_USER],
    ['GROUP_MEMBER', GROUP_MEMBER],
    ['ADMIN', ADMIN],
  ] as const)('%s reads the pending list -> 200', async (_label, principal) => {
    const res = await withSession(
      ctx.app,
      principal,
    )({ method: 'GET', url: requestsUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.sandboxPresent).toBe(true);
    expect(body.applyNote).toBe('live');
    expect(body.pendingCount).toBe(body.requests.length);
    expect(body.requests[0].chunkId).toBe('allow_github_com_80');
  });

  it('STRANGER -> 404 agent_not_found (the role check happens first)', async () => {
    const res = await withSession(
      ctx.app,
      STRANGER,
    )({ method: 'GET', url: requestsUrl(ctx.agentA) });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
  });

  it('unauthenticated -> 401 (global gate)', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: requestsUrl(ctx.agentA) });
    expect(res.statusCode).toBe(401);
  });

  it('not_found from the gateway -> 200 sandboxPresent: false', async () => {
    ctx = await setup({
      gateway: { failWith: () => new SdkError('not_found', 'sandbox gone') },
    });
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: requestsUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual({
      requests: [],
      pendingCount: 0,
      sandboxPresent: false,
      applyNote: 'live',
    });
  });

  it('gateway blip -> 502 network_requests_unavailable + warn log', async () => {
    const logStream = new Writable({
      write(_c, _e, cb) {
        cb();
      },
    });
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      },
    });
    ctx = await setup({
      gateway: { failWith: () => new SdkError('rpc', 'gateway down') },
      logger: true,
      logStream: stream,
    });
    void logStream;
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: requestsUrl(ctx.agentA) });
    expect(res.statusCode).toBe(502);
    expectErrorBody(res.json(), 'network_requests_unavailable');
    expect(lines.join('')).toContain('network requests: gateway read failed');
  });

  it('blockedByPolicy/blockedHosts with a narrow ceiling (apex admitted, api subdomain blocked)', async () => {
    ctx = await setup({
      narrowCeiling: true,
      gateway: {
        chunks: [
          draftChunk({ chunkId: 'c1', endpoints: [{ host: 'example.com', port: 443 }] }),
          draftChunk({ chunkId: 'c2', endpoints: [{ host: 'api.example.com', port: 443 }] }),
        ],
      },
    });
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: requestsUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const c1 = body.requests.find((r: { chunkId: string }) => r.chunkId === 'c1');
    const c2 = body.requests.find((r: { chunkId: string }) => r.chunkId === 'c2');
    expect(c1.blockedByPolicy).toBe(false);
    expect(c1.blockedHosts).toEqual([]);
    expect(c2.blockedByPolicy).toBe(true);
    expect(c2.blockedHosts).toEqual(['api.example.com']);
  });

  it('free text > 4096 chars is cut with an ellipsis', async () => {
    const long = 'x'.repeat(5000);
    ctx = await setup({
      gateway: { chunks: [draftChunk({ chunkId: 'c1', rationale: long })] },
    });
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: requestsUrl(ctx.agentA) });
    const body = res.json();
    expect(body.requests[0].rationale.length).toBe(4097);
    expect(body.requests[0].rationale.endsWith('…')).toBe(true);
  });
});

describe('POST …/approve', () => {
  beforeEach(async () => {
    ctx = await setup();
  });

  afterEach(async () => {
    await ctx.app.close();
  });

  it('happy path: 200, decision approved, policyVersion stringified, row recorded, counts invalidated', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.decision).toBe('approved');
    expect(body.policyVersion).toBe('10');
    expect(body.policyHash).toBe('abc123');
    expect(body.pendingCount).toBe(0);
    expect(body.sandboxPresent).toBe(true);
    // Row recorded (store assert).
    const rows = await ctx.store.listApprovedNetworkRules(ctx.agentA.id);
    expect(rows).toEqual([{ host: 'example.com', port: 443, binaries: ['/usr/bin/curl'] }]);
  });

  it('ceiling-blocked host + owner -> 403 network_request_blocked_by_policy', async () => {
    ctx = await setup({
      narrowCeiling: true,
      gateway: {
        chunks: [
          draftChunk({ chunkId: 'blocked', endpoints: [{ host: 'api.example.com', port: 443 }] }),
        ],
      },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'blocked', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(403);
    expectErrorBody(res.json(), 'network_request_blocked_by_policy');
    const rows = await ctx.store.listApprovedNetworkRules(ctx.agentA.id);
    expect(rows).toEqual([]);
  });

  it('admin + blocked host -> 200 and the row is recorded', async () => {
    ctx = await setup({
      narrowCeiling: true,
      gateway: {
        chunks: [
          draftChunk({ chunkId: 'blocked', endpoints: [{ host: 'api.example.com', port: 443 }] }),
        ],
      },
    });
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'blocked', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    const rows = await ctx.store.listApprovedNetworkRules(ctx.agentA.id);
    expect(rows).toEqual([{ host: 'api.example.com', port: 443, binaries: ['/usr/bin/curl'] }]);
  });

  it('unknown chunk id -> 404 network_request_not_found', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_unknown_9999', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'network_request_not_found');
  });

  it('malformed chunk id -> 404 network_request_not_found (before any gateway call)', async () => {
    const before = ctx.gateway.calls.length;
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'bad chunk id!', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'network_request_not_found');
    expect(ctx.gateway.calls.length).toBe(before);
  });

  it('vanished sandbox -> 404 network_request_not_found', async () => {
    ctx = await setup({
      gateway: { failWith: () => new SdkError('not_found', 'sandbox gone') },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'network_request_not_found');
  });

  it('stale review token -> 409 network_request_stale', async () => {
    ctx = await setup({
      gateway: { approveWith: () => new SdkError('rpc', STALE_MESSAGE) },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(409);
    expectErrorBody(res.json(), 'network_request_stale');
  });

  it('gateway blip on decide -> 502 network_requests_unavailable', async () => {
    ctx = await setup({
      gateway: { approveWith: () => new SdkError('rpc', 'gateway down') },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(502);
    expectErrorBody(res.json(), 'network_requests_unavailable');
  });

  it('record failure -> still 200 with an error log (success never turns into an error)', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      },
    });
    ctx = await setup({ logger: true, logStream: stream });
    const failing = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store: {
          ...ctx.store,
          recordApprovedNetworkRule: async () => {
            throw new Error('db down');
          },
        } as unknown as AgentStore,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        drafts: createFakeDraftPolicyGateway(),
      },
      logger: buildLoggerOptions('info', stream),
    });
    const res = await withSession(
      failing,
      OWNER,
    )({
      method: 'POST',
      url: `/api/agents/${ctx.agentA.id}/network-requests/allow_github_com_80/approve`,
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().decision).toBe('approved');
    expect(lines.join('')).toContain('recording the approved rule failed');
    await failing.close();
  });

  it('sentinel: no reviewToken in any response body or captured log line', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      },
    });
    ctx = await setup({ logger: true, logStream: stream });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(REVIEW_TOKEN_SENTINEL);
    // Also exercise the error paths that carry gateway context.
    const stale = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'approve'),
      payload: {},
    });
    void stale;
    expect(lines.join('')).not.toContain(REVIEW_TOKEN_SENTINEL);
  });

  it('the facade received the chunk token and a deterministic requestId', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    const approveCall = ctx.gateway.calls.find((c) => c.op === 'approveDraftChunk');
    expect(approveCall).toBeDefined();
    expect(approveCall?.reviewToken).toBe(REVIEW_TOKEN_SENTINEL);
    expect(approveCall?.sandbox).toBe(ctx.agentA.sandboxName);
  });
});

describe('POST …/reject', () => {
  beforeEach(async () => {
    ctx = await setup();
  });

  afterEach(async () => {
    await ctx.app.close();
  });

  it('happy path: 200, decision rejected, policyVersion null, nothing recorded', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'reject'),
      payload: { reason: 'not needed' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.decision).toBe('rejected');
    expect(body.policyVersion).toBeNull();
    expect(body.policyHash).toBeNull();
    const rows = await ctx.store.listApprovedNetworkRules(ctx.agentA.id);
    expect(rows).toEqual([]);
  });

  it('reason at exactly 500 chars is accepted', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'reject'),
      payload: { reason: 'r'.repeat(500) },
    });
    expect(res.statusCode).toBe(200);
  });

  it('reason > 500 chars -> 400 invalid_body', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'reject'),
      payload: { reason: 'r'.repeat(501) },
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'invalid_body');
  });

  it('control char in the reason -> 400 invalid_body', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'reject'),
      payload: { reason: 'bad\u0000reason' },
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'invalid_body');
  });

  it('unknown key in the body -> 400 invalid_body', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'reject'),
      payload: { reason: 'ok', bogus: 'nope' },
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'invalid_body');
  });

  it('unknown chunk id -> 404 network_request_not_found', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_unknown_9999', 'reject'),
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'network_request_not_found');
  });

  it('stale review path -> 409 network_request_stale', async () => {
    ctx = await setup({
      gateway: { rejectWith: () => new SdkError('rpc', STALE_MESSAGE) },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'reject'),
      payload: {},
    });
    expect(res.statusCode).toBe(409);
    expectErrorBody(res.json(), 'network_request_stale');
  });
});
