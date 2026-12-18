// #113 — the proxied-app websocket leg over a REAL listener + a real WSS
// upstream (the fixture TLS pair). The upgrade authenticates with the
// session cookie (a third-party UI cannot mint a `/term` ticket), re-checks
// the agent against a fresh row, runs the same exposure decision as HTTP,
// enforces the socket caps before any dial, and relays frames both ways
// with reserved close codes mapped to 1000.

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import net from 'node:net';
import type { TLSSocket } from 'node:tls';
import { fileURLToPath } from 'node:url';

import { agentSandboxName, TERM_CLOSE_REVOKED } from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { createApp } from '../app.js';
import { createAppExposure } from '../apps/exposure.js';
import { RELAY_BACKPRESSURE_BYTES, relayFrames, safeCloseCode } from '../apps/proxy.js';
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
import { AGENT_LOOKUP_TIMEOUT_MS } from '../upgrade.js';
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
import { sessionHeaders, TEST_ADMIN, TEST_PUBLIC_URL, testAuthDeps } from './helpers/auth.js';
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
const WS_PATH = `/apps/${AGENT_ID}/ws`;

interface UpstreamCapture {
  headers: IncomingMessage['headers'];
  servername: string | undefined;
  protocol: string;
  url: string;
}

interface WsUpstream {
  port: number;
  captures: UpstreamCapture[];
  connections: number;
  onConnection: (socket: WebSocket) => void;
  close: () => Promise<void>;
}

async function startWsUpstream(opts?: {
  handleProtocols?: (protocols: Set<string>) => string | false;
  maxPayload?: number;
}): Promise<WsUpstream> {
  const server = createHttpsServer({ cert: LEAF_CERT, key: LEAF_KEY });
  const wss = new WebSocketServer({
    server,
    maxPayload: opts?.maxPayload ?? 1024 * 1024,
    ...(opts?.handleProtocols !== undefined
      ? { handleProtocols: (protocols: Set<string>) => opts.handleProtocols?.(protocols) ?? false }
      : {}),
  });
  const upstream: WsUpstream = {
    port: 0,
    captures: [],
    connections: 0,
    onConnection: (socket) => {
      socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary }));
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
  wss.on('connection', (socket, req) => {
    upstream.connections += 1;
    upstream.captures.push({
      headers: req.headers,
      servername:
        typeof (req.socket as TLSSocket).servername === 'string'
          ? ((req.socket as TLSSocket).servername as string)
          : undefined,
      protocol: socket.protocol,
      url: req.url ?? '',
    });
    upstream.onConnection(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  upstream.port = typeof address === 'object' && address !== null ? address.port : 0;
  return upstream;
}

/** A plain https upstream that answers 200 to the upgrade request. */
async function startRejectingUpstream(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createHttpsServer({ cert: LEAF_CERT, key: LEAF_KEY }, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('not a websocket');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  return {
    port: typeof address === 'object' && address !== null ? address.port : 0,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

const wsUpstreams: WsUpstream[] = [];
const plainUpstreams: Array<{ close: () => Promise<void> }> = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(wsUpstreams.splice(0).map((upstream) => upstream.close()));
  await Promise.all(plainUpstreams.splice(0).map((upstream) => upstream.close()));
});

function makeConfig(gatewayPort: number, overrides: Partial<BackendConfig> = {}): BackendConfig {
  const overrideProxy2 = (overrides as { appProxy?: Record<string, unknown> })?.appProxy;
  const computedAppProxy = {
    ...APP_PROXY_DEFAULTS,
    ...overrideProxy2,
    enabled: !(
      overrideProxy2 !== undefined &&
      'enabled' in overrideProxy2 &&
      (overrideProxy2 as { enabled: boolean }).enabled === false
    ),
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
    appProxy: computedAppProxy,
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

interface UpgradeApp {
  app: FastifyInstance;
  port: number;
  store: ReturnType<typeof createMemoryAgentStore>;
  listServices: ReturnType<typeof vi.fn>;
}

async function makeUpgradeApp(opts: {
  upstreamPort: number;
  endpoints?: ServiceEndpointView[];
  row?: { exposedPort: number | null; serviceName: string | null } | null;
  configOverrides?: Partial<BackendConfig>;
  statusMap?: Map<string, SandboxSummary>;
  statusMapThrows?: boolean;
  /** Seed agent A owned by this sub (no shares) — an owner-admin probe. */
  ownerSub?: string;
  authConfig?: Partial<AuthConfig>;
}): Promise<UpgradeApp> {
  const store = createMemoryAgentStore();
  const { agentA } =
    opts.ownerSub === undefined
      ? await seedAgentFixture(store)
      : {
          agentA: await store.createAgent({
            id: AGENT_ID,
            name: 'agent-a',
            description: '',
            ownerSub: opts.ownerSub,
            harness: 'ccbox',
            storageMode: 'private',
            volumeName: `agent-${AGENT_ID}`,
            sharedVolumeName: null,
          }),
        };
  const harnessStore = createMemoryHarnessStore();
  if (opts.row !== null) {
    await harnessStore.updateHarness('ccbox', {
      exposedPort: 3000,
      serviceName: SERVICE,
      ...opts.row,
    });
  }
  const statusMap = opts.statusMap ?? agentStatusMap([{ agent: agentA, phase: 'ready' }]);
  const endpoints = opts.endpoints ?? [endpoint()];
  const listServices = vi.fn(async () => endpoints);
  const appExposure = createAppExposure({
    gateway: { listServices, exposeService: vi.fn() },
    getHarness: (harness) => harnessStore.getHarness(harness),
    warn: () => {},
    cacheMs: 60_000,
  });
  const config = makeConfig(opts.upstreamPort, opts.configOverrides);
  const auth = await testAuthDeps(opts.authConfig ? { config: opts.authConfig } : undefined);
  const app = await createApp({
    term: { gateway: {} as GatewayClient, config },
    agents: {
      store,
      volumes: createFakeAgentVolumes(),
      limits: NO_AGENT_LIMIT,
      runtime: createFakeAgentRuntime({
        statusMap,
        ...(opts.statusMapThrows === true ? { statusMapThrows: true } : {}),
      }),
      harnessStore,
      appExposure,
    },
    auth,
  });
  apps.push(app);
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, port: Number(address.split(':').pop()), store, listServices };
}

function cookieFor(app: FastifyInstance, user: SessionClaims): string {
  return sessionHeaders(app, user).cookie;
}

/** Opens a browser-style ws client; resolves on 101. */
function connect(
  port: number,
  opts: { cookie?: string; origin?: string | null; path?: string; protocols?: string[] },
): Promise<WebSocket> {
  const headers: Record<string, string> = {};
  if (opts.cookie !== undefined) headers.cookie = opts.cookie;
  if (opts.origin !== null) headers.origin = opts.origin ?? TEST_PUBLIC_URL;
  const ws = new WebSocket(`ws://127.0.0.1:${port}${opts.path ?? WS_PATH}`, opts.protocols ?? [], {
    headers,
  });
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function parseRaw(text: string): { statusLine: string; body: string } {
  const headEnd = text.indexOf('\r\n\r\n');
  const head = headEnd === -1 ? text : text.slice(0, headEnd);
  const body = headEnd === -1 ? '' : text.slice(headEnd + 4);
  const lineEnd = head.indexOf('\r\n');
  return { statusLine: lineEnd === -1 ? head : head.slice(0, lineEnd), body };
}

/** The raw upgrade request bytes; `handshake: null` fields drop the header. */
function upgradeRequest(
  opts: {
    path?: string;
    cookie?: string;
    origin?: string | null;
    method?: string;
    extraHeaders?: string;
    handshake?: { key?: string | null; version?: string | null };
  } = {},
): string {
  const lines = [
    `${opts.method ?? 'GET'} ${opts.path ?? WS_PATH} HTTP/1.1`,
    'Host: console.test',
    'Connection: Upgrade',
    'Upgrade: websocket',
  ];
  const version = opts.handshake?.version === undefined ? '13' : opts.handshake.version;
  if (version !== null) lines.push(`Sec-WebSocket-Version: ${version}`);
  const key = opts.handshake?.key === undefined ? 'dGhlIHNhbXBsZSBub25jZQ==' : opts.handshake.key;
  if (key !== null) lines.push(`Sec-WebSocket-Key: ${key}`);
  if (opts.origin !== null) lines.push(`Origin: ${opts.origin ?? TEST_PUBLIC_URL}`);
  if (opts.cookie !== undefined) lines.push(`Cookie: ${opts.cookie}`);
  if (opts.extraHeaders !== undefined) lines.push(opts.extraHeaders);
  return `${lines.join('\r\n')}\r\n\r\n`;
}

/** A raw upgrade request (no ws client involvement); resolves with the
 *  bytes written before the server closed the connection. */
function rawUpgrade(
  port: number,
  opts: Parameters<typeof upgradeRequest>[0] = {},
): Promise<string> {
  const payload = upgradeRequest(opts);
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const socket = net.createConnection({ port, host: '127.0.0.1' }, () => socket.write(payload));
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('error', () => {});
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

/** A raw upgrade the test controls (for abort/burst cases). */
function openRawUpgrade(
  port: number,
  opts: Parameters<typeof upgradeRequest>[0] = {},
): { text: () => string; destroy: () => void } {
  const chunks: Buffer[] = [];
  const socket = net.createConnection({ port, host: '127.0.0.1' }, () =>
    socket.write(upgradeRequest(opts)),
  );
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  socket.on('error', () => {});
  return {
    text: () => Buffer.concat(chunks).toString('utf8'),
    destroy: () => socket.destroy(),
  };
}

function waitForFrame(ws: WebSocket): Promise<{ data: Buffer; isBinary: boolean }> {
  return new Promise((resolve) => {
    ws.once('message', (data: Buffer, isBinary: boolean) => resolve({ data, isBinary }));
  });
}

/** The relay's view of a `ws` socket, driven by `emit`: enough surface for
 *  `relayFrames` (send/ping/pong/close/terminate + the two ws fields). */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: Array<{ data: unknown; binary: boolean | undefined }> = [];

  send(data: unknown, options?: { binary?: boolean }): void {
    this.sent.push({ data, binary: options?.binary });
  }

  ping(): void {}
  pong(): void {}
  close(): void {}
  terminate(): void {}
}

function waitForClose(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    ws.once('close', (code: number) => resolve(code));
  });
}

describe('#113 app upgrade — authentication', () => {
  it('no cookie is a raw 401 unauthenticated before any upstream dial', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    expect(app).toBeDefined();
    const response = parseRaw(await rawUpgrade(port, {}));
    expect(response.statusLine).toBe('HTTP/1.1 401 Unauthorized');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'unauthenticated' } });
    expect(upstream.connections).toBe(0);
  });

  it('a tampered JWT is a raw 401', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const response = parseRaw(await rawUpgrade(port, { cookie: 'aj_session=not.a.jwt' }));
    expect(response.statusLine).toBe('HTTP/1.1 401 Unauthorized');
  });

  it('a cookie without a groups array is a raw 401 before any upstream dial (#632)', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const token = app.jwt.sign({
      sub: OWNER.sub,
      username: OWNER.username,
    } as unknown as SessionClaims);
    const response = parseRaw(await rawUpgrade(port, { cookie: `aj_session=${token}` }));
    expect(response.statusLine).toBe('HTTP/1.1 401 Unauthorized');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'unauthenticated' } });
    expect(upstream.connections).toBe(0);
  });

  it('a stranger is a raw 404 agent_not_found', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const response = parseRaw(await rawUpgrade(port, { cookie: cookieFor(app, STRANGER) }));
    expect(response.statusLine).toBe('HTTP/1.1 404 Not Found');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'agent_not_found' } });
    expect(upstream.connections).toBe(0);
  });

  it('an owner outside the allowed groups is a raw 403 group_required before any upstream dial (#627)', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({
      upstreamPort: upstream.port,
      authConfig: { allowedGroups: ['/team-a'] },
    });
    const response = parseRaw(await rawUpgrade(port, { cookie: cookieFor(app, OWNER) }));
    expect(response.statusLine).toBe('HTTP/1.1 403 Forbidden');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'group_required' } });
    expect(upstream.connections).toBe(0);
  });

  it('a non-owner admin is refused with a raw 403 before any upstream dial (#581)', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const response = parseRaw(await rawUpgrade(port, { cookie: cookieFor(app, TEST_ADMIN) }));
    expect(response.statusLine).toBe('HTTP/1.1 403 Forbidden');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'admin_metadata_only' } });
    expect(upstream.connections).toBe(0);
  });

  it.each([
    ['owner', OWNER],
    ['shared user', SHARED_USER],
    ['shared group member', GROUP_MEMBER],
  ] as const)('a %s upgrades to 101 and round-trips a frame', async (_label, user) => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const ws = await connect(port, { cookie: cookieFor(app, user) });
    const echo = waitForFrame(ws);
    ws.send('hello');
    expect((await echo).data.toString('utf8')).toBe('hello');
    ws.close();
  });
});

describe('#113 app upgrade — Origin rule', () => {
  it('a mismatching Origin is a raw 403', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const response = parseRaw(
      await rawUpgrade(port, { cookie: cookieFor(app, OWNER), origin: 'https://evil.test' }),
    );
    expect(response.statusLine).toBe('HTTP/1.1 403 Forbidden');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'origin_mismatch' } });
    expect(upstream.connections).toBe(0);
  });

  it('an absent Origin is allowed (non-browser clients)', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const ws = await connect(port, { cookie: cookieFor(app, OWNER), origin: null });
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });
});

describe('#113 app upgrade — exposure decision map', () => {
  it('a stopped agent is a raw 409 agent_not_running with no dial', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const store = createMemoryAgentStore();
    const { agentA } = await seedAgentFixture(store);
    const { app, port } = await makeUpgradeApp({
      upstreamPort: upstream.port,
      statusMap: agentStatusMap([{ agent: agentA, phase: 'stopped' }]),
    });
    const response = parseRaw(await rawUpgrade(port, { cookie: cookieFor(app, OWNER) }));
    expect(response.statusLine).toBe('HTTP/1.1 409 Conflict');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'agent_not_running' } });
    expect(upstream.connections).toBe(0);
  });

  it('a harness without the exposure pair is a raw 404 app_not_found', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({
      upstreamPort: upstream.port,
      row: { exposedPort: null, serviceName: null },
    });
    const response = parseRaw(await rawUpgrade(port, { cookie: cookieFor(app, OWNER) }));
    expect(response.statusLine).toBe('HTTP/1.1 404 Not Found');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'app_not_found' } });
  });

  it('an absent endpoint is a raw 503 app_unavailable', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({
      upstreamPort: upstream.port,
      endpoints: [],
    });
    const response = parseRaw(await rawUpgrade(port, { cookie: cookieFor(app, OWNER) }));
    expect(response.statusLine).toBe('HTTP/1.1 503 Service Unavailable');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'app_unavailable' } });
    expect(upstream.connections).toBe(0);
  });

  it('a cold status-sweep rejection is the same raw 503 app_unavailable', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({
      upstreamPort: upstream.port,
      statusMapThrows: true,
    });
    const response = parseRaw(await rawUpgrade(port, { cookie: cookieFor(app, OWNER) }));
    expect(response.statusLine).toBe('HTTP/1.1 503 Service Unavailable');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'app_unavailable' } });
    expect(upstream.connections).toBe(0);
  });
});

describe('#113 app upgrade — lookup bounds (M4)', () => {
  it('a held lookup answers a raw 503 agent_lookup_timeout and never upgrades', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port, store } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const lookupReached = deferred<void>();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(store, 'getAgentWithShares').mockImplementation(() => {
      lookupReached.resolve();
      return new Promise(() => {});
    });
    const closed = rawUpgrade(port, { cookie: cookieFor(app, OWNER) });
    // Advance only after the upgrade reached the lookup (real socket I/O
    // must have delivered the request first, exactly like the /term case).
    await lookupReached.promise;
    await vi.advanceTimersByTimeAsync(AGENT_LOOKUP_TIMEOUT_MS);
    const response = parseRaw(await closed);
    expect(response.statusLine).toBe('HTTP/1.1 503 Service Unavailable');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'agent_lookup_timeout' } });
    expect(upstream.connections).toBe(0);
  });

  it('a rejecting lookup answers a raw 500 internal and the process stays alive', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port, store } = await makeUpgradeApp({ upstreamPort: upstream.port });
    vi.spyOn(store, 'getAgentWithShares').mockRejectedValue(new Error('db down'));
    const response = parseRaw(await rawUpgrade(port, { cookie: cookieFor(app, OWNER) }));
    expect(response.statusLine).toBe('HTTP/1.1 500 Internal Server Error');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'internal' } });
    // The listener survives: the next upgrade is answered (401 here).
    const next = parseRaw(await rawUpgrade(port, {}));
    expect(next.statusLine).toBe('HTTP/1.1 401 Unauthorized');
  });
});

describe('#113 app upgrade — handshake and relay', () => {
  it('echoes only the upstream-chosen subprotocol and forwards Host/SNI/cookie', async () => {
    const upstream = await startWsUpstream({
      handleProtocols: (protocols) => (protocols.has('y') ? 'y' : false),
    });
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const cookie = `${cookieFor(app, OWNER)}; aj_oauth_state=state; app=1`;
    const ws = await connect(port, { cookie, protocols: ['x', 'y'] });
    expect(ws.protocol).toBe('y');
    expect(upstream.captures).toHaveLength(1);
    expect(upstream.captures[0]?.headers.host).toBe('localhost');
    expect(upstream.captures[0]?.servername).toBe('localhost');
    expect(upstream.captures[0]?.headers.cookie).toBe('app=1');
    expect(upstream.captures[0]?.headers['x-forwarded-prefix']).toBe(`/apps/${AGENT_ID}`);
    ws.close();
  });

  it('relays text and binary frames verbatim', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const ws = await connect(port, { cookie: cookieFor(app, OWNER) });
    const textEcho = waitForFrame(ws);
    ws.send('text-frame');
    const text = await textEcho;
    expect(text.isBinary).toBe(false);
    expect(text.data.toString('utf8')).toBe('text-frame');
    const binaryEcho = waitForFrame(ws);
    ws.send(Buffer.from([0, 1, 2, 255]));
    const binary = await binaryEcho;
    expect(binary.isBinary).toBe(true);
    expect([...binary.data]).toEqual([0, 1, 2, 255]);
    ws.close();
  });

  it('an oversized frame closes 1009', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({
      upstreamPort: upstream.port,
      configOverrides: { appProxy: { ...APP_PROXY_DEFAULTS, wsMaxPayloadBytes: 128 } },
    });
    const ws = await connect(port, { cookie: cookieFor(app, OWNER) });
    const closed = waitForClose(ws);
    ws.send(Buffer.alloc(1024, 1));
    expect(await closed).toBe(1009);
  });

  it('forwards a normal close code upstream and an upstream close to the browser', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const upstreamClose = deferred<number>();
    upstream.onConnection = (socket) => {
      socket.on('close', (code) => upstreamClose.resolve(code));
      socket.on('message', () => socket.close(4002));
    };
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const ws = await connect(port, { cookie: cookieFor(app, OWNER) });
    const closed = waitForClose(ws);
    ws.send('close-me');
    expect(await closed).toBe(4002);
    ws.close();
  });

  it('safeCloseCode maps reserved codes to 1000 and preserves valid ones', () => {
    expect(safeCloseCode(1005)).toBe(1000);
    expect(safeCloseCode(1006)).toBe(1000);
    expect(safeCloseCode(1015)).toBe(1000);
    expect(safeCloseCode(999)).toBe(1000);
    expect(safeCloseCode(5000)).toBe(1000);
    expect(safeCloseCode(1000)).toBe(1000);
    expect(safeCloseCode(4001)).toBe(4001);
  });

  it('drops a data frame once its target is at the relay watermark, both directions', () => {
    const browser = new FakeSocket();
    const upstream = new FakeSocket();
    relayFrames(browser as unknown as WebSocket, upstream as unknown as WebSocket);
    browser.emit('message', Buffer.from('in'), false);
    expect(upstream.sent).toEqual([{ data: Buffer.from('in'), binary: false }]);
    // At the watermark the frame is dropped, never queued.
    upstream.bufferedAmount = RELAY_BACKPRESSURE_BYTES;
    browser.emit('message', Buffer.from('dropped'), true);
    expect(upstream.sent).toHaveLength(1);
    upstream.bufferedAmount = RELAY_BACKPRESSURE_BYTES - 1;
    browser.emit('message', Buffer.from('again'), false);
    expect(upstream.sent).toHaveLength(2);
    // Same gate in the other direction.
    browser.bufferedAmount = RELAY_BACKPRESSURE_BYTES;
    upstream.emit('message', Buffer.from('down'), false);
    expect(browser.sent).toHaveLength(0);
    browser.bufferedAmount = 0;
    upstream.emit('message', Buffer.from('down'), true);
    expect(browser.sent).toEqual([{ data: Buffer.from('down'), binary: true }]);
  });
});

describe('#113 app upgrade — path parsing (one parser, both legs)', () => {
  it('a percent-encoded id is decoded for the lookup, the raw remainder forwarded', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const ws = await connect(port, {
      cookie: cookieFor(app, OWNER),
      path: `/apps/%61${AGENT_ID.slice(1)}/ws%2Fsub?q=1`,
    });
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(upstream.captures[0]?.url).toBe('/ws%2Fsub?q=1');
    ws.close();
  });

  it('a percent-encoded prefix is recognised and the remainder sliced from the RAW path', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const ws = await connect(port, {
      cookie: cookieFor(app, OWNER),
      path: `/%61pps/${AGENT_ID}/ws%2Fsub?q=1`,
    });
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(upstream.captures[0]?.url).toBe('/ws%2Fsub?q=1');
    ws.close();
  });

  it('a malformed id answers the same 404 route_not_found as the HTTP leg, with no dial', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const response = parseRaw(
      await rawUpgrade(port, { cookie: cookieFor(app, OWNER), path: '/apps/not-a-uuid/ws' }),
    );
    expect(response.statusLine).toBe('HTTP/1.1 404 Not Found');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'route_not_found' } });
    expect(upstream.connections).toBe(0);
  });
});

describe('#113 app upgrade — client handshake (H1)', () => {
  it.each([
    ['a missing Sec-WebSocket-Key', { key: null }],
    ['an unsupported Sec-WebSocket-Version', { version: '12' }],
  ] as const)('%s is a raw 400 and never dials upstream', async (_label, handshake) => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const response = parseRaw(await rawUpgrade(port, { cookie: cookieFor(app, OWNER), handshake }));
    expect(response.statusLine).toBe('HTTP/1.1 400 Bad Request');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'bad_handshake' } });
    expect(upstream.connections).toBe(0);
  });
});

describe('#113 app upgrade — failed upstream handshakes', () => {
  it('a plain HTTP 200 answer is a raw 502 and the process stays alive', async () => {
    const upstream = await startRejectingUpstream();
    plainUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const response = parseRaw(await rawUpgrade(port, { cookie: cookieFor(app, OWNER) }));
    expect(response.statusLine).toBe('HTTP/1.1 502 Bad Gateway');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'app_unavailable' } });
    const next = parseRaw(await rawUpgrade(port, {}));
    expect(next.statusLine).toBe('HTTP/1.1 401 Unauthorized');
  });

  it('a synchronous constructor throw is a raw 502', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const response = parseRaw(
      await rawUpgrade(port, {
        cookie: cookieFor(app, OWNER),
        extraHeaders: 'Sec-WebSocket-Protocol: not a token',
      }),
    );
    expect(response.statusLine).toBe('HTTP/1.1 502 Bad Gateway');
  });
});

describe('#113 app upgrade — socket caps', () => {
  it('per-agent cap + 1 is a raw 503 app_limit_reached with no upstream dial', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({
      upstreamPort: upstream.port,
      configOverrides: { appProxy: { ...APP_PROXY_DEFAULTS, maxSocketsPerAgent: 1 } },
    });
    const first = await connect(port, { cookie: cookieFor(app, OWNER) });
    const response = parseRaw(await rawUpgrade(port, { cookie: cookieFor(app, SHARED_USER) }));
    expect(response.statusLine).toBe('HTTP/1.1 503 Service Unavailable');
    expect(JSON.parse(response.body)).toEqual({ error: { code: 'app_limit_reached' } });
    expect(upstream.connections).toBe(1);
    // The slot frees on close.
    first.close();
    await vi.waitFor(() => expect(first.readyState).toBe(WebSocket.CLOSED));
    const next = await connect(port, { cookie: cookieFor(app, SHARED_USER) });
    expect(next.readyState).toBe(WebSocket.OPEN);
    next.close();
  });

  it('an owner-admin keeps the per-user cap exemption (#581)', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({
      upstreamPort: upstream.port,
      ownerSub: TEST_ADMIN.sub,
      configOverrides: {
        appProxy: { ...APP_PROXY_DEFAULTS, maxSocketsPerUser: 1, maxSocketsPerAgent: 24 },
      },
    });
    const first = await connect(port, { cookie: cookieFor(app, TEST_ADMIN) });
    // The admin flag is exempt from the per-user bound; #581 refuses only the
    // NON-OWNER admin, so the owner path keeps the exemption.
    const second = await connect(port, { cookie: cookieFor(app, TEST_ADMIN) });
    expect(second.readyState).toBe(WebSocket.OPEN);
    first.close();
    second.close();
  });

  it('the per-user cap binds every admitted attach', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({
      upstreamPort: upstream.port,
      configOverrides: {
        appProxy: { ...APP_PROXY_DEFAULTS, maxSocketsPerUser: 1, maxSocketsPerAgent: 24 },
      },
    });
    const first = await connect(port, { cookie: cookieFor(app, OWNER) });
    const sameUser = parseRaw(await rawUpgrade(port, { cookie: cookieFor(app, OWNER) }));
    expect(sameUser.statusLine).toBe('HTTP/1.1 503 Service Unavailable');
    expect(JSON.parse(sameUser.body)).toEqual({ error: { code: 'app_limit_reached' } });
    first.close();
  });

  it('a concurrent burst cannot exceed the per-agent cap (slot reserved before the handshake)', async () => {
    // The upstream answers 200 (no 101), so every admitted upgrade ends as a
    // raw 502 — and the cap, checked synchronously, must admit exactly two.
    const upstream = await startRejectingUpstream();
    plainUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({
      upstreamPort: upstream.port,
      configOverrides: { appProxy: { ...APP_PROXY_DEFAULTS, maxSocketsPerAgent: 2 } },
    });
    const cookie = cookieFor(app, OWNER);
    // Four upgrades arrive together; none has opened its browser socket yet,
    // so only a synchronous reservation can keep the cap exact.
    const clients = Array.from({ length: 4 }, () => openRawUpgrade(port, { cookie }));
    await vi.waitFor(() => {
      const refused = clients.filter((client) => client.text().includes('app_limit_reached'));
      expect(refused).toHaveLength(2);
    });
    // The remaining two were admitted and failed the upstream handshake.
    await vi.waitFor(() => {
      const admitted = clients.filter((client) => client.text().includes('502 Bad Gateway'));
      expect(admitted).toHaveLength(2);
    });
    for (const client of clients) client.destroy();
  });
});

describe('#113 app upgrade — revocation (M5, #150 parity)', () => {
  it('a share replacement closes the proxied socket 4403', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { app, port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const ws = await connect(port, { cookie: cookieFor(app, SHARED_USER) });
    const closed = waitForClose(ws);
    const response = await app.inject({
      method: 'PUT',
      url: `/api/agents/${AGENT_ID}/shares`,
      headers: { ...sessionHeaders(app, OWNER), origin: TEST_PUBLIC_URL },
      payload: { shares: [] },
    });
    expect(response.statusCode).toBe(200);
    expect(await closed).toBe(TERM_CLOSE_REVOKED);
  });
});

describe('#113 app upgrade — dispatcher regressions', () => {
  it('/term/x without a ticket still answers 401 and /other is destroyed', async () => {
    const upstream = await startWsUpstream();
    wsUpstreams.push(upstream);
    const { port } = await makeUpgradeApp({ upstreamPort: upstream.port });
    const term = parseRaw(await rawUpgrade(port, { path: `/term/${AGENT_ID}` }));
    expect(term.statusLine).toBe('HTTP/1.1 401 Unauthorized');
    expect(parseRaw(await rawUpgrade(port, { path: '/other' }))).toEqual({
      statusLine: '',
      body: '',
    });
  });
});
