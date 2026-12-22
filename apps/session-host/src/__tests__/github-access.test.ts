// #639 — the sandbox-side GitHub access relay. Real unix sockets in a
// throwaway home; the frame exchange is asserted against a fake send().
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionFrame } from '@agents-jukebox/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GITHUB_ACCESS_REQUEST_TIMEOUT_MS,
  GITHUB_ACCESS_SOCKET_DIR,
  GITHUB_ACCESS_SOCKET_NAME,
  GithubAccessRelay,
} from '../github-access.js';
import type { CapturedLogs } from './helpers.js';
import { captureLogs } from './helpers.js';

function createFixture(requestTimeoutMs?: number): {
  home: string;
  frames: SessionFrame[];
  relay: GithubAccessRelay;
  logs: CapturedLogs;
  socketPath: string;
  cleanup(): void;
} {
  const home = mkdtempSync(join(tmpdir(), 'jukebox-gh-access-'));
  const frames: SessionFrame[] = [];
  const logs = captureLogs();
  const relay = new GithubAccessRelay({
    home,
    send: (frame) => frames.push(frame),
    log: logs.log,
    ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
  });
  return {
    home,
    frames,
    relay,
    logs,
    socketPath: join(home, GITHUB_ACCESS_SOCKET_DIR, GITHUB_ACCESS_SOCKET_NAME),
    cleanup: () => {
      relay.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

function ask(socketPath: string, line: string): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>();
  const socket = createConnection(socketPath);
  let out = '';
  socket.on('connect', () => socket.write(line));
  socket.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  socket.on('close', () => resolve(out));
  socket.on('error', () => resolve(out)); // harness teardown mid-connect
  return promise;
}

async function waitForRequest(
  frames: SessionFrame[],
): Promise<Extract<SessionFrame, { type: 'github_access_request' }>> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const request = frames.find((frame) => frame.type === 'github_access_request');
    if (request?.type === 'github_access_request') {
      return request;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('no github_access_request frame sent');
}

describe('GithubAccessRelay (#639)', () => {
  const fixtures: Array<{ cleanup(): void }> = [];
  afterEach(() => {
    for (const f of fixtures.splice(0)) {
      f.cleanup();
    }
  });

  it('listens on a private socket under the home; directory 0700, socket 0600', async () => {
    const f = createFixture();
    fixtures.push(f);
    await f.relay.listen();
    expect(statSync(join(f.home, GITHUB_ACCESS_SOCKET_DIR)).mode & 0o777).toBe(0o700);
    expect(statSync(f.socketPath).mode & 0o777).toBe(0o600);
  });

  it('relays owner/repo over the channel and answers allowed on the socket', async () => {
    const f = createFixture();
    fixtures.push(f);
    await f.relay.listen();
    const asking = ask(f.socketPath, 'github-access-request v1 owner/repo\n');
    const request = await waitForRequest(f.frames);
    expect(request).toMatchObject({ repository: 'owner/repo' });
    expect(
      f.relay.handleFrame({
        type: 'github_access_reply',
        requestId: request.requestId,
        state: 'pending',
      }),
    ).toBe(true);
    // A duplicate/stale reply for another id is consumed silently.
    expect(
      f.relay.handleFrame({
        type: 'github_access_reply',
        requestId: '00000000-0000-4000-8000-000000000099',
        state: 'allowed',
      }),
    ).toBe(true);
    expect(
      f.relay.handleFrame({
        type: 'github_access_reply',
        requestId: request.requestId,
        state: 'allowed',
      }),
    ).toBe(true);
    await expect(asking).resolves.toBe('github-access-reply v1 allowed\n');
    // Invariant 9: neither the repository nor the id reaches a log line.
    expect(JSON.stringify(f.logs.lines)).not.toContain('owner/repo');
    expect(JSON.stringify(f.logs.lines)).not.toContain(request.requestId);
  });

  it('answers refused <resolution> for every non-allowed terminal state', async () => {
    for (const state of [
      'needs_grant',
      'not_in_installation',
      'app_not_installed',
      'waiting_for_org_owner',
      'not_possible',
    ] as const) {
      const f = createFixture();
      fixtures.push(f);
      await f.relay.listen();
      const asking = ask(f.socketPath, 'github-access-request v1 owner/repo\n');
      const request = await waitForRequest(f.frames);
      f.relay.handleFrame({ type: 'github_access_reply', requestId: request.requestId, state });
      await expect(asking).resolves.toBe(`github-access-reply v1 refused ${state}\n`);
    }
  });

  it('keeps waiting while the console answers pending', async () => {
    const f = createFixture();
    fixtures.push(f);
    await f.relay.listen();
    const asking = ask(f.socketPath, 'github-access-request v1 owner/repo\n');
    const request = await waitForRequest(f.frames);
    f.relay.handleFrame({
      type: 'github_access_reply',
      requestId: request.requestId,
      state: 'pending',
    });
    f.relay.handleFrame({
      type: 'github_access_reply',
      requestId: request.requestId,
      state: 'pending',
    });
    f.relay.handleFrame({
      type: 'github_access_reply',
      requestId: request.requestId,
      state: 'allowed',
    });
    await expect(asking).resolves.toBe('github-access-reply v1 allowed\n');
  });

  it('refuses a second concurrent request with not_possible', async () => {
    const f = createFixture();
    fixtures.push(f);
    await f.relay.listen();
    const first = ask(f.socketPath, 'github-access-request v1 owner/repo\n');
    const request = await waitForRequest(f.frames);
    const second = await ask(f.socketPath, 'github-access-request v1 owner/other\n');
    expect(second).toBe('github-access-reply v1 refused not_possible\n');
    f.relay.handleFrame({
      type: 'github_access_reply',
      requestId: request.requestId,
      state: 'allowed',
    });
    await expect(first).resolves.toBe('github-access-reply v1 allowed\n');
  });

  it('refuses a malformed line and an oversize line without crashing', async () => {
    const f = createFixture();
    fixtures.push(f);
    await f.relay.listen();
    expect(await ask(f.socketPath, 'hello\n')).toBe(
      'github-access-reply v1 refused not_possible\n',
    );
    expect(await ask(f.socketPath, `${'a'.repeat(300)}\n`)).toBe(
      'github-access-reply v1 refused not_possible\n',
    );
    expect(f.frames).toHaveLength(0);
  });

  it('times out to refused not_possible at the request bound', async () => {
    const f = createFixture(50);
    fixtures.push(f);
    await f.relay.listen();
    const asking = ask(f.socketPath, 'github-access-request v1 owner/repo\n');
    await expect(asking).resolves.toBe('github-access-reply v1 refused not_possible\n');
    expect(GITHUB_ACCESS_REQUEST_TIMEOUT_MS).toBe(120_000); // S26 Q1 bound
  });

  it('close() fails a pending request instead of hanging the helper', async () => {
    const f = createFixture();
    fixtures.push(f);
    await f.relay.listen();
    const asking = ask(f.socketPath, 'github-access-request v1 owner/repo\n');
    await waitForRequest(f.frames);
    f.relay.close();
    await expect(asking).resolves.toBe('github-access-reply v1 refused not_possible\n');
  });

  it('ignores non-github_access frames', async () => {
    const f = createFixture();
    fixtures.push(f);
    await f.relay.listen();
    expect(f.relay.handleFrame({ type: 'ack', sessionId: 's', upTo: 0, hostEventId: 'h' })).toBe(
      false,
    );
  });
});
