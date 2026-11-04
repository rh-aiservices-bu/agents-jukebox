// The admin API's view of the harness catalog store (#90, 10.1) and the
// quotas singleton (#94, 10.5): bound to a Queryable in production (index.ts),
// an in-memory fake in route tests (`__tests__/helpers/harnesses.ts`,
// `__tests__/helpers/quotas.ts`). Shape of `agents/store.ts:36-87`:
// module-level interface, a `bind` factory delegating to the `db/stores/`
// SQL functions. The insert/update inputs are the parsed wire bodies (the
// route validates them; the store writes parameterized `$n` values only).
import type { Harness, HarnessCatalogEntry } from '@agents-jukebox/shared';

import type { Queryable } from '../db/connection.js';
import {
  type CreateHarnessRowInput,
  countAgentsForHarness,
  type DeleteHarnessOutcome,
  deleteHarness,
  deleteHarnessGuarded,
  getHarness,
  getQuotas,
  insertHarness,
  listEnabledHarnesses,
  listHarnesses,
  type Quotas,
  type UpdateHarnessRowInput,
  type UpdateQuotasInput,
  updateHarness,
  updateQuotas,
} from '../db/index.js';

export interface HarnessStore {
  listHarnesses(): Promise<HarnessCatalogEntry[]>; // all rows, ORDER BY key
  listEnabledHarnesses(): Promise<HarnessCatalogEntry[]>; // enabled only
  getHarness(key: Harness): Promise<HarnessCatalogEntry | undefined>;
  insertHarness(input: CreateHarnessRowInput): Promise<HarnessCatalogEntry>; // HarnessExistsError on 23505
  updateHarness(
    key: Harness,
    patch: UpdateHarnessRowInput,
  ): Promise<HarnessCatalogEntry | undefined>;
  deleteHarness(key: Harness): Promise<boolean>;
  // The route's delete: reference count + delete in one statement.
  deleteHarnessGuarded(key: Harness): Promise<DeleteHarnessOutcome>;
  // The DELETE guard: agents reference a harness by key.
  countAgentsForHarness(key: Harness): Promise<number>;
}

export function bindHarnessStore(db: Queryable): HarnessStore {
  return {
    listHarnesses: () => listHarnesses(db),
    listEnabledHarnesses: () => listEnabledHarnesses(db),
    getHarness: (key) => getHarness(db, key),
    insertHarness: (input) => insertHarness(db, input),
    updateHarness: (key, patch) => updateHarness(db, key, patch),
    deleteHarness: (key) => deleteHarness(db, key),
    deleteHarnessGuarded: (key) => deleteHarnessGuarded(db, key),
    countAgentsForHarness: (key) => countAgentsForHarness(db, key),
  };
}

// #94 — the admin module's view of the `quotas` singleton (the #90
// HarnessStore pattern): the quota routes write through it, the agent create
// and start paths read it. The boot seed is not part of this seam (index.ts
// calls `seedQuotasFromEnv` directly, like `seedHarnessCatalog`).
export interface QuotasStore {
  getQuotas(): Promise<Quotas>;
  updateQuotas(input: UpdateQuotasInput, updatedBy: string): Promise<Quotas>;
}

export function bindQuotasStore(db: Queryable): QuotasStore {
  return {
    getQuotas: () => getQuotas(db),
    updateQuotas: (input, updatedBy) => updateQuotas(db, input, updatedBy),
  };
}
