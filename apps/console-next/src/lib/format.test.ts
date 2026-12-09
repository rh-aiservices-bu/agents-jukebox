import { describe, expect, it } from 'vitest';
import {
  avatarIndex,
  formatClock,
  formatWhen,
  initials,
  minutesUntil,
  statusLabel,
} from './format';

describe('initials', () => {
  it('takes up to two word initials and handles empty names', () => {
    expect(initials('Data analysis')).toBe('DA');
    expect(initials('review')).toBe('R');
    expect(initials('  ')).toBe('?');
  });
});

describe('avatarIndex', () => {
  it('is deterministic and inside the palette', () => {
    expect(avatarIndex('agent-1', 6)).toBe(avatarIndex('agent-1', 6));
    for (const id of ['a', 'b', 'c', 'agent-1', 'xyz']) {
      const index = avatarIndex(id, 6);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(6);
    }
    expect(avatarIndex('a', 0)).toBe(0);
  });
});

describe('time helpers', () => {
  it('formats a local clock and rejects invalid values', () => {
    expect(formatClock(new Date(2026, 11, 8, 9, 5).toISOString())).toBe('09:05');
    expect(formatClock('nope')).toBe('');
    expect(formatClock(null)).toBe('');
  });

  it('counts whole minutes into the future', () => {
    const now = new Date(2026, 11, 8, 12, 0, 0);
    expect(minutesUntil(new Date(2026, 11, 8, 12, 30, 0).toISOString(), now)).toBe(30);
    expect(minutesUntil(new Date(2026, 11, 8, 11, 0, 0).toISOString(), now)).toBeNull();
    expect(minutesUntil(null, now)).toBeNull();
  });

  it('labels today by clock, yesterday and older by date', () => {
    const now = new Date(2026, 11, 8, 12, 0, 0);
    expect(formatWhen(new Date(2026, 11, 8, 9, 30).toISOString(), now)).toBe('09:30');
    expect(formatWhen(new Date(2026, 11, 7, 9, 30).toISOString(), now)).toBe('yesterday');
  });

  it('labels every agent status', () => {
    expect(statusLabel('running')).toBe('Running');
    expect(statusLabel('off')).toBe('Stopped');
    expect(statusLabel('error')).toBe('Error');
  });
});
