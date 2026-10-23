import type { Agent, AgentShare } from '@agents-jukebox/shared';
import { agentSandboxName } from '@agents-jukebox/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentNameTakenError,
  AgentNotFoundError,
  AgentOwnerUnknownError,
  type AgentPrincipal,
  createAgent,
  deleteAgent,
  getAgent,
  listAgentShares,
  listAllAgents,
  replaceShares,
  resolveAgentAccess,
  updateAgent,
} from '../db/stores/agent-store.js';

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const id = overrides.id ?? 'a0000000-0000-4000-8000-000000000001';
  return {
    id,
    name: 'my-agent',
    description: '',
    ownerSub: 'alice',
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: 'agent-a0000000-0000-4000-8000-000000000001',
    sharedVolumeName: null,
    generation: 1,
    sandboxName: agentSandboxName(id),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeShare(overrides: Partial<AgentShare> = {}): AgentShare {
  return {
    principalType: 'user',
    principal: 'bob',
    grantedBy: 'alice',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('resolveAgentAccess', () => {
  it('returns owner for the owning sub', () => {
    const agent = makeAgent({ ownerSub: 'alice' });
    const principal: AgentPrincipal = { sub: 'alice', groups: [] };
    expect(resolveAgentAccess(agent, [], principal)).toBe('owner');
  });

  it('returns shared for a matching user share', () => {
    const agent = makeAgent({ ownerSub: 'alice' });
    const shares = [makeShare({ principalType: 'user', principal: 'bob' })];
    const principal: AgentPrincipal = { sub: 'bob', groups: [] };
    expect(resolveAgentAccess(agent, shares, principal)).toBe('shared');
  });

  it('returns shared for a matching group share', () => {
    const agent = makeAgent({ ownerSub: 'alice' });
    const shares = [makeShare({ principalType: 'group', principal: 'team-a' })];
    const principal: AgentPrincipal = { sub: 'carol', groups: ['team-a'] };
    expect(resolveAgentAccess(agent, shares, principal)).toBe('shared');
  });

  it('returns none for a stranger', () => {
    const agent = makeAgent({ ownerSub: 'alice' });
    const shares = [makeShare({ principalType: 'user', principal: 'bob' })];
    const principal: AgentPrincipal = { sub: 'dave', groups: ['team-b'] };
    expect(resolveAgentAccess(agent, shares, principal)).toBe('none');
  });

  it('owner wins over a share listing the owner', () => {
    const agent = makeAgent({ ownerSub: 'alice' });
    const shares = [makeShare({ principalType: 'user', principal: 'alice' })];
    const principal: AgentPrincipal = { sub: 'alice', groups: [] };
    expect(resolveAgentAccess(agent, shares, principal)).toBe('owner');
  });

  it('does not match a user share against a group name', () => {
    const agent = makeAgent({ ownerSub: 'alice' });
    const shares = [makeShare({ principalType: 'user', principal: 'team-x' })];
    const principal: AgentPrincipal = { sub: 'eve', groups: ['team-x'] };
    expect(resolveAgentAccess(agent, shares, principal)).toBe('none');
  });

  it('does not match a group share against a sub', () => {
    const agent = makeAgent({ ownerSub: 'alice' });
    const shares = [makeShare({ principalType: 'group', principal: 'frank' })];
    const principal: AgentPrincipal = { sub: 'frank', groups: [] };
    expect(resolveAgentAccess(agent, shares, principal)).toBe('none');
  });
});

describe('malformed ids short-circuit before SQL', () => {
  it('getAgent returns undefined without querying', async () => {
    const fake = { query: vi.fn() };
    await expect(getAgent(fake, 'x')).resolves.toBeUndefined();
    expect(fake.query).not.toHaveBeenCalled();
  });

  it('deleteAgent returns false without querying', async () => {
    const fake = { query: vi.fn() };
    await expect(deleteAgent(fake, 'x')).resolves.toBe(false);
    expect(fake.query).not.toHaveBeenCalled();
  });

  it('updateAgent returns undefined without querying', async () => {
    const fake = { query: vi.fn() };
    await expect(updateAgent(fake, 'x', {})).resolves.toBeUndefined();
    expect(fake.query).not.toHaveBeenCalled();
  });

  it('listAgentShares returns [] without querying', async () => {
    const fake = { query: vi.fn() };
    await expect(listAgentShares(fake, 'x')).resolves.toEqual([]);
    expect(fake.query).not.toHaveBeenCalled();
  });

  it('replaceShares rejects without querying', async () => {
    const fake = { query: vi.fn() };
    await expect(replaceShares(fake, 'x', [], 'a')).rejects.toThrow();
    expect(fake.query).not.toHaveBeenCalled();
  });
});

describe('createAgent maps constraint violations', () => {
  const input = {
    id: 'a0000000-0000-4000-8000-000000000001',
    name: 'my-agent',
    description: '',
    ownerSub: 'alice',
    harness: 'ccbox' as const,
    storageMode: 'private' as const,
    volumeName: 'agent-a0000000-0000-4000-8000-000000000001',
    sharedVolumeName: null,
  };

  it('maps 23505 on agents_owner_name_unique to AgentNameTakenError', async () => {
    const fake = {
      query: vi.fn().mockRejectedValue({ code: '23505', constraint: 'agents_owner_name_unique' }),
    };
    await expect(createAgent(fake, input)).rejects.toThrow(AgentNameTakenError);
  });

  it('maps 23503 on agents_owner_fk to AgentOwnerUnknownError', async () => {
    const fake = {
      query: vi.fn().mockRejectedValue({ code: '23503', constraint: 'agents_owner_fk' }),
    };
    await expect(createAgent(fake, input)).rejects.toThrow(AgentOwnerUnknownError);
  });

  it('rethrows any other error unchanged', async () => {
    const original = { code: '23514', constraint: 'agents_shared_volume_ck' };
    const fake = { query: vi.fn().mockRejectedValue(original) };
    await expect(createAgent(fake, input)).rejects.toBe(original);
  });
});

describe('replaceShares maps constraint violations', () => {
  it('maps 23503 on agent_shares_agent_fk to AgentNotFoundError', async () => {
    const fake = {
      query: vi.fn().mockRejectedValue({ code: '23503', constraint: 'agent_shares_agent_fk' }),
    };
    await expect(
      replaceShares(fake, 'a0000000-0000-4000-8000-000000000001', [], 'alice'),
    ).rejects.toThrow(AgentNotFoundError);
  });

  it('rethrows any other error unchanged', async () => {
    const original = { code: '23514', constraint: 'agent_shares_principal_check' };
    const fake = { query: vi.fn().mockRejectedValue(original) };
    await expect(
      replaceShares(fake, 'a0000000-0000-4000-8000-000000000001', [], 'alice'),
    ).rejects.toBe(original);
  });
});

describe('listAllAgents', () => {
  it('maps a row to an Agent with ISO dates', async () => {
    const row = {
      id: 'a0000000-0000-4000-8000-000000000001',
      name: 'my-agent',
      description: '',
      owner_sub: 'alice',
      harness: 'ccbox',
      storage_mode: 'private',
      volume_name: 'agent-a0000000-0000-4000-8000-000000000001',
      shared_volume_name: null,
      generation: 1,
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      updated_at: new Date('2026-01-01T00:00:00.000Z'),
    };
    const fake = { query: vi.fn().mockResolvedValue({ rows: [row] }) };
    const result = await listAllAgents(fake);
    expect(result).toEqual([
      {
        id: row.id,
        name: row.name,
        description: row.description,
        ownerSub: row.owner_sub,
        harness: row.harness,
        storageMode: row.storage_mode,
        volumeName: row.volume_name,
        sharedVolumeName: row.shared_volume_name,
        generation: row.generation,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
  });
});
