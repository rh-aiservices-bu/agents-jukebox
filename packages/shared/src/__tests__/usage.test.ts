// #388 — the shared usage module: the path builders the UI and the backend
// share, the exact group-by vocabulary and the UI's default range. Counts
// only; nothing here ever carries content (invariant 9).

import { describe, expect, it } from 'vitest';

import {
  adminUsagePath,
  defaultUsageRange,
  isUsageGroupBy,
  USAGE_GROUP_BYS,
  USAGE_INGEST_PATH,
  USAGE_MAX_RANGE_DAYS,
  USAGE_MODEL_MAX_LENGTH,
  usagePath,
} from '../usage.js';

describe('usage wire module (#388)', () => {
  it('builds the own path with both dates', () => {
    expect(usagePath({ from: '2026-03-01', to: '2026-03-07' })).toBe(
      '/api/usage?from=2026-03-01&to=2026-03-07',
    );
  });

  it('encodes the values', () => {
    expect(usagePath({ from: '2026-03-01 x', to: '2026-03-07&y=1' })).toBe(
      '/api/usage?from=2026-03-01%20x&to=2026-03-07%26y%3D1',
    );
  });

  it('appends groupBy only when given', () => {
    expect(adminUsagePath({ from: '2026-03-01', to: '2026-03-07' })).toBe(
      '/api/admin/usage?from=2026-03-01&to=2026-03-07',
    );
    expect(adminUsagePath({ from: '2026-03-01', to: '2026-03-07', groupBy: 'day' })).toBe(
      '/api/admin/usage?from=2026-03-01&to=2026-03-07&groupBy=day',
    );
  });

  it('accepts exactly the five group-by members', () => {
    for (const value of USAGE_GROUP_BYS) {
      expect(isUsageGroupBy(value)).toBe(true);
    }
    for (const value of ['colour', 'Day', '', 'user ', 1, null, undefined, ['day']]) {
      expect(isUsageGroupBy(value)).toBe(false);
    }
  });

  it('defaults to the last seven UTC days including today', () => {
    expect(defaultUsageRange(new Date('2026-03-08T23:30:00.000Z'))).toEqual({
      from: '2026-03-02',
      to: '2026-03-08',
    });
  });

  it('rolls the UTC day boundary, not a local one', () => {
    expect(defaultUsageRange(new Date('2026-03-09T00:00:00.000Z'))).toEqual({
      from: '2026-03-03',
      to: '2026-03-09',
    });
    expect(defaultUsageRange(new Date('2026-01-03T00:00:00.000Z'))).toEqual({
      from: '2025-12-28',
      to: '2026-01-03',
    });
  });

  it('pins the route, the range bound and the model bound', () => {
    expect(USAGE_INGEST_PATH).toBe('/internal/usage/maas');
    expect(USAGE_MAX_RANGE_DAYS).toBe(366);
    expect(USAGE_MODEL_MAX_LENGTH).toBe(200);
  });
});
