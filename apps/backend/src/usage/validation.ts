// Usage route validation (#388, M28 item 28.3): pure parsers for the two
// read routes' date range/groupBy and the internal ingest body, over the
// shared bounds (`packages/shared/src/usage.ts`). Every failure is a 400 with
// the unified `{ error: { code, message } }` shape (the `admin/validation.ts`
// convention); messages are constant sentences and never echo the input.
// Repeated query parameters (arrays) are a 400, never coerced.
import {
  isUsageGroupBy,
  USAGE_GROUP_BYS,
  USAGE_INGEST_MAX_COUNTS,
  USAGE_MAX_RANGE_DAYS,
  USAGE_MAX_TURNS,
  USAGE_MODEL_MAX_LENGTH,
  type UsageIngestCount,
  type UsageIngestRequest,
} from '@agents-jukebox/shared';

import { agentError } from '../agents/access.js';
import type { Validated } from '../agents/validation.js';

const DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
// The canonical lowercase UUID shape (crypto.randomUUID output).
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INGEST_KEYS = ['batchId', 'counts'] as const;
const COUNT_KEYS = ['day', 'model', 'inputTokens', 'outputTokens', 'totalTokens', 'turns'] as const;
const DAY_MS = 86_400_000;
const DATE_RANGE_MESSAGE = `from and to must be YYYY-MM-DD dates with from <= to and a span of at most ${USAGE_MAX_RANGE_DAYS} days`;
const GROUP_BY_MESSAGE = `groupBy must be one of ${USAGE_GROUP_BYS.join(', ')}`;
const INGEST_MESSAGE =
  'usage ingest body must be { batchId, counts } with ids and non-negative integer sizes only';

function ok<T>(value: T): Validated<T> {
  return { ok: true, value };
}

function fail<T>(code: string, message: string): Validated<T> {
  return { ok: false, body: agentError(code, message) };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(obj).every((key) => allowed.includes(key));
}

// PostgreSQL's `date` has no year zero: `'0000-01-01'::date` is out of range,
// so a year-zero day would turn the read into a 500 instead of a 400. With
// the strict four-digit pattern the domain's minimum is `0001-01-01`; the
// maximum (`9999-12-31`) needs no extra check, the pattern caps the year.
const MIN_DAY_MS = Date.parse('0001-01-01T00:00:00.000Z');

/** Strict `YYYY-MM-DD`, a real calendar date (`2026-02-30` normalizes to
 *  March, so the round-trip check refuses it) and inside PostgreSQL's `date`
 *  domain (year 0000 is refused). */
function isRealDay(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
    return false;
  }
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return (
    Number.isFinite(parsed) &&
    parsed >= MIN_DAY_MS &&
    new Date(parsed).toISOString().slice(0, 10) === value
  );
}

/** A wire count is non-negative and exactly representable, so the three
 *  token counters need no separate clamp (`USAGE_MAX_COUNT` IS
 *  `Number.MAX_SAFE_INTEGER`); a fractional/negative/unsafe value is a shape
 *  violation. */
function isSafeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** from/to required, strict YYYY-MM-DD, real calendar dates, from <= to,
 *  inclusive span <= USAGE_MAX_RANGE_DAYS. 400 invalid_date_range. */
export function parseUsageRange(query: unknown): Validated<{ from: string; to: string }> {
  if (!isPlainObject(query) || !isRealDay(query.from) || !isRealDay(query.to)) {
    return fail('invalid_date_range', DATE_RANGE_MESSAGE);
  }
  const { from, to } = query;
  if (
    from > to ||
    (Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / DAY_MS + 1 >
      USAGE_MAX_RANGE_DAYS
  ) {
    return fail('invalid_date_range', DATE_RANGE_MESSAGE);
  }
  return ok({ from, to });
}

/** groupBy absent -> 'day'; otherwise one of USAGE_GROUP_BYS.
 *  400 invalid_group_by. Dates first (same parseUsageRange). */
export function parseAdminUsageQuery(query: unknown): Validated<{
  from: string;
  to: string;
  groupBy: 'user' | 'agent' | 'harness' | 'model' | 'day';
}> {
  const range = parseUsageRange(query);
  if (!range.ok) {
    return range;
  }
  const raw = isPlainObject(query) ? query.groupBy : undefined;
  if (raw === undefined) {
    return ok({ ...range.value, groupBy: 'day' });
  }
  if (!isUsageGroupBy(raw)) {
    return fail('invalid_group_by', GROUP_BY_MESSAGE);
  }
  return ok({ ...range.value, groupBy: raw });
}

/** The ingest body: a plain object with exactly `batchId` and `counts`;
 *  UUID batchId; counts array 0..USAGE_INGEST_MAX_COUNTS; each entry a plain
 *  object with exactly day/model/inputTokens/outputTokens/totalTokens/turns;
 *  day a real YYYY-MM-DD; model 1..USAGE_MODEL_MAX_LENGTH chars; the four
 *  counters safe non-negative integers (bounded by Number.MAX_SAFE_INTEGER),
 *  `turns` additionally clamped to the PostgreSQL integer maximum
 *  (USAGE_MAX_TURNS). 400 invalid_usage_ingest_body. */
export function parseUsageIngestBody(body: unknown): Validated<UsageIngestRequest> {
  if (
    !isPlainObject(body) ||
    !hasOnlyKeys(body, INGEST_KEYS) ||
    typeof body.batchId !== 'string' ||
    !UUID_PATTERN.test(body.batchId) ||
    !Array.isArray(body.counts) ||
    body.counts.length > USAGE_INGEST_MAX_COUNTS
  ) {
    return fail('invalid_usage_ingest_body', INGEST_MESSAGE);
  }
  const counts: UsageIngestCount[] = [];
  for (const entry of body.counts) {
    if (!isPlainObject(entry) || !hasOnlyKeys(entry, COUNT_KEYS) || !isRealDay(entry.day)) {
      return fail('invalid_usage_ingest_body', INGEST_MESSAGE);
    }
    const { model, inputTokens, outputTokens, totalTokens, turns } = entry;
    if (
      typeof model !== 'string' ||
      model.length < 1 ||
      model.length > USAGE_MODEL_MAX_LENGTH ||
      !isSafeCount(inputTokens) ||
      !isSafeCount(outputTokens) ||
      !isSafeCount(totalTokens) ||
      !isSafeCount(turns)
    ) {
      return fail('invalid_usage_ingest_body', INGEST_MESSAGE);
    }
    counts.push({
      day: entry.day,
      model,
      inputTokens,
      outputTokens,
      totalTokens,
      turns: Math.min(turns, USAGE_MAX_TURNS),
    });
  }
  return ok({ batchId: body.batchId, counts });
}
