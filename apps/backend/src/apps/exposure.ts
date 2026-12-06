// #113 — the exposure lifecycle (decision 4). One instance per process
// (`index.ts` builds it before the runtime and threads the SAME object into
// both the runtime's warm-up/forget and the proxy's `decide`), so a
// `forget()` from a lifecycle mutation and a cached decision from the proxy
// share one map.
//
// The proxy-path decision evaluates in a fixed order (catalog → sandbox
// state → endpoint), and the status source is the runtime's cached,
// single-flight `statusMap()` sweep — never `statusOf`, which is a gateway
// GET per asset request. A non-UI harness costs no sweep and no RPC: the
// catalog answer is deterministic regardless of the agent's state.
import { randomUUID } from 'node:crypto';
import type { Agent, Harness, HarnessCatalogEntry } from '@agents-jukebox/shared';
import { agentExposure } from '@agents-jukebox/shared';
import { AGENT_LABEL_KEY, projectAgentStatus } from '../agents/runtime.js';
import {
  errorCode,
  type GatewayClient,
  type SandboxSummary,
  type ServiceEndpointView,
} from '../gateway/client.js';

/** The cached-sweep projection of one agent's sandbox. */
export type SandboxState =
  | { kind: 'running'; sandbox: SandboxSummary }
  | { kind: 'not_running' }
  | { kind: 'unknown' };

export type AppUnavailableReason =
  | 'status_unknown'
  | 'no_endpoint'
  | 'list_failed'
  | 'foreign_endpoint'
  | 'unusable_endpoint';

/** The discriminated decision — the ONLY object that carries an upstream;
 *  nothing before it dials. */
export type AppDecision =
  | { kind: 'none' } // → 404 app_not_found
  | { kind: 'not_running' } // → 409 agent_not_running
  | { kind: 'unavailable'; reason: AppUnavailableReason } // → 503 app_unavailable
  | { kind: 'endpoint'; endpoint: ServiceEndpointView }; // → proxy

export interface AppExposure {
  /** Resolve the endpoint, exposing it if absent. undefined = attempted, not available. */
  ensure(agent: Agent): Promise<ServiceEndpointView | undefined>;
  /** The proxy-path decision (catalog → sandbox state → endpoint), cached and single-flight. */
  decide(agent: Agent, readSandbox: () => Promise<SandboxState>): Promise<AppDecision>;
  /** Drop every cached decision for one agent (stop/delete/recreate). */
  forget(agentId: string): void;
  /** Drop the cached catalog row for a harness (an admin edit changed it). */
  invalidateCatalog(harness: Harness): void;
}

/**
 * Projects one cached sweep entry for `agent`: a miss is `not_running`; an
 * entry whose agent label does not name this agent is a foreign same-name
 * sandbox — `unknown`, never proxied (the ownership proof starts here).
 * Only a `running` projection proceeds. A label mismatch calls `onForeign`
 * (the caller's warn sink) — the reader itself stays a pure function of the
 * map when no callback is given.
 */
export function readSandboxState(
  statusMap: Map<string, SandboxSummary>,
  agent: Agent,
  onForeign?: (sandboxName: string) => void,
): SandboxState {
  const sandbox = statusMap.get(agent.sandboxName);
  if (sandbox === undefined) {
    return { kind: 'not_running' };
  }
  if (sandbox.labels[AGENT_LABEL_KEY] !== agent.id) {
    onForeign?.(sandbox.name);
    return { kind: 'unknown' };
  }
  if (projectAgentStatus(sandbox, agent.id) !== 'running') {
    return { kind: 'not_running' };
  }
  return { kind: 'running', sandbox };
}

/** Per-agent decision cache bound (insertion-order eviction). */
const DECISION_CACHE_MAX = 500;
/** Per-harness catalog cache bound (the fixed five keys + headroom). */
const CATALOG_CACHE_MAX = 16;

interface DecisionEntry {
  decision: AppDecision;
  /** The agent's harness at composition time — `invalidateCatalog` drops the
   *  entries a catalog edit can invalidate (a `serviceName`/port change
   *  changes the endpoint, so the cached decision is stale too). */
  harness: Harness;
  expiresAt: number;
}

interface CatalogEntry {
  row: HarnessCatalogEntry | undefined;
  expiresAt: number;
}

/** A listed endpoint is usable for adoption when it names our sandbox and
 *  service and carries an id + a hostname (the ownership id is re-validated
 *  against the sweep's sandbox before any proxy use). */
function usableForAdoption(
  endpoints: readonly ServiceEndpointView[],
  sandboxName: string,
  serviceName: string,
): ServiceEndpointView | undefined {
  return endpoints.find(
    (e) =>
      e.sandbox === sandboxName &&
      e.name === serviceName &&
      e.sandboxId !== '' &&
      e.hostname !== '',
  );
}

export function createAppExposure(deps: {
  gateway: Pick<GatewayClient, 'exposeService' | 'listServices'>;
  /** The catalog read; absent = no exposure for any harness (fail-closed). */
  getHarness?: (harness: Harness) => Promise<HarnessCatalogEntry | undefined>;
  /** One fixed-class warn per anomaly; never the gateway's text. */
  warn: (message: string) => void;
  cacheMs: number;
  now?: () => number;
}): AppExposure {
  const { gateway, getHarness, warn, cacheMs, now = Date.now } = deps;
  const decisions = new Map<string, DecisionEntry>();
  const catalog = new Map<Harness, CatalogEntry>();
  /** One resolution per agent id — see the `decide` wrapper below. */
  const inFlight = new Map<string, Promise<AppDecision>>();

  function rememberCatalog(harness: Harness, row: HarnessCatalogEntry | undefined): void {
    if (!catalog.has(harness) && catalog.size >= CATALOG_CACHE_MAX) {
      const oldest = catalog.keys().next().value;
      if (oldest !== undefined) {
        catalog.delete(oldest);
      }
    }
    catalog.set(harness, { row, expiresAt: now() + cacheMs });
  }

  async function catalogRow(
    harness: Harness,
    cached: boolean,
  ): Promise<HarnessCatalogEntry | undefined> {
    if (getHarness === undefined) {
      return undefined;
    }
    if (cached) {
      const entry = catalog.get(harness);
      if (entry !== undefined && entry.expiresAt > now()) {
        return entry.row;
      }
    }
    const row = await getHarness(harness);
    rememberCatalog(harness, row);
    return row;
  }

  function rememberDecision(agent: Agent, decision: AppDecision): void {
    if (!decisions.has(agent.id) && decisions.size >= DECISION_CACHE_MAX) {
      const oldest = decisions.keys().next().value;
      if (oldest !== undefined) {
        decisions.delete(oldest);
      }
    }
    decisions.set(agent.id, { decision, harness: agent.harness, expiresAt: now() + cacheMs });
  }

  function unavailable(reason: AppUnavailableReason, agent: Agent): AppDecision {
    const decision: AppDecision = { kind: 'unavailable', reason };
    rememberDecision(agent, decision);
    return decision;
  }

  async function resolveDecision(
    agent: Agent,
    readSandbox: () => Promise<SandboxState>,
  ): Promise<AppDecision> {
    // #366 — an offering agent's recorded `web` interface is the exposure
    // authority; only an old-way agent reads the harness catalog row.
    const row = agent.offering === undefined ? await catalogRow(agent.harness, true) : undefined;
    const exposure = agentExposure(agent, row);
    if (exposure === undefined) {
      return { kind: 'none' };
    }
    const serviceName = exposure.serviceName;
    const state = await readSandbox();
    if (state.kind === 'unknown') {
      return unavailable('status_unknown', agent);
    }
    if (state.kind === 'not_running') {
      return { kind: 'not_running' };
    }
    const cached = decisions.get(agent.id);
    if (cached !== undefined && cached.expiresAt > now()) {
      const hit = cached.decision;
      if (hit.kind === 'endpoint') {
        // The cache can be populated by `ensure`, which has no sandbox id of
        // its own: re-validate the ownership proof on every hit.
        if (hit.endpoint.sandboxId !== state.sandbox.id) {
          decisions.delete(agent.id);
          warn(
            `app proxy: sandbox ${agent.sandboxName} no longer owns its exposed endpoint; re-resolving`,
          );
          return unavailable('foreign_endpoint', agent);
        }
        if (hit.endpoint.hostname === '') {
          decisions.delete(agent.id);
          return unavailable('unusable_endpoint', agent);
        }
        return hit;
      }
      return hit;
    }

    let endpoints: ServiceEndpointView[];
    try {
      endpoints = await gateway.listServices(agent.sandboxName);
    } catch (err) {
      warn(
        `app proxy: listServices failed for sandbox ${agent.sandboxName}: ${errorCode(err) ?? 'unknown'}`,
      );
      return unavailable('list_failed', agent);
    }
    const candidate = endpoints.find(
      (e) => e.sandbox === agent.sandboxName && e.name === serviceName,
    );
    if (candidate === undefined) {
      return unavailable('no_endpoint', agent);
    }
    if (candidate.sandboxId === '' || candidate.hostname === '') {
      warn(
        `app proxy: the exposed endpoint of sandbox ${agent.sandboxName} is unusable; ` +
          'recreate the agent',
      );
      return unavailable('unusable_endpoint', agent);
    }
    if (candidate.sandboxId !== state.sandbox.id) {
      warn(
        `app proxy: the exposed endpoint of sandbox ${agent.sandboxName} belongs to another sandbox; refusing`,
      );
      return unavailable('foreign_endpoint', agent);
    }
    const decision: AppDecision = { kind: 'endpoint', endpoint: candidate };
    rememberDecision(agent, decision);
    return decision;
  }

  async function ensure(agent: Agent): Promise<ServiceEndpointView | undefined> {
    const row = agent.offering === undefined ? await catalogRow(agent.harness, false) : undefined;
    const exposure = agentExposure(agent, row);
    if (exposure === undefined) {
      return undefined;
    }
    const serviceName: string = exposure.serviceName;
    const targetPort: number = exposure.targetPort;
    let listed: ServiceEndpointView[];
    try {
      listed = await gateway.listServices(agent.sandboxName);
    } catch (err) {
      warn(
        `app exposure: listServices failed for sandbox ${agent.sandboxName}: ${errorCode(err) ?? 'unknown'}`,
      );
      return undefined;
    }
    const adopted = usableForAdoption(listed, agent.sandboxName, serviceName);
    if (adopted !== undefined) {
      rememberDecision(agent, { kind: 'endpoint', endpoint: adopted });
      return adopted;
    }
    const unusable = listed.find((e) => e.sandbox === agent.sandboxName && e.name === serviceName);
    if (unusable !== undefined) {
      // Never try to re-expose: `already_exists` would loop.
      warn(
        `app exposure: the exposed endpoint of sandbox ${agent.sandboxName} is unusable; ` +
          'recreate the agent',
      );
      return undefined;
    }
    try {
      const view = await gateway.exposeService({
        sandbox: agent.sandboxName,
        name: serviceName,
        targetPort,
        requestId: randomUUID(),
      });
      // The proto response's `endpoint` is optional and a re-expose can
      // answer without a usable id: never cache or return such a view.
      if (view.sandboxId !== '' && view.hostname !== '') {
        rememberDecision(agent, { kind: 'endpoint', endpoint: view });
        return view;
      }
      return await readopt(agent, serviceName);
    } catch (err) {
      if (errorCode(err) === 'already_exists') {
        // The plan handles both gateway semantics (idempotent create or
        // already-exists) the same way: adopt the listed endpoint.
        return await readopt(agent, serviceName);
      }
      warn(
        `app exposure: exposeService failed for sandbox ${agent.sandboxName}: ${errorCode(err) ?? 'unknown'}`,
      );
      return undefined;
    }
  }

  /** One bounded re-list after an unusable expose/exists answer. */
  async function readopt(
    agent: Agent,
    serviceName: string,
  ): Promise<ServiceEndpointView | undefined> {
    let listed: ServiceEndpointView[];
    try {
      listed = await gateway.listServices(agent.sandboxName);
    } catch (err) {
      warn(
        `app exposure: listServices failed for sandbox ${agent.sandboxName}: ${errorCode(err) ?? 'unknown'}`,
      );
      return undefined;
    }
    const adopted = usableForAdoption(listed, agent.sandboxName, serviceName);
    if (adopted !== undefined) {
      rememberDecision(agent, { kind: 'endpoint', endpoint: adopted });
    }
    return adopted;
  }

  return {
    ensure,
    // Single-flight per agent id: a page load's parallel asset requests that
    // all miss the settled cache share ONE resolution (one `listServices`),
    // and a joiner of a failing resolution sees the same outcome. The slot is
    // cleared when the resolution settles — and by `forget`, so a lifecycle
    // mutation never lets a new caller join a pre-mutation promise.
    decide(agent: Agent, readSandbox: () => Promise<SandboxState>): Promise<AppDecision> {
      const running = inFlight.get(agent.id);
      if (running !== undefined) {
        return running;
      }
      const promise = resolveDecision(agent, readSandbox);
      inFlight.set(agent.id, promise);
      void promise
        .finally(() => {
          if (inFlight.get(agent.id) === promise) {
            inFlight.delete(agent.id);
          }
        })
        .catch(() => {});
      return promise;
    },
    forget(agentId: string) {
      decisions.delete(agentId);
      inFlight.delete(agentId);
    },
    invalidateCatalog(harness: Harness) {
      catalog.delete(harness);
      // The cached DECISION embeds the old catalog's service name/port: drop
      // every entry of that harness too, or a rename is served for a TTL.
      // In-flight resolutions keep their snapshot (bounded by one RPC); a
      // resolution that settles after this call re-caches once.
      for (const [agentId, entry] of decisions) {
        if (entry.harness === harness) {
          decisions.delete(agentId);
        }
      }
    },
  };
}
