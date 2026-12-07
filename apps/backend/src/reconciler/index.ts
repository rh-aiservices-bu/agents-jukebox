// The reconciler's wiring surface (#372, M26 26.1). `index.ts` builds one
// instance per process; the loop's signal is late-bound into
// `createAgentRuntime`'s `notify` so a route's intent write wakes it without
// a dependency cycle (routes → runtime → loop).
//
// #374 — the idle sweeper is built here too: one instance per process, fed
// the same attachment registry, quotas store and audit emitter `index.ts`
// wires into the other surfaces.
import type { AgentStatus } from '@agents-jukebox/shared';

import type { HarnessStore, QuotasStore } from '../admin/store.js';
import type { AgentRuntime } from '../agents/runtime.js';
import { RECONCILE_MAX_ATTEMPTS } from '../agents/runtime.js';
import type { AgentStore } from '../agents/store.js';
import type { TransactionalDb } from '../db/connection.js';
import type { AgentRuntimeStore } from '../db/stores/agent-runtime-store.js';
import type { IdleStore } from '../db/stores/idle-store.js';
import type { ChannelRegistry } from '../sessions/registry.js';
import type { TermAttachments } from '../term/attachments.js';
import { createIdleStopSweeper } from './idle.js';
import { createReconcileLoop, type ReconcileLogger, type ReconcileLoop } from './loop.js';

export { RECONCILE_IDLE_INTERVAL_MS } from './idle.js';
export { deriveReconcileLeaseTtlMs, type ReconcileStepBounds } from './lease.js';
export type { ReconcileLogger } from './loop.js';
export { RECONCILE_POLL_MS } from './loop.js';

export type Reconciler = ReconcileLoop;

export interface ReconcilerDeps {
  db: TransactionalDb;
  agentStore: Pick<AgentStore, 'getAgentWithShares' | 'listAllAgents'>;
  /** #373 — the upgrade seed's catalog read (the create-path store). */
  harnessStore: Pick<HarnessStore, 'listHarnesses'>;
  runtimeStore: AgentRuntimeStore;
  runtime: Pick<
    AgentRuntime,
    | 'observe'
    | 'statusMap'
    | 'start'
    | 'stop'
    | 'recreate'
    | 'ensureSessionHost'
    | 'idleClass'
    | 'readIdleHold'
  >;
  channels: Pick<ChannelRegistry, 'connectedSince' | 'requestDrain'>;
  // #374 — the idle rule's inputs and the one system-actor audit line.
  idleStore: IdleStore;
  termAttachments: Pick<TermAttachments, 'count' | 'lastDetachedAt'>;
  quotasStore: Pick<QuotasStore, 'getQuotas'>;
  auditIdleStop: (fields: { agentId: string; status: AgentStatus }) => void;
  log: ReconcileLogger;
  /** The deployment's lease TTL (`deriveReconcileLeaseTtlMs` over the loaded
   *  gateway/delete/database bounds); omitted = the compiled fallback. */
  leaseTtlMs?: number;
  pollMs?: number;
}

export function createReconciler(deps: ReconcilerDeps): Reconciler {
  const idle = createIdleStopSweeper({
    store: deps.idleStore,
    runtime: deps.runtime,
    intents: deps.runtimeStore,
    quotas: deps.quotasStore,
    attachments: deps.termAttachments,
    audit: deps.auditIdleStop,
    log: deps.log,
    attemptBound: RECONCILE_MAX_ATTEMPTS,
  });
  return createReconcileLoop({
    db: deps.db,
    agentStore: deps.agentStore,
    harnessStore: deps.harnessStore,
    runtimeStore: deps.runtimeStore,
    runtime: deps.runtime,
    channels: deps.channels,
    log: deps.log,
    idle,
    ...(deps.leaseTtlMs !== undefined ? { leaseTtlMs: deps.leaseTtlMs } : {}),
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
  });
}
