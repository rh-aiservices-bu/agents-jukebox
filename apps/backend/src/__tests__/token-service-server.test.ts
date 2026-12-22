// #389 — the token service's closed surface: the probe answers
// `{status:'ok'}`, everything else is Fastify's 404 (no console API, no
// auth, no SPA), and the injected renewer's start/stop follow the app
// lifecycle.

import { Writable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetSecretsForTests } from '../credentials/scrub.js';
import { buildLoggerOptions } from '../logging.js';
import type { TokenServiceConfig } from '../token-service/config.js';
import { createTokenServiceApp } from '../token-service/server.js';

const apps: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  resetSecretsForTests();
});

function captureStream(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return { stream, text: () => chunks.join('') };
}

function configFixture(overrides: Partial<TokenServiceConfig> = {}): TokenServiceConfig {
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
    ...overrides,
  };
}

function fakePerAgent() {
  return {
    tick: vi.fn().mockResolvedValue({ slots: 0, delivered: 0, failed: 0, skipped: 0, deleted: 0 }),
    start: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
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

  it('starts the per-agent renewer when one is injected and stops it on close', async () => {
    const perAgent = fakePerAgent();
    const app = await createTokenServiceApp({
      config: configFixture({ consoleUrl: 'http://console.example:3000' }),
      logger: false,
      renewer: fakeRenewer(),
      perAgent,
    });

    expect(perAgent.start).toHaveBeenCalledTimes(1);
    await app.close();
    expect(perAgent.stop).toHaveBeenCalledTimes(1);
  });

  it('close stops the connection renewer and the per-agent renewer together', async () => {
    const renewer = fakeRenewer();
    const perAgent = fakePerAgent();
    const app = await createTokenServiceApp({
      config: configFixture({ consoleUrl: 'http://console.example:3000' }),
      logger: false,
      renewer,
      perAgent,
    });

    await app.close();
    expect(renewer.stop).toHaveBeenCalledTimes(1);
    expect(perAgent.stop).toHaveBeenCalledTimes(1);
  });

  it('registers the loaded App private keys with the log scrubber', async () => {
    const pem = [
      '-----BEGIN PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ-scrub-sentinel',
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const { stream, text } = captureStream();
    const app = await createTokenServiceApp({
      config: { ...configFixture(), privateKeys: new Map([['pilot', pem]]) },
      logger: buildLoggerOptions('info', stream),
      renewer: fakeRenewer(),
    });
    apps.push(app);

    app.log.info({ key: pem }, 'token-service: scrub sentinel');

    const captured = text();
    expect(captured).not.toContain('scrub-sentinel');
    expect(captured).toContain('[redacted-credential]');
  });
});
