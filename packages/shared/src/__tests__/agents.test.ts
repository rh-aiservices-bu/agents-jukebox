import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { AGENT_ID_PATTERN, AGENT_STATUSES, PRINCIPAL_TYPES, STORAGE_MODES } from '../agents.js';

describe('AGENT_ID_PATTERN', () => {
  it('accepts a randomUUID() output', () => {
    expect(AGENT_ID_PATTERN.test(randomUUID())).toBe(true);
  });

  it('rejects an uppercase UUID', () => {
    expect(AGENT_ID_PATTERN.test(randomUUID().toUpperCase())).toBe(false);
  });

  it('rejects a UUID with no dashes', () => {
    expect(AGENT_ID_PATTERN.test(randomUUID().replace(/-/g, ''))).toBe(false);
  });

  it('rejects an agent-<uuid> sandbox name', () => {
    expect(AGENT_ID_PATTERN.test(`agent-${randomUUID()}`)).toBe(false);
  });

  it('rejects an empty string', () => {
    expect(AGENT_ID_PATTERN.test('')).toBe(false);
  });
});

describe('string list contracts', () => {
  it('STORAGE_MODES matches the agents_shared_volume_ck constraint', () => {
    expect(STORAGE_MODES).toEqual(['private', 'shared']);
  });

  it('PRINCIPAL_TYPES matches the agent_shares.principal_type CHECK', () => {
    expect(PRINCIPAL_TYPES).toEqual(['user', 'group']);
  });

  it('AGENT_STATUSES pins the 8.4 status contract', () => {
    expect(AGENT_STATUSES).toEqual(['off', 'starting', 'running', 'stopping', 'error']);
  });
});
