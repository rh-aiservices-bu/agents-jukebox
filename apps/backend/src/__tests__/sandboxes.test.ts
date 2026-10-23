import { SdkError } from '@nvidia/openshell-sdk';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

import { createApp } from '../app.js';
import { type BackendConfig, DEFAULT_PROVIDERS } from '../config.js';
import { deterministicStopRequestId, type GatewayClient, type LogLine } from '../gateway/client.js';
import { TEST_ADMIN, testAuthDeps, withSession } from './helpers/auth.js';

// The lifecycle panel proxies are tested over `fastify.inject` with a fake
// GatewayClient — the route's contract is its status/shape mapping; the
// facade's SDK wiring is #25's surface (same discipline as clone.test.ts).

interface SandboxFakes {
  listSandboxes: Mock;
  getSandbox: Mock;
  getSandboxLogs: Mock;
  startSandbox: Mock;
  stopSandbox: Mock;
  deleteSandbox: Mock;
}

function makeFakes(): SandboxFakes {
  return {
    listSandboxes: vi.fn(),
    getSandbox: vi.fn(),
    getSandboxLogs: vi.fn(),
    startSandbox: vi.fn(),
    stopSandbox: vi.fn(),
    deleteSandbox: vi.fn(),
  };
}

function makeConfig(): BackendConfig {
  return {
    gateway: 'https://127.0.0.1:18080',
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
    workspace: 'default',
    cloneTemplate: 'repos-clone',
    gitProviderName: 'git-provider',
    reposRoot: '/sandbox/repos',
    harnessCatalog: {
      ccbox: {
        image:
          'quay.io/guimou/ccbox:2.1.303-1@sha256:ece8da7e84dac5c2a91941633ae2c78de56d2a03a5f86c6602b054c56fa51b34',
        cpu: '2',
        memory: '4Gi',
      },
      ocbox: {
        image:
          'quay.io/guimou/ocbox:1.19.3-1@sha256:da104761057380af557dd4c36b8bac52045b07486e8adf012d1cfe1a01583e95',
        cpu: '2',
        memory: '4Gi',
      },
      qcbox: {
        image:
          'quay.io/guimou/qcbox:0.25.3-1@sha256:fd20e896b2b4e2904bc190825670b68cbfff58652f4a6f0611956fe191762319',
        cpu: '2',
        memory: '4Gi',
      },
      cxbox: {
        image:
          'quay.io/guimou/cxbox:0.163.0-1@sha256:ccb605df68cc76f0edfb6fe2e28ff33e81f7083ba32aab9e824eabb4c7c3101b',
        cpu: '2',
        memory: '4Gi',
      },
      ompbox: {
        image:
          'quay.io/guimou/ompbox:18.12.2-1@sha256:d7b245c93a57ae67a9415e83f47a4a99c5be991e999387fc22d8f327a7692f60',
        cpu: '2',
        memory: '4Gi',
      },
    },
    providers: { ...DEFAULT_PROVIDERS },
    sharedEnvConfigMap: 'agents-jukebox-shared-env',
    reposPvcClaim: 'repos-pvc',
    port: 3000,
    termMaxFrameBytes: 65536,
    termStdinWatermarkBytes: 4194304,
    termIdleCloseMs: 55000,
    cloneSweepIntervalMs: 60_000,
    cloneOrphanAgeMs: 600_000,
  };
}

const SANDBOX = 'ccbox-repo-a';

const SUMMARY = {
  id: 'sb-1',
  name: SANDBOX,
  workspace: 'default',
  phase: 'provisioning' as const,
  labels: { 'agents-jukebox.io/launch': SANDBOX },
  serviceUrls: {},
  restartCount: 0,
  resourceVersion: '1',
};

const DETAIL = {
  ...SUMMARY,
  phase: 'ready' as const,
  mainProcessStartedAtMs: 1,
};

const LOG_LINES: LogLine[] = [
  {
    eventTime: '2026-10-13T00:00:00.000Z',
    level: 'INFO',
    target: 'gw',
    message: 'ok',
    source: 'gateway',
    fields: {},
  },
];

const NOT_FOUND_BODY = { error: { code: 'sandbox_not_found', message: 'sandbox not found' } };

const apps: FastifyInstance[] = [];

async function makeApp(fakes: SandboxFakes) {
  const gateway: GatewayClient = {
    createClone: vi.fn(),
    createAgentSandbox: vi.fn(),
    getStatus: vi.fn(),
    deleteAndWait: vi.fn(),
    listPlatformProfiles: vi.fn(),
    importPlatformProfiles: vi.fn(),
    updatePlatformProfile: vi.fn(),
    execInteractive: vi.fn(),
    execStream: vi.fn(),
    listSandboxes: fakes.listSandboxes,
    getSandbox: fakes.getSandbox,
    getSandboxLogs: fakes.getSandboxLogs,
    stopSandbox: fakes.stopSandbox,
    startSandbox: fakes.startSandbox,
    deleteSandbox: fakes.deleteSandbox,
    listCloneSweepCandidates: vi.fn(),
  };
  const app = await createApp({
    sandboxes: { gateway, config: makeConfig() },
    auth: await testAuthDeps(),
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.restoreAllMocks();
});

describe('GET /api/sandboxes', () => {
  it('returns 200 and the bare summary array', async () => {
    const fakes = makeFakes();
    fakes.listSandboxes.mockResolvedValue([SUMMARY]);
    const app = await makeApp(fakes);
    const res = await withSession(app, TEST_ADMIN)({ method: 'GET', url: '/api/sandboxes' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([SUMMARY]);
  });

  it('maps a facade SdkError to 502 {error:{code,message}}', async () => {
    const fakes = makeFakes();
    fakes.listSandboxes.mockRejectedValue(new SdkError('rpc', 'boom'));
    const app = await makeApp(fakes);
    const res = await withSession(app, TEST_ADMIN)({ method: 'GET', url: '/api/sandboxes' });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: { code: 'rpc', message: '[rpc] boom' } });
  });

  it('maps a non-SDK throw to a fixed 500 without leaking the exception text', async () => {
    const fakes = makeFakes();
    fakes.listSandboxes.mockRejectedValue(new Error('gateway URL https://secret.internal leaked'));
    const app = await makeApp(fakes);
    const res = await withSession(app, TEST_ADMIN)({ method: 'GET', url: '/api/sandboxes' });
    expect(res.statusCode).toBe(500);
    const body = res.json();
    expect(body.error.code).toBe('internal');
    expect(JSON.stringify(res.body)).not.toContain('secret.internal');
  });
});

describe('GET /api/sandboxes/:name', () => {
  it('returns 200 and the full detail', async () => {
    const fakes = makeFakes();
    fakes.getSandbox.mockResolvedValue(DETAIL);
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'GET', url: `/api/sandboxes/${SANDBOX}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(DETAIL);
  });

  it('maps not_found to 404 {error:{code:sandbox_not_found}}', async () => {
    const fakes = makeFakes();
    fakes.getSandbox.mockRejectedValue(new SdkError('not_found', 'gone'));
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'GET', url: `/api/sandboxes/${SANDBOX}` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual(NOT_FOUND_BODY);
  });

  it('rejects an invalid name with 400 before any gateway call', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes);
    const res = await withSession(app, TEST_ADMIN)({ method: 'GET', url: '/api/sandboxes/-bad' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_name');
    expect(fakes.getSandbox).not.toHaveBeenCalled();
  });
});

describe('GET /api/sandboxes/:name/logs', () => {
  it('returns 200 {lines, bufferTotal}', async () => {
    const fakes = makeFakes();
    fakes.getSandboxLogs.mockResolvedValue({ lines: LOG_LINES, bufferTotal: 42 });
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'GET', url: `/api/sandboxes/${SANDBOX}/logs` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ lines: LOG_LINES, bufferTotal: 42 });
  });

  it('rejects a non-integer lines param with 400', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({
      method: 'GET',
      url: `/api/sandboxes/${SANDBOX}/logs?lines=abc`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_lines');
    expect(fakes.getSandboxLogs).not.toHaveBeenCalled();
  });

  it('passes no lines value when the param is omitted', async () => {
    const fakes = makeFakes();
    fakes.getSandboxLogs.mockResolvedValue({ lines: [], bufferTotal: 0 });
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'GET', url: `/api/sandboxes/${SANDBOX}/logs` });
    expect(res.statusCode).toBe(200);
    expect(fakes.getSandboxLogs).toHaveBeenCalledWith(SANDBOX, undefined);
  });
});

describe('DELETE /api/sandboxes/:name', () => {
  it('returns 204 on success', async () => {
    const fakes = makeFakes();
    fakes.deleteSandbox.mockResolvedValue(undefined);
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'DELETE', url: `/api/sandboxes/${SANDBOX}` });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
  });

  it('maps not_found to an idempotent 204', async () => {
    const fakes = makeFakes();
    fakes.deleteSandbox.mockRejectedValue(new SdkError('not_found', 'gone'));
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'DELETE', url: `/api/sandboxes/${SANDBOX}` });
    expect(res.statusCode).toBe(204);
  });

  it('maps another SDK code to 502', async () => {
    const fakes = makeFakes();
    fakes.deleteSandbox.mockRejectedValue(new SdkError('rpc', 'boom'));
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'DELETE', url: `/api/sandboxes/${SANDBOX}` });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: { code: 'rpc', message: '[rpc] boom' } });
  });

  it('maps a non-SDK throw to a generic 500', async () => {
    const fakes = makeFakes();
    fakes.deleteSandbox.mockRejectedValue(new Error('gateway URL https://secret.internal leaked'));
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'DELETE', url: `/api/sandboxes/${SANDBOX}` });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('internal');
    expect(JSON.stringify(res.body)).not.toContain('secret.internal');
  });
});

describe('POST /api/sandboxes/:name/stop', () => {
  it('returns 202 on success', async () => {
    const fakes = makeFakes();
    fakes.stopSandbox.mockResolvedValue(undefined);
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'POST', url: `/api/sandboxes/${SANDBOX}/stop` });
    expect(res.statusCode).toBe(202);
    expect(fakes.stopSandbox).toHaveBeenCalledWith(SANDBOX);
  });

  it('derives a deterministic at-most-once requestId (UUIDv5 over workspace+name)', async () => {
    // The fake replaces the facade, so the requestId is the facade's to
    // inject (deterministicStopRequestId) — the route's contract is the
    // 202 + the facade helper's determinism/shape, asserted here.
    const fakes = makeFakes();
    fakes.stopSandbox.mockResolvedValue(undefined);
    const app = await makeApp(fakes);
    const first = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'POST', url: `/api/sandboxes/${SANDBOX}/stop` });
    const second = await withSession(
      app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: `/api/sandboxes/${SANDBOX}/stop`,
    });
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    expect(fakes.stopSandbox).toHaveBeenCalledTimes(2);
    const id = deterministicStopRequestId('default', SANDBOX);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('maps not_found to 404', async () => {
    const fakes = makeFakes();
    fakes.stopSandbox.mockRejectedValue(new SdkError('not_found', 'gone'));
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'POST', url: `/api/sandboxes/${SANDBOX}/stop` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual(NOT_FOUND_BODY);
  });
});

describe('POST /api/sandboxes/:name/start', () => {
  it('returns 202 on success', async () => {
    const fakes = makeFakes();
    fakes.startSandbox.mockResolvedValue(undefined);
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'POST', url: `/api/sandboxes/${SANDBOX}/start` });
    expect(res.statusCode).toBe(202);
    expect(fakes.startSandbox).toHaveBeenCalledWith(SANDBOX);
  });

  it('maps not_found to 404', async () => {
    const fakes = makeFakes();
    fakes.startSandbox.mockRejectedValue(new SdkError('not_found', 'gone'));
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'POST', url: `/api/sandboxes/${SANDBOX}/start` });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual(NOT_FOUND_BODY);
  });

  it('rejects an invalid name with 400', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'POST', url: '/api/sandboxes/BAD_NAME/start' });
    expect(res.statusCode).toBe(400);
    expect(fakes.startSandbox).not.toHaveBeenCalled();
  });
});

describe('authentication', () => {
  it('GET /api/sandboxes 401s anonymously', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes);
    const res = await app.inject({ method: 'GET', url: '/api/sandboxes' });
    expect(res.statusCode).toBe(401);
    expect(fakes.listSandboxes).not.toHaveBeenCalled();
  });

  // D9: every /api/sandboxes* route is admin-only — a non-admin session
  // 403s (the legacy launch routes these replace had no per-sandbox
  // ownership check, F5).
  it('GET /api/sandboxes 403s a non-admin session', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes);
    const res = await withSession(app)({ method: 'GET', url: '/api/sandboxes' });
    expect(res.statusCode).toBe(403);
    expect(fakes.listSandboxes).not.toHaveBeenCalled();
  });

  // #80 round-1 fix (sb-r1 L1): D9 says every /api/sandboxes* route is
  // admin-only, but only the list route above had a non-admin regression
  // case — the other five were gated correctly (verified below) with no
  // test to catch a future regression.
  it('GET /api/sandboxes/:name 403s a non-admin session', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes);
    const res = await withSession(app)({ method: 'GET', url: `/api/sandboxes/${SANDBOX}` });
    expect(res.statusCode).toBe(403);
    expect(fakes.getSandbox).not.toHaveBeenCalled();
  });

  it('GET /api/sandboxes/:name/logs 403s a non-admin session', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes);
    const res = await withSession(app)({ method: 'GET', url: `/api/sandboxes/${SANDBOX}/logs` });
    expect(res.statusCode).toBe(403);
    expect(fakes.getSandboxLogs).not.toHaveBeenCalled();
  });

  it('DELETE /api/sandboxes/:name 403s a non-admin session', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes);
    const res = await withSession(app)({ method: 'DELETE', url: `/api/sandboxes/${SANDBOX}` });
    expect(res.statusCode).toBe(403);
    expect(fakes.deleteSandbox).not.toHaveBeenCalled();
  });

  it('POST /api/sandboxes/:name/stop 403s a non-admin session', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes);
    const res = await withSession(app)({ method: 'POST', url: `/api/sandboxes/${SANDBOX}/stop` });
    expect(res.statusCode).toBe(403);
    expect(fakes.stopSandbox).not.toHaveBeenCalled();
  });

  it('POST /api/sandboxes/:name/start 403s a non-admin session', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes);
    const res = await withSession(app)({ method: 'POST', url: `/api/sandboxes/${SANDBOX}/start` });
    expect(res.statusCode).toBe(403);
    expect(fakes.startSandbox).not.toHaveBeenCalled();
  });
});

// #80 (D9): the legacy per-workspace launch routes are gone — agents are
// created through POST /api/agents (D7, an inline create spec) instead.
describe('removed legacy launch routes', () => {
  it('POST /api/sandboxes/launch -> 404', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'POST', url: '/api/sandboxes/launch' });
    expect(res.statusCode).toBe(404);
  });

  it('GET /api/sandboxes/:name/status -> 404', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes);
    const res = await withSession(
      app,
      TEST_ADMIN,
    )({ method: 'GET', url: `/api/sandboxes/${SANDBOX}/status` });
    expect(res.statusCode).toBe(404);
  });
});

describe('deterministicStopRequestId', () => {
  it('is deterministic for the same inputs', () => {
    const a = deterministicStopRequestId('default', SANDBOX);
    const b = deterministicStopRequestId('default', SANDBOX);
    expect(a).toBe(b);
  });

  it('differs across names and workspaces', () => {
    expect(deterministicStopRequestId('default', SANDBOX)).not.toBe(
      deterministicStopRequestId('default', 'ccbox-repo-b'),
    );
    expect(deterministicStopRequestId('default', SANDBOX)).not.toBe(
      deterministicStopRequestId('other', SANDBOX),
    );
  });
});
