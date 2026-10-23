import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HARNESS_NAMES, HARNESS_STATE_DIRS, type Harness } from '@agents-jukebox/shared';
import { SdkError, type SdkErrorCode } from '@nvidia/openshell-sdk';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';

import { createApp } from '../app.js';
import { type BackendConfig, DEFAULT_HARNESS_TEMPLATES, DEFAULT_PROVIDERS } from '../config.js';
import {
  createGatewayClient,
  type GatewayClient,
  type LaunchCreateRequest,
} from '../gateway/client.js';
import { composeLaunchCreateRequest, deterministicLaunchRequestId } from '../launch/launch.js';
import { composePolicy } from '../policy.js';
import { testAuthDeps, withSession } from './helpers/auth.js';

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
  createLaunch: Mock;
  getStatus: Mock;
  deleteAndWait: Mock;
  createTemplate: Mock;
  deleteTemplate: Mock;
  listTemplates: Mock;
  execInteractive: Mock;
  execStream: Mock;
  listSandboxes: Mock;
  getSandbox: Mock;
  getSandboxLogs: Mock;
  stopSandbox: Mock;
  deleteSandbox: Mock;
}

function makeFakes(): GatewayFakes {
  return {
    createLaunch: vi.fn(),
    getStatus: vi.fn(),
    deleteAndWait: vi.fn(),
    createTemplate: vi.fn(),
    deleteTemplate: vi.fn(),
    listTemplates: vi.fn(),
    execInteractive: vi.fn(),
    execStream: vi.fn(),
    listSandboxes: vi.fn(),
    getSandbox: vi.fn(),
    getSandboxLogs: vi.fn(),
    stopSandbox: vi.fn(),
    deleteSandbox: vi.fn(),
  };
}

function makeConfig(
  reposRoot: string,
  providerOverrides: Partial<Record<Harness, string>> = {},
): BackendConfig {
  return {
    gateway: 'https://127.0.0.1:18080',
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
    workspace: 'default',
    cloneTemplate: 'repos-clone',
    sharedEnvConfigMap: 'agents-jukebox-shared-env',
    gitProviderName: 'git-provider',
    reposRoot,
    harnessTemplates: { ...DEFAULT_HARNESS_TEMPLATES },
    providers: { ...DEFAULT_PROVIDERS, ...providerOverrides },
    reposPvcClaim: 'repos-pvc',
    port: 3000,
    termMaxFrameBytes: 65536,
    termStdinWatermarkBytes: 4194304,
    termIdleCloseMs: 55000,
    cloneSweepIntervalMs: 60_000,
    cloneOrphanAgeMs: 600_000,
  };
}

async function makeApp(
  fakes: GatewayFakes,
  reposRoot: string,
  providerOverrides: Partial<Record<Harness, string>> = {},
) {
  const gateway: GatewayClient = {
    createClone: vi.fn(),
    createLaunch: fakes.createLaunch,
    getStatus: fakes.getStatus,
    createTemplate: fakes.createTemplate,
    deleteAndWait: fakes.deleteAndWait,
    deleteTemplate: fakes.deleteTemplate,
    listTemplates: fakes.listTemplates,
    getTemplate: vi.fn(),
    listPlatformProfiles: vi.fn(),
    importPlatformProfiles: vi.fn(),
    updatePlatformProfile: vi.fn(),
    execInteractive: vi.fn(),
    execStream: vi.fn(),
    listSandboxes: vi.fn(),
    getSandbox: vi.fn(),
    getSandboxLogs: vi.fn(),
    startSandbox: vi.fn(),
    stopSandbox: vi.fn(),
    deleteSandbox: vi.fn(),
    listCloneSweepCandidates: vi.fn(),
  };
  return createApp({
    launch: { gateway, config: makeConfig(reposRoot, providerOverrides) },
    auth: await testAuthDeps(),
  });
}

async function emptyTree(): Promise<string> {
  return makeTempDir('launch-tree-');
}

describe('composeLaunchCreateRequest', () => {
  it('builds the exact field-for-field create request', () => {
    const policy = composePolicy('myrepo', [...HARNESS_STATE_DIRS.ccbox]);
    const req = composeLaunchCreateRequest({
      harness: 'ccbox',
      repo: 'myrepo',
      providers: ['git-provider'],
      requestId: 'request-1',
      templateName: 'ccbox-worker',
      workspace: 'default',
      policy,
    });

    expect(req).toEqual({
      name: 'ccbox-myrepo',
      labels: { 'agents-jukebox.io/launch': 'ccbox-myrepo' },
      spec: {
        providers: ['git-provider'],
        command: [],
        tty: true,
        restartPolicy: expect.anything(),
        policy,
      },
      workloadTemplate: 'ccbox-worker',
      workspaceScope: { selection: { case: 'workspace', value: 'default' } },
      requestId: 'request-1',
    });
  });

  it('pins the S6 overlay to exactly the five per-create fields', () => {
    const policy = composePolicy('myrepo', [...HARNESS_STATE_DIRS.ccbox]);
    const req = composeLaunchCreateRequest({
      harness: 'ccbox',
      repo: 'myrepo',
      providers: [],
      requestId: 'request-1',
      templateName: 'ccbox-worker',
      workspace: 'default',
      policy,
    });
    // The overlay is exactly {providers, command, tty, restartPolicy, policy}
    // — no template-owned workload/image fields (S6:126-132 hard reject).
    expect(Object.keys(req.spec).sort()).toEqual([
      'command',
      'policy',
      'providers',
      'restartPolicy',
      'tty',
    ]);
    // tty is fixed server-side (ADR-004), independent of the body.
    expect(req.spec.tty).toBe(true);
    expect(req.spec.restartPolicy).toBe(1); // NEVER
  });
});

describe('deterministicLaunchRequestId', () => {
  it('is deterministic for the same inputs and UUIDv5-shaped', () => {
    const a = deterministicLaunchRequestId('default', 'ccbox-myrepo', 'ccbox', 'myrepo');
    const b = deterministicLaunchRequestId('default', 'ccbox-myrepo', 'ccbox', 'myrepo');
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('differs when the harness differs', () => {
    const a = deterministicLaunchRequestId('default', 'ccbox-myrepo', 'ccbox', 'myrepo');
    const b = deterministicLaunchRequestId('default', 'ocbox-myrepo', 'ocbox', 'myrepo');
    expect(b).not.toBe(a);
  });

  it('differs when the repo differs', () => {
    const a = deterministicLaunchRequestId('default', 'ccbox-myrepo', 'ccbox', 'myrepo');
    const b = deterministicLaunchRequestId('default', 'ccbox-other', 'ccbox', 'other');
    expect(b).not.toBe(a);
  });

  // Golden value: documents that the #69 formula drop of `\n<JSON.stringify
  // (command)>` changes every launch requestId once at the #69 deploy
  // (D6). Computed independently via createHash so the test fails if the
  // formula or the UUIDv5 bit-twiddling ever drifts.
  it('matches the golden hash for the new 4-field formula and differs from the old formula', () => {
    const uuidv5Like = (digestHex: string): string => {
      const bytes = Buffer.from(digestHex, 'hex').subarray(0, 16);
      bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
      bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
      const hex = bytes.toString('hex');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
    };
    const id = deterministicLaunchRequestId('default', 'ccbox-myrepo', 'ccbox', 'myrepo');
    const expected = uuidv5Like(
      createHash('sha256').update('default\nccbox-myrepo\nccbox\nmyrepo').digest('hex'),
    );
    expect(id).toBe(expected);

    const oldFormulaValue = uuidv5Like(
      createHash('sha256')
        .update(`default\nccbox-myrepo\nccbox\nmyrepo\n${JSON.stringify([])}`)
        .digest('hex'),
    );
    expect(id).not.toBe(oldFormulaValue);
  });
});

describe('POST /api/sandboxes/launch', () => {
  async function primedApp(): Promise<{ app: FastifyInstance; fakes: GatewayFakes; tree: string }> {
    const fakes = makeFakes();
    fakes.createLaunch.mockResolvedValue({ sandboxId: 'sb-1' });
    const tree = await emptyTree();
    await mkdir(join(tree, 'myrepo'));
    const app = await makeApp(fakes, tree);
    return { app, fakes, tree };
  }

  it('returns 202 and calls createLaunch with the configured template and full spec', async () => {
    const { app, fakes } = await primedApp();

    const res = await withSession(app)({
      method: 'POST',
      url: '/api/sandboxes/launch',
      payload: {
        repo: 'myrepo',
        harness: 'ccbox',
        providers: ['git-provider'],
      },
    });

    expect(res.statusCode).toBe(202);
    const body = await res.json();
    expect(body.name).toBe('myrepo');
    expect(body.repo).toBe('myrepo');
    expect(body.harness).toBe('ccbox');
    expect(body.sandboxName).toBe('ccbox-myrepo');
    expect(typeof body.requestId).toBe('string');

    const expectedRequestId = deterministicLaunchRequestId(
      'default',
      'ccbox-myrepo',
      'ccbox',
      'myrepo',
    );
    expect(body.requestId).toBe(expectedRequestId);

    expect(fakes.createLaunch).toHaveBeenCalledTimes(1);
    const arg = fakes.createLaunch.mock.calls[0]?.[0];
    expect(arg).toMatchObject({
      name: 'ccbox-myrepo',
      labels: { 'agents-jukebox.io/launch': 'ccbox-myrepo' },
      spec: {
        providers: ['git-provider'],
        command: [],
        tty: true,
      },
      workloadTemplate: DEFAULT_HARNESS_TEMPLATES.ccbox.templateName,
      workspaceScope: { selection: { case: 'workspace', value: 'default' } },
      requestId: expectedRequestId,
    });
    // #26: the composed per-sandbox policy rides on the same request.
    expect(arg.spec.policy).toEqual(composePolicy('myrepo', [...HARNESS_STATE_DIRS.ccbox]));
    expect(arg.spec.policy.landlock.compatibility).toBe('hard_requirement');
    expect(arg.spec.policy.filesystem.readWrite[0]).toBe('/sandbox/repos/myrepo');
  });

  it('defaults command to [] and composes the harness provider when omitted', async () => {
    const { app, fakes } = await primedApp();

    const res = await withSession(app)({
      method: 'POST',
      url: '/api/sandboxes/launch',
      payload: { repo: 'myrepo', harness: 'ccbox' },
    });

    expect(res.statusCode).toBe(202);
    const arg = fakes.createLaunch.mock.calls[0]?.[0];
    expect(arg.spec.command).toEqual([]);
    expect(arg.spec.providers).toEqual([DEFAULT_PROVIDERS.ccbox]);
    expect(arg.spec.tty).toBe(true);
    // tty fixed true even when command is empty.
  });

  it('composes no provider when the harness opted out via config', async () => {
    const fakes = makeFakes();
    fakes.createLaunch.mockResolvedValue({ sandboxId: 'sb-1' });
    const tree = await emptyTree();
    await mkdir(join(tree, 'myrepo'));
    const app = await makeApp(fakes, tree, { ccbox: '' });

    const res = await withSession(app)({
      method: 'POST',
      url: '/api/sandboxes/launch',
      payload: { repo: 'myrepo', harness: 'ccbox' },
    });

    expect(res.statusCode).toBe(202);
    const arg = fakes.createLaunch.mock.calls[0]?.[0];
    expect(arg.spec.providers).toEqual([]);
  });

  it('the body providers array replaces the composed default (full replacement, not merge)', async () => {
    const { app, fakes } = await primedApp();

    const res = await withSession(app)({
      method: 'POST',
      url: '/api/sandboxes/launch',
      payload: { repo: 'myrepo', harness: 'ccbox', providers: ['custom-name'] },
    });

    expect(res.statusCode).toBe(202);
    const arg = fakes.createLaunch.mock.calls[0]?.[0];
    expect(arg.spec.providers).toEqual(['custom-name']);
    expect(arg.spec.providers).not.toContain(DEFAULT_PROVIDERS.ccbox);
  });

  it('an explicit body providers: [] is a no-provider override', async () => {
    const { app, fakes } = await primedApp();

    const res = await withSession(app)({
      method: 'POST',
      url: '/api/sandboxes/launch',
      payload: { repo: 'myrepo', harness: 'ccbox', providers: [] },
    });

    expect(res.statusCode).toBe(202);
    const arg = fakes.createLaunch.mock.calls[0]?.[0];
    expect(arg.spec.providers).toEqual([]);
  });

  it('401s anonymously', async () => {
    const { app } = await primedApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/sandboxes/launch',
      payload: { repo: 'myrepo', harness: 'ccbox' },
    });

    expect(res.statusCode).toBe(401);
  });

  it('reuses one requestId through the route for two identical posts', async () => {
    const { app, fakes } = await primedApp();

    const payload = { repo: 'myrepo', harness: 'ccbox' };
    const first = await withSession(app)({ method: 'POST', url: '/api/sandboxes/launch', payload });
    const second = await withSession(app)({
      method: 'POST',
      url: '/api/sandboxes/launch',
      payload,
    });

    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    // Identical request body twice → identical requestId (the at-most-once
    // replay key), read from the fake's captured args, not just the response.
    expect(fakes.createLaunch).toHaveBeenCalledTimes(2);
    const firstId = fakes.createLaunch.mock.calls[0]?.[0].requestId;
    const secondId = fakes.createLaunch.mock.calls[1]?.[0].requestId;
    expect(firstId).toBe(secondId);
  });

  it.each(HARNESS_NAMES)('accepts a valid launch for harness %s', async (harness: Harness) => {
    const fakes = makeFakes();
    fakes.createLaunch.mockResolvedValue({ sandboxId: 'sb-1' });
    const tree = await emptyTree();
    await mkdir(join(tree, 'myrepo'));
    const app = await makeApp(fakes, tree);

    const res = await withSession(app)({
      method: 'POST',
      url: '/api/sandboxes/launch',
      payload: { repo: 'myrepo', harness },
    });
    expect(res.statusCode).toBe(202);
    expect(fakes.createLaunch).toHaveBeenCalledTimes(1);
    // The workloadTemplate is the configured template for that harness.
    const arg = fakes.createLaunch.mock.calls[0]?.[0];
    expect(arg.workloadTemplate).toBe(DEFAULT_HARNESS_TEMPLATES[harness].templateName);
    // #26/#68: every one of the harness's state dirs is exactly once in the
    // composed policy.
    for (const stateDir of HARNESS_STATE_DIRS[harness]) {
      expect(
        arg.spec.policy.filesystem.readWrite.filter((p: string) => p === stateDir),
      ).toHaveLength(1);
    }

    // M3-b: the composed provider rides by reference when the body omits providers.
    expect(arg.spec.providers).toEqual([DEFAULT_PROVIDERS[harness]]);
  });

  it('returns 400 invalid_harness for unknown and non-string harness', async () => {
    const { app, fakes } = await primedApp();
    for (const harness of ['gptbox', 42, null]) {
      const res = await withSession(app)({
        method: 'POST',
        url: '/api/sandboxes/launch',
        payload: { repo: 'myrepo', harness },
      });
      expect(res.statusCode).toBe(400);
      expect((await res.json()).error.code).toBe('invalid_harness');
    }
    expect(fakes.createLaunch).not.toHaveBeenCalled();
  });

  it('returns 400 invalid_repo for invalid and non-string repo names', async () => {
    const { app, fakes } = await primedApp();
    const cases = ['MyRepo', 'a'.repeat(64), '-repo', '', 'has space', 42];
    for (const repo of cases) {
      const res = await withSession(app)({
        method: 'POST',
        url: '/api/sandboxes/launch',
        payload: { repo, harness: 'ccbox' },
      });
      expect(res.statusCode).toBe(400);
      expect((await res.json()).error.code).toBe('invalid_repo');
    }
    expect(fakes.createLaunch).not.toHaveBeenCalled();
  });

  it('returns 400 repo_not_found when the repo dir is absent', async () => {
    const fakes = makeFakes();
    fakes.createLaunch.mockResolvedValue({ sandboxId: 'sb-1' });
    const app = await makeApp(fakes, await emptyTree());

    const res = await withSession(app)({
      method: 'POST',
      url: '/api/sandboxes/launch',
      payload: { repo: 'myrepo', harness: 'ccbox' },
    });
    expect(res.statusCode).toBe(400);
    expect((await res.json()).error.code).toBe('repo_not_found');
    expect(fakes.createLaunch).not.toHaveBeenCalled();
  });

  it('returns 400 invalid_command whenever the body has a command key, checked before harness/repo (#69)', async () => {
    const { app, fakes } = await primedApp();
    const cases: unknown[] = [['claude'], [], null, 'x'];
    for (const command of cases) {
      const res = await withSession(app)({
        method: 'POST',
        url: '/api/sandboxes/launch',
        // A harness/repo that would otherwise be valid — the command check
        // fires first regardless.
        payload: { repo: 'myrepo', harness: 'ccbox', command },
      });
      expect(res.statusCode).toBe(400);
      expect((await res.json()).error.code).toBe('invalid_command');
    }
    expect(fakes.createLaunch).not.toHaveBeenCalled();
  });

  it('returns 400 invalid_provider for malformed providers', async () => {
    const { app, fakes } = await primedApp();
    const cases = ['Git Provider', [''], [''], ['a'.repeat(129)], 42, 'git-provider'];
    for (const providers of cases) {
      const res = await withSession(app)({
        method: 'POST',
        url: '/api/sandboxes/launch',
        payload: { repo: 'myrepo', harness: 'ccbox', providers },
      });
      expect(res.statusCode).toBe(400);
      expect((await res.json()).error.code).toBe('invalid_provider');
    }
    expect(fakes.createLaunch).not.toHaveBeenCalled();
  });

  it('returns 409 launch_exists on SdkError already_exists', async () => {
    const { app, fakes } = await primedApp();
    fakes.createLaunch.mockRejectedValue(
      new SdkError('already_exists', 'sandbox ccbox-myrepo exists'),
    );

    const res = await withSession(app)({
      method: 'POST',
      url: '/api/sandboxes/launch',
      payload: { repo: 'myrepo', harness: 'ccbox' },
    });

    expect(res.statusCode).toBe(409);
    expect((await res.json()).error.code).toBe('launch_exists');
  });

  it('returns 500 internal (no detail) on SdkError invalid_config', async () => {
    const { app, fakes } = await primedApp();
    fakes.createLaunch.mockRejectedValue(new SdkError('invalid_config', 'secret internal detail'));

    const res = await withSession(app)({
      method: 'POST',
      url: '/api/sandboxes/launch',
      payload: { repo: 'myrepo', harness: 'ccbox' },
    });

    expect(res.statusCode).toBe(500);
    const body = await res.json();
    expect(body.error.code).toBe('internal');
    expect(res.body).not.toContain('secret internal detail');
  });

  it.each([
    ['auth', 'authentication failed'],
    ['connect', 'connection refused'],
  ] as [SdkErrorCode, string][])(
    'returns 502 with the SDK code and best-effort deletes on %s',
    async (code, message) => {
      const { app, fakes } = await primedApp();
      fakes.createLaunch.mockRejectedValue(new SdkError(code, message));
      fakes.deleteAndWait.mockResolvedValue(undefined);

      const res = await withSession(app)({
        method: 'POST',
        url: '/api/sandboxes/launch',
        payload: { repo: 'myrepo', harness: 'ccbox' },
      });

      expect(res.statusCode).toBe(502);
      expect(await res.json()).toEqual({ error: { code, message: `[${code}] ${message}` } });
      // POST error path: no sandbox id was ever returned, so the facade is
      // called without an id guard (polls until the name is absent).
      expect(fakes.deleteAndWait).toHaveBeenCalledWith('ccbox-myrepo', 120_000);
    },
  );

  it('returns 500 internal without leaking non-SDK error text', async () => {
    const { app, fakes } = await primedApp();
    fakes.createLaunch.mockRejectedValue(new Error('gateway at https://secret-host'));

    const res = await withSession(app)({
      method: 'POST',
      url: '/api/sandboxes/launch',
      payload: { repo: 'myrepo', harness: 'ccbox' },
    });

    expect(res.statusCode).toBe(500);
    expect((await res.json()).error.code).toBe('internal');
    expect(res.body).not.toContain('secret-host');
  });

  it('retries once with a fresh requestId on the no-longer-replayable rpc error', async () => {
    const { app, fakes } = await primedApp();
    fakes.createLaunch
      .mockRejectedValueOnce(
        new SdkError(
          'rpc',
          '[rpc] the original scope, protected payload, or result is no longer replayable; this request was not executed again',
        ),
      )
      .mockResolvedValueOnce({ requestId: 'bumped' });

    const res = await withSession(app)({
      method: 'POST',
      url: '/api/sandboxes/launch',
      payload: { repo: 'myrepo', harness: 'ccbox' },
    });

    expect(res.statusCode).toBe(202);
    expect(fakes.createLaunch).toHaveBeenCalledTimes(2);
    expect(fakes.createLaunch.mock.calls).toHaveLength(2);
    const first = fakes.createLaunch.mock.calls[0]?.[0] as LaunchCreateRequest | undefined;
    const second = fakes.createLaunch.mock.calls[1]?.[0] as LaunchCreateRequest | undefined;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (first === undefined || second === undefined) return;
    expect(second.requestId).not.toBe(first.requestId);
    expect(second.requestId).toMatch(/^[0-9a-f-]{36}$/);
    // Everything else in the bumped request is identical — the bump forks
    // ONLY the admission identity, not the payload.
    const { requestId: _f, ...firstRest } = first;
    const { requestId: _s, ...secondRest } = second;
    expect(secondRest).toEqual(firstRest);
    // The 202 body carries the BUMPED id (the one the gateway admitted).
    expect((await res.json()).requestId).toBe(second.requestId);
    // No cleanup delete: the retry admitted the sandbox successfully.
    expect(fakes.deleteAndWait).not.toHaveBeenCalled();
  });

  it('does not retry on other rpc errors (single createLaunch call)', async () => {
    const { app, fakes } = await primedApp();
    fakes.createLaunch.mockRejectedValue(new SdkError('rpc', '[rpc] some other gateway failure'));
    fakes.deleteAndWait.mockResolvedValue(undefined);

    const res = await withSession(app)({
      method: 'POST',
      url: '/api/sandboxes/launch',
      payload: { repo: 'myrepo', harness: 'ccbox' },
    });

    expect(res.statusCode).toBe(502);
    expect(fakes.createLaunch).toHaveBeenCalledTimes(1);
    expect(fakes.deleteAndWait).toHaveBeenCalledWith('ccbox-myrepo', 120_000);
  });
});

describe('GET /api/sandboxes/:name/status', () => {
  async function statusApp(): Promise<{ app: FastifyInstance; fakes: GatewayFakes }> {
    const fakes = makeFakes();
    const app = await makeApp(fakes, await emptyTree());
    return { app, fakes };
  }

  it('returns 404 sandbox_not_found for a name no launch could produce', async () => {
    const { app, fakes } = await statusApp();
    for (const name of ['notadash', 'ccbox', 'gptbox-myrepo', 'ccbox-']) {
      const res = await withSession(app)({ method: 'GET', url: `/api/sandboxes/${name}/status` });
      expect(res.statusCode).toBe(404);
      expect((await res.json()).error.code).toBe('sandbox_not_found');
    }
    expect(fakes.getStatus).not.toHaveBeenCalled();
  });

  it('returns 200 with phase when found', async () => {
    const { app, fakes } = await statusApp();
    fakes.getStatus.mockResolvedValue({ phase: 'ready' });

    const res = await withSession(app)({
      method: 'GET',
      url: '/api/sandboxes/ccbox-myrepo/status',
    });
    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({ name: 'ccbox-myrepo', phase: 'ready' });
  });

  it('includes exitCode when present', async () => {
    const { app, fakes } = await statusApp();
    fakes.getStatus.mockResolvedValue({ phase: 'stopped', exitCode: 3 });

    const res = await withSession(app)({
      method: 'GET',
      url: '/api/sandboxes/ccbox-myrepo/status',
    });
    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({ name: 'ccbox-myrepo', phase: 'stopped', exitCode: 3 });
  });

  it('reports deleted when the gateway returns not_found', async () => {
    const { app, fakes } = await statusApp();
    fakes.getStatus.mockRejectedValue(new SdkError('not_found', 'no such sandbox'));

    const res = await withSession(app)({
      method: 'GET',
      url: '/api/sandboxes/ccbox-myrepo/status',
    });
    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({ name: 'ccbox-myrepo', phase: 'deleted' });
    expect(fakes.deleteAndWait).not.toHaveBeenCalled();
  });

  it('returns 500 internal on SdkError invalid_config', async () => {
    const { app, fakes } = await statusApp();
    fakes.getStatus.mockRejectedValue(new SdkError('invalid_config', 'bad config'));

    const res = await withSession(app)({
      method: 'GET',
      url: '/api/sandboxes/ccbox-myrepo/status',
    });
    expect(res.statusCode).toBe(500);
    expect((await res.json()).error.code).toBe('internal');
  });

  it.each([
    ['auth', 'authentication failed'],
    ['connect', 'connection refused'],
  ] as [SdkErrorCode, string][])('returns 502 on SdkError %s', async (code, message) => {
    const { app, fakes } = await statusApp();
    fakes.getStatus.mockRejectedValue(new SdkError(code, message));

    const res = await withSession(app)({
      method: 'GET',
      url: '/api/sandboxes/ccbox-myrepo/status',
    });
    expect(res.statusCode).toBe(502);
    expect(await res.json()).toEqual({ error: { code, message: `[${code}] ${message}` } });
  });

  it('returns 500 internal without leaking non-SDK error text', async () => {
    const { app, fakes } = await statusApp();
    fakes.getStatus.mockRejectedValue(new Error('gateway at https://secret-host'));

    const res = await withSession(app)({
      method: 'GET',
      url: '/api/sandboxes/ccbox-myrepo/status',
    });
    expect(res.statusCode).toBe(500);
    expect((await res.json()).error.code).toBe('internal');
    expect(res.body).not.toContain('secret-host');
  });
});

describe('createGatewayClient (real transport)', () => {
  it('normalizes a launch raw-RPC ConnectError into a string-coded SdkError', async () => {
    const config: BackendConfig = {
      gateway: 'http://127.0.0.1:1',
      clientCert: Buffer.alloc(0),
      clientKey: Buffer.alloc(0),
      workspace: 'default',
      cloneTemplate: 'repos-clone',
      sharedEnvConfigMap: 'agents-jukebox-shared-env',
      gitProviderName: 'git-provider',
      reposRoot: await emptyTree(),
      harnessTemplates: { ...DEFAULT_HARNESS_TEMPLATES },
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
      await gateway.createLaunch(
        composeLaunchCreateRequest({
          harness: 'ccbox',
          repo: 'myrepo',
          providers: [],
          requestId: 'r-1',
          templateName: config.harnessTemplates.ccbox.templateName,
          workspace: config.workspace,
          policy: composePolicy('myrepo', [...HARNESS_STATE_DIRS.ccbox]),
        }),
      );
      caught = new Error('createLaunch unexpectedly succeeded');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SdkError);
    const err = caught as SdkError;
    expect(typeof err.code).toBe('string');
    expect(err.message).toMatch(/^\[([a-z_]+)\] /);
  });
});
