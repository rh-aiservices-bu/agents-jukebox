// #389 (M29 28.4) — the mint / deliver / renew loop. I/O only through two
// seams (the GitHub client and the narrow gateway Pick), so every case runs
// with a fake GitHub API, a fake gateway and an injected clock.
//
// Log contract: fixed messages with `{connection, provider, expiresAt,
// targets}` (success), `{connection, provider, code, status?}` (failure) and
// `{connection, provider}` (a renewal skipped because the previous one for
// that connection is still running). Never a token, a JWT, a PEM, a response
// body, a GitHub message or a credential key's value (invariant 3) — and
// every minted token is additionally registered with the log scrubber.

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
  /** The MAXIMUM wait between renewals of one connection; that connection's
   *  own wake-up is shortened so it lands on its renewal point
   *  (`expiresAt - renewBeforeMs`). */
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
  /** One pass over every connection: every due connection starts its own
   *  renewal at once and the pass awaits them together, so a slow delivery
   *  for one never delays another. Never rejects; a connection whose
   *  previous renewal is still in flight is skipped, never duplicated. */
  tick(): Promise<RenewalReport>;
  /** Starts one independent, unref'd wake-up per connection: renew now,
   *  then no later than `pollMs` later and shortened to land on that
   *  connection's renewal point, so its renewal starts no later than the
   *  instant `renewBeforeMs` remains. */
  start(): void;
  /** Cancels every connection's wake-up and drains all in-flight renewals,
   *  bounded by `stopWaitMs`; the bounded wait is unref'd and cancelled when
   *  the renewals finish first, so a clean stop leaves no timer behind. */
  stop(): Promise<void>;
}

const STOP_WAIT_MS_DEFAULT = 10_000;

type RenewalOutcome = 'delivered' | 'failed';

interface ConnectionState {
  expiresAt?: number;
  releaseScrub?: () => void;
  /** Exactly one renewal per connection may be in flight at a time. */
  renewal?: Promise<RenewalOutcome>;
  /** This connection's own next wake-up; its timer is unref'd. */
  timer?: NodeJS.Timeout;
}

export function createTokenRenewer(deps: TokenRenewerDeps): TokenRenewer {
  const now = deps.now ?? Date.now;
  const stopWaitMs = deps.stopWaitMs ?? STOP_WAIT_MS_DEFAULT;
  const states = new Map<string, ConnectionState>();
  let started = false;
  let generation = 0;

  const stateFor = (connection: GitHubAppConnection): ConnectionState => {
    let state = states.get(connection.name);
    if (state === undefined) {
      state = {};
      states.set(connection.name, state);
    }
    return state;
  };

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
    const state = stateFor(connection);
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

  /**
   * Starts one connection's renewal unless its previous one is still in
   * flight or its token is not due. The returned promise never rejects (the
   * delivery error is logged and reported as `failed`); `undefined` means
   * the connection was skipped. One in-flight renewal per connection is the
   * whole re-entrancy contract: renewals of DIFFERENT connections never wait
   * for each other.
   */
  const begin = (
    connection: GitHubAppConnection,
    state: ConnectionState,
  ): Promise<RenewalOutcome> | undefined => {
    if (state.renewal !== undefined) {
      deps.log.info(
        { connection: connection.name, provider: connection.provider },
        'token-service: renewal skipped (previous renewal still running)',
      );
      return undefined;
    }
    if (state.expiresAt !== undefined && state.expiresAt - now() > deps.renewBeforeMs) {
      return undefined;
    }
    const promise = (async (): Promise<RenewalOutcome> => {
      try {
        const targets = await deliver(connection);
        deps.log.info(
          {
            connection: connection.name,
            provider: connection.provider,
            expiresAt: new Date(state.expiresAt as number).toISOString(),
            targets,
          },
          'token-service: installation token delivered',
        );
        return 'delivered';
      } catch (err) {
        // state.expiresAt is unchanged: the next wake-up retries.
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
        return 'failed';
      }
    })();
    state.renewal = promise;
    const clear = (): void => {
      if (state.renewal === promise) {
        state.renewal = undefined;
      }
    };
    void promise.then(clear, clear);
    return promise;
  };

  // One pass: start every due connection's renewal before awaiting any of
  // them, so the slowest delivery cannot serialize the others behind it.
  const tick = async (): Promise<RenewalReport> => {
    const report: RenewalReport = { delivered: 0, failed: 0, skipped: 0 };
    const renewals: Array<Promise<RenewalOutcome>> = [];
    for (const connection of deps.connections) {
      const renewal = begin(connection, stateFor(connection));
      if (renewal === undefined) {
        report.skipped += 1;
      } else {
        renewals.push(renewal);
      }
    }
    for (const outcome of await Promise.all(renewals)) {
      if (outcome === 'delivered') {
        report.delivered += 1;
      } else {
        report.failed += 1;
      }
    }
    return report;
  };

  /**
   * Arms one connection's own unref'd wake-up: never more than `pollMs` (the
   * documented poll cadence, and the retry cadence after a failed delivery)
   * and shortened to land on that connection's renewal point. A connection
   * that is already due or overdue (a failed delivery keeps its old expiry)
   * is left to the full `pollMs` retry, never a busy loop. Re-arming replaces
   * the previous wake-up, so concurrent settle paths cannot leave a second
   * timer behind.
   */
  const schedule = (
    connection: GitHubAppConnection,
    state: ConnectionState,
    thisGeneration: number,
  ): void => {
    if (!started || generation !== thisGeneration) {
      return;
    }
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    let wait = deps.pollMs;
    if (state.expiresAt !== undefined) {
      const dueIn = state.expiresAt - deps.renewBeforeMs - now();
      if (dueIn > 0 && dueIn < wait) {
        wait = dueIn;
      }
    }
    const timer = setTimeout(() => {
      if (state.timer !== timer) {
        return; // superseded by a newer wake-up
      }
      state.timer = undefined;
      if (!started || generation !== thisGeneration) {
        return;
      }
      const renewal = begin(connection, state);
      const settled = (): void => {
        schedule(connection, state, thisGeneration);
      };
      // `begin` never rejects; both settlement paths re-arm the loop. A busy
      // connection still re-arms here: its in-flight renewal was not started
      // by this timer (a manual tick, or an earlier wake-up), so it may have
      // no settle path left that re-arms this loop.
      if (renewal === undefined) {
        settled();
      } else {
        void renewal.then(settled, settled);
      }
    }, wait);
    timer.unref();
    state.timer = timer;
  };

  const startConnection = (
    connection: GitHubAppConnection,
    state: ConnectionState,
    thisGeneration: number,
  ): void => {
    const renewal = begin(connection, state);
    const settled = (): void => {
      schedule(connection, state, thisGeneration);
    };
    if (renewal === undefined) {
      settled();
    } else {
      void renewal.then(settled, settled);
    }
  };

  return {
    tick,
    start() {
      if (started) {
        return;
      }
      started = true;
      generation += 1;
      const thisGeneration = generation;
      for (const connection of deps.connections) {
        if (connection.renew === false) {
          continue;
        }
        startConnection(connection, stateFor(connection), thisGeneration);
      }
    },
    async stop() {
      started = false;
      generation += 1;
      const pending: Array<Promise<RenewalOutcome>> = [];
      for (const state of states.values()) {
        if (state.timer !== undefined) {
          clearTimeout(state.timer);
          state.timer = undefined;
        }
        if (state.renewal !== undefined) {
          pending.push(state.renewal);
        }
      }
      if (pending.length === 0) {
        return;
      }
      // One bounded wait for ALL in-flight renewals, unref'd so it cannot
      // hold the process open, and cleared the moment they win the race — a
      // clean stop leaves no dangling timer.
      let waitTimer: NodeJS.Timeout | undefined;
      const wait = new Promise<void>((resolve) => {
        waitTimer = setTimeout(resolve, stopWaitMs);
        waitTimer.unref();
      });
      try {
        await Promise.race([Promise.allSettled(pending), wait]);
      } finally {
        clearTimeout(waitTimer);
      }
    },
  };
}
