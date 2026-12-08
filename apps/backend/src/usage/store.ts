// The usage module's route-facing store seam (#388, M28 item 28.3): the
// `admin/store.ts` shape — a module-level interface, a `bind` factory
// delegating to the `db/stores/` SQL functions. Route tests bind an in-memory
// fake (`__tests__/helpers/usage.ts`); production binds the workload pool
// (index.ts), which the ingest transaction needs for `connect()`.
import type { UsageGroupBy, UsageIngestCount, UsageRow } from '@agents-jukebox/shared';

import type { TransactionalDb } from '../db/connection.js';
import { ingestUsageBatch, listAdminUsage, listOwnUsage } from '../db/index.js';

export interface UsageStore {
  listOwnUsage(ownerSub: string, from: string, to: string): Promise<UsageRow[]>;
  listAdminUsage(groupBy: UsageGroupBy, from: string, to: string): Promise<UsageRow[]>;
  ingestUsageBatch(batchId: string, counts: readonly UsageIngestCount[]): Promise<number>;
}

export function bindUsageStore(db: TransactionalDb): UsageStore {
  return {
    listOwnUsage: (ownerSub, from, to) => listOwnUsage(db, ownerSub, from, to),
    listAdminUsage: (groupBy, from, to) => listAdminUsage(db, groupBy, from, to),
    ingestUsageBatch: (batchId, counts) => ingestUsageBatch(db, batchId, counts),
  };
}
