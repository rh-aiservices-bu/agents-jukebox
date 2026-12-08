// Usage metering SQL (#388, M28 item 28.3; migration `045-agent-usage.sql`
// owns the DDL). Counts only (invariant 9): every function below reads and
// writes token counts, turn counts, a UTC day, a model id and the
// attribution SNAPSHOT (agent id/key, owner sub, harness), never a prompt,
// an answer, a tool payload, a file path or a request body. Two feeds share
// one rollup: the session writer commits inside the event's transaction
// (`appendSessionEventTo`'s new-row branch), and the MaaS proxy's batches are
// idempotent on `batch_id` inside one transaction. Query shape follows
// `quotas-store.ts`: `Queryable` first arg, a row interface mirroring the
// snake_case columns, `$n` parameters only, no ORM.

import {
  type SessionUsageEvent,
  saturatingAdd,
  USAGE_MAX_COUNT,
  USAGE_MAX_TURNS,
  USAGE_MODEL_MAX_LENGTH,
  type UsageGroupBy,
  type UsageIngestCount,
  type UsageRow,
  type UsageSource,
} from '@agents-jukebox/shared';

import type { Queryable, TransactionalDb } from '../connection.js';

/** The one primary-feed writer's input; called ONLY from
 *  `appendSessionEventTo`'s new-row branch, inside that transaction. */
export type SessionUsageDraft = Pick<SessionUsageEvent, 'sessionId' | 'at' | 'payload'>;

interface UsageRowDb {
  day?: string | null;
  key: string;
  source: string;
  model?: string | null;
  input_tokens: string;
  output_tokens: string;
  total_tokens: string;
  /** `integer` on the own read, `sum(turns)::bigint` (a string) on admin. */
  turns: string | number;
}

/** A stored or summed count never fails the read: `Number(text)` then clamp
 *  to `USAGE_MAX_COUNT`; a non-finite text saturates too. A value above 2^53
 *  loses integer exactness in the conversion, but never the saturation
 *  property — anything at or above the maximum lands exactly on it. */
export function saturatingCount(value: string | number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.min(Math.max(0, parsed), USAGE_MAX_COUNT) : USAGE_MAX_COUNT;
}

function toRow(row: UsageRowDb): UsageRow {
  return {
    ...(row.day === null || row.day === undefined ? {} : { day: row.day }),
    key: row.key,
    source: row.source as UsageSource,
    ...(row.model === null || row.model === undefined ? {} : { model: row.model }),
    inputTokens: saturatingCount(row.input_tokens),
    outputTokens: saturatingCount(row.output_tokens),
    totalTokens: saturatingCount(row.total_tokens),
    turns: saturatingCount(row.turns),
  };
}

/** Every addition saturates, not just every individual count: both upserts
 *  clamp the STORED value with `LEAST(column + EXCLUDED.column, bound)`, so
 *  two contributions that are each in range can never push a row — or a
 *  later sum — outside the range every read converts exactly. `turns`
 *  saturates at the `integer` column's maximum; the token columns (`bigint`)
 *  at `USAGE_MAX_COUNT`. A hostile event can carry a finite value like 1e21;
 *  letting it through would fail the insert and roll back the event that
 *  carried it. Saturation keeps both operations total: no count can make them
 *  throw.
 *
 *  A wire count is the same never-fail choice: fractional or negative values
 *  are truncated/clamped (the shared validator accepts any finite number), an
 *  oversized one is clamped to `USAGE_MAX_COUNT`, a missing value is 0. */
function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(Math.max(0, Math.trunc(value)), USAGE_MAX_COUNT)
    : 0;
}

/** The primary feed: one upsert, attribution read from the JOIN (never from
 *  the draft). The caller's transaction is the atomicity boundary — a
 *  duplicate `host_event_id` rolls the whole append back before this runs. */
export async function recordSessionUsage(
  client: Queryable,
  draft: SessionUsageDraft,
): Promise<void> {
  const input = tokenCount(draft.payload.inputTokens);
  const output = tokenCount(draft.payload.outputTokens);
  const total =
    typeof draft.payload.totalTokens === 'number' && Number.isFinite(draft.payload.totalTokens)
      ? tokenCount(draft.payload.totalTokens)
      : saturatingAdd(input, output);
  // The model key is bounded exactly like the proxy feed (the shared
  // `USAGE_MODEL_MAX_LENGTH`, empty -> `unknown`): a model id is not content,
  // and an arbitrarily long one from a hostile harness must not widen the
  // rollup's unique key.
  const model =
    typeof draft.payload.model === 'string' && draft.payload.model.length > 0
      ? draft.payload.model.slice(0, USAGE_MODEL_MAX_LENGTH)
      : 'unknown';
  await client.query(
    `INSERT INTO agent_usage_daily
       (day, source, agent_key, agent_id, owner_sub, harness, model,
        input_tokens, output_tokens, total_tokens, turns)
     SELECT (COALESCE($2::timestamptz, now()) AT TIME ZONE 'UTC')::date,
            'session', s.agent_id::text, s.agent_id, a.owner_sub, a.harness, $3,
            $4, $5, $6, 1
       FROM sessions s JOIN agents a ON a.id = s.agent_id
      WHERE s.id = $1
     ON CONFLICT (day, source, agent_key, model) DO UPDATE
       SET input_tokens = LEAST(
             agent_usage_daily.input_tokens + EXCLUDED.input_tokens, ${USAGE_MAX_COUNT}),
           output_tokens = LEAST(
             agent_usage_daily.output_tokens + EXCLUDED.output_tokens, ${USAGE_MAX_COUNT}),
           total_tokens = LEAST(
             agent_usage_daily.total_tokens + EXCLUDED.total_tokens, ${USAGE_MAX_COUNT}),
           turns = LEAST(
             agent_usage_daily.turns::bigint + EXCLUDED.turns, ${USAGE_MAX_TURNS})::integer,
           updated_at = now()`,
    [draft.sessionId, draft.at, model, input, output, total],
  );
}

/** GET /api/usage — the caller's rows by (day, agent_key, model). The
 *  `owner_sub = $1` predicate alone excludes proxy rows (they carry NULL),
 *  so the caller never sees an unattributed aggregate. */
export async function listOwnUsage(
  db: Queryable,
  ownerSub: string,
  from: string,
  to: string,
): Promise<UsageRow[]> {
  const result = await db.query<UsageRowDb>(
    `SELECT day::text AS day, agent_key AS key, model, source,
            input_tokens::text AS input_tokens, output_tokens::text AS output_tokens,
            total_tokens::text AS total_tokens, turns
       FROM agent_usage_daily
      WHERE owner_sub = $1 AND day BETWEEN $2::date AND $3::date
      ORDER BY day DESC, agent_key, model`,
    [ownerSub, from, to],
  );
  return result.rows.map(toRow);
}

const ADMIN_USAGE_SQL: Record<UsageGroupBy, string> = {
  user: `SELECT owner_sub AS key, 'session' AS source,
                sum(input_tokens)::numeric AS input_tokens,
                sum(output_tokens)::numeric AS output_tokens,
                sum(total_tokens)::numeric AS total_tokens,
                sum(turns)::bigint AS turns
           FROM agent_usage_daily
          WHERE day BETWEEN $1::date AND $2::date AND owner_sub IS NOT NULL
          GROUP BY owner_sub
          ORDER BY key`,
  agent: `SELECT agent_key AS key, 'session' AS source,
                 sum(input_tokens)::numeric AS input_tokens,
                 sum(output_tokens)::numeric AS output_tokens,
                 sum(total_tokens)::numeric AS total_tokens,
                 sum(turns)::bigint AS turns
            FROM agent_usage_daily
           WHERE day BETWEEN $1::date AND $2::date AND owner_sub IS NOT NULL
           GROUP BY agent_key
           ORDER BY key`,
  harness: `SELECT harness AS key, 'session' AS source,
                   sum(input_tokens)::numeric AS input_tokens,
                   sum(output_tokens)::numeric AS output_tokens,
                   sum(total_tokens)::numeric AS total_tokens,
                   sum(turns)::bigint AS turns
              FROM agent_usage_daily
             WHERE day BETWEEN $1::date AND $2::date AND harness IS NOT NULL
             GROUP BY harness
             ORDER BY key`,
  model: `SELECT model AS key, source,
                 sum(input_tokens)::numeric AS input_tokens,
                 sum(output_tokens)::numeric AS output_tokens,
                 sum(total_tokens)::numeric AS total_tokens,
                 sum(turns)::bigint AS turns
            FROM agent_usage_daily
           WHERE day BETWEEN $1::date AND $2::date
           GROUP BY model, source
           ORDER BY key, source`,
  day: `SELECT day::text AS key, day::text AS day, source,
               sum(input_tokens)::numeric AS input_tokens,
               sum(output_tokens)::numeric AS output_tokens,
               sum(total_tokens)::numeric AS total_tokens,
               sum(turns)::bigint AS turns
          FROM agent_usage_daily
         WHERE day BETWEEN $1::date AND $2::date
         GROUP BY day, source
         ORDER BY day DESC, source`,
};

/** GET /api/admin/usage — one aggregation per groupBy. Proxy rows
 *  (unattributed) appear only where they are meaningful: the model and day
 *  groupings. */
export async function listAdminUsage(
  db: Queryable,
  groupBy: UsageGroupBy,
  from: string,
  to: string,
): Promise<UsageRow[]> {
  const result = await db.query<UsageRowDb>(ADMIN_USAGE_SQL[groupBy], [from, to]);
  return result.rows.map(toRow);
}

/** POST /internal/usage/maas — the batch id and every counter upsert commit
 *  in ONE transaction. A duplicate batch id rolls back and returns 0, so a
 *  lost HTTP response retried with the same id counts once. Old batch ids are
 *  pruned in the same transaction (the retry window is minutes, not days). */
export async function ingestUsageBatch(
  db: TransactionalDb,
  batchId: string,
  counts: readonly UsageIngestCount[],
): Promise<number> {
  const client = await db.connect();
  let destroy = false;
  try {
    await client.query('BEGIN');
    try {
      const inserted = await client.query<{ batch_id: string }>(
        `INSERT INTO usage_ingest_batches (batch_id) VALUES ($1)
         ON CONFLICT (batch_id) DO NOTHING
         RETURNING batch_id`,
        [batchId],
      );
      if (inserted.rowCount === 0) {
        await client.query('ROLLBACK');
        return 0;
      }
      for (const count of counts) {
        await client.query(
          `INSERT INTO agent_usage_daily
             (day, source, agent_key, model, input_tokens, output_tokens, total_tokens, turns)
           VALUES ($1::date, 'maas-proxy', '', $2, $3, $4, $5, $6)
           ON CONFLICT (day, source, agent_key, model) DO UPDATE
             SET input_tokens = LEAST(
                   agent_usage_daily.input_tokens + EXCLUDED.input_tokens, ${USAGE_MAX_COUNT}),
                 output_tokens = LEAST(
                   agent_usage_daily.output_tokens + EXCLUDED.output_tokens, ${USAGE_MAX_COUNT}),
                 total_tokens = LEAST(
                   agent_usage_daily.total_tokens + EXCLUDED.total_tokens, ${USAGE_MAX_COUNT}),
                 turns = LEAST(
                   agent_usage_daily.turns::bigint + EXCLUDED.turns, ${USAGE_MAX_TURNS})::integer,
                 updated_at = now()`,
          [
            count.day,
            count.model,
            count.inputTokens,
            count.outputTokens,
            count.totalTokens,
            count.turns,
          ],
        );
      }
      await client.query(
        "DELETE FROM usage_ingest_batches WHERE received_at < now() - interval '7 days'",
      );
      await client.query('COMMIT');
      return counts.length;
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
