// In-memory `NetworkPolicyStore` (#91): mirrors the SQL semantics of
// `db/stores/global-network-policy-store.ts` for route tests (no database).
// The singleton starts ABSENT — the production state before the first admin
// save — so the route's env-fallback read is exercised by default. The
// read-time host normalization and the `mode` CHECK are the SQL store's; the
// route tests exercise the write boundary above them, and the DB suite
// (`global-network-policy-store.integration.test.ts`) covers those.
import type { NetworkPolicyStore } from '../../admin/network-policy-store.js';
import type { GlobalNetworkPolicyRow, UpsertGlobalNetworkPolicyInput } from '../../db/index.js';

export interface MemoryNetworkPolicyStore extends NetworkPolicyStore {
  /** The stored row (undefined = no save yet), for direct assertions. */
  current(): GlobalNetworkPolicyRow | undefined;
}

export function createMemoryNetworkPolicyStore(
  initial?: GlobalNetworkPolicyRow,
): MemoryNetworkPolicyStore {
  let row = initial;
  let tick = 0;
  return {
    async get() {
      return row;
    },
    async upsert(input: UpsertGlobalNetworkPolicyInput) {
      tick += 1;
      row = {
        ...input,
        updatedAt: new Date(Date.parse('2026-11-04T10:00:00.000Z') + tick * 1000).toISOString(),
      };
      return row;
    },
    current() {
      return row;
    },
  };
}
