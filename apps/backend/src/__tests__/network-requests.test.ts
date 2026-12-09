// #111 — route tests for the pending network-request review over a memory
// agent store, a fake DraftPolicyGateway and fake ceiling/counts (no
// database, no cluster). Exemplars: `agent-routes.test.ts` (six-principal
// matrix, unified error shape) and `credential-routes.test.ts` (the
// sentinel discipline: the review token must never appear in any captured
// log line or response body — invariant 3).
import { Writable } from 'node:stream';
import type { Agent, ApprovedNetworkRule } from '@agents-jukebox/shared';
import { SdkError } from '@ai-openshell/sdk';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_BUSY } from '../agents/access.js';
import { deriveApplyNote } from '../agents/network-requests.js';
import type { AgentStore } from '../agents/store.js';
import type { AgentVolumes } from '../agents/volumes.js';
import { createApp } from '../app.js';
import type { SessionClaims } from '../auth/session.js';
import type { ApprovedRuleRowInput } from '../db/index.js';
import type { DraftChunkView, DraftDecisionResult, DraftPolicyView } from '../gateway/client.js';
import { buildLoggerOptions } from '../logging.js';
import { composeEffectiveNetworkPolicy } from '../policy/network.js';
import type { CeilingState } from '../policy/network-ceiling.js';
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
import { TEST_ADMIN, TEST_PUBLIC_URL, testAuthDeps, withSession } from './helpers/auth.js';
import { createMemoryHarnessStore } from './helpers/harnesses.js';
import { createMemorySharedRegistryStore } from './helpers/shared-registry.js';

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
  endpoints?: Array<{
    host: string;
    port: number;
    protocol?: string;
    advisorProposed?: boolean;
    // #178 review fields — the factory defaults them to the COMPOSER
    // default (clean chunk = approvable) so every pre-existing test stays
    // green unchanged.
    allowedIps?: string[];
    enforcement?: string;
    tls?: string;
    access?: string;
    rules?: Array<Record<string, unknown>>;
    // Round-1 F1: the facade's populated-outside-the-shape names (the
    // fixture mirrors the DraftChunkEndpoint contract).
    unapprovableExtras?: string[];
  }>;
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
    allowedIps: e.allowedIps ?? [],
    enforcement: e.enforcement ?? 'ENFORCE',
    tls: e.tls ?? 'UNSPECIFIED',
    access: e.access ?? 'UNSPECIFIED',
    // The fixture option carries rule SHAPES (proto-honest); the facade
    // view carries the COUNT (#178).
    rules: (e.rules ?? []).length,
    unapprovableExtras: e.unapprovableExtras ?? [],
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
    reason?: string;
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
  rejectDraftChunk: (
    sandbox: string,
    chunkId: string,
    reason: string | undefined,
    reviewToken: string,
  ) => Promise<void>;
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
      gateway.calls.push({ op: 'getDraftPolicy', sandbox, reason: opts2?.statusFilter });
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
    async rejectDraftChunk(sandbox, chunkId, reason, reviewToken) {
      gateway.calls.push({
        op: 'rejectDraftChunk',
        sandbox,
        chunkId,
        reason,
        reviewToken,
      });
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
  // #354 — a chat-declared ccbox row, so the compose budget counts the
  // platform rule (the seeded ccbox row declares chat since #385; a fixture
  // may still force it for a terminal-only variation).
  chatHarness?: boolean;
}): Promise<Ctx> {
  const store = createMemoryAgentStore();
  const { agentA, agentB } = await seedAgentFixture(store);
  const volumes = createFakeAgentVolumes();
  const runtime = createFakeAgentRuntime();
  const gateway = createFakeDraftPolicyGateway(opts?.gateway);
  const harnessStore = createMemoryHarnessStore();
  if (opts?.chatHarness === true) {
    await harnessStore.updateHarness('ccbox', {
      interfaces: ['terminal', 'chat'],
      sessionCommand: ['opencode', 'acp'],
      sessionResume: true,
    });
  }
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
      harnessStore: opts?.chatHarness === true ? harnessStore : undefined,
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

  it('a failing badge sweep leaves one warn on the app logger (round-2 L6)', async () => {
    // The unit test injects its own sink, so deleting `log: app.log` in
    // app.ts would keep the suite green while production went silent.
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
    const res = await withSession(ctx.app, ADMIN)({ method: 'GET', url: '/api/agents' });
    expect(res.statusCode).toBe(200);
    const out = lines.join('');
    expect(out).toContain('agent pending-network-request count read failed');
    expect(out).toContain('"code":"rpc"');
    expect(out).not.toContain('gateway down');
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

  it('free text > 4096 chars is cut with an ellipsis INSIDE the 4096 cap', async () => {
    const long = 'x'.repeat(5000);
    ctx = await setup({
      gateway: { chunks: [draftChunk({ chunkId: 'c1', rationale: long })] },
    });
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: requestsUrl(ctx.agentA) });
    const body = res.json();
    expect(body.requests[0].rationale.length).toBe(4096);
    expect(body.requests[0].rationale.endsWith('…')).toBe(true);
  });

  it('an IP literal is listed as unsupportedHosts, never as blockedByPolicy', async () => {
    ctx = await setup({
      // The shipped default open ceiling: an IP literal is representability-
      // blocked, not policy-blocked.
      gateway: {
        chunks: [draftChunk({ chunkId: 'ip', endpoints: [{ host: '8.8.8.8', port: 53 }] })],
      },
    });
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: requestsUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const request = res.json().requests[0];
    expect(request.unsupportedHosts).toEqual(['8.8.8.8']);
    expect(request.blockedByPolicy).toBe(false);
    expect(request.blockedHosts).toEqual([]);
  });

  it('an over-long unsupported host is bounded on the wire (round-2 L2)', async () => {
    const huge = 'x'.repeat(10_000);
    ctx = await setup({
      gateway: {
        chunks: [draftChunk({ chunkId: 'huge', endpoints: [{ host: huge, port: 53 }] })],
      },
    });
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: requestsUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const request = res.json().requests[0];
    // The gateway's raw string never reaches the DOM unbounded: every
    // gateway-authored string on this wire is bounded, this one to the
    // hostname limit (253) with the cut marked.
    expect(request.unsupportedHosts[0].length).toBe(253);
    expect(request.unsupportedHosts[0].endsWith('…')).toBe(true);
  });

  it('blockedHosts dedupes two endpoints on one host', async () => {
    ctx = await setup({
      narrowCeiling: true,
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'dup',
            endpoints: [
              { host: 'api.example.com', port: 80 },
              { host: 'api.example.com', port: 443 },
            ],
          }),
        ],
      },
    });
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: requestsUrl(ctx.agentA) });
    const request = res.json().requests[0];
    expect(request.blockedHosts).toEqual(['api.example.com']);
    expect(request.blockedHosts).toHaveLength(1);
  });
});

describe('POST …/approve', () => {
  beforeEach(async () => {
    ctx = await setup();
  });

  afterEach(async () => {
    await ctx.app.close();
  });

  it('happy path: 200, decision approved, policyVersion stringified, decided carried, row recorded, counts invalidated', async () => {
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
    expect(body.decided).toEqual({
      chunkId: 'allow_github_com_80',
      ruleName: 'allow_allow_github_com_80',
      blockedByPolicy: false,
      blockedHosts: [],
      origin: 'denial',
    });
    // Row recorded (store assert).
    const rows = await ctx.store.listApprovedNetworkRules(ctx.agentA.id);
    expect(rows).toEqual([
      { host: 'example.com', port: 443, binaries: ['/usr/bin/curl'], origin: 'denial' },
    ]);
  });

  it('an advisor-origin approval carries its origin on the decided projection', async () => {
    ctx = await setup({
      gateway: { chunks: [draftChunk({ chunkId: 'advisor-chunk', origin: 'advisor' })] },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'advisor-chunk', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().decided.origin).toBe('advisor');
    // The recorded rule keeps the gateway origin, so the next composed
    // apply still treats it as advisory.
    const rows = await ctx.store.listApprovedNetworkRules(ctx.agentA.id);
    expect(rows).toEqual([
      { host: 'example.com', port: 443, binaries: ['/usr/bin/curl'], origin: 'advisor' },
    ]);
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

  it('#354 refuses the console channel host for owner and admin, recording nothing; reject still succeeds', async () => {
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({ chunkId: 'console', endpoints: [{ host: 'console.test', port: 443 }] }),
        ],
      },
    });
    for (const principal of [OWNER, ADMIN]) {
      const res = await withSession(
        ctx.app,
        principal,
      )({
        method: 'POST',
        url: decideUrl(ctx.agentA, 'console', 'approve'),
        payload: {},
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'console_host_reserved');
    }
    expect(ctx.gateway.calls.some((call) => call.op === 'approveDraftChunk')).toBe(false);
    expect(await ctx.store.listApprovedNetworkRules(ctx.agentA.id)).toEqual([]);

    // The refusal is approve-only: the same chunk can still be rejected.
    const rejected = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'console', 'reject'),
      payload: {},
    });
    expect(rejected.statusCode).toBe(200);
    expect(ctx.gateway.calls.some((call) => call.op === 'rejectDraftChunk')).toBe(true);
    expect(await ctx.store.listApprovedNetworkRules(ctx.agentA.id)).toEqual([]);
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
    // The decided chunk rides the response (round-1 L4): an admin's
    // approval of a ceiling-blocked host succeeds and the rule merges
    // LIVE on the sandbox at approve time (S11 Q4) — the decided row is
    // gone from `requests`, and #86's ceiling filter re-applies only at
    // the next composed apply.
    expect(res.json().decided).toEqual({
      chunkId: 'blocked',
      ruleName: 'allow_blocked',
      blockedByPolicy: true,
      blockedHosts: ['api.example.com'],
      origin: 'denial',
    });
    const rows = await ctx.store.listApprovedNetworkRules(ctx.agentA.id);
    expect(rows).toEqual([
      { host: 'api.example.com', port: 443, binaries: ['/usr/bin/curl'], origin: 'denial' },
    ]);
  });

  it('an admin WHO OWNS the agent approves a blocked host -> 200 (the caller admin flag, not the projected role)', async () => {
    // round-1 H2: decideAgentAccess projects owner first, so this caller is
    // `role: 'owner'` — the old `role !== 'admin'` check refused them.
    const store = createMemoryAgentStore();
    const adminOwned = await store.createAgent({
      id: 'c0000000-0000-4000-8000-000000000003',
      name: 'admin-owned',
      description: '',
      ownerSub: ADMIN.sub,
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: 'agent-c0000000-0000-4000-8000-000000000003',
      sharedVolumeName: null,
    });
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        networkGlobalAllow: ['example.com'],
        drafts: createFakeDraftPolicyGateway({
          chunks: [
            draftChunk({ chunkId: 'blocked', endpoints: [{ host: 'api.example.com', port: 443 }] }),
          ],
        }),
      },
    });
    try {
      const res = await withSession(
        app,
        ADMIN,
      )({
        method: 'POST',
        url: `/api/agents/${adminOwned.id}/network-requests/blocked/approve`,
        payload: {},
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().decided.blockedByPolicy).toBe(true);
      const rows = await store.listApprovedNetworkRules(adminOwned.id);
      expect(rows).toEqual([
        { host: 'api.example.com', port: 443, binaries: ['/usr/bin/curl'], origin: 'denial' },
      ]);
    } finally {
      await app.close();
    }
  });

  it('a mixed-case host matches the ceiling after normalization and stores the lowercase host', async () => {
    await ctx.app.close();
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        networkGlobalAllow: ['api.example.com'],
        drafts: createFakeDraftPolicyGateway({
          chunks: [
            draftChunk({ chunkId: 'cased', endpoints: [{ host: 'API.Example.COM', port: 443 }] }),
          ],
        }),
      },
    });
    try {
      const listed = await withSession(
        app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${agentA.id}/network-requests` });
      const request = listed.json().requests[0];
      // The flag must not contradict the composed rule (round-1 M4).
      expect(request.blockedByPolicy).toBe(false);
      expect(request.blockedHosts).toEqual([]);
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: `/api/agents/${agentA.id}/network-requests/cased/approve`,
        payload: {},
      });
      expect(res.statusCode).toBe(200);
      const rows = await store.listApprovedNetworkRules(agentA.id);
      expect(rows).toEqual([
        { host: 'api.example.com', port: 443, binaries: ['/usr/bin/curl'], origin: 'denial' },
      ]);
    } finally {
      await app.close();
    }
  });

  it.each([
    ['an IP literal', '8.8.8.8', 53],
    ['a *. wildcard', '*.example.com', 443],
  ] as const)(
    'an unsupported host (%s) -> 400 network_request_unsupported_host for EVERY caller, nothing recorded',
    async (_label, host, port) => {
      ctx = await setup({
        // The default `['*']` ceiling admits everything — proving the
        // refusal is about representability, not the admin policy.
        gateway: { chunks: [draftChunk({ chunkId: 'poison', endpoints: [{ host, port }] })] },
      });
      for (const principal of [OWNER, ADMIN] as const) {
        const res = await withSession(
          ctx.app,
          principal,
        )({
          method: 'POST',
          url: decideUrl(ctx.agentA, 'poison', 'approve'),
          payload: {},
        });
        expect(res.statusCode).toBe(400);
        expectErrorBody(res.json(), 'network_request_unsupported_host');
        // The copy is pinned whole (round-2 L4): it must state the real
        // constraint — no ceiling value makes such a host representable —
        // and must not send the user to an administrator who cannot act.
        expect(res.json()).toEqual({
          error: {
            code: 'network_request_unsupported_host',
            message:
              'this request cannot be approved: its host cannot be represented in a network policy (a network policy needs a hostname, not an IP address, a wildcard or an unnamed endpoint)',
          },
        });
      }
      // No gateway decision call, no row recorded.
      expect(ctx.gateway.calls.some((c) => c.op === 'approveDraftChunk')).toBe(false);
      const rows = await ctx.store.listApprovedNetworkRules(ctx.agentA.id);
      expect(rows).toEqual([]);
      // The composition surface is untouched — the follow-up GET stays 200.
      const effective = await withSession(
        ctx.app,
        OWNER,
      )({ method: 'GET', url: `/api/agents/${ctx.agentA.id}/effective-policy` });
      expect(effective.statusCode).toBe(200);
    },
  );

  it('a MIXED chunk (one representable, one not) -> 400, nothing recorded (round-2 L1)', async () => {
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'mixed',
            endpoints: [
              { host: 'api.example.com', port: 443 },
              { host: '8.8.8.8', port: 53 },
            ],
          }),
        ],
      },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'mixed', 'approve'),
      payload: {},
    });
    // The refusal is "ANY unrepresentable endpoint", not "all of them" —
    // a narrowed predicate would merge the IP rule gateway-side and record
    // only the representable half, a policy the console cannot reproduce.
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'network_request_unsupported_host');
    expect(ctx.gateway.calls.some((c) => c.op === 'approveDraftChunk')).toBe(false);
    expect(await ctx.store.listApprovedNetworkRules(ctx.agentA.id)).toEqual([]);
  });

  // #178 — a proposal carrying composer-unrepresentable review fields is
  // refused 400 `network_request_unapproved_field` for EVERY caller,
  // before the budget guard, nothing recorded, no gateway decision call.
  it('allowedIps on an otherwise-approvable endpoint -> 400 network_request_unapproved_field, nothing recorded, no RPC', async () => {
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'allowlist',
            endpoints: [{ host: 'example.com', port: 443, allowedIps: ['10.0.0.0/8'] }],
          }),
        ],
      },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allowlist', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'network_request_unapproved_field');
    expect(ctx.gateway.calls.some((c) => c.op === 'approveDraftChunk')).toBe(false);
    expect(await ctx.store.listApprovedNetworkRules(ctx.agentA.id)).toEqual([]);
  });

  it.each([
    ['enforcement AUDIT', { enforcement: 'AUDIT' }],
    ['tls SKIP', { tls: 'SKIP' }],
    ['access READ_ONLY', { access: 'READ_ONLY' }],
    ['rules count 2', { rules: [{}, {}] }],
  ])(
    'a non-default review field (%s) -> 400 network_request_unapproved_field',
    async (_label, field) => {
      ctx = await setup({
        gateway: {
          chunks: [
            draftChunk({
              chunkId: 'flagged',
              endpoints: [{ host: 'example.com', port: 443, ...field }],
            }),
          ],
        },
      });
      const res = await withSession(
        ctx.app,
        OWNER,
      )({
        method: 'POST',
        url: decideUrl(ctx.agentA, 'flagged', 'approve'),
        payload: {},
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'network_request_unapproved_field');
      expect(ctx.gateway.calls.some((c) => c.op === 'approveDraftChunk')).toBe(false);
      expect(await ctx.store.listApprovedNetworkRules(ctx.agentA.id)).toEqual([]);
    },
  );

  it('the refusal message is unchanged for a single-endpoint AUDIT chunk (#249)', async () => {
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'l4-audit-copy',
            endpoints: [{ host: 'example.com', port: 443, enforcement: 'AUDIT' }],
          }),
        ],
      },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'l4-audit-copy', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: {
        code: 'network_request_unapproved_field',
        message:
          'this request cannot be approved: the proposal carries enforcement, which the console cannot represent in a network policy',
      },
    });
    expect(ctx.gateway.calls.some((c) => c.op === 'approveDraftChunk')).toBe(false);
    expect(await ctx.store.listApprovedNetworkRules(ctx.agentA.id)).toEqual([]);
  });

  it.each([
    ['a non-empty protocol (graphql)', { protocol: 'graphql' }],
    ['a credential binding', { unapprovableExtras: ['credentialBinding'] }],
    [
      'the uninspected-credential escape hatch',
      { unapprovableExtras: ['allowUninspectedCredentials'] },
    ],
    ['L7 deny rules', { unapprovableExtras: ['denyRules'] }],
  ])(
    'an endpoint outside the composer shape (%s) -> 400 network_request_unapproved_field (round-1 F1/F2)',
    async (_label, field) => {
      ctx = await setup({
        gateway: {
          chunks: [
            draftChunk({
              chunkId: 'allowlist-flagged',
              endpoints: [{ host: 'example.com', port: 443, ...field }],
            }),
          ],
        },
      });
      const res = await withSession(
        ctx.app,
        OWNER,
      )({
        method: 'POST',
        url: decideUrl(ctx.agentA, 'allowlist-flagged', 'approve'),
        payload: {},
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'network_request_unapproved_field');
      expect(ctx.gateway.calls.some((c) => c.op === 'approveDraftChunk')).toBe(false);
      expect(await ctx.store.listApprovedNetworkRules(ctx.agentA.id)).toEqual([]);
    },
  );

  it('a clean chunk still approves after the allowlist verdict (round-1 guard)', async () => {
    ctx = await setup({
      gateway: { chunks: [draftChunk({ chunkId: 'clean-approve' })] },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'clean-approve', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().decision).toBe('approved');
    expect(res.json().decided).toEqual({
      chunkId: 'clean-approve',
      ruleName: 'allow_clean-approve',
      blockedByPolicy: false,
      blockedHosts: [],
      origin: 'denial',
    });
    const rows = await ctx.store.listApprovedNetworkRules(ctx.agentA.id);
    expect(rows).toEqual([
      { host: 'example.com', port: 443, binaries: ['/usr/bin/curl'], origin: 'denial' },
    ]);
  });

  it('a plain host:port UNSPECIFIED endpoint approves (#249)', async () => {
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'l4-unspecified',
            endpoints: [
              { host: 'example.com', port: 443, protocol: '', enforcement: 'UNSPECIFIED' },
            ],
          }),
        ],
      },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'l4-unspecified', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.decision).toBe('approved');
    expect(body.policyVersion).toBe('10');
    expect(body.policyHash).toBe('abc123');
    expect(body.decided).toEqual({
      chunkId: 'l4-unspecified',
      ruleName: 'allow_l4-unspecified',
      blockedByPolicy: false,
      blockedHosts: [],
      origin: 'denial',
    });
    expect(body.pendingCount).toBe(0);
    const approvals = ctx.gateway.calls.filter((c) => c.op === 'approveDraftChunk');
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      chunkId: 'l4-unspecified',
      reviewToken: REVIEW_TOKEN_SENTINEL,
    });
    expect(await ctx.store.listApprovedNetworkRules(ctx.agentA.id)).toEqual([
      { host: 'example.com', port: 443, binaries: ['/usr/bin/curl'], origin: 'denial' },
    ]);
  });

  it('an unapprovableExtras name rides the wire and the refusal (round-1 F1: the verdict is unfiltered)', async () => {
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'extras-wire',
            endpoints: [{ host: 'example.com', port: 443, unapprovableExtras: ['path'] }],
          }),
        ],
      },
    });
    const listed = await withSession(
      ctx.app,
      OWNER,
    )({ method: 'GET', url: requestsUrl(ctx.agentA) });
    expect(listed.json().requests[0].unapprovableFields).toEqual(['path']);
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'extras-wire', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'network_request_unapproved_field');
    expect(res.json().error.message).toContain('path');
    expect(ctx.gateway.calls.some((c) => c.op === 'approveDraftChunk')).toBe(false);
  });

  it('an allowedIps array over 64 entries is cut to 64 + one ellipsis entry on the wire (round-1 F3)', async () => {
    const many = Array.from({ length: 70 }, (_, i) => `10.${i}.0.0/24`);
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'many-cidrs',
            endpoints: [{ host: 'example.com', port: 443, allowedIps: many }],
          }),
        ],
      },
    });
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: requestsUrl(ctx.agentA) });
    const ips = res.json().requests[0].endpoints[0].allowedIps as string[];
    expect(ips.length).toBe(65);
    expect(ips.slice(0, 64)).toEqual(many.slice(0, 64));
    expect(ips[64]).toBe('…');
  });

  it('a MIXED review chunk (one clean endpoint, one with allowedIps) -> 400', async () => {
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'mixed-review',
            endpoints: [
              { host: 'api.example.com', port: 443 },
              { host: 'example.com', port: 443, allowedIps: ['10.0.0.0/8'] },
            ],
          }),
        ],
      },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'mixed-review', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'network_request_unapproved_field');
    expect(ctx.gateway.calls.some((c) => c.op === 'approveDraftChunk')).toBe(false);
    expect(await ctx.store.listApprovedNetworkRules(ctx.agentA.id)).toEqual([]);
  });

  it('plain host:port UNSPECIFIED + UNSPECIFIED with protocol rest -> 400 naming protocol, enforcement (#249)', async () => {
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'l4-mixed-protocol',
            endpoints: [
              { host: 'api.example.com', port: 443, protocol: '', enforcement: 'UNSPECIFIED' },
              { host: 'example.com', port: 443, protocol: 'rest', enforcement: 'UNSPECIFIED' },
            ],
          }),
        ],
      },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'l4-mixed-protocol', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: {
        code: 'network_request_unapproved_field',
        message:
          'this request cannot be approved: the proposal carries protocol, enforcement, which the console cannot represent in a network policy',
      },
    });
    expect(ctx.gateway.calls.some((c) => c.op === 'approveDraftChunk')).toBe(false);
    expect(await ctx.store.listApprovedNetworkRules(ctx.agentA.id)).toEqual([]);
  });

  it('plain host:port UNSPECIFIED + plain host:port AUDIT -> 400 naming enforcement (#249)', async () => {
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'l4-mixed-audit',
            endpoints: [
              { host: 'api.example.com', port: 443, enforcement: 'UNSPECIFIED' },
              { host: 'example.com', port: 443, enforcement: 'AUDIT' },
            ],
          }),
        ],
      },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'l4-mixed-audit', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: {
        code: 'network_request_unapproved_field',
        message:
          'this request cannot be approved: the proposal carries enforcement, which the console cannot represent in a network policy',
      },
    });
    expect(ctx.gateway.calls.some((c) => c.op === 'approveDraftChunk')).toBe(false);
    expect(await ctx.store.listApprovedNetworkRules(ctx.agentA.id)).toEqual([]);
  });

  it('the review-field refusal precedes the budget check (a refused chunk never 409s)', async () => {
    // The :822 over-budget shape: 505 hosts would cross MAX_RULES; with an
    // allowedIps flag the 400 must win over the 409.
    const many = Array.from({ length: 505 }, (_, i) => ({
      host: `h${i}.example.com`,
      port: 443,
    }));
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'over-budget-flagged',
            endpoints: many.map((e, i) => (i === 0 ? { ...e, allowedIps: ['10.0.0.0/8'] } : e)),
          }),
        ],
      },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'over-budget-flagged', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'network_request_unapproved_field');
    expect(ctx.gateway.calls.some((c) => c.op === 'approveDraftChunk')).toBe(false);
  });

  it('ADMIN + allowedIps chunk (open ceiling) -> 400 — the refusal wins over the admin flag', async () => {
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'admin-flagged',
            endpoints: [{ host: 'example.com', port: 443, allowedIps: ['10.0.0.0/8'] }],
          }),
        ],
      },
    });
    const res = await withSession(
      ctx.app,
      ADMIN,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'admin-flagged', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'network_request_unapproved_field');
    expect(ctx.gateway.calls.some((c) => c.op === 'approveDraftChunk')).toBe(false);
    expect(await ctx.store.listApprovedNetworkRules(ctx.agentA.id)).toEqual([]);
  });

  it('GET carries the review fields for a flagged chunk (unapprovableFields + all five per-endpoint values, round-1 L2)', async () => {
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'flagged-get',
            endpoints: [
              {
                host: 'example.com',
                port: 443,
                allowedIps: ['10.0.0.0/8'],
                enforcement: 'AUDIT',
                tls: 'SKIP',
                access: 'READ_ONLY',
                rules: [{ path: '/a' }, { path: '/b' }],
              },
            ],
          }),
        ],
      },
    });
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: requestsUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const request = res.json().requests[0];
    // Fixed order, all five named criteria (the sixth, protocol, rides its
    // own refusal family above).
    expect(request.unapprovableFields).toEqual([
      'allowedIps',
      'enforcement',
      'tls',
      'access',
      'rules',
    ]);
    // Every wire assignment asserted field-for-field (a swapped assignment
    // among them must not pass).
    expect(request.endpoints[0]).toEqual({
      host: 'example.com',
      port: 443,
      allowedIps: ['10.0.0.0/8'],
      enforcement: 'AUDIT',
      tls: 'SKIP',
      access: 'READ_ONLY',
      rules: 2,
    });
  });

  it('a clean chunk lists endpoints with EXACTLY {host, port} keys (wire unchanged)', async () => {
    ctx = await setup({ gateway: { chunks: [draftChunk({ chunkId: 'clean' })] } });
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: requestsUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const request = res.json().requests[0];
    expect(request.unapprovableFields).toEqual([]);
    expect(Object.keys(request.endpoints[0]).sort()).toEqual(['host', 'port']);
  });

  it('GET lists the accepted L4 UNSPECIFIED shape with an empty verdict (#249)', async () => {
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'l4-wire',
            endpoints: [{ host: 'example.com', port: 443, enforcement: 'UNSPECIFIED' }],
          }),
        ],
      },
    });
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: requestsUrl(ctx.agentA) });
    expect(res.statusCode).toBe(200);
    const request = res.json().requests[0];
    expect(request.unapprovableFields).toEqual([]);
    expect(request.endpoints).toEqual([
      { host: 'example.com', port: 443, enforcement: 'UNSPECIFIED' },
    ]);
  });

  it('an over-long allowedIps entry is cut with the ellipsis inside the 64-char cap', async () => {
    const long = `${'f'.repeat(70)}.0/8`;
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'long-cidr',
            endpoints: [{ host: 'example.com', port: 443, allowedIps: [long] }],
          }),
        ],
      },
    });
    const res = await withSession(ctx.app, OWNER)({ method: 'GET', url: requestsUrl(ctx.agentA) });
    const request = res.json().requests[0];
    expect(request.endpoints[0].allowedIps[0].length).toBe(64);
    expect(request.endpoints[0].allowedIps[0].endsWith('…')).toBe(true);
  });

  it('a flagged chunk is still REJECTABLE -> 200 (the refusal is approve-only)', async () => {
    ctx = await setup({
      gateway: {
        chunks: [
          draftChunk({
            chunkId: 'flagged-rejectable',
            endpoints: [{ host: 'example.com', port: 443, allowedIps: ['10.0.0.0/8'] }],
          }),
        ],
      },
    });
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'flagged-rejectable', 'reject'),
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().decision).toBe('rejected');
    expect(res.json().decided).toEqual({
      chunkId: 'flagged-rejectable',
      ruleName: 'allow_flagged-rejectable',
      blockedByPolicy: false,
      blockedHosts: [],
      origin: 'denial',
    });
  });

  it('stale token by CODE (connectCode 9, any message) -> 409 network_request_stale', async () => {
    ctx = await setup({
      gateway: {
        approveWith: () =>
          new SdkError('rpc', 'chunk already decided meanwhile', { connectCode: 9 }),
      },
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

  it('a non-FailedPrecondition connectCode (13) stays a 502', async () => {
    ctx = await setup({
      gateway: {
        approveWith: () => new SdkError('rpc', 'internal gateway error', { connectCode: 13 }),
      },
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

  // #171 — the approval budget: a chunk whose ceiling-blind projection
  // (baseline ∪ typed ∪ stored ∪ candidate) would cross MAX_RULES is
  // refused 409 for EVERY caller, nothing recorded, no gateway decision.
  it.each([
    ['OWNER', OWNER],
    ['ADMIN', ADMIN],
  ] as const)(
    'an approval crossing the rule budget (%s) -> 409 network_request_rule_budget_exceeded, nothing recorded',
    async (_label, principal) => {
      // 505 distinct endpoint hosts on a ccbox baseline of 8 common + 6
      // harness-specific = 519 > 512 (the composer's MAX_RULES fixture).
      const many = Array.from({ length: 505 }, (_, i) => ({
        host: `h${i}.example.com`,
        port: 443,
      }));
      ctx = await setup({
        gateway: { chunks: [draftChunk({ chunkId: 'over-budget', endpoints: many })] },
      });
      const res = await withSession(
        ctx.app,
        principal,
      )({
        method: 'POST',
        url: decideUrl(ctx.agentA, 'over-budget', 'approve'),
        payload: {},
      });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'network_request_rule_budget_exceeded');
      // The copy is pinned whole: it states the real constraint (the
      // composed policy's 512-rule budget) and the remedy the caller can
      // act on.
      expect(res.json()).toEqual({
        error: {
          code: 'network_request_rule_budget_exceeded',
          message:
            'this request cannot be approved: the composed network policy would exceed its 512-rule budget; removing allowed hosts on the configuration makes room',
        },
      });
      // No gateway decision call, no row recorded (mirror of the
      // unsupported-host assertions).
      expect(ctx.gateway.calls.some((c) => c.op === 'approveDraftChunk')).toBe(false);
      expect(await ctx.store.listApprovedNetworkRules(ctx.agentA.id)).toEqual([]);
    },
  );

  // #354 — the platform rule counts once in the approval budget: a
  // chat-declared row composes baseline (ccbox = 14 rules) + typed hosts +
  // the candidate + one platform rule. 496 typed + 1 candidate + 14 + 1 =
  // 512 (admitted); one more typed host is 513 (refused).
  it.each([
    [496, 200],
    [497, 409],
  ] as const)(
    'a chat-declared row at the platform-rule budget boundary (%s typed hosts) -> %s',
    async (typedHosts, expectedStatus) => {
      ctx = await setup({
        chatHarness: true,
        gateway: {
          chunks: [
            draftChunk({
              chunkId: 'boundary',
              endpoints: [{ host: 'candidate.example.com', port: 443 }],
            }),
          ],
        },
      });
      const allowedHosts = Array.from(
        { length: typedHosts },
        (_, index) => `t${index}.example.com`,
      );
      await ctx.store.replaceConfig(ctx.agentA.id, { allowedHosts, env: {} });
      const res = await withSession(
        ctx.app,
        OWNER,
      )({
        method: 'POST',
        url: decideUrl(ctx.agentA, 'boundary', 'approve'),
        payload: {},
      });
      expect(res.statusCode).toBe(expectedStatus);
      if (expectedStatus === 409) {
        // The platform rule is the one that crossed the line: without it
        // the same approval composes 512 rules and fits.
        expectErrorBody(res.json(), 'network_request_rule_budget_exceeded');
        expect(ctx.gateway.calls.some((c) => c.op === 'approveDraftChunk')).toBe(false);
        expect(await ctx.store.listApprovedNetworkRules(ctx.agentA.id)).toEqual([]);
      } else {
        const stored = await ctx.store.listApprovedNetworkRules(ctx.agentA.id);
        expect(stored).toHaveLength(1);
        expect(
          composeEffectiveNetworkPolicy({
            harness: 'ccbox',
            agentHosts: allowedHosts,
            approvedRules: stored,
            globalAllow: ['*'],
            sessionChannel: { publicOrigin: TEST_PUBLIC_URL, chatDeclared: true },
          }).network.rules.length,
        ).toBe(512);
      }
    },
  );

  it('an approval within the budget is unaffected by the guard (the ceiling-bypass pin rides it)', async () => {
    // An admin's approval of a ceiling-blocked, within-budget host still
    // 200s — the budget must not swallow the ceiling bypass.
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
    expect(res.json().decided).toEqual({
      chunkId: 'blocked',
      ruleName: 'allow_blocked',
      blockedByPolicy: true,
      blockedHosts: ['api.example.com'],
      origin: 'denial',
    });
    const rows = await ctx.store.listApprovedNetworkRules(ctx.agentA.id);
    expect(rows).toEqual([
      { host: 'api.example.com', port: 443, binaries: ['/usr/bin/curl'], origin: 'denial' },
    ]);
  });

  // #92 (review r1 H1, second leg) — the budget guard must count the
  // attached shared providers' hosts (the WIRED app path: `createApp`
  // derives `listSharedProviderHosts` from `agents.sharedRegistry`, the
  // same producer index.ts wires). Without them in the projection an
  // approval that fits `typed + approved` alone is accepted and the next
  // recreate composes `typed + shared + approved` past MAX_RULES — the
  // brick the guard exists to prevent. With them counted, the same
  // approval is refused 409; without them (no attached providers) it
  // would have been accepted.
  it('an approval that only crosses the budget WITH the attached shared hosts counted -> 409, nothing recorded', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const registry = createMemorySharedRegistryStore();
    await registry.insertSharedProvider({
      providerName: 'budget-shared',
      displayName: 'Budget shared',
      harness: null,
      // 500 shared hosts: ccbox baseline (14) + 500 shared + 1 candidate
      // = 515 > 512 (MAX_RULES). Without the shared leg the projection
      // counts 15 and the approval would have been accepted.
      hosts: Array.from({ length: 500 }, (_, i) => `sh${i}.example.com`),
      envVar: 'OPENAI_API_KEY',
      createdBy: 'admin-sub',
    });
    registry.agentSharedProviders.set(agentA.id, ['budget-shared']);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        networkGlobalAllow: ['*'],
        drafts: createFakeDraftPolicyGateway({
          chunks: [
            draftChunk({
              chunkId: 'shared-budget',
              endpoints: [{ host: 'api.example.com', port: 443 }],
            }),
          ],
        }),
        // The registries wired exactly like index.ts/app.ts: the guard's
        // host producer is DERIVED from this store inside createApp.
        sharedRegistry: registry,
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: decideUrl(agentA, 'shared-budget', 'approve'),
        payload: {},
      });
      expect(res.statusCode).toBe(409);
      expectErrorBody(res.json(), 'network_request_rule_budget_exceeded');
      // Nothing recorded (the row would be the brick's evidence).
      expect(await store.listApprovedNetworkRules(agentA.id)).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('the same approval without the shared-host leg is accepted (the guard did not over-tighten)', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const registry = createMemorySharedRegistryStore();
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        networkGlobalAllow: ['*'],
        drafts: createFakeDraftPolicyGateway({
          chunks: [
            draftChunk({
              chunkId: 'no-shared',
              endpoints: [{ host: 'api.example.com', port: 443 }],
            }),
          ],
        }),
        sharedRegistry: registry,
      },
    });
    try {
      const res = await withSession(
        app,
        OWNER,
      )({
        method: 'POST',
        url: decideUrl(agentA, 'no-shared', 'approve'),
        payload: {},
      });
      expect(res.statusCode).toBe(200);
      expect(await store.listApprovedNetworkRules(agentA.id)).toEqual([
        { host: 'api.example.com', port: 443, binaries: ['/usr/bin/curl'], origin: 'denial' },
      ]);
    } finally {
      await app.close();
    }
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

  // #171 security round 1: the pre-decision guard cannot see an approval
  // that lands between its read and the gateway call — the pre-record
  // re-check must catch it and SKIP the insert (the gateway decision
  // stands, the composition stays within MAX_RULES). Simulated: the
  // store's approved list is empty for the pre-decision read and floods
  // an over-budget set afterwards (the concurrent approval).
  it('a budget consumed between the guard and the record is re-checked: 200, recording skipped, no brick', async () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      },
    });
    ctx = await setup();
    let reads = 0;
    let recorded = 0;
    const base = ctx.store;
    const racing = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store: {
          ...base,
          listApprovedNetworkRules: async (_agentId: string) => {
            reads += 1;
            // Call 1 = the pre-decision guard (empty); every later read
            // (the pre-record re-check) sees the concurrent approval's
            // over-budget set.
            if (reads === 1) {
              return [];
            }
            return Array.from({ length: 505 }, (_, i) => ({
              host: `h${i}.example.com`,
              port: 443,
              binaries: ['/usr/bin/curl'],
            }));
          },
          recordApprovedNetworkRule: async (input: ApprovedRuleRowInput) => {
            recorded += 1;
            await base.recordApprovedNetworkRule(input);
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
      racing,
      OWNER,
    )({
      method: 'POST',
      url: `/api/agents/${ctx.agentA.id}/network-requests/allow_github_com_80/approve`,
      payload: {},
    });
    // The decision already succeeded gateway-side: success never turns
    // into an error (the record-failure absorb shape).
    expect(res.statusCode).toBe(200);
    expect(res.json().decision).toBe('approved');
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(recorded).toBe(0);
    expect(lines.join('')).toContain('recording skipped');
    await racing.close();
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
    // Error leg (round-1 L1): the gateway failure ECHOES the token in its
    // message — the fixed 502 body and every captured log line must still
    // lack it (a route logging `err`/`err.message` fails this).
    ctx.gateway.calls.length = 0;
    ctx.gateway.approveWith = () =>
      new SdkError('rpc', `gateway rejected the review token ${REVIEW_TOKEN_SENTINEL}`);
    const failed = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'approve'),
      payload: {},
    });
    expect(failed.statusCode).toBe(502);
    expectErrorBody(failed.json(), 'network_requests_unavailable');
    expect(JSON.stringify(failed.body)).not.toContain(REVIEW_TOKEN_SENTINEL);
    expect(lines.join('')).not.toContain(REVIEW_TOKEN_SENTINEL);
  });

  it('the facade received the chunk token and the agent sandbox name', async () => {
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

  it.each([
    ['SHARED_USER', SHARED_USER],
    ['GROUP_MEMBER', GROUP_MEMBER],
  ] as const)(
    '%s approves -> 200 and the row is recorded (requireOwner: false)',
    async (_label, principal) => {
      const res = await withSession(
        ctx.app,
        principal,
      )({
        method: 'POST',
        url: decideUrl(ctx.agentA, 'allow_github_com_80', 'approve'),
        payload: {},
      });
      expect(res.statusCode).toBe(200);
      const rows = await ctx.store.listApprovedNetworkRules(ctx.agentA.id);
      expect(rows).toEqual([
        { host: 'example.com', port: 443, binaries: ['/usr/bin/curl'], origin: 'denial' },
      ]);
    },
  );

  it('STRANGER approves -> 404 agent_not_found (the role check happens first)', async () => {
    const res = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
  });

  it('unauthenticated approve -> 401 (global gate)', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'approve'),
      payload: {},
    });
    expect(res.statusCode).toBe(401);
  });

  it('a successful decision invalidates the badge cache: the next list GET re-reads the gateway', async () => {
    const badgeReads = (): number =>
      ctx.gateway.calls.filter(
        (c) => c.op === 'getDraftPolicy' && c.sandbox === ctx.agentA.sandboxName,
      ).length;
    // Warm the badge cache (one sweep read).
    await withSession(ctx.app, OWNER)({ method: 'GET', url: '/api/agents' });
    expect(badgeReads()).toBe(1);
    // The decision's own pending read + the invalidation.
    await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'approve'),
      payload: {},
    });
    const afterDecision = badgeReads();
    expect(afterDecision).toBe(2);
    // The invalidated entry forces a fresh sweep read (a TTL hit would add
    // zero) — the mutation this catches is dropping counts.invalidate().
    await withSession(ctx.app, OWNER)({ method: 'GET', url: '/api/agents' });
    expect(badgeReads()).toBe(afterDecision + 1);
    // And the fresh entry is cached again: a third list GET adds nothing.
    await withSession(ctx.app, OWNER)({ method: 'GET', url: '/api/agents' });
    expect(badgeReads()).toBe(afterDecision + 1);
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

  it('decided meanwhile (connectCode 9, different message) -> 409 network_request_stale', async () => {
    ctx = await setup({
      gateway: {
        rejectWith: () =>
          new SdkError('rpc', 'chunk was decided by another reviewer', {
            connectCode: 9,
          }),
      },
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

  it('the decision response carries `decided` with the chunk as it read at decide time', async () => {
    const res = await withSession(
      ctx.app,
      OWNER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'reject'),
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().decided).toEqual({
      chunkId: 'allow_github_com_80',
      ruleName: 'allow_allow_github_com_80',
      blockedByPolicy: false,
      blockedHosts: [],
      origin: 'denial',
    });
    // The request carries the reason (and the token rides the digest only).
    const rejectCall = ctx.gateway.calls.find((c) => c.op === 'rejectDraftChunk');
    expect(rejectCall?.reviewToken).toBe(REVIEW_TOKEN_SENTINEL);
  });

  it.each([
    ['SHARED_USER', SHARED_USER],
    ['GROUP_MEMBER', GROUP_MEMBER],
  ] as const)(
    '%s rejects -> 200, nothing recorded (requireOwner: false)',
    async (_label, principal) => {
      const res = await withSession(
        ctx.app,
        principal,
      )({
        method: 'POST',
        url: decideUrl(ctx.agentA, 'allow_github_com_80', 'reject'),
        payload: { reason: 'not needed' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().decision).toBe('rejected');
      const rows = await ctx.store.listApprovedNetworkRules(ctx.agentA.id);
      expect(rows).toEqual([]);
    },
  );

  it('STRANGER rejects -> 404 agent_not_found', async () => {
    const res = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'reject'),
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
  });

  it('unauthenticated reject -> 401 (global gate)', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'reject'),
      payload: {},
    });
    expect(res.statusCode).toBe(401);
  });

  it('authorization precedes validation: a stranger with an invalid body -> 404, not 400', async () => {
    const res = await withSession(
      ctx.app,
      STRANGER,
    )({
      method: 'POST',
      url: decideUrl(ctx.agentA, 'allow_github_com_80', 'reject'),
      payload: { reason: 'r'.repeat(501) },
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'agent_not_found');
  });
});

// #194 — one audit line per COMMITTED decision; a refusal emits none and
// the free-text rejection reason never reaches a line.
describe('audit lines (#194)', () => {
  const RULE_CHUNK = 'allow_github_com_443';
  const REASON_SENTINEL = 'operator note sentinel 5f2e';

  function capture(): { stream: Writable; lines: () => Array<Record<string, unknown>> } {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString('utf8'));
        cb();
      },
    });
    return {
      stream,
      lines: () =>
        chunks
          .join('')
          .split('\n')
          .filter((l) => l.trim().length > 0)
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .filter((line) => line.msg === 'audit'),
    };
  }

  it('approve and reject each emit one audit line; the reason text never appears', async () => {
    const { stream, lines } = capture();
    const { app, agentA } = await setup({
      gateway: { chunks: [draftChunk({ chunkId: RULE_CHUNK, ruleName: RULE_CHUNK })] },
      logger: true,
      logStream: stream,
    });
    try {
      const owner = withSession(app, OWNER);
      const approve = await owner({
        method: 'POST',
        url: decideUrl(agentA, RULE_CHUNK, 'approve'),
      });
      expect(approve.statusCode).toBe(200);
      const reject = await owner({
        method: 'POST',
        url: decideUrl(agentA, RULE_CHUNK, 'reject'),
        payload: { reason: REASON_SENTINEL },
      });
      expect(reject.statusCode).toBe(200);

      const audit = lines();
      expect(audit).toHaveLength(2);
      expect(audit[0]).toMatchObject({
        audit: true,
        event: 'network.approve',
        agentId: agentA.id,
        chunkId: RULE_CHUNK,
        ruleName: RULE_CHUNK,
      });
      expect(audit[1]).toMatchObject({
        audit: true,
        event: 'network.reject',
        agentId: agentA.id,
        chunkId: RULE_CHUNK,
        ruleName: RULE_CHUNK,
      });
      expect(JSON.stringify(audit)).not.toContain(REASON_SENTINEL);
    } finally {
      await app.close();
    }
  });

  it('bounds a runaway gateway rule name in the audit line; the response keeps it', async () => {
    const { stream, lines } = capture();
    // 4096 chars then a control char and a tail: `boundText`'s cut lands
    // beyond the cap, so the audit field carries neither the tail nor a raw
    // C0 character — one approve cannot flood or muddy the security record.
    const runaway = `${'r'.repeat(4096)}\u0001tail`;
    const { app, agentA } = await setup({
      gateway: { chunks: [draftChunk({ chunkId: RULE_CHUNK, ruleName: runaway })] },
      logger: true,
      logStream: stream,
    });
    try {
      const owner = withSession(app, OWNER);
      const approve = await owner({
        method: 'POST',
        url: decideUrl(agentA, RULE_CHUNK, 'approve'),
      });
      expect(approve.statusCode).toBe(200);
      // The API response is untouched — the bound is the audit record's.
      const body = JSON.parse(approve.body) as { decided: { ruleName: string } };
      expect(body.decided.ruleName).toBe(runaway);

      const audit = lines();
      expect(audit).toHaveLength(1);
      const audited = audit[0]?.ruleName as string;
      expect(audited).toBe(`${'r'.repeat(4095)}…`);
      expect(audited).not.toContain('\u0001');
    } finally {
      await app.close();
    }
  });

  it('a refused decision emits no audit line', async () => {
    const { stream, lines } = capture();
    const { app, gateway, agentA } = await setup({
      gateway: { chunks: [draftChunk({ chunkId: RULE_CHUNK, ruleName: RULE_CHUNK })] },
      logger: true,
      logStream: stream,
    });
    try {
      const owner = withSession(app, OWNER);
      const missing = await owner({
        method: 'POST',
        url: decideUrl(agentA, 'unknown_chunk_id', 'approve'),
      });
      expect(missing.statusCode).toBe(404);
      gateway.approveWith = () => new SdkError('rpc', STALE_MESSAGE);
      const stale = await owner({
        method: 'POST',
        url: decideUrl(agentA, RULE_CHUNK, 'approve'),
      });
      expect(stale.statusCode).toBe(409);
      expect(lines()).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe('memory approved-rule store (#111)', () => {
  it('stores the normalized host and drops endpoints the SQL store would filter', async () => {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    await store.recordApprovedNetworkRule({
      agentId: agentA.id,
      chunkId: 'c1',
      ruleName: 'allow_api_example',
      endpoints: [
        { host: 'API.Example.COM', port: 443 },
        { host: '', port: 0 },
        { host: '8.8.8.8', port: 53 },
      ],
      binaries: ['/usr/bin/curl'],
      approvedBy: 'user-1',
      origin: 'denial',
    });
    // The memory twin must mirror the SQL filter exactly (round-2 L5): the
    // case variant collapses onto the normalized row, and the empty-host /
    // zero-port / IP endpoints never become rules.
    expect(await store.listApprovedNetworkRules(agentA.id)).toEqual([
      { host: 'api.example.com', port: 443, binaries: ['/usr/bin/curl'], origin: 'denial' },
    ]);
  });
});

describe('deriveApplyNote (#111)', () => {
  // All three output mappings — pins the "#86's NETWORK_POLICY_APPLY is the
  // single source" contract (a hardcoded 'live' in the route would not
  // change these, but the mapping itself is now covered).
  it('maps the shipped live/immediately shape to live', () => {
    expect(deriveApplyNote({ mode: 'live', runningHarnessPicksUp: 'immediately' })).toBe('live');
  });

  it('maps new-connections to new-connections-only', () => {
    expect(deriveApplyNote({ mode: 'live', runningHarnessPicksUp: 'new-connections' })).toBe(
      'new-connections-only',
    );
  });

  it('maps restart-required mode to restart-required', () => {
    expect(
      deriveApplyNote({ mode: 'restart-required', runningHarnessPicksUp: 'immediately' }),
    ).toBe('restart-required');
  });

  it('maps a not-until-restart refresh to restart-required even in live mode', () => {
    expect(deriveApplyNote({ mode: 'live', runningHarnessPicksUp: 'not-until-restart' })).toBe(
      'restart-required',
    );
  });
});

// #91 site 4 — M1 regression: the pending-review projection reads the ceiling
// PER REQUEST through the provider, so an admin edit flips
// `blockedByPolicy`/`blockedHosts` on the next list call WITHOUT
// re-registering routes (the boot-time-closure defect the plan review found).
describe('admin network ceiling in the review projection (#91)', () => {
  const CHUNK = 'allow_example_com_443';

  function mutableProvider(initial: CeilingState) {
    let state = initial;
    return {
      provider: { get: async () => state, invalidate: () => {} },
      set(next: CeilingState) {
        state = next;
      },
    };
  }

  async function setupWithProvider(state: CeilingState, chunkHost = 'example.com') {
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const volumes = createFakeAgentVolumes();
    const gateway = createFakeDraftPolicyGateway({
      chunks: [draftChunk({ chunkId: CHUNK, endpoints: [{ host: chunkHost, port: 443 }] })],
    });
    const mutable = mutableProvider(state);
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes,
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        networkGlobalAllow: ['*'],
        networkCeiling: mutable.provider,
        drafts: gateway,
      },
    });
    return { app, agentA, mutable, gateway };
  }

  it('one provider instance feeds both the review list and the effective-policy report', async () => {
    // app.ts wires the SAME provider into the agent routes and the review
    // routes (boundary review r1 L3): one instance per app, so an admin
    // write's invalidate() reaches every surface. Two gets prove both sites
    // consumed it — a per-site second instance would still pass the state
    // assertions above but not this call count.
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const provider = vi.fn(async () => ({
      globalAllow: ['*'] as readonly string[],
      globalBlock: [] as readonly string[],
      source: 'env' as const,
    }));
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        networkGlobalAllow: ['*'],
        networkCeiling: { get: provider, invalidate: () => {} },
        drafts: createFakeDraftPolicyGateway({ chunks: [draftChunk({ chunkId: 'c1' })] }),
      },
    });
    try {
      await withSession(app, OWNER)({ method: 'GET', url: requestsUrl(agentA) });
      expect(provider).toHaveBeenCalledTimes(1);
      await withSession(
        app,
        OWNER,
      )({
        method: 'GET',
        url: `/api/agents/${agentA.id}/effective-policy`,
      });
      expect(provider).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it('a ceiling change flips blockedByPolicy on the next list call (no route re-registration)', async () => {
    const { app, agentA, mutable } = await setupWithProvider({
      globalAllow: ['*'],
      globalBlock: [],
      source: 'env',
    });
    try {
      const first = await withSession(app, OWNER)({ method: 'GET', url: requestsUrl(agentA) });
      expect(first.statusCode).toBe(200);
      expect(first.json().requests[0].blockedByPolicy).toBe(false);

      mutable.set({ globalAllow: ['*'], globalBlock: ['example.com'], source: 'database' });

      const second = await withSession(app, OWNER)({ method: 'GET', url: requestsUrl(agentA) });
      expect(second.statusCode).toBe(200);
      expect(second.json().requests[0].blockedByPolicy).toBe(true);
      expect(second.json().requests[0].blockedHosts).toEqual(['example.com']);

      // The ORIGINAL M1 defect was an allowlist change (a boot-time closure
      // would keep admitting the host); pin that flip too, not only the
      // blocklist one.
      mutable.set({ globalAllow: ['github.com'], globalBlock: [], source: 'database' });
      const third = await withSession(app, OWNER)({ method: 'GET', url: requestsUrl(agentA) });
      expect(third.statusCode).toBe(200);
      expect(third.json().requests[0].blockedByPolicy).toBe(true);
      expect(third.json().requests[0].blockedHosts).toEqual(['example.com']);
    } finally {
      await app.close();
    }
  });

  it('a blocklisted host: non-admin approve -> 403, admin approve -> 200', async () => {
    const { app, agentA } = await setupWithProvider({
      globalAllow: ['*'],
      globalBlock: ['example.com'],
      source: 'database',
    });
    try {
      const refused = await withSession(
        app,
        OWNER,
      )({ method: 'POST', url: decideUrl(agentA, CHUNK, 'approve'), payload: {} });
      expect(refused.statusCode).toBe(403);
      expectErrorBody(refused.json(), 'network_request_blocked_by_policy');

      const allowed = await withSession(
        app,
        ADMIN,
      )({ method: 'POST', url: decideUrl(agentA, CHUNK, 'approve'), payload: {} });
      expect(allowed.statusCode).toBe(200);
      expect(allowed.json().decision).toBe('approved');
      // The decided projection carries the verdict the UI renders.
      expect(allowed.json().decided.blockedByPolicy).toBe(true);
      expect(allowed.json().decided.blockedHosts).toEqual(['example.com']);
    } finally {
      await app.close();
    }
  });

  it('a blocked wildcard covers the chunk subdomain in the projection, not the apex', async () => {
    const { app, agentA } = await setupWithProvider(
      { globalAllow: ['*'], globalBlock: ['*.example.com'], source: 'database' },
      'api.example.com',
    );
    try {
      const res = await withSession(app, OWNER)({ method: 'GET', url: requestsUrl(agentA) });
      expect(res.statusCode).toBe(200);
      expect(res.json().requests[0].blockedByPolicy).toBe(true);
      expect(res.json().requests[0].blockedHosts).toEqual(['api.example.com']);
    } finally {
      await app.close();
    }
  });
});

// #175 — the approve route's budget guard is check-then-act across the
// gateway RPC; one in-process per-agent lock (its own `network-approval:`
// key space) covers the stored-rule reads → guard → decision RPC →
// pre-record re-check → record span. These cases pin the closed race, the
// bounded-wait refusal, the per-agent scope, that the lock never refuses a
// fitting pair and that a pre-lock refusal never waits.
//
// Recording mechanisms (three arrays, distinct jobs — M13 lesson (a)):
// - `events: string[]` — ORDERING. `'list'` is pushed by the
//   `listApprovedNetworkRules` store override before delegating,
//   `record:<chunkId>` by the `recordApprovedNetworkRule` override before
//   appending to `recordCalls` and delegating, and `approve:<chunkId>` by
//   the `approveDraftChunk` wrapper after the fake's own call.
// - `recordCalls: ApprovedRuleRowInput[]` — CONTENT. Every "nothing
//   recorded" assertion reads this array only.
// - `gateway.calls` — the fake's own op-tagged array. Every "no gateway
//   decision" assertion reads it only.
describe('#175 — the approval budget lock', () => {
  interface LockedCtx {
    base: AgentStore;
    gateway: FakeDraftPolicyGateway;
    app: FastifyInstance;
    agentA: Agent;
    agentB: Agent;
    events: string[];
    recordCalls: ApprovedRuleRowInput[];
  }

  function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  const CHUNKS = [
    draftChunk({
      chunkId: 'chunk-a',
      endpoints: [
        { host: 'a1.example.com', port: 443 },
        { host: 'a2.example.com', port: 443 },
      ],
    }),
    draftChunk({
      chunkId: 'chunk-b',
      endpoints: [
        { host: 'b1.example.com', port: 443 },
        { host: 'b2.example.com', port: 443 },
      ],
    }),
    draftChunk({ chunkId: 'chunk-unsupported', endpoints: [{ host: '10.0.0.5', port: 443 }] }),
  ];

  async function setupLocked(opts?: {
    lockWaitMs?: number;
    storedRules?: number;
  }): Promise<LockedCtx> {
    const base = createMemoryAgentStore();
    const { agentA, agentB } = await seedAgentFixture(base);
    const storedRules = opts?.storedRules ?? 0;
    if (storedRules > 0) {
      // One call, N distinct (host, 443) endpoints: the memory store writes
      // one row per endpoint (the SQL table's grain).
      await base.recordApprovedNetworkRule({
        agentId: agentA.id,
        chunkId: 'seed',
        ruleName: 'allow_seed',
        endpoints: Array.from({ length: storedRules }, (_, i) => ({
          host: `h${i}.example.com`,
          port: 443,
        })),
        binaries: ['/usr/bin/curl'],
        approvedBy: OWNER.sub,
        origin: 'denial',
      });
    }
    const gateway = createFakeDraftPolicyGateway({ chunks: CHUNKS });
    const events: string[] = [];
    const recordCalls: ApprovedRuleRowInput[] = [];
    const store = {
      ...base,
      listApprovedNetworkRules: async (agentId: string) => {
        events.push('list');
        return base.listApprovedNetworkRules(agentId);
      },
      recordApprovedNetworkRule: async (input: ApprovedRuleRowInput) => {
        events.push(`record:${input.chunkId}`);
        recordCalls.push(input);
        await base.recordApprovedNetworkRule(input);
      },
    } as unknown as AgentStore;
    const app = await createApp({
      auth: await testAuthDeps(),
      agents: {
        store,
        volumes: createFakeAgentVolumes(),
        limits: NO_AGENT_LIMIT,
        runtime: createFakeAgentRuntime(),
        drafts: gateway,
        lockWaitMs: opts?.lockWaitMs,
      },
    });
    return { base, gateway, app, agentA, agentB, events, recordCalls };
  }

  /** Gives the fake's approve RPC a gate on `chunk-a`: push its ordering
   *  event, then hold the caller inside the critical section until the
   *  test releases `hold`. No sleeps — the test awaits `entered`. */
  function gateChunkA(
    gateway: FakeDraftPolicyGateway,
    events: string[],
  ): { entered: Promise<void>; hold: Promise<void>; release: () => void } {
    const entered = deferred();
    const hold = deferred();
    const baseApprove = gateway.approveDraftChunk.bind(gateway);
    gateway.approveDraftChunk = async (sandbox, chunkId, reviewToken) => {
      const result = await baseApprove(sandbox, chunkId, reviewToken);
      events.push(`approve:${chunkId}`);
      if (chunkId === 'chunk-a') {
        entered.resolve();
        await hold.promise;
      }
      return result;
    };
    return { entered: entered.promise, hold: hold.promise, release: () => hold.resolve() };
  }

  function approve(
    app: FastifyInstance,
    agent: Agent,
    chunkId: string,
    principal: SessionClaims = OWNER,
  ) {
    return withSession(
      app,
      principal,
    )({ method: 'POST', url: decideUrl(agent, chunkId, 'approve'), payload: {} });
  }

  function composedRuleCount(rules: readonly ApprovedNetworkRule[]): number {
    return composeEffectiveNetworkPolicy({
      harness: 'ccbox',
      agentHosts: [],
      approvedRules: rules,
      globalAllow: ['*'],
    }).network.rules.length;
  }

  it('two approvals of distinct chunks at the 512 boundary: one records, the second 409s, the composition never exceeds MAX_RULES', async () => {
    // ccbox baseline = 14 rules; each chunk adds 2. 496 + 14 + 2 = 512 for
    // chunk-a; chunk-b would be 514.
    const ctx = await setupLocked({ storedRules: 496, lockWaitMs: 5_000 });
    const gate = gateChunkA(ctx.gateway, ctx.events);
    try {
      const a = approve(ctx.app, ctx.agentA, 'chunk-a');
      await gate.entered;
      // A's guard passed (its `list` read), its RPC is inside the gate,
      // nothing recorded yet.
      expect(ctx.events).toEqual(['list', 'approve:chunk-a']);
      expect(ctx.gateway.calls.filter((c) => c.op === 'approveDraftChunk')).toHaveLength(1);

      const b = approve(ctx.app, ctx.agentA, 'chunk-b');
      // B is past its pre-lock `getDraftPolicy` read. One macrotask turn
      // later its remaining awaits (getCeiling) are microtasks, so it is
      // queued at the lock — pre-fix it would already have made its own
      // budget `list` read here (the check-then-act this closes).
      await vi.waitFor(() =>
        expect(ctx.gateway.calls.filter((c) => c.op === 'getDraftPolicy')).toHaveLength(2),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(ctx.events).toEqual(['list', 'approve:chunk-a']);

      gate.release();
      const [resA, resB] = await Promise.all([a, b]);
      expect(resA.statusCode).toBe(200);
      expect(resA.json().decision).toBe('approved');
      expect(resB.statusCode).toBe(409);
      expect(resB.json()).toEqual({
        error: {
          code: 'network_request_rule_budget_exceeded',
          message:
            'this request cannot be approved: the composed network policy would exceed its 512-rule budget; removing allowed hosts on the configuration makes room',
        },
      });
      // The content mechanism: only chunk-a's row was recorded; B never
      // reached the gateway (its guard read A's row and refused).
      expect(ctx.recordCalls.map((c) => c.chunkId)).toEqual(['chunk-a']);
      expect(ctx.gateway.calls.filter((c) => c.op === 'approveDraftChunk')).toHaveLength(1);
      // A's pre-check read, A's RPC, A's re-check read, A's record, then
      // B's (post-lock) budget read.
      expect(ctx.events).toEqual(['list', 'approve:chunk-a', 'list', 'record:chunk-a', 'list']);
      const stored = await ctx.base.listApprovedNetworkRules(ctx.agentA.id);
      expect(stored).toHaveLength(498);
      expect(composedRuleCount(stored)).toBe(512);
    } finally {
      await ctx.app.close();
    }
  });

  it('a lock-wait timeout answers 409 agent_busy and its approval never runs', async () => {
    const ctx = await setupLocked({ lockWaitMs: 50 });
    const gate = gateChunkA(ctx.gateway, ctx.events);
    try {
      const a = approve(ctx.app, ctx.agentA, 'chunk-a');
      await gate.entered;
      const resB = await approve(ctx.app, ctx.agentA, 'chunk-b');
      expect(resB.statusCode).toBe(409);
      // The one body the route sends for a lost lock wait.
      expect(resB.json()).toEqual(AGENT_BUSY);
      // The queued closure was CANCELLED, never deferred: no budget read,
      // no record, no gateway decision for chunk-b. The single `'list'` is
      // A's pre-decision guard read — A's pre-record re-check is still
      // behind the gate and B never reached its own guard read (a second
      // `'list'` here would mean the cancelled closure ran).
      expect(ctx.events.filter((e) => e === 'list')).toHaveLength(1);
      expect(ctx.events).not.toContain('record:chunk-b');
      expect(ctx.recordCalls).toEqual([]);
      expect(ctx.gateway.calls.filter((c) => c.op === 'approveDraftChunk')).toHaveLength(1);

      gate.release();
      const resA = await a;
      expect(resA.statusCode).toBe(200);
      expect(ctx.recordCalls.map((c) => c.chunkId)).toEqual(['chunk-a']);
    } finally {
      await ctx.app.close();
    }
  });

  it('approvals on two different agents do not serialize', async () => {
    const ctx = await setupLocked({ lockWaitMs: 5_000 });
    const gate = gateChunkA(ctx.gateway, ctx.events);
    try {
      const a = approve(ctx.app, ctx.agentA, 'chunk-a');
      await gate.entered;
      // STRANGER owns agent B (seedAgentFixture) — the same approval on the
      // OTHER agent's lock key completes while A's is held.
      const resB = await approve(ctx.app, ctx.agentB, 'chunk-b', STRANGER);
      expect(resB.statusCode).toBe(200);
      expect(ctx.recordCalls.map((c) => c.chunkId)).toEqual(['chunk-b']);

      gate.release();
      expect((await a).statusCode).toBe(200);
    } finally {
      await ctx.app.close();
    }
  });

  it('two approvals that both fit still both record (the lock is not a refusal)', async () => {
    // 490 + 14 + 2 + 2 = 508 — both fit alone and together.
    const ctx = await setupLocked({ storedRules: 490, lockWaitMs: 5_000 });
    try {
      const first = await approve(ctx.app, ctx.agentA, 'chunk-a');
      const second = await approve(ctx.app, ctx.agentA, 'chunk-b');
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      expect(ctx.recordCalls.map((c) => c.chunkId)).toEqual(['chunk-a', 'chunk-b']);
      const stored = await ctx.base.listApprovedNetworkRules(ctx.agentA.id);
      expect(composedRuleCount(stored)).toBe(508);
    } finally {
      await ctx.app.close();
    }
  });

  it('a pre-lock refusal does not wait for the approval lock', async () => {
    // A holds the lock; the unsupported-host 400 is decided BEFORE the
    // acquisition, so it answers immediately instead of 409 agent_busy.
    const ctx = await setupLocked({ lockWaitMs: 50 });
    const gate = gateChunkA(ctx.gateway, ctx.events);
    try {
      const a = approve(ctx.app, ctx.agentA, 'chunk-a');
      await gate.entered;
      const res = await approve(ctx.app, ctx.agentA, 'chunk-unsupported');
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'network_request_unsupported_host');
      expect(ctx.gateway.calls.filter((c) => c.op === 'approveDraftChunk')).toHaveLength(1);
      expect(ctx.recordCalls).toEqual([]);

      gate.release();
      expect((await a).statusCode).toBe(200);
    } finally {
      await ctx.app.close();
    }
  });
});
