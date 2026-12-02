import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { type CreateAppOptions, createApp } from '../app.js';
import { isReservedPath } from '../static.js';
import { testAuthDeps, withSession } from './helpers/auth.js';

const tempRoots: string[] = [];
const apps: FastifyInstance[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  // Close first: a still-open static handler can hold a file descriptor
  // under the temp root on some platforms.
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeApp(options: CreateAppOptions = {}): Promise<FastifyInstance> {
  const app = await createApp(options);
  apps.push(app);
  return app;
}

async function makeSpaApp(
  options: Omit<CreateAppOptions, 'staticDir'> = {},
): Promise<FastifyInstance> {
  return makeApp({ ...options, staticDir: await makeSpaDir() });
}

async function makeSpaDir(): Promise<string> {
  const parent = await makeTempDir('static-');
  const dir = join(parent, 'dist');
  await mkdir(dir, { recursive: true });
  await mkdir(join(dir, 'assets'), { recursive: true });
  await writeFile(join(dir, 'index.html'), '<!doctype html><div id="root"></div>');
  await writeFile(join(dir, 'assets', 'app-abc123.js'), 'console.log(1)');
  await writeFile(join(dir, 'favicon.svg'), '<svg></svg>');
  await writeFile(join(dir, 'assets', '.env'), 'ASSET_DOTFILE_SECRET');
  await writeFile(join(dir, '.env'), 'ROOT_DOTFILE_SECRET');
  // Sentinel OUTSIDE the served root — a path-traversal attempt must never reach it.
  await writeFile(join(parent, 'secret.txt'), 'TOP SECRET');
  return dir;
}

/**
 * GETs `rawPath` byte-for-byte over a real socket. `fetch`, `undici` and
 * `inject` all run the URL through `new URL()` first, which folds `%2e%2e`
 * segments; this helper does not, so the server sees the raw escaping.
 */
function rawGet(base: string, rawPath: string): Promise<{ status: number; body: string }> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname, port, path: rawPath, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('static SPA serving', () => {
  it('GET / serves index.html with no-cache', async () => {
    const app = await makeSpaApp();
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/html/);
    expect(res.body).toContain('<div id="root"></div>');
    expect(res.headers['cache-control']).toBe('no-cache');
  });

  it('GET /index.html serves it directly with no-cache', async () => {
    const app = await makeSpaApp();
    const res = await app.inject({ method: 'GET', url: '/index.html' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-cache');
  });

  it('GET /agents/some/deep/route falls back to index.html', async () => {
    const app = await makeSpaApp();
    const res = await app.inject({ method: 'GET', url: '/agents/some/deep/route' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<div id="root"></div>');
    expect(res.headers['cache-control']).toBe('no-cache');
  });

  it('GET /some/route?x=1 falls back to index.html (query ignored)', async () => {
    const app = await makeSpaApp();
    const res = await app.inject({ method: 'GET', url: '/some/route?x=1' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<div id="root"></div>');
  });

  it('GET /terminal/ccbox-demo falls back to index.html (not treated as reserved /term)', async () => {
    const app = await makeSpaApp();
    const res = await app.inject({ method: 'GET', url: '/terminal/ccbox-demo' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<div id="root"></div>');
  });

  it('GET /assets/app-abc123.js serves the hashed asset as immutable', async () => {
    const app = await makeSpaApp();
    const res = await app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('javascript');
    expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('GET /favicon.svg serves it with no-cache', async () => {
    const app = await makeSpaApp();
    const res = await app.inject({ method: 'GET', url: '/favicon.svg' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-cache');
  });

  it('HEAD / returns 200', async () => {
    const app = await makeSpaApp();
    const res = await app.inject({ method: 'HEAD', url: '/' });
    expect(res.statusCode).toBe(200);
  });

  it('GET /assets/missing-000.js returns the unified JSON 404 (no SPA fallback for assets)', async () => {
    const app = await makeSpaApp();
    const res = await app.inject({ method: 'GET', url: '/assets/missing-000.js' });
    expect(res.statusCode).toBe(404);
    expect((await res.json()).error.code).toBe('route_not_found');
  });

  it('GET /assets/.env is a JSON 404 (dotfiles ignored), never the file', async () => {
    const app = await makeSpaApp();
    const res = await app.inject({ method: 'GET', url: '/assets/.env' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toContain('application/json');
    expect((await res.json()).error.code).toBe('route_not_found');
    expect(res.body).not.toContain('ASSET_DOTFILE_SECRET');
  });

  it('GET /.env falls back to the SPA shell, never the dotfile', async () => {
    const app = await makeSpaApp();
    const res = await app.inject({ method: 'GET', url: '/.env' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).not.toContain('ROOT_DOTFILE_SECRET');
  });

  it('GET /api/nope returns the unified JSON 404', async () => {
    const app = await makeSpaApp({ auth: await testAuthDeps() });
    const res = await withSession(app)({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toMatch(/json/);
    expect((await res.json()).error.code).toBe('route_not_found');
  });

  it('GET /api/nope 401s anonymously (auth gate runs before the 404 fallback)', async () => {
    const app = await makeSpaApp({ auth: await testAuthDeps() });
    const res = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(401);
  });

  it('GET /api returns the unified JSON 404', async () => {
    const app = await makeSpaApp({ auth: await testAuthDeps() });
    const res = await withSession(app)({ method: 'GET', url: '/api' });
    expect(res.statusCode).toBe(404);
    expect((await res.json()).error.code).toBe('route_not_found');
  });

  it('GET /apps/... never falls back to the SPA shell (#113 reserved prefix)', async () => {
    const app = await makeSpaApp();
    const response = await app.inject({ method: 'GET', url: '/apps/deadbeef/assets/x.js' });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.json()).toEqual({
      error: { code: 'route_not_found', message: expect.any(String) },
    });
    const bare = await app.inject({ method: 'GET', url: '/apps' });
    expect(bare.statusCode).toBe(404);
    expect(bare.headers['content-type']).toContain('application/json');
  });

  it('GET /term/ccbox-demo (no upgrade) returns the unified JSON 404', async () => {
    const app = await makeSpaApp();
    const res = await app.inject({ method: 'GET', url: '/term/ccbox-demo' });
    expect(res.statusCode).toBe(404);
    expect((await res.json()).error.code).toBe('route_not_found');
  });

  it('POST /some/route never falls back to the SPA', async () => {
    const app = await makeSpaApp();
    const res = await app.inject({ method: 'POST', url: '/some/route' });
    expect(res.statusCode).toBe(404);
    expect((await res.json()).error.code).toBe('route_not_found');
  });

  it('GET /api/health returns 200 even with static enabled (routes win over fallback)', async () => {
    const app = await makeSpaApp();
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  // Statuses are part of the contract: a 200 must be the SPA shell, never a
  // file outside the root. Verified on fastify 5.12.5 + @fastify/static
  // 10.1.5; a dependency bump that changes these must re-justify them.
  it.each<[string, number, string]>([
    // The encoded separator is not decoded to a path separator: the segment
    // looks like a dotfile, is ignored, and the SPA fallback answers.
    ['/..%2fsecret.txt', 200, 'text/html'],
    // Non-leading ".." variants on non-reserved paths: SPA fallback only.
    ['/agents/..%2f..%2fsecret.txt', 200, 'text/html'],
    // This row pins light-my-request URL normalization, not wire behavior:
    // inject runs the URL through new URL(), which folds the %2e%2e segments,
    // so fastify receives a plain "/secret.txt" and the SPA fallback answers.
    // The no-sentinel property still holds (and the harness normalization is
    // what a browser/fetch does too). The raw bytes take the plugin's own
    // non-leading-dot-dot guard on a real socket — see the test below.
    ['/assets/%2e%2e/%2e%2e/secret.txt', 200, 'text/html'],
    // Reserved /assets prefix: the unified JSON 404, never a fallback.
    ['/assets/..%2fsecret.txt', 404, 'application/json'],
    ['/assets/..%2f..%2fsecret.txt', 404, 'application/json'],
    // Non-leading ".." plus a backslash: the plugin's non-canonical guard.
    ['/assets/%2e%2e%5csecret.txt', 403, 'application/json'],
  ])('%s -> %i, never the sentinel outside the root', async (url, status, type) => {
    const app = await makeSpaApp();
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(status);
    expect(res.headers['content-type']).toContain(type);
    expect(res.body).not.toContain('TOP SECRET');
  });

  it('a real socket 403s the raw %2e%2e escaping the inject row normalizes', async () => {
    const app = await makeSpaApp();
    const base = await app.listen({ port: 0, host: '127.0.0.1' });
    const res = await rawGet(base, '/assets/%2e%2e/%2e%2e/secret.txt');
    // Same raw bytes as the row above; without light-my-request's URL folding
    // the plugin's non-leading-dot-dot guard rejects before any filesystem
    // lookup, so the answer differs from the injected 200.
    expect(res.status).toBe(403);
    expect(res.body).not.toContain('TOP SECRET');
  });

  describe('static dir absent', () => {
    it('does not throw, GET / is 404 JSON, GET /api/health is 200', async () => {
      const parent = await makeTempDir('static-absent-');
      const missing = join(parent, 'nope');
      const app = await makeApp({ staticDir: missing });

      const root = await app.inject({ method: 'GET', url: '/' });
      expect(root.statusCode).toBe(404);
      expect((await root.json()).error.code).toBe('route_not_found');

      const health = await app.inject({ method: 'GET', url: '/api/health' });
      expect(health.statusCode).toBe(200);
    });

    it('same behavior with no staticDir option at all', async () => {
      const app = await makeApp();
      const root = await app.inject({ method: 'GET', url: '/' });
      expect(root.statusCode).toBe(404);
      expect((await root.json()).error.code).toBe('route_not_found');

      const health = await app.inject({ method: 'GET', url: '/api/health' });
      expect(health.statusCode).toBe(200);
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
