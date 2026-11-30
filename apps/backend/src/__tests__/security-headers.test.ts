import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import { SECURITY_HEADERS } from '../security-headers.js';
import { testAuthDeps } from './helpers/auth.js';

const tempRoots: string[] = [];

async function makeSpaDir(): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), 'headers-'));
  tempRoots.push(parent);
  const dir = join(parent, 'dist');
  await mkdir(join(dir, 'assets'), { recursive: true });
  await writeFile(join(dir, 'index.html'), '<!doctype html><div id="root"></div>');
  await writeFile(join(dir, 'assets', 'app-abc123.js'), 'console.log(1)');
  return dir;
}

afterEach(async () => {
  await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })));
  tempRoots.length = 0;
});

function expectSecurityHeaders(res: LightMyRequestResponse): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(res.headers[name], name).toBe(value);
  }
}

describe('console security headers (#266)', () => {
  // (a) the pin: the literal appears ONCE, in the test, so a policy change is
  //     a deliberate edit and the exported constant is the only runtime source.
  it('pins the policy the app sends', () => {
    expect(SECURITY_HEADERS).toEqual({
      'content-security-policy':
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
    });
  });

  it('sets every header on an API response', async () => {
    const app = await createApp();
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expectSecurityHeaders(res);
    await app.close();
  });

  it('sets every header on the SPA document when staticDir is set', async () => {
    const app = await createApp({ staticDir: await makeSpaDir() });
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/html/);
    expect(res.body).toContain('<div id="root"></div>');
    expectSecurityHeaders(res);
    await app.close();
  });

  it('sets every header on a hashed static asset', async () => {
    const app = await createApp({ staticDir: await makeSpaDir() });
    const res = await app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    expect(res.statusCode).toBe(200);
    expectSecurityHeaders(res);
    await app.close();
  });

  it('sets every header on the unified 404 (no staticDir)', async () => {
    const app = await createApp();
    const res = await app.inject({ method: 'GET', url: '/unknown' });
    expect(res.statusCode).toBe(404);
    expectSecurityHeaders(res);
    await app.close();
  });

  it('sets every header on the 404 from the SPA-enabled not-found handler', async () => {
    const app = await createApp({ staticDir: await makeSpaDir() });
    const res = await app.inject({ method: 'GET', url: '/assets/missing-000.js' });
    expect(res.statusCode).toBe(404);
    expectSecurityHeaders(res);
    await app.close();
  });

  it('sets every header on the auth gate 401', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const res = await app.inject({ method: 'GET', url: '/api/agents' });
    expect(res.statusCode).toBe(401);
    expectSecurityHeaders(res);
    await app.close();
  });
});
