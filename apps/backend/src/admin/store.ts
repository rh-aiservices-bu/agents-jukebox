// The admin API's view of the harness catalog store (#90, 10.1): bound to a
// Queryable in production (index.ts), an in-memory fake in route tests
// (`__tests__/helpers/harnesses.ts`). Shape of `agents/store.ts:36-87`:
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
  insertHarness,
  listEnabledHarnesses,
  listHarnesses,
  type UpdateHarnessRowInput,
  updateHarness,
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
