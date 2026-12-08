// #373 — the registry's connected-since stamp: supervision's proof that a
// live channel needs no exec. The registry's existing behaviour (identity,
// replacement, the OPEN test, send) is pinned beside it.
import type { SessionFrame } from '@agents-jukebox/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';

import { createChannelRegistry } from '../sessions/registry.js';

interface FakeSocket {
  readyState: number;
  sent: string[];
  failNext: boolean;
  send(data: string, callback?: (err?: Error | null) => void): void;
}

function fakeSocket(readyState = 1): FakeSocket {
  return {
    readyState,
    sent: [],
    failNext: false,
    send(data: string, callback?: (err?: Error | null) => void) {
      if (this.failNext) {
        this.failNext = false;
        callback?.(new Error('write failed'));
        return;
      }
      this.sent.push(data);
      // Node's `socket.write` callback passes `null` on success (ws forwards
      // it verbatim) — #488: `undefined` masked the production failure.
      callback?.(null);
    },
  };
}

const asSocket = (socket: FakeSocket): WebSocket => socket as unknown as WebSocket;

afterEach(() => {
  vi.useRealTimers();
});

describe('channel registry (#373)', () => {
  it('register stamps connectedSince; a replacement restarts the stamp', () => {
    vi.useFakeTimers({ now: 1_000 });
    const registry = createChannelRegistry();
    const first = fakeSocket();
    registry.register('agent-a', asSocket(first));
    expect(registry.connectedSince('agent-a')).toBe(1_000);
    expect(registry.has('agent-a')).toBe(true);

    vi.setSystemTime(2_000);
    const second = fakeSocket();
    expect(registry.register('agent-a', asSocket(second))).toBe(first);
    expect(registry.connectedSince('agent-a')).toBe(2_000);
    expect(registry.isCurrent('agent-a', asSocket(second))).toBe(true);
    expect(registry.isCurrent('agent-a', asSocket(first))).toBe(false);
  });

  it('remove is identity-checked and clears the stamp', () => {
    const registry = createChannelRegistry();
    const live = fakeSocket();
    const other = fakeSocket();
    registry.register('agent-a', asSocket(live));
    expect(registry.connectedSince('agent-a')).toBeTypeOf('number');
    expect(registry.remove('agent-a', asSocket(other))).toBe(false);
    expect(registry.connectedSince('agent-a')).toBeTypeOf('number');
    expect(registry.remove('agent-a', asSocket(live))).toBe(true);
    expect(registry.connectedSince('agent-a')).toBeUndefined();
    expect(registry.has('agent-a')).toBe(false);
  });

  it('a socket that is no longer OPEN has no stamp and accepts no send', () => {
    const registry = createChannelRegistry();
    const socket = fakeSocket(1);
    registry.register('agent-a', asSocket(socket));
    expect(registry.has('agent-a')).toBe(true);
    socket.readyState = 3; // CLOSED
    expect(registry.connectedSince('agent-a')).toBeUndefined();
    expect(registry.has('agent-a')).toBe(false);
    const frame: SessionFrame = { type: 'command_ack', id: 'cmd-1' };
    expect(registry.send('agent-a', frame)).toBe(false);
    expect(socket.sent).toEqual([]);
  });

  it('send serializes one frame when the channel is live', () => {
    const registry = createChannelRegistry();
    const socket = fakeSocket();
    registry.register('agent-a', asSocket(socket));
    expect(registry.markReady('agent-a', asSocket(socket))).toBe(true);
    const frame: SessionFrame = { type: 'command_ack', id: 'cmd-1' };
    expect(registry.send('agent-a', frame)).toBe(true);
    expect(socket.sent).toEqual([JSON.stringify(frame)]);
  });

  it('refuses a command until the hello replay is marked ready, and records the nudge', () => {
    const registry = createChannelRegistry();
    const socket = fakeSocket();
    registry.register('agent-a', asSocket(socket));
    const command: SessionFrame = {
      type: 'command',
      id: 'cmd-1',
      command: { kind: 'session_new', sessionId: 's-1' },
    };
    // #375 — registered but replay-pending: a direct command would overtake
    // the outbox backlog, so it is refused and the drain is asked for
    // another pass.
    expect(registry.send('agent-a', command)).toBe(false);
    expect(socket.sent).toEqual([]);
    expect(registry.takeQueued('agent-a', asSocket(socket))).toBe(true);
    expect(registry.takeQueued('agent-a', asSocket(socket))).toBe(false);
    expect(registry.markReady('agent-a', asSocket(socket))).toBe(true);
    expect(registry.send('agent-a', command)).toBe(true);
    expect(socket.sent).toEqual([JSON.stringify(command)]);
  });

  it('delivers a non-command frame while replaying (a revocation has no backlog order)', () => {
    const registry = createChannelRegistry();
    const socket = fakeSocket();
    registry.register('agent-a', asSocket(socket));
    const revoked: SessionFrame = {
      type: 'revoked',
      sessionId: 's-1',
      reason: 'session_deleted',
    };
    expect(registry.send('agent-a', revoked)).toBe(true);
    expect(socket.sent).toEqual([JSON.stringify(revoked)]);
  });

  it('requestDrain: no channel, a closing socket and replay-pending are never walked early', () => {
    const registry = createChannelRegistry();
    const walked: string[] = [];
    expect(registry.requestDrain('agent-a')).toBe(false);

    const socket = fakeSocket();
    registry.register('agent-a', asSocket(socket), () => walked.push('walk'));
    // Replay-pending: the running drain re-reads the nudge; no second walk.
    expect(registry.requestDrain('agent-a')).toBe(true);
    expect(walked).toEqual([]);
    expect(registry.takeQueued('agent-a', asSocket(socket))).toBe(true);

    // Ready: the request runs the channel's ordered walk.
    expect(registry.markReady('agent-a', asSocket(socket))).toBe(true);
    expect(registry.requestDrain('agent-a')).toBe(true);
    expect(walked).toEqual(['walk']);

    // A closing socket is never woken (the row waits for the new hello).
    socket.readyState = 3;
    expect(registry.requestDrain('agent-a')).toBe(false);
    expect(walked).toEqual(['walk']);
  });

  it('a replacement swaps the drain callback with the socket', () => {
    const registry = createChannelRegistry();
    const first = fakeSocket();
    const walks: string[] = [];
    registry.register('agent-a', asSocket(first), () => walks.push('first'));
    registry.markReady('agent-a', asSocket(first));
    const second = fakeSocket();
    registry.register('agent-a', asSocket(second), () => walks.push('second'));
    // The successor starts replay-pending: a request nudges it, never the
    // predecessor's callback.
    expect(registry.requestDrain('agent-a')).toBe(true);
    expect(walks).toEqual([]);
    registry.markReady('agent-a', asSocket(second));
    expect(registry.takeQueued('agent-a', asSocket(second))).toBe(true);
    expect(registry.requestDrain('agent-a')).toBe(true);
    expect(walks).toEqual(['second']);
  });

  it('markReady and takeQueued are identity-checked across a replacement', () => {
    const registry = createChannelRegistry();
    const first = fakeSocket();
    registry.register('agent-a', asSocket(first));
    expect(registry.markReady('agent-a', asSocket(first))).toBe(true);

    const second = fakeSocket();
    expect(registry.register('agent-a', asSocket(second))).toBe(first);
    // The successor starts replay-pending again; only its socket may clear
    // its nudge or turn it ready.
    const successor: SessionFrame = {
      type: 'command',
      id: 'cmd-2',
      command: { kind: 'session_new', sessionId: 's-2' },
    };
    expect(registry.send('agent-a', successor)).toBe(false);
    expect(registry.takeQueued('agent-a', asSocket(first))).toBe(false);
    expect(registry.takeQueued('agent-a', asSocket(second))).toBe(true);
    expect(registry.markReady('agent-a', asSocket(first))).toBe(false);
    expect(registry.markReady('agent-a', asSocket(second))).toBe(true);
  });
});

describe('channel registry — sendAsync (#379)', () => {
  it('resolves true on a flushed frame, false on a write error or a closing socket, and never waits on the replay gate', async () => {
    const registry = createChannelRegistry();
    const socket = fakeSocket();
    registry.register('agent-a', asSocket(socket));
    const frame: SessionFrame = {
      type: 'file_get',
      transferId: 'file-1',
      path: 'outputs/result.txt',
      limits: { maxBytes: 1024 },
    };

    // Replay-pending: a command is refused, a file frame is not.
    expect(
      registry.send('agent-a', {
        type: 'command',
        id: 'cmd-1',
        command: { kind: 'cancel', sessionId: 'session-1' },
      }),
    ).toBe(false);
    await expect(registry.sendAsync('agent-a', frame)).resolves.toBe(true);
    expect(socket.sent).toHaveLength(1);

    socket.failNext = true;
    await expect(registry.sendAsync('agent-a', frame)).resolves.toBe(false);

    socket.readyState = 3; // CLOSED
    await expect(registry.sendAsync('agent-a', frame)).resolves.toBe(false);
  });
});
