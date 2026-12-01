// #113 — the proxied-app surface's path vocabulary. `/apps/` is a sibling of
// `/term/`, outside `/api/*`: it is not part of the API contract, so the auth
// gate's `isApiPath` does not apply and the route owns its own authorization.
// The three-signal request check mirrors `auth/plugin.ts`'s gate: the raw
// pathname, the percent-decoded pathname and the matched route pattern — any
// one is enough, so an encoded `/%61pps/...` is still recognised as an app
// path (its 308/404 replies keep the console CSP; the `LogController`
// predicate suppresses its request line). `upstreamTarget` /
// `appsRedirectTarget` are the ONLY path translators, shared by the HTTP and
// websocket legs: they match the prefix and id on the DECODED form (an
// encoded prefix is recognised) and slice the forwarded remainder from the
// RAW path (percent-escapes reach the app intact).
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

/** `/apps/` — the prefix's decoded length (the raw prefix may be encoded). */
const PREFIX_LENGTH = APPS_PREFIX.length + 1;
const APP_PATH_PATTERN = /^\/apps\/([^/]+)(\/.*)?$/;
const APP_BARE_PATH_PATTERN = /^\/apps\/([^/]+)$/;

interface DecodedPath {
  decoded: string;
  /** decoded index → raw index (length `decoded.length + 1`). One decoded
   *  character per raw character or `%XX` escape, so the id's raw span is
   *  recoverable without re-encoding. */
  starts: number[];
}

/**
 * One pass over a raw pathname: strict `%XX` decoding (an invalid escape is
 * fail-closed `undefined`, never a partial match) with the raw index of every
 * decoded character. The prefix and id are matched on the DECODED form (so
 * `/%61pps/<id>` is `/apps/<id>`), the forwarded remainder is sliced from the
 * RAW form (so `%2F`/`%2e` reach the app byte-for-byte).
 */
function decodePath(rawPath: string): DecodedPath | undefined {
  const starts: number[] = [];
  let decoded = '';
  let index = 0;
  while (index < rawPath.length) {
    starts.push(index);
    if (rawPath[index] === '%') {
      const hex = rawPath.slice(index + 1, index + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) {
        return undefined;
      }
      decoded += String.fromCharCode(Number.parseInt(hex, 16));
      index += 3;
    } else {
      decoded += rawPath[index];
      index += 1;
    }
  }
  starts.push(rawPath.length);
  return { decoded, starts };
}

/** Splits `rawUrl` into its raw path and raw query (query kept byte-for-byte). */
function splitUrl(rawUrl: string): { rawPath: string; search: string } {
  const queryIndex = rawUrl.indexOf('?');
  return queryIndex === -1
    ? { rawPath: rawUrl, search: '' }
    : { rawPath: rawUrl.slice(0, queryIndex), search: rawUrl.slice(queryIndex) };
}

/** The RAW id span for a decoded id matched after `/apps/`; undefined only
 *  for an index the match already ruled out (kept fail-closed for the type). */
function rawIdOf(rawPath: string, decoded: DecodedPath, agentId: string): string | undefined {
  const start = decoded.starts[PREFIX_LENGTH];
  const end = decoded.starts[PREFIX_LENGTH + agentId.length];
  return start === undefined || end === undefined ? undefined : rawPath.slice(start, end);
}

/**
 * The ONLY `/apps` translator, for both legs. Splits a raw request target of
 * the form `/apps/<rawId>...` (prefix and id matched on the decoded form, so
 * a percent-encoded prefix is recognised; the raw remainder is forwarded
 * untouched). `undefined` for anything else — including an undecodable id,
 * which is fail-closed (the caller answers 404 `route_not_found` on both
 * legs).
 */
export function upstreamTarget(rawUrl: string): AppTarget | undefined {
  const { rawPath, search } = splitUrl(rawUrl);
  const decoded = decodePath(rawPath);
  if (decoded === undefined) {
    return undefined;
  }
  const match = APP_PATH_PATTERN.exec(decoded.decoded);
  if (match === null) {
    return undefined;
  }
  const agentId = match[1];
  if (agentId === undefined || agentId === '') {
    return undefined;
  }
  const remainderStart = decoded.starts[PREFIX_LENGTH + agentId.length];
  const rawId = rawIdOf(rawPath, decoded, agentId);
  if (remainderStart === undefined || rawId === undefined) {
    return undefined;
  }
  const remainder = rawPath.slice(remainderStart);
  return {
    rawId,
    agentId,
    upstreamPath: `${remainder === '' ? '/' : remainder}${search}`,
  };
}

/**
 * The `/apps/<rawId>` (no trailing slash) redirect target, from the same
 * parser vocabulary as `upstreamTarget`: `undefined` unless the raw path is
 * exactly the prefix plus one decodable, non-empty id.
 */
export function appsRedirectTarget(
  rawUrl: string,
): { rawId: string; agentId: string; search: string } | undefined {
  const { rawPath, search } = splitUrl(rawUrl);
  const decoded = decodePath(rawPath);
  if (decoded === undefined) {
    return undefined;
  }
  const match = APP_BARE_PATH_PATTERN.exec(decoded.decoded);
  const agentId = match?.[1];
  const rawId = agentId === undefined ? undefined : rawIdOf(rawPath, decoded, agentId);
  if (agentId === undefined || agentId === '' || rawId === undefined) {
    return undefined;
  }
  return { rawId, agentId, search };
}
