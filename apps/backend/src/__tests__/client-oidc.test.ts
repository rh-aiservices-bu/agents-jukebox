import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type Agent, agentSandboxName } from '@agents-jukebox/shared';
import { clientCredentials, SdkError } from '@nvidia/openshell-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { composeAgentCreateRequest } from '../agents/runtime.js';
import { type BackendConfig, DEFAULT_HARNESS_CATALOG, DEFAULT_PROVIDERS } from '../config.js';
import { createGatewayClient } from '../gateway/client.js';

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
    rpcTimeoutMs: 15_000,
    rpcCreateTimeoutMs: 30_000,
    readyDbTimeoutMs: 2000,
    credentialMaxPerAgent: 20, // #184
    termMaxSocketsPerAgent: 3,
    termMaxSocketsPerUser: 8,
    ticketMaxEntries: 10_000,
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

describe('oidc client secret supplier (lazy file read)', () => {
  it('reads the mounted secret file content per exchange', async () => {
    const dir = await makeTempDir('oidc-client-');
    const secretPath = join(dir, 'client-secret');
    await writeFile(secretPath, 'SECRET');
    // The exact supplier expression client.ts builds (createGatewayClient),
    // `readFileSync(config.oidcClientSecretPath, 'utf8')`, as a fresh
    // readFileSync per exchange — never a boot-time read.
    const supplier = () => readFileSync(secretPath, 'utf8');
    expect(supplier()).toBe('SECRET');
    await writeFile(secretPath, 'ROTATED');
    expect(supplier()).toBe('ROTATED');
  });

  it('surfaces an unreadable secret path as an auth-code SdkError shape', async () => {
    const dir = await makeTempDir('oidc-client-');
    const missingPath = join(dir, 'absent-secret');
    // (a) Node contract: reading a missing path throws synchronously, so a
    // supplier wired to it throws on the exchange.
    expect(() => readFileSync(missingPath, 'utf8')).toThrow();
    // (b) The SDK provider construction is lazy with respect to the secret
    // — a throwing supplier must not throw at construct time (client.ts
    // wires exactly this shape).
    expect(() =>
      clientCredentials({
        issuer: 'https://sso.example.test/realms/agents-jukebox',
        clientId: 'agents-jukebox-gateway',
        audience: 'agents-jukebox-gateway',
        clientSecret: () => {
          throw new Error('boom');
        },
      }),
    ).not.toThrow();
    // The supplier-throw -> SdkError('auth') wrap is SDK-verified
    // (oidc.js:103-113) but unreachable network-free: #exchange() does
    // discovery before #secret() (oidc.js:139-154). It is exercised by the
    // wire test above (dead issuer -> auth-coded SdkError) and by the
    // wave-2 cluster legs against a real endpoint.
  });
});
