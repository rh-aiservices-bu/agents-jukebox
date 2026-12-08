// `harnesses` SQL store (#90, 10.1; ADR-010 amendment 2026-11-04):
// migration `008-harness-catalog.sql` owns the DDL and the CHECKs. The
// catalog is a curation layer over the compiled `DEFAULT_HARNESS_CATALOG`
// (`config.ts:45`): rows are seeded once at boot (`seedHarnessCatalog`,
// ON CONFLICT DO NOTHING) and edited through the admin routes. Query shape
// follows `agent-store.ts`: `Queryable` first arg, a `HarnessRow` interface
// mirroring the snake_case columns, `$n` parameters only, no ORM, no pool
// singleton. Never stores a credential value (invariant 3) — the profile
// template is validated at the admin write path.
import {
  HARNESS_NAMES,
  type Harness,
  type HarnessCatalogEntry,
  type HarnessInterface,
  type HarnessProfileTemplate,
  parseImagePin,
} from '@agents-jukebox/shared';

import type { HarnessCatalogDefault } from '../../config.js';
import type { Queryable } from '../connection.js';

interface HarnessRow {
  key: string;
  display_name: string | null;
  image: string;
  tag: string | null;
  digest: string | null;
  default_command: string[];
  cpu: string;
  memory: string;
  volume_size: string | null;
  enabled: boolean;
  profile_template: HarnessProfileTemplate | null;
  exposed_port: number | null;
  service_name: string | null;
  // #354 — the session-layer declaration (migration 022).
  interfaces: string[];
  session_command: string[];
  session_resume: boolean;
  // #381 — home-relative memory directory (migration 038); null = none.
  memory_dir: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date;
}

/** The insert shape after the API applied its defaults (the route parses the
 *  wire body into this; the column defaults cover the nullable metadata). */
export interface CreateHarnessRowInput {
  key: Harness;
  displayName: string | null;
  image: string;
  tag: string | null;
  digest: string | null;
  defaultCommand: string[];
  cpu: string;
  memory: string;
  volumeSize: string | null;
  enabled: boolean;
  profileTemplate: HarnessProfileTemplate | null;
  exposedPort: number | null;
  serviceName: string | null;
  // #354 — optional so existing literal inserts keep compiling; the admin
  // parser always supplies all three and `insertHarness` applies the SQL
  // defaults for an absent value.
  interfaces?: HarnessInterface[];
  sessionCommand?: string[];
  sessionResume?: boolean;
  // #381 — home-relative memory directory; absent/null = none.
  memoryDir?: string | null;
  // #194 — the creating administrator's Keycloak sub (the routes stamp it);
  // optional because `parseCreateHarnessBody` returns this type and the
  // parser must not invent provenance.
  updatedBy?: string | null;
}

/** A partial update: only the present fields are written; `updated_at`
 *  always moves. The route guarantees at least one field. */
export interface UpdateHarnessRowInput {
  displayName?: string | null;
  image?: string;
  tag?: string | null;
  digest?: string | null;
  defaultCommand?: string[];
  cpu?: string;
  memory?: string;
  volumeSize?: string | null;
  enabled?: boolean;
  profileTemplate?: HarnessProfileTemplate | null;
  exposedPort?: number | null;
  serviceName?: string | null;
  interfaces?: HarnessInterface[];
  sessionCommand?: string[];
  sessionResume?: boolean;
  memoryDir?: string | null;
  updatedBy?: string | null;
}

// Thrown by insertHarness on the `harnesses_pkey` unique (23505): the caller
// can resolve it by editing the existing row instead (409 `harness_exists`).
export class HarnessExistsError extends Error {
  constructor(key: string) {
    super(`a harness catalog row for ${key} already exists`);
    this.name = 'HarnessExistsError';
  }
}

/** camelCase update field → snake_case column (the only writable columns;
 *  `key`, `created_at` and `updated_at` are not patchable). */
const UPDATE_COLUMNS: Record<keyof UpdateHarnessRowInput, string> = {
  displayName: 'display_name',
  image: 'image',
  tag: 'tag',
  digest: 'digest',
  defaultCommand: 'default_command',
  cpu: 'cpu',
  memory: 'memory',
  volumeSize: 'volume_size',
  enabled: 'enabled',
  profileTemplate: 'profile_template',
  exposedPort: 'exposed_port',
  serviceName: 'service_name',
  interfaces: 'interfaces',
  sessionCommand: 'session_command',
  sessionResume: 'session_resume',
  memoryDir: 'memory_dir',
  updatedBy: 'updated_by',
};

function isConstraintViolation(err: unknown, code: string, constraint: string): boolean {
  const e = err as { code?: unknown; constraint?: unknown };
  return e?.code === code && e?.constraint === constraint;
}

function toHarnessCatalogEntry(row: HarnessRow): HarnessCatalogEntry {
  return {
    // Only the API/seed write this column and both take a Harness.
    key: row.key as Harness,
    displayName: row.display_name,
    image: row.image,
    tag: row.tag,
    digest: row.digest,
    defaultCommand: row.default_command,
    cpu: row.cpu,
    memory: row.memory,
    volumeSize: row.volume_size,
    enabled: row.enabled,
    profileTemplate: row.profile_template,
    exposedPort: row.exposed_port,
    serviceName: row.service_name,
    // The admin write path validates; a direct-SQL value only ever degrades
    // `chat` to false (`isChatCatalogDeclared`).
    interfaces: row.interfaces as HarnessInterface[],
    sessionCommand: row.session_command,
    sessionResume: row.session_resume,
    memoryDir: row.memory_dir,
    updatedBy: row.updated_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function listHarnesses(db: Queryable): Promise<HarnessCatalogEntry[]> {
  const result = await db.query<HarnessRow>('SELECT * FROM harnesses ORDER BY key');
  return result.rows.map(toHarnessCatalogEntry);
}

/** The create modal's read: enabled rows only, same order as `listHarnesses`. */
export async function listEnabledHarnesses(db: Queryable): Promise<HarnessCatalogEntry[]> {
  const result = await db.query<HarnessRow>('SELECT * FROM harnesses WHERE enabled ORDER BY key');
  return result.rows.map(toHarnessCatalogEntry);
}

export async function getHarness(
  db: Queryable,
  key: Harness,
): Promise<HarnessCatalogEntry | undefined> {
  const result = await db.query<HarnessRow>('SELECT * FROM harnesses WHERE key = $1', [key]);
  const row = result.rows[0];
  return row === undefined ? undefined : toHarnessCatalogEntry(row);
}

export async function insertHarness(
  db: Queryable,
  input: CreateHarnessRowInput,
): Promise<HarnessCatalogEntry> {
  let result: { rows: HarnessRow[] };
  try {
    result = await db.query<HarnessRow>(
      `INSERT INTO harnesses (key, display_name, image, tag, digest, default_command, cpu, memory,
         volume_size, enabled, profile_template, exposed_port, service_name, updated_by,
         interfaces, session_command, session_resume, memory_dir)
       VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9, $10, $11, $12, $13, $14,
         $15::text[], $16::text[], $17, $18)
       RETURNING *`,
      [
        input.key,
        input.displayName,
        input.image,
        input.tag,
        input.digest,
        input.defaultCommand,
        input.cpu,
        input.memory,
        input.volumeSize,
        input.enabled,
        input.profileTemplate,
        input.exposedPort,
        input.serviceName,
        input.updatedBy ?? null,
        input.interfaces ?? ['terminal'],
        input.sessionCommand ?? [],
        input.sessionResume ?? false,
        input.memoryDir ?? null,
      ],
    );
  } catch (err) {
    if (isConstraintViolation(err, '23505', 'harnesses_pkey')) {
      throw new HarnessExistsError(input.key);
    }
    throw err;
  }
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('insertHarness: no row returned');
  }
  return toHarnessCatalogEntry(row);
}

export async function updateHarness(
  db: Queryable,
  key: Harness,
  patch: UpdateHarnessRowInput,
): Promise<HarnessCatalogEntry | undefined> {
  const entries = Object.entries(patch).filter(([field, value]) => {
    // A defined field is written even when its value is null (clearing a
    // nullable metadata column); an absent field is left untouched.
    return field in UPDATE_COLUMNS && value !== undefined;
  }) as Array<[keyof UpdateHarnessRowInput, unknown]>;
  if (entries.length === 0) {
    // Nothing to change: skip the write so an empty patch does not bump
    // updated_at (the agent-store `updateAgent` rule).
    return getHarness(db, key);
  }
  const values: unknown[] = [key];
  const assignments = entries.map(([field, value]) => {
    values.push(value);
    return `${UPDATE_COLUMNS[field]} = $${values.length}`;
  });
  const result = await db.query<HarnessRow>(
    `UPDATE harnesses SET ${assignments.join(', ')}, updated_at = now()
     WHERE key = $1
     RETURNING *`,
    values,
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toHarnessCatalogEntry(row);
}

export async function deleteHarness(db: Queryable, key: Harness): Promise<boolean> {
  const result = await db.query<{ key: string }>(
    'DELETE FROM harnesses WHERE key = $1 RETURNING key',
    [key],
  );
  return result.rows.length > 0;
}

/** The DELETE guard in ONE statement: the reference count and the delete are
 *  decided together, so no agent can slip between a count and a delete (the
 *  route maps `agents > 0` to 409 before `deleted` to 404). */
export interface DeleteHarnessOutcome {
  agents: number;
  deleted: boolean;
}

export async function deleteHarnessGuarded(
  db: Queryable,
  key: Harness,
): Promise<DeleteHarnessOutcome> {
  const result = await db.query<{ agents: number; deleted: boolean }>(
    `WITH refs AS (SELECT count(*)::int AS n FROM agents WHERE harness = $1),
          gone AS (
            DELETE FROM harnesses WHERE key = $1 AND (SELECT n FROM refs) = 0 RETURNING key
          )
     SELECT (SELECT n FROM refs) AS agents, EXISTS (SELECT 1 FROM gone) AS deleted`,
    [key],
  );
  const row = result.rows[0];
  return { agents: row?.agents ?? 0, deleted: row?.deleted ?? false };
}

/** The DELETE guard: agents reference a harness by its key (`agents.harness`),
 *  so a referenced row is disabled, never hard-deleted. */
export async function countAgentsForHarness(db: Queryable, key: Harness): Promise<number> {
  const result = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM agents WHERE harness = $1',
    [key],
  );
  return result.rows[0]?.n ?? 0;
}

/**
 * Boot seed (#90 design): the SQL file cannot read the TS constant, and
 * literals would duplicate the invariant-5 digest pins. One INSERT per
 * `HARNESS_NAMES` entry with ON CONFLICT DO NOTHING — never clobbers an
 * admin edit, safe under two replicas booting concurrently. Observationally
 * identical to "seed on first migration": the rows exist before the API
 * serves. `tag`/`digest` are parsed from the pin. A compiled pin bump in a
 * new release is INERT for rows that already exist (never clobber an admin
 * edit): an operator applies it with a PUT, or deletes the row and restarts
 * to re-seed the compiled values (api.md § PUT, ADR-010 amendment).
 */
export async function seedHarnessCatalog(
  db: Queryable,
  catalog: Record<Harness, HarnessCatalogDefault>,
  opts?: { log?: (line: string) => void },
): Promise<void> {
  for (const key of HARNESS_NAMES) {
    const entry = catalog[key];
    const pin = parseImagePin(entry.image);
    await db.query(
      `INSERT INTO harnesses (key, image, tag, digest, cpu, memory,
         interfaces, session_command, session_resume, memory_dir)
       VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::text[], $9, $10)
       ON CONFLICT (key) DO NOTHING`,
      [
        key,
        entry.image,
        pin?.tag ?? null,
        pin?.digest ?? null,
        entry.cpu,
        entry.memory,
        entry.interfaces,
        entry.sessionCommand,
        entry.sessionResume,
        entry.memoryDir,
      ],
    );
  }
  // The seed is insert-only (spec § Design): a compiled pin/resource bump in
  // a new release never reaches an existing row. Say so once per divergent
  // key at boot — an operator applies the new values with a catalog PUT
  // (api.md § PUT, ADR-010 amendment). Harness-safe fields only: the key and
  // WHICH fields differ, never the values.
  const stored = await db.query<{ key: string; image: string; cpu: string; memory: string }>(
    'SELECT key, image, cpu, memory FROM harnesses',
  );
  for (const row of stored.rows) {
    const entry = catalog[row.key as Harness];
    if (entry === undefined) {
      continue;
    }
    const differing: string[] = [];
    if (row.image !== entry.image) {
      differing.push('image');
    }
    if (row.cpu !== entry.cpu) {
      differing.push('cpu');
    }
    if (row.memory !== entry.memory) {
      differing.push('memory');
    }
    if (differing.length > 0) {
      opts?.log?.(
        `harness catalog: ${row.key} differs from the compiled default (${differing.join(', ')}); edit the row to apply it`,
      );
    }
  }
}
