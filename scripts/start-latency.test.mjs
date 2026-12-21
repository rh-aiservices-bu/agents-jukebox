import assert from 'node:assert/strict';
import { test } from 'node:test';

import { aggregate, formatTable, percentile } from './start-latency.mjs';

const line = (over = {}) => ({
  msg: 'agent start timing',
  agentId: 'a1',
  harness: 'ocbox',
  trigger: 'wake',
  outcome: 'channel',
  intentAt: '2026-12-09T20:00:00.000Z',
  intentToStartMs: 100,
  startToRunningMs: 2000,
  runningToChannelMs: 500,
  requestToRunningMs: 2100,
  requestToChannelMs: 2600,
  ...over,
});

test('nearest-rank percentiles', () => {
  assert.equal(percentile([], 50), undefined);
  assert.equal(percentile([7], 50), 7);
  assert.equal(percentile([1, 2, 3, 4, 5], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 5], 90), 5);
  assert.equal(percentile([5, 1, 3], 50), 3);
});

test('groups one start and keeps the best completion line', () => {
  const rows = aggregate([
    line({ requestToChannelMs: 2600 }),
    // A reconnect after the same start: same intentAt, larger delta.
    line({ requestToChannelMs: 9000, runningToChannelMs: 6900 }),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].n, 1);
  assert.equal(rows[0].p50, 2600);
});

test('a channel line wins over a running line of the same start', () => {
  const rows = aggregate([
    line({ outcome: 'running', requestToRunningMs: 2100 }),
    line({ outcome: 'channel', requestToChannelMs: 2600 }),
  ]);
  assert.equal(rows[0].p50, 2600);
});

test('a non-chat start falls back to requestToRunningMs', () => {
  const rows = aggregate([
    line({ outcome: 'running', requestToChannelMs: undefined, requestToRunningMs: 2100 }),
  ]);
  assert.equal(rows[0].p50, 2100);
});

test('separate agents are separate samples; harnesses group', () => {
  const rows = aggregate([
    line({ agentId: 'a1', requestToChannelMs: 1000 }),
    line({ agentId: 'a2', intentAt: '2026-12-09T21:00:00.000Z', requestToChannelMs: 3000 }),
    line({ agentId: 'a3', harness: 'hmbox', requestToChannelMs: 2000 }),
  ]);
  assert.deepEqual(
    rows.map((row) => [row.harness, row.n]),
    [
      ['hmbox', 1],
      ['ocbox', 2],
    ],
  );
  const ocbox = rows.find((row) => row.harness === 'ocbox');
  assert.equal(ocbox.p50, 1000);
  assert.equal(ocbox.p90, 3000);
});

test('non-timing and malformed entries are ignored', () => {
  const rows = aggregate([
    { msg: 'session channel open', agentId: 'a1' },
    line({ agentId: undefined, intentAt: undefined }),
    line({ requestToChannelMs: undefined, requestToRunningMs: undefined }),
  ]);
  assert.equal(rows.length, 0);
});

test('formatTable renders a header and one row per harness', () => {
  const text = formatTable(aggregate([line()]));
  const lines = text.split('\n');
  assert.match(lines[0], /^harness\tn\t/);
  assert.match(lines[1], /^ocbox\t1\t0\.10s\t2\.00s\t0\.50s\t2\.60s\t2\.60s$/);
});
