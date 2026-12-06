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
    const frame: SessionFrame = { type: 'command_ack', id: 'cmd-1' };
    expect(registry.send('agent-a', frame)).toBe(true);
    expect(socket.sent).toEqual([JSON.stringify(frame)]);
  });
});
