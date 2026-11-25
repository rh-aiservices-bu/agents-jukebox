import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_AGENTS_PER_USER,
  DEFAULT_MAX_KEPT_VOLUMES_PER_USER,
  loadAgentLimits,
} from '../agents/limits.js';

// #143 — the loader returns BOTH bounds; every case pins both so a
// forgotten field cannot hide behind the other's default.
const withKeptDefault = (maxAgentsPerUser: number) => ({
  maxAgentsPerUser,
  maxKeptVolumesPerUser: DEFAULT_MAX_KEPT_VOLUMES_PER_USER,
});

describe('loadAgentLimits (#139)', () => {
  it('unset -> default 5', () => {
    expect(loadAgentLimits({})).toEqual({
      maxAgentsPerUser: DEFAULT_MAX_AGENTS_PER_USER,
      maxKeptVolumesPerUser: DEFAULT_MAX_KEPT_VOLUMES_PER_USER,
    });
  });

  it("'' -> default 5", () => {
    expect(loadAgentLimits({ AGENT_MAX_PER_USER: '' })).toEqual(
      withKeptDefault(DEFAULT_MAX_AGENTS_PER_USER),
    );
  });

  it("'0' -> 0 (explicitly disabled)", () => {
    expect(loadAgentLimits({ AGENT_MAX_PER_USER: '0' })).toEqual(withKeptDefault(0));
  });

  it("'12' -> 12", () => {
    expect(loadAgentLimits({ AGENT_MAX_PER_USER: '12' })).toEqual(withKeptDefault(12));
  });

  it("'10000' -> 10000 (ceiling, accepted)", () => {
    expect(loadAgentLimits({ AGENT_MAX_PER_USER: '10000' })).toEqual(withKeptDefault(10_000));
  });

  it.each(['10001', '-1', '1.5', 'abc', ' 5', '05'])(
    '%s -> throws, message names AGENT_MAX_PER_USER',
    (raw) => {
      expect(() => loadAgentLimits({ AGENT_MAX_PER_USER: raw })).toThrow(/AGENT_MAX_PER_USER/);
    },
  );
});

describe('loadAgentLimits kept-volume bound (#143)', () => {
  it('unset and empty both -> the compiled default 5', () => {
    expect(loadAgentLimits({}).maxKeptVolumesPerUser).toBe(DEFAULT_MAX_KEPT_VOLUMES_PER_USER);
    expect(loadAgentLimits({ AGENT_MAX_KEPT_VOLUMES_PER_USER: '' }).maxKeptVolumesPerUser).toBe(
      DEFAULT_MAX_KEPT_VOLUMES_PER_USER,
    );
  });

  it.each([
    ['0', 0],
    ['12', 12],
    ['10000', 10_000],
  ])("'%s' -> %i", (raw, expected) => {
    expect(loadAgentLimits({ AGENT_MAX_KEPT_VOLUMES_PER_USER: raw }).maxKeptVolumesPerUser).toBe(
      expected,
    );
  });

  it.each(['10001', '-1', '1.5', 'abc', ' 5', '05'])(
    '%s -> throws, message names AGENT_MAX_KEPT_VOLUMES_PER_USER',
    (raw) => {
      expect(() => loadAgentLimits({ AGENT_MAX_KEPT_VOLUMES_PER_USER: raw })).toThrow(
        /AGENT_MAX_KEPT_VOLUMES_PER_USER/,
      );
    },
  );

  it('the two bounds are independent', () => {
    expect(
      loadAgentLimits({ AGENT_MAX_PER_USER: '3', AGENT_MAX_KEPT_VOLUMES_PER_USER: '7' }),
    ).toEqual({ maxAgentsPerUser: 3, maxKeptVolumesPerUser: 7 });
  });
});
