// In-process registry of live session channels (#353, M23; ADR-016 § 3/7).
// One channel per agent: a second `hello` replaces the first (closed 4414),
// and a replaced socket's `close` must not evict its successor — every
// removal is identity-checked. #355 reads `has`/`send` to deliver a command
// immediately when the channel is live; `send` is the only writer and never
// returns a frame body. #373 adds `connectedSince`: supervision observes a
// live channel as proof that no exec is needed.

import type { SessionFrame } from '@agents-jukebox/shared';
import type { WebSocket } from 'ws';

export interface ChannelRegistry {
  /** Returns the connection this one replaced, if any. */
  register(agentId: string, socket: WebSocket): WebSocket | undefined;
  /** True only when `socket` is still the registered connection. */
  remove(agentId: string, socket: WebSocket): boolean;
  /** True when `socket` is the connection the registry currently owns. */
  isCurrent(agentId: string, socket: WebSocket): boolean;
  has(agentId: string): boolean;
  /** #373 — epoch ms when the current channel registered (hello accepted);
   *  undefined when there is no OPEN channel. A replacement restarts it. */
  connectedSince(agentId: string): number | undefined;
  /** Serializes and sends one frame; false when no live channel accepted it. */
  send(agentId: string, frame: SessionFrame): boolean;
}

interface ChannelEntry {
  socket: WebSocket;
  since: number;
}

const isOpen = (entry: ChannelEntry | undefined): entry is ChannelEntry =>
  entry !== undefined && entry.socket.readyState === 1; // WebSocket.OPEN

export function createChannelRegistry(): ChannelRegistry {
  const channels = new Map<string, ChannelEntry>();
  return {
    register(agentId, socket) {
      const previous = channels.get(agentId);
      channels.set(agentId, { socket, since: Date.now() });
      return previous?.socket === socket ? undefined : previous?.socket;
    },
    remove(agentId, socket) {
      if (channels.get(agentId)?.socket !== socket) {
        return false;
      }
      channels.delete(agentId);
      return true;
    },
    isCurrent(agentId, socket) {
      return channels.get(agentId)?.socket === socket;
    },
    has(agentId) {
      return isOpen(channels.get(agentId));
    },
    connectedSince(agentId) {
      const entry = channels.get(agentId);
      return isOpen(entry) ? entry.since : undefined;
    },
    send(agentId, frame) {
      const entry = channels.get(agentId);
      if (!isOpen(entry)) {
        return false;
      }
      entry.socket.send(JSON.stringify(frame));
      return true;
    },
  };
}
