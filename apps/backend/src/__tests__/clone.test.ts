import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Harness } from '@agents-jukebox/shared';

import { SdkError, type SdkErrorCode } from '@nvidia/openshell-sdk';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

import { createApp } from '../app.js';
import { type BackendConfig, DEFAULT_PROVIDERS, type HarnessTemplateConfig } from '../config.js';
import { createGatewayClient, type GatewayClient } from '../gateway/client.js';
import { composeCloneCreateRequest, deterministicCloneRequestId } from '../repos/clone.js';
import { testAuthDeps, withSession } from './helpers/auth.js';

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
  createClone: Mock;
  getStatus: Mock;
  deleteAndWait: Mock;
  createLaunch: Mock;
  createTemplate: Mock;
  deleteTemplate: Mock;
  listTemplates: Mock;
  execInteractive: Mock;
  execStream: Mock;
  listSandboxes: Mock;
  getSandbox: Mock;
  getSandboxLogs: Mock;
  stopSandbox: Mock;
  startSandbox: Mock;
  deleteSandbox: Mock;
  listCloneSweepCandidates: Mock;
}

function makeFakes(): GatewayFakes {
  return {
    createClone: vi.fn(),
    getStatus: vi.fn(),
    deleteAndWait: vi.fn(),
    createLaunch: vi.fn(),
    createTemplate: vi.fn(),
    deleteTemplate: vi.fn(),
    listTemplates: vi.fn(),
    execInteractive: vi.fn(),
    execStream: vi.fn(),
    listSandboxes: vi.fn(),
    getSandbox: vi.fn(),
    getSandboxLogs: vi.fn(),
    startSandbox: vi.fn(),
    stopSandbox: vi.fn(),
    deleteSandbox: vi.fn(),
    listCloneSweepCandidates: vi.fn(async () => []),
  };
}

// The five-row harness template record the extended BackendConfig requires
// (full shape, deterministic template names, any image strings — the clone
// flow never reads them).
function harnessTemplatesFixture(): Record<Harness, HarnessTemplateConfig> {
  return {
    ccbox: {
      templateName: 'ccbox-worker',
      image:
        'quay.io/guimou/ccbox:2.1.303-1@sha256:ece8da7e84dac5c2a91941633ae2c78de56d2a03a5f86c6602b054c56fa51b34',
      cpu: '2',
      memory: '4Gi',
    },
    ocbox: {
      templateName: 'ocbox-worker',
      image:
        'quay.io/guimou/ocbox:1.19.3-1@sha256:da104761057380af557dd4c36b8bac52045b07486e8adf012d1cfe1a01583e95',
      cpu: '2',
      memory: '4Gi',
    },
    qcbox: {
      templateName: 'qcbox-worker',
      image:
        'quay.io/guimou/qcbox:0.25.3-1@sha256:fd20e896b2b4e2904bc190825670b68cbfff58652f4a6f0611956fe191762319',
      cpu: '2',
      memory: '4Gi',
    },
    cxbox: {
      templateName: 'cxbox-worker',
      image:
        'quay.io/guimou/cxbox:0.163.0-1@sha256:ccb605df68cc76f0edfb6fe2e28ff33e81f7083ba32aab9e824eabb4c7c3101b',
      cpu: '2',
      memory: '4Gi',
    },
    ompbox: {
      templateName: 'ompbox-worker',
      image:
        'quay.io/guimou/ompbox:18.12.2-1@sha256:d7b245c93a57ae67a9415e83f47a4a99c5be991e999387fc22d8f327a7692f60',
      cpu: '2',
      memory: '4Gi',
    },
  };
}

function makeConfig(reposRoot: string): BackendConfig {
  return {
    gateway: 'https://127.0.0.1:18080',
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
    workspace: 'default',
    cloneTemplate: 'repos-clone',
    sharedEnvConfigMap: 'agents-jukebox-shared-env',
    gitProviderName: 'git-provider',
    reposRoot,
    harnessTemplates: harnessTemplatesFixture(),
    providers: { ...DEFAULT_PROVIDERS },
    reposPvcClaim: 'repos-pvc',
    port: 3000,
    termMaxFrameBytes: 65536,
    termStdinWatermarkBytes: 4194304,
    termIdleCloseMs: 55000,
    cloneSweepIntervalMs: 60_000,
    cloneOrphanAgeMs: 600_000,
  };
}

async function makeApp(fakes: GatewayFakes, reposRoot: string) {
  const gateway: GatewayClient = {
    createClone: fakes.createClone,
    getStatus: fakes.getStatus,
    deleteAndWait: fakes.deleteAndWait,
    createLaunch: fakes.createLaunch,
    createTemplate: fakes.createTemplate,
    deleteTemplate: fakes.deleteTemplate,
    listTemplates: fakes.listTemplates,
    getTemplate: vi.fn(),
    listPlatformProfiles: vi.fn(),
    importPlatformProfiles: vi.fn(),
    updatePlatformProfile: vi.fn(),
    execInteractive: fakes.execInteractive,
    execStream: fakes.execStream,
    listSandboxes: fakes.listSandboxes,
    getSandbox: fakes.getSandbox,
    getSandboxLogs: fakes.getSandboxLogs,
    stopSandbox: fakes.stopSandbox,
    startSandbox: fakes.startSandbox,
    deleteSandbox: fakes.deleteSandbox,
    listCloneSweepCandidates: fakes.listCloneSweepCandidates,
  };
  return createApp({
    clone: { gateway, config: makeConfig(reposRoot) },
    auth: await testAuthDeps(),
  });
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
        command: [
          'sh',
          '-c',
          expect.stringContaining('git clone "$1" "$2"'),
          'sh',
          URL_A,
          '/sandbox/repos/myrepo',
        ],
        tty: false,
      },
      workloadTemplate: 'repos-clone',
      workspaceScope: { selection: { case: 'workspace', value: 'default' } },
      requestId: 'request-1',
    });
  });

  it('appends the #24 bootstrap without new external-input surface', () => {
    const req = composeCloneCreateRequest(
      URL_A,
      'myrepo',
      'request-1',
      'repos-clone',
      'git-provider',
      'default',
    );
    const command = req.spec.command;

    // Structural pins: `sh -c` positional-parameter form — the script is
    // argv[2], the URL/destination ride quoted as $1/$2 (never interpolated
    // into the script text; new URL() does not neutralize shell
    // metacharacters).
    expect(command).toHaveLength(6);
    expect(command[0]).toBe('sh');
    expect(command[1]).toBe('-c');
    expect(command[3]).toBe('sh');
    expect(command[4]).toBe(URL_A);
    expect(command[5]).toBe('/sandbox/repos/myrepo');

    const script = command[2];
    expect(typeof script).toBe('string');
    // (d) S7 gotcha #1: no `--` token anywhere in the command.
    expect(command.join(' ')).not.toContain('--');
    // (a) Never-clobber guard: existing file OR stale link is skipped.
    expect(script).toContain('[ -e "$f" ] || [ -L "$f" ]');
    // (b) Plain `ln -s` — `ln -sfn` would signal a regression.
    expect(script).toContain('ln -s');
    expect(script).not.toContain('ln -sfn');
    // (c) `|| true` on the wire call — an absent optional central file
    // (CLAUDE.md/QWEN.md) must not flip a successful clone's exit status.
    expect(script).toContain('|| true');
    // (e) The AGENTS.md/CLAUDE.md/QWEN.md file loop.
    expect(script).toContain('for f in AGENTS.md CLAUDE.md QWEN.md');
    // A failed git clone must surface (not fall through the guarded loop).
    expect(script).toContain('git clone "$1" "$2" || exit 1');
    // The URL never enters the script text — injection pin.
    expect(script).not.toContain(URL_A);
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

    const res = await withSession(app)({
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
          command: [
            'sh',
            '-c',
            expect.stringContaining('git clone "$1" "$2"'),
            'sh',
            URL_A,
            '/sandbox/repos/myrepo',
          ],
        }),
        workloadTemplate: 'repos-clone',
        workspaceScope: { selection: { case: 'workspace', value: 'default' } },
      }),
    );

    // Registry entry verified via a subsequent status call (404 would mean
    // it was never stored).
    fakes.getStatus.mockResolvedValue({ phase: 'provisioning' });
    const status = await withSession(app)({ method: 'GET', url: '/api/repos/clone/myrepo/status' });
    expect(status.statusCode).toBe(200);
    expect(await status.json()).toEqual({ name: 'myrepo', phase: 'provisioning' });
  });

  it('401s anonymously', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes, await emptyTree());

    const res = await app.inject({
      method: 'POST',
      url: '/api/repos/clone',
      payload: { url: URL_A, name: 'myrepo' },
    });

    expect(res.statusCode).toBe(401);
  });

  it('returns 400 for unparseable and wrong-protocol urls', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes, await emptyTree());
    const bad = await withSession(app)({
      method: 'POST',
      url: '/api/repos/clone',
      payload: { url: 'not a url', name: 'myrepo' },
    });
    expect(bad.statusCode).toBe(400);
    expect((await bad.json()).error.code).toBe('invalid_url');

    const ssh = await withSession(app)({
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
      const res = await withSession(app)({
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

    const res = await withSession(app)({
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

    const res = await withSession(app)({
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

      const res = await withSession(app)({
        method: 'POST',
        url: '/api/repos/clone',
        payload: { url: URL_A, name: 'myrepo' },
      });

      expect(res.statusCode).toBe(502);
      expect(await res.json()).toEqual({ error: { code, message: `[${code}] ${message}` } });

      // POST error path: no sandbox id was ever returned, so the facade is
      // called without an id guard (polls until the name is absent).
      expect(fakes.deleteAndWait).toHaveBeenCalledWith('clone-myrepo', 120_000);
    },
  );
});

describe('GET /api/repos/clone/:name/status', () => {
  async function primedApp(phase: unknown): Promise<{ app: FastifyInstance; fakes: GatewayFakes }> {
    const fakes = makeFakes();
    fakes.createClone.mockResolvedValue({ sandboxId: 'sb-1' });
    const app = await makeApp(fakes, await emptyTree());
    await withSession(app)({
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

    const res = await withSession(app)({ method: 'GET', url: '/api/repos/clone/myrepo/status' });
    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({ name: 'myrepo', phase: 'provisioning' });
    expect(fakes.deleteAndWait).not.toHaveBeenCalled();

    fakes.getStatus.mockResolvedValue({ phase: 'stopping' });
    const stopping = await withSession(app)({
      method: 'GET',
      url: '/api/repos/clone/myrepo/status',
    });
    expect(stopping.statusCode).toBe(200);
    expect(await stopping.json()).toEqual({ name: 'myrepo', phase: 'stopping' });
    expect(fakes.deleteAndWait).not.toHaveBeenCalled();

    // Never evicts while non-terminal (the registry stays intact through
    // three polls — the next poll is still a 200, not a 404).
    fakes.getStatus.mockResolvedValue({ phase: 'provisioning' });
    const stillProvisioning = await withSession(app)({
      method: 'GET',
      url: '/api/repos/clone/myrepo/status',
    });
    expect(stillProvisioning.statusCode).toBe(200);
    expect(await stillProvisioning.json()).toEqual({ name: 'myrepo', phase: 'provisioning' });
    expect(fakes.deleteAndWait).not.toHaveBeenCalled();
  });

  it.each([
    ['completed', 0],
    ['error', 1],
    ['stopped', 0],
  ] as [string, number][])(
    'deletes on terminal phase %s and reports it',
    async (phase, exitCode) => {
      const { app, fakes } = await primedApp({ phase, exitCode });
      fakes.deleteAndWait.mockResolvedValue(undefined);

      const res = await withSession(app)({ method: 'GET', url: '/api/repos/clone/myrepo/status' });
      expect(res.statusCode).toBe(200);
      expect(await res.json()).toEqual({ name: 'myrepo', phase, exitCode });
      expect(fakes.deleteAndWait).toHaveBeenCalledWith('clone-myrepo', 120_000, 'sb-1');
    },
  );

  it('reports deleted when the gateway returns not_found', async () => {
    const { app, fakes } = await primedApp(new SdkError('not_found', 'no such sandbox'));

    const res = await withSession(app)({ method: 'GET', url: '/api/repos/clone/myrepo/status' });
    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({ name: 'myrepo', phase: 'deleted' });
    expect(fakes.deleteAndWait).not.toHaveBeenCalled();

    // Eviction (#31): the not_found observation evicts the registry entry
    // — the next poll 404s instead of returning `deleted` again.
    const evicted = await withSession(app)({
      method: 'GET',
      url: '/api/repos/clone/myrepo/status',
    });
    expect(evicted.statusCode).toBe(404);
    expect((await evicted.json()).error.code).toBe('clone_not_found');
  });

  it('preserves the full terminal → deleted → 404 sequence (eviction at not_found only)', async () => {
    const { app, fakes } = await primedApp({ phase: 'completed' });
    fakes.deleteAndWait.mockResolvedValue(undefined);

    // Poll 1: the terminal observation fires the cleanup delete once and
    // reports the terminal phase.
    const first = await withSession(app)({ method: 'GET', url: '/api/repos/clone/myrepo/status' });
    expect(first.statusCode).toBe(200);
    expect(await first.json()).toEqual({ name: 'myrepo', phase: 'completed' });
    expect(fakes.deleteAndWait).toHaveBeenCalledTimes(1);
    expect(fakes.deleteAndWait).toHaveBeenCalledWith('clone-myrepo', 120_000, 'sb-1');

    // Poll 2: the sandbox is observably gone — 200 `deleted`, the delete is
    // NOT re-fired, and the entry is evicted in this observation.
    fakes.getStatus.mockRejectedValue(new SdkError('not_found', 'no such sandbox'));
    const second = await withSession(app)({ method: 'GET', url: '/api/repos/clone/myrepo/status' });
    expect(second.statusCode).toBe(200);
    expect(await second.json()).toEqual({ name: 'myrepo', phase: 'deleted' });
    expect(fakes.deleteAndWait).toHaveBeenCalledTimes(1);

    // Poll 3: the evicted entry 404s (the middle poll never collapses).
    const third = await withSession(app)({ method: 'GET', url: '/api/repos/clone/myrepo/status' });
    expect(third.statusCode).toBe(404);
    expect((await third.json()).error.code).toBe('clone_not_found');
    expect(fakes.deleteAndWait).toHaveBeenCalledTimes(1);
  });

  it('returns 404 clone_not_found for an unknown clone name', async () => {
    const fakes = makeFakes();
    const app = await makeApp(fakes, await emptyTree());

    const res = await withSession(app)({ method: 'GET', url: '/api/repos/clone/ghost/status' });
    expect(res.statusCode).toBe(404);
    expect((await res.json()).error.code).toBe('clone_not_found');
  });
});

describe('createGatewayClient (real transport)', () => {
  it('normalizes a raw-RPC ConnectError into a string-coded SdkError', async () => {
    // Real (lazy) client pointed at a dead local port — connection refused
    // is deterministic and needs no network. The raw createSandbox RPC is
    // NOT normalized by the SDK (its curated methods wrap in fromConnect;
    // the raw path is not), so the facade must rethrow through fromConnect
    // itself: the route's string-code mapping is only sound if every
    // rejection is an SdkError, not a numeric-coded ConnectError.
    const config: BackendConfig = {
      gateway: 'http://127.0.0.1:1',
      clientCert: Buffer.alloc(0),
      clientKey: Buffer.alloc(0),
      workspace: 'default',
      cloneTemplate: 'repos-clone',
      sharedEnvConfigMap: 'agents-jukebox-shared-env',
      gitProviderName: 'git-provider',
      reposRoot: await emptyTree(),
      harnessTemplates: harnessTemplatesFixture(),
      providers: { ...DEFAULT_PROVIDERS },
      reposPvcClaim: 'repos-pvc',
      port: 3000,
      termMaxFrameBytes: 65536,
      termStdinWatermarkBytes: 4194304,
      termIdleCloseMs: 55000,
      cloneSweepIntervalMs: 60_000,
      cloneOrphanAgeMs: 600_000,
    };
    const gateway = await createGatewayClient(config);

    let caught: unknown;
    try {
      await gateway.createClone(
        composeCloneCreateRequest(
          URL_A,
          'myrepo',
          'r-1',
          config.cloneTemplate,
          config.gitProviderName,
          config.workspace,
        ),
      );
      caught = new Error('createClone unexpectedly succeeded');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SdkError);
    const err = caught as SdkError;
    expect(typeof err.code).toBe('string');
    expect(err.message).toMatch(/^\[([a-z_]+)\] /);
  });

  it('normalizes a stop-RPC ConnectError into a string-coded SdkError', async () => {
    // The stop twin of the createSandbox test above: the raw stopSandbox
    // RPC rides the same fromConnect normalization in the facade, and the
    // #60 bump-once retry rethrows the mapped error untouched on a
    // connection refusal (a dead local port is deterministic, no network).
    const config: BackendConfig = {
      gateway: 'http://127.0.0.1:1',
      clientCert: Buffer.alloc(0),
      clientKey: Buffer.alloc(0),
      workspace: 'default',
      cloneTemplate: 'repos-clone',
      sharedEnvConfigMap: 'agents-jukebox-shared-env',
      gitProviderName: 'git-provider',
      reposRoot: await emptyTree(),
      harnessTemplates: harnessTemplatesFixture(),
      providers: { ...DEFAULT_PROVIDERS },
      reposPvcClaim: 'repos-pvc',
      port: 3000,
      termMaxFrameBytes: 65536,
      termStdinWatermarkBytes: 4194304,
      termIdleCloseMs: 55000,
      cloneSweepIntervalMs: 60_000,
      cloneOrphanAgeMs: 600_000,
    };
    const gateway = await createGatewayClient(config);

    let caught: unknown;
    try {
      await gateway.stopSandbox('myrepo');
      caught = new Error('stopSandbox unexpectedly succeeded');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SdkError);
    const err = caught as SdkError;
    expect(typeof err.code).toBe('string');
    expect(err.message).toMatch(/^\[([a-z_]+)\] /);
  });
});
