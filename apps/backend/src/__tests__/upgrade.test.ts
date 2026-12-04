// #113 — the moved upgrade helpers and the ONE dispatcher: raw rejection
// shapes (including the new 409), the bounded lookup settle, and the
// listener's fail-closed rules (non-GET, unknown prefix, unparsable target,
// matched-route Origin check).
import net from 'node:net';
import { PassThrough } from 'node:stream';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentWithShares } from '../db/index.js';

import {
  AGENT_LOOKUP_TIMEOUT_MS,
  awaitUpgradeLookup,
  installUpgradeDispatcher,
  REASON_PHRASES,
  rejectUpgrade,
  type UpgradeRoute,
} from '../upgrade.js';

const apps: FastifyInstance[] = [];
const servers: net.Server[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

function parseRaw(text: string): { statusLine: string; headers: string; body: string } {
  const headEnd = text.indexOf('\r\n\r\n');
  const head = headEnd === -1 ? text : text.slice(0, headEnd);
  const body = headEnd === -1 ? '' : text.slice(headEnd + 4);
  const lineEnd = head.indexOf('\r\n');
  return {
    statusLine: lineEnd === -1 ? head : head.slice(0, lineEnd),
    headers: lineEnd === -1 ? '' : head.slice(lineEnd + 2),
    body,
  };
}

function rawSocketWrite(port: number, payload: string): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const socket = net.createConnection({ port, host: '127.0.0.1' }, () => {
      socket.write(payload);
    });
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('error', () => {});
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

describe('rejectUpgrade', () => {
  it.each([
    [400, 'Bad Request', 'bad_handshake'],
    [401, 'Unauthorized', 'unauthenticated'],
    [403, 'Forbidden', 'origin_mismatch'],
    [404, 'Not Found', 'agent_not_found'],
    [409, 'Conflict', 'agent_not_running'],
    [500, 'Internal Server Error', 'internal'],
    [502, 'Bad Gateway', 'app_unavailable'],
    [503, 'Service Unavailable', 'app_limit_reached'],
  ] as const)('answers %i %s with the constant body', (status, phrase, code) => {
    const socket = new PassThrough();
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    rejectUpgrade(socket, status, code);
    const response = parseRaw(Buffer.concat(chunks).toString('utf8'));
    expect(response.statusLine).toBe(`HTTP/1.1 ${status} ${phrase}`);
    expect(response.headers).toContain('Connection: close');
    expect(response.headers).toContain(`Content-Length: ${Buffer.byteLength(response.body)}`);
    expect(JSON.parse(response.body)).toEqual({ error: { code } });
    expect(REASON_PHRASES[status]).toBe(phrase);
  });

  it('a non-writable socket is destroyed, never written', () => {
    const socket = new PassThrough();
    const destroy = vi.spyOn(socket, 'destroy');
    socket.destroy();
    rejectUpgrade(socket, 401, 'unauthenticated');
    expect(destroy).toHaveBeenCalled();
  });
});

describe('awaitUpgradeLookup', () => {
  const found = { agent: { id: 'a' }, shares: [] } as unknown as AgentWithShares;

  it('settles done with the lookup result', async () => {
    const socket = new PassThrough();
    await expect(awaitUpgradeLookup(socket, Promise.resolve(found))).resolves.toEqual({
      kind: 'done',
      found,
    });
  });

  it('answers timeout at the 5 s deadline', async () => {
    vi.useFakeTimers();
    const socket = new PassThrough();
    const pending = awaitUpgradeLookup(socket, new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(AGENT_LOOKUP_TIMEOUT_MS - 1);
    const before = await Promise.race([pending, Promise.resolve('pending')]);
    expect(before).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ kind: 'timeout' });
  });

  it('answers gone when the socket closes first', async () => {
    const socket = new PassThrough();
    const pending = awaitUpgradeLookup(socket, new Promise(() => {}));
    socket.destroy();
    await expect(pending).resolves.toEqual({ kind: 'gone' });
  });

  it('rethrows a lookup rejection', async () => {
    const socket = new PassThrough();
    await expect(awaitUpgradeLookup(socket, Promise.reject(new Error('db down')))).rejects.toThrow(
      'db down',
    );
  });
});

describe('installUpgradeDispatcher', () => {
  async function makeApp(routes: UpgradeRoute[], allowedOrigin?: string): Promise<number> {
    const app = Fastify();
    apps.push(app);
    installUpgradeDispatcher(app, routes, allowedOrigin === undefined ? {} : { allowedOrigin });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    return Number(address.split(':').pop());
  }

  const rawUpgrade = (path: string, method = 'GET', origin?: string): string =>
    `${method} ${path} HTTP/1.1\r\nHost: console.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${origin === undefined ? '' : `Origin: ${origin}\r\n`}\r\n`;

  it('destroys a matched upgrade with a mismatching Origin', async () => {
    const handle = vi.fn();
    const port = await makeApp([{ pathPrefix: '/term/', handle }], 'https://console.test');
    const response = await rawSocketWrite(port, rawUpgrade('/term/x', 'GET', 'https://evil'));
    expect(response).toContain('HTTP/1.1 403 Forbidden');
    expect(JSON.parse(parseRaw(response).body)).toEqual({
      error: { code: 'origin_mismatch' },
    });
    expect(handle).not.toHaveBeenCalled();
  });

  it('hands a matched, origin-approved upgrade to its route with the decoded pathname', async () => {
    const seen: Array<{ pathname: string; search: string }> = [];
    const port = await makeApp(
      [
        {
          pathPrefix: '/apps/',
          handle: (_req, socket, _head, url, pathname) => {
            seen.push({ pathname, search: url.search });
            // Answer a 101 by hand so the client's close is clean.
            socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n');
          },
        },
      ],
      'https://console.test',
    );
    const response = await rawSocketWrite(port, rawUpgrade('/apps/%61x/y?q=1'));
    expect(response).toContain('HTTP/1.1 101');
    expect(seen).toEqual([{ pathname: '/apps/ax/y', search: '?q=1' }]);
  });

  it('destroys a non-GET upgrade and an unknown prefix without a response', async () => {
    const handle = vi.fn();
    const port = await makeApp([{ pathPrefix: '/term/', handle }]);
    expect(await rawSocketWrite(port, rawUpgrade('/term/x', 'POST'))).toBe('');
    expect(await rawSocketWrite(port, rawUpgrade('/other'))).toBe('');
    expect(handle).not.toHaveBeenCalled();
  });

  it('destroys an unparsable absolute-form target', async () => {
    const handle = vi.fn();
    const port = await makeApp([{ pathPrefix: '/term/', handle }]);
    const response = await rawSocketWrite(
      port,
      'GET http://[::1 HTTP/1.1\r\nHost: console.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
    );
    expect(response).toBe('');
    expect(handle).not.toHaveBeenCalled();
  });
});
