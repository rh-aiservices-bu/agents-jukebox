// In-memory `SharedRegistryStore` (#92): mirrors the SQL semantics of
// `db/stores/shared-registry-store.ts` closely enough for route tests to
// run without a database (the `helpers/harnesses.ts` precedent — a
// separate file because the shared registries are a different aggregate).
// `agentSharedProviders` is the live reference set the guarded deletes and
// the attachment reads consult; a test mutates or drives it through the
// store's own `replaceAgentSharedProviders`.
import type {
  Harness,
  SharedProvider,
  SharedProviderSummary,
  SharedVolume,
  SharedVolumeSummary,
  SharedVolumeWithUsage,
} from '@agents-jukebox/shared';
import { platformEnvConflicts } from '@agents-jukebox/shared';
import type { SharedRegistryStore } from '../../admin/store.js';
import type { CreateSharedProviderRowInput, CreateSharedVolumeRowInput } from '../../db/index.js';
import {
  SharedBindingTakenError,
  SharedProviderMissingError,
  SharedRegistryConflictError,
} from '../../db/index.js';

export interface MemorySharedRegistryStore extends SharedRegistryStore {
  /** The per-agent attachment sets (agent id → provider names). */
  agentSharedProviders: Map<string, string[]>;
  /** Agent rows' shared_volume_name values (the volume in-use guard). */
  agentVolumeNames: string[];
}

export function createMemorySharedRegistryStore(): MemorySharedRegistryStore {
  const providers = new Map<string, SharedProvider>();
  const volumes = new Map<string, SharedVolume>();
  const agentSharedProviders = new Map<string, string[]>();
  const agentVolumeNames: string[] = [];
  let now = Date.parse('2026-01-01T00:00:00.000Z');

  function nextTimestamp(): string {
    now += 1000;
    return new Date(now).toISOString();
  }

  function toSummary(row: SharedProvider): SharedProviderSummary {
    return {
      providerName: row.providerName,
      displayName: row.displayName,
      harness: row.harness,
      hosts: row.hosts,
      envVar: row.envVar,
      platformEnvConflicts: platformEnvConflicts(row.envVar),
      bindingRefs: [...row.bindingRefs],
      accessRule: row.accessRule,
    };
  }

  return {
    agentSharedProviders,
    agentVolumeNames,

    async listSharedProviders() {
      return [...providers.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
    },

    async getSharedProvidersByNames(names) {
      return [...names]
        .filter((name) => providers.has(name))
        .sort((a, b) => a.localeCompare(b))
        .map((name) => providers.get(name) as SharedProvider);
    },

    // #454 — a registration answers its logical binding names too.
    async getSharedProvidersByBindingRefs(bindingRefs) {
      return [...providers.values()]
        .filter((row) => row.bindingRefs.some((ref) => bindingRefs.includes(ref)))
        .sort((a, b) => a.providerName.localeCompare(b.providerName));
    },

    async insertSharedProvider(input: CreateSharedProviderRowInput) {
      const byKey = [...providers.values()].some((row) => row.providerName === input.providerName);
      const byDisplay = [...providers.values()].some(
        (row) => row.displayName === input.displayName,
      );
      if (byKey || byDisplay) {
        throw new SharedRegistryConflictError();
      }
      const bindingRefs = [...new Set(input.bindingRefs ?? [])];
      const takenRef = [...providers.values()].some((row) =>
        row.bindingRefs.some((ref) => bindingRefs.includes(ref)),
      );
      if (takenRef) {
        throw new SharedBindingTakenError();
      }
      const row: SharedProvider = {
        providerName: input.providerName,
        displayName: input.displayName,
        // Only the API writes this column and it validates against
        // HARNESS_NAMES.
        harness: input.harness === null ? null : (input.harness as Harness),
        hosts: [...input.hosts],
        envVar: input.envVar,
        platformEnvConflicts: platformEnvConflicts(input.envVar),
        createdBy: input.createdBy,
        createdAt: nextTimestamp(),
        bindingRefs,
        accessRule: input.accessRule ?? { kind: 'everyone' },
      };
      providers.set(row.providerName, row);
      return { ...row, hosts: [...row.hosts] };
    },

    async deleteSharedProviderGuarded(providerName) {
      const attachments = [...agentSharedProviders.values()].filter((names) =>
        names.includes(providerName),
      ).length;
      if (attachments > 0) {
        return { attachments, deleted: false };
      }
      return { attachments: 0, deleted: providers.delete(providerName) };
    },

    async listSharedVolumesWithUsage(): Promise<SharedVolumeWithUsage[]> {
      return [...volumes.values()]
        .sort((a, b) => a.displayName.localeCompare(b.displayName))
        .map((row) => ({
          ...row,
          attachedAgents: agentVolumeNames.filter((name) => name === row.pvcName).length,
        }));
    },

    async listSharedVolumesForUser(): Promise<SharedVolumeSummary[]> {
      return [...volumes.values()]
        .sort((a, b) => a.displayName.localeCompare(b.displayName))
        .map((row) => ({
          pvcName: row.pvcName,
          displayName: row.displayName,
          description: row.description,
        }));
    },

    async getSharedVolume(pvcName) {
      return volumes.get(pvcName);
    },

    async insertSharedVolume(input: CreateSharedVolumeRowInput) {
      const byKey = [...volumes.values()].some((row) => row.pvcName === input.pvcName);
      const byDisplay = [...volumes.values()].some((row) => row.displayName === input.displayName);
      if (byKey || byDisplay) {
        throw new SharedRegistryConflictError();
      }
      const row: SharedVolume = {
        pvcName: input.pvcName,
        displayName: input.displayName,
        description: input.description,
        createdBy: input.createdBy,
        createdAt: nextTimestamp(),
      };
      volumes.set(row.pvcName, row);
      return { ...row };
    },

    async deleteSharedVolumeGuarded(pvcName) {
      // The SQL early-return (`shared-registry-store.ts:303-306`): a MISSING
      // registry row answers `existed:false` BEFORE the in-use bit is even
      // computed — a dangling agent reference must not report `inUse:true`.
      if (!volumes.has(pvcName)) {
        return { existed: false, inUse: false, deleted: false };
      }
      const inUse = agentVolumeNames.includes(pvcName);
      if (inUse) {
        return { existed: true, inUse, deleted: false };
      }
      return { existed: true, inUse, deleted: volumes.delete(pvcName) };
    },

    async listAttachedSharedProviders(agentId) {
      const names = agentSharedProviders.get(agentId) ?? [];
      return names
        .filter((name) => providers.has(name))
        .sort((a, b) => a.localeCompare(b))
        .map((name) => toSummary(providers.get(name) as SharedProvider));
    },

    async listAvailableSharedProviders(agentId, harness: Harness) {
      const attached = new Set(agentSharedProviders.get(agentId) ?? []);
      return [...providers.values()]
        .filter(
          (row) =>
            (row.harness === null || row.harness === harness) && !attached.has(row.providerName),
        )
        .sort((a, b) => a.providerName.localeCompare(b.providerName))
        .map(toSummary);
    },

    async updateSharedProviderAccessRule(providerName, accessRule) {
      const row = providers.get(providerName);
      if (row === undefined) return undefined;
      row.accessRule = accessRule;
      return { ...row, hosts: [...row.hosts], bindingRefs: [...row.bindingRefs] };
    },

    async replaceAgentSharedProviders(agentId, providerNames) {
      // The RESTRICT-FK mirror: an unknown name inside the write is the
      // mapped SharedProviderMissingError.
      for (const name of providerNames) {
        if (!providers.has(name)) {
          throw new SharedProviderMissingError();
        }
      }
      agentSharedProviders.set(agentId, [...providerNames]);
    },
  };
}
