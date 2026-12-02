import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';

/** Hashed Vite output (`build.assetsDir` default) — content-addressed, cache forever. */
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
/** index.html and any un-hashed root file — always revalidate (ETag/Last-Modified stay on). */
export const NO_CACHE_CONTROL = 'no-cache';

// #113 — `/apps` joins the reserved list: an unmatched `/apps/...` request
// must be the unified JSON 404, never the SPA shell (the proxied surface
// owns its own 404 bodies; a swallowed app path would answer HTML).
const RESERVED_PREFIXES = ['/api', '/term', '/apps', '/assets'] as const;

export function isReservedPath(pathname: string): boolean {
  return RESERVED_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/**
 * Serves the built SPA from `staticDir` (when it contains index.html) and installs the
 * app-wide not-found handler: GET/HEAD on a non-reserved path → index.html (SPA fallback);
 * everything else → 404 { error: { code: 'route_not_found', message } }.
 * An absent dir (dev, tests) disables static serving only — never throws.
 */
export function registerStatic(app: FastifyInstance, staticDir: string | undefined): void {
  const spaEnabled = staticDir !== undefined && existsSync(join(staticDir, 'index.html'));
  if (spaEnabled) {
    const root = staticDir;
    app.register(fastifyStatic, {
      root,
      prefix: '/',
      // Explicit defence in depth: the plugin default is 'allow', which
      // would serve a dotfile that happens to sit under a custom STATIC_DIR.
      dotfiles: 'ignore',
      cacheControl: false, // Cache-Control is owned by setHeaders below
      setHeaders: (reply, filePath) => {
        const rel = relative(root, filePath);
        reply.header(
          'cache-control',
          rel.startsWith(`assets${sep}`) ? IMMUTABLE_CACHE_CONTROL : NO_CACHE_CONTROL,
        );
      },
    });
  }
  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split('?', 1)[0] ?? '/';
    if (
      spaEnabled &&
      (request.method === 'GET' || request.method === 'HEAD') &&
      !isReservedPath(pathname)
    ) {
      return reply.code(200).sendFile('index.html');
    }
    return reply.code(404).send({
      error: { code: 'route_not_found', message: `route ${request.method} ${pathname} not found` },
    });
  });
}
