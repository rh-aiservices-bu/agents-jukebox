// #389 (M29 28.4) — the mint / deliver / renew loop. I/O only through two
// seams (the GitHub client and the narrow gateway Pick), so every case runs
// with a fake GitHub API, a fake gateway and an injected clock.
//
// Log contract: fixed messages with `{connection, provider, expiresAt,
// targets}` (success), `{connection, provider, code, status?}` (failure) and
// `{connections}` (skip). Never a token, a JWT, a PEM, a response body, a
// GitHub message or a credential key's value (invariant 3) — and every
// minted token is additionally registered with the log scrubber.

import { registerSecret } from '../credentials/scrub.js';
import {
  errorCode,
  type ProviderInit,
  type ProviderUpdate,
  type ProviderUpdateResult,
} from '../gateway/client.js';
import type { GitHubAppConnection } from './config.js';
import { type GitHubAppClient, GitHubAppError, type GitHubAppToken } from './github-app.js';

/** The three facade members the loop needs (the `CredentialGateway` Pick
 *  pattern, `credentials/routes.ts:58-66`). */
export interface TokenServiceGateway {
  getProvider(name: string): Promise<{ name: string; type: string }>;
  createProvider(init: ProviderInit): Promise<void>;
  updateProvider(update: ProviderUpdate): Promise<ProviderUpdateResult>;
}

/** Structural log slice (`credentials/refresh.ts:19-20`
 *  `CredentialRefreshLog`): pino's `app.log` and the test fakes satisfy it. */
export interface TokenServiceLog {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface TokenRenewerDeps {
  connections: readonly GitHubAppConnection[];
  profile: string;
  privateKeys: ReadonlyMap<string, string>;
  github: GitHubAppClient;
  gateway: TokenServiceGateway;
  log: TokenServiceLog;
  renewBeforeMs: number;
  /** The MAXIMUM wait between passes; the loop shortens it so a wake-up
   *  lands on the next renewal point (`expiresAt - renewBeforeMs`). */
  pollMs: number;
  now?: () => number; // default Date.now
  stopWaitMs?: number; // default 10_000
}

export interface RenewalReport {
  delivered: number;
  failed: number;
  skipped: number;
}

export interface TokenRenewer {
  /** One pass over every connection; never rejects (each is caught). A
   *  call made while a pass is running is all-skipped and never stands in
   *  for the real pass (the tracked in-flight promise stays the real one). */
  tick(): Promise<RenewalReport>;
  /** Immediate first tick, then an unref'd chained wake-up: never more
   *  than `pollMs` later and shortened to land on the next renewal point,
   *  so a tick fires no later than the instant `renewBeforeMs` remains. */
  start(): void;
  /** Cancels the pending wake-up and awaits the REAL in-flight tick,
   *  bounded by `stopWaitMs` (a skipped overlapping poll never stands in
   *  for it); the bounded wait is unref'd and cancelled when the tick
   *  finishes first, so a clean stop leaves no timer behind. */
  stop(): Promise<void>;
}

const STOP_WAIT_MS_DEFAULT = 10_000;

interface ConnectionState {
  expiresAt?: number;
  releaseScrub?: () => void;
}

export function createTokenRenewer(deps: TokenRenewerDeps): TokenRenewer {
  const now = deps.now ?? Date.now;
  const stopWaitMs = deps.stopWaitMs ?? STOP_WAIT_MS_DEFAULT;
  const states = new Map<string, ConnectionState>();
  let running = false;
  let started = false;
  let generation = 0;
  let timer: NodeJS.Timeout | undefined;
  let inflight: Promise<RenewalReport> | undefined;

  const privateKeyFor = (name: string): string => {
    const pem = deps.privateKeys.get(name);
    if (pem === undefined) {
      throw new Error(`token-service: no private key loaded for connection '${name}'`);
    }
    return pem;
  };

  const deliver = async (connection: GitHubAppConnection): Promise<number> => {
    const minted: GitHubAppToken = await deps.github.createInstallationToken({
      appId: connection.appId,
      installationId: connection.installationId,
      privateKeyPem: privateKeyFor(connection.name),
    });
    const state = states.get(connection.name) as ConnectionState;
    // The belt beside the braces: the previous token's registration is
    // released before the new one registers, so an accidental log line
    // still renders `[redacted-credential]`.
    state.releaseScrub?.();
    state.releaseScrub = registerSecret(minted.token);

    const credentials: Record<string, string> = {};
    const credentialExpirationTimes: Record<string, number> = {};
    for (const key of connection.credentialKeys) {
      credentials[key] = minted.token;
      credentialExpirationTimes[key] = minted.expiresAt;
    }
    const values = {
      name: connection.provider,
      credentials,
      credentialExpirationTimes,
      profileWorkspace: '',
    };
    let targets = 0;
    let existing: { name: string; type: string } | undefined;
    try {
      existing = await deps.gateway.getProvider(connection.provider);
    } catch (err) {
      // Any other read failure (unavailable, deadline_exceeded, …) is a
      // delivery failure: never guess-create over an unknown state.
      if (errorCode(err) !== 'not_found') {
        throw err;
      }
    }
    if (existing === undefined) {
      await deps.gateway.createProvider({ ...values, type: deps.profile });
    } else {
      const result = await deps.gateway.updateProvider({ ...values, type: existing.type });
      targets = result.targets;
    }
    state.expiresAt = minted.expiresAt;
    return targets;
  };

  // The pass itself: the re-entrancy guard lives in `kick`, so ONLY a real
  // pass is ever assigned to `inflight`.
  const tick = async (): Promise<RenewalReport> => {
    const report: RenewalReport = { delivered: 0, failed: 0, skipped: 0 };
    try {
      for (const connection of deps.connections) {
        let state = states.get(connection.name);
        if (state === undefined) {
          state = {};
          states.set(connection.name, state);
        }
        if (state.expiresAt !== undefined && state.expiresAt - now() > deps.renewBeforeMs) {
          report.skipped += 1;
          continue;
        }
        try {
          const targets = await deliver(connection);
          report.delivered += 1;
          deps.log.info(
            {
              connection: connection.name,
              provider: connection.provider,
              expiresAt: new Date(state.expiresAt as number).toISOString(),
              targets,
            },
            'token-service: installation token delivered',
          );
        } catch (err) {
          report.failed += 1;
          // state.expiresAt is unchanged: the next tick retries.
          const code = err instanceof GitHubAppError ? err.code : (errorCode(err) ?? 'internal');
          const fields: Record<string, unknown> = {
            connection: connection.name,
            provider: connection.provider,
            code,
          };
          if (err instanceof GitHubAppError && err.status !== undefined) {
            fields.status = err.status;
          }
          deps.log.warn(fields, 'token-service: installation token not delivered');
        }
      }
    } finally {
      running = false;
    }
    return report;
  };

  const kick = (): Promise<RenewalReport> => {
    if (running) {
      deps.log.info(
        { connections: deps.connections.length },
        'token-service: tick skipped (previous tick still running)',
      );
      // Deliberately never touches `inflight`: this pass did no work, so
      // `stop()` must keep draining the real pending one.
      return Promise.resolve<RenewalReport>({
        delivered: 0,
        failed: 0,
        skipped: deps.connections.length,
      });
    }
    running = true;
    const promise = tick();
    inflight = promise;
    const clear = (): void => {
      if (inflight === promise) {
        inflight = undefined;
      }
    };
    void promise.then(clear, clear);
    return promise;
  };

  /**
   * The next wake-up, in ms: never more than `pollMs` (the documented poll
   * cadence, and the retry cadence after a failed delivery) and shortened to
   * land on the earliest renewal point — `expiresAt - renewBeforeMs` —
   * whenever that point is nearer. Without the shortening a pass could step
   * over the point and find the token at (or past) expiry; with it a tick
   * fires no later than the instant `renewBeforeMs` remains. A connection
   * that is already due or overdue (a failed delivery keeps its old expiry)
   * is left to the full `pollMs` retry, never a busy loop.
   */
  const nextWaitMs = (): number => {
    let wait = deps.pollMs;
    const nowMs = now();
    for (const connection of deps.connections) {
      const expiresAt = states.get(connection.name)?.expiresAt;
      if (expiresAt === undefined) {
        continue;
      }
      const dueIn = expiresAt - deps.renewBeforeMs - nowMs;
      if (dueIn > 0 && dueIn < wait) {
        wait = dueIn;
      }
    }
    return wait;
  };

  /** One chained, unref'd wake-up per running generation. */
  const schedule = (thisGeneration: number): void => {
    if (!started || generation !== thisGeneration || timer !== undefined) {
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      // `tick` never rejects (each connection is caught); rescheduling on
      // both settlement paths keeps the loop alive even if one ever did.
      const settled = (): void => {
        schedule(thisGeneration);
      };
      void kick().then(settled, settled);
    }, nextWaitMs());
    timer.unref();
  };

  return {
    tick: kick,
    start() {
      if (started) {
        return;
      }
      started = true;
      generation += 1;
      const thisGeneration = generation;
      const settled = (): void => {
        schedule(thisGeneration);
      };
      void kick().then(settled, settled);
    },
    async stop() {
      started = false;
      generation += 1;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      const pending = inflight;
      if (pending === undefined) {
        return;
      }
      // Bounded wait, unref'd so it cannot hold the process open, and
      // cleared the moment the in-flight tick wins the race — a clean stop
      // leaves no dangling timer.
      let waitTimer: NodeJS.Timeout | undefined;
      const wait = new Promise<void>((resolve) => {
        waitTimer = setTimeout(resolve, stopWaitMs);
        waitTimer.unref();
      });
      try {
        await Promise.race([pending, wait]);
      } finally {
        clearTimeout(waitTimer);
      }
    },
  };
}
