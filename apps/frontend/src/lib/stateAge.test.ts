import { describe, expect, it } from 'vitest';
import { makePresence } from '../test/fixtures';
import { formatStateAge, isLongWorkingTurn, LONG_TURN_MINUTES } from './stateAge';

// Fixed epochs — the clock is injectable, so no timer mocking anywhere.
const NOW = Date.parse('2026-11-09T12:00:00.000Z');

describe('formatStateAge', () => {
  it.each([undefined, null, '', 'not-a-timestamp', '2026-13-45T00:00:00.000Z'])(
    'returns null for missing or invalid input (%s)',
    (stamp) => {
      expect(formatStateAge(stamp, NOW)).toBeNull();
    },
  );

  it('renders just now under a minute', () => {
    expect(formatStateAge('2026-11-09T11:59:30.000Z', NOW)).toBe('just now');
    expect(formatStateAge('2026-11-09T11:59:01.000Z', NOW)).toBe('just now');
  });

  it('renders floor minutes', () => {
    expect(formatStateAge('2026-11-09T11:59:00.000Z', NOW)).toBe('1m');
    expect(formatStateAge('2026-11-09T11:56:00.000Z', NOW)).toBe('4m');
    expect(formatStateAge('2026-11-09T11:54:01.000Z', NOW)).toBe('5m');
  });

  it('renders floor hours from the hour boundary on', () => {
    expect(formatStateAge('2026-11-09T11:00:00.000Z', NOW)).toBe('1h');
    expect(formatStateAge('2026-11-09T09:00:00.000Z', NOW)).toBe('3h');
    expect(formatStateAge('2026-11-07T12:00:00.000Z', NOW)).toBe('48h');
  });

  it('clamps a future stamp to just now (clock skew, never negative)', () => {
    expect(formatStateAge('2026-11-09T12:05:00.000Z', NOW)).toBe('just now');
  });

  it('defaults now to Date.now()', () => {
    const fresh = new Date(Date.now() - 30_000).toISOString();
    expect(formatStateAge(fresh)).toBe('just now');
  });
});

describe('isLongWorkingTurn', () => {
  it('is true at exactly the threshold (working, ≥ 5 min)', () => {
    const presence = makePresence({
      state: 'working',
      kind: undefined,
      msg: undefined,
      lastActivityAt: new Date(NOW - LONG_TURN_MINUTES * 60_000).toISOString(),
    });
    expect(isLongWorkingTurn(presence, NOW)).toBe(true);
  });

  it('is false just under the threshold', () => {
    const presence = makePresence({
      state: 'working',
      kind: undefined,
      msg: undefined,
      lastActivityAt: new Date(NOW - (LONG_TURN_MINUTES * 60_000 - 1_000)).toISOString(),
    });
    expect(isLongWorkingTurn(presence, NOW)).toBe(false);
  });

  it.each(['idle', 'done', 'blocked', 'error'] as const)(
    'is false for a long-lived %s state',
    (state) => {
      const presence = makePresence({
        state,
        kind: state === 'blocked' ? 'permission' : undefined,
        msg: undefined,
        lastActivityAt: new Date(NOW - 3_600_000).toISOString(),
      });
      expect(isLongWorkingTurn(presence, NOW)).toBe(false);
    },
  );

  it.each([
    ['null presence', null],
    [
      'invalid stamp',
      makePresence({
        state: 'working',
        kind: undefined,
        msg: undefined,
        lastActivityAt: 'garbage',
      }),
    ],
  ])('is false for %s', (_name, presence) => {
    expect(isLongWorkingTurn(presence, NOW)).toBe(false);
  });
});
