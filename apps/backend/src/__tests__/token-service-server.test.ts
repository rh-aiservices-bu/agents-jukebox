// #389 — the token service's closed surface: the probe answers
// `{status:'ok'}`, everything else is Fastify's 404 (no console API, no
// auth, no SPA), and the injected renewer's start/stop follow the app
// lifecycle.

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TokenServiceConfig } from '../token-service/config.js';
import { createTokenServiceApp } from '../token-service/server.js';

const apps: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function configFixture(): TokenServiceConfig {
  return {
    gateway: {
      gateway: 'https://gateway.example.invalid:18080',
      clientCert: Buffer.alloc(0),
      clientKey: Buffer.alloc(0),
      workspace: 'default',
      rpcTimeoutMs: 15_000,
      rpcCreateTimeoutMs: 30_000,
    },
    apiBaseUrl: 'https://api.github.com',
    port: 8090,
    profile: 'github-https',
    pollMs: 60_000,
    renewBeforeMs: 1_200_000,
    mintTimeoutMs: 10_000,
    connections: [],
    privateKeys: new Map(),
  };
}

function fakeRenewer() {
  return {
    tick: vi.fn().mockResolvedValue({ delivered: 0, failed: 0, skipped: 0 }),
    start: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
  };
}

describe('createTokenServiceApp', () => {
  it('answers the probe with ok JSON', async () => {
    const app = await createTokenServiceApp({
      config: configFixture(),
      logger: false,
      renewer: fakeRenewer(),
    });
    apps.push(app);

    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.json()).toStrictEqual({ status: 'ok' });
  });

  it('has no other surface: console health, a health POST and the root are 404', async () => {
    const app = await createTokenServiceApp({
      config: configFixture(),
      logger: false,
      renewer: fakeRenewer(),
    });
    apps.push(app);

    for (const request of [
      { method: 'GET' as const, url: '/api/health' },
      { method: 'POST' as const, url: '/health' },
      { method: 'GET' as const, url: '/' },
    ]) {
      const response = await app.inject(request);
      expect(response.statusCode).toBe(404);
    }
  });

  it('starts the injected renewer once and stops it on close', async () => {
    const renewer = fakeRenewer();
    const app = await createTokenServiceApp({
      config: configFixture(),
      logger: false,
      renewer,
    });

    expect(renewer.start).toHaveBeenCalledTimes(1);
    await app.close();
    expect(renewer.stop).toHaveBeenCalledTimes(1);
  });
});
