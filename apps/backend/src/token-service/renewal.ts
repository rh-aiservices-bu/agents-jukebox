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
  /** One pass over every connection; never rejects (each is caught). */
  tick(): Promise<RenewalReport>;
  /** Immediate first tick + `setInterval(pollMs).unref()`. */
  start(): void;
  /** Clears the interval and awaits the in-flight tick, bounded by
   *  `stopWaitMs`; the bounded wait is unref'd and cancelled when the tick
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

  const tick = async (): Promise<RenewalReport> => {
    if (running) {
      deps.log.info(
        { connections: deps.connections.length },
        'token-service: tick skipped (previous tick still running)',
      );
      return { delivered: 0, failed: 0, skipped: deps.connections.length };
    }
    running = true;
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
    const promise = tick();
    inflight = promise;
    void promise.finally(() => {
      if (inflight === promise) {
        inflight = undefined;
      }
    });
    return promise;
  };

  return {
    tick: kick,
    start() {
      if (timer !== undefined) {
        return;
      }
      void kick();
      timer = setInterval(() => {
        void kick();
      }, deps.pollMs);
      timer.unref();
    },
    async stop() {
      if (timer !== undefined) {
        clearInterval(timer);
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
