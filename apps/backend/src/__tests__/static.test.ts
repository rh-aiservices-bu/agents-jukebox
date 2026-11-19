import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import { isReservedPath } from '../static.js';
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
});

async function makeSpaDir(): Promise<string> {
  const parent = await makeTempDir('static-');
  const dir = join(parent, 'dist');
  await mkdir(dir, { recursive: true });
  await mkdir(join(dir, 'assets'), { recursive: true });
  await writeFile(join(dir, 'index.html'), '<!doctype html><div id="root"></div>');
  await writeFile(join(dir, 'assets', 'app-abc123.js'), 'console.log(1)');
  await writeFile(join(dir, 'favicon.svg'), '<svg></svg>');
  // Sentinel OUTSIDE the served root — a path-traversal attempt must never reach it.
  await writeFile(join(parent, 'secret.txt'), 'TOP SECRET');
  return dir;
}

describe('static SPA serving', () => {
  it('GET / serves index.html with no-cache', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir });
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/html/);
    expect(res.body).toContain('<div id="root"></div>');
    expect(res.headers['cache-control']).toBe('no-cache');
    await app.close();
  });

  it('GET /index.html serves it directly with no-cache', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir });
    const res = await app.inject({ method: 'GET', url: '/index.html' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-cache');
    await app.close();
  });

  it('GET /agents/some/deep/route falls back to index.html', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir });
    const res = await app.inject({ method: 'GET', url: '/agents/some/deep/route' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<div id="root"></div>');
    expect(res.headers['cache-control']).toBe('no-cache');
    await app.close();
  });

  it('GET /some/route?x=1 falls back to index.html (query ignored)', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir });
    const res = await app.inject({ method: 'GET', url: '/some/route?x=1' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<div id="root"></div>');
    await app.close();
  });

  it('GET /terminal/ccbox-demo falls back to index.html (not treated as reserved /term)', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir });
    const res = await app.inject({ method: 'GET', url: '/terminal/ccbox-demo' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<div id="root"></div>');
    await app.close();
  });

  it('GET /assets/app-abc123.js serves the hashed asset as immutable', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir });
    const res = await app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('javascript');
    expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    await app.close();
  });

  it('GET /favicon.svg serves it with no-cache', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir });
    const res = await app.inject({ method: 'GET', url: '/favicon.svg' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-cache');
    await app.close();
  });

  it('HEAD / returns 200', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir });
    const res = await app.inject({ method: 'HEAD', url: '/' });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('GET /assets/missing-000.js returns the unified JSON 404 (no SPA fallback for assets)', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir });
    const res = await app.inject({ method: 'GET', url: '/assets/missing-000.js' });
    expect(res.statusCode).toBe(404);
    expect((await res.json()).error.code).toBe('route_not_found');
    await app.close();
  });

  it('GET /api/nope returns the unified JSON 404', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir, auth: await testAuthDeps() });
    const res = await withSession(app)({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toMatch(/json/);
    expect((await res.json()).error.code).toBe('route_not_found');
    await app.close();
  });

  it('GET /api/nope 401s anonymously (auth gate runs before the 404 fallback)', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir, auth: await testAuthDeps() });
    const res = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('GET /api returns the unified JSON 404', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir, auth: await testAuthDeps() });
    const res = await withSession(app)({ method: 'GET', url: '/api' });
    expect(res.statusCode).toBe(404);
    expect((await res.json()).error.code).toBe('route_not_found');
    await app.close();
  });

  it('GET /term/ccbox-demo (no upgrade) returns the unified JSON 404', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir });
    const res = await app.inject({ method: 'GET', url: '/term/ccbox-demo' });
    expect(res.statusCode).toBe(404);
    expect((await res.json()).error.code).toBe('route_not_found');
    await app.close();
  });

  it('POST /some/route never falls back to the SPA', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir });
    const res = await app.inject({ method: 'POST', url: '/some/route' });
    expect(res.statusCode).toBe(404);
    expect((await res.json()).error.code).toBe('route_not_found');
    await app.close();
  });

  it('GET /api/health returns 200 even with static enabled (routes win over fallback)', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir });
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    await app.close();
  });

  it('a path-traversal attempt never reaches the sentinel file outside the root', async () => {
    const dir = await makeSpaDir();
    const app = await createApp({ staticDir: dir });
    const res = await app.inject({ method: 'GET', url: '/..%2fsecret.txt' });
    expect(res.body).not.toContain('TOP SECRET');
    await app.close();
  });

  describe('static dir absent', () => {
    it('does not throw, GET / is 404 JSON, GET /api/health is 200', async () => {
      const parent = await makeTempDir('static-absent-');
      const missing = join(parent, 'nope');
      const app = await createApp({ staticDir: missing });

      const root = await app.inject({ method: 'GET', url: '/' });
      expect(root.statusCode).toBe(404);
      expect((await root.json()).error.code).toBe('route_not_found');

      const health = await app.inject({ method: 'GET', url: '/api/health' });
      expect(health.statusCode).toBe(200);
      await app.close();
    });

    it('same behavior with no staticDir option at all', async () => {
      const app = await createApp({});
      const root = await app.inject({ method: 'GET', url: '/' });
      expect(root.statusCode).toBe(404);
      expect((await root.json()).error.code).toBe('route_not_found');

      const health = await app.inject({ method: 'GET', url: '/api/health' });
      expect(health.statusCode).toBe(200);
      await app.close();
    });
  });

  describe('isReservedPath', () => {
    it.each([
      ['/api', true],
      ['/api/x', true],
      ['/term', true],
      ['/term/x', true],
      ['/assets/x', true],
      ['/', false],
      ['/apix', false],
      ['/terminal/x', false],
      ['/termx', false],
      ['/agents', false],
    ])('%s -> %s', (pathname, expected) => {
      expect(isReservedPath(pathname)).toBe(expected);
    });
  });
});
