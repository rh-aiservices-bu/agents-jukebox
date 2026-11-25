// In-memory `QuotasStore` (#94): mirrors the SQL semantics of
// `db/stores/quotas-store.ts` closely enough for route tests to run without a
// database (the `helpers/harnesses.ts` precedent — a separate file because the
// quotas singleton is a different aggregate). Defaults to the compiled
// defaults the migration seeds (5 agents per user, no running cap, never
// admin-edited); a test sets `quotas` to drive the caps and reads
// `updates` to assert the admin write.

import type { QuotasStore } from '../../admin/store.js';
import {
  DEFAULT_MAX_AGENTS_PER_USER,
  DEFAULT_MAX_KEPT_VOLUMES_PER_USER,
} from '../../agents/limits.js';
import {
  DEFAULT_MAX_RUNNING_AGENTS_PER_USER,
  type Quotas,
  type UpdateQuotasInput,
} from '../../db/index.js';

export interface MemoryQuotasStore extends QuotasStore {
  /** The stored row — mutate it to arrange a cap. */
  row: Quotas;
  /** Every accepted admin write, in order. */
  updates: Array<{ input: UpdateQuotasInput; updatedBy: string }>;
  /** The next getQuotas call rejects (the fail-closed 500 cases). */
  failReads?: boolean;
}

export function createMemoryQuotasStore(
  initial?: Partial<
    Pick<Quotas, 'maxAgentsPerUser' | 'maxRunningAgentsPerUser' | 'maxKeptVolumesPerUser'>
  >,
): MemoryQuotasStore {
  let now = Date.parse('2026-01-01T00:00:00.000Z');
  const store: MemoryQuotasStore = {
    row: {
      maxAgentsPerUser: initial?.maxAgentsPerUser ?? DEFAULT_MAX_AGENTS_PER_USER,
      maxRunningAgentsPerUser:
        initial?.maxRunningAgentsPerUser ?? DEFAULT_MAX_RUNNING_AGENTS_PER_USER,
      maxKeptVolumesPerUser: initial?.maxKeptVolumesPerUser ?? DEFAULT_MAX_KEPT_VOLUMES_PER_USER,
      updatedBy: null,
      updatedAt: null,
    },
    updates: [],
    async getQuotas() {
      if (store.failReads === true) {
        throw new Error('fake quotas read failure');
      }
      return { ...store.row };
    },
    async updateQuotas(input, updatedBy) {
      now += 1000;
      store.row = {
        maxAgentsPerUser: input.maxAgentsPerUser ?? store.row.maxAgentsPerUser,
        maxRunningAgentsPerUser: input.maxRunningAgentsPerUser ?? store.row.maxRunningAgentsPerUser,
        maxKeptVolumesPerUser: input.maxKeptVolumesPerUser ?? store.row.maxKeptVolumesPerUser,
        updatedBy,
        updatedAt: new Date(now).toISOString(),
      };
      store.updates.push({ input, updatedBy });
      return { ...store.row };
    },
  };
  return store;
}
