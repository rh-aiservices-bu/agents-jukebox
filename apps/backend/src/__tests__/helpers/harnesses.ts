// In-memory `HarnessStore` (#90): mirrors the SQL semantics of
// `db/stores/harness-store.ts` closely enough for route tests to run without
// a database (the `helpers/agents.ts` precedent — a separate file because the
// harness catalog is a different aggregate). By default it holds the five
// rows the boot seed creates, so a route test starts from the production
// state; `agentHarnesses` is the live list `countAgentsForHarness` reads, so
// a test mutates it to exercise the delete guard.
import {
  HARNESS_NAMES,
  type Harness,
  type HarnessCatalogEntry,
  type HarnessProfileTemplate,
  parseImagePin,
} from '@agents-jukebox/shared';

import type { HarnessProfileRefresh } from '../../admin/index.js';
import type { HarnessStore } from '../../admin/store.js';
import { DEFAULT_HARNESS_CATALOG } from '../../config.js';
import {
  type CreateHarnessRowInput,
  HarnessExistsError,
  type UpdateHarnessRowInput,
} from '../../db/index.js';

export interface MemoryHarnessStore extends HarnessStore {
  /** Harness keys referenced by an agent; append/remove to drive the
   *  `harness_in_use` guard. */
  agentHarnesses: string[];
}

function seededEntry(key: Harness): HarnessCatalogEntry {
  const seeded = DEFAULT_HARNESS_CATALOG[key];
  const pin = parseImagePin(seeded.image);
  return {
    key,
    displayName: null,
    image: seeded.image,
    tag: pin?.tag ?? null,
    digest: pin?.digest ?? null,
    defaultCommand: [],
    cpu: seeded.cpu,
    memory: seeded.memory,
    volumeSize: null,
    enabled: true,
    profileTemplate: null,
    exposedPort: null,
    serviceName: null,
    interfaces: seeded.interfaces,
    sessionCommand: seeded.sessionCommand,
    sessionResume: seeded.sessionResume,
    updatedBy: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    updatedAt: new Date('2026-01-01T00:00:00.000Z').toISOString(),
  };
}

export function createMemoryHarnessStore(opts?: {
  seed?: boolean; // default true: the five boot-seeded rows
  agentHarnesses?: string[];
}): MemoryHarnessStore {
  const byKey = new Map<Harness, HarnessCatalogEntry>();
  const agentHarnesses = opts?.agentHarnesses ?? [];
  let now = Date.parse('2026-01-01T00:00:00.000Z');

  function nextTimestamp(): string {
    now += 1000;
    return new Date(now).toISOString();
  }

  function sortedEntries(entries: HarnessCatalogEntry[]): HarnessCatalogEntry[] {
    return [...entries].sort((a, b) => a.key.localeCompare(b.key));
  }

  if (opts?.seed !== false) {
    for (const key of HARNESS_NAMES) {
      byKey.set(key, seededEntry(key));
    }
  }

  const store: MemoryHarnessStore = {
    agentHarnesses,

    async listHarnesses() {
      return sortedEntries([...byKey.values()]);
    },

    async listEnabledHarnesses() {
      return sortedEntries([...byKey.values()].filter((entry) => entry.enabled));
    },

    async getHarness(key) {
      return byKey.get(key);
    },

    async insertHarness(input: CreateHarnessRowInput) {
      if (byKey.has(input.key)) {
        throw new HarnessExistsError(input.key);
      }
      const entry: HarnessCatalogEntry = {
        ...input,
        interfaces: input.interfaces ?? ['terminal'],
        sessionCommand: input.sessionCommand ?? [],
        sessionResume: input.sessionResume ?? false,
        createdAt: nextTimestamp(),
        updatedAt: nextTimestamp(),
      };
      byKey.set(input.key, entry);
      return entry;
    },

    async updateHarness(key, patch: UpdateHarnessRowInput) {
      const current = byKey.get(key);
      if (current === undefined) {
        return undefined;
      }
      const next: HarnessCatalogEntry = { ...current, updatedAt: nextTimestamp() };
      for (const field of Object.keys(patch) as Array<keyof UpdateHarnessRowInput>) {
        const value = patch[field];
        if (value !== undefined) {
          Object.assign(next, { [field]: value });
        }
      }
      byKey.set(key, next);
      return next;
    },

    async deleteHarness(key) {
      return byKey.delete(key);
    },

    async deleteHarnessGuarded(key) {
      const agents = agentHarnesses.filter((harness) => harness === key).length;
      if (agents > 0) {
        return { agents, deleted: false };
      }
      return { agents: 0, deleted: byKey.delete(key) };
    },

    async countAgentsForHarness(key) {
      return agentHarnesses.filter((harness) => harness === key).length;
    },
  };
  return store;
}

/** #191 — the catalog-PUT regeneration hook stub: records each call and
 *  returns an empty report (or throws when `fail` is set) so `admin.routes`
 *  tests can assert the hook fired without a gateway. */
export interface FakeHarnessProfileRefresh {
  refreshHarnessProfiles: HarnessProfileRefresh;
  calls: Array<{ harness: Harness; profileTemplate: HarnessProfileTemplate | null }>;
}

export function createFakeHarnessProfileRefresh(opts?: {
  fail?: boolean;
}): FakeHarnessProfileRefresh {
  const calls: FakeHarnessProfileRefresh['calls'] = [];
  return {
    calls,
    async refreshHarnessProfiles(harness, profileTemplate) {
      calls.push({ harness, profileTemplate });
      if (opts?.fail === true) {
        throw new Error('fake credential profile refresh failure');
      }
      return { updated: [], imported: [], unchanged: [], failed: [] };
    },
  };
}
