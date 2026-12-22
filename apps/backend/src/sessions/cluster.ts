// Cross-pod session delivery (#271, M28 28.2). With more than one console
// replica the session channel lives on exactly one pod, while any pod may
// accept the API call that must reach it:
//
// - a prompt lands in the outbox on pod A; the pod holding the channel (B)
//   is told `drain:<agentId>` and runs its ordered walk (the outbox row is
//   the source of truth, so a lost notice is repaired by the next drain or
//   the polling safety net);
// - a direct frame (permission answer, save-point request, skill
//   confirmation) has no outbox row, so it is written to `channel_frames`
//   and announced as `frame:<agentId>`; B reads, sends and deletes it in id
//   order;
// - a revocation (`access:<agentId>`) makes every pod re-decide its own
//   attached sockets and streams for that agent.
//
// Two documented limits stay (deployment.md § Console topology): file
// chunks ride `sendAsync` and are not relayed — a file transfer must be
// started on the pod holding the channel — and a relayed frame is accepted
// when it is committed, not acknowledged by the host.
//
// Invariant 9: notices and rows carry ids and frames only; nothing here
// logs a frame, a prompt or an event.
import type { SessionFrame } from '@agents-jukebox/shared';
import { NOTIFY_CHANNELS, type Notifier } from '../db/notify.js';
import type { ChannelFrameRow } from '../db/stores/channel-frame-store.js';
import type { TermRevocation } from '../term/revocation.js';
import type { ChannelRegistry } from './registry.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The frames the relay may carry cross-pod: one-way, no credential, no
 *  reply expectation, and safe for every host generation. `revoked` closes
 *  sessions; `github_access_reply` (M43 #638) answers a waiting credential
 *  helper with a terminal outcome word or `pending` — ids only, never a
 *  token (invariant 3), and exactly once per request. Everything else stays
 *  local — a request/reply op (`file_list`) needs the waiter and the channel
 *  on the same pod, `memory_push` can carry the relayed credential VALUE. */
const RELAYABLE_FRAME_TYPES = new Set(['revoked', 'github_access_reply']);

export type ChannelNotice = { kind: 'drain'; agentId: string } | { kind: 'frame'; agentId: string };

export function encodeChannelNotice(kind: 'drain' | 'frame', agentId: string): string {
  return `${kind}:${agentId}`;
}

export function parseChannelNotice(payload: string): ChannelNotice | undefined {
  const split = payload.indexOf(':');
  if (split < 0) return undefined;
  const kind = payload.slice(0, split);
  const agentId = payload.slice(split + 1);
  if ((kind !== 'drain' && kind !== 'frame') || !UUID.test(agentId)) return undefined;
  return { kind, agentId };
}

export function encodeAccessNotice(agentId: string): string {
  return `access:${agentId}`;
}

export function parseAccessNotice(payload: string): string | undefined {
  const agentId = payload.slice('access:'.length);
  return payload.startsWith('access:') && UUID.test(agentId) ? agentId : undefined;
}

/** The store the relay writes; production binds it over the pool, tests
 *  over a fake. */
export interface ChannelFrameStore {
  enqueue(agentId: string, frame: SessionFrame): Promise<string>;
  list(agentId: string, limit?: number): Promise<ChannelFrameRow[]>;
  remove(ids: readonly string[]): Promise<void>;
  agents(): Promise<string[]>;
  /** Deletes frames older than the TTL (the poll's housekeeping). */
  purge(olderThanMs: number): Promise<number>;
}

/** Frames addressed to an agent that never reconnects expire after an hour
 *  (the permission sweeper's own bound is minutes; a memory request times
 *  out in seconds, so an undeliverable frame is stale long before this). */
export const CHANNEL_FRAME_TTL_MS = 60 * 60 * 1_000;

export interface FrameRelay {
  /** Commit a frame for whichever pod holds the channel (fire-and-forget:
   *  the caller already answered its route; a failed write is logged without
   *  the frame). */
  enqueue(agentId: string, frame: SessionFrame): void;
  /** The holding pod's pass: read, send, delete. No-op when this pod does
   *  not hold the channel. One pass per agent at a time. */
  drain(agentId: string): Promise<void>;
  /** The polling safety net for a lost notice; idempotent, unref'd. */
  start(intervalMs?: number): void;
  stop(): void;
}

export interface FrameRelayDeps {
  registry: ChannelRegistry;
  store: ChannelFrameStore;
  notify: Notifier;
  log: { warn(fields: Record<string, unknown>, message: string): void };
}

export function createFrameRelay(deps: FrameRelayDeps): FrameRelay {
  const inFlight = new Set<string>();
  let timer: NodeJS.Timeout | undefined;

  async function drain(agentId: string): Promise<void> {
    if (!deps.registry.has(agentId) || inFlight.has(agentId)) return;
    inFlight.add(agentId);
    try {
      for (;;) {
        const rows = await deps.store.list(agentId);
        if (rows.length === 0) return;
        const sent: string[] = [];
        for (const row of rows) {
          if (!deps.registry.send(agentId, row.frame)) {
            // Replay-pending or the channel just closed: keep the rest for
            // the next pass (the ready nudge or the poll will run it).
            await deps.store.remove(sent);
            return;
          }
          sent.push(row.id);
        }
        await deps.store.remove(sent);
        if (rows.length < 100) return;
      }
    } catch {
      deps.log.warn({ agentId }, 'channel frame drain failed; the poll will retry');
    } finally {
      inFlight.delete(agentId);
    }
  }

  return {
    enqueue(agentId, frame) {
      void deps.store
        .enqueue(agentId, frame)
        .then(() =>
          deps.notify.notify(NOTIFY_CHANNELS.channel, encodeChannelNotice('frame', agentId)),
        )
        .catch(() => {
          deps.log.warn({ agentId }, 'channel frame relay failed to commit');
        });
    },
    drain,
    start(intervalMs = 30_000) {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        void deps.store.purge(CHANNEL_FRAME_TTL_MS).catch(() => {
          deps.log.warn({}, 'channel frame purge failed');
        });
        void deps.store
          .agents()
          .then((agents) => Promise.all(agents.map((agentId) => drain(agentId))))
          .catch(() => {
            deps.log.warn({}, 'channel frame poll failed');
          });
      }, intervalMs);
      timer.unref();
    },
    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
  };
}

/**
 * The registry the app wires into the modules: local sends keep their
 * synchronous path; a frame for a channel that is not on this pod is
 * committed to the relay; `requestDrain` always announces the agent so the
 * holding pod runs its walk. The LISTEN handler must call the INNER
 * registry, never this wrapper, or a notice would re-notify itself.
 */
export function createClusterRegistry(
  inner: ChannelRegistry,
  relay: Pick<FrameRelay, 'enqueue' | 'drain'>,
  notify: Notifier,
): ChannelRegistry {
  return {
    register: (agentId, socket, onDrainRequest) => inner.register(agentId, socket, onDrainRequest),
    remove: (agentId, socket) => inner.remove(agentId, socket),
    isCurrent: (agentId, socket) => inner.isCurrent(agentId, socket),
    has: (agentId) => inner.has(agentId),
    canExecute: (agentId) => inner.canExecute(agentId),
    setExecuteAllowed: (agentId, socket) => inner.setExecuteAllowed(agentId, socket),
    connectedSince: (agentId) => inner.connectedSince(agentId),
    send(agentId, frame) {
      if (inner.has(agentId)) return inner.send(agentId, frame);
      // Never persist a frame that carries a credential value (invariant 3).
      // `github_access_reply` is ids + a fixed word: safe for the relay; a
      // waiting helper never holds a token.
      if (!RELAYABLE_FRAME_TYPES.has(frame.type)) return false;
      relay.enqueue(agentId, frame);
      return true;

    },
    sendAsync(agentId, frame) {
      // File chunks: the transfer's backpressure needs this pod's flush, so
      // only a local channel can serve it (documented limit, #271).
      if (inner.has(agentId)) return inner.sendAsync(agentId, frame);
      return Promise.resolve(false);
    },
    markReady(agentId, socket) {
      const ready = inner.markReady(agentId, socket);
      // A hello finished replaying: deliver anything the relay parked while
      // the socket was replay-pending.
      if (ready) void relay.drain(agentId);
      return ready;
    },
    takeQueued: (agentId, socket) => inner.takeQueued(agentId, socket),
    requestDrain(agentId) {
      const local = inner.requestDrain(agentId);
      notify.notify(NOTIFY_CHANNELS.channel, encodeChannelNotice('drain', agentId));
      return local;
    },
    markStopHeld: (agentId, socket) => inner.markStopHeld(agentId, socket),
  };
}

/**
 * The revocation registry the agent routes call: the local re-decide runs
 * first (this pod's sockets close within the documented bound), then every
 * other pod is told to re-decide its own. The LISTEN handler calls the INNER
 * registry.
 */
export function createClusterRevocation(inner: TermRevocation, notify: Notifier): TermRevocation {
  return {
    register: (agentId, principal, ws, surface) => inner.register(agentId, principal, ws, surface),
    registerStream: (agentId, principal, connection) =>
      inner.registerStream(agentId, principal, connection),
    attached: () => inner.attached(),
    async redecide(agentId) {
      const closed = await inner.redecide(agentId);
      notify.notify(NOTIFY_CHANNELS.access, encodeAccessNotice(agentId));
      return closed;
    },
  };
}
