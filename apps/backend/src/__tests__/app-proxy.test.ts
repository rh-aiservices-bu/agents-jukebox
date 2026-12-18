// #113 — the proxied-app HTTP contract over a REAL TLS upstream (the
// `tls-extra-ca.test.ts` fixtures: `localhost.crt` is signed by `ca.crt`,
// SAN DNS:localhost, IP:127.0.0.1). `app.inject` drives the request matrix;
// streaming/abort use a real listener (inject cannot destroy a connection
// mid-stream).

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { Writable } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import { fileURLToPath } from 'node:url';

import { type Agent, agentSandboxName, type HarnessCatalogEntry } from '@agents-jukebox/shared';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';
import { createApp } from '../app.js';
import { type AppExposure, createAppExposure } from '../apps/exposure.js';
import { RELAY_BACKPRESSURE_BYTES, relayFrames, rewriteSetCookie } from '../apps/proxy.js';
import type { AuthConfig } from '../auth/config.js';
import type { SessionClaims } from '../auth/session.js';
import {
  APP_PROXY_DEFAULTS,
  type BackendConfig,
  DEFAULT_HARNESS_CATALOG,
  DEFAULT_PROVIDERS,
  DEFAULT_STATIC_DIR,
} from '../config.js';
import type { GatewayClient, SandboxSummary, ServiceEndpointView } from '../gateway/client.js';
import { buildLoggerOptions } from '../logging.js';
import {
  agentStatusMap,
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
import { createMemoryHarnessStore } from './helpers/harnesses.js';

const FIXTURES = fileURLToPath(new URL('./fixtures/tls/', import.meta.url));
const CA = readFileSync(`${FIXTURES}ca.crt`);
const LEAF_CERT = readFileSync(`${FIXTURES}localhost.crt`);
const LEAF_KEY = readFileSync(`${FIXTURES}localhost.key`);

const AGENT_ID = 'a0000000-0000-4000-8000-000000000001';
const SANDBOX = agentSandboxName(AGENT_ID);
const SANDBOX_ID = `sbx-${SANDBOX}`;
const SERVICE = 'web';
const APP_ORIGIN = TEST_PUBLIC_URL;

interface Captured {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
  servername: string | undefined;
  alpn: string | undefined;
}

type Responder = (req: IncomingMessage, res: ServerResponse, body: Buffer) => void;

interface Upstream {
  port: number;
  captures: Captured[];
  setResponder: (responder: Responder) => void;
  close: () => Promise<void>;
}

const defaultResponder: Responder = (_req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain', 'x-upstream': 'yes' });
  res.end('hello from the app');
};

async function startUpstream(): Promise<Upstream> {
  let responder: Responder = defaultResponder;
  const captures: Captured[] = [];
  const server: HttpsServer = createHttpsServer({ cert: LEAF_CERT, key: LEAF_KEY }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const socket = req.socket as TLSSocket;
      const body = Buffer.concat(chunks);
      captures.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
        servername: typeof socket.servername === 'string' ? socket.servername : undefined,
        alpn: typeof socket.alpnProtocol === 'string' ? socket.alpnProtocol : undefined,
      });
      responder(req, res, body);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    port,
    captures,
    setResponder: (next) => {
      responder = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

const upstreams: Upstream[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(upstreams.splice(0).map((upstream) => upstream.close()));
});

function makeConfig(gatewayPort: number, overrides: Partial<BackendConfig> = {}): BackendConfig {
  const overrideProxy = (overrides as { appProxy?: Record<string, unknown> })?.appProxy;
  const appProxy = {
    ...APP_PROXY_DEFAULTS,
    ...overrideProxy,
    // Implicit ...APP_PROXY_DEFAULTS in override carries enabled:false — default to true unless caller set it
    enabled:
      overrideProxy !== undefined && 'enabled' in overrideProxy
        ? (overrideProxy as { enabled: boolean }).enabled
        : true,
  } as unknown as typeof APP_PROXY_DEFAULTS & { enabled: boolean };
  return {
    gateway: `https://127.0.0.1:${gatewayPort}`,
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
    caCert: CA,
    workspace: 'default',
    sharedEnvConfigMap: 'agents-jukebox-shared-env',
    staticDir: DEFAULT_STATIC_DIR,
    harnessCatalog: { ...DEFAULT_HARNESS_CATALOG },
    providers: { ...DEFAULT_PROVIDERS },
    networkGlobalAllow: ['*'],
    networkPolicyPushMaxAgents: 100,
    networkPolicyPushBudgetMs: 45_000,
    port: 3000,
    termMaxFrameBytes: 65536,
    termStdinWatermarkBytes: 4_194_304,
    termIdleCloseMs: 55_000,
    presencePollMs: 5000,
    sessionRetentionDays: 90,
    rpcTimeoutMs: 15_000,
    rpcCreateTimeoutMs: 30_000,
    readyDbTimeoutMs: 2000,
    credentialMaxPerAgent: 20,
    termMaxSocketsPerAgent: 3,
    termMaxSocketsPerUser: 8,
    ...overrides,
    appProxy,
  };
}

function endpoint(over: Partial<ServiceEndpointView> = {}): ServiceEndpointView {
  return {
    sandbox: SANDBOX,
    sandboxId: SANDBOX_ID,
    name: SERVICE,
    targetPort: 3000,
    hostname: 'localhost',
    port: 8080,
    ...over,
  };
}

interface ProxyApp {
  app: FastifyInstance;
  listServices: Mock;
  config: BackendConfig;
  agent: Agent;
  statusMap: Map<string, SandboxSummary>;
}

async function makeProxyApp(opts?: {
  upstreamPort?: number;
  endpoints?: ServiceEndpointView[];
  exposure?: AppExposure;
  row?: Partial<HarnessCatalogEntry> | null;
  configOverrides?: Partial<BackendConfig>;
  statusMap?: Map<string, SandboxSummary>;
  statusMapThrows?: boolean;
  logStream?: Writable;
  authConfig?: Partial<AuthConfig>;
}): Promise<ProxyApp> {
  const store = createMemoryAgentStore();
  const { agentA } = await seedAgentFixture(store);
  const harnessStore = createMemoryHarnessStore();
  if (opts?.row !== null) {
    await harnessStore.updateHarness('ccbox', {
      exposedPort: 3000,
      serviceName: SERVICE,
      ...opts?.row,
    });
  }
  const statusMap = opts?.statusMap ?? agentStatusMap([{ agent: agentA, phase: 'ready' }]);
  const endpoints = opts?.endpoints ?? [endpoint()];
  const listServices = vi.fn(async () => endpoints);
  const exposure =
    opts?.exposure ??
    createAppExposure({
      gateway: { listServices, exposeService: vi.fn() },
      getHarness: (harness) => harnessStore.getHarness(harness),
      warn: () => {},
      cacheMs: 60_000,
    });
  const config = makeConfig(opts?.upstreamPort ?? 1, opts?.configOverrides);
  const auth = await testAuthDeps(opts?.authConfig ? { config: opts.authConfig } : undefined);
  const app = await createApp({
    term: { gateway: {} as GatewayClient, config },
    agents: {
      store,
      volumes: createFakeAgentVolumes(),
      limits: NO_AGENT_LIMIT,
      runtime: createFakeAgentRuntime({
        statusMap,
        ...(opts?.statusMapThrows === true ? { statusMapThrows: true } : {}),
      }),
      harnessStore,
      appExposure: exposure,
    },
    auth,
    ...(opts?.logStream !== undefined
      ? { logger: buildLoggerOptions('info', opts.logStream) }
      : {}),
  });
  apps.push(app);
  return { app, listServices, config, agent: agentA, statusMap };
}

const APP_URL = `/apps/${AGENT_ID}/`;

/** Capturing pino stream: one parsed record per JSON line. */
function captureStream(): {
  stream: Writable;
  lines: () => Array<Record<string, unknown>>;
} {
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
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

describe('#113 app proxy — authorization matrix', () => {
  it('unauthenticated answers 401 unauthenticated', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app, listServices } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await app.inject({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      error: { code: 'unauthenticated', message: 'sign-in required' },
    });
    expect(listServices).not.toHaveBeenCalled();
    expect(upstream.captures).toHaveLength(0);
  });

  it('a stranger gets 404 agent_not_found before any exposure work', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app, listServices } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await withSession(app, STRANGER)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: { code: 'agent_not_found', message: 'agent not found' },
    });
    expect(listServices).not.toHaveBeenCalled();
    expect(upstream.captures).toHaveLength(0);
  });

  it('the HTTP leg answers 403 group_required for an owner outside the allowed groups, before any exposure work (#627)', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app, listServices } = await makeProxyApp({
      upstreamPort: upstream.port,
      authConfig: { allowedGroups: ['/team-a'] },
    });
    const response = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('group_required');
    expect(listServices).not.toHaveBeenCalled();
    expect(upstream.captures).toHaveLength(0);
  });

  it('a refused /apps navigation is redirected to the fixed refusal URL, and HEAD too (#627)', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app, listServices } = await makeProxyApp({
      upstreamPort: upstream.port,
      authConfig: { allowedGroups: ['/team-a'] },
    });
    for (const method of ['GET', 'HEAD'] as const) {
      const response = await withSession(
        app,
        OWNER,
      )({
        method,
        url: `${APP_URL}x?secret=1`,
        headers: { 'sec-fetch-mode': 'navigate' },
      });
      expect(response.statusCode).toBe(302);
      // Fixed relative path: nothing from the request in it.
      expect(response.headers.location).toBe('/?auth_error=group_required');
    }
    expect(listServices).not.toHaveBeenCalled();
    expect(upstream.captures).toHaveLength(0);
  });

  it('a non-owner admin gets 403 admin_metadata_only before any exposure work (#581)', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app, listServices } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await withSession(app, TEST_ADMIN)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({
      error: {
        code: 'admin_metadata_only',
        message: 'administrators can see session metadata only',
      },
    });
    expect(listServices).not.toHaveBeenCalled();
    expect(upstream.captures).toHaveLength(0);
  });

  it.each([
    ['owner', OWNER],
    ['shared user', SHARED_USER],
    ['shared group member', GROUP_MEMBER],
  ] as const)('a %s is proxied', async (_label, user) => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app, config } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await withSession(app, user)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('hello from the app');
    expect(response.headers['x-upstream']).toBe('yes');
    expect(upstream.captures).toHaveLength(1);
    expect(upstream.captures[0]?.headers['x-forwarded-prefix']).toBe(`/apps/${AGENT_ID}`);
    expect(upstream.captures[0]?.headers.host).toBe('localhost');
    expect(upstream.captures[0]?.headers['x-forwarded-proto']).toBe('https');
    expect(upstream.captures[0]?.headers['x-forwarded-host']).toBeDefined();
    expect(config.gateway).toBe(`https://127.0.0.1:${upstream.port}`);
  });
});

describe('#113 app proxy — navigation redirects (M9)', () => {
  it('an unauthenticated GET navigation answers 302 to the login route, empty body', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await app.inject({
      method: 'GET',
      url: APP_URL,
      headers: { 'sec-fetch-mode': 'navigate' },
    });
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('/api/auth/login');
    expect(response.body).toBe('');
  });

  it('a HEAD navigation answers the same 302', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await app.inject({
      method: 'HEAD',
      url: APP_URL,
      headers: { 'sec-fetch-mode': 'navigate' },
    });
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('/api/auth/login');
  });

  it('no navigation signals keeps the 401 JSON body', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await app.inject({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({
      error: { code: 'unauthenticated', message: 'sign-in required' },
    });
  });

  it('a tampered session cookie with navigation answers 302', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await app.inject({
      method: 'GET',
      url: APP_URL,
      headers: {
        cookie: 'aj_session=not.a.jwt',
        'sec-fetch-mode': 'navigate',
        accept: 'text/html',
      },
    });
    expect(response.statusCode).toBe(302);
  });
});

describe('#113 app proxy — unsafe-method Origin rule', () => {
  it('accepts a same-origin Origin', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const { cookie } = sessionHeaders(app, OWNER);
    const response = await app.inject({
      method: 'POST',
      url: APP_URL,
      headers: { cookie, origin: APP_ORIGIN, 'content-type': 'application/json' },
      payload: '{}',
    });
    expect(response.statusCode).toBe(200);
  });

  it('accepts absent Origin + Sec-Fetch-Site: same-origin', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const { cookie } = sessionHeaders(app, OWNER);
    const response = await app.inject({
      method: 'POST',
      url: APP_URL,
      headers: { cookie, 'sec-fetch-site': 'same-origin' },
      payload: '{}',
    });
    expect(response.statusCode).toBe(200);
  });

  it('refuses a cross-origin unsafe method', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const { cookie } = sessionHeaders(app, OWNER);
    const response = await app.inject({
      method: 'POST',
      url: APP_URL,
      headers: { cookie, origin: 'https://evil.test' },
      payload: '{}',
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({
      error: { code: 'origin_mismatch', message: 'origin check failed' },
    });
    expect(upstream.captures).toHaveLength(0);
  });
});

describe('#113 app proxy — body pass-through (H1)', () => {
  it('a JSON POST arrives byte-identical (no parser, no re-serialisation)', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const payload = '{\n  "a" : 1,\n  "b": [1, 2]\n}';
    const response = await withSession(
      app,
      OWNER,
    )({
      method: 'POST',
      url: `${APP_URL}api/save?x=1`,
      headers: { 'content-type': 'application/json', origin: APP_ORIGIN },
      payload,
    });
    expect(response.statusCode).toBe(200);
    expect(upstream.captures[0]?.body.toString('utf8')).toBe(payload);
    expect(upstream.captures[0]?.url).toBe('/api/save?x=1');
  });

  it('a 2 MiB JSON body is byte-identical (no 413, no buffering parser)', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const payload = JSON.stringify({ blob: 'x'.repeat(2 * 1024 * 1024) });
    const response = await withSession(
      app,
      OWNER,
    )({
      method: 'POST',
      url: APP_URL,
      headers: { 'content-type': 'application/json' },
      payload,
    });
    expect(response.statusCode).toBe(200);
    const received = upstream.captures[0]?.body;
    expect(received?.length).toBe(Buffer.byteLength(payload));
    expect(received?.equals(Buffer.from(payload))).toBe(true);
  });

  it('the root /api parsers are untouched: an unknown media type still 415s', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await withSession(
      app,
      OWNER,
    )({
      method: 'POST',
      url: '/api/agents',
      headers: { 'content-type': 'application/not-a-thing', origin: APP_ORIGIN },
      payload: 'x',
    });
    expect(response.statusCode).toBe(415);
    expect(upstream.captures).toHaveLength(0);
  });
});

describe('#113 app proxy — status + ownership before endpoint resolution', () => {
  it('a stopped agent answers 409 with zero listServices calls and zero dials', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const { app, listServices } = await makeProxyApp({
      upstreamPort: upstream.port,
      statusMap: agentStatusMap([{ agent: agentA, phase: 'stopped' }]),
    });
    const response = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({
      error: { code: 'agent_not_running', message: 'the agent is not running; start it first' },
    });
    expect(listServices).not.toHaveBeenCalled();
    expect(upstream.captures).toHaveLength(0);
  });

  it('a starting agent answers 409 too', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const { app, listServices } = await makeProxyApp({
      upstreamPort: upstream.port,
      statusMap: agentStatusMap([{ agent: agentA, phase: 'starting' }]),
    });
    const response = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(409);
    expect(listServices).not.toHaveBeenCalled();
  });

  it('a foreign sandbox id answers 503, never dialed', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app, listServices } = await makeProxyApp({
      upstreamPort: upstream.port,
      endpoints: [endpoint({ sandboxId: 'sbx-another-agent' })],
    });
    const response = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: { code: 'app_unavailable', message: 'the agent app is unavailable' },
    });
    expect(listServices).toHaveBeenCalledTimes(1);
    expect(upstream.captures).toHaveLength(0);
  });

  it('a foreign same-name sandbox (label mismatch) answers 503 with no listServices call', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    // Build a map keyed by OUR sandbox name but labelled with another agent.
    const map = new Map<string, SandboxSummary>();
    map.set(SANDBOX, {
      id: SANDBOX_ID,
      name: SANDBOX,
      workspace: 'default',
      phase: 'ready',
      labels: { 'agents-jukebox.io/agent': 'someone-else' },
      resourceVersion: '1',
      serviceUrls: {},
      restartCount: 0,
    });
    const { app, listServices } = await makeProxyApp({
      upstreamPort: upstream.port,
      statusMap: map,
    });
    const response = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(503);
    expect(listServices).not.toHaveBeenCalled();
    expect(upstream.captures).toHaveLength(0);
  });

  it('a cold status-sweep rejection answers 503 app_unavailable (not a 500, no error log)', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { stream, lines } = captureStream();
    const { app, listServices } = await makeProxyApp({
      upstreamPort: upstream.port,
      statusMapThrows: true,
      logStream: stream,
    });
    const response = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: { code: 'app_unavailable', message: 'the agent app is unavailable' },
    });
    expect(listServices).not.toHaveBeenCalled();
    expect(upstream.captures).toHaveLength(0);
    // The documented contract: a sweep failure is an unavailable app with a
    // warn, never an internal error. pino: warn=40, error=50.
    expect(lines().filter((line) => line.level === 50)).toEqual([]);
    expect(
      lines().some(
        (line) => typeof line.msg === 'string' && line.msg.includes('status sweep failed'),
      ),
    ).toBe(true);
  });
});

describe('#113 app proxy — decision map', () => {
  it('a harness without the exposure pair answers 404 app_not_found', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app, listServices } = await makeProxyApp({
      upstreamPort: upstream.port,
      row: { exposedPort: null, serviceName: null },
    });
    const response = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: { code: 'app_not_found', message: 'this agent does not serve a web app' },
    });
    expect(listServices).not.toHaveBeenCalled();
  });

  it('an absent endpoint answers 503 app_unavailable', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port, endpoints: [] });
    const response = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(503);
    expect(upstream.captures).toHaveLength(0);
  });

  it('without a configured CA the fixture CA is untrusted, so the dial answers 502 (never unverified)', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({
      upstreamPort: upstream.port,
      configOverrides: { caCert: undefined },
    });
    const response = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({
      error: { code: 'app_unavailable', message: 'the app upstream is unavailable' },
    });
    expect(upstream.captures).toHaveLength(0);
  });

  it('a refused upstream connection answers 502', async () => {
    const { app } = await makeProxyApp({ upstreamPort: 1 });
    const response = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(502);
  });

  it('an unexpected exposure error answers a constant 500 internal (no gateway text)', async () => {
    const { app } = await makeProxyApp({
      upstreamPort: 1,
      exposure: {
        decide: async () => {
          throw new Error('gateway secret text');
        },
        ensure: async () => undefined,
        forget: () => {},
        invalidateCatalog: () => {},
      },
    });
    const response = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('gateway secret');
    expect(response.json()).toEqual({ error: { code: 'internal', message: 'internal error' } });
  });
});

describe('#113 app proxy — path, headers and cookies', () => {
  it('forwards the raw remainder undecoded and authorizes on the decoded id', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await withSession(
      app,
      OWNER,
    )({
      method: 'GET',
      url: `/apps/%61${AGENT_ID.slice(1)}/x%2Fy?q=1`,
    });
    expect(response.statusCode).toBe(200);
    expect(upstream.captures[0]?.url).toBe('/x%2Fy?q=1');
  });

  it('strips hop-by-hop and replacement headers, sets X-Forwarded-*', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await withSession(
      app,
      OWNER,
    )({
      method: 'GET',
      url: APP_URL,
      headers: {
        te: 'trailers',
        'proxy-authorization': 'secret',
        trailer: 'x-check',
        'x-keep': 'kept',
        host: 'console.test',
      },
    });
    expect(response.statusCode).toBe(200);
    const headers = upstream.captures[0]?.headers ?? {};
    expect(headers.te).toBeUndefined();
    expect(headers['proxy-authorization']).toBeUndefined();
    expect(headers.trailer).toBeUndefined();
    expect(headers['x-keep']).toBe('kept');
    expect(headers.host).toBe('localhost');
    expect(headers['x-forwarded-prefix']).toBe(`/apps/${AGENT_ID}`);
    expect(headers['x-forwarded-for']).toBeDefined();
  });

  it('SNI is the bare hostname and ALPN is http/1.1', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(200);
    expect(upstream.captures[0]?.servername).toBe('localhost');
    expect(upstream.captures[0]?.servername).not.toContain(':');
    expect(upstream.captures[0]?.alpn).toBe('http/1.1');
  });

  it('never forwards the console session cookie', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const { cookie } = sessionHeaders(app, OWNER);
    const response = await app.inject({
      method: 'GET',
      url: APP_URL,
      headers: { cookie: `${cookie}; aj_oauth_state=state; app=1` },
    });
    expect(response.statusCode).toBe(200);
    expect(upstream.captures[0]?.headers.cookie).toBe('app=1');
  });

  it('forces every Set-Cookie into the raw agent prefix and deletes Domain', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    upstream.setResponder((_req, res) => {
      res.writeHead(200, {
        'set-cookie': ['a=1; Path=/; Domain=evil.test; HttpOnly', 'b=2; SameSite=Lax'],
        'content-type': 'text/plain',
      });
      res.end('ok');
    });
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    const cookies = response.headers['set-cookie'];
    const list = Array.isArray(cookies) ? cookies : [String(cookies)];
    expect(list).toContain(`a=1; Path=/apps/${AGENT_ID}/; HttpOnly`);
    expect(list).toContain(`b=2; Path=/apps/${AGENT_ID}/; SameSite=Lax`);
    expect(list.join(';')).not.toContain('Domain');
    expect(list.join(';')).not.toContain('Path=/;');
  });

  it('a __Host- cookie keeps Path=/ (browsers reject any other path) with Domain still dropped', () => {
    // `__Host-` requires Path=/ and no Domain; forcing the agent prefix would
    // make the browser reject the app's own session cookie.
    expect(
      rewriteSetCookie(
        ['__Host-session=abc; Path=/; Domain=evil.test; Secure; HttpOnly'],
        `/apps/${AGENT_ID}/`,
      ),
    ).toEqual(['__Host-session=abc; Path=/; Secure; HttpOnly']);
    // A normal cookie is still forced into the agent prefix.
    expect(rewriteSetCookie(['plain=1; Path=/; Domain=evil.test'], `/apps/${AGENT_ID}/`)).toEqual([
      `plain=1; Path=/apps/${AGENT_ID}/`,
    ]);
  });
});

describe('#113 app proxy — response shapes', () => {
  it('HEAD relays headers without a body', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await withSession(app, OWNER)({ method: 'HEAD', url: APP_URL });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('');
    expect(response.headers['x-upstream']).toBe('yes');
  });

  it('204 and 304 are bodyless', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    upstream.setResponder((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    const noContent = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(noContent.statusCode).toBe(204);
    expect(noContent.body).toBe('');
    upstream.setResponder((_req, res) => {
      res.writeHead(304);
      res.end();
    });
    const notModified = await withSession(app, OWNER)({ method: 'GET', url: `${APP_URL}x` });
    expect(notModified.statusCode).toBe(304);
    expect(notModified.body).toBe('');
  });

  it('a 3xx Location is relayed and never followed', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    upstream.setResponder((_req, res) => {
      res.writeHead(302, { location: '/elsewhere' });
      res.end();
    });
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('/elsewhere');
    expect(upstream.captures).toHaveLength(1);
  });
});

describe('#113 app proxy — #266 header isolation (M12)', () => {
  it('the console CSP is absent from a proxied reply but present on a console reply', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const proxied = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(proxied.statusCode).toBe(200);
    expect(proxied.headers['content-security-policy']).toBeUndefined();
    // A pre-hijack rejection keeps the console policy (harmless for JSON).
    const refused = await withSession(app, OWNER)({ method: 'GET', url: `/apps/not-a-uuid/` });
    expect(refused.statusCode).toBe(404);
    expect(refused.headers['content-security-policy']).toBeDefined();
  });
});

describe('#113 app proxy — in-flight cap', () => {
  it('cap + 1 answers 429 rate_limited without a dial; the slot frees afterwards', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const release = deferred<void>();
    upstream.setResponder((_req, res) => {
      void release.promise.then(() => res.end('slow'));
    });
    const { app } = await makeProxyApp({
      upstreamPort: upstream.port,
      configOverrides: { appProxy: { ...APP_PROXY_DEFAULTS, maxInflightPerAgent: 1 } },
    });
    const first = withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    await vi.waitFor(() => expect(upstream.captures).toHaveLength(1));
    const second = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(second.statusCode).toBe(429);
    expect(second.headers['retry-after']).toBe('1');
    expect(second.json()).toEqual({
      error: { code: 'rate_limited', message: 'too many requests; retry later' },
    });
    expect(upstream.captures).toHaveLength(1);
    release.resolve();
    expect((await first).statusCode).toBe(200);
    const third = await withSession(app, OWNER)({ method: 'GET', url: `${APP_URL}again` });
    expect(third.statusCode).toBe(200);
  });

  it('the slot is reserved before the exposure decision (a cold burst cannot fan out)', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const releaseDecision = deferred<void>();
    const decide = vi.fn(async () => {
      await releaseDecision.promise;
      return { kind: 'endpoint' as const, endpoint: endpoint() };
    });
    const { app } = await makeProxyApp({
      upstreamPort: upstream.port,
      exposure: {
        decide,
        ensure: vi.fn(async () => undefined),
        forget: vi.fn(),
        invalidateCatalog: vi.fn(),
      },
      configOverrides: { appProxy: { ...APP_PROXY_DEFAULTS, maxInflightPerAgent: 1 } },
    });
    const first = withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    // The first request holds the slot while its decision is unresolved.
    await vi.waitFor(() => expect(decide).toHaveBeenCalledTimes(1));
    const second = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(second.statusCode).toBe(429);
    expect(second.json()).toEqual({
      error: { code: 'rate_limited', message: 'too many requests; retry later' },
    });
    releaseDecision.resolve();
    expect((await first).statusCode).toBe(200);
  });
});

describe('#113 app proxy — redirect and malformed ids (L8)', () => {
  it('a bare /apps/<id> answers 308 preserving the raw id and the query', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const response = await withSession(
      app,
      OWNER,
    )({
      method: 'GET',
      url: `/apps/${AGENT_ID}?x=1`,
    });
    expect(response.statusCode).toBe(308);
    expect(response.headers.location).toBe(`/apps/${AGENT_ID}/?x=1`);
  });

  it('an empty id and a malformed id answer 404 route_not_found', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const empty = await withSession(app, OWNER)({ method: 'GET', url: '/apps/' });
    expect(empty.statusCode).toBe(404);
    expect(empty.json()).toEqual({
      error: { code: 'route_not_found', message: 'route not found' },
    });
    const malformed = await withSession(app, OWNER)({ method: 'GET', url: '/apps/not-a-uuid/x' });
    expect(malformed.statusCode).toBe(404);
    expect(malformed.json()).toMatchObject({ error: { code: 'route_not_found' } });
  });
});

describe('#113 app proxy — logging (H2)', () => {
  it('no incoming-request line carries the app path; exactly one app proxy request line', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { stream, lines } = captureStream();
    const { app } = await makeProxyApp({ upstreamPort: upstream.port, logStream: stream });
    const response = await withSession(
      app,
      OWNER,
    )({
      method: 'GET',
      url: `${APP_URL}assets/some-file.js?token=secret`,
    });
    expect(response.statusCode).toBe(200);
    const all = lines();
    const serialized = JSON.stringify(all);
    expect(serialized).not.toContain('assets/some-file.js');
    expect(serialized).not.toContain('token=secret');
    // The hijacked reply can settle the inject promise just before the
    // handler's `finally` writes its line: wait for it.
    await vi.waitFor(() => {
      expect(lines().filter((line) => line.msg === 'app proxy request')).toHaveLength(1);
    });
    const proxyLines = lines().filter((line) => line.msg === 'app proxy request');
    expect(proxyLines).toHaveLength(1);
    expect(proxyLines[0]).toMatchObject({
      agentId: AGENT_ID,
      method: 'GET',
      statusClass: '2xx',
    });
    expect(typeof proxyLines[0]?.durationMs).toBe('number');
  });
});

describe('#113 app proxy — streaming and abort', () => {
  async function listen(app: FastifyInstance): Promise<number> {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    return Number(address.split(':').pop());
  }

  it('streams a chunked body without buffering it first', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const firstChunk = deferred<void>();
    const release = deferred<void>();
    upstream.setResponder((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.write(Buffer.alloc(32 * 1024, 1));
      firstChunk.resolve();
      void release.promise.then(() => {
        res.write(Buffer.alloc(32 * 1024, 2));
        res.end();
      });
    });
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const port = await listen(app);
    const { cookie } = sessionHeaders(app, OWNER);
    const receivedFirst = deferred<void>();
    let bytes = 0;
    const response = new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port, path: APP_URL, headers: { cookie } },
        (res) => {
          res.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes >= 32 * 1024) receivedFirst.resolve();
          });
          res.on('end', () => resolve(res.statusCode ?? 0));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end();
    });
    // The client saw the first chunk while the upstream was still holding
    // the rest — proof the proxy streams instead of buffering the body.
    await receivedFirst.promise;
    expect(bytes).toBeGreaterThanOrEqual(32 * 1024);
    release.resolve();
    expect(await response).toBe(200);
    expect(bytes).toBe(64 * 1024);
  });

  it('a client abort destroys the upstream response', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const upstreamClosed = deferred<void>();
    upstream.setResponder((_req, res) => {
      res.writeHead(200);
      res.write('first');
      res.on('close', () => upstreamClosed.resolve());
    });
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const port = await listen(app);
    const { cookie } = sessionHeaders(app, OWNER);
    await new Promise<void>((resolve) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: APP_URL, headers: { cookie } });
      req.on('response', (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => {});
      req.end();
    });
    await upstreamClosed.promise;
    // The app is still healthy (with a responder that actually ends).
    upstream.setResponder(defaultResponder);
    const after = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(after.statusCode).toBe(200);
  });
});

// #632 — a refusal (or an answer) from the /apps handlers stops there even
// while an onSend hook waits: the handler must not run, nothing is proxied and
// the response hooks run once.
describe('/apps with a waiting onSend hook (#632)', () => {
  function waitingOnSend(app: FastifyInstance): { count: () => number } {
    let sent = 0;
    app.addHook('onSend', async (_request, _reply, payload) => {
      sent += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return payload;
    });
    return { count: () => sent };
  }
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
  const REFUSED = { allowedGroups: ['/team-a'] };
  const NAVIGATE = { 'sec-fetch-mode': 'navigate' };

  type Case = {
    name: string;
    refused?: boolean;
    run: (app: FastifyInstance) => Promise<LightMyRequestResponse>;
    status: number;
    code?: string;
    location?: string;
  };
  const cases: Case[] = [
    {
      name: 'anonymous POST',
      run: (app) =>
        app.inject({ method: 'POST', url: `${APP_URL}x`, headers: { origin: TEST_PUBLIC_URL } }),
      status: 401,
      code: 'unauthenticated',
    },
    {
      name: 'anonymous navigation',
      run: (app) => app.inject({ method: 'GET', url: `${APP_URL}x`, headers: NAVIGATE }),
      status: 302,
      location: '/api/auth/login',
    },
    {
      name: 'refused POST',
      refused: true,
      run: (app) => withSession(app, OWNER)({ method: 'POST', url: `${APP_URL}x` }),
      status: 403,
      code: 'group_required',
    },
    {
      name: 'refused navigation',
      refused: true,
      run: (app) =>
        withSession(app, OWNER)({ method: 'GET', url: `${APP_URL}x`, headers: NAVIGATE }),
      status: 302,
      location: '/?auth_error=group_required',
    },
    {
      name: 'foreign Origin',
      run: (app) =>
        app.inject({
          method: 'POST',
          url: `${APP_URL}x`,
          headers: { ...sessionHeaders(app, OWNER), origin: 'https://evil.example.com' },
        }),
      status: 403,
      code: 'origin_mismatch',
    },
    {
      name: 'cookie without groups',
      run: (app) =>
        app.inject({
          method: 'GET',
          url: APP_URL,
          headers: {
            cookie: `aj_session=${app.jwt.sign({ sub: OWNER.sub, username: OWNER.username } as unknown as SessionClaims)}`,
          },
        }),
      status: 401,
      code: 'unauthenticated',
    },
    {
      name: 'redirect route, anonymous',
      run: (app) => app.inject({ method: 'GET', url: `/apps/${AGENT_ID}` }),
      status: 401,
    },
    {
      name: 'redirect route, refused',
      refused: true,
      run: (app) => withSession(app, OWNER)({ method: 'GET', url: `/apps/${AGENT_ID}` }),
      status: 403,
      code: 'group_required',
    },
  ];

  it.each(cases)('$name', async (c) => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app, listServices } = await makeProxyApp({
      upstreamPort: upstream.port,
      ...(c.refused === true ? { authConfig: REFUSED } : {}),
    });
    const onSend = waitingOnSend(app);
    const res = await c.run(app);
    await settle();
    expect(res.statusCode).toBe(c.status);
    if (c.code !== undefined) expect(res.json().error.code).toBe(c.code);
    if (c.location !== undefined) expect(res.headers.location).toBe(c.location);
    expect(listServices).not.toHaveBeenCalled();
    expect(upstream.captures).toHaveLength(0);
    expect(onSend.count()).toBe(1);
  });

  it('a harness without the exposure pair answers 404 once', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port, row: null });
    const onSend = waitingOnSend(app);
    const res = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    await settle();
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('app_not_found');
    expect(upstream.captures).toHaveLength(0);
    expect(onSend.count()).toBe(1);
  });

  it('an unreachable upstream answers 502 once', async () => {
    const { app } = await makeProxyApp();
    const onSend = waitingOnSend(app);
    const res = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    await settle();
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('app_unavailable');
    expect(onSend.count()).toBe(1);
  });

  it('an unexpected error answers 500 once, frees the in-flight slot and ends the request', async () => {
    const decide = vi.fn(async () => {
      throw new Error('boom');
    });
    const { app } = await makeProxyApp({
      exposure: {
        decide,
        ensure: vi.fn(async () => undefined),
        forget: vi.fn(),
        invalidateCatalog: vi.fn(),
      },
      configOverrides: { appProxy: { ...APP_PROXY_DEFAULTS, maxInflightPerAgent: 1 } },
    });
    const onSend = waitingOnSend(app);
    const first = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    await settle();
    expect(first.statusCode).toBe(500);
    expect(onSend.count()).toBe(1);
    // A leaked slot would answer 429 here instead of reaching the decision.
    const second = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    await settle();
    expect(second.statusCode).toBe(500);
    expect(decide).toHaveBeenCalledTimes(2);
    expect(onSend.count()).toBe(2);
  });

  it('a proxied request still answers (hijacked: no onSend)', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({ upstreamPort: upstream.port });
    const onSend = waitingOnSend(app);
    const res = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    await settle();
    expect(res.statusCode).toBe(200);
    expect(upstream.captures).toHaveLength(1);
    expect(onSend.count()).toBe(0);
  });

  it('#606 — when APPS_ENABLED is off every /apps request answers 404 without dialing (even with exposedPort)', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({
      upstreamPort: upstream.port,
      configOverrides: { appProxy: { ...APP_PROXY_DEFAULTS, enabled: false } },
    });
    const res = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).error.code).toBe('app_not_found');
    expect(upstream.captures).toHaveLength(0);
  });

  it('#606 — when APPS_ENABLED is on the proxy still forwards (unchanged)', async () => {
    const upstream = await startUpstream();
    upstreams.push(upstream);
    const { app } = await makeProxyApp({
      upstreamPort: upstream.port,
      configOverrides: { appProxy: { ...APP_PROXY_DEFAULTS, enabled: true } },
    });
    const res = await withSession(app, OWNER)({ method: 'GET', url: APP_URL });
    expect(res.statusCode).toBe(200);
    expect(upstream.captures).toHaveLength(1);
  });

  it('#606 — ping/pong backpressure: when target is backpressured they are dropped', () => {
    const browser = new EventEmitter() as unknown as WebSocket;
    (browser as unknown as { OPEN: number }).OPEN = 1;
    const upstream = new EventEmitter() as unknown as WebSocket & {
      bufferedAmount: number;
      OPEN: number;
      ping: () => void;
      pong: () => void;
    };
    (upstream as unknown as { OPEN: number }).OPEN = 1;
    (upstream as unknown as { bufferedAmount: number }).bufferedAmount = RELAY_BACKPRESSURE_BYTES;
    let pinged = false;
    let ponged = false;
    (upstream as unknown as { ping: () => void }).ping = () => {
      pinged = true;
    };
    (upstream as unknown as { pong: () => void }).pong = () => {
      ponged = true;
    };
    (browser as unknown as { readyState: number }).readyState = 1;
    (upstream as unknown as { readyState: number }).readyState = 1;
    // @ts-expect-error — EventEmitter mock for backpressure unit test; real ws satisfies this at runtime
    relayFrames(browser as unknown as WebSocket, upstream as unknown as WebSocket);
    (browser as unknown as EventEmitter).emit('ping', Buffer.alloc(0));
    (browser as unknown as EventEmitter).emit('pong', Buffer.alloc(0));
    expect(pinged).toBe(false);
    expect(ponged).toBe(false);
  });
});
