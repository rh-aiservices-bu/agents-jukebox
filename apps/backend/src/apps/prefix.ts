// #113 — the proxied-app surface's path vocabulary. `/apps/` is a sibling of
// `/term/`, outside `/api/*`: it is not part of the API contract, so the auth
// gate's `isApiPath` does not apply and the route owns its own authorization.
// The three-signal request check mirrors `auth/plugin.ts`'s gate: the raw
// pathname, the percent-decoded pathname and the matched route pattern — any
// one is enough, so an encoded `/%61pps/...` is still recognised as an app
// path (its 308/404 replies keep the console CSP; the `LogController`
// predicate suppresses its request line). `upstreamTarget` is the ONLY path
// translator: it strips the raw `/apps/<rawId>` prefix and forwards the raw
// remainder (query included), never decoding the percent-escapes in it.
export const APPS_PREFIX = '/apps';

/** The agent-page href: the detail route sets `appPath` to this. */
export function appPath(agentId: string): string {
  return `${APPS_PREFIX}/${encodeURIComponent(agentId)}/`;
}

/** Raw prefix check (no decoding — the decoded form is checked separately). */
export function isAppPath(path: string): boolean {
  return path === APPS_PREFIX || path.startsWith(`${APPS_PREFIX}/`);
}

function tryDecode(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * The request-style check shared by the `LogController` predicate and any
 * future console-side header hook: raw path, decoded path, or the matched
 * route pattern. Typed structurally so the pino `req` serializer and the
 * raw `LogController` callback (which receives the Fastify request) can both
 * call it.
 */
export function isAppRequest(req: {
  url: string;
  routeOptions?: { url?: string } | undefined;
}): boolean {
  let rawPath: string;
  try {
    rawPath = new URL(req.url, 'http://localhost').pathname;
  } catch {
    rawPath = req.url.split('?')[0] ?? '/';
  }
  const routeUrl = req.routeOptions?.url;
  return (
    isAppPath(rawPath) ||
    isAppPath(tryDecode(rawPath)) ||
    (routeUrl !== undefined && isAppPath(routeUrl))
  );
}

export interface AppTarget {
  /** The id exactly as matched in the raw URL — the cookie-path key and the
   *  308 Location segment (percent-escapes preserved). */
  rawId: string;
  /** The decoded id — the store lookup key. */
  agentId: string;
  /** The upstream request target: the raw remainder after `/apps/<rawId>`,
   *  query included and percent-escapes NOT decoded; `'/'` when empty. */
  upstreamPath: string;
}

/**
 * Splits a raw request target of the form `/apps/<rawId>...` (matched by
 * `^/apps/([^/]+)(/.*)?$` against the RAW url, never the decoded param).
 * `undefined` for anything else — including an undecodable id, which is
 * fail-closed (the caller answers 404 `route_not_found`).
 */
export function upstreamTarget(rawUrl: string): AppTarget | undefined {
  // The query is split off FIRST: it is not part of the id (the redirect
  // route's `/apps/<id>?x=1` must keep its query) and it rides the upstream
  // target byte-for-byte.
  const queryIndex = rawUrl.indexOf('?');
  const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  const search = queryIndex === -1 ? '' : rawUrl.slice(queryIndex);
  const match = /^\/apps\/([^/]+)(\/.*)?$/.exec(rawPath);
  const rawId = match?.[1];
  if (rawId === undefined || rawId === '') {
    return undefined;
  }
  let agentId: string;
  try {
    agentId = decodeURIComponent(rawId);
  } catch {
    return undefined;
  }
  const remainder = match?.[2] ?? '';
  const path = remainder === '' ? '/' : remainder;
  return { rawId, agentId, upstreamPath: `${path}${search}` };
}
