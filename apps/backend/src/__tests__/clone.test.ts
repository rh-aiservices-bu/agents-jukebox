import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SdkError, type SdkErrorCode } from '@nvidia/openshell-sdk';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../app.js';
import type { BackendConfig } from '../config.js';
import type { GatewayClient } from '../gateway/client.js';
import { composeCloneCreateRequest, deterministicCloneRequestId } from '../repos/clone.js';

const URL_A = 'https://example.com/team/repo-a.git';
const URL_B = 'https://example.com/team/repo-b.git';

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })));
  tempRoots.length = 0;
  vi.restoreAllMocks();
});

interface GatewayFakes {
  createClone: ReturnType<typeof vi.fn>;
  getStatus: ReturnType<typeof vi.fn>;
  deleteAndWait: ReturnType<typeof vi.fn>;
}

function makeFakes(): GatewayFakes {
  return { createClone: vi.fn(), getStatus: vi.fn(), deleteAndWait: vi.fn() };
}

function makeConfig(reposTreeDir: string): BackendConfig {
  return {
    gateway: 'https://127.0.0.1:18080',
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
    workspace: 'default',
    cloneTemplate: 'repos-clone',
    gitProviderName: 'git-provider',
    reposTreeDir,
    port: 3000,
  };
}

async function makeApp(fakes: GatewayFakes, reposTreeDir: string) {
  const gateway: GatewayClient = {
    createClone: fakes.createClone,
    getStatus: fakes.getStatus,
    deleteAndWait: fakes.deleteAndWait,
  };
  return createApp({ clone: { gateway, config: makeConfig(reposTreeDir) } });
}

async function emptyTree(): Promise<string> {
  return makeTempDir('clone-tree-');
}

describe('composeCloneCreateRequest', () => {
  it('builds the exact field-for-field create request', () => {
    const req = composeCloneCreateRequest(
      URL_A,
      'myrepo',
      'request-1',
      'repos-clone',
      'git-provider',
      'default',
    );

    expect(req).toEqual({
      name: 'clone-myrepo',
      labels: { 'agents-jukebox.io/clone': 'myrepo' },
      spec: {
        providers: ['git-provider'],
        command: ['git', 'clone', '--', URL_A, '/sandbox/repos/myrepo'],
        tty: false,
      },
      workloadTemplate: 'repos-clone',
      workspaceScope: { selection: { case: 'workspace', value: 'default' } },
      requestId: 'request-1',
    });
  });
});

describe('deterministicCloneRequestId', () => {
  it('is deterministic for the same inputs and UUIDv5-shaped', () => {
    const a = deterministicCloneRequestId('default', 'myrepo', URL_A);
    const b = deterministicCloneRequestId('default', 'myrepo', URL_A);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('differs when the url differs', () => {
    const a = deterministicCloneRequestId('default', 'myrepo', URL_A);
    const b = deterministicCloneRequestId('default', 'myrepo', URL_B);
    expect(b).not.toBe(a);
  });
});

describe('POST /api/repos/clone', () => {
  it('returns 202 and stores the clone in the registry', async () => {
    const fakes = makeFakes();
    fakes.createClone.mockResolvedValue({ sandboxId: 'sb-1' });
    const app = await makeApp(fakes, await emptyTree());

    const res = await app.inject({
      method: 'POST',
      url: '/api/repos/clone',
      payload: { url: URL_A, name: 'myrepo' },
    });

    expect(res.statusCode).toBe(202);
    expect(await res.json()).toEqual({ name: 'myrepo', url: URL_A, sandboxName: 'clone-myrepo' });

    const expectedRequestId = deterministicCloneRequestId('default', 'myrepo', URL_A);
    expect(fakes.createClone).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'clone-myrepo',
        requestId: expectedRequestId,
        spec: expect.objectContaining({
          providers: ['git-provider'],
          command: ['git', 'clone', '--', URL_A, '/sandbox/repos/myrepo'],
        }),
        workloadTemplate: 'repos-clone',
        workspaceScope: { selection: { case: 'workspace', value: 'default' } },
      }),
    );

    // Registry entry verified via a subsequent status call (404 would mean
    // it was never stored).
    fakes.getStatus.mockResolvedValue({ phase: 'provisioning' });
    const status = await app.inject({ method: 'GET', url: '/api/repos/clone/myrepo/status' });
    expect(status.statusCode).toBe(200);
    expect(await status.json()).toEqual({ name: 'myrepo', phase: 'provisioning' });
  });

  it('returns 400 for unparseable and wrong-protocol urls', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes, await emptyTree());
    const bad = await app.inject({
      method: 'POST',
      url: '/api/repos/clone',
      payload: { url: 'not a url', name: 'myrepo' },
    });
    expect(bad.statusCode).toBe(400);
    expect((await bad.json()).error.code).toBe('invalid_url');

    const ssh = await app.inject({
      method: 'POST',
      url: '/api/repos/clone',
      payload: { url: 'ssh://git@host/repo.git', name: 'myrepo' },
    });
    expect(ssh.statusCode).toBe(400);
    expect((await ssh.json()).error.code).toBe('invalid_url');

    expect(fakes.createClone).not.toHaveBeenCalled();
  });

  it('returns 400 for invalid names', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes, await emptyTree());

    const cases = ['MyRepo', 'a'.repeat(64), '-myrepo'];
    for (const name of cases) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/repos/clone',
        payload: { url: URL_A, name },
      });
      expect(res.statusCode).toBe(400);
      expect((await res.json()).error.code).toBe('invalid_name');
    }
    expect(fakes.createClone).not.toHaveBeenCalled();
  });

  it('returns 409 clone_target_exists when the tree entry already exists', async () => {
    const tree = await emptyTree();
    await mkdir(join(tree, 'myrepo'));
    const fakes = makeFakes();
    const app = await makeApp(fakes, tree);

    const res = await app.inject({
      method: 'POST',
      url: '/api/repos/clone',
      payload: { url: URL_A, name: 'myrepo' },
    });

    expect(res.statusCode).toBe(409);
    expect((await res.json()).error.code).toBe('clone_target_exists');
    expect(fakes.createClone).not.toHaveBeenCalled();
  });

  it('returns 409 clone_exists on SdkError already_exists', async () => {
    const fakes = makeFakes();
    fakes.createClone.mockRejectedValue(
      new SdkError('already_exists', 'sandbox clone-myrepo exists'),
    );
    const app = await makeApp(fakes, await emptyTree());

    const res = await app.inject({
      method: 'POST',
      url: '/api/repos/clone',
      payload: { url: URL_A, name: 'myrepo' },
    });

    expect(res.statusCode).toBe(409);
    expect((await res.json()).error.code).toBe('clone_exists');
  });

  it.each([
    ['auth', 'authentication failed'],
    ['connect', 'connection refused'],
  ] as [SdkErrorCode, string][])(
    'returns 502 with the SDK code and best-effort deletes on %s',
    async (code, message) => {
      const fakes = makeFakes();
      fakes.createClone.mockRejectedValue(new SdkError(code, message));
      fakes.deleteAndWait.mockResolvedValue(undefined);
      const app = await makeApp(fakes, await emptyTree());

      const res = await app.inject({
        method: 'POST',
        url: '/api/repos/clone',
        payload: { url: URL_A, name: 'myrepo' },
      });

      expect(res.statusCode).toBe(502);
      expect(await res.json()).toEqual({ error: { code, message: `[${code}] ${message}` } });

      const expectedRequestId = deterministicCloneRequestId('default', 'myrepo', URL_A);
      expect(fakes.deleteAndWait).toHaveBeenCalledWith('clone-myrepo', 120_000, expectedRequestId);
    },
  );
});

describe('GET /api/repos/clone/:name/status', () => {
  async function primedApp(phase: unknown): Promise<{ app: FastifyInstance; fakes: GatewayFakes }> {
    const fakes = makeFakes();
    fakes.createClone.mockResolvedValue({ sandboxId: 'sb-1' });
    const app = await makeApp(fakes, await emptyTree());
    await app.inject({
      method: 'POST',
      url: '/api/repos/clone',
      payload: { url: URL_A, name: 'myrepo' },
    });
    if (phase instanceof SdkError) {
      fakes.getStatus.mockRejectedValue(phase);
    } else {
      fakes.getStatus.mockResolvedValue(phase);
    }
    return { app, fakes };
  }

  it('passes through non-terminal phases without deleting', async () => {
    const { app, fakes } = await primedApp({ phase: 'provisioning' });

    const res = await app.inject({ method: 'GET', url: '/api/repos/clone/myrepo/status' });
    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({ name: 'myrepo', phase: 'provisioning' });
    expect(fakes.deleteAndWait).not.toHaveBeenCalled();

    fakes.getStatus.mockResolvedValue({ phase: 'stopping' });
    const stopping = await app.inject({ method: 'GET', url: '/api/repos/clone/myrepo/status' });
    expect(stopping.statusCode).toBe(200);
    expect(await stopping.json()).toEqual({ name: 'myrepo', phase: 'stopping' });
    expect(fakes.deleteAndWait).not.toHaveBeenCalled();
  });

  it('deletes on terminal phase and reports it', async () => {
    const { app, fakes } = await primedApp({ phase: 'completed', exitCode: 0 });
    fakes.deleteAndWait.mockResolvedValue(undefined);

    const res = await app.inject({ method: 'GET', url: '/api/repos/clone/myrepo/status' });
    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({ name: 'myrepo', phase: 'completed', exitCode: 0 });
    expect(fakes.deleteAndWait).toHaveBeenCalledWith('clone-myrepo', 120_000, 'sb-1');
  });

  it('reports deleted when the gateway returns not_found', async () => {
    const { app, fakes } = await primedApp(new SdkError('not_found', 'no such sandbox'));

    const res = await app.inject({ method: 'GET', url: '/api/repos/clone/myrepo/status' });
    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({ name: 'myrepo', phase: 'deleted' });
    expect(fakes.deleteAndWait).not.toHaveBeenCalled();
  });

  it('returns 404 clone_not_found for an unknown clone name', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes, await emptyTree());

    const res = await app.inject({ method: 'GET', url: '/api/repos/clone/ghost/status' });
    expect(res.statusCode).toBe(404);
    expect((await res.json()).error.code).toBe('clone_not_found');
  });
});
