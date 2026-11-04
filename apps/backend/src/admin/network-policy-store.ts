// The admin API's view of the global network policy store (#91, 10.2):
// bound to a Queryable in production (index.ts), an in-memory fake in route
// tests (`__tests__/helpers/network-policy.ts`). Shape of `admin/store.ts`:
// module-level interface, a `bind` factory delegating to the `db/stores/`
// SQL functions. The route validates the wire body; the store writes
// parameterized values only.
import type { Queryable } from '../db/connection.js';
import {
  type GlobalNetworkPolicyRow,
  getGlobalNetworkPolicy,
  type UpsertGlobalNetworkPolicyInput,
  upsertGlobalNetworkPolicy,
} from '../db/index.js';

export interface NetworkPolicyStore {
  get(): Promise<GlobalNetworkPolicyRow | undefined>; // the singleton, or undefined before the first save
  upsert(input: UpsertGlobalNetworkPolicyInput): Promise<GlobalNetworkPolicyRow>;
}

export function bindNetworkPolicyStore(db: Queryable): NetworkPolicyStore {
  return {
    get: () => getGlobalNetworkPolicy(db),
    upsert: (input) => upsertGlobalNetworkPolicy(db, input),
  };
}
