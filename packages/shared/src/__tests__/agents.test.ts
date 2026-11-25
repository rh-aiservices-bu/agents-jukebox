import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  AGENT_ID_PATTERN,
  AGENT_SANDBOX_NAME_PATTERN,
  AGENT_STATUSES,
  agentSandboxName,
  isFullGroupPath,
  PRINCIPAL_TYPES,
  SANDBOX_NAME_MAX_LENGTH,
  STORAGE_MODES,
} from '../agents.js';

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

describe('agentSandboxName (#80)', () => {
  it('derives a 19-char name matching AGENT_SANDBOX_NAME_PATTERN and the gateway DNS-1123 cap', () => {
    const id = randomUUID();
    const name = agentSandboxName(id);
    expect(name).toHaveLength(SANDBOX_NAME_MAX_LENGTH);
    expect(AGENT_SANDBOX_NAME_PATTERN.test(name)).toBe(true);
    expect(name).toBe(`agent-${id.replaceAll('-', '').slice(0, 13)}`);
  });

  it('is deterministic', () => {
    const id = randomUUID();
    expect(agentSandboxName(id)).toBe(agentSandboxName(id));
  });

  it('throws on a non-uuid', () => {
    expect(() => agentSandboxName('not-a-uuid')).toThrow();
  });

  it('throws on an empty string', () => {
    expect(() => agentSandboxName('')).toThrow();
  });

  it('throws on an uppercase uuid', () => {
    expect(() => agentSandboxName(randomUUID().toUpperCase())).toThrow();
  });
});

describe('isFullGroupPath (#196)', () => {
  it('accepts root and nested paths', () => {
    expect(isFullGroupPath('/devs')).toBe(true);
    expect(isFullGroupPath('/team/devs')).toBe(true);
  });

  it('rejects bare names, "/" and bad trailing/double slashes', () => {
    expect(isFullGroupPath('devs')).toBe(false);
    expect(isFullGroupPath('/')).toBe(false);
    expect(isFullGroupPath('/devs/')).toBe(false);
    expect(isFullGroupPath('/a//b')).toBe(false);
  });

  it('rejects surrounding whitespace and control characters', () => {
    expect(isFullGroupPath(' /devs')).toBe(false);
    expect(isFullGroupPath('/devs\n')).toBe(false);
    expect(isFullGroupPath('/a\u007fb')).toBe(false);
  });

  it('rejects an empty string', () => {
    expect(isFullGroupPath('')).toBe(false);
  });
});
