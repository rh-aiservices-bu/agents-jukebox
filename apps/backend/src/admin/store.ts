// The admin API's view of the harness catalog store (#90, 10.1) and the
// quotas singleton (#94, 10.5): bound to a Queryable in production (index.ts),
// an in-memory fake in route tests (`__tests__/helpers/harnesses.ts`,
// `__tests__/helpers/quotas.ts`). Shape of `agents/store.ts:36-87`:
// module-level interface, a `bind` factory delegating to the `db/stores/`
// SQL functions. The insert/update inputs are the parsed wire bodies (the
// route validates them; the store writes parameterized `$n` values only).
import type {
  Harness,
  HarnessCatalogEntry,
  SharedProvider,
  SharedProviderAccessRule,
  SharedProviderSummary,
  SharedVolume,
  SharedVolumeSummary,
  SharedVolumeWithUsage,
} from '@agents-jukebox/shared';

import type { Queryable, TransactionalDb } from '../db/connection.js';
import {
  type CreateHarnessRowInput,
  type CreateSharedProviderRowInput,
  type CreateSharedVolumeRowInput,
  countAgentsForHarness,
  type DeleteHarnessOutcome,
  deleteHarness,
  deleteHarnessGuarded,
  deleteSharedProviderGuarded,
  deleteSharedVolumeGuarded,
  getHarness,
  getQuotas,
  getSharedProvidersByBindingRefs,
  getSharedProvidersByNames,
  getSharedVolume,
  insertHarness,
  insertSharedProvider,
  insertSharedVolume,
  listAttachedSharedProviders,
  listAvailableSharedProviders,
  listEnabledHarnesses,
  listHarnesses,
  listSharedProviders,
  listSharedVolumesForUser,
  listSharedVolumesWithUsage,
  type Quotas,
  replaceAgentSharedProviders,
  type UpdateHarnessRowInput,
  type UpdateQuotasInput,
  updateHarness,
  updateQuotas,
  updateSharedProviderAccessRule,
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

// #92 — the admin module's view of the shared registries (the HarnessStore
// pattern): the admin routes write through it, the agent create path and the
// per-agent attachment routes read it. The PVC/gateway checks are NOT part of
// this seam (they are route deps). Binds the db/stores SQL functions 1:1.
export interface SharedRegistryStore {
  listSharedProviders(): Promise<SharedProvider[]>;
  getSharedProvidersByNames(names: readonly string[]): Promise<SharedProvider[]>;
  /** #454 — logical binding-name lookup (tried before the name fallback). */
  getSharedProvidersByBindingRefs(bindingRefs: readonly string[]): Promise<SharedProvider[]>;
  insertSharedProvider(input: CreateSharedProviderRowInput): Promise<SharedProvider>; // SharedRegistryConflictError on 23505
  deleteSharedProviderGuarded(
    providerName: string,
  ): Promise<{ attachments: number; deleted: boolean }>;
  listSharedVolumesWithUsage(): Promise<SharedVolumeWithUsage[]>;
  listSharedVolumesForUser(): Promise<SharedVolumeSummary[]>;
  getSharedVolume(pvcName: string): Promise<SharedVolume | undefined>;
  insertSharedVolume(input: CreateSharedVolumeRowInput): Promise<SharedVolume>;
  deleteSharedVolumeGuarded(pvcName: string): Promise<{
    existed: boolean;
    inUse: boolean;
    deleted: boolean;
  }>;
  listAttachedSharedProviders(agentId: string): Promise<SharedProviderSummary[]>;
  listAvailableSharedProviders(agentId: string, harness: Harness): Promise<SharedProviderSummary[]>;
  replaceAgentSharedProviders(agentId: string, providerNames: readonly string[]): Promise<void>;
  /** #608 — ACL update. */
  updateSharedProviderAccessRule(
    providerName: string,
    accessRule: SharedProviderAccessRule,
  ): Promise<SharedProvider | undefined>;
}

export function bindSharedRegistryStore(db: TransactionalDb): SharedRegistryStore {
  return {
    listSharedProviders: () => listSharedProviders(db),
    getSharedProvidersByNames: (names) => getSharedProvidersByNames(db, names),
    getSharedProvidersByBindingRefs: (bindingRefs) =>
      getSharedProvidersByBindingRefs(db, bindingRefs),
    insertSharedProvider: (input) => insertSharedProvider(db, input),
    deleteSharedProviderGuarded: (providerName) => deleteSharedProviderGuarded(db, providerName),
    listSharedVolumesWithUsage: () => listSharedVolumesWithUsage(db),
    listSharedVolumesForUser: () => listSharedVolumesForUser(db),
    getSharedVolume: (pvcName) => getSharedVolume(db, pvcName),
    insertSharedVolume: (input) => insertSharedVolume(db, input),
    deleteSharedVolumeGuarded: (pvcName) => deleteSharedVolumeGuarded(db, pvcName),
    listAttachedSharedProviders: (agentId) => listAttachedSharedProviders(db, agentId),
    listAvailableSharedProviders: (agentId, harness) =>
      listAvailableSharedProviders(db, agentId, harness),
    replaceAgentSharedProviders: (agentId, providerNames) =>
      replaceAgentSharedProviders(db, agentId, providerNames),
    updateSharedProviderAccessRule: (providerName, accessRule) =>
      updateSharedProviderAccessRule(db, providerName, accessRule),
  };
}
