// Usage metering wire types (#388, M28 item 28.3): the counts a harness
// reports and the MaaS proxy carries, the rollup rows both read routes
// return, the proxy → console ingest contract and the path builders. Counts
// only (invariant 9): no prompt, answer, tool or file content ever appears
// in these shapes; the proxy and the console share them so the two feeds
// cannot drift. The SQL lives in `apps/backend/src/db/stores/usage-store.ts`
// (migration `045-agent-usage.sql`); the routes are documented in
// `docs/architecture/api.md` (#388).

export const USAGE_SOURCES = ['session', 'maas-proxy'] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];

export const USAGE_GROUP_BYS = ['user', 'agent', 'harness', 'model', 'day'] as const;
export type UsageGroupBy = (typeof USAGE_GROUP_BYS)[number];

/** Exact membership; an unknown string is refused, never coerced. */
export function isUsageGroupBy(value: unknown): value is UsageGroupBy {
  return typeof value === 'string' && (USAGE_GROUP_BYS as readonly string[]).includes(value);
}

/** Both dates inclusive; the backend and the UI use the same bound. */
export const USAGE_MAX_RANGE_DAYS = 366;
/** Model ids longer than this are truncated by the proxy (a model id is not content). */
export const USAGE_MODEL_MAX_LENGTH = 200;
/** The internal ingest route's fixed path (outside /api on purpose). */
export const USAGE_INGEST_PATH = '/internal/usage/maas';
/** One batch's bound; the proxy aggregates at most this many (day, model) keys. */
export const USAGE_INGEST_MAX_COUNTS = 256;
/** The largest exactly representable count — the ONE bound every feed writes,
 *  every stored accumulation saturates to (`LEAST(..., USAGE_MAX_COUNT)` in
 *  the rollup upserts) and every read converts to (a saturating conversion,
 *  never a throwing one). The rollup's token columns are `bigint`, but a
 *  durable row or a summed read outside this range cannot be represented
 *  exactly as a JavaScript number. */
export const USAGE_MAX_COUNT = Number.MAX_SAFE_INTEGER;
/** PostgreSQL `integer`'s maximum — the rollup's `turns` column. An
 *  accumulated `turns` saturates here at write, and the ingest parser clamps
 *  a wire value here, so the column bound is never exceeded. */
export const USAGE_MAX_TURNS = 2_147_483_647;

/** The one saturating addition for accumulated counts: any sum at or above
 *  the bound lands exactly on `USAGE_MAX_COUNT`, the largest exactly
 *  representable count. Both the store's write-side accumulation and the read
 *  routes' response `totals` use it, so no addition can produce a rounded
 *  value above the bound (a plain `+` of the two maxima yields 2^53 + 1,
 *  which a JavaScript number rounds). */
export function saturatingAdd(left: number, right: number): number {
  return Math.min(left + right, USAGE_MAX_COUNT);
}

/** One response's observed counts — the proxy's metering input and the
 *  responses-path translator's callback payload. */
export interface UsageCounts {
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/** One rollup row as both read routes return it.
 *  `day` is present for the own route and for admin groupBy=day.
 *  `key` is owner sub | agent id | harness | model | day (the grouping key).
 *  `model` is present ONLY on the own route's per-agent rows (the own route
 *  groups by day+agent+model; the row shape cannot carry a second grouping
 *  key, so this optional field is the smallest faithful extension). */
export interface UsageRow {
  day?: string;
  key: string;
  source: UsageSource;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  turns: number;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  turns: number;
}

/** Both read routes answer this. Own groupBy is always 'agent'. */
export interface UsageResponse {
  from: string; // YYYY-MM-DD, inclusive
  to: string; // YYYY-MM-DD, inclusive
  groupBy: UsageGroupBy;
  rows: UsageRow[];
  totals: UsageTotals;
}

/** The proxy → console ingest body: ids/sizes only, never text. */
export interface UsageIngestCount {
  day: string; // YYYY-MM-DD (UTC)
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  turns: number;
}

export interface UsageIngestRequest {
  batchId: string; // UUID; the retry-idempotency key
  counts: UsageIngestCount[];
}

export interface UsageIngestResponse {
  /** counts applied; 0 = the batch id was already delivered (idempotent success). */
  accepted: number;
}

export interface UsageRange {
  from: string;
  to: string;
}

function rangeQuery(range: UsageRange): string {
  return `from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`;
}

/** `/api/usage?from=…&to=…` (values encodeURIComponent'd). */
export function usagePath(range: UsageRange): string {
  return `/api/usage?${rangeQuery(range)}`;
}

/** `/api/admin/usage?from=…&to=…&groupBy=…` (groupBy appended only when given). */
export function adminUsagePath(query: UsageRange & { groupBy?: UsageGroupBy }): string {
  const base = `/api/admin/usage?${rangeQuery(query)}`;
  return query.groupBy === undefined
    ? base
    : `${base}&groupBy=${encodeURIComponent(query.groupBy)}`;
}

/** The UI's default: the last 7 UTC days including today. */
export function defaultUsageRange(now: Date = new Date()): UsageRange {
  const to = now.toISOString().slice(0, 10);
  const from = new Date(now.getTime() - 6 * 86_400_000).toISOString().slice(0, 10);
  return { from, to };
}
