// #638 — the GitHub-access store: installations (with their repository
// snapshot), per-agent grants, pending requests and the sentinel row of the
// per-agent provider slot. No route lives here; `routes.ts` owns HTTP.
//
// Invariant 3: there is no token column and none is written — the user
// token from the OAuth round-trip was used once and dropped. Invariant 9:
// `repository_full_name` is the one content-derived string (the ADR-021
// narrow exception); ids only in audit lines.
import { AGENT_ID_PATTERN } from '@agents-jukebox/shared';

import type { Queryable } from '../db/connection.js';
import type {
  GithubAccessOutcome,
  GithubInstallation,
  GithubInstallationRepository,
  GithubPendingRequest,
  GithubRepoGrant,
} from './github.js';
import {
  GITHUB_REPOSITORY_PATH_PATTERN,
  coveredInstallationsAnswer,
  isGithubAccessOutcome,
  isGithubNumericId,
} from './github.js';

interface InstallationRow {
  installation_id: string;
  account_id: string;
  account_type: string;
  repository_selection: string;
  recorded_by_sub: string;
  created_at: Date;
  updated_at: Date;
}

interface InstallationRepositoryRow {
  installation_id: string;
  repository_id: string;
  full_name: string;
  private: boolean;
}

interface GrantRow {
  agent_id: string;
  installation_id: string;
  repository_id: string;
  repository_full_name: string;
  granted_by_sub: string;
  auth_mode: string;
  created_at: Date;
}

interface PendingRow {
  id: string;
  agent_id: string;
  request_id: string;
  repository_full_name: string;
  created_at: Date;
  expires_at: Date;
  resolved_at: Date | null;
  resolution: string | null;
}

const toInstallation = (row: InstallationRow): GithubInstallation => ({
  installationId: row.installation_id,
  accountId: row.account_id,
  accountType: row.account_type,
  repositorySelection: row.repository_selection === 'all' ? 'all' : 'selected',
  recordedBy: row.recorded_by_sub,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toInstallationRepository = (
  row: InstallationRepositoryRow,
): GithubInstallationRepository => ({
  installationId: row.installation_id,
  repositoryId: row.repository_id,
  fullName: row.full_name,
  private: row.private,
});

const toGrant = (row: GrantRow): GithubRepoGrant => ({
  agentId: row.agent_id,
  installationId: row.installation_id,
  repositoryId: row.repository_id,
  repositoryFullName: row.repository_full_name,
  grantedBy: row.granted_by_sub,
  authMode: row.auth_mode === 'pat' ? 'pat' : 'app',
  createdAt: row.created_at,
});

const toPending = (row: PendingRow): GithubPendingRequest => ({
  id: row.id,
  agentId: row.agent_id,
  requestId: row.request_id,
  repositoryFullName: row.repository_full_name,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  resolvedAt: row.resolved_at,
  resolution: (row.resolution as GithubAccessOutcome | null) ?? null,
});

export type { GithubInstallation };

export interface SnapshotAnswer {
  outcome: 'allowed' | 'needs_grant' | 'not_in_installation' | 'app_not_installed' | 'not_possible';
  installationId?: string;
}

/** #637 — the agent's lifecycle intent as seen by the grants projection:
 *  the token service skips slots whose agent is stopped. */
export type GithubAccessAgentDesiredState = 'running' | 'stopped' | 'absent';

export interface GithubAccessStore {
  upsertInstallation(input: {
    installationId: string;
    accountId: string;
    accountType: string;
    repositorySelection: 'all' | 'selected';
    /** The repositories the `selected` installation may reach at record
     *  time; empty for `all` (the snapshot is then unrecorded by design). */
    repositories: Array<{ id: string; fullName: string; private: boolean }>;
    recordedBy: string;
  }): Promise<GithubInstallation>;
  listInstallations(): Promise<GithubInstallation[]>;
  listInstallationsForUser(sub: string): Promise<GithubInstallation[]>;
  /** Claims for one installation the caller may act on. */
  hasInstallationClaim(installationId: string, sub: string): Promise<boolean>;
  /** Insert a claim (idempotent); called inside `upsertInstallation`'s
   *  transaction in production, separately by the memory store. */
  claimInstallation(installationId: string, sub: string): Promise<void>;
  getInstallation(installationId: string): Promise<GithubInstallation | undefined>;
  listInstallationRepositories(installationId: string): Promise<GithubInstallationRepository[]>;
  /** #640 — resolve `owner/repo` to an (installation, repository) pair the
   *  acting user may act on: claims joined to the installation, a `selected`
   *  installation's snapshot rows, or `null`. An `all` installation covers the
   *  name but records no repository id, so it is reported as `unresolved`
   *  rather than granted (no row exists to mint against). */
  resolveGrantByName(input: {
    repositoryFullName: string;
    sub: string;
  }): Promise<
    | { kind: 'match'; installationId: string; repositoryId: string; repositoryFullName: string }
    | { kind: 'ambiguous' }
    | { kind: 'unresolved' }
    | { kind: 'no_match' }
  >;
  listGrants(agentId: string): Promise<GithubRepoGrant[]>;
  addGrant(input: {
    agentId: string;
    installationId: string;
    repositoryId: string;
    repositoryFullName: string;
    grantedBy: string;
    /** #637 — defaults to `app`; #641 writes `pat`. */
    authMode?: 'app' | 'pat';
  }): Promise<GithubRepoGrant>;
  removeGrant(agentId: string, repositoryId: string): Promise<boolean>;
  getOrCreatePendingRequest(input: {
    id: string;
    agentId: string;
    requestId: string;
    repositoryFullName: string;
    expiresAt: Date;
    pendingCap: number;
  }): Promise<{ request: GithubPendingRequest; created: boolean }>;
  /** Resolve one open request. Returns the row when an open request was
   *  resolved (idempotent — a re-resolve answers `undefined`). */
  resolvePendingRequest(
    agentId: string,
    requestId: string,
    resolution: GithubAccessOutcome,
  ): Promise<GithubPendingRequest | undefined>;
  /** Mark every open request for an agent whose repository matches `fullName`
   *  as `allowed`. One transaction, returns the affected rows. */
  resolveMatchingOpenRequests(
    agentId: string,
    repositoryFullName: string,
    resolution: GithubAccessOutcome,
  ): Promise<GithubPendingRequest[]>;
  listOpenPendingRequests(agentId: string): Promise<GithubPendingRequest[]>;
  listAllOpenPendingRequests(): Promise<GithubPendingRequest[]>;
  /** #638 — the sweeper's work list: open requests whose `expires_at` already
   *  passed. Bounded; the resolution stays single-shot. */
  listExpiredPendingRequests(limit: number): Promise<GithubPendingRequest[]>;
  /** #637 — agents.desired_state for the given agents (absent rows are
   *  reported 'absent' so the projection can distinguish "stopped" from
   *  "gone"). */
  desiredStateOf(agentIds: readonly string[]): Promise<Map<string, GithubAccessAgentDesiredState>>;
  countOpenPendingRequests(agentId: string): Promise<number>;
  /** Read-only snapshot for the live frame answer: resolves against grants /
   *  installations without side effects. `not_possible` for malformed input. */
  snapshotAnswer(input: { agentId: string; repositoryFullName: string }): Promise<SnapshotAnswer>;
  listAllGrants(): Promise<GithubRepoGrant[]>;
}

/** The store binds over a TransactionalDb when a pool is available (the
 *  connect round-trip runs in one transaction); plain queries use the
 *  Queryable directly. The interface takes the narrower Queryable so the
 *  test fakes satisfy it without a pool. */
export function bindGithubAccessStore(db: Queryable): GithubAccessStore {
  // #638 — hoisted so `snapshotAnswer` can call them without relying on
  // `this` (the returned object literal has no lexical `this`).
  async function listInstallations(): Promise<GithubInstallation[]> {
    const result = await db.query<InstallationRow>(
      'SELECT * FROM github_installations ORDER BY updated_at DESC',
    );
    return result.rows.map(toInstallation);
  }
  async function listInstallationRepositories(
    installationId: string,
  ): Promise<GithubInstallationRepository[]> {
    if (!isGithubNumericId(installationId)) {
      return [];
    }
    const result = await db.query<InstallationRepositoryRow>(
      `SELECT installation_id, repository_id, full_name, private
         FROM github_installation_repositories
        WHERE installation_id = $1
        ORDER BY full_name`,
      [installationId],
    );
    return result.rows.map(toInstallationRepository);
  }
  /** #640 — one query decides the full-name-only grant: installations the
   *  caller claimed, at most one repository row each matching `full_name`
   *  (or 'all', which has no rows and no repository id to mint against).
   *  The route still re-checks the claim and the coverage at write time. */
  async function resolveGrantByName(input: {
    repositoryFullName: string;
    sub: string;
  }): Promise<
    | { kind: 'match'; installationId: string; repositoryId: string; repositoryFullName: string }
    | { kind: 'ambiguous' }
    | { kind: 'unresolved' }
    | { kind: 'no_match' }
  > {
    const fullName = input.repositoryFullName.toLowerCase();
    if (
      typeof input.sub !== 'string' ||
      input.sub.length === 0 ||
      !/^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/.test(fullName)
    ) {
      return { kind: 'no_match' };
    }
    const result = await db.query<{
      installation_id: string;
      repository_selection: string;
      repository_id: string | null;
    }>(
      `SELECT i.installation_id, i.repository_selection, r.repository_id
         FROM github_installations i
         JOIN github_installation_claims c
           ON c.installation_id = i.installation_id AND c.user_sub = $2
    LEFT JOIN github_installation_repositories r
           ON r.installation_id = i.installation_id AND r.full_name = $1
        WHERE i.repository_selection = 'all' OR r.repository_id IS NOT NULL`,
      [fullName, input.sub],
    );
    const covered: Array<{ installationId: string; repositoryId: string | null }> = result.rows.map(
      (row) => ({
        installationId: String(row.installation_id),
        repositoryId:
          row.repository_selection === 'all'
            ? null
            : row.repository_id === null
              ? null
              : String(row.repository_id),
      }),
    );
    const answer = coveredInstallationsAnswer(covered, fullName);
    if (answer.kind === 'match') {
      return {
        kind: 'match',
        installationId: answer.installationId as string,
        repositoryId: answer.repositoryId as string,
        repositoryFullName: fullName,
      };
    }
    return { kind: answer.kind } as
      | { kind: 'ambiguous' }
      | { kind: 'unresolved' }
      | { kind: 'no_match' };
  }
  async function listGrants(agentId: string): Promise<GithubRepoGrant[]> {
    if (!AGENT_ID_PATTERN.test(agentId)) {
      return [];
    }
    const result = await db.query<GrantRow>(
      `SELECT * FROM github_repo_grants WHERE agent_id = $1
       ORDER BY created_at, repository_id`,
      [agentId],
    );
    return result.rows.map(toGrant);
  }
  return {
    async upsertInstallation(input) {
      if (!isGithubNumericId(input.installationId) || !isGithubNumericId(input.accountId)) {
        throw new Error('github installation ids must be decimal integers');
      }
      if (input.repositories.length > 10_000) {
        throw new Error('github installation repository snapshot is larger than 10k');
      }
      for (const repo of input.repositories) {
        if (!isGithubNumericId(repo.id) || !GITHUB_REPOSITORY_PATH_PATTERN.test(repo.fullName)) {
          throw new Error('invalid repository entry in the installation snapshot');
        }
      }
      const client = await (db as { connect?: () => Promise<import('pg').PoolClient> }).connect?.();
      const q: Queryable = client ?? db;
      try {
        await q.query('BEGIN');
        await q.query(
          `INSERT INTO github_installation_claims (installation_id, user_sub)
           VALUES ($1, $2)
           ON CONFLICT DO NOTHING`,
          [input.installationId, input.recordedBy],
        );
        const result = await q.query<InstallationRow>(
          `INSERT INTO github_installations
             (installation_id, account_id, account_type, repository_selection, recorded_by_sub)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (installation_id) DO UPDATE
             SET account_id = EXCLUDED.account_id,
                 account_type = EXCLUDED.account_type,
                 repository_selection = EXCLUDED.repository_selection,
                 recorded_by_sub = EXCLUDED.recorded_by_sub,
                 updated_at = now()
           RETURNING *`,
          [
            input.installationId,
            input.accountId,
            input.accountType,
            input.repositorySelection,
            input.recordedBy,
          ],
        );
        const row = result.rows[0] as InstallationRow;
        // The snapshot: `all` needs no rows; `selected` is replaced wholesale
        // with the connect-time truth (deleting stale entries is the point).
        await q.query('DELETE FROM github_installation_repositories WHERE installation_id = $1', [
          input.installationId,
        ]);
        if (input.repositorySelection === 'selected' && input.repositories.length > 0) {
          const ids = input.repositories.map((repo) => repo.id);
          const names = input.repositories.map((repo) => repo.fullName.toLowerCase());
          const priv = input.repositories.map((repo) => repo.private);
          await q.query(
            `INSERT INTO github_installation_repositories
               (installation_id, repository_id, full_name, private)
             SELECT $1, repository_id, full_name, private
               FROM unnest($2::bigint[], $3::text[], $4::boolean[])
                 AS x(repository_id, full_name, private)`,
            [input.installationId, ids, names, priv],
          );
        }
        await q.query('COMMIT');
        return toInstallation(row);
      } catch (err) {
        await q.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client?.release();
      }
    },
    listInstallations,
    async hasInstallationClaim(installationId, sub) {
      if (!isGithubNumericId(installationId) || typeof sub !== 'string' || sub.length === 0) {
        return false;
      }
      const result = await db.query<{ installation_id: string }>(
        'SELECT 1 AS installation_id FROM github_installation_claims WHERE installation_id = $1 AND user_sub = $2',
        [installationId, sub],
      );
      return (result.rowCount ?? result.rows.length) > 0;
    },
    async claimInstallation(installationId, sub) {
      if (!isGithubNumericId(installationId) || typeof sub !== 'string' || sub.length === 0) {
        return;
      }
      await db.query(
        `INSERT INTO github_installation_claims (installation_id, user_sub)
         VALUES ($1, $2)
         ON CONFLICT DO NOTHING`,
        [installationId, sub],
      );
    },
    async listInstallationsForUser(sub) {
      if (typeof sub !== 'string' || sub.length === 0) {
        return [];
      }
      const result = await db.query<InstallationRow>(
        `SELECT i.* FROM github_installations i
          JOIN github_installation_claims c ON c.installation_id = i.installation_id
         WHERE c.user_sub = $1
         ORDER BY i.updated_at DESC`,
        [sub],
      );
      return result.rows.map(toInstallation);
    },
    async getInstallation(installationId) {
      if (!isGithubNumericId(installationId)) {
        return undefined;
      }
      const result = await db.query<InstallationRow>(
        'SELECT * FROM github_installations WHERE installation_id = $1',
        [installationId],
      );
      const row = result.rows[0];
      return row === undefined ? undefined : toInstallation(row);
    },
    listInstallationRepositories,
    resolveGrantByName,
    listGrants,
    async addGrant(input) {
      if (
        !AGENT_ID_PATTERN.test(input.agentId) ||
        !isGithubNumericId(input.installationId) ||
        !isGithubNumericId(input.repositoryId) ||
        !GITHUB_REPOSITORY_PATH_PATTERN.test(input.repositoryFullName)
      ) {
        throw new Error('invalid github grant input');
      }
      const result = await db.query<GrantRow>(
        `INSERT INTO github_repo_grants
           (agent_id, installation_id, repository_id, repository_full_name, granted_by_sub, auth_mode)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (agent_id, repository_id) DO UPDATE
           SET installation_id = EXCLUDED.installation_id,
               repository_full_name = EXCLUDED.repository_full_name,
               granted_by_sub = EXCLUDED.granted_by_sub,
               auth_mode = EXCLUDED.auth_mode
         RETURNING *`,
        [
          input.agentId,
          input.installationId,
          input.repositoryId,
          input.repositoryFullName.toLowerCase(),
          input.grantedBy,
          input.authMode === 'pat' ? 'pat' : 'app',
        ],
      );
      return toGrant(result.rows[0] as GrantRow);
    },
    async removeGrant(agentId, repositoryId) {
      if (!AGENT_ID_PATTERN.test(agentId) || !isGithubNumericId(repositoryId)) {
        return false;
      }
      const result = await db.query(
        'DELETE FROM github_repo_grants WHERE agent_id = $1 AND repository_id = $2',
        [agentId, repositoryId],
      );
      return (result.rowCount ?? 0) > 0;
    },
    async getOrCreatePendingRequest(input) {
      if (!AGENT_ID_PATTERN.test(input.agentId)) {
        throw new Error('invalid agent id');
      }
      // The unique (agent_id, request_id) index makes the insert replay-safe;
      // the per-agent cap is checked in the same statement so two concurrent
      // helper `gets` cannot both squeeze past it.
      const inserted = await db.query<PendingRow>(
        `INSERT INTO github_pending_requests
           (id, agent_id, request_id, repository_full_name, expires_at)
         SELECT $1, $2, $3, $4, $5
          WHERE (SELECT count(*) FROM github_pending_requests
                  WHERE agent_id = $2 AND resolution IS NULL AND expires_at > now()) < $6
         ON CONFLICT (agent_id, request_id) DO NOTHING
         RETURNING *`,
        [
          input.id,
          input.agentId,
          input.requestId,
          input.repositoryFullName.toLowerCase(),
          input.expiresAt,
          input.pendingCap,
        ],
      );
      const row = inserted.rows[0];
      if (row !== undefined) {
        return { request: toPending(row), created: true };
      }
      const existing = await db.query<PendingRow>(
        'SELECT * FROM github_pending_requests WHERE agent_id = $1 AND request_id = $2',
        [input.agentId, input.requestId],
      );
      return { request: toPending(existing.rows[0] as PendingRow), created: false };
    },
    async resolvePendingRequest(agentId, requestId, resolution) {
      if (!AGENT_ID_PATTERN.test(agentId) || !isGithubAccessOutcome(resolution)) {
        return undefined;
      }
      const result = await db.query<PendingRow>(
        `UPDATE github_pending_requests
            SET resolution = $3, resolved_at = now()
          WHERE agent_id = $1 AND request_id = $2 AND resolution IS NULL
          RETURNING *`,
        [agentId, requestId, resolution],
      );
      const row = result.rows[0];
      return row === undefined ? undefined : toPending(row);
    },
    async resolveMatchingOpenRequests(agentId, repositoryFullName, resolution) {
      if (!AGENT_ID_PATTERN.test(agentId) || !isGithubAccessOutcome(resolution)) {
        return [];
      }
      const result = await db.query<PendingRow>(
        `UPDATE github_pending_requests
            SET resolution = $3, resolved_at = now()
          WHERE agent_id = $1 AND repository_full_name = $2 AND resolution IS NULL
          RETURNING *`,
        [agentId, repositoryFullName.toLowerCase(), resolution],
      );
      return result.rows.map(toPending);
    },
    async listOpenPendingRequests(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return [];
      }
      const result = await db.query<PendingRow>(
        `SELECT * FROM github_pending_requests
          WHERE agent_id = $1 AND resolution IS NULL AND expires_at > now()
          ORDER BY created_at`,
        [agentId],
      );
      return result.rows.map(toPending);
    },
    async listExpiredPendingRequests(limit) {
      const bounded = Math.max(1, Math.min(limit, 256));
      const result = await db.query<PendingRow>(
        `SELECT * FROM github_pending_requests
          WHERE resolution IS NULL AND expires_at <= now()
          ORDER BY expires_at
          LIMIT $1`,
        [bounded],
      );
      return result.rows.map(toPending);
    },
    async listAllOpenPendingRequests() {
      const result = await db.query<PendingRow>(
        `SELECT * FROM github_pending_requests
          WHERE resolution IS NULL AND expires_at > now()
          ORDER BY created_at`,
      );
      return result.rows.map(toPending);
    },
    async countOpenPendingRequests(agentId) {
      if (!AGENT_ID_PATTERN.test(agentId)) {
        return 0;
      }
      const result = await db.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM github_pending_requests
          WHERE agent_id = $1 AND resolution IS NULL AND expires_at > now()`,
        [agentId],
      );
      return Number(result.rows[0]?.count ?? 0);
    },
    async snapshotAnswer(input) {
      const fullName = input.repositoryFullName.toLowerCase();
      if (!AGENT_ID_PATTERN.test(input.agentId)) {
        return { outcome: 'not_possible' };
      }
      if (!/^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/.test(fullName)) {
        return { outcome: 'not_possible' };
      }
      const grants = await listGrants(input.agentId);
      const grant = grants.find((row) => row.repositoryFullName === fullName);
      if (grant !== undefined) {
        return { outcome: 'allowed', installationId: grant.installationId };
      }
      const installations = await listInstallations();
      if (installations.length === 0) {
        return { outcome: 'app_not_installed' };
      }
      for (const installation of installations) {
        if (installation.repositorySelection === 'all') {
          return { outcome: 'needs_grant', installationId: installation.installationId };
        }
        const repos = await listInstallationRepositories(installation.installationId);
        if (repos.some((repo) => repo.fullName === fullName)) {
          return { outcome: 'needs_grant', installationId: installation.installationId };
        }
      }
      return { outcome: 'not_in_installation' };
    },
    async desiredStateOf(agentIds) {
      const map = new Map<string, GithubAccessAgentDesiredState>();
      if (agentIds.length === 0) {
        return map;
      }
      const unique = [...new Set(agentIds)].filter((id) => AGENT_ID_PATTERN.test(id));
      if (unique.length === 0) {
        return map;
      }
      const result = await db.query<{ id: string; desired_state: string | null }>(
        `SELECT id, desired_state FROM agents WHERE id = ANY($1::uuid[])`,
        [unique],
      );
      for (const row of result.rows) {
        map.set(row.id, row.desired_state === 'running' ? 'running' : 'stopped');
      }
      for (const id of unique) {
        if (!map.has(id)) {
          map.set(id, 'absent');
        }
      }
      return map;
    },
    async listAllGrants() {
      const result = await db.query<GrantRow>(
        'SELECT * FROM github_repo_grants ORDER BY agent_id, repository_id',
      );
      return result.rows.map(toGrant);
    },
  };
}
