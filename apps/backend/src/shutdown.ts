// #180 — graceful shutdown: the SIGTERM/SIGINT handler factory and the
// drain-bound env loader. On signal the process stops accepting requests
// (Fastify `closing` + `return503OnClosing` → 503), closes live terminal
// sockets with 1001 (the term preClose hook), stops the presence collector
// and the #356 permission sweeper, drains in-flight requests within the
// bounded grace, runs the Fastify
// onClose hooks (DB pool `end()`, `wss.close()`) and exits 0 — an overrun
// or an `app.close()` failure force-exits 1 (an in-flight agent DELETE cut
// past the bound is outcome-uncertain; #179's per-agent lock/replay
// semantics own the retry).
//
// Factory, not top-level `process.on` in `app.ts`: the ~25 DB-free
// `createApp` test call sites stay unchanged and tests inject `exit`.

import type { FastifyInstance } from 'fastify';
import type { PresenceCollector } from './agents/presence/collector.js';
import type { Reconciler } from './reconciler/index.js';
import type { PermissionSweeper, RetentionSweeper } from './sessions/index.js';

// --- loadShutdownConfig (SHUTDOWN_GRACE_MS) --------------------------------

export interface ShutdownConfig {
  graceMs: number;
}

const GRACE_MS_DEFAULT = 30_000;
const GRACE_MS_MIN = 1000;
const GRACE_MS_MAX = 120_000;
// Matches a plain decimal integer of 4-6 digits (1000-999999); the range
// check below narrows it to the accepted 1000-120000 window. Exemplar:
// agents/runtime.ts's DELETE_TIMEOUT_MS_PATTERN (widened one digit).
const GRACE_MS_PATTERN = /^[1-9][0-9]{3,5}$/;

export function loadShutdownConfig(env: Record<string, string | undefined>): ShutdownConfig {
  const raw = env.SHUTDOWN_GRACE_MS;
  if (raw === undefined || raw === '') {
    return { graceMs: GRACE_MS_DEFAULT };
  }
  const value = Number(raw);
  if (!GRACE_MS_PATTERN.test(raw) || value < GRACE_MS_MIN || value > GRACE_MS_MAX) {
    throw new Error(
      `SHUTDOWN_GRACE_MS value ${raw} is not an integer between ${GRACE_MS_MIN} and ${GRACE_MS_MAX}`,
    );
  }
  return { graceMs: value };
}

// --- createShutdownHandler --------------------------------------------------

export function createShutdownHandler(deps: {
  app: Pick<FastifyInstance, 'close' | 'log'>;
  // #372 — the reconciler stops FIRST: its timer is cleared, so no new tick
  // starts during the drain. A tick already in flight still runs — it can
  // claim one more batch before it observes the stop, and its current step
  // is not canceled; that step's lease heartbeat stops when the process
  // does, so a step cut at pool close leaves its lease to expire for the
  // next pod/boot (idempotent by design, ADR-018).
  reconciler: Pick<Reconciler, 'stop'>;
  presenceCollector: Pick<PresenceCollector, 'stop'>;
  // #356 — the permission timeout sweep stops before `app.close()`, like the
  // presence collector. A cut in-flight tick's rows stay due; the decision
  // CAS makes a retry idempotent (the presence residual's shape).
  permissionSweeper: Pick<PermissionSweeper, 'stop'>;
  // #362 — the content retention sweep stops before `app.close()` too. A cut
  // in-flight tick leaves rows due; the dead session's advisory lock is
  // released by the server and the next pod's tick repeats the idempotent
  // delete.
  retentionSweeper: Pick<RetentionSweeper, 'stop'>;
  graceMs: number;
  // The test hook — production leaves it unset (the real `process.exit`).
  exit?: (code: number) => void;
}): (signal: NodeJS.Signals) => Promise<void> {
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  // Closure state, per factory instance: the guard IS the once-semantics
  // (registration uses `process.on`, so a second signal re-enters this
  // closure and force-exits instead of re-entering `app.close()`).
  let shuttingDown = false;
  return async (signal) => {
    if (shuttingDown) {
      deps.app.log.warn({ signal }, 'shutdown: second signal received; forcing exit');
      exit(1);
      return;
    }
    shuttingDown = true;
    deps.app.log.info({ signal, graceMs: deps.graceMs }, 'shutdown: signal received; draining');
    // Stop scheduling work first: the reconciler's timer is cleared, so no
    // new tick starts, and the sweeps take no new batch. A tick already in
    // flight still runs — one awaiting the upgrade seed can still claim a
    // batch, and its workers can start further claimed rows; the current
    // step is not canceled and its heartbeat stops when the process does,
    // leaving the lease to expire for the next pod/boot (idempotent by
    // design, ADR-018).
    deps.reconciler.stop();
    deps.presenceCollector.stop();
    deps.permissionSweeper.stop();
    deps.retentionSweeper.stop();
    let drained = false;
    try {
      // `app.close()` sets `closing` (new requests → 503), runs the
      // preClose hooks (term sockets close 1001), stops accepting, waits
      // for in-flight requests and then runs the onClose hooks (pool
      // `end()`, `wss.close()`) — fastify@5.12.5 lib/fastify.js. The race
      // bounds it: an overrun force-exits rather than hanging the pod.
      await Promise.race([
        deps.app.close().then(() => {
          drained = true;
        }),
        new Promise<void>((resolve) => {
          setTimeout(resolve, deps.graceMs);
        }),
      ]);
    } catch (err) {
      deps.app.log.error({ err }, 'shutdown: app.close() failed; forcing exit');
      exit(1);
      return;
    }
    if (!drained) {
      deps.app.log.error(
        { graceMs: deps.graceMs },
        'shutdown: grace period expired before in-flight work drained; forcing exit',
      );
      exit(1);
      return;
    }
    deps.app.log.info('shutdown: drain complete');
    exit(0);
  };
}
