// In-memory `UsageStore` (#388): mirrors the route-facing semantics closely
// enough for route tests to run without a database (the `helpers/quotas.ts`
// precedent). Own rows are per-owner and day-filtered (the route must scope
// by the session sub); admin rows are canned per grouping; ingest dedupes on
// the batch id exactly like the SQL transaction.

import type { UsageGroupBy, UsageIngestCount, UsageRow } from '@agents-jukebox/shared';

import type { UsageStore } from '../../usage/store.js';

export interface UsageStoreCall {
  kind: 'own' | 'admin' | 'ingest';
  ownerSub?: string;
  groupBy?: UsageGroupBy;
  batchId?: string;
  from?: string;
  to?: string;
  counts?: readonly UsageIngestCount[];
}

export interface MemoryUsageStore extends UsageStore {
  /** Arrange the own route's rows per owner. */
  ownRowsByOwner: Map<string, UsageRow[]>;
  /** Arrange the admin route's rows per grouping. */
  adminRows: Record<UsageGroupBy, UsageRow[]>;
  /** Every accepted call, in order. */
  calls: UsageStoreCall[];
  /** Delivered ingest batches (id -> counts). */
  batches: Map<string, readonly UsageIngestCount[]>;
}

export function createMemoryUsageStore(): MemoryUsageStore {
  const store: MemoryUsageStore = {
    ownRowsByOwner: new Map(),
    adminRows: { user: [], agent: [], harness: [], model: [], day: [] },
    calls: [],
    batches: new Map(),
    async listOwnUsage(ownerSub, from, to) {
      store.calls.push({ kind: 'own', ownerSub, from, to });
      return (store.ownRowsByOwner.get(ownerSub) ?? []).filter((row) => {
        const day = row.day ?? '';
        return day >= from && day <= to;
      });
    },
    async listAdminUsage(groupBy, from, to) {
      store.calls.push({ kind: 'admin', groupBy, from, to });
      return store.adminRows[groupBy];
    },
    async ingestUsageBatch(batchId, counts) {
      store.calls.push({ kind: 'ingest', batchId, counts });
      if (store.batches.has(batchId)) {
        return 0;
      }
      store.batches.set(batchId, counts);
      return counts.length;
    },
  };
  return store;
}
