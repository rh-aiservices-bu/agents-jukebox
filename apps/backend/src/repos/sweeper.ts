import { CLONE_LABEL_KEY } from '@agents-jukebox/shared';
import type { FastifyBaseLogger } from 'fastify';

import type { BackendConfig } from '../config.js';
import type { CloneSweepCandidate, GatewayClient } from '../gateway/client.js';
import { DELETE_TIMEOUT_MS, TERMINAL_PHASES } from './clone.js';

/** The two facade members the sweep reads — the full GatewayClient satisfies it. */
type SweepGateway = Pick<GatewayClient, 'listCloneSweepCandidates' | 'deleteAndWait'>;
/** The two knobs the sweep reads — the full BackendConfig satisfies it. */
type SweepConfig = Pick<BackendConfig, 'cloneSweepIntervalMs' | 'cloneOrphanAgeMs'>;

export interface SweepOnceDeps {
  gateway: SweepGateway;
  ageMs: number;
  log: FastifyBaseLogger;
}

/**
 * One sweep tick: list clone-labeled sandboxes → filter → delete the
 * orphans. Unattended on a timer, so the whole body is catch-all: a
 * rejection must never escape (the interval would surface it as an
 * unhandled rejection); failures are logged and the next tick retries.
 */
export async function sweepOnce(deps: SweepOnceDeps): Promise<void> {
  try {
    const candidates: CloneSweepCandidate[] = await deps.gateway.listCloneSweepCandidates();
    for (const candidate of candidates) {
      // Four independent gates (spec Constraints) — a candidate must pass
      // ALL of them: labeled, terminal, aged, prefixed. An absent creation
      // timestamp fails the age gate (fail-safe: skipped, never swept).
      if (candidate.labels[CLONE_LABEL_KEY] === undefined) continue;
      if (TERMINAL_PHASES[candidate.phase] !== true) continue;
      if (candidate.createdAtMs === undefined) continue;
      if (Date.now() - candidate.createdAtMs < deps.ageMs) continue;
      if (!candidate.name.startsWith('clone-')) continue; // composeCloneCreateRequest's prefix (clone.ts:100)
      // Fire-and-forget (the clone.ts:237-241 pattern): one failed delete
      // must not stop the remaining candidates. The sweep's delete is
      // at-most-once and addressed by NAME (the SDK's delete RPC carries no
      // sandbox-id field — DeleteSandboxRequest is
      // workspaceScope/name/allowMissing/requestId only), so
      // `expectedSandboxId` does NOT protect the delete: if a NEW
      // `clone-<name>` is admitted between list and delete, the new
      // sandbox is the one deleted. The guard bounds only the wait —
      // `waitDeleted` returns early on an id mismatch, preventing a
      // spurious 120 s `DELETE_TIMEOUT_MS` wait when the name was
      // recycled; passing the listed id is still the right call. The
      // residual list→delete same-name-reuse race is shared with the
      // shipped pull-driven channel (clone.ts:237-241 passes the same
      // registry id to the same name-addressed delete). An empty id
      // (gateway omitted metadata.id) degrades to wait-until-absent.
      deps.gateway
        .deleteAndWait(candidate.name, DELETE_TIMEOUT_MS, candidate.sandboxId || undefined)
        .catch((err) => deps.log.error(err, 'clone orphan sweep delete failed'));
    }
  } catch (err) {
    deps.log.error(err, 'clone orphan sweep failed');
  }
}

export interface StartCloneSweeperDeps {
  gateway: SweepGateway;
  config: SweepConfig;
  log: FastifyBaseLogger;
}

/**
 * Runs one tick immediately (a backend restart is exactly the orphan
 * scenario: the registry is lost but the sandboxes persist), then on the
 * configured interval. A tick whose predecessor is still in flight is
 * skipped (a slow or non-conformant gateway must not pile up ticks).
 * `.unref()` so the timer never holds the process (or a vitest worker)
 * open. The default interval (60 s) keeps every existing route test
 * tick-free.
 */
export function startCloneSweeper(deps: StartCloneSweeperDeps): void {
  let tickInFlight = false;
  const tick = () => {
    if (tickInFlight) return; // previous tick still in flight — skip
    tickInFlight = true;
    void sweepOnce({
      gateway: deps.gateway,
      ageMs: deps.config.cloneOrphanAgeMs,
      log: deps.log,
    }).finally(() => {
      tickInFlight = false;
    });
  };
  void tick();
  const timer = setInterval(tick, deps.config.cloneSweepIntervalMs);
  timer.unref();
}
