import { once } from 'node:events';

import { afterEach, describe, expect, it } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';

import { ChannelClient } from '../channel/client.js';
import { captureLogs } from './helpers.js';

const servers: WebSocketServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startServer(onConnection: (socket: WebSocket) => void): Promise<number> {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  servers.push(server);
  server.on('connection', onConnection);
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || address === null) {
    throw new Error('no port');
  }
  return address.port;
}

describe('channel client (#352)', () => {
  it('sends the provider placeholder as the handshake bearer (S18)', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    servers.push(server);
    const authorization = Promise.withResolvers<string | undefined>();
    server.on('connection', (_socket, request) => {
      authorization.resolve(request.headers.authorization);
    });
    await once(server, 'listening');
    const address = server.address();
    if (typeof address !== 'object' || address === null) {
      throw new Error('no port');
    }
    const client = new ChannelClient({
      url: `ws://127.0.0.1:${address.port}/agent-channel/a1`,
      agentId: 'a1',
      token: 'openshell:resolve:env:1_JUKEBOX_CHANNEL_TOKEN',
      log: captureLogs().log,
      handlers: { onReady: () => undefined, onFrame: () => undefined, onFatal: () => undefined },
    });
    client.start();
    await expect(authorization.promise).resolves.toBe(
      'Bearer openshell:resolve:env:1_JUKEBOX_CHANNEL_TOKEN',
    );
    client.stop();
  });

  it('accepts a resume ack with an empty hostEventId (no trim, no close)', async () => {
    const port = await startServer((socket) => {
      socket.send(
        JSON.stringify({ type: 'ack', sessionId: 's1', upTo: 0, hostEventId: '' }),
      );
    });
    const logs = captureLogs();
    const opened = Promise.withResolvers<void>();
    const client = new ChannelClient({
      url: `ws://127.0.0.1:${port}/agent-channel/a1`,
      agentId: 'a1',
      log: logs.log,
      handlers: {
        onReady: () => opened.resolve(),
        onFrame: () => undefined,
        onFatal: () => undefined,
      },
    });
    client.start();
    await opened.promise;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(logs.lines.filter((line) => line.code === 'channel_invalid_frame')).toHaveLength(0);
    expect(client.connected).toBe(true);
    client.stop();
  });

  it('treats a 4410 close as a fatal protocol refusal and logs it once', async () => {
    const port = await startServer((socket) => {
      socket.close(4410, 'protocol');
    });
    const logs = captureLogs();
    const fatal = Promise.withResolvers<string>();
    const client = new ChannelClient({
      url: `ws://127.0.0.1:${port}/agent-channel/a1`,
      agentId: 'a1',
      log: logs.log,
      handlers: {
        onReady: () => undefined,
        onFrame: () => undefined,
        onFatal: (code) => {
          fatal.resolve(code);
        },
      },
    });
    client.start();
    await expect(fatal.promise).resolves.toBe('protocol_version_refused');
    expect(logs.lines.filter((line) => line.code === 'protocol_version_refused')).toHaveLength(1);
    client.stop();
  });

  it('closes and reconnects on a frame that is not a SessionFrame', async () => {
    let connections = 0;
    const second = Promise.withResolvers<void>();
    const port = await startServer((socket) => {
      connections += 1;
      if (connections === 1) {
        socket.send('{"type":"mystery"}');
      } else {
        second.resolve();
      }
    });
    const logs = captureLogs();
    const client = new ChannelClient({
      url: `ws://127.0.0.1:${port}/agent-channel/a1`,
      agentId: 'a1',
      log: logs.log,
      handlers: {
        onReady: () => undefined,
        onFrame: () => undefined,
        onFatal: () => undefined,
      },
    });
    client.start();
    await second.promise;
    expect(logs.lines.some((line) => line.code === 'channel_invalid_frame')).toBe(true);
    client.stop();
  });
});
