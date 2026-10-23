import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_AGENTS_PER_USER, loadAgentLimits } from '../agents/limits.js';

describe('loadAgentLimits (#139)', () => {
  it('unset -> default 5', () => {
    expect(loadAgentLimits({})).toEqual({ maxAgentsPerUser: DEFAULT_MAX_AGENTS_PER_USER });
  });

  it("'' -> default 5", () => {
    expect(loadAgentLimits({ AGENT_MAX_PER_USER: '' })).toEqual({
      maxAgentsPerUser: DEFAULT_MAX_AGENTS_PER_USER,
    });
  });

  it("'0' -> 0 (explicitly disabled)", () => {
    expect(loadAgentLimits({ AGENT_MAX_PER_USER: '0' })).toEqual({ maxAgentsPerUser: 0 });
  });

  it("'12' -> 12", () => {
    expect(loadAgentLimits({ AGENT_MAX_PER_USER: '12' })).toEqual({ maxAgentsPerUser: 12 });
  });

  it("'10000' -> 10000 (ceiling, accepted)", () => {
    expect(loadAgentLimits({ AGENT_MAX_PER_USER: '10000' })).toEqual({ maxAgentsPerUser: 10000 });
  });

  it.each(['10001', '-1', '1.5', 'abc', ' 5', '05'])(
    '%s -> throws, message names AGENT_MAX_PER_USER',
    (raw) => {
      expect(() => loadAgentLimits({ AGENT_MAX_PER_USER: raw })).toThrow(/AGENT_MAX_PER_USER/);
    },
  );
});
