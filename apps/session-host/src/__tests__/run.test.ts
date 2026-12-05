import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';

import { run } from '../run.js';
import { AGENT_ID, captureLogs } from './helpers.js';

describe('process entry (#352)', () => {
  it('exits non-zero once on a 4410 protocol close', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    server.on('connection', (socket) => socket.close(4410, 'protocol'));
    await once(server, 'listening');
    const address = server.address();
    if (typeof address !== 'object' || address === null) {
      throw new Error('no port');
    }
    const home = mkdtempSync(join(tmpdir(), 'jukebox-run-'));
    const logs = captureLogs();
    const exit = Promise.withResolvers<number>();
    try {
      run({
        env: {
          HOME: home,
          JUKEBOX_AGENT_ID: AGENT_ID,
          JUKEBOX_CHANNEL_URL: `ws://127.0.0.1:${address.port}/agent-channel/${AGENT_ID}`,
          JUKEBOX_SESSION_COMMAND: '["opencode","acp"]',
        },
        log: logs.log,
        exit: (code) => exit.resolve(code),
      });
      await expect(exit.promise).resolves.toBe(1);
      expect(logs.lines.filter((line) => line.code === 'protocol_version_refused')).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('exits 1 with a named config code when the env is missing', () => {
    const logs = captureLogs();
    const codes: number[] = [];
    expect(() => run({ env: {}, log: logs.log, exit: (code) => codes.push(code) })).toThrow();
    expect(codes).toEqual([1]);
    expect(logs.lines[0]?.code).toBe('missing_jukebox_agent_id');
  });
});
