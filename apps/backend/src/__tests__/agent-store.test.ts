import type { Agent, AgentShare } from '@agents-jukebox/shared';
import { agentSandboxName } from '@agents-jukebox/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentNameTakenError,
  AgentNotFoundError,
  AgentOwnerUnknownError,
  type AgentPrincipal,
  countAllAgents,
  countVisibleAgents,
  createAgent,
  deleteAgent,
  getAgent,
  listAgentShares,
  listAllAgents,
  listVisibleAgents,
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
    const shares = [makeShare({ principalType: 'group', principal: '/team-a' })];
    const principal: AgentPrincipal = { sub: 'carol', groups: ['/team-a'] };
    expect(resolveAgentAccess(agent, shares, principal)).toBe('shared');
  });

  it('returns none for a stranger', () => {
    const agent = makeAgent({ ownerSub: 'alice' });
    const shares = [makeShare({ principalType: 'user', principal: 'bob' })];
    const principal: AgentPrincipal = { sub: 'dave', groups: ['/team-b'] };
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
    const shares = [makeShare({ principalType: 'user', principal: '/team-x' })];
    const principal: AgentPrincipal = { sub: 'eve', groups: ['/team-x'] };
    expect(resolveAgentAccess(agent, shares, principal)).toBe('none');
  });

  it('does not match a group share against a sub', () => {
    const agent = makeAgent({ ownerSub: 'alice' });
    const shares = [makeShare({ principalType: 'group', principal: '/frank' })];
    const principal: AgentPrincipal = { sub: 'frank', groups: [] };
    expect(resolveAgentAccess(agent, shares, principal)).toBe('none');
  });

  // #196 — group shares match the exact full path only: a nested path the
  // caller could mint under a managed group, and a legacy leaf name, both
  // resolve to none.
  it('group shares match the exact full path only (#196)', () => {
    const agent = makeAgent({ ownerSub: 'alice' });
    const shares = [makeShare({ principalType: 'group', principal: '/team-a' })];
    expect(resolveAgentAccess(agent, shares, { sub: 'carol', groups: ['/team-x/team-a'] })).toBe(
      'none',
    );
    expect(resolveAgentAccess(agent, shares, { sub: 'carol', groups: ['team-a'] })).toBe('none');
    expect(resolveAgentAccess(agent, shares, { sub: 'carol', groups: ['/team-a'] })).toBe('shared');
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

  // #183 — the LIMIT param: appended AFTER the load-bearing ORDER BY.
  it('limit is forwarded as LIMIT $1', async () => {
    const fake = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    await listAllAgents(fake, 3);
    const [text, params] = fake.query.mock.calls[0] as [string, unknown[]];
    expect(text.endsWith('ORDER BY created_at, id LIMIT $1')).toBe(true);
    expect(params).toEqual([3]);
  });

  it('limit absent -> no LIMIT clause', async () => {
    const fake = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    await listAllAgents(fake);
    const [text, params] = fake.query.mock.calls[0] as [string, unknown[]];
    expect(text.includes('LIMIT')).toBe(false);
    expect(params).toEqual([]);
  });
});

// #183 r1 MED — the LIMIT param on the visible path: appended AFTER the
// ORDER BY and as $3 (sub + groups fill $1/$2), so a param-order slip or a
// dropped append cannot ship green.
describe('listVisibleAgents', () => {
  it('limit is forwarded as LIMIT $3 after the visibility predicate', async () => {
    const fake = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    const principal: AgentPrincipal = { sub: 'alice', groups: ['/team-a'] };
    await listVisibleAgents(fake, principal, 3);
    const [text, params] = fake.query.mock.calls[0] as [string, unknown[]];
    expect(text.endsWith('ORDER BY a.created_at, a.id LIMIT $3')).toBe(true);
    expect(params).toEqual(['alice', ['/team-a'], 3]);
  });

  it('limit absent -> no LIMIT clause', async () => {
    const fake = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    const principal: AgentPrincipal = { sub: 'alice', groups: [] };
    await listVisibleAgents(fake, principal);
    const [text, params] = fake.query.mock.calls[0] as [string, unknown[]];
    expect(text.includes('LIMIT')).toBe(false);
    expect(params).toEqual(['alice', []]);
  });
});

// #183 — the paired untruncated counts for the list envelope's `total`.
describe('countAllAgents', () => {
  it('runs count(*)::int and maps rows[0].n', async () => {
    const fake = { query: vi.fn().mockResolvedValue({ rows: [{ n: 3 }] }) };
    const n = await countAllAgents(fake);
    expect(fake.query.mock.calls[0]?.[0]).toBe('SELECT count(*)::int AS n FROM agents');
    expect(n).toBe(3);
  });

  it('maps an empty result to 0', async () => {
    const fake = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    expect(await countAllAgents(fake)).toBe(0);
  });
});

describe('countVisibleAgents', () => {
  it('uses the same visibility predicate as listVisibleAgents', async () => {
    const fake = { query: vi.fn().mockResolvedValue({ rows: [{ n: 2 }] }) };
    const principal: AgentPrincipal = { sub: 'alice', groups: ['/team-a'] };
    const n = await countVisibleAgents(fake, principal);
    const [text, params] = fake.query.mock.calls[0] as [string, unknown[]];
    expect(text.startsWith('SELECT count(*)::int AS n FROM agents a')).toBe(true);
    expect(text).toContain('a.owner_sub = $1');
    expect(text).toContain("principal_type = 'user'");
    expect(text).toContain("principal_type = 'group'");
    expect(text).toContain('ANY($2::text[])');
    expect(params).toEqual(['alice', ['/team-a']]);
    expect(n).toBe(2);
  });

  it('maps an empty result to 0', async () => {
    const fake = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    const principal: AgentPrincipal = { sub: 'alice', groups: [] };
    expect(await countVisibleAgents(fake, principal)).toBe(0);
  });
});
