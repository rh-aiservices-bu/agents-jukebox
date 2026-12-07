// `quotas` SQL store (#94, 10.5; ADR-010 amendment 2026-11-04): migration
// `009-quotas.sql` owns the DDL and the CHECKs. The table is a singleton
// (id = 1) superseding the deploy-time `AGENT_MAX_PER_USER` env as the
// enforcement source; the env stays the seed/fallback, applied by
// `seedQuotasFromEnv` while `updated_by IS NULL` (never admin-edited). Query
// shape follows `agent-store.ts`: `Queryable` first arg, a `QuotasRow`
// interface mirroring the snake_case columns, `$n` parameters only, no ORM,
// no pool singleton. Holds three limits and the editing admin's subject —
// never a credential value (invariant 3).

import {
  DEFAULT_IDLE_STOP_MINUTES,
  DEFAULT_IDLE_STOP_TERMINAL_MINUTES,
  DEFAULT_MAX_KEEP_RUNNING_MINUTES,
} from '@agents-jukebox/shared';

import {
  DEFAULT_MAX_AGENTS_PER_USER,
  DEFAULT_MAX_KEPT_VOLUMES_PER_USER,
} from '../../agents/limits.js';
import type { Queryable } from '../connection.js';

// agents/limits.ts is a leaf module (no db/ or gateway/ import), so the
// db/stores → agents direction here cannot cycle; the constant is the single
// source of the default cap the migration's DEFAULT 5 pins.

interface QuotasRow {
  id: number;
  max_agents_per_user: number;
  max_running_agents_per_user: number;
  max_kept_volumes_per_user: number;
  idle_stop_minutes: number;
  idle_stop_terminal_minutes: number;
  max_keep_running_minutes: number;
  updated_by: string | null;
  updated_at: Date;
}

/** The singleton as the API reads it. `updatedAt: null` only for a missing
 *  row (the `getAgentConfig` empty-config read): the migration seeds the row,
 *  so production always sees a timestamp. */
export interface Quotas {
  maxAgentsPerUser: number; // 0 = no cap
  maxRunningAgentsPerUser: number; // 0 = no cap
  maxKeptVolumesPerUser: number; // 0 = no bound
  idleStopMinutes: number; // #374, 0 = disabled (chat)
  idleStopTerminalMinutes: number; // #374, 0 = disabled (terminal-only)
  maxKeepRunningMinutes: number; // #374, 0 = keep-running forbidden
  updatedBy: string | null; // null = never admin-edited (the env seed applies)
  updatedAt: string | null;
}

/** The admin write: only the present fields are assigned (COALESCE keeps the
 *  stored value otherwise); `updated_by`/`updated_at` always move. */
export interface UpdateQuotasInput {
  maxAgentsPerUser?: number;
  maxRunningAgentsPerUser?: number;
  maxKeptVolumesPerUser?: number;
  idleStopMinutes?: number;
  idleStopTerminalMinutes?: number;
  maxKeepRunningMinutes?: number;
}

/** No env counterpart for the running cap (spec 2026-11-03): it starts at 0
 *  (no cap) until an administrator sets it. */
export const DEFAULT_MAX_RUNNING_AGENTS_PER_USER = 0;

function toQuotas(row: QuotasRow): Quotas {
  return {
    maxAgentsPerUser: row.max_agents_per_user,
    maxRunningAgentsPerUser: row.max_running_agents_per_user,
    maxKeptVolumesPerUser: row.max_kept_volumes_per_user,
    idleStopMinutes: row.idle_stop_minutes,
    idleStopTerminalMinutes: row.idle_stop_terminal_minutes,
    maxKeepRunningMinutes: row.max_keep_running_minutes,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at.toISOString(),
  };
}

function defaults(): Quotas {
  return {
    maxAgentsPerUser: DEFAULT_MAX_AGENTS_PER_USER,
    maxRunningAgentsPerUser: DEFAULT_MAX_RUNNING_AGENTS_PER_USER,
    maxKeptVolumesPerUser: DEFAULT_MAX_KEPT_VOLUMES_PER_USER,
    idleStopMinutes: DEFAULT_IDLE_STOP_MINUTES,
    idleStopTerminalMinutes: DEFAULT_IDLE_STOP_TERMINAL_MINUTES,
    maxKeepRunningMinutes: DEFAULT_MAX_KEEP_RUNNING_MINUTES,
    updatedBy: null,
    updatedAt: null,
  };
}

/**
 * A missing row reads as the COMPILED DEFAULTS (the `getAgentConfig`
 * convention) rather than throwing. Fail-open audit (review r1): the
 * defaults are NOT "no cap" — `max_running_agents_per_user` falls back to
 * `DEFAULT_MAX_RUNNING_AGENTS_PER_USER` (0 = no cap is the documented
 * initial state of a fresh install, not a bypass: the migration seeds the
 * row, so a missing row means the table was hand-truncated, and the boot
 * seed re-creates it with the env value on the next start).
 */
export async function getQuotas(db: Queryable): Promise<Quotas> {
  const result = await db.query<QuotasRow>('SELECT * FROM quotas WHERE id = 1');
  const row = result.rows[0];
  if (row === undefined) {
    console.warn(
      'quotas read: no singleton row (table truncated?); serving the compiled defaults until the next boot seed',
    );
    return defaults();
  }
  return toQuotas(row);
}

/**
 * The admin write (PUT /api/admin/quotas). One statement: creates the row if
 * it is absent (defaults for the untouched column) and otherwise assigns only
 * the present fields, stamping `updated_by`/`updated_at`. The cast is
 * explicit because the same parameter feeds an INSERT value and a COALESCE.
 */
export async function updateQuotas(
  db: Queryable,
  input: UpdateQuotasInput,
  updatedBy: string,
): Promise<Quotas> {
  const result = await db.query<QuotasRow>(
    `INSERT INTO quotas
       (id, max_agents_per_user, max_running_agents_per_user, max_kept_volumes_per_user,
        idle_stop_minutes, idle_stop_terminal_minutes, max_keep_running_minutes, updated_by)
     VALUES (1, COALESCE($1::integer, $8::integer), COALESCE($2::integer, $9::integer),
                COALESCE($3::integer, $10::integer), COALESCE($4::integer, $11::integer),
                COALESCE($5::integer, $12::integer), COALESCE($6::integer, $13::integer), $7)
     ON CONFLICT (id) DO UPDATE
       SET max_agents_per_user = COALESCE($1::integer, quotas.max_agents_per_user),
           max_running_agents_per_user = COALESCE($2::integer, quotas.max_running_agents_per_user),
           max_kept_volumes_per_user = COALESCE($3::integer, quotas.max_kept_volumes_per_user),
           idle_stop_minutes = COALESCE($4::integer, quotas.idle_stop_minutes),
           idle_stop_terminal_minutes = COALESCE($5::integer, quotas.idle_stop_terminal_minutes),
           max_keep_running_minutes = COALESCE($6::integer, quotas.max_keep_running_minutes),
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
     RETURNING *`,
    [
      input.maxAgentsPerUser ?? null,
      input.maxRunningAgentsPerUser ?? null,
      input.maxKeptVolumesPerUser ?? null,
      input.idleStopMinutes ?? null,
      input.idleStopTerminalMinutes ?? null,
      input.maxKeepRunningMinutes ?? null,
      updatedBy,
      DEFAULT_MAX_AGENTS_PER_USER,
      DEFAULT_MAX_RUNNING_AGENTS_PER_USER,
      DEFAULT_MAX_KEPT_VOLUMES_PER_USER,
      DEFAULT_IDLE_STOP_MINUTES,
      DEFAULT_IDLE_STOP_TERMINAL_MINUTES,
      DEFAULT_MAX_KEEP_RUNNING_MINUTES,
    ],
  );
  const row = result.rows[0];
  if (row === undefined) {
    // Unreachable for an upsert with RETURNING; a defensive throw keeps the
    // type honest instead of returning a fabricated row.
    throw new Error('updateQuotas: the upsert returned no row');
  }
  return toQuotas(row);
}

/**
 * Boot seed (#94/#143 design): apply the env-derived per-user bounds while
 * the row has never been admin-edited (`updated_by IS NULL`) and only when a
 * value actually changes — so a restart with an unchanged env writes
 * nothing, an admin edit is never clobbered, and `updated_at` keeps
 * recording the last admin edit (not the last boot). Both env-backed columns
 * move together only under that sentinel; a missing row is created with the
 * env values (the migration seeds it; this covers a hand-cleaned table).
 */
export async function seedQuotasFromEnv(
  db: Queryable,
  limits: { maxAgentsPerUser: number; maxKeptVolumesPerUser: number },
): Promise<void> {
  await db.query(
    `INSERT INTO quotas (id, max_agents_per_user, max_kept_volumes_per_user)
     VALUES (1, $1, $2)
     ON CONFLICT (id) DO UPDATE
       SET max_agents_per_user = EXCLUDED.max_agents_per_user,
           max_kept_volumes_per_user = EXCLUDED.max_kept_volumes_per_user
     WHERE quotas.updated_by IS NULL
       AND (quotas.max_agents_per_user IS DISTINCT FROM EXCLUDED.max_agents_per_user
            OR quotas.max_kept_volumes_per_user IS DISTINCT FROM EXCLUDED.max_kept_volumes_per_user)`,
    [limits.maxAgentsPerUser, limits.maxKeptVolumesPerUser],
  );
}
