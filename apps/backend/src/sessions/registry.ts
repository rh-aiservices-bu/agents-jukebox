// In-process registry of live session channels (#353, M23; ADR-016 § 3/7).
// One channel per agent: a second `hello` replaces the first (closed 4414),
// and a replaced socket's `close` must not evict its successor — every
// removal is identity-checked. #355 reads `has`/`send` to deliver a command
// immediately when the channel is live; `send` is the only writer and never
// returns a frame body. #373 adds `connectedSince`: supervision observes a
// live channel as proof that no exec is needed.
//
// #375 — the hello replay handoff: a registered socket is OPEN before its
// resume acks + outbox drain finish, so a direct command sent in that window
// would overtake the queued backlog (A queued while stopped, B sent while
// A replays → the host runs B before A). Until `markReady`, `send` refuses a
// command frame and records the nudge (`takeQueued`), so the channel's drain
// runs one more ordered pass. Non-command frames (a `revoked`) carry no
// backlog order and are delivered immediately.

import type { SessionFrame } from '@agents-jukebox/shared';
import type { WebSocket } from 'ws';

export interface ChannelRegistry {
  /** Returns the connection this one replaced, if any. The registered socket
   *  starts replay-pending: `send` refuses commands until `markReady`. */
  register(agentId: string, socket: WebSocket): WebSocket | undefined;
  /** True only when `socket` is still the registered connection. */
  remove(agentId: string, socket: WebSocket): boolean;
  /** True when `socket` is the connection the registry currently owns. */
  isCurrent(agentId: string, socket: WebSocket): boolean;
  /** True when an OPEN socket is registered (replay-pending included: this is
   *  the presence/supervision question, not the dispatch one). */
  has(agentId: string): boolean;
  /** #373 — epoch ms when the current channel registered (hello accepted);
   *  undefined when there is no OPEN channel. A replacement restarts it. */
  connectedSince(agentId: string): number | undefined;
  /** Serializes and sends one frame; false when no live channel accepted it.
   *  #375 — a command frame is refused while the hello replay is pending
   *  (the call records the nudge instead of dropping the row). */
  send(agentId: string, frame: SessionFrame): boolean;
  /** #375 — the hello replay (resume acks + outbox drain) finished: from
   *  here a direct send is ordered after it. Identity-checked; false when
   *  the socket was replaced or closed. */
  markReady(agentId: string, socket: WebSocket): boolean;
  /** #375 — clear and report the "a command committed while replaying"
   *  nudge. Identity-checked: a replaced socket cannot consume its
   *  successor's flag. */
  takeQueued(agentId: string, socket: WebSocket): boolean;
}

interface ChannelEntry {
  socket: WebSocket;
  since: number;
  /** #375 — false until the channel's hello replay finished. */
  ready: boolean;
  /** #375 — a command frame was refused during replay; drain again. */
  queued: boolean;
}

const isOpen = (entry: ChannelEntry | undefined): entry is ChannelEntry =>
  entry !== undefined && entry.socket.readyState === 1; // WebSocket.OPEN

export function createChannelRegistry(): ChannelRegistry {
  const channels = new Map<string, ChannelEntry>();
  return {
    register(agentId, socket) {
      const previous = channels.get(agentId);
      channels.set(agentId, { socket, since: Date.now(), ready: false, queued: false });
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
      // #375 — commands keep their outbox order: never write one ahead of a
      // replay that has not finished. The drain sees the nudge and retries.
      if (!entry.ready && frame.type === 'command') {
        entry.queued = true;
        return false;
      }
      entry.socket.send(JSON.stringify(frame));
      return true;
    },
    markReady(agentId, socket) {
      const entry = channels.get(agentId);
      if (!isOpen(entry) || entry.socket !== socket) {
        return false;
      }
      entry.ready = true;
      return true;
    },
    takeQueued(agentId, socket) {
      const entry = channels.get(agentId);
      if (entry === undefined || entry.socket !== socket) {
        return false;
      }
      const queued = entry.queued;
      entry.queued = false;
      return queued;
    },
  };
}
