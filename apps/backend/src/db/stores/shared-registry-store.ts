// `shared_providers` / `shared_volumes` / `agent_shared_providers` SQL store
// (#92, 10.3; ADR-010 + ADR-012 amendments 2026-11-06): migration
// `012-shared-registries.sql` owns the DDL and the constraint names. Query
// shape follows `agent-store.ts`/`harness-store.ts`: `Queryable` first arg,
// `<Entity>Row` interfaces mirroring the snake_case columns, `$n`
// parameters only, no ORM, no pool singleton. Never stores a credential
// value (invariant 3): rows carry names, exact hosts and an env-var NAME
// only. `harness` has no FK to `harnesses` (a harness delete must never
// orphan registry rows) — the API validates the key against
// `HARNESS_NAMES`.
import type {
  Harness,
  SharedProvider,
  SharedProviderAccessRule,
  SharedProviderSummary,
  SharedVolume,
  SharedVolumeSummary,
  SharedVolumeWithUsage,
} from '@agents-jukebox/shared';
import { platformEnvConflicts, SHARED_REGISTRY_LIST_MAX } from '@agents-jukebox/shared';

import type { Queryable, TransactionalDb } from '../connection.js';

interface SharedProviderRow {
  provider_name: string;
  display_name: string;
  harness: string | null;
  hosts: string[];
  env_var: string;
  created_by: string;
  created_at: Date;
  /** #454 — the logical binding names, aggregated by every provider SELECT. */
  binding_refs: string[];
  /** #608 — who may attach; pre-049 rows may be NULL during online upgrade. */
  access_rule: SharedProviderAccessRule | null;
}

interface SharedVolumeRow {
  pvc_name: string;
  display_name: string;
  description: string;
  created_by: string;
  created_at: Date;
}

/** The insert shape after the API applied its defaults (the route parses
 *  the wire body into this). */
export interface CreateSharedProviderRowInput {
  providerName: string;
  displayName: string;
  harness: string | null;
  hosts: string[];
  envVar: string;
  createdBy: string;
  /** #454 — logical binding names to register with the row. */
  bindingRefs?: readonly string[];
  /** #608 — who may attach; absent = everyone (migration 049 DEFAULT). */
  accessRule?: SharedProviderAccessRule;
}

export interface CreateSharedVolumeRowInput {
  pvcName: string;
  displayName: string;
  description: string;
  createdBy: string;
}

// Thrown by either registry insert on a 23505 unique violation (the
// provider or PVC key, or either display_name): the caller resolves it by
// picking another name (409 `*_exists`).
export class SharedRegistryConflictError extends Error {
  constructor() {
    super('a shared registry row with this name or display name already exists');
    this.name = 'SharedRegistryConflictError';
  }
}

// Thrown by `replaceAgentSharedProviders` when the RESTRICT FK
// (`agent_shared_providers_provider_fk`, 23503) refuses an unknown
// provider_name — a provider deleted between the route's validation and
// the write. The route maps it to the same 400 as the pre-check.
// Thrown by insertSharedProvider when a logical binding name is already
// owned by another registration (23505 on `shared_provider_bindings_pkey`):
// the caller resolves it by choosing another logical name (409
// `binding_ref_taken`).
export class SharedBindingTakenError extends Error {
  constructor() {
    super('a logical binding name is already registered');
    this.name = 'SharedBindingTakenError';
  }
}

export class SharedProviderMissingError extends Error {
  constructor() {
    super('a shared provider in the replace set no longer exists');
    this.name = 'SharedProviderMissingError';
  }
}

function isConstraintViolation(err: unknown, code: string, constraint: string): boolean {
  const e = err as { code?: unknown; constraint?: unknown };
  return e?.code === code && e?.constraint === constraint;
}

function toSharedProvider(row: SharedProviderRow): SharedProvider {
  return {
    providerName: row.provider_name,
    displayName: row.display_name,
    // Only the API writes this column and it validates against
    // HARNESS_NAMES (NULL = any harness).
    harness: row.harness === null ? null : (row.harness as Harness),
    hosts: row.hosts,
    envVar: row.env_var,
    // #342 — computed, never a column: the registration warning and the
    // attachment guard share the one pure table lookup.
    platformEnvConflicts: platformEnvConflicts(row.env_var),
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    bindingRefs: row.binding_refs ?? [],
    accessRule: row.access_rule ?? { kind: 'everyone' },
  };
}

function toSharedVolume(row: SharedVolumeRow): SharedVolume {
  return {
    pvcName: row.pvc_name,
    displayName: row.display_name,
    description: row.description,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
  };
}

function toSummary(row: SharedProviderRow): SharedProviderSummary {
  return {
    providerName: row.provider_name,
    displayName: row.display_name,
    harness: row.harness === null ? null : (row.harness as Harness),
    hosts: row.hosts,
    envVar: row.env_var,
    platformEnvConflicts: platformEnvConflicts(row.env_var),
    bindingRefs: row.binding_refs ?? [],
    accessRule: row.access_rule ?? { kind: 'everyone' },
  };
}

/** #454 — every provider SELECT carries the logical binding names. */
const BINDING_REFS_COLUMN = `COALESCE(
  (SELECT array_agg(b.binding_ref ORDER BY b.binding_ref)
     FROM shared_provider_bindings b WHERE b.provider_name = sp.provider_name),
  '{}') AS binding_refs`;
const PROVIDER_SELECT = `SELECT sp.provider_name, sp.display_name, sp.harness, sp.hosts,
       sp.env_var, sp.created_by, sp.created_at, sp.access_rule, ${BINDING_REFS_COLUMN}
  FROM shared_providers sp`;
const SUMMARY_COLUMNS = `sp.provider_name, sp.display_name, sp.harness, sp.hosts, sp.env_var, sp.access_rule, ${BINDING_REFS_COLUMN}`;

/** Every registry row, display-name order, capped at `limit` (#209 —
 *  `SHARED_REGISTRY_LIST_MAX` by default: the hard row cap of every
 *  registry listing, no pagination). */
export async function listSharedProviders(
  db: Queryable,
  limit: number = SHARED_REGISTRY_LIST_MAX,
): Promise<SharedProvider[]> {
  const result = await db.query<SharedProviderRow>(
    `${PROVIDER_SELECT} ORDER BY sp.display_name LIMIT $1`,
    [limit],
  );
  return result.rows.map(toSharedProvider);
}

/** #176 — every registered shared provider's gateway name, for the orphan
 *  sweep's exclusion set: a relay-shaped name adopted into the registry is
 *  live operator state, never a candidate. Names only (invariant 3).
 *  Deliberately NOT bounded by `SHARED_REGISTRY_LIST_MAX` — a truncated
 *  exclusion set would let the sweep delete a provider that still lives. */
export async function listSharedProviderNames(db: Queryable): Promise<string[]> {
  const result = await db.query<{ provider_name: string }>(
    'SELECT provider_name FROM shared_providers ORDER BY provider_name',
  );
  return result.rows.map((r) => r.provider_name);
}

export async function getSharedProvidersByNames(
  db: Queryable,
  names: readonly string[],
): Promise<SharedProvider[]> {
  const result = await db.query<SharedProviderRow>(
    `${PROVIDER_SELECT} WHERE sp.provider_name = ANY($1::text[]) ORDER BY sp.provider_name`,
    [[...names]],
  );
  return result.rows.map(toSharedProvider);
}

/** Register one provider and its logical binding names (#454) in one
 *  transaction: a crash can never leave a row whose bindings half-landed, and
 *  a taken binding name rolls the row back with it. The provider and display
 *  name uniques are the caller's resolve-by-editing conflict (409
 *  `shared_provider_exists`); a taken binding name is 409
 *  `binding_ref_taken`. */
export async function insertSharedProvider(
  db: TransactionalDb,
  input: CreateSharedProviderRowInput,
): Promise<SharedProvider> {
  const bindingRefs = [...new Set(input.bindingRefs ?? [])];
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const accessRule = input.accessRule ?? { kind: 'everyone' as const };
      const result = await client.query<SharedProviderRow>(
        `INSERT INTO shared_providers (provider_name, display_name, harness, hosts, env_var, created_by, access_rule)
         VALUES ($1, $2, $3, $4::text[], $5, $6, $7::jsonb)
         RETURNING *`,
        [
          input.providerName,
          input.displayName,
          input.harness,
          input.hosts,
          input.envVar,
          input.createdBy,
          JSON.stringify(accessRule),
        ],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error('insertSharedProvider: no row returned');
      }
      row.access_rule = accessRule;
      if (bindingRefs.length > 0) {
        await client.query(
          `INSERT INTO shared_provider_bindings (binding_ref, provider_name, created_by)
           SELECT x, $1, $2 FROM unnest($3::text[]) AS t(x)`,
          [input.providerName, input.createdBy, bindingRefs],
        );
      }
      await client.query('COMMIT');
      return toSharedProvider({ ...row, binding_refs: bindingRefs });
    } catch (err) {
      if (
        isConstraintViolation(err, '23505', 'shared_providers_pkey') ||
        isConstraintViolation(err, '23505', 'shared_providers_display_name_unique')
      ) {
        throw new SharedRegistryConflictError();
      }
      if (isConstraintViolation(err, '23505', 'shared_provider_bindings_pkey')) {
        throw new SharedBindingTakenError();
      }
      throw err;
    }
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      destroy = true;
    }
    throw err;
  } finally {
    client.release(destroy ? true : undefined);
  }
}

/** #454 — resolve logical binding names exactly. An offering's `bindingRef`
 *  tries this first and falls back to `provider_name` for rows registered
 *  before migration 041. */
export async function getSharedProvidersByBindingRefs(
  db: Queryable,
  bindingRefs: readonly string[],
): Promise<SharedProvider[]> {
  if (bindingRefs.length === 0) {
    return [];
  }
  const result = await db.query<SharedProviderRow>(
    `${PROVIDER_SELECT}
      WHERE EXISTS (
        SELECT 1 FROM shared_provider_bindings b
         WHERE b.provider_name = sp.provider_name AND b.binding_ref = ANY($1::text[])
      )
      ORDER BY sp.provider_name`,
    [[...bindingRefs]],
  );
  return result.rows.map(toSharedProvider);
}

/** The DELETE guard in ONE statement (the `deleteHarnessGuarded` pattern):
 *  the attachment count and the delete are decided together, so an attach
 *  cannot slip between a count and a delete — the RESTRICT FK makes the
 *  refusal honest, and the route maps `attachments > 0` to 409 before
 *  `deleted` to 404. */
export interface DeleteSharedProviderOutcome {
  attachments: number;
  deleted: boolean;
}

export async function deleteSharedProviderGuarded(
  db: Queryable,
  providerName: string,
): Promise<DeleteSharedProviderOutcome> {
  const result = await db.query<{ attachments: number; deleted: boolean }>(
    `WITH refs AS (SELECT count(*)::int AS n FROM agent_shared_providers WHERE provider_name = $1),
          gone AS (
            DELETE FROM shared_providers WHERE provider_name = $1 AND (SELECT n FROM refs) = 0
            RETURNING provider_name
          )
     SELECT (SELECT n FROM refs) AS attachments, EXISTS (SELECT 1 FROM gone) AS deleted`,
    [providerName],
  );
  const row = result.rows[0];
  return { attachments: row?.attachments ?? 0, deleted: row?.deleted ?? false };
}

/** Every registry volume with its usage count, display-name order, capped
 *  at `limit` (#209 — `SHARED_REGISTRY_LIST_MAX` by default). */
export async function listSharedVolumesWithUsage(
  db: Queryable,
  limit: number = SHARED_REGISTRY_LIST_MAX,
): Promise<SharedVolumeWithUsage[]> {
  const result = await db.query<SharedVolumeRow & { attached_agents: number }>(
    `SELECT sv.*, (SELECT count(*)::int FROM agents a WHERE a.shared_volume_name = sv.pvc_name)
       AS attached_agents
     FROM shared_volumes sv ORDER BY sv.display_name LIMIT $1`,
    [limit],
  );
  return result.rows.map((row) => ({
    ...toSharedVolume(row),
    attachedAgents: row.attached_agents,
  }));
}

/** The create modal's read: the summary projection only (no createdBy/
 *  createdAt — any session sees it). Bounded at `limit` (#209 —
 *  `SHARED_REGISTRY_LIST_MAX` by default): this is the one any-session
 *  registry listing, so it must never return an unbounded set. */
export async function listSharedVolumesForUser(
  db: Queryable,
  limit: number = SHARED_REGISTRY_LIST_MAX,
): Promise<SharedVolumeSummary[]> {
  const result = await db.query<SharedVolumeRow>(
    'SELECT pvc_name, display_name, description FROM shared_volumes ORDER BY display_name LIMIT $1',
    [limit],
  );
  return result.rows.map((row) => ({
    pvcName: row.pvc_name,
    displayName: row.display_name,
    description: row.description,
  }));
}

export async function getSharedVolume(
  db: Queryable,
  pvcName: string,
): Promise<SharedVolume | undefined> {
  const result = await db.query<SharedVolumeRow>(
    'SELECT * FROM shared_volumes WHERE pvc_name = $1',
    [pvcName],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toSharedVolume(row);
}

export async function insertSharedVolume(
  db: Queryable,
  input: CreateSharedVolumeRowInput,
): Promise<SharedVolume> {
  let result: { rows: SharedVolumeRow[] };
  try {
    result = await db.query<SharedVolumeRow>(
      `INSERT INTO shared_volumes (pvc_name, display_name, description, created_by)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [input.pvcName, input.displayName, input.description, input.createdBy],
    );
  } catch (err) {
    if (
      isConstraintViolation(err, '23505', 'shared_volumes_pkey') ||
      isConstraintViolation(err, '23505', 'shared_volumes_display_name_unique')
    ) {
      throw new SharedRegistryConflictError();
    }
    throw err;
  }
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('insertSharedVolume: no row returned');
  }
  return toSharedVolume(row);
}

/** The DELETE guard: NO FK exists from `agents.shared_volume_name` (the
 *  column predates the registry), so the in-use check is D2's explicit
 *  EXISTS — one statement still decides "used" and "deleted" together.
 *  #92 r1 M6 — `existed` is the PRE-statement existence (a read-only CTE
 *  sees the snapshot before `gone` runs), so the route can answer 404 for
 *  a missing row BEFORE the in-use 409: a dangling agent reference (a
 *  create that raced the delete) must not mask a missing registry row. */
export interface DeleteSharedVolumeOutcome {
  existed: boolean;
  inUse: boolean;
  deleted: boolean;
}

export async function deleteSharedVolumeGuarded(
  db: TransactionalDb,
  pvcName: string,
): Promise<DeleteSharedVolumeOutcome> {
  // #92 r1 M6: the delete FIRST locks the registry row FOR UPDATE inside a
  // transaction. An in-flight shared-mode create holds FOR SHARE on the
  // same row until its insert commits (createAgentWithSharedVolume / the
  // capped create path), so this DELETE blocks until the create lands —
  // the guard then sees the new agents.shared_volume_name and answers
  // 409 instead of a false 204. Once the row lock is held, the same
  // one-statement refs+gone decision answers "in use" and "deleted"
  // together as before. A missing row commits the lock read and answers
  // existed:false — the route's 404 must not depend on the in-use bit
  // (a dangling agent reference must not mask a missing row).
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const locked = await client.query(
        'SELECT 1 FROM shared_volumes WHERE pvc_name = $1 FOR UPDATE',
        [pvcName],
      );
      if (locked.rowCount === 0) {
        await client.query('COMMIT');
        return { existed: false, inUse: false, deleted: false };
      }
      const result = await client.query<{
        existed: boolean;
        in_use: boolean;
        deleted: boolean;
      }>(
        `WITH refs AS (SELECT EXISTS (SELECT 1 FROM agents WHERE shared_volume_name = $1) AS in_use),
          gone AS (
            DELETE FROM shared_volumes WHERE pvc_name = $1 AND NOT (SELECT in_use FROM refs)
            RETURNING pvc_name
          )
        SELECT (SELECT in_use FROM refs) AS in_use,
          EXISTS (SELECT 1 FROM gone) AS deleted`,
        [pvcName],
      );
      await client.query('COMMIT');
      const row = result.rows[0];
      return {
        existed: true,
        inUse: row?.in_use ?? false,
        deleted: row?.deleted ?? false,
      };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroy = true;
      }
      throw err;
    }
  } finally {
    client.release(destroy ? true : undefined);
  }
}

/** One agent's attached shared providers, resolved detail (the chips),
 *  capped at `limit` (#209 — `SHARED_REGISTRY_LIST_MAX` by default; the
 *  replace-set bound `SHARED_PROVIDERS_MAX` already keeps a real set
 *  below it). */
export async function listAttachedSharedProviders(
  db: Queryable,
  agentId: string,
  limit: number = SHARED_REGISTRY_LIST_MAX,
): Promise<SharedProviderSummary[]> {
  const result = await db.query<SharedProviderRow>(
    `SELECT ${SUMMARY_COLUMNS}
     FROM agent_shared_providers asp JOIN shared_providers sp
       ON sp.provider_name = asp.provider_name
     WHERE asp.agent_id = $1 ORDER BY sp.provider_name LIMIT $2`,
    [agentId, limit],
  );
  return result.rows.map(toSummary);
}

/** Registered ∧ harness-compatible ∧ NOT already attached (resolved
 *  detail — an attach picker must not list attached rows), capped at
 *  `limit` (#209 — `SHARED_REGISTRY_LIST_MAX` by default). */
export async function listAvailableSharedProviders(
  db: Queryable,
  agentId: string,
  harness: Harness,
  limit: number = SHARED_REGISTRY_LIST_MAX,
): Promise<SharedProviderSummary[]> {
  const result = await db.query<SharedProviderRow>(
    `SELECT ${SUMMARY_COLUMNS}
     FROM shared_providers sp
     WHERE (sp.harness IS NULL OR sp.harness = $2)
       AND NOT EXISTS (SELECT 1 FROM agent_shared_providers asp
                       WHERE asp.agent_id = $1 AND asp.provider_name = sp.provider_name)
     ORDER BY sp.provider_name LIMIT $3`,
    [agentId, harness, limit],
  );
  return result.rows.map(toSummary);
}

/** #608 — update one provider's ACL row. Returns undefined when no row
 *  matches `providerName` (the caller maps to 404); otherwise the updated
 *  provider row. */
export async function updateSharedProviderAccessRule(
  db: Queryable,
  providerName: string,
  accessRule: SharedProviderAccessRule,
): Promise<SharedProvider | undefined> {
  const result = await db.query<SharedProviderRow>(
    `UPDATE shared_providers SET access_rule = $2::jsonb WHERE provider_name = $1 RETURNING *`,
    [providerName, JSON.stringify(accessRule)],
  );
  const row = result.rows[0];
  if (row === undefined) return undefined;
  // The RETURNING row's access_rule is now the written rule; keep binding_refs via a fresh read
  // so the returned SharedProvider is complete (binding_refs are not in RETURNING without a join).
  const full = await db.query<SharedProviderRow>(`${PROVIDER_SELECT} WHERE sp.provider_name = $1`, [
    providerName,
  ]);
  const withRefs = full.rows[0];
  return withRefs !== undefined
    ? toSharedProvider(withRefs)
    : toSharedProvider({ ...row, binding_refs: [] });
}

/** #92 D5 — the replace-set write in one transaction (the
 *  `createAgentWithinLimit` connect/BEGIN/ROLLBACK pattern): DELETE then
 *  INSERT, so the set is the PK pair set of `providerNames`. A 23503 on
 *  the RESTRICT FK (a provider deleted between validation and write)
 *  surfaces as `SharedProviderMissingError`. */
export async function replaceAgentSharedProviders(
  db: TransactionalDb,
  agentId: string,
  providerNames: readonly string[],
): Promise<void> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      await client.query('DELETE FROM agent_shared_providers WHERE agent_id = $1', [agentId]);
      if (providerNames.length > 0) {
        await client.query(
          `INSERT INTO agent_shared_providers (agent_id, provider_name)
           SELECT $1, x FROM unnest($2::text[]) AS t(x)`,
          [agentId, [...providerNames]],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      if (isConstraintViolation(err, '23503', 'agent_shared_providers_provider_fk')) {
        throw new SharedProviderMissingError();
      }
      throw err;
    }
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      destroy = true;
    }
    throw err;
  } finally {
    client.release(destroy ? true : undefined);
  }
}
