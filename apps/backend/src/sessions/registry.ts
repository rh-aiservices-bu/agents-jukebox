// In-process registry of live session channels (#353, M23; ADR-016 § 3/7).
// One channel per agent: a second `hello` replaces the first (closed 4414),
// and a replaced socket's `close` must not evict its successor — every
// removal is identity-checked. #355 reads `has`/`send` to deliver a command
// immediately when the channel is live; `send` is the only writer and never
// returns a frame body.
//
// #368 — a live channel is not executable until its offering skills are
// confirmed: `canExecute` gates immediate session commands (the service
// queues them instead), `setExecuteAllowed` marks the socket after the
// delivery gate succeeded, and `register`/`remove` reset it, so a reconnect
// is gated again.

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
  /** #368 — true when the registered channel may execute session commands:
   *  skill delivery is confirmed for this socket. */
  canExecute(agentId: string): boolean;
  /** #368 — marks the CURRENT socket executable (called only after every
   *  offering skill is confirmed). A replaced or closed socket is ignored. */
  setExecuteAllowed(agentId: string, socket: WebSocket): void;
  /** Serializes and sends one frame; false when no live channel accepted it. */
  send(agentId: string, frame: SessionFrame): boolean;
}

export function createChannelRegistry(): ChannelRegistry {
  const channels = new Map<string, WebSocket>();
  const executable = new Map<string, WebSocket>();
  return {
    register(agentId, socket) {
      const previous = channels.get(agentId);
      channels.set(agentId, socket);
      if (previous !== socket) {
        // A new channel starts gated: its skills are not confirmed yet.
        executable.delete(agentId);
      }
      return previous === socket ? undefined : previous;
    },
    remove(agentId, socket) {
      if (channels.get(agentId) !== socket) {
        return false;
      }
      channels.delete(agentId);
      executable.delete(agentId);
      return true;
    },
    canExecute(agentId) {
      const socket = channels.get(agentId);
      return socket !== undefined && executable.get(agentId) === socket && socket.readyState === 1;
    },
    setExecuteAllowed(agentId, socket) {
      if (channels.get(agentId) === socket && socket.readyState === 1) {
        executable.set(agentId, socket);
      }
    },
    isCurrent(agentId, socket) {
      return channels.get(agentId) === socket;
    },
    has(agentId) {
      return channels.get(agentId)?.readyState === 1; // WebSocket.OPEN
    },
    send(agentId, frame) {
      const socket = channels.get(agentId);
      if (socket === undefined || socket.readyState !== 1) {
        return false;
      }
      socket.send(JSON.stringify(frame));
      return true;
    },
  };
}
