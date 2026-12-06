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
  send(data: string): void;
}

function fakeSocket(readyState = 1): FakeSocket {
  return {
    readyState,
    sent: [],
    send(data: string) {
      this.sent.push(data);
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
