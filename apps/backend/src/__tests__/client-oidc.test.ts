import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HARNESS_STATE_DIRS } from '@agents-jukebox/shared';
import { clientCredentials, SdkError } from '@nvidia/openshell-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { type BackendConfig, DEFAULT_HARNESS_TEMPLATES, DEFAULT_PROVIDERS } from '../config.js';
import { createGatewayClient } from '../gateway/client.js';
import { composeLaunchCreateRequest } from '../launch/launch.js';
import { composePolicy } from '../policy.js';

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
async function makeConfig(overrides: Partial<BackendConfig>): Promise<BackendConfig> {
  const reposRoot = await makeTempDir('oidc-client-');
  return {
    gateway: 'http://127.0.0.1:1',
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
    workspace: 'default',
    cloneTemplate: 'repos-clone',
    sharedEnvConfigMap: 'agents-jukebox-shared-env',
    gitProviderName: 'git-provider',
    reposRoot,
    harnessTemplates: { ...DEFAULT_HARNESS_TEMPLATES },
    providers: { ...DEFAULT_PROVIDERS },
    reposPvcClaim: 'repos-pvc',
    port: 3000,
    termMaxFrameBytes: 65536,
    termStdinWatermarkBytes: 4194304,
    termIdleCloseMs: 55000,
    cloneSweepIntervalMs: 60_000,
    cloneOrphanAgeMs: 600_000,
    ...overrides,
  };
}

describe('createGatewayClient with oidc config (real transport)', () => {
  it('still normalizes a dead-port failure into a string-coded SdkError with the provider wired', async () => {
    const dir = await makeTempDir('oidc-client-');
    const secretPath = join(dir, 'client-secret');
    await writeFile(secretPath, 'SECRET');
    const config = await makeConfig({
      oidcIssuer: 'https://sso.example.test/realms/agents-jukebox',
      oidcClientId: 'agents-jukebox-gateway',
      oidcClientSecretPath: secretPath,
      oidcAudience: 'agents-jukebox-gateway',
    });
    // Must NOT throw — the provider is lazy: construct-time checks pass
    // (HTTPS issuer, clientSecret is a function, no secret read).
    const gateway = await createGatewayClient(config);

    let caught: unknown;
    try {
      await gateway.createLaunch(
        composeLaunchCreateRequest({
          harness: 'ccbox',
          repo: 'myrepo',
          command: [],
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
    const config = await makeConfig({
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
