// #637 — the per-agent path: one renewal per (agent, installation) holding at
// least one App-mode grant. The runtime truth is the console's
// `GET /internal/github-grants` projection, polled with the OIDC client-
// credentials bearer this pod already carries (the same mount the gateway
// connection uses); the mint body names the granted repository ids, so a
// grant outside the installation is refused BY GITHUB at mint time (a fixed
// mint error code here, never a token that overreaches).
//
// The provider instance is the slot the console composed at sandbox create
// (`aj-github-<agentId>`); this service never composes one (a slot the
// console does not exist for must not appear from here). Each slot carries
// exactly its agent's grant ids; removing the LAST grant for a (agent,
// installation) pair stops that slot's renewals AND deletes the provider
// instance — GitHub's own expiry is the bound for anything left behind, and
// the delete is the supervisor-snapshot-safe immediate cut.
//
// One renewal in flight per (agent, installation) — the same discipline as
// the connection loop (`renewal.ts`); a slow mint for one agent never delays
// another. A PAT-mode grant is skipped (the relay owns that slot, #641).
// When the deployment's App key is registered on a chart connection with
// `renew: false` the connection stays an installation→key registry only and
// renews nothing installation-wide (the "two paths" split, ADR-021).

import { githubAccessProviderName } from '@agents-jukebox/shared';
import { registerSecret } from '../credentials/scrub.js';
import {
  errorCode,
  type ProviderInit,
  type ProviderUpdate,
  type ProviderUpdateResult,
} from '../gateway/client.js';
import { type GitHubAppClient, GitHubAppError, type GitHubAppToken } from './github-app.js';

import type { GithubGrantsProjection, GithubGrantsSource } from './grants-source.js';

/** The rendezvous between the console and the service: an agent slot is
 *  addressable only under the console's composed name (`aj-github-<agentId>`;
 *  single source of truth in `@agents-jukebox/shared`). */
export const perAgentProviderName = githubAccessProviderName;

export interface PerAgentRegistryEntry {
  appId: string;
  /** The connection name — the key to `privateKeys`. */
  keyName: string;
  credentialKeys: readonly string[];
}

export interface PerAgentRenewerDeps {
  /** The installation→key registry built from the chart-listed connections.
   *  Empty = the per-agent path refuses every mint (an unknown installation
   *  is never minted); it self-corrects at the next poll when a connection
   *  appears. */
  registry: ReadonlyMap<string, PerAgentRegistryEntry>;
  /** The App keys by connection name (`privateKeys` from the loader). */
  privateKeys: ReadonlyMap<string, string>;
  profile: string;
  /** #637/S26-Q3 (documented alternative): a dual-host profile id that
   *  carries both github.com and api.github.com on ONE token. Empty =
   *  the configured `profile`. */
  dualHostProfile: string;
  source: GithubGrantsSource;
  github: GitHubAppClient;
  gateway: {
    getProvider(name: string): Promise<{ name: string; type: string }>;
    createProvider(init: ProviderInit): Promise<void>;
    updateProvider(update: ProviderUpdate): Promise<ProviderUpdateResult>;
    deleteProvider(name: string): Promise<void>;
  };
  log: {
    info(obj: Record<string, unknown>, msg: string): void;
    warn(obj: Record<string, unknown>, msg: string): void;
  };
  /** The POST to the console's delivery-done endpoint (best-effort; the
   *  open request rows expire on their own if this fails). The console
   *  resolves open requests by `repository_full_name`, so the names ride
   *  the wire. */
  deliveryDone?: (agentId: string, repositoryFullNames: readonly string[]) => Promise<void>;
  renewBeforeMs: number;
  pollMs: number;
  now?: () => number;
  stopWaitMs?: number;
}

export interface PerAgentReport {
  /** Slots the poll returned (agents with ≥1 App-mode grant). */
  slots: number;
  delivered: number;
  failed: number;
  skipped: number;
  /** Slots deleted because their agent lost every grant for that installation. */
  deleted: number;
}

export interface PerAgentRenewer {
  /** One pass over the projected slots (bounded poll; never rejects). */
  tick(): Promise<PerAgentReport>;
  /** Arms the per-slot `pollMs` wake-ups after the first poll. */
  start(): void;
  /** Cancels every slot's wake-up and drains in-flight renewals, bounded. */
  stop(): Promise<void>;
}

const STOP_WAIT_MS_DEFAULT = 10_000;
const REPO_ID_PATTERN = /^[1-9][0-9]{0,19}$/;

type SlotOutcome = 'delivered' | 'failed';

interface SlotState {
  expiresAt?: number;
  releaseScrub?: () => void;
  renewal?: Promise<SlotOutcome>;
  timer?: NodeJS.Timeout;
}

function keyOf(agentId: string, installationId: string): string {
  return `${agentId}/${installationId}`;
}

export function createPerAgentRenewer(deps: PerAgentRenewerDeps): PerAgentRenewer {
  const now = deps.now ?? Date.now;
  const stopWaitMs = deps.stopWaitMs ?? STOP_WAIT_MS_DEFAULT;
  const profile = deps.dualHostProfile !== '' ? deps.dualHostProfile : deps.profile;
  const states = new Map<string, SlotState>();
  let started = false;
  let generation = 0;

  const stateFor = (agentId: string, installationId: string): SlotState => {
    const key = keyOf(agentId, installationId);
    let state = states.get(key);
    if (state === undefined) {
      state = {};
      states.set(key, state);
    }
    return state;
  };

  const projectionSlots = (
    projection: GithubGrantsProjection,
  ): Array<{
    agentId: string;
    installationId: string;
    repositoryIds: readonly number[];
    repositoryFullNames: readonly string[];
    credentialKeys: readonly string[];
    appId: string;
    keyName: string;
    provider: string;
  }> => {
    // #637 — one installation per agent (the spec composes ONE provider slot
    // per agent at sandbox create; the console composes exactly one GitHub
    // provider when the deployment configured the App). An agent with grants
    // on two installations keeps the FIRST installation's slot; grants on the
    // other are counted and logged (fixed code) — never both minted, which
    // would thrash one provider. Multi-installation is the documented
    // degradation until a later item composes one slot per (agent, install).
    const bySlot = new Map<
      string,
      { installationId: string; repositoryIds: Set<number>; names: Set<string> }
    >();
    const installationByAgent = new Map<string, string>();
    for (const row of projection.grants) {
      if (row.authMode === 'pat') continue; // #641 owns the relay slot
      if (row.desiredState !== 'running') continue; // stopped: no mint until it starts
      if (!REPO_ID_PATTERN.test(row.installationId)) continue;
      if (!REPO_ID_PATTERN.test(row.repositoryId)) continue;
      const entry = deps.registry.get(row.installationId);
      if (entry === undefined) continue; // no App key registered for it
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(row.agentId)) {
        continue;
      }
      const claimed = installationByAgent.get(row.agentId);
      if (claimed === undefined) {
        installationByAgent.set(row.agentId, row.installationId);
      } else if (claimed !== row.installationId) {
        deps.log.warn(
          { agentId: row.agentId, code: 'multi_installation_split' },
          'token-service: per-agent grants span two installations; first kept, rest skipped',
        );
        continue;
      }
      const key = keyOf(row.agentId, installationByAgent.get(row.agentId) as string);
      let slot = bySlot.get(key);
      if (slot === undefined) {
        slot = {
          installationId: installationByAgent.get(row.agentId) as string,
          repositoryIds: new Set<number>(),
          names: new Set<string>(),
        };
        bySlot.set(key, slot);
      }
      slot.repositoryIds.add(Number(row.repositoryId));
      slot.names.add(row.repositoryFullName);
    }
    const out: Array<{
      agentId: string;
      installationId: string;
      repositoryIds: readonly number[];
      repositoryFullNames: readonly string[];
      credentialKeys: readonly string[];
      appId: string;
      keyName: string;
      provider: string;
    }> = [];
    for (const [key, slot] of bySlot) {
      const [agentId, installationId] = key.split('/') as [string, string];
      const entry = deps.registry.get(installationId) as PerAgentRegistryEntry;
      out.push({
        agentId,
        installationId,
        repositoryIds: [...slot.repositoryIds].sort((a, b) => a - b),
        repositoryFullNames: [...slot.names].sort(),
        credentialKeys: entry.credentialKeys,
        appId: entry.appId,
        keyName: entry.keyName,
        provider: perAgentProviderName(agentId),
      });
    }
    return out;
  };

  const privateKeyFor = (keyName: string): string => {
    const pem = deps.privateKeys.get(keyName);
    if (pem === undefined) {
      throw new Error(`token-service: no private key loaded for App '${keyName}'`);
    }
    return pem;
  };

  const deliver = async (slot: {
    agentId: string;
    installationId: string;
    repositoryIds: readonly number[];
    repositoryFullNames: readonly string[];
    credentialKeys: readonly string[];
    appId: string;
    keyName: string;
    provider: string;
  }): Promise<number> => {
    const minted: GitHubAppToken = await deps.github.createInstallationToken({
      appId: slot.appId,
      installationId: slot.installationId,
      privateKeyPem: privateKeyFor(slot.keyName),
      repositoryIds: slot.repositoryIds,
    });
    const state = states.get(keyOf(slot.agentId, slot.installationId)) as SlotState;
    state.releaseScrub?.();
    state.releaseScrub = registerSecret(minted.token);

    const credentials: Record<string, string> = {};
    const credentialExpirationTimes: Record<string, number> = {};
    for (const key of slot.credentialKeys) {
      credentials[key] = minted.token;
      credentialExpirationTimes[key] = minted.expiresAt;
    }
    const values = {
      name: slot.provider,
      credentials,
      credentialExpirationTimes,
      profileWorkspace: '',
    };
    let targets = 0;
    let existing: { name: string; type: string } | undefined;
    try {
      existing = await deps.gateway.getProvider(slot.provider);
    } catch (err) {
      if (errorCode(err) !== 'not_found') {
        throw err;
      }
    }
    if (existing === undefined) {
      await deps.gateway.createProvider({ ...values, type: profile });
    } else {
      const result = await deps.gateway.updateProvider({ ...values, type: existing.type });
      targets = result.targets;
    }
    state.expiresAt = minted.expiresAt;
    return targets;
  };

  const begin = (
    slot: {
      agentId: string;
      installationId: string;
      repositoryIds: readonly number[];
      repositoryFullNames: readonly string[];
      credentialKeys: readonly string[];
      appId: string;
      keyName: string;
      provider: string;
    },
    state: SlotState,
  ): Promise<SlotOutcome> | undefined => {
    if (state.renewal !== undefined) {
      deps.log.info(
        { agentId: slot.agentId, installationId: slot.installationId },
        'token-service: per-agent renewal skipped (previous renewal still running)',
      );
      return undefined;
    }
    if (state.expiresAt !== undefined && state.expiresAt - now() > deps.renewBeforeMs) {
      return undefined;
    }
    const promise = (async (): Promise<SlotOutcome> => {
      try {
        const targets = await deliver(slot);
        if (deps.deliveryDone !== undefined) {
          // Best-effort after the write: a failure here leaves the open
          // request rows to expire on their own; the token is in the slot.
          try {
            await deps.deliveryDone(slot.agentId, slot.repositoryFullNames);
          } catch (err) {
            const code =
              err instanceof Error &&
              'code' in err &&
              typeof (err as { code?: unknown }).code === 'string'
                ? (err as { code: string }).code
                : 'delivery_done_failed';
            deps.log.warn(
              { agentId: slot.agentId, code },
              'token-service: per-agent delivery-done post failed',
            );
          }
        }
        deps.log.info(
          {
            agentId: slot.agentId,
            installationId: slot.installationId,
            expiresAt: new Date(state.expiresAt as number).toISOString(),
            targets,
            repositories: slot.repositoryIds.length,
          },
          'token-service: per-agent installation token delivered',
        );
        return 'delivered';
      } catch (err) {
        const code = err instanceof GitHubAppError ? err.code : (errorCode(err) ?? 'internal');
        const fields: Record<string, unknown> = {
          agentId: slot.agentId,
          installationId: slot.installationId,
          code,
        };
        if (err instanceof GitHubAppError && err.status !== undefined) {
          fields.status = err.status;
        }
        deps.log.warn(fields, 'token-service: per-agent installation token not delivered');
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

  // Track per-agent consecutive empty polls (successful fetches only). A
  // single empty projection is never enough to delete a provider: the
  // console may be mid-migration, or an agent's grant could be the sole row
  // in flight. TWO consecutive empty projections, each observed through a
  // real `source.fetch()`, are required before the slot goes away.
  const emptyPollsByAgent = new Map<string, number>();

  // An agent's slot is "still desired" when at least one grant of its
  // chosen (first) installation survives in this projection, whatever the
  // agent's desired_state — the same shape `desiredFromProjection` used to
  // compute, but limited to the SLOT-driving rows, so a stopped agent with
  // grants is never counted as "grants gone" just because it is paused.
  const desiredAgentIds = (projection: GithubGrantsProjection): Set<string> => {
    const firstByAgent = new Map<string, string>();
    const present = new Set<string>();
    for (const row of projection.grants) {
      if (row.authMode === 'pat') continue;
      if (!REPO_ID_PATTERN.test(row.installationId)) continue;
      if (!REPO_ID_PATTERN.test(row.repositoryId)) continue;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(row.agentId)) {
        continue;
      }
      const claimed = firstByAgent.get(row.agentId);
      if (claimed === undefined) {
        firstByAgent.set(row.agentId, row.installationId);
      }
      if (firstByAgent.get(row.agentId) === row.installationId) {
        present.add(row.agentId);
      }
    }
    return present;
  };

  const markEmpty = (projection: GithubGrantsProjection): void => {
    const present = desiredAgentIds(projection);
    for (const key of states.keys()) {
      const agentId = key.split('/')[0] as string;
      if (!present.has(agentId)) {
        emptyPollsByAgent.set(agentId, (emptyPollsByAgent.get(agentId) ?? 0) + 1);
      }
    }
    for (const key of states.keys()) {
      const agentId = key.split('/')[0] as string;
      if (present.has(agentId)) {
        emptyPollsByAgent.set(agentId, 0);
      }
    }
  };

  const reconcileDeletions = async (projection: GithubGrantsProjection): Promise<number> => {
    markEmpty(projection);
    let deleted = 0;
    const byAgent = new Map<string, string[]>();
    for (const key of states.keys()) {
      const agentId = key.split('/')[0] as string;
      const list = byAgent.get(agentId) ?? [];
      list.push(key);
      byAgent.set(agentId, list);
    }
    for (const [agentId, keys] of byAgent) {
      const empties = emptyPollsByAgent.get(agentId) ?? 0;
      if (empties < 2) continue;
      // The agent lost every App-mode grant across (at least) two polls.
      // One provider exists per agent: delete it, drop every slot state.
      try {
        await deps.gateway.deleteProvider(perAgentProviderName(agentId));
        deleted += 1;
        deps.log.info({ agentId }, 'token-service: per-agent slot deleted (grants removed)');
      } catch (err) {
        const code = errorCode(err) ?? 'internal';
        deps.log.warn({ agentId, code }, 'token-service: per-agent slot deletion failed');
        continue;
      }
      for (const key of keys) {
        const state = states.get(key) as SlotState;
        if (state.timer !== undefined) {
          clearTimeout(state.timer);
        }
        if (state.renewal !== undefined) {
          void state.renewal.then(
            () => void 0,
            () => void 0,
          );
        }
        states.delete(key);
      }
      emptyPollsByAgent.delete(agentId);
    }
    return deleted;
  };

  // #637 — the last successfully fetched projection, shared between tick()
  // and start(). Never projected to callers; never outside this closure.
  let lastProjection: GithubGrantsProjection | undefined;

  const tick = async (): Promise<PerAgentReport> => {
    const report: PerAgentReport = {
      slots: 0,
      delivered: 0,
      failed: 0,
      skipped: 0,
      deleted: 0,
    };
    let projection: GithubGrantsProjection;
    try {
      projection = await deps.source.fetch();
    } catch (err) {
      const code =
        err instanceof Error &&
        'code' in err &&
        typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'grants_unreachable';
      // Fixed code only, never a body or a URL a caller pasted.
      deps.log.warn({ code }, 'token-service: per-agent grants poll failed');
      return report;
    }
    lastProjection = projection;
    report.deleted = await reconcileDeletions(projection);
    const slots = projectionSlots(projection);
    report.slots = slots.length;
    const renewals: Array<Promise<SlotOutcome>> = [];
    for (const slot of slots) {
      const state = stateFor(slot.agentId, slot.installationId);
      const renewal = begin(slot, state);
      if (renewal === undefined) {
        report.skipped += 1;
      } else {
        renewals.push(renewal);
      }
      // #637 — arm the slot's own wake-up when it has none (a slot appears
      // only at the poll that sees its grants; nothing else schedules it).
      if (started && state.timer === undefined) {
        schedule(slot.agentId, slot.installationId, slot, state, generation);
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

  const schedule = (
    agentId: string,
    installationId: string,
    slot: {
      agentId: string;
      installationId: string;
      repositoryIds: readonly number[];
      repositoryFullNames: readonly string[];
      credentialKeys: readonly string[];
      appId: string;
      keyName: string;
      provider: string;
    },
    state: SlotState,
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
      const renewal = begin(slot, state);
      const settled = (): void => {
        schedule(agentId, installationId, slot, state, thisGeneration);
      };
      if (renewal === undefined) {
        settled();
      } else {
        void renewal.then(settled, settled);
      }
    }, wait);
    timer.unref();
    state.timer = timer;
  };

  // #637 — the per-slot wake-up is armed in tick() (via schedule()) for
  // every slot with no timer yet; start() passes the first-poll projection
  // through the same path, so there is ONE place that owns arming.

  return {
    tick,
    start() {
      if (started) {
        return;
      }
      started = true;
      generation += 1;
      const thisGeneration = generation;
      // #637 — the first poll boots the per-slot wake-ups. ONE fetch through
      // tick(); scheduling reuses that result (no second poll at boot).
      void tick().then(() => {
        if (!started || generation !== thisGeneration) {
          return;
        }
        const projection = lastProjection;
        if (projection === undefined) {
          // tick() failed to fetch; the connection path is the keep-alive;
          // per-slot wake-ups engage on the first successful tick via the
          // timer chain the next re-arm installs. Nothing more to do here.
          return;
        }
        // Slots with no timer get theirs here (one-shot); the tick loop
        // already armed any slot it touched. This covers a projection whose
        // slots were ALL skipped, so nothing had a reason to arm.
        for (const slot of projectionSlots(projection)) {
          const state = stateFor(slot.agentId, slot.installationId);
          if (state.timer === undefined) {
            schedule(slot.agentId, slot.installationId, slot, state, thisGeneration);
          }
        }
      });
    },
    async stop() {
      started = false;
      generation += 1;
      const pending: Array<Promise<SlotOutcome>> = [];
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
