// In-memory `GithubAccessStore` for route/enumeration tests (#638). Mirrors
// the route-facing semantics: the pending cap is enforced at insert,
// resolution is single-shot, cascades are simulated by the deleteGrant path.
import type {
  GithubInstallation,
  GithubInstallationRepository,
  GithubPendingRequest,
  GithubRepoGrant,
} from '../../github-access/github.js';
import { isGithubAccessOutcome } from '../../github-access/github.js';
import { coveredInstallationsAnswer } from '../../github-access/github.js';
import type { GithubAccessStore } from '../../github-access/store.js';
export type MemoryGithubAccessStore = GithubAccessStore;

export function createMemoryGithubAccessStore(): MemoryGithubAccessStore {
  const installations = new Map<string, GithubInstallation>();
  const installationRepos = new Map<string, GithubInstallationRepository[]>();
  const claims = new Map<string, Set<string>>();
  const grants: GithubRepoGrant[] = [];
  const pendings: GithubPendingRequest[] = [];

  return {
    async upsertInstallation(input) {
      const row: GithubInstallation = {
        installationId: input.installationId,
        accountId: input.accountId,
        accountType: input.accountType,
        repositorySelection: input.repositorySelection,
        recordedBy: input.recordedBy,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      installations.set(row.installationId, row);
      const set = claims.get(row.installationId) ?? new Set<string>();
      set.add(input.recordedBy);
      claims.set(row.installationId, set);
      installationRepos.set(
        row.installationId,
        input.repositorySelection === 'all'
          ? []
          : input.repositories.map((repo) => ({
              installationId: row.installationId,
              repositoryId: repo.id,
              fullName: repo.fullName.toLowerCase(),
              private: repo.private,
            })),
      );
      return row;
    },
    async listInstallations() {
      return [...installations.values()];
    },
    async listInstallationsForUser(sub) {
      return [...installations.values()].filter((row) => claims.get(row.installationId)?.has(sub));
    },
    async hasInstallationClaim(installationId, sub) {
      return claims.get(installationId)?.has(sub) ?? false;
    },
    async claimInstallation(installationId, sub) {
      const set = claims.get(installationId) ?? new Set<string>();
      set.add(sub);
      claims.set(installationId, set);
    },
    async getInstallation(installationId) {
      return installations.get(installationId);
    },
    async listInstallationRepositories(installationId) {
      return installationRepos.get(installationId) ?? [];
    },
    async resolveGrantByName(input) {
      const fullName = input.repositoryFullName.toLowerCase();
      if (
        typeof input.sub !== 'string' ||
        input.sub.length === 0 ||
        !/^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/.test(fullName)
      ) {
        return { kind: 'no_match' as const };
      }
      const covered: Array<{ installationId: string; repositoryId: string | null }> = [];
      for (const installation of installations.values()) {
        if (!claims.get(installation.installationId)?.has(input.sub)) continue;
        if (installation.repositorySelection === 'all') {
          covered.push({ installationId: installation.installationId, repositoryId: null });
          continue;
        }
        const repos = installationRepos.get(installation.installationId) ?? [];
        const row = repos.find((repo) => repo.fullName === fullName);
        if (row !== undefined) {
          covered.push({ installationId: installation.installationId, repositoryId: row.repositoryId });
        }
      }
      const answer = coveredInstallationsAnswer(covered, fullName);
      if (answer.kind === 'match') {
        return {
          kind: 'match' as const,
          installationId: answer.installationId as string,
          repositoryId: answer.repositoryId as string,
          repositoryFullName: fullName,
        };
      }
      return { kind: answer.kind };
    },
    async listGrants(agentId) {
      return grants.filter((row) => row.agentId === agentId);
    },
    async addGrant(input) {
      const existing = grants.findIndex(
        (row) => row.agentId === input.agentId && row.repositoryId === input.repositoryId,
      );
      const row: GithubRepoGrant = {
        agentId: input.agentId,
        installationId: input.installationId,
        repositoryId: input.repositoryId,
        repositoryFullName: input.repositoryFullName.toLowerCase(),
        grantedBy: input.grantedBy,
        authMode: input.authMode === 'pat' ? 'pat' : 'app',
        createdAt: new Date(),
      };
      if (existing >= 0) {
        grants.splice(existing, 1, row);
      } else {
        grants.push(row);
      }
      return row;
    },
    async removeGrant(agentId, repositoryId) {
      const index = grants.findIndex(
        (row) => row.agentId === agentId && row.repositoryId === repositoryId,
      );
      if (index < 0) return false;
      grants.splice(index, 1);
      return true;
    },
    async getOrCreatePendingRequest(input) {
      const at = Date.now();
      const openForAgent = pendings.filter(
        (row) =>
          row.agentId === input.agentId && row.resolution === null && row.expiresAt.getTime() > at,
      ).length;
      const existing = pendings.find(
        (row) => row.agentId === input.agentId && row.requestId === input.requestId,
      );
      if (existing !== undefined) {
        return { request: existing, created: false };
      }
      if (openForAgent >= input.pendingCap) {
        throw new Error('pending requests are at the per-agent cap');
      }
      const row: GithubPendingRequest = {
        id: input.id,
        agentId: input.agentId,
        requestId: input.requestId,
        repositoryFullName: input.repositoryFullName.toLowerCase(),
        createdAt: new Date(),
        expiresAt: input.expiresAt,
        resolvedAt: null,
        resolution: null,
      };
      pendings.push(row);
      return { request: row, created: true };
    },
    async resolvePendingRequest(agentId, requestId, resolution) {
      if (!isGithubAccessOutcome(resolution)) return undefined;
      const row = pendings.find(
        (entry) =>
          entry.agentId === agentId && entry.requestId === requestId && entry.resolution === null,
      );
      if (row === undefined) return undefined;
      row.resolution = resolution;
      row.resolvedAt = new Date();
      return { ...row };
    },
    async resolveMatchingOpenRequests(agentId, repositoryFullName, resolution) {
      if (!isGithubAccessOutcome(resolution)) return [];
      const name = repositoryFullName.toLowerCase();
      const rows = pendings.filter(
        (entry) =>
          entry.agentId === agentId &&
          entry.repositoryFullName === name &&
          entry.resolution === null,
      );
      for (const row of rows) {
        row.resolution = resolution;
        row.resolvedAt = new Date();
      }
      return rows.map((row) => ({ ...row }));
    },
    async listOpenPendingRequests(agentId) {
      const at = Date.now();
      return pendings.filter(
        (row) => row.agentId === agentId && row.resolution === null && row.expiresAt.getTime() > at,
      );
    },
    async listAllOpenPendingRequests() {
      const at = Date.now();
      return pendings.filter((row) => row.resolution === null && row.expiresAt.getTime() > at);
    },
    async listExpiredPendingRequests(limit) {
      const at = Date.now();
      return pendings
        .filter((row) => row.resolution === null && row.expiresAt.getTime() <= at)
        .slice(0, limit);
    },
    async countOpenPendingRequests(agentId) {
      const at = Date.now();
      return pendings.filter(
        (row) => row.agentId === agentId && row.resolution === null && row.expiresAt.getTime() > at,
      ).length;
    },
    async snapshotAnswer(input) {
      const fullName = input.repositoryFullName.toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/.test(fullName)) {
        return { outcome: 'not_possible' as const };
      }
      const myGrants = grants.filter((row) => row.agentId === input.agentId);
      const grant = myGrants.find((row) => row.repositoryFullName === fullName);
      if (grant !== undefined) {
        return { outcome: 'allowed' as const, installationId: grant.installationId };
      }
      if (installations.size === 0) {
        return { outcome: 'app_not_installed' as const };
      }
      for (const installation of installations.values()) {
        if (installation.repositorySelection === 'all') {
          return { outcome: 'needs_grant' as const, installationId: installation.installationId };
        }
        const repos = installationRepos.get(installation.installationId) ?? [];
        if (repos.some((repo) => repo.fullName === fullName)) {
          return { outcome: 'needs_grant' as const, installationId: installation.installationId };
        }
      }
      return { outcome: 'not_in_installation' as const };
    },
    async desiredStateOf(agentIds) {
      const map = new Map<string, 'running' | 'stopped' | 'absent'>();
      for (const id of agentIds) {
        map.set(id, 'running');
      }
      return map;
    },
    async listAllGrants() {
      return [...grants];
    },
  };
}

/** Exported for test convenience: seed the memory store with an installation
 *  that covers `owner/repo`. */
export async function seedGithubInstallation(
  store: MemoryGithubAccessStore,
  input: {
    installationId: string;
    accountId: string;
    accountType?: string;
    repositorySelection: 'all' | 'selected';
    repositories: Array<{ id: string; fullName: string; private?: boolean }>;
    recordedBy: string;
  },
): Promise<void> {
  await store.upsertInstallation({
    installationId: input.installationId,
    accountId: input.accountId,
    accountType: input.accountType ?? 'Organization',
    repositorySelection: input.repositorySelection,
    repositories: input.repositories.map((repo) => ({
      id: repo.id,
      fullName: repo.fullName.toLowerCase(),
      private: repo.private ?? false,
    })),
    recordedBy: input.recordedBy,
  });
}
