// Save-point / memory-remote broker (#381, M27 item 27.4). The HTTP routes
// never run git: they ask the agent's session host over the channel with one
// UUID requestId per operation and await the matching result frame. One
// metadata op and one push may be in flight per agent; anything else answers
// `busy` (the route maps it to 409).
//
// Invariant 9: this module carries ids, counts, codes and — for a push — the
// relayed credential value. The value is placed in the outbound frame only; it
// is never stored, never logged and never echoed into an error message.
import { randomUUID } from 'node:crypto';

import type {
  MemoryPushErrorCode,
  SavePoint,
  SavePointErrorCode,
  SessionFrame,
} from '@agents-jukebox/shared';

export type MemoryBrokerCode =
  | SavePointErrorCode
  | MemoryPushErrorCode
  | 'agent_not_running'
  | 'unsupported'
  | 'busy'
  | 'timeout';

export type MemoryResult<T> = { ok: true; value: T } | { ok: false; code: MemoryBrokerCode };

export const MEMORY_METADATA_TIMEOUT_MS = 15_000;
export const MEMORY_PUSH_TIMEOUT_MS = 120_000;

export interface MemoryBroker {
  setSupported(agentId: string, supported: boolean): void;
  isSupported(agentId: string): boolean;
  /** The socket closed: every pending promise fails `agent_not_running`. */
  abortAgent(agentId: string): void;
  handleFrame(agentId: string, frame: SessionFrame): boolean;
  /** The last `memory_status` frame: `unknown` until the host sends one. */
  status(agentId: string): { ready: boolean; lastErrorCode: string | null };
  /** Tell a live host the remote row (URL + credential NAME only). */
  setRemote(
    agentId: string,
    remote: { url: string; credentialName: string | null } | null,
  ): boolean;
  list(agentId: string): Promise<MemoryResult<{ savePoints: SavePoint[] }>>;
  revert(
    agentId: string,
    commit: string,
  ): Promise<MemoryResult<{ commit: string; savePoint?: SavePoint }>>;
  tag(
    agentId: string,
    commit: string,
    name: string,
  ): Promise<MemoryResult<{ commit: string; tag: string }>>;
  push(
    agentId: string,
    input: { url: string; credentialName?: string; credential?: string },
  ): Promise<MemoryResult<{ pushed: true }>>;
}

interface Waiter {
  kind: 'metadata' | 'push';
  resolve: (frame: SessionFrame) => void;
  timer: NodeJS.Timeout;
}

export function createMemoryBroker(deps: {
  send: (agentId: string, frame: SessionFrame) => boolean;
  log: (fields: { agentId: string; code: string }, message: string) => void;
  /** #271 — the multi-replica guard: a request/reply operation needs the
   *  channel on THIS pod, because the host's result frame arrives on the
   *  pod holding the channel and only that pod's broker has the waiter.
   *  Another pod answers the operation with the channel-unavailable code
   *  instead of committing a request whose reply would be dropped. */
  localChannel?: (agentId: string) => boolean;
  metadataTimeoutMs?: number;
  pushTimeoutMs?: number;
  now?: () => Date;
}): MemoryBroker {
  const metadataTimeoutMs = deps.metadataTimeoutMs ?? MEMORY_METADATA_TIMEOUT_MS;
  const pushTimeoutMs = deps.pushTimeoutMs ?? MEMORY_PUSH_TIMEOUT_MS;
  const supported = new Set<string>();
  const busy = new Set<string>();
  const waiters = new Map<string, Waiter>();
  /** Unknown until the host's first `memory_status` (invariant: the console
   *  reports what the host said, never a hardcoded ready). */
  const statuses = new Map<string, { ready: boolean; lastErrorCode: string | null }>();

  const key = (agentId: string, requestId: string): string => `${agentId}\u0000${requestId}`;

  function settle(agentId: string, requestId: string, frame: SessionFrame): void {
    const waiter = waiters.get(key(agentId, requestId));
    if (waiter === undefined) {
      return;
    }
    waiters.delete(key(agentId, requestId));
    clearTimeout(waiter.timer);
    busy.delete(`${agentId}\u0000${waiter.kind}`);
    waiter.resolve(frame);
  }

  function abortAgent(agentId: string): void {
    supported.delete(agentId);
    statuses.delete(agentId);
    for (const [mapKey, waiter] of waiters) {
      if (!mapKey.startsWith(`${agentId}\u0000`)) {
        continue;
      }
      waiters.delete(mapKey);
      clearTimeout(waiter.timer);
      busy.delete(`${agentId}\u0000${waiter.kind}`);
      const requestId = mapKey.slice(agentId.length + 1);
      waiter.resolve({
        type: waiter.kind === 'push' ? 'memory_push_result' : 'save_point_op_result',
        requestId,
        ok: false,
        code: waiter.kind === 'push' ? 'io' : 'io',
      } as SessionFrame);
    }
  }

  function request<T>(
    agentId: string,
    frame: SessionFrame & { requestId: string },
    kind: 'metadata' | 'push',
    timeoutMs: number,
    pick: (result: SessionFrame) => MemoryResult<T> | undefined,
    onTimeout: MemoryBrokerCode,
  ): Promise<MemoryResult<T>> {
    if (!supported.has(agentId)) {
      return Promise.resolve({ ok: false, code: 'unsupported' });
    }
    // #271 — the reply lands on the channel pod (see `localChannel`).
    if (deps.localChannel !== undefined && !deps.localChannel(agentId)) {
      deps.log(
        { agentId, code: 'channel_not_local' },
        'memory operation refused: channel on another pod',
      );
      return Promise.resolve({ ok: false, code: 'io' });
    }
    const busyKey = `${agentId}\u0000${kind}`;
    if (busy.has(busyKey)) {
      return Promise.resolve({ ok: false, code: 'busy' });
    }
    busy.add(busyKey);
    let resolve: (result: MemoryResult<T>) => void = () => {};
    const promise = new Promise<MemoryResult<T>>((settle) => {
      resolve = settle;
    });
    const timer = setTimeout(() => {
      waiters.delete(key(agentId, frame.requestId));
      busy.delete(busyKey);
      deps.log({ agentId, code: 'memory_timeout' }, 'memory operation timed out');
      resolve({ ok: false, code: onTimeout });
    }, timeoutMs);
    timer.unref?.();
    waiters.set(key(agentId, frame.requestId), {
      kind,
      timer,
      resolve: (result) => {
        const picked = pick(result);
        resolve(picked ?? { ok: false, code: 'io' });
      },
    });
    if (!deps.send(agentId, frame)) {
      settle(agentId, frame.requestId, {
        type: kind === 'push' ? 'memory_push_result' : 'save_point_op_result',
        requestId: frame.requestId,
        ok: false,
        code: 'io',
      } as SessionFrame);
    }
    return promise;
  }

  return {
    setSupported: (agentId, value) => {
      if (value) {
        supported.add(agentId);
      } else {
        supported.delete(agentId);
      }
    },
    isSupported: (agentId) => supported.has(agentId),
    abortAgent,
    status: (agentId) => statuses.get(agentId) ?? { ready: false, lastErrorCode: null },
    setRemote: (agentId, remote) => {
      if (!supported.has(agentId)) {
        // #271 — support is learned from the host's `memory_status`, which
        // this pod only sees for a channel it holds. A remote change for a
        // channel elsewhere is committed anyway: the host reads it at its
        // next hello, so answer success rather than a wrong-pod failure.
        if (deps.localChannel !== undefined && !deps.localChannel(agentId)) {
          return true;
        }
        return false;
      }
      return deps.send(agentId, {
        type: 'memory_remote_set',
        url: remote?.url ?? null,
        credentialName: remote?.credentialName ?? null,
      });
    },
    handleFrame(agentId, frame) {
      switch (frame.type) {
        case 'save_point_list_result':
        case 'save_point_op_result':
        case 'memory_push_result':
          settle(agentId, frame.requestId, frame);
          return true;
        case 'memory_status':
          statuses.set(agentId, {
            ready: frame.state === 'ready',
            lastErrorCode: frame.code ?? null,
          });
          return true;
        default:
          return false;
      }
    },
    list: (agentId) =>
      request<{ savePoints: SavePoint[] }>(
        agentId,
        { type: 'save_point_list', requestId: randomUUID() },
        'metadata',
        metadataTimeoutMs,
        (result) =>
          result.type === 'save_point_list_result' && result.ok
            ? { ok: true, value: { savePoints: result.savePoints ?? [] } }
            : {
                ok: false,
                code: result.type === 'save_point_list_result' ? (result.code ?? 'io') : 'io',
              },
        'timeout',
      ),
    revert: (agentId, commit) =>
      request<{ commit: string; savePoint?: SavePoint }>(
        agentId,
        { type: 'save_point_revert', requestId: randomUUID(), commit },
        'metadata',
        metadataTimeoutMs,
        (result) =>
          result.type === 'save_point_op_result' && result.ok && result.commit !== undefined
            ? {
                ok: true,
                value: {
                  commit: result.commit,
                  ...(result.savePoint === undefined ? {} : { savePoint: result.savePoint }),
                },
              }
            : {
                ok: false,
                code: result.type === 'save_point_op_result' ? (result.code ?? 'io') : 'io',
              },
        'timeout',
      ),
    tag: (agentId, commit, name) =>
      request<{ commit: string; tag: string }>(
        agentId,
        { type: 'save_point_tag', requestId: randomUUID(), commit, name },
        'metadata',
        metadataTimeoutMs,
        (result) =>
          result.type === 'save_point_op_result' && result.ok && result.commit !== undefined
            ? { ok: true, value: { commit: result.commit, tag: name } }
            : {
                ok: false,
                code: result.type === 'save_point_op_result' ? (result.code ?? 'io') : 'io',
              },
        'timeout',
      ),
    push: (agentId, input) =>
      request<{ pushed: true }>(
        agentId,
        {
          type: 'memory_push',
          requestId: randomUUID(),
          url: input.url,
          ...(input.credentialName === undefined ? {} : { credentialName: input.credentialName }),
          ...(input.credential === undefined ? {} : { credential: input.credential }),
        },
        'push',
        pushTimeoutMs,
        (result) =>
          result.type === 'memory_push_result'
            ? result.ok
              ? { ok: true, value: { pushed: true } }
              : { ok: false, code: result.code ?? 'io' }
            : { ok: false, code: 'io' },
        'timeout',
      ),
  };
}
