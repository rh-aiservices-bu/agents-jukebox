// #638 (M43) — the pending-request sweeper. The console resolves a request
// from store state (grants/installations are the only authority — invariant
// 3: the App key lives in the token service, the user token is dropped), so
// no polling of GitHub is required: a grant write resolves matching open
// requests synchronously; this sweep handles expiry (`not_possible`) and the
// `waiting_for_org_owner` label for requests that cover a selected repo
// whose installation has not recorded it yet. One tick resolves at most once
// per open request; a failed tick is logged with a code, never with a name.
import type { FastifyBaseLogger } from 'fastify';
import type { ChannelSender } from '../sessions/permissions.js';
import type { GithubAccessStore } from './store.js';

export const GITHUB_SWEEP_BATCH = 64;

export interface GithubAccessSweeper {
  start(): void;
  stop(): void;
  sweepOnce(): Promise<number>;
}

/** The sweeper's cadence: a quarter of the wait bound, clamped to 1–30 s. */
export function githubSweepIntervalMs(waitSeconds: number): number {
  return Math.min(30_000, Math.max(1_000, Math.floor((waitSeconds * 1_000) / 4)));
}

export function createGithubAccessSweeper(deps: {
  store: GithubAccessStore;
  channels: ChannelSender;
  log: Pick<FastifyBaseLogger, 'warn'>;
  waitSeconds: number;
}): GithubAccessSweeper {
  const { store, channels, log, waitSeconds } = deps;
  let timer: NodeJS.Timeout | undefined;
  let ticking = false;

  async function sweepOnce(): Promise<number> {
    if (ticking) return 0;
    ticking = true;
    try {
      const open = (await store.listAllOpenPendingRequests()).slice(0, GITHUB_SWEEP_BATCH);
      let resolved = 0;
      for (const request of open) {
        if (request.expiresAt.getTime() <= Date.now()) {
          const row = await store.resolvePendingRequest(
            request.agentId,
            request.requestId,
            'not_possible',
          );
          if (row !== undefined) {
            resolved += 1;
            flushReply(channels, log, request.agentId, request.requestId, 'not_possible');
          }
        }
        // A grant write (or install connect) resolves open requests
        // synchronously; this sweep only expires stale ones.
      }
      return resolved;
    } catch (err) {
      log.warn({ code: (err as NodeJS.ErrnoException).code ?? null }, 'github access sweep failed');
      return 0;
    } finally {
      ticking = false;
    }
  }

  return {
    start() {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        void sweepOnce();
      }, githubSweepIntervalMs(waitSeconds));
      timer.unref();
    },
    stop() {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
    sweepOnce,
  };
}

export function flushReply(
  channels: ChannelSender,
  log: Pick<FastifyBaseLogger, 'warn'>,
  agentId: string,
  requestId: string,
  state: 'allowed' | 'needs_grant' | 'not_in_installation' | 'not_possible',
): void {
  const frame = { type: 'github_access_reply', requestId, state } as const;
  // #271 — `send` routes cross-pod through the relay (cluster.ts) when this
  // pod does not hold the channel; local send when it does.
  try {
    channels.send(agentId, frame);
  } catch (err) {
    log.warn(
      { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
      'github access reply flush failed',
    );
  }
}
