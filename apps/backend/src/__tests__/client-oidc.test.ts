import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type Agent, agentSandboxName } from '@agents-jukebox/shared';
import { SdkError } from '@ai-openshell/sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { composeAgentCreateRequest } from '../agents/runtime.js';
import {
  type BackendConfig,
  DEFAULT_HARNESS_CATALOG,
  DEFAULT_PROVIDERS,
  DEFAULT_STATIC_DIR,
} from '../config.js';
import { createGatewayClient, oidcClientSecretSupplier } from '../gateway/client.js';

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })));
  tempRoots.length = 0;
});

// Full-literal BackendConfig (launch.test.ts:633-651 shape) with per-case
// overrides — the dead-port gateway is the transport under test; this file
// needs no fastify fakes, so the fixture stands alone here.
function makeConfig(overrides: Partial<BackendConfig>): BackendConfig {
  return {
    gateway: 'http://127.0.0.1:1',
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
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
    termStdinWatermarkBytes: 4194304,
    termIdleCloseMs: 55000,
    presencePollMs: 5000,
    sessionRetentionDays: 90,
    rpcTimeoutMs: 15_000,
    rpcCreateTimeoutMs: 30_000,
    readyDbTimeoutMs: 2000,
    credentialMaxPerAgent: 20, // #184
    termMaxSocketsPerAgent: 3,
    termMaxSocketsPerUser: 8,
    ...overrides,
  };
}

describe('createGatewayClient with oidc config (real transport)', () => {
  it('still normalizes a dead-port failure into a string-coded SdkError with the provider wired', async () => {
    const dir = await makeTempDir('oidc-client-');
    const secretPath = join(dir, 'client-secret');
    await writeFile(secretPath, 'SECRET');
    const config = makeConfig({
      oidcIssuer: 'https://sso.example.test/realms/agents-jukebox',
      oidcClientId: 'agents-jukebox-gateway',
      oidcClientSecretPath: secretPath,
      oidcAudience: 'agents-jukebox-gateway',
    });
    // Must NOT throw — the provider is lazy: construct-time checks pass
    // (HTTPS issuer, clientSecret is a function, no secret read).
    const gateway = await createGatewayClient(config);

    const agent: Agent = {
      id: 'a0000000-0000-4000-8000-000000000001',
      name: 'agent-a',
      description: '',
      ownerSub: 'owner-sub',
      harness: 'ccbox',
      storageMode: 'private',
      volumeName: 'agent-a0000000-0000-4000-8000-000000000001',
      sharedVolumeName: null,
      generation: 1,
      sandboxName: agentSandboxName('a0000000-0000-4000-8000-000000000001'),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    let caught: unknown;
    try {
      await gateway.createAgentSandbox(
        composeAgentCreateRequest({
          agent,
          workspace: config.workspace,
          runtime: config.harnessCatalog.ccbox,
          environment: {},
          providers: [],
          networkPolicy: [],
          requestId: 'r-1',
        }),
      );
      caught = new Error('createAgentSandbox unexpectedly succeeded');
    } catch (e) {
      caught = e;
    }
    // With the provider wired, the SDK's auth interceptor fires the bearer
    // exchange before the transport call (transport.js:10-11); this
    // unresolvable issuer fails discovery (ENOTFOUND) and #requestJson's
    // catch surfaces SdkError('auth', ...). The wire contract under test is
    // the SHAPE: a string-coded SdkError through fromConnect, whatever the
    // code.
    expect(caught).toBeInstanceOf(SdkError);
    const err = caught as SdkError;
    expect(typeof err.code).toBe('string');
    expect(err.message).toMatch(/^\[([a-z_]+)\] /);
  });

  it('throws invalid_config when the issuer is plain non-loopback HTTP', async () => {
    const dir = await makeTempDir('oidc-client-');
    const secretPath = join(dir, 'client-secret');
    await writeFile(secretPath, 'SECRET');
    const config = makeConfig({
      oidcIssuer: 'http://sso.example.test/realms/agents-jukebox',
      oidcClientId: 'agents-jukebox-gateway',
      oidcClientSecretPath: secretPath,
      oidcAudience: 'agents-jukebox-gateway',
    });
    let caught: unknown;
    try {
      await createGatewayClient(config);
      caught = new Error('createGatewayClient unexpectedly succeeded');
    } catch (e) {
      caught = e;
    }
    // The provider's constructor runs secureUrl (oidc.js:26-27): HTTPS is
    // required, loopback HTTP allowed — a non-loopback http issuer is
    // rejected inside connect. The loopback gateway (127.0.0.1:1) keeps
    // assertTokenTransportSecurity from masking it.
    expect(caught).toBeInstanceOf(SdkError);
    expect((caught as SdkError).code).toBe('invalid_config');
  });
});

describe('oidc client secret supplier (shared trimming reader)', () => {
  it('trims a newline-terminated secret file, per exchange', async () => {
    const dir = await makeTempDir('oidc-client-');
    const secretPath = join(dir, 'client-secret');
    await writeFile(secretPath, 'SECRET\n');
    const supplier = oidcClientSecretSupplier(secretPath);
    expect(supplier()).toBe('SECRET');
    await writeFile(secretPath, 'ROTATED\n');
    expect(supplier()).toBe('ROTATED'); // still a per-exchange read
  });

  it('an unreadable path fails with the path only, and only at exchange time', async () => {
    const dir = await makeTempDir('oidc-client-');
    const missingPath = join(dir, 'absent-secret');
    const supplier = oidcClientSecretSupplier(missingPath);
    expect(() => supplier()).toThrow('OIDC_CLIENT_SECRET_PATH');
    expect(() => supplier()).toThrow(missingPath);
    // Construction stays lazy: wiring the supplier does not read the file.
    const config = makeConfig({
      oidcIssuer: 'https://sso.example.test/realms/agents-jukebox',
      oidcClientId: 'agents-jukebox-gateway',
      oidcClientSecretPath: missingPath,
      oidcAudience: 'agents-jukebox-gateway',
    });
    await expect(createGatewayClient(config)).resolves.toBeDefined();
  });
});
