import {
  AGENT_ID_PATTERN,
  type Agent,
  type AgentOfferingRelease,
  type AgentOfferingRuntime,
  type AgentShare,
  type Harness,
  type OfferingConnection,
  type OfferingOpenShellPolicy,
  type OfferingRecordedSource,
  type OfferingSkillRevision,
  offeringImageDigest,
  type PrincipalType,
  type StorageMode,
} from '@agents-jukebox/shared';
import type { Pool } from 'pg';
import type { Queryable, TransactionalDb } from '../connection.js';

interface AgentRow {
  id: string;
  name: string;
  description: string;
  owner_sub: string;
  harness: string;
  storage_mode: StorageMode;
  volume_name: string;
  shared_volume_name: string | null;
  generation: number;
  sandbox_name: string;
  // #366 — the recorded offering release; all seven are null together or set
  // together (migration 025's CHECK), so a partial row is a bug, never data.
  offering_id: string | null;
  offering_version: string | null;
  offering_source: OfferingRecordedSource | null;
  image_pin: string | null;
  runtime_resources: AgentOfferingRuntime | null;
  policy_baseline: OfferingOpenShellPolicy | null;
  skill_revisions: OfferingSkillRevision[] | null;
  // #380 — display labels recorded at provisioning; null together (a pre-037
  // offering row) or set together (the pair CHECK).
  offering_name: string | null;
  offering_role: string | null;
  // #367 — the offering's connection declarations (setup status) and the
  // provisioning state surfaces (pending ceiling-refused openings, the last
  // auto-start failure code).
  offering_connections: OfferingConnection[] | null;
  offering_pending_openings: string[] | null;
  offering_start_error: string | null;
  offering_attach_failure: { code: string; providers: string[] } | null;
  offering_allowed_hosts: string[] | null;
  offering_hosts_error: string | null;
  created_at: Date;
  updated_at: Date;
}

interface AgentShareRow {
  principal_type: PrincipalType;
  principal: string;
  granted_by: string;
  created_at: Date;
}

/** `getAgentWithShares`' `shares` JSON aggregate (#134): the AgentShare fields
 * under the snake_case column names the row mappers use. `created_at` is text
 * because the query formats it in SQL (see the to_char note there). */
interface AgentShareAggRow {
  principal_type: PrincipalType;
  principal: string;
  granted_by: string;
  created_at: string;
}

/** The agent row plus its aggregated shares (#134); `shares` is never null —
 * the query's COALESCE turns "no share rows" into `[]`. */
interface AgentWithSharesRow extends AgentRow {
  shares: AgentShareAggRow[];
}

// #366 (round 5) — `jsonb 'null'` is not SQL NULL, so a hand-edited JSON
// null/non-object can survive the column-presence half of migration 025's
// CHECK on an older row. The read must never throw an untyped 500 for it:
// constrained writes are refused by the DB, and a constraint-bypassed value is
// passed through as-is — the creation composer's validators
// (`validateOfferingRuntime`/`validateOfferingBaseline`) refuse it with the
// typed `offering_unsupported` (mapped to `agent_runtime_failed`), and the
// shared exposure helper is null-safe. The digest is derived best-effort for
// the same reason; a malformed pin is refused by the composer's image check.
function recordedImageDigest(image: string): string {
  try {
    return offeringImageDigest(image);
  } catch {
    return '';
  }
}

function toAgentOffering(row: AgentRow): AgentOfferingRelease | undefined {
  // A row without the recorded release (old-way agents, and the unit fakes
  // that predate migration 025) carries null — or, in a fake, the column is
  // absent entirely: both mean "no offering".
  if (row.offering_id === null || row.offering_id === undefined) {
    return undefined;
  }
  const image = row.image_pin ?? '';
  return {
    id: row.offering_id,
    version: row.offering_version ?? '',
    source: row.offering_source as OfferingRecordedSource,
    image,
    imageDigest: recordedImageDigest(image),
    skillRevisions: row.skill_revisions as OfferingSkillRevision[],
    runtime: row.runtime_resources as AgentOfferingRuntime,
    policyBaseline: row.policy_baseline as OfferingOpenShellPolicy,
    ...(row.offering_connections != null ? { connections: row.offering_connections } : {}),
    // #380 — a hand-edited half-row degrades per field; never throws.
    ...(row.offering_name != null ? { name: row.offering_name } : {}),
    ...(row.offering_role != null ? { role: row.offering_role } : {}),
  };
}

function toAgent(row: AgentRow): Agent {
  const offering = toAgentOffering(row);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    ownerSub: row.owner_sub,
    // Only createAgent writes this column and it takes a Harness.
    harness: row.harness as Harness,
    storageMode: row.storage_mode,
    volumeName: row.volume_name,
    sharedVolumeName: row.shared_volume_name,
    generation: row.generation,
    sandboxName: row.sandbox_name,
    ...(offering !== undefined ? { offering } : {}),
    ...(Array.isArray(row.offering_pending_openings) && row.offering_pending_openings.length > 0
      ? { offeringPendingOpenings: row.offering_pending_openings }
      : {}),
    ...(row.offering_start_error != null ? { offeringStartError: row.offering_start_error } : {}),
    ...(row.offering_attach_failure != null
      ? { offeringAttachFailure: row.offering_attach_failure }
      : {}),
    ...(Array.isArray(row.offering_allowed_hosts)
      ? { offeringAllowedHosts: row.offering_allowed_hosts }
      : {}),
    ...(row.offering_hosts_error != null ? { offeringHostsError: row.offering_hosts_error } : {}),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function makeAgentShare(
  principalType: PrincipalType,
  principal: string,
  grantedBy: string,
  createdAt: string,
): AgentShare {
  return { principalType, principal, grantedBy, createdAt };
}

function toAgentShare(row: AgentShareRow): AgentShare {
  return makeAgentShare(
    row.principal_type,
    row.principal,
    row.granted_by,
    row.created_at.toISOString(),
  );
}

export interface AgentPrincipal {
  sub: string;
  // Full Keycloak group paths from the session (`/team-a`) — never leaf
  // names, never normalized here (#196).
  groups: readonly string[];
}

export type AgentAccess = 'owner' | 'shared' | 'none';

export interface AgentWithShares {
  agent: Agent;
  shares: AgentShare[];
}

export interface CreateAgentInput {
  id: string; // caller-generated randomUUID()
  name: string;
  description: string;
  ownerSub: string;
  harness: Harness;
  storageMode: StorageMode;
  volumeName: string;
  sharedVolumeName: string | null;
  // #366 — the offering release this agent is created from (#367's route
  // passes it after resolution). Absent = an agent created the old way; the
  // INSERT then writes seven NULLs and every composed value stays as before.
  offering?: AgentOfferingRelease;
}

export interface AgentPatch {
  name?: string;
  description?: string;
}

export interface ShareGrant {
  principalType: PrincipalType;
  principal: string;
}

export class AgentNameTakenError extends Error {
  constructor(name: string) {
    super(`an agent named ${name} already exists for this owner`);
    this.name = 'AgentNameTakenError';
  }
}

export class AgentOwnerUnknownError extends Error {
  constructor() {
    super('agent owner has no users row');
    this.name = 'AgentOwnerUnknownError';
  }
}

// #139: thrown by createAgentWithinLimit when the caller already owns
// `limit` agents. Copies AgentNameTakenError's shape.
export class AgentLimitReachedError extends Error {
  constructor(readonly limit: number) {
    super(`caller already owns the maximum of ${limit} agents`);
    this.name = 'AgentLimitReachedError';
  }
}

export class AgentNotFoundError extends Error {
  constructor() {
    super('agent not found');
    this.name = 'AgentNotFoundError';
  }
}

// #80: thrown when the generated sandbox_name column collides (two ids
// sharing the first 13 hex digits) — caught before any PVC exists; the
// route regenerates the id and retries the insert once (D1).
export class AgentSandboxNameTakenError extends Error {
  constructor() {
    super('agent sandbox name already exists');
    this.name = 'AgentSandboxNameTakenError';
  }
}

// #92 r1 M6: thrown by the shared-volume create path when the registry row
// for `sharedVolumeName` vanished between the route's pre-check and the
// insert (a concurrent admin delete). The route maps it to the same 400
// `shared_volume_not_registered` as the pre-check — a dangling
// `agents.shared_volume_name` reference is exactly what the guard prevents.
export class SharedVolumeRegistryMissingError extends Error {
  constructor(readonly pvcName: string) {
    super(`shared volume ${pvcName} is not in the registry`);
    this.name = 'SharedVolumeRegistryMissingError';
  }
}

function isConstraintViolation(err: unknown, code: string, constraint: string): boolean {
  const e = err as { code?: unknown; constraint?: unknown };
  return e?.code === code && e?.constraint === constraint;
}

export async function createAgent(db: Queryable, input: CreateAgentInput): Promise<Agent> {
  const offering = input.offering;
  let result: { rows: AgentRow[] };
  try {
    result = await db.query<AgentRow>(
      `INSERT INTO agents (id, name, description, owner_sub, harness, storage_mode, volume_name, shared_volume_name,
                           offering_id, offering_version, offering_source, image_pin, runtime_resources,
                           policy_baseline, skill_revisions, offering_connections,
                           offering_name, offering_role)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       RETURNING *`,
      [
        input.id,
        input.name,
        input.description,
        input.ownerSub,
        input.harness,
        input.storageMode,
        input.volumeName,
        input.sharedVolumeName,
        offering?.id ?? null,
        offering?.version ?? null,
        offering === undefined ? null : JSON.stringify(offering.source),
        offering?.image ?? null,
        offering === undefined ? null : JSON.stringify(offering.runtime),
        offering === undefined ? null : JSON.stringify(offering.policyBaseline),
        offering === undefined ? null : JSON.stringify(offering.skillRevisions),
        offering?.connections === undefined ? null : JSON.stringify(offering.connections),
        offering?.name ?? null,
        offering?.role ?? null,
      ],
    );
  } catch (err) {
    if (isConstraintViolation(err, '23505', 'agents_owner_name_unique')) {
      throw new AgentNameTakenError(input.name);
    }
    if (isConstraintViolation(err, '23503', 'agents_owner_fk')) {
      throw new AgentOwnerUnknownError();
    }
    if (isConstraintViolation(err, '23505', 'agents_sandbox_name_unique')) {
      throw new AgentSandboxNameTakenError();
    }
    throw err;
  }
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('createAgent: no row returned');
  }
  return toAgent(row);
}

/** #367 — record the offering hosts the admin ceiling refused (never
 *  composed; the setup read names them) and the last auto-start failure
 *  code. Both are per-agent provisioning state, not policy. */
export async function setAgentOfferingPendingOpenings(
  db: Queryable,
  agentId: string,
  hosts: readonly string[],
): Promise<void> {
  await db.query(
    'UPDATE agents SET offering_pending_openings = $2, updated_at = now() WHERE id = $1',
    [agentId, hosts.length === 0 ? null : JSON.stringify(hosts)],
  );
}

export async function setAgentOfferingAttachFailure(
  db: Queryable,
  agentId: string,
  failure: { code: string; providers: string[] } | null,
): Promise<void> {
  await db.query(
    'UPDATE agents SET offering_attach_failure = $2, updated_at = now() WHERE id = $1',
    [agentId, failure === null ? null : JSON.stringify(failure)],
  );
}

export async function setAgentOfferingAllowedHosts(
  db: Queryable,
  agentId: string,
  hosts: readonly string[],
): Promise<void> {
  await db.query(
    'UPDATE agents SET offering_allowed_hosts = $2, updated_at = now() WHERE id = $1',
    [agentId, hosts.length === 0 ? null : JSON.stringify(hosts)],
  );
}

export async function setAgentOfferingHostsError(
  db: Queryable,
  agentId: string,
  error: string | null,
): Promise<void> {
  await db.query('UPDATE agents SET offering_hosts_error = $2, updated_at = now() WHERE id = $1', [
    agentId,
    error,
  ]);
}

/**
 * #368 r3 — clear the recorded auto-start failure ONLY when it is not a skill
 * delivery error. One conditional UPDATE: a typed skill failure written
 * concurrently with a successful start can never be cleared by that start;
 * only the channel's confirmation clears it.
 */
export async function clearAgentOfferingStartErrorUnlessSkillGated(
  db: Queryable,
  agentId: string,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE agents SET offering_start_error = NULL, updated_at = now()
      WHERE id = $1
        AND (offering_start_error IS NULL
             OR offering_start_error NOT IN ('skill_install_failed', 'skill_install_unsupported'))
      RETURNING id`,
    [agentId],
  );
  return result.rows.length > 0;
}

export async function setAgentOfferingStartError(
  db: Queryable,
  agentId: string,
  error: string | null,
): Promise<void> {
  await db.query('UPDATE agents SET offering_start_error = $2, updated_at = now() WHERE id = $1', [
    agentId,
    error,
  ]);
}

// #139 D6: one transaction per capped create. A row lock on the caller's
// `users` row serializes concurrent creates by the SAME user (count-then-
// insert under READ COMMITTED is otherwise racy); concurrent deletes only
// lower the count (safe direction). No Kubernetes I/O happens inside this
// transaction — the PVC is provisioned by the route after COMMIT — so the
// lock is held for milliseconds. `FOR NO KEY UPDATE` (not `FOR UPDATE`):
// two NO KEY UPDATE locks conflict (the serialization we need) without
// blocking other transactions' FK `KEY SHARE` checks on the same users row
// (e.g. a concurrent login upsert).
export async function createAgentWithinLimit(
  db: Pick<Pool, 'connect'>,
  input: CreateAgentInput,
  maxOwnedAgents: number,
): Promise<Agent> {
  if (maxOwnedAgents < 1) {
    throw new Error('createAgentWithinLimit: maxOwnedAgents must be >= 1');
  }
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const ownerResult = await client.query(
        'SELECT 1 FROM users WHERE sub = $1 FOR NO KEY UPDATE',
        [input.ownerSub],
      );
      if (ownerResult.rowCount === 0) {
        throw new AgentOwnerUnknownError();
      }
      const countResult = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM agents WHERE owner_sub = $1',
        [input.ownerSub],
      );
      const n = countResult.rows[0]?.n ?? 0;
      if (n >= maxOwnedAgents) {
        throw new AgentLimitReachedError(maxOwnedAgents);
      }
      // #92 r1 M6: the shared-volume row is locked FOR SHARE inside the
      // create transaction (the boundary review's fix (ii)): a concurrent
      // admin DELETE on the row must block until this transaction commits,
      // so an agent row can never reference a registry entry that a delete
      // erased between the route's pre-check and the insert. Shared locks
      // conflict with the guarded delete's row DELETE; private-mode creates
      // skip the read entirely.
      if (input.sharedVolumeName !== null) {
        const locked = await client.query(
          'SELECT 1 FROM shared_volumes WHERE pvc_name = $1 FOR SHARE',
          [input.sharedVolumeName],
        );
        if (locked.rowCount === 0) {
          throw new SharedVolumeRegistryMissingError(input.sharedVolumeName);
        }
      }
      const agent = await createAgent(client, input);
      await client.query('COMMIT');
      return agent;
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

// #92 r1 M6: the UNcapped create (admins, or cap === 0) still needs the
// shared-volume row locked for the insert's duration — the same guarantee
// createAgentWithinLimit's FOR SHARE read gives the capped path. A private-
// mode create never enters a transaction here (one INSERT, as before).
export async function createAgentWithSharedVolume(
  db: TransactionalDb,
  input: CreateAgentInput,
): Promise<Agent> {
  if (input.sharedVolumeName === null) {
    return createAgent(db, input);
  }
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const locked = await client.query(
        'SELECT 1 FROM shared_volumes WHERE pvc_name = $1 FOR SHARE',
        [input.sharedVolumeName],
      );
      if (locked.rowCount === 0) {
        throw new SharedVolumeRegistryMissingError(input.sharedVolumeName);
      }
      const agent = await createAgent(client, input);
      await client.query('COMMIT');
      return agent;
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

export async function getAgent(db: Queryable, id: string): Promise<Agent | undefined> {
  if (!AGENT_ID_PATTERN.test(id)) {
    return undefined;
  }
  const result = await db.query<AgentRow>('SELECT * FROM agents WHERE id = $1', [id]);
  const row = result.rows[0];
  return row === undefined ? undefined : toAgent(row);
}

export async function listAgentShares(db: Queryable, agentId: string): Promise<AgentShare[]> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    return [];
  }
  const result = await db.query<AgentShareRow>(
    `SELECT principal_type, principal, granted_by, created_at
     FROM agent_shares WHERE agent_id = $1 ORDER BY principal_type, principal`,
    [agentId],
  );
  return result.rows.map(toAgentShare);
}

// #134 — one statement for every well-formed id: the agent row plus its shares
// as an aggregated JSON column. A found agent no longer takes a second
// round-trip; an unknown id costs the same single statement and answers
// undefined from zero rows. A malformed id returns undefined before SQL:
// binding a non-UUID string to a `uuid` column would raise 22P02 instead of
// answering "not found". #78's rule (stranger, unknown and malformed ids are
// byte-identical on the wire) is unchanged; the removed round-trip is a
// latency reduction, not a timing guarantee.
export async function getAgentWithShares(
  db: Queryable,
  id: string,
): Promise<AgentWithShares | undefined> {
  if (!AGENT_ID_PATTERN.test(id)) {
    return undefined;
  }
  // `shares` reproduces listAgentShares byte-for-byte: the same ORDER BY, and
  // `created_at` formatted to the exact string Date#toISOString emits (UTC,
  // milliseconds truncated, 4-digit year), so both entry points hand the API
  // identical bytes. COALESCE makes "no share rows" an empty array, not NULL.
  const result = await db.query<AgentWithSharesRow>(
    `SELECT a.*,
            COALESCE(
              (SELECT json_agg(
                        json_build_object(
                          'principal_type', s.principal_type,
                          'principal', s.principal,
                          'granted_by', s.granted_by,
                          'created_at', to_char(
                            s.created_at AT TIME ZONE 'UTC',
                            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
                          )
                        )
                        ORDER BY s.principal_type, s.principal
                      )
               FROM agent_shares s
               WHERE s.agent_id = a.id),
              '[]'::json
            ) AS shares
     FROM agents a
     WHERE a.id = $1`,
    [id],
  );
  const row = result.rows[0];
  if (row === undefined) {
    return undefined;
  }
  return {
    agent: toAgent(row),
    shares: row.shares.map((share) =>
      makeAgentShare(share.principal_type, share.principal, share.granted_by, share.created_at),
    ),
  };
}

// #196 — a group share is an EXACT full-path match against the session's
// login-time `groups`: a share to `/team-a` matches only a claim entry
// `/team-a`. A nested path (`/team-x/team-a`) and a legacy leaf name
// (`team-a`) match nothing, so a delegated manager of `/team-x` cannot
// mint their way into a `/team-a` share. The SQL predicates below compare
// the same strings verbatim.
export function resolveAgentAccess(
  agent: Agent,
  shares: readonly AgentShare[],
  principal: AgentPrincipal,
): AgentAccess {
  if (agent.ownerSub === principal.sub) {
    return 'owner';
  }
  for (const share of shares) {
    if (share.principalType === 'user' && share.principal === principal.sub) {
      return 'shared';
    }
    if (share.principalType === 'group' && principal.groups.includes(share.principal)) {
      return 'shared';
    }
  }
  return 'none';
}

export async function listVisibleAgents(
  db: Queryable,
  principal: AgentPrincipal,
  limit?: number,
): Promise<Agent[]> {
  let text = `SELECT a.* FROM agents a
   WHERE a.owner_sub = $1
      OR EXISTS (
        SELECT 1 FROM agent_shares s
        WHERE s.agent_id = a.id
          AND ((s.principal_type = 'user' AND s.principal = $1)
            OR (s.principal_type = 'group' AND s.principal = ANY($2::text[])))
      )
   ORDER BY a.created_at, a.id`;
  const params: unknown[] = [principal.sub, [...principal.groups]];
  if (limit !== undefined) {
    text += ' LIMIT $3';
    params.push(limit);
  }
  const result = await db.query<AgentRow>(text, params);
  return result.rows.map(toAgent);
}

// Admin listing (#78): every agent, same order as listVisibleAgents.
export async function listAllAgents(db: Queryable, limit?: number): Promise<Agent[]> {
  let text = 'SELECT * FROM agents ORDER BY created_at, id';
  const params: unknown[] = [];
  if (limit !== undefined) {
    text += ' LIMIT $1';
    params.push(limit);
  }
  const result = await db.query<AgentRow>(text, params);
  return result.rows.map(toAgent);
}

// #183 — the paired untruncated counts for the list envelope's `total`
// (decision 2026-11-12: total = SELECT COUNT over the same visibility
// predicate; truncated = total > returned length).
export async function countVisibleAgents(
  db: Queryable,
  principal: AgentPrincipal,
): Promise<number> {
  const result = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM agents a
     WHERE a.owner_sub = $1
        OR EXISTS (
          SELECT 1 FROM agent_shares s
          WHERE s.agent_id = a.id
            AND ((s.principal_type = 'user' AND s.principal = $1)
              OR (s.principal_type = 'group' AND s.principal = ANY($2::text[])))
        )`,
    [principal.sub, [...principal.groups]],
  );
  return result.rows[0]?.n ?? 0;
}

export async function countAllAgents(db: Queryable): Promise<number> {
  const result = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM agents');
  return result.rows[0]?.n ?? 0;
}

// #195 — one owner's agents for the admin list filter (`?owner=<sub>`) and
// its paired count for the #183 envelope. The SAME predicate as each other;
// the WHERE text is character-identical to `listOwnedAgents` below (the
// quota read) — keep all three in lockstep.
export async function listAgentsByOwner(
  db: Queryable,
  ownerSub: string,
  limit?: number,
): Promise<Agent[]> {
  let text = 'SELECT * FROM agents WHERE owner_sub = $1 ORDER BY created_at, id';
  const params: unknown[] = [ownerSub];
  if (limit !== undefined) {
    text += ' LIMIT $2';
    params.push(limit);
  }
  const result = await db.query<AgentRow>(text, params);
  return result.rows.map(toAgent);
}

export async function countAgentsByOwner(db: Queryable, ownerSub: string): Promise<number> {
  const result = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM agents WHERE owner_sub = $1',
    [ownerSub],
  );
  return result.rows[0]?.n ?? 0;
}

// #94 — one owner's agents (the running-cap count and GET /api/quotas usage):
// ownership is the row's owner_sub, never a caller's visibility set, so a
// shared user's start consumes the OWNER's slots (ADR-010 #139 amendment rule).
export async function listOwnedAgents(db: Queryable, ownerSub: string): Promise<Agent[]> {
  const result = await db.query<AgentRow>(
    'SELECT * FROM agents WHERE owner_sub = $1 ORDER BY created_at, id',
    [ownerSub],
  );
  return result.rows.map(toAgent);
}

export async function updateAgent(
  db: Queryable,
  id: string,
  patch: AgentPatch,
  ownerSub: string,
): Promise<Agent | undefined> {
  if (!AGENT_ID_PATTERN.test(id)) {
    return undefined;
  }
  if (patch.name === undefined && patch.description === undefined) {
    // Nothing to change: skip the write so an empty patch does not bump
    // updated_at or touch a row it was never asked to modify. #133 — the
    // read is owner-scoped too, so a row whose owner changed after the
    // route's authorization read answers undefined (the existing 404).
    const current = await db.query<AgentRow>(
      'SELECT * FROM agents WHERE id = $1 AND owner_sub = $2',
      [id, ownerSub],
    );
    const row = current.rows[0];
    return row === undefined ? undefined : toAgent(row);
  }
  let result: { rows: AgentRow[] };
  try {
    result = await db.query<AgentRow>(
      `UPDATE agents
       SET name = COALESCE($2, name), description = COALESCE($3, description), updated_at = now()
       WHERE id = $1 AND owner_sub = $4
       RETURNING *`,
      [id, patch.name ?? null, patch.description ?? null, ownerSub],
    );
  } catch (err) {
    if (isConstraintViolation(err, '23505', 'agents_owner_name_unique')) {
      // Only a defined patch.name can collide with another of the owner's
      // agents (an unchanged name can't conflict with its own row).
      throw new AgentNameTakenError(patch.name ?? '');
    }
    throw err;
  }
  const row = result.rows[0];
  return row === undefined ? undefined : toAgent(row);
}

// #80 D6: recreate bumps the generation before the create call, so the
// new sandbox's requestId (agentRequestId) differs from the prior one.
export async function bumpAgentGeneration(db: Queryable, id: string): Promise<Agent | undefined> {
  if (!AGENT_ID_PATTERN.test(id)) {
    return undefined;
  }
  const result = await db.query<AgentRow>(
    `UPDATE agents SET generation = generation + 1, updated_at = now() WHERE id = $1 RETURNING *`,
    [id],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toAgent(row);
}

// #224 — the lifecycle-attempt stamp: a failed start/stop/recreate/delete must
// be visible on the row (the issue's row frozen at its create time). No data
// change; a malformed id returns undefined without a query, an unknown id after
// exactly one (the same contract as bumpAgentGeneration).
export async function stampAgentUpdatedAt(db: Queryable, id: string): Promise<Agent | undefined> {
  if (!AGENT_ID_PATTERN.test(id)) {
    return undefined;
  }
  const result = await db.query<AgentRow>(
    'UPDATE agents SET updated_at = now() WHERE id = $1 RETURNING *',
    [id],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toAgent(row);
}

export async function deleteAgent(db: Queryable, id: string, ownerSub: string): Promise<boolean> {
  if (!AGENT_ID_PATTERN.test(id)) {
    return false;
  }
  const result = await db.query('DELETE FROM agents WHERE id = $1 AND owner_sub = $2', [
    id,
    ownerSub,
  ]);
  return (result.rowCount ?? 0) > 0;
}

export async function replaceShares(
  db: Queryable,
  agentId: string,
  grants: readonly ShareGrant[],
  grantedBy: string,
  ownerSub: string,
): Promise<AgentShare[]> {
  if (!AGENT_ID_PATTERN.test(agentId)) {
    throw new Error('replaceShares: invalid agent id');
  }
  const principalTypes = grants.map((g) => g.principalType);
  const principals = grants.map((g) => g.principal);
  let result: { rows: { owned_count: number }[] };
  try {
    // #133 — `owned` gates BOTH data-modifying CTEs, so a row whose
    // owner_sub changed after the route's authorization read deletes and
    // inserts nothing (the trailing SELECT reports it; the store throws the
    // existing AgentNotFoundError). Unreferenced data-modifying CTEs still
    // execute to completion — the main SELECT only reports the count.
    result = await db.query<{ owned_count: number }>(
      `WITH owned AS (
         SELECT id FROM agents WHERE id = $1 AND owner_sub = $5
       ), wanted AS (
         SELECT DISTINCT u.principal_type, u.principal
         FROM unnest($2::text[], $3::text[]) AS u(principal_type, principal)
       ), removed AS (
         DELETE FROM agent_shares s
         WHERE s.agent_id = $1
           AND EXISTS (SELECT 1 FROM owned)
           AND NOT EXISTS (
             SELECT 1 FROM wanted w
             WHERE w.principal_type = s.principal_type AND w.principal = s.principal
           )
       ), added AS (
         INSERT INTO agent_shares (agent_id, principal_type, principal, granted_by)
         SELECT $1, w.principal_type, w.principal, $4 FROM wanted w
         WHERE EXISTS (SELECT 1 FROM owned)
         ON CONFLICT (agent_id, principal_type, principal) DO NOTHING
       )
       SELECT (SELECT count(*)::int FROM owned) AS owned_count`,
      [agentId, principalTypes, principals, grantedBy, ownerSub],
    );
  } catch (err) {
    // Kept as defense in depth: a concurrent agents-row delete can commit
    // after this statement's snapshot and surface as the share FK, which is
    // the same "not found" answer (never a 500).
    if (isConstraintViolation(err, '23503', 'agent_shares_agent_fk')) {
      throw new AgentNotFoundError();
    }
    throw err;
  }
  if ((result.rows[0]?.owned_count ?? 0) === 0) {
    throw new AgentNotFoundError();
  }
  return listAgentShares(db, agentId);
}
