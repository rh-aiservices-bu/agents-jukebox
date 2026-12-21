// #113 — the proxied-app transport (decision 5). `node:https` + `ws`, both
// already dependencies (decision 5a: `@fastify/http-proxy` cannot express
// session-cookie filtering, `Set-Cookie` path forcing, per-request upgrade
// authorization against the console JWT, or the Host/SNI split; and adding
// it plus `@fastify/websocket` would be a new lockfile entry, which this
// issue's non-goals exclude).
//
// Invariants (security add-on):
//  - The TCP authority is ALWAYS `config.gateway` — the endpoint view only
//    supplies the TLS SNI and the routing `Host`, both BARE hostnames (the
//    cert SANs are DNS names; `URL.host` would carry `:8080` and fail
//    altname validation).
//  - `rejectUnauthorized` is always true; `ca` is `config.caCert` when set,
//    else omitted so the system pool applies (a handshake the trust cannot
//    satisfy surfaces as 502, never an unverified dial).
//  - The console session cookie (`aj_session`) and the OAuth state cookie
//    never leave the console, on either leg.
//  - Every `Set-Cookie` is forced into `/apps/<rawId>/` (browsers match
//    cookie paths against the RAW URL) and loses `Domain`; the one exception
//    is a `__Host-` cookie, which browsers reject unless `Path=/` and no
//    `Domain`, so it keeps `Path=/` (see `rewriteSetCookie`).
//  - Bytes pass through verbatim: no decompression, no content-length
//    recomputation; a 3xx is relayed, never followed.
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { WebSocket, WebSocketServer } from 'ws';
import { CONSOLE_COOKIE_LOWER_SET } from '../auth/session.js';
import { APP_PROXY_DEFAULTS, type BackendConfig } from '../config.js';
import type { ServiceEndpointView } from '../gateway/client.js';
import { rejectUpgrade } from '../upgrade.js';
import { APPS_PREFIX } from './prefix.js';

const HOP_BY_HOP: Record<string, true> = {
  connection: true,
  'keep-alive': true,
  'proxy-authenticate': true,
  'proxy-authorization': true,
  'proxy-connection': true,
  te: true,
  trailer: true,
  'transfer-encoding': true,
  upgrade: true,
};

/** A browser-facing cookie header with the console's own cookies removed.
 *  Exported for the unit-pinned filtering rule. */
export function filterRequestCookie(header: string | string[] | undefined): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  const merged = Array.isArray(header) ? header.join('; ') : header;
  const kept = merged
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => {
      if (pair.length === 0) return false;
      const name = (pair.split('=', 1)[0] ?? '').trim().toLowerCase();
      return !CONSOLE_COOKIE_LOWER_SET.has(name);
    });
  return kept.length === 0 ? undefined : kept.join('; ');
}

/** Every app cookie lands under the agent prefix, with `Domain` deleted —
 *  never the app's own Path (cookie tossing) and never another agent's
 *  prefix. `cookiePath` is built from the RAW matched id.
 *
 *  `__Host-` cookies are the one exception: browsers reject them unless
 *  `Path=/` and no `Domain`, so forcing the agent prefix would silently drop
 *  the app's session. They keep the required `Path=/` (still `Domain`-free),
 *  which makes them visible to every sibling `/apps/...` prefix — an accepted
 *  cross-app residual (api.md § Proxied app); renaming in the proxy would
 *  break the app's own reads.
 *
 *  #634 — an app MUST NOT set or overwrite a console cookie (plain or
 *  `__Host-`): such Set-Cookie headers are dropped instead of forwarded. */
export function rewriteSetCookie(values: readonly string[], cookiePath: string): string[] {
  return values
    .filter((value) => {
      const head = (value.split(';')[0] ?? '').trim();
      const name = (head.split('=', 1)[0] ?? '').trim().toLowerCase();
      return !CONSOLE_COOKIE_LOWER_SET.has(name);
    })
    .map((value) => {
      const segments = value.split(';');
      const head = (segments[0] ?? '').trim();
      const name = (head.split('=', 1)[0] ?? '').trim();
      const forcedPath = name.startsWith('__Host-') ? 'Path=/' : `Path=${cookiePath}`;
      const attributes = segments
        .slice(1)
        .map((segment) => segment.trim())
        .filter(
          (segment) =>
            segment.length > 0 && !/^path\s*=/i.test(segment) && !/^domain\s*=/i.test(segment),
        );
      return [`${head}; ${forcedPath}`, ...attributes].join('; ');
    });
}

/**
 * A `ws.close`-safe code: 1005/1006/1015 and anything outside 1000-4999
 * cannot be passed to `close` (it throws); they become 1000.
 */
export function safeCloseCode(code: number): number {
  if (!Number.isInteger(code) || code < 1000 || code > 4999) {
    return 1000;
  }
  return code === 1005 || code === 1006 || code === 1015 ? 1000 : code;
}

function forwardedProto(publicOrigin: string | undefined): string {
  if (publicOrigin !== undefined) {
    try {
      const protocol = new URL(publicOrigin).protocol;
      if (protocol !== '') return protocol.slice(0, -1);
    } catch {
      // fall through to https
    }
  }
  return 'https';
}

/** The upstream request headers: hop-by-hop dropped, `Host` replaced with
 *  the bare service hostname, the console cookies filtered out, and the
 *  `X-Forwarded-*` set (`X-Forwarded-Prefix` is the stripped base path). */
function forwardedRequestHeaders(input: {
  headers: IncomingHttpHeaders;
  endpointHost: string;
  publicOrigin: string | undefined;
  rawId: string;
  remoteAddress: string | undefined;
}): Record<string, string | string[] | number> {
  const out: Record<string, string | string[] | number> = {};
  const consoleHost = input.headers.host;
  for (const [name, value] of Object.entries(input.headers)) {
    if (typeof value !== 'string' && !Array.isArray(value)) continue;
    const lower = name.toLowerCase();
    if (lower === 'host' || HOP_BY_HOP[lower] === true) continue;
    if (lower === 'cookie') {
      const filtered = filterRequestCookie(value);
      if (filtered !== undefined) out.cookie = filtered;
      continue;
    }
    // The ws handshake headers are `ws`'s own (key/version/extensions) or
    // its subprotocol negotiation; never echoed upstream.
    if (lower.startsWith('sec-websocket-')) continue;
    out[lower] = value;
  }
  out.host = input.endpointHost;
  if (input.remoteAddress !== undefined) {
    out['x-forwarded-for'] = input.remoteAddress;
  }
  if (consoleHost !== undefined) {
    out['x-forwarded-host'] = consoleHost;
  }
  out['x-forwarded-proto'] = forwardedProto(input.publicOrigin);
  out['x-forwarded-prefix'] = `${APPS_PREFIX}/${input.rawId}`;
  return out;
}

function gatewayAuthority(config: Pick<BackendConfig, 'gateway'>): { host: string; port: number } {
  const url = new URL(config.gateway);
  return { host: url.hostname, port: url.port === '' ? 443 : Number(url.port) };
}

function responseHeaders(
  headers: IncomingHttpHeaders,
  cookiePath: string,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== 'string' && !Array.isArray(value)) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP[lower] === true) continue;
    if (lower === 'set-cookie') {
      out['set-cookie'] = rewriteSetCookie(Array.isArray(value) ? value : [value], cookiePath);
      continue;
    }
    out[lower] = value;
  }
  return out;
}

const UPSTREAM_UNAVAILABLE = {
  error: { code: 'app_unavailable', message: 'the app upstream is unavailable' },
} as const;
const UPSTREAM_TIMEOUT = {
  error: { code: 'app_unavailable', message: 'the app upstream timed out' },
} as const;

export interface ForwardHttpInput {
  req: FastifyRequest;
  reply: FastifyReply;
  endpoint: ServiceEndpointView;
  /** The raw remainder after `/apps/<rawId>` (query included, undecoded). */
  upstreamPath: string;
  rawId: string;
  publicOrigin?: string;
  config: Pick<BackendConfig, 'gateway' | 'caCert' | 'appProxy'>;
}

/**
 * Forwards one HTTP request to the exposed service and streams the answer
 * back. Pre-hijack failures answer the constant 502/504 bodies; once the
 * upstream answered, the reply is hijacked (`onSend`/serialization never
 * run — the proxied response carries only the app's own headers).
 */
export async function forwardHttp(input: ForwardHttpInput): Promise<void> {
  const { req, reply, endpoint, upstreamPath, config } = input;
  const appProxy = config.appProxy ?? APP_PROXY_DEFAULTS;
  const authority = gatewayAuthority(config);
  const upstreamOptions: RequestOptions & { ALPNProtocols: string[] } = {
    host: authority.host,
    port: authority.port,
    method: req.method,
    path: upstreamPath,
    headers: forwardedRequestHeaders({
      headers: req.headers,
      endpointHost: endpoint.hostname,
      publicOrigin: input.publicOrigin,
      rawId: input.rawId,
      remoteAddress: req.socket.remoteAddress,
    }),
    servername: endpoint.hostname,
    rejectUnauthorized: true,
    // 8080 also carries gRPC/h2: pin HTTP/1.1 (the field is a tls
    // ConnectionOptions member, absent from the typed https.RequestOptions).
    ALPNProtocols: ['http/1.1'],
    ...(config.caCert !== undefined ? { ca: config.caCert } : {}),
  };
  const upstream = httpsRequest(upstreamOptions);
  let timedOut = false;
  upstream.setTimeout(appProxy.upstreamTimeoutMs, () => {
    timedOut = true;
    upstream.destroy();
  });
  // The response (or the failure) — listeners attached BEFORE the body is
  // piped, so a connect failure settles here instead of becoming an
  // unhandled `'error'`.
  const settled = new Promise<IncomingMessage | undefined>((resolve) => {
    upstream.once('response', (res) => resolve(res));
    upstream.once('error', () => resolve(undefined));
  });
  let response: IncomingMessage | undefined;
  upstream.on('error', () => {
    response?.destroy();
  });
  req.raw.once('error', () => upstream.destroy());
  req.raw.pipe(upstream);
  response = await settled;
  if (response === undefined) {
    // The request body may still be arriving; stop forwarding it and
    // drain it so the client's upload can finish into the reply.
    req.raw.unpipe(upstream);
    req.raw.resume();
    if (timedOut) {
      reply.code(504).send(UPSTREAM_TIMEOUT);
    } else {
      reply.code(502).send(UPSTREAM_UNAVAILABLE);
    }
    return;
  }

  const status = response.statusCode ?? 502;
  reply.hijack();
  try {
    reply.raw.writeHead(
      status,
      responseHeaders(response.headers, `${APPS_PREFIX}/${input.rawId}/`),
    );
    reply.raw.flushHeaders();
  } catch {
    // Node rejects an invalid header name/value from the upstream. The
    // reply is already claimed — destroying it is the only safe answer.
    response.destroy();
    reply.raw.destroy();
    return;
  }
  if (req.method === 'HEAD' || status === 204 || status === 304) {
    response.resume();
    reply.raw.end();
    return;
  }
  try {
    await pipeline(response, reply.raw);
  } catch {
    response.destroy();
    reply.raw.destroy();
  }
}

function parseProtocols(value: string | string[] | undefined): string[] {
  if (value === undefined) {
    return [];
  }
  const raw = Array.isArray(value) ? value.join(',') : value;
  return raw
    .split(',')
    .map((protocol) => protocol.trim())
    .filter((protocol) => protocol.length > 0);
}

/** The /term watermark, mirrored: once the target has this much queued the
 *  relay drops the frame instead of growing the console's heap without bound.
 *  `ws` queues every `send` while the peer is not draining, so a stalled app
 *  (or browser) plus a chatty peer would otherwise be an OOM on the single
 *  replica. Policy: drop, never queue — TCP flow control resumes the stream
 *  once the target drains, and the per-frame `maxPayload` bounds the rest. */
export const RELAY_BACKPRESSURE_BYTES = 1_048_576;

/** Frame relay between the browser socket and the upstream socket: payload
 *  kinds preserved, ping/pong forwarded, close codes mapped through
 *  `safeCloseCode`, either side's error closing the other with 1011, and a
 *  data frame dropped when its target is backpressured (above). */
export function relayFrames(browser: WebSocket, upstream: WebSocket): void {
  const forward = (target: WebSocket, data: WebSocket.RawData, isBinary: boolean): void => {
    if (target.readyState !== target.OPEN) return;
    if (target.bufferedAmount >= RELAY_BACKPRESSURE_BYTES) return; // drop, never queue
    target.send(data, { binary: isBinary });
  };
  browser.on('message', (data, isBinary) => forward(upstream, data, isBinary));
  upstream.on('message', (data, isBinary) => forward(browser, data, isBinary));
  const forwardControl = (target: WebSocket, data: Buffer, method: 'ping' | 'pong'): void => {
    if (target.readyState !== target.OPEN) return;
    if (target.bufferedAmount >= RELAY_BACKPRESSURE_BYTES) return;
    if (method === 'ping') target.ping(data);
    else target.pong(data);
  };
  browser.on('ping', (data) => forwardControl(upstream, data, 'ping'));
  upstream.on('ping', (data) => forwardControl(browser, data, 'ping'));
  browser.on('pong', (data) => forwardControl(upstream, data, 'pong'));
  upstream.on('pong', (data) => forwardControl(browser, data, 'pong'));
  const closePeer = (peer: WebSocket, code: number, reason: Buffer): void => {
    try {
      peer.close(safeCloseCode(code), reason);
    } catch {
      peer.terminate();
    }
  };
  browser.on('close', (code, reason) => closePeer(upstream, code, reason));
  upstream.on('close', (code, reason) => closePeer(browser, code, reason));
  browser.on('error', () => {
    try {
      upstream.close(1011);
    } catch {
      upstream.terminate();
    }
  });
  upstream.on('error', () => {
    try {
      browser.close(1011);
    } catch {
      browser.terminate();
    }
  });
}

/** `ws`'s own client-key grammar (`websocket-server.js`): a 16-byte nonce in
 *  base64. Mirrored here so a malformed handshake is refused before the
 *  dial, not after it. */
const CLIENT_KEY_PATTERN = /^[+/0-9A-Za-z]{22}==$/;

/**
 * The client upgrade handshake `ws.handleUpgrade` requires. Validating it
 * BEFORE the upstream dial is what keeps a malformed request from costing a
 * TLS+WS connection to the gateway (and from racing the callback that owns
 * the upstream socket's lifetime). `Upgrade` is matched case-insensitively
 * (Node emits `'upgrade'` for any upgrade token); the version/value checks
 * mirror `ws` itself.
 */
export function isValidClientHandshake(req: IncomingMessage): boolean {
  const upgrade = req.headers.upgrade;
  if (typeof upgrade !== 'string' || upgrade.toLowerCase() !== 'websocket') {
    return false;
  }
  const version = req.headers['sec-websocket-version'];
  if (version !== '13' && version !== '8') {
    return false;
  }
  const key = req.headers['sec-websocket-key'];
  return typeof key === 'string' && CLIENT_KEY_PATTERN.test(key);
}

export interface ForwardUpgradeInput {
  req: IncomingMessage;
  socket: Duplex;
  head: Buffer;
  endpoint: ServiceEndpointView;
  upstreamPath: string;
  rawId: string;
  publicOrigin?: string;
  config: Pick<BackendConfig, 'gateway' | 'caCert' | 'appProxy'>;
  /** Called with the accepted browser socket after the upstream handshake
   *  (revocation registration + cap tracking). */
  onOpen: (ws: WebSocket) => void;
}

/**
 * Dials the same exposure endpoint over `wss`, then completes a
 * per-connection handshake with the browser echoing ONLY the upstream's
 * chosen subprotocol. Any handshake failure is a raw 502 before the
 * browser's upgrade completes; nothing here throws (the listener is
 * outside Fastify — an uncaught throw would kill the process).
 *
 * Upstream lifetime: the browser socket is the anchor. Until the browser
 * handshake completes (`ws.handleUpgrade` invoked its callback), a browser
 * close terminates the upstream, and `handleUpgrade` returning WITHOUT
 * invoking it (bad key/version/`Upgrade`, or a socket that died after the
 * pre-dial check) terminates it too — `ws` returns silently on those paths,
 * so without this the already-open upstream would leak, untracked and
 * uncapped. The client handshake is validated before the dial so the
 * malformed cases cost no connection at all.
 */
export function forwardUpgrade(input: ForwardUpgradeInput): void {
  const { req, socket, head, endpoint, upstreamPath, config } = input;
  if (!isValidClientHandshake(req)) {
    rejectUpgrade(socket, 400, 'bad_handshake');
    return;
  }
  const appProxy = config.appProxy ?? APP_PROXY_DEFAULTS;
  const authority = gatewayAuthority(config);
  // TCP always targets the gateway; the service hostname rides the SNI and
  // the Host header (in-cluster the service host does not resolve).
  const dialUrl = `wss://${authority.host}:${authority.port}${upstreamPath}`;
  const forwarded = forwardedRequestHeaders({
    headers: req.headers,
    endpointHost: endpoint.hostname,
    publicOrigin: input.publicOrigin,
    rawId: input.rawId,
    remoteAddress: req.socket.remoteAddress,
  });
  // `ws` types its handshake headers as string-valued.
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(forwarded)) {
    headers[name] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  // `ws` forwards its options to `https.request`, which accepts `servername`
  // (SNI) — not listed on the ws type, hence the assertion.
  const wsOptions = {
    headers,
    servername: endpoint.hostname,
    rejectUnauthorized: true,
    handshakeTimeout: appProxy.upstreamTimeoutMs,
    maxPayload: appProxy.wsMaxPayloadBytes,
    perMessageDeflate: false,
    ...(config.caCert !== undefined ? { ca: config.caCert } : {}),
  } as NonNullable<ConstructorParameters<typeof WebSocket>[2]> & { servername: string };
  let upstream: WebSocket;
  try {
    upstream = new WebSocket(
      dialUrl,
      parseProtocols(req.headers['sec-websocket-protocol']),
      wsOptions,
    );
  } catch {
    rejectUpgrade(socket, 502, 'app_unavailable');
    return;
  }
  /** True once `relayFrames` owns both sockets (later closes are relayed). */
  let relayed = false;
  const dropUpstream = (): void => {
    if (relayed) return;
    try {
      upstream.terminate();
    } catch {
      // already gone
    }
  };
  // The browser can vanish at any point during the dial/handshake: the
  // upstream must not outlive it. Removed once `relayFrames` owns the pair.
  socket.once('close', dropUpstream);
  let handshakeSettled = false;
  const failHandshake = (): void => {
    if (handshakeSettled) return;
    handshakeSettled = true;
    dropUpstream();
    rejectUpgrade(socket, 502, 'app_unavailable');
  };
  upstream.once('unexpected-response', (_request, response) => {
    response.resume();
    failHandshake();
  });
  upstream.once('error', failHandshake);
  upstream.once('open', () => {
    handshakeSettled = true;
    // A socket that died after the pre-dial check (or during the dial) has
    // no browser to finish the handshake with: nothing may keep the upstream.
    if (socket.destroyed || !socket.writable) {
      socket.off('close', dropUpstream);
      dropUpstream();
      socket.destroy();
      return;
    }
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: appProxy.wsMaxPayloadBytes,
      // Echo only what the upstream chose; `false` = no subprotocol.
      handleProtocols: () => upstream.protocol || false,
    });
    let upgraded = false;
    wss.handleUpgrade(req, socket, head, (browser) => {
      upgraded = true;
      relayed = true;
      socket.off('close', dropUpstream);
      input.onOpen(browser);
      relayFrames(browser, upstream);
    });
    if (!upgraded) {
      // The callback did not run — `ws` rejected the browser handshake
      // itself (it already answered/destroyed the socket).
      socket.off('close', dropUpstream);
      dropUpstream();
      socket.destroy();
    }
  });
}
