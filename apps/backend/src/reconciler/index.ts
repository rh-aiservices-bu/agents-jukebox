// The reconciler's wiring surface (#372, M26 26.1). `index.ts` builds one
// instance per process; the loop's signal is late-bound into
// `createAgentRuntime`'s `notify` so a route's intent write wakes it without
// a dependency cycle (routes → runtime → loop).
import type { AgentRuntime } from '../agents/runtime.js';
import type { AgentStore } from '../agents/store.js';
import type { TransactionalDb } from '../db/connection.js';
import type { AgentRuntimeStore } from '../db/stores/agent-runtime-store.js';
import type { ChannelRegistry } from '../sessions/registry.js';
import { createReconcileLoop, type ReconcileLogger, type ReconcileLoop } from './loop.js';

export { deriveReconcileLeaseTtlMs, type ReconcileStepBounds } from './lease.js';
export type { ReconcileLogger } from './loop.js';
export { RECONCILE_POLL_MS } from './loop.js';

export type Reconciler = ReconcileLoop;

export interface ReconcilerDeps {
  db: TransactionalDb;
  agentStore: Pick<AgentStore, 'getAgentWithShares' | 'listAllAgents'>;
  runtimeStore: AgentRuntimeStore;
  runtime: Pick<
    AgentRuntime,
    'observe' | 'statusMap' | 'start' | 'stop' | 'recreate' | 'chatCapable' | 'ensureSessionHost'
  >;
  channels: Pick<ChannelRegistry, 'connectedSince'>;
  log: ReconcileLogger;
  /** The deployment's lease TTL (`deriveReconcileLeaseTtlMs` over the loaded
   *  gateway/delete/database bounds); omitted = the compiled fallback. */
  leaseTtlMs?: number;
  pollMs?: number;
}

export function createReconciler(deps: ReconcilerDeps): Reconciler {
  return createReconcileLoop({
    db: deps.db,
    agentStore: deps.agentStore,
    runtimeStore: deps.runtimeStore,
    runtime: deps.runtime,
    channels: deps.channels,
    log: deps.log,
    ...(deps.leaseTtlMs !== undefined ? { leaseTtlMs: deps.leaseTtlMs } : {}),
    ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
  });
}
