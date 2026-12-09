#!/usr/bin/env node
/**
 * #585 — start-latency aggregator. Reads console log lines (one JSON object
 * per line, pino), keeps `msg === 'agent start timing'`, groups the lines of
 * one start by `(agentId, intentAt)` and prints p50/p90 per harness.
 *
 * Usage:
 *   kubectl -n aj-dev logs deploy/agents-jukebox-console --since=2h \
 *     | node scripts/start-latency.mjs
 *   node scripts/start-latency.mjs --input logs/console.log
 *
 * A start emits exactly one terminal line per completion (`channel` for a
 * chat sandbox, `running` for a terminal-only one, `failed`/`unavailable` at
 * a bound); a reconnecting chat sandbox may emit extra `channel` lines with
 * the SAME `intentAt` — the FIRST one per group is kept. Percentiles are
 * nearest-rank on the sorted sample (p90 of 5 = the 5th value).
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The completion an aggregator prefers when one start has several lines. */
const OUTCOME_RANK = { channel: 0, running: 1, failed: 2, unavailable: 3 };

/**
 * @param {Record<string, unknown>[]} entries parsed log objects
 * @param {'auto'|'channel'|'running'} phase
 * @returns {{harness: string, n: number, median: Record<string, number|undefined>, p50: number|undefined, p90: number|undefined}[]}
 */
export function aggregate(entries, phase = 'auto') {
  /** @type {Map<string, Record<string, unknown>>} */
  const groups = new Map();
  for (const entry of entries) {
    if (entry.msg !== 'agent start timing') continue;
    if (typeof entry.agentId !== 'string' || typeof entry.intentAt !== 'string') continue;
    const key = `${entry.agentId}|${entry.intentAt}`;
    const prior = groups.get(key);
    const rank = OUTCOME_RANK[entry.outcome] ?? 9;
    const priorRank = prior === undefined ? 99 : (OUTCOME_RANK[prior.outcome] ?? 9);
    if (prior === undefined || rank < priorRank) {
      groups.set(key, entry);
    }
  }
  /** @type {Map<string, {values: number[], phases: Map<string, number[]>}>} */
  const byHarness = new Map();
  const PHASE_KEYS = ['intentToStartMs', 'startToRunningMs', 'runningToChannelMs'];
  for (const entry of groups.values()) {
    const harness = typeof entry.harness === 'string' ? entry.harness : 'unknown';
    const sample =
      phase === 'channel'
        ? entry.requestToChannelMs
        : phase === 'running'
          ? entry.requestToRunningMs
          : (entry.requestToChannelMs ?? entry.requestToRunningMs);
    if (typeof sample !== 'number') continue;
    let bucket = byHarness.get(harness);
    if (bucket === undefined) {
      bucket = {
        values: [],
        phases: new Map(PHASE_KEYS.map((key) => [key, []])),
      };
      byHarness.set(harness, bucket);
    }
    bucket.values.push(sample);
    for (const key of PHASE_KEYS) {
      const value = entry[key];
      if (typeof value === 'number') bucket.phases.get(key).push(value);
    }
  }
  const out = [];
  for (const [harness, bucket] of [...byHarness.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    out.push({
      harness,
      n: bucket.values.length,
      median: Object.fromEntries(
        [...bucket.phases.entries()].map(([key, values]) => [key, percentile(values, 50)]),
      ),
      p50: percentile(bucket.values, 50),
      p90: percentile(bucket.values, 90),
    });
  }
  return out;
}

/** Nearest-rank percentile of a sample (0 = empty). */
export function percentile(values, pct) {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((pct / 100) * sorted.length)));
  return sorted[rank - 1];
}

const seconds = (ms) => (typeof ms === 'number' ? `${(ms / 1000).toFixed(2)}s` : '—');

/** Renders the aggregate table as plain text. */
export function formatTable(rows) {
  const header = [
    'harness',
    'n',
    'intent→start',
    'start→running',
    'running→channel',
    'p50 request→done',
    'p90 request→done',
  ];
  const lines = [header.join('\t')];
  for (const row of rows) {
    lines.push(
      [
        row.harness,
        String(row.n),
        seconds(row.median.intentToStartMs),
        seconds(row.median.startToRunningMs),
        seconds(row.median.runningToChannelMs),
        seconds(row.p50),
        seconds(row.p90),
      ].join('\t'),
    );
  }
  return lines.join('\n');
}

function main(argv) {
  const inputAt = argv.indexOf('--input');
  const phaseAt = argv.indexOf('--phase');
  const phase = phaseAt === -1 ? 'auto' : argv[phaseAt + 1];
  if (!['auto', 'channel', 'running'].includes(phase)) {
    console.error('usage: start-latency.mjs [--input <file>] [--phase auto|channel|running]');
    return 2;
  }
  const inputPath = inputAt === -1 ? undefined : argv[inputAt + 1];
  if (inputAt !== -1 && (inputPath === undefined || inputPath.startsWith('--'))) {
    console.error('usage: start-latency.mjs [--input <file>] [--phase auto|channel|running]');
    return 2;
  }
  const raw = inputPath === undefined ? readFileSync(0, 'utf8') : readFileSync(inputPath, 'utf8');
  const entries = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed !== null && typeof parsed === 'object') entries.push(parsed);
    } catch {
      // A non-JSON line (a kubectl prefix, a stack trace) is skipped.
    }
  }
  const rows = aggregate(entries, phase);
  if (rows.length === 0) {
    console.error('no "agent start timing" lines found');
    return 0;
  }
  console.log(formatTable(rows));
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
