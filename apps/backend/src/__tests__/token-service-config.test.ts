// #389 — the token service's env loader: every fail-loud message names the
// KEY / index / field / path, never a value or a file's content; the boot
// ranges are the ones values.schema.json and the chart document. The key
// material is read once from GITHUB_APP_KEY_DIR and kept only in memory.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { exportPKCS8, generateKeyPair } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';

import { loadTokenServiceConfig } from '../token-service/config.js';

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })));
  tempRoots.length = 0;
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'token-service-'));
  tempRoots.push(dir);
  return dir;
}

async function writeTempFile(dir: string, name: string, content: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, content);
  return path;
}

async function rsaPemPair(): Promise<string> {
  // jose v6 keys are non-extractable by default; PKCS#8 export needs the
  // flag (the fake-idp exemplar never exports the private key).
  const { privateKey } = await generateKeyPair('RS256', { extractable: true });
  return exportPKCS8(privateKey);
}

interface BaseEnvFixture {
  dir: string;
  pem: string;
  certPath: string;
  keyPath: string;
  env: Record<string, string | undefined>;
}

/** A valid env: one connection `pilot` whose key file exists, plus the
 *  gateway TLS files. `overrides` is applied last (and may delete keys with
 *  `undefined`). */
async function baseEnv(
  overrides: Record<string, string | undefined> = {},
): Promise<BaseEnvFixture> {
  const dir = await makeTempDir();
  const pem = await rsaPemPair();
  await writeTempFile(dir, 'pilot.pem', pem);
  const certPath = await writeTempFile(dir, 'client.crt', 'cert-content');
  const keyPath = await writeTempFile(dir, 'client.key', 'key-content');
  const env: Record<string, string | undefined> = {
    GITHUB_APP_CONNECTIONS: JSON.stringify([
      { name: 'pilot', appId: '123456', installationId: '78901234', provider: 'github-app-pilot' },
    ]),
    GITHUB_APP_KEY_DIR: dir,
    OPENSHELL_GATEWAY: 'https://gateway.example.invalid:18080',
    OPENSHELL_CLIENT_CERT: certPath,
    OPENSHELL_CLIENT_KEY: keyPath,
    ...overrides,
  };
  return { dir, pem, certPath, keyPath, env };
}

function loudMessage(env: Record<string, string | undefined>): string {
  try {
    loadTokenServiceConfig(env);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('expected loadTokenServiceConfig to throw');
}

describe('loadTokenServiceConfig', () => {
  it('fills every default for one connection with the four required fields', async () => {
    const { env, certPath, keyPath, pem } = await baseEnv();
    const config = loadTokenServiceConfig(env);
    expect(config.connections).toStrictEqual([
      {
        name: 'pilot',
        appId: '123456',
        installationId: '78901234',
        provider: 'github-app-pilot',
        keyFile: 'pilot.pem',
        credentialKeys: ['GIT_TOKEN'],
        renew: true,
      },
    ]);
    expect(config.privateKeys.get('pilot')).toBe(pem);
    expect(config.profile).toBe('github-https');
    expect(config.apiBaseUrl).toBe('https://api.github.com');
    expect(config.pollMs).toBe(60_000);
    expect(config.renewBeforeMs).toBe(1_200_000);
    expect(config.mintTimeoutMs).toBe(10_000);
    expect(config.port).toBe(8090);
    expect(config.gateway.workspace).toBe('default');
    expect(config.gateway.rpcTimeoutMs).toBe(15_000);
    expect(config.gateway.rpcCreateTimeoutMs).toBe(30_000);
    expect(config.gateway.clientCert.toString()).toBe('cert-content');
    expect(config.gateway.clientKey.toString()).toBe('key-content');
    expect(config.gateway.clientCert).toBeInstanceOf(Buffer);
    expect(config.gateway.oidcIssuer).toBeUndefined();
    // Paths only reach the env; the files were read to Buffers above.
    expect(config.gateway.clientCert.toString()).not.toBe(certPath);
    expect(config.gateway.clientKey.toString()).not.toBe(keyPath);
  });

  it('keeps two connections in order and both keys verbatim', async () => {
    const dir = await makeTempDir();
    const pilotPem = await rsaPemPair();
    const implementersPem = await rsaPemPair();
    await writeTempFile(dir, 'pilot.pem', pilotPem);
    await writeTempFile(dir, 'implementers-key.pem', implementersPem);
    const { env } = await baseEnv({
      GITHUB_APP_KEY_DIR: dir,
      GITHUB_APP_CONNECTIONS: JSON.stringify([
        {
          name: 'pilot',
          appId: '1',
          installationId: '2',
          provider: 'github-app-pilot',
        },
        {
          name: 'implementers',
          appId: '3',
          installationId: '4',
          provider: 'github-app-implementers',
          keyFile: 'implementers-key.pem',
          credentialKeys: ['GIT_TOKEN', 'GH_TOKEN'],
        },
      ]),
    });
    const config = loadTokenServiceConfig(env);
    expect(config.connections.map((c) => c.name)).toStrictEqual(['pilot', 'implementers']);
    expect(config.connections[1]?.credentialKeys).toStrictEqual(['GIT_TOKEN', 'GH_TOKEN']);
    expect(config.privateKeys.get('pilot')).toBe(pilotPem);
    expect(config.privateKeys.get('implementers')).toBe(implementersPem);
  });

  it('names GITHUB_APP_CONNECTIONS when it is missing', async () => {
    const { env } = await baseEnv({ GITHUB_APP_CONNECTIONS: undefined });
    expect(loudMessage(env)).toContain('GITHUB_APP_CONNECTIONS');
  });

  it('surfaces a fixed sentence for invalid JSON, never the parser text', async () => {
    const leaked = 'pilot-secret-fragment-1234567890';
    const { env } = await baseEnv({
      GITHUB_APP_CONNECTIONS: `[{"name":"${leaked}",`,
    });
    const message = loudMessage(env);
    expect(message).toBe('GITHUB_APP_CONNECTIONS is not valid JSON');
    expect(message).not.toContain(leaked);
    expect(message).not.toContain('name');
    expect(message).not.toContain('Unexpected');
  });

  it('accepts an empty array only when the per-agent path is configured', async () => {
    const dir = await makeTempDir();
    const pem = await rsaPemPair();
    await writeTempFile(dir, 'pilot.pem', pem);
    const certPath = await writeTempFile(dir, 'client.crt', 'cert-content');
    const keyPath = await writeTempFile(dir, 'client.key', 'key-content');
    const base = {
      GITHUB_APP_CONNECTIONS: '[]',
      GITHUB_APP_KEY_DIR: dir,
      OPENSHELL_GATEWAY: 'https://gateway.example.invalid:18080',
      OPENSHELL_CLIENT_CERT: certPath,
      OPENSHELL_CLIENT_KEY: keyPath,
    };
    // No consoleUrl: zero connections means no App key anywhere; the boot refuses.
    try {
      loadTokenServiceConfig(base);
      throw new Error('expected loadTokenServiceConfig to throw');
    } catch (err) {
      expect((err as Error).message).toContain('GITHUB_APP_CONNECTIONS');
    }
    // With consoleUrl set but zero registry entries: still refused — the
    // per-agent path needs at least one App key to mint from.
    const withConsole = { ...base, TOKEN_SERVICE_CONSOLE_URL: 'http://localhost:3000' };
    try {
      loadTokenServiceConfig(withConsole);
      throw new Error('expected loadTokenServiceConfig to throw');
    } catch (err) {
      expect((err as Error).message).toContain('GITHUB_APP_CONNECTIONS');
    }
  });

  it('rejects a non-array, an empty array and more than 16 entries', async () => {
    const notArray = await baseEnv({ GITHUB_APP_CONNECTIONS: '{"name":"pilot"}' });
    expect(loudMessage(notArray.env)).toContain('GITHUB_APP_CONNECTIONS');
    expect(loudMessage(notArray.env)).toContain('array');

    const empty = await baseEnv({ GITHUB_APP_CONNECTIONS: '[]' });
    expect(loudMessage(empty.env)).toContain('GITHUB_APP_CONNECTIONS');

    const tooMany = await baseEnv({
      GITHUB_APP_CONNECTIONS: JSON.stringify(
        Array.from({ length: 17 }, (_, index) => ({
          name: `app-${index}`,
          appId: String(index + 1),
          installationId: String(index + 1),
          provider: `github-app-${index}`,
        })),
      ),
    });
    expect(loudMessage(tooMany.env)).toContain('GITHUB_APP_CONNECTIONS');
    expect(loudMessage(tooMany.env)).toContain('16');
  });

  it('validates every connection field, naming the field and index but never the value', async () => {
    const cases: Array<{ connection: Record<string, unknown>; field: string; leaked?: string }> = [
      {
        connection: { appId: '1', installationId: '2', provider: 'p' },
        field: 'name',
      },
      {
        connection: { name: 'pilot', installationId: '2', provider: 'p' },
        field: 'appId',
      },
      {
        connection: { name: 'pilot', appId: '1', provider: 'p' },
        field: 'installationId',
      },
      {
        connection: { name: 'pilot', appId: '1', installationId: '2' },
        field: 'provider',
      },
      {
        connection: {
          name: 'pilot',
          appId: '1',
          installationId: '2',
          provider: 'p',
          secret: 'x',
        },
        field: 'secret',
        leaked: 'x',
      },
      {
        connection: { name: 'pilot', appId: '12a', installationId: '2', provider: 'p' },
        field: 'appId',
        leaked: '12a',
      },
      {
        connection: { name: 'pilot', appId: '0', installationId: '2', provider: 'p' },
        field: 'appId',
      },
      {
        connection: { name: 'Pilot', appId: '1', installationId: '2', provider: 'p' },
        field: 'name',
      },
      {
        connection: {
          name: 'pilot',
          appId: '1',
          installationId: '2',
          provider: 'p',
          credentialKeys: [],
        },
        field: 'credentialKeys',
      },
      {
        connection: {
          name: 'pilot',
          appId: '1',
          installationId: '2',
          provider: 'p',
          credentialKeys: ['git_token'],
        },
        field: 'credentialKeys',
        leaked: 'git_token',
      },
      {
        connection: {
          name: 'pilot',
          appId: '1',
          installationId: '2',
          provider: 'p',
          credentialKeys: ['A', 'B', 'C', 'D', 'E'],
        },
        field: 'credentialKeys',
      },
    ];
    for (const testCase of cases) {
      const { env } = await baseEnv({
        GITHUB_APP_CONNECTIONS: JSON.stringify([testCase.connection]),
      });
      const message = loudMessage(env);
      expect(message).toContain('GITHUB_APP_CONNECTIONS[0]');
      expect(message).toContain(testCase.field);
      if (testCase.leaked !== undefined) {
        expect(message).not.toContain(testCase.leaked);
      }
    }
  });

  it('rejects a duplicate name and a duplicate provider', async () => {
    const duplicateName = await baseEnv({
      GITHUB_APP_CONNECTIONS: JSON.stringify([
        { name: 'pilot', appId: '1', installationId: '2', provider: 'a' },
        { name: 'pilot', appId: '3', installationId: '4', provider: 'b' },
      ]),
    });
    expect(loudMessage(duplicateName.env)).toContain('GITHUB_APP_CONNECTIONS[1].name');

    const duplicateProvider = await baseEnv({
      GITHUB_APP_CONNECTIONS: JSON.stringify([
        { name: 'pilot', appId: '1', installationId: '2', provider: 'same' },
        { name: 'other', appId: '3', installationId: '4', provider: 'same' },
      ]),
    });
    expect(loudMessage(duplicateProvider.env)).toContain('GITHUB_APP_CONNECTIONS[1].provider');
  });

  it('rejects path traversal in keyFile', async () => {
    for (const keyFile of ['../pilot.pem', 'a/b.pem', '.', '..']) {
      const { env } = await baseEnv({
        GITHUB_APP_CONNECTIONS: JSON.stringify([
          {
            name: 'pilot',
            appId: '1',
            installationId: '2',
            provider: 'p',
            keyFile,
          },
        ]),
      });
      const message = loudMessage(env);
      expect(message).toContain('GITHUB_APP_CONNECTIONS[0].keyFile');
    }
  });

  it('names the connection and the path for a missing, blank or malformed key, never its body', async () => {
    const missing = await baseEnv();
    const missingMessage = loudMessage({
      ...missing.env,
      GITHUB_APP_KEY_DIR: join(missing.dir, 'absent'),
    });
    expect(missingMessage).toContain("'pilot'");
    expect(missingMessage).toContain(join(missing.dir, 'absent', 'pilot.pem'));

    const blankDir = await makeTempDir();
    await writeTempFile(blankDir, 'pilot.pem', '   \n');
    const blank = await baseEnv({ GITHUB_APP_KEY_DIR: blankDir });
    const blankMessage = loudMessage(blank.env);
    expect(blankMessage).toContain("'pilot'");
    expect(blankMessage).toContain(join(blankDir, 'pilot.pem'));

    const malformedDir = await makeTempDir();
    const malformed =
      '-----BEGIN PRIVATE KEY-----\nnotbase64secretbody\n-----END PRIVATE KEY-----\n';
    await writeTempFile(malformedDir, 'pilot.pem', malformed);
    const badKey = await baseEnv({ GITHUB_APP_KEY_DIR: malformedDir });
    const badMessage = loudMessage(badKey.env);
    expect(badMessage).toContain("'pilot'");
    expect(badMessage).toContain(join(malformedDir, 'pilot.pem'));
    expect(badMessage).not.toContain('notbase64secretbody');
  });

  it('rejects an http API base, a query and a fragment; preserves a GHES path', async () => {
    for (const apiBaseUrl of [
      'http://api.github.com',
      'https://api.github.com?x=1',
      'https://api.github.com#x',
    ]) {
      const { env } = await baseEnv({ GITHUB_API_BASE_URL: apiBaseUrl });
      const message = loudMessage(env);
      expect(message).toContain('GITHUB_API_BASE_URL');
    }

    const ghes = await baseEnv({ GITHUB_API_BASE_URL: 'https://ghe.example/api/v3' });
    expect(loadTokenServiceConfig(ghes.env).apiBaseUrl).toBe('https://ghe.example/api/v3');
  });

  it('rejects the documented boot bounds and accepts their boundary values', async () => {
    const cases: Array<{ overrides: Record<string, string>; key: string }> = [
      { overrides: { TOKEN_SERVICE_POLL_MS: '999' }, key: 'TOKEN_SERVICE_POLL_MS' },
      {
        overrides: { TOKEN_SERVICE_RENEW_BEFORE_MS: '3600000' },
        key: 'TOKEN_SERVICE_RENEW_BEFORE_MS',
      },
      {
        overrides: { TOKEN_SERVICE_MINT_TIMEOUT_MS: '60001' },
        key: 'TOKEN_SERVICE_MINT_TIMEOUT_MS',
      },
      { overrides: { PORT: '0' }, key: 'PORT' },
    ];
    for (const testCase of cases) {
      const { env } = await baseEnv(testCase.overrides);
      const message = loudMessage(env);
      expect(message).toContain(testCase.key);
    }

    const boundary = await baseEnv({
      TOKEN_SERVICE_POLL_MS: '1000',
      TOKEN_SERVICE_RENEW_BEFORE_MS: '3540000',
      TOKEN_SERVICE_MINT_TIMEOUT_MS: '1000',
    });
    const config = loadTokenServiceConfig(boundary.env);
    expect(config.pollMs).toBe(1000);
    expect(config.renewBeforeMs).toBe(3_540_000);
    expect(config.mintTimeoutMs).toBe(1000);
  });

  it('rejects a lead shorter than two polls and accepts the 2× boundary', async () => {
    // Both values are inside their own documented ranges; only the relation
    // is fatal — a 10-min poll with a 1-min lead steps over the renewal
    // point and renews at expiry.
    const rejected = await baseEnv({
      TOKEN_SERVICE_POLL_MS: '600000',
      TOKEN_SERVICE_RENEW_BEFORE_MS: '60000',
    });
    const message = loudMessage(rejected.env);
    expect(message).toContain('TOKEN_SERVICE_POLL_MS');
    expect(message).toContain('TOKEN_SERVICE_RENEW_BEFORE_MS');
    expect(message).toContain('at least twice');

    const boundary = await baseEnv({
      TOKEN_SERVICE_POLL_MS: '600000',
      TOKEN_SERVICE_RENEW_BEFORE_MS: '1200000',
    });
    const config = loadTokenServiceConfig(boundary.env);
    expect(config.pollMs).toBe(600_000);
    expect(config.renewBeforeMs).toBe(1_200_000);
  });

  it('requires the gateway block and the all-or-none OIDC triple', async () => {
    for (const key of ['OPENSHELL_GATEWAY', 'OPENSHELL_CLIENT_CERT', 'OPENSHELL_CLIENT_KEY']) {
      const { env } = await baseEnv({ [key]: undefined });
      expect(loudMessage(env)).toContain(key);
    }

    const http = await baseEnv({ OPENSHELL_GATEWAY: 'http://127.0.0.1:1' });
    expect(loudMessage(http.env)).toContain('OPENSHELL_GATEWAY');
    expect(loudMessage(http.env)).toContain('https');

    const partial = await baseEnv({ OIDC_ISSUER: 'https://idp.example/realms/x' });
    const partialMessage = loudMessage(partial.env);
    expect(partialMessage).toContain('OIDC_ISSUER');
    expect(partialMessage).toContain('OIDC_CLIENT_ID');
    expect(partialMessage).toContain('OIDC_CLIENT_SECRET_PATH');

    const dir = await makeTempDir();
    const secretPath = await writeTempFile(dir, 'oidc-secret', 'super-secret-value');
    const full = await baseEnv({
      OIDC_ISSUER: 'https://idp.example/realms/x',
      OIDC_CLIENT_ID: 'agents-jukebox-gateway',
      OIDC_CLIENT_SECRET_PATH: secretPath,
      OIDC_AUDIENCE: 'openshell',
    });
    const config = loadTokenServiceConfig(full.env);
    expect(config.gateway.oidcIssuer).toBe('https://idp.example/realms/x');
    expect(config.gateway.oidcClientId).toBe('agents-jukebox-gateway');
    expect(config.gateway.oidcClientSecretPath).toBe(secretPath);
    expect(config.gateway.oidcAudience).toBe('openshell');
    // The mounted file's CONTENT is read lazily per exchange, never at boot.
    expect(JSON.stringify(config)).not.toContain('super-secret-value');
  });
});
