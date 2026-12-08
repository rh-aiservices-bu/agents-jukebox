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
//
// #374 (fix r10) — the hello replay is not the only way a queued command
// becomes deliverable. A message accepted while the intent looked stopped
// leaves its prompt in the outbox, and the wake can restore `running`
// WITHOUT restarting the host (or the reconciler aborts the claimed stop), so
// no hello follows to replay it. `requestDrain` runs the same ordered walk on
// the current channel: a replay-pending socket records the nudge the running
// drain re-reads, a ready socket runs another pass, and a closing/absent
// socket is never woken.

//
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
  /** Returns the connection this one replaced, if any. The registered socket
   *  starts replay-pending: `send` refuses commands until `markReady`.
   *  `onDrainRequest` is the channel's own ordered outbox walk (#374 fix
   *  r10); `requestDrain` invokes it once the socket is ready. */
  register(agentId: string, socket: WebSocket, onDrainRequest?: () => void): WebSocket | undefined;
  /** True only when `socket` is still the registered connection. */
  remove(agentId: string, socket: WebSocket): boolean;
  /** True when `socket` is the connection the registry currently owns. */
  isCurrent(agentId: string, socket: WebSocket): boolean;
  /** True when an OPEN socket is registered (replay-pending included: this is
   *  the presence/supervision question, not the dispatch one). */
  has(agentId: string): boolean;
  /** #368 — true when the registered channel may execute session commands:
   *  skill delivery is confirmed for this socket. */
  canExecute(agentId: string): boolean;
  /** #368 — marks the CURRENT socket executable (called only after every
   *  offering skill is confirmed). A replaced or closed socket is ignored. */
  setExecuteAllowed(agentId: string, socket: WebSocket): void;
  /** #373 — epoch ms when the current channel registered (hello accepted);
   *  undefined when there is no OPEN channel. A replacement restarts it. */
  connectedSince(agentId: string): number | undefined;
  /** Serializes and sends one frame; false when no live channel accepted it.
   *  #375 — a command frame is refused while the hello replay is pending
   *  (the call records the nudge instead of dropping the row). */
  send(agentId: string, frame: SessionFrame): boolean;
  /** #379 — send one frame and resolve when the socket flushed it (file
   *  chunks). false when no live channel accepted it or it closed mid-write.
   *  No replay gate: a file frame is not an outbox command. */
  sendAsync(agentId: string, frame: SessionFrame): Promise<boolean>;
  /** #375 — the hello replay (resume acks + outbox drain) finished: from
   *  here a direct send is ordered after it. Identity-checked; false when
   *  the socket was replaced or closed. */
  markReady(agentId: string, socket: WebSocket): boolean;
  /** #375 — clear and report the "a command committed while replaying"
   *  nudge. Identity-checked: a replaced socket cannot consume its
   *  successor's flag. */
  takeQueued(agentId: string, socket: WebSocket): boolean;
  /** #374 (fix r10) — run the channel's ordered outbox walk once more (the
   *  same walk the hello/gate-arming path runs), for a command committed
   *  after the replay finished. A replay-pending socket records the nudge
   *  the running drain re-reads instead. False when no OPEN channel is
   *  registered — a closing socket is never woken. */
  requestDrain(agentId: string): boolean;
  /** #462 — the channel's ordered walk returned without sending because a
   *  stop dispatch was in flight (the old host is being retired, so even its
   *  reconnect hello must not receive the backlog). The walk will not restart
   *  itself; a later `requestDrain` after the stop finishes must start it,
   *  although the socket is still replay-pending. Identity-checked. */
  markStopHeld(agentId: string, socket: WebSocket): void;
}

interface ChannelEntry {
  socket: WebSocket;
  since: number;
  /** #375 — false until the channel's hello replay finished. */
  ready: boolean;
  /** #375 — a command frame was refused during replay; drain again. */
  queued: boolean;
  /** #374 (fix r10) — the channel's ordered outbox walk. */
  onDrainRequest: (() => void) | undefined;
  /** #462 — the walk ended because a stop dispatch was in flight (a later
   *  request must start it; the socket is replay-pending and no walk runs). */
  stopHeld: boolean;
  /** #368 — offering skills are confirmed for this socket. */
  executable: boolean;
}

const isOpen = (entry: ChannelEntry | undefined): entry is ChannelEntry =>
  entry !== undefined && entry.socket.readyState === 1; // WebSocket.OPEN

export function createChannelRegistry(): ChannelRegistry {
  const channels = new Map<string, ChannelEntry>();
  return {
    register(agentId, socket, onDrainRequest) {
      const previous = channels.get(agentId);
      channels.set(agentId, {
        socket,
        since: Date.now(),
        ready: false,
        queued: false,
        onDrainRequest,
        stopHeld: false,
        // #368 — a new channel starts gated: its skills are not confirmed.
        executable: false,
      });
      return previous?.socket === socket ? undefined : previous?.socket;
    },
    remove(agentId, socket) {
      if (channels.get(agentId)?.socket !== socket) {
        return false;
      }
      channels.delete(agentId);
      return true;
    },
    canExecute(agentId) {
      const entry = channels.get(agentId);
      return isOpen(entry) && entry.executable;
    },
    setExecuteAllowed(agentId, socket) {
      const entry = channels.get(agentId);
      if (isOpen(entry) && entry.socket === socket) {
        entry.executable = true;
      }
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
    sendAsync(agentId, frame) {
      const entry = channels.get(agentId);
      if (!isOpen(entry)) {
        return Promise.resolve(false);
      }
      const payload = JSON.stringify(frame);
      // Executor form (not `Promise.withResolvers` — the backend's ES2022 lib
      // predates it; the `agent-lock.ts` precedent).
      return new Promise<boolean>((resolve) => {
        try {
          // #488 — Node's `socket.write` callback reports success as `null`,
          // not `undefined`; ws forwards it verbatim. `err === undefined` made
          // every successful file send resolve false (the route answered 502
          // while the frame had in fact been delivered).
          entry.socket.send(payload, (err?: Error | null) => resolve(err == null));
        } catch {
          resolve(false);
        }
      });
    },
    markReady(agentId, socket) {
      const entry = channels.get(agentId);
      if (!isOpen(entry) || entry.socket !== socket) {
        return false;
      }
      entry.ready = true;
      entry.stopHeld = false;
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
    requestDrain(agentId) {
      const entry = channels.get(agentId);
      if (!isOpen(entry)) {
        // A closing socket is never woken: the row stays undelivered for the
        // replacement host's hello (the #375 replay), which is exactly the
        // "stop was claimed and the old host is retiring" path.
        return false;
      }
      if (!entry.ready) {
        if (!entry.stopHeld) {
          // The hello replay (or the resume gate holding it) is in flight: the
          // drain re-reads this nudge at its last turn, so nothing can be
          // overtaken by a second pass.
          entry.queued = true;
          return true;
        }
        // #462 — the walk already ended on a stop token; no walk is running
        // to re-read a nudge, so this request starts one.
        entry.stopHeld = false;
      }
      const onDrainRequest = entry.onDrainRequest;
      if (onDrainRequest === undefined) {
        return false;
      }
      onDrainRequest();
      return true;
    },
    markStopHeld(agentId, socket) {
      const entry = channels.get(agentId);
      if (entry !== undefined && entry.socket === socket) {
        entry.stopHeld = true;
      }
    },
  };
}
