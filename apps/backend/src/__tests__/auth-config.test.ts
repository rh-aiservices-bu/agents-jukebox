import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { loadAuthConfig } from '../auth/config.js';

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

const SECRET_32 = 'x'.repeat(32);

async function baseEnv(overrides: Record<string, string | undefined> = {}) {
  const dir = await makeTempDir('auth-cfg-');
  const secretPath = join(dir, 'session-secret');
  await writeFile(secretPath, SECRET_32);
  return {
    AUTH_ISSUER: 'https://idp.example.com/realms/agents-jukebox',
    AUTH_CLIENT_ID: 'agents-jukebox-console',
    AUTH_ADMIN_GROUP: '/agents-jukebox-admins',
    AUTH_SESSION_SECRET_PATH: secretPath,
    AUTH_PUBLIC_URL: 'https://console.example.com',
    ...overrides,
  };
}

describe('loadAuthConfig', () => {
  it('loads a complete config', async () => {
    const env = await baseEnv();
    const config = loadAuthConfig(env);
    expect(config).toEqual({
      issuer: 'https://idp.example.com/realms/agents-jukebox',
      clientId: 'agents-jukebox-console',
      adminGroup: '/agents-jukebox-admins',
      sessionSecret: SECRET_32,
      sessionHours: 8,
      publicUrl: 'https://console.example.com',
      publicOrigin: 'https://console.example.com',
      secureCookies: true,
    });
  });

  it('rejects missing AUTH_ISSUER with the required-variable message', async () => {
    const env = await baseEnv({ AUTH_ISSUER: undefined });
    expect(() => loadAuthConfig(env)).toThrow(/AUTH_ISSUER/);
  });

  // #196 — AUTH_ADMIN_GROUP is a full Keycloak group path; a bare name would
  // never match the full-path claim, so it is a boot error, never rewritten.
  it.each(['agents-jukebox-admins', '/', '/devs/', '/a//b'])(
    'rejects a non-full-path AUTH_ADMIN_GROUP %s',
    async (adminGroup) => {
      const env = await baseEnv({ AUTH_ADMIN_GROUP: adminGroup });
      expect(() => loadAuthConfig(env)).toThrow(/AUTH_ADMIN_GROUP/);
    },
  );

  it('accepts a nested admin path', async () => {
    const env = await baseEnv({ AUTH_ADMIN_GROUP: '/team/agents-jukebox-admins' });
    expect(() => loadAuthConfig(env)).not.toThrow();
  });

  it('rejects an http issuer unless loopback', async () => {
    const env = await baseEnv({ AUTH_ISSUER: 'http://idp.example.com/realms/agents-jukebox' });
    expect(() => loadAuthConfig(env)).toThrow(/https:/);
  });

  it('accepts an http issuer on loopback (local dev)', async () => {
    const env = await baseEnv({ AUTH_ISSUER: 'http://127.0.0.1:8080/realms/agents-jukebox' });
    expect(() => loadAuthConfig(env)).not.toThrow();
  });

  it('strips a trailing slash from the issuer', async () => {
    const env = await baseEnv({ AUTH_ISSUER: 'https://idp.example.com/realms/agents-jukebox/' });
    const config = loadAuthConfig(env);
    expect(config.issuer).toBe('https://idp.example.com/realms/agents-jukebox');
  });

  it('rejects AUTH_PUBLIC_URL with a path', async () => {
    const env = await baseEnv({ AUTH_PUBLIC_URL: 'https://console.example.com/app' });
    expect(() => loadAuthConfig(env)).toThrow(/origin/);
  });

  it('rejects a session secret shorter than 32 characters', async () => {
    const dir = await makeTempDir('auth-cfg-short-');
    const secretPath = join(dir, 'short-secret');
    await writeFile(secretPath, 'too-short');
    const env = await baseEnv({ AUTH_SESSION_SECRET_PATH: secretPath });
    expect(() => loadAuthConfig(env)).toThrow(/at least 32 characters/);
  });

  it('AUTH_SESSION_HOURS defaults to 8', async () => {
    const env = await baseEnv();
    expect(loadAuthConfig(env).sessionHours).toBe(8);
  });

  it('rejects AUTH_SESSION_HOURS of 0', async () => {
    const env = await baseEnv({ AUTH_SESSION_HOURS: '0' });
    expect(() => loadAuthConfig(env)).toThrow();
  });

  it('rejects AUTH_SESSION_HOURS of 25', async () => {
    const env = await baseEnv({ AUTH_SESSION_HOURS: '25' });
    expect(() => loadAuthConfig(env)).toThrow(/between 1 and 24/);
  });

  it('client secret path optional — present makes a confidential client', async () => {
    const dir = await makeTempDir('auth-cfg-cs-');
    const secretPath = join(dir, 'client-secret');
    await writeFile(secretPath, 'super-secret-value');
    const env = await baseEnv({ AUTH_CLIENT_SECRET_PATH: secretPath });
    const config = loadAuthConfig(env);
    expect(config.clientSecret).toBe('super-secret-value');
  });

  it('client secret path absent leaves clientSecret undefined (public client)', async () => {
    const env = await baseEnv();
    const config = loadAuthConfig(env);
    expect(config.clientSecret).toBeUndefined();
  });

  it('error messages never contain secret contents', async () => {
    const dir = await makeTempDir('auth-cfg-short2-');
    const secretPath = join(dir, 'short-secret');
    await writeFile(secretPath, 'leaked-secret-value');
    const env = await baseEnv({ AUTH_SESSION_SECRET_PATH: secretPath });
    try {
      loadAuthConfig(env);
      throw new Error('expected loadAuthConfig to throw');
    } catch (err) {
      expect(String((err as Error).message)).not.toContain('leaked-secret-value');
    }
  });

  // #364 — the delegated bearer pair: both set (on) or both absent (off),
  // never one alone.
  it('loads the delegated pair when both settings are set', async () => {
    const env = await baseEnv({
      AUTH_DELEGATED_AUDIENCE: 'agents-jukebox-api',
      AUTH_DELEGATED_CLIENTS: ' record-store-artie, other-client ,record-store-artie ',
    });
    const config = loadAuthConfig(env);
    expect(config.delegatedAudience).toBe('agents-jukebox-api');
    expect(config.delegatedClients).toEqual(['record-store-artie', 'other-client']);
  });

  it('both settings absent leaves the bearer path off', async () => {
    const env = await baseEnv();
    const config = loadAuthConfig(env);
    expect(config).not.toHaveProperty('delegatedAudience');
    expect(config).not.toHaveProperty('delegatedClients');
  });

  it('rejects a lone delegated setting at startup', async () => {
    for (const overrides of [
      { AUTH_DELEGATED_AUDIENCE: 'agents-jukebox-api' },
      { AUTH_DELEGATED_CLIENTS: 'record-store-artie' },
    ]) {
      const env = await baseEnv(overrides);
      expect(() => loadAuthConfig(env), JSON.stringify(overrides)).toThrow(/AUTH_DELEGATED/);
    }
  });

  // #380 — the public Record Store address: non-secret navigation config.
  it('RECORD_STORE_URL absent leaves recordStoreUrl undefined', async () => {
    const config = loadAuthConfig(await baseEnv());
    expect(config).not.toHaveProperty('recordStoreUrl');
  });

  it('loads and trims a trailing slash from RECORD_STORE_URL', async () => {
    const config = loadAuthConfig(
      await baseEnv({ RECORD_STORE_URL: '  https://record-store.example.com/store///  ' }),
    );
    expect(config.recordStoreUrl).toBe('https://record-store.example.com/store');
  });

  it('rejects a relative RECORD_STORE_URL', async () => {
    const env = await baseEnv({ RECORD_STORE_URL: '/record-store' });
    expect(() => loadAuthConfig(env)).toThrow(/RECORD_STORE_URL is not a valid URL/);
  });

  it('rejects javascript: and data: RECORD_STORE_URL', async () => {
    for (const value of ['javascript:alert(1)', 'data:text/html,hi']) {
      const env = await baseEnv({ RECORD_STORE_URL: value });
      expect(() => loadAuthConfig(env), value).toThrow(/RECORD_STORE_URL/);
    }
  });

  it('rejects plain http RECORD_STORE_URL unless the host is loopback', async () => {
    const remote = await baseEnv({ RECORD_STORE_URL: 'http://record-store.example.com' });
    expect(() => loadAuthConfig(remote)).toThrow(/must use https:/);
    for (const value of ['http://localhost:8080', 'http://127.0.0.1:8080']) {
      const local = await baseEnv({ RECORD_STORE_URL: value });
      expect(loadAuthConfig(local).recordStoreUrl, value).toBe(value);
    }
  });

  it('rejects userinfo/query/fragment in RECORD_STORE_URL', async () => {
    for (const value of [
      'https://user:pass@record-store.example.com',
      'https://record-store.example.com?x=1',
      'https://record-store.example.com#frag',
    ]) {
      const env = await baseEnv({ RECORD_STORE_URL: value });
      expect(() => loadAuthConfig(env), value).toThrow(/RECORD_STORE_URL/);
    }
  });
});

// #627 — AUTH_ALLOWED_GROUPS: optional, full group paths, fail loud.
describe('loadAuthConfig — AUTH_ALLOWED_GROUPS (#627)', () => {
  it('leaves allowedGroups undefined when absent or exactly empty', async () => {
    expect(loadAuthConfig(await baseEnv()).allowedGroups).toBeUndefined();
    expect(
      loadAuthConfig(await baseEnv({ AUTH_ALLOWED_GROUPS: '' })).allowedGroups,
    ).toBeUndefined();
  });

  it('loads, trims and de-duplicates the list', async () => {
    const env = await baseEnv({ AUTH_ALLOWED_GROUPS: ' /a , /b/c,/a ' });
    expect(loadAuthConfig(env).allowedGroups).toEqual(['/a', '/b/c']);
  });

  it.each([
    ['a short name', '/a,users'],
    ['a trailing slash', '/a/'],
    ['a double slash', '/a//b'],
    ['no group at all', ' , '],
    ['whitespace only', '   '],
  ])('rejects %s without echoing the value', async (_label, value) => {
    const env = await baseEnv({ AUTH_ALLOWED_GROUPS: value });
    let message = '';
    try {
      loadAuthConfig(env);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/AUTH_ALLOWED_GROUPS/);
    if (value.trim() !== '') expect(message).not.toContain(value.trim());
  });
});
