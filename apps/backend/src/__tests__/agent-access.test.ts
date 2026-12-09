import type { Agent, AgentShare } from '@agents-jukebox/shared';
import { agentSandboxName } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';
import {
  AGENT_NOT_FOUND,
  AGENT_OWNER_REQUIRED,
  type AgentCaller,
  callerFromRequest,
  contentDeniedFor,
  decideAgentAccess,
} from '../agents/access.js';

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const id = overrides.id ?? 'a0000000-0000-4000-8000-000000000001';
  return {
    id,
    name: 'my-agent',
    description: '',
    ownerSub: 'owner-sub',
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
    principal: 'shared-sub',
    grantedBy: 'owner-sub',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function caller(overrides: Partial<AgentCaller> = {}): AgentCaller {
  return { sub: 'stranger-sub', groups: [], admin: false, ...overrides };
}

describe('contentDeniedFor (#581)', () => {
  it('denies only the non-owner administrator role', () => {
    expect(contentDeniedFor('admin')).toBe(true);
    expect(contentDeniedFor('owner')).toBe(false);
    expect(contentDeniedFor('shared')).toBe(false);
  });
});

describe('decideAgentAccess', () => {
  for (const requireOwner of [false, true]) {
    describe(`requireOwner: ${requireOwner}`, () => {
      it('undefined agent -> 404 agent_not_found', () => {
        const result = decideAgentAccess(undefined, caller(), { requireOwner });
        expect(result).toEqual({ ok: false, status: 404, body: AGENT_NOT_FOUND });
      });

      it('owner -> ok role owner', () => {
        const agent = makeAgent();
        const result = decideAgentAccess({ agent, shares: [] }, caller({ sub: 'owner-sub' }), {
          requireOwner,
        });
        expect(result).toEqual({ ok: true, agent, shares: [], role: 'owner' });
      });

      it('owner who is also admin -> role owner', () => {
        const agent = makeAgent();
        const result = decideAgentAccess(
          { agent, shares: [] },
          caller({ sub: 'owner-sub', admin: true }),
          { requireOwner },
        );
        expect(result).toEqual({ ok: true, agent, shares: [], role: 'owner' });
      });

      it('admin stranger -> role admin', () => {
        const agent = makeAgent();
        const result = decideAgentAccess(
          { agent, shares: [] },
          caller({ sub: 'other-sub', admin: true }),
          { requireOwner },
        );
        expect(result).toEqual({ ok: true, agent, shares: [], role: 'admin' });
      });

      it('admin who is also shared -> role admin, passes requireOwner', () => {
        const agent = makeAgent();
        const shares = [makeShare({ principalType: 'user', principal: 'admin-sub' })];
        const result = decideAgentAccess(
          { agent, shares },
          caller({ sub: 'admin-sub', admin: true }),
          { requireOwner },
        );
        expect(result).toEqual({ ok: true, agent, shares, role: 'admin' });
      });

      it('stranger with a non-matching group -> 404', () => {
        const agent = makeAgent();
        const shares = [makeShare({ principalType: 'group', principal: '/team-a' })];
        const result = decideAgentAccess(
          { agent, shares },
          caller({ sub: 'stranger-sub', groups: ['/team-b'] }),
          { requireOwner },
        );
        expect(result).toEqual({ ok: false, status: 404, body: AGENT_NOT_FOUND });
      });

      it('group path in a different case -> 404 (case-sensitive match)', () => {
        const agent = makeAgent();
        const shares = [makeShare({ principalType: 'group', principal: '/team-a' })];
        const result = decideAgentAccess(
          { agent, shares },
          caller({ sub: 'stranger-sub', groups: ['/Team-A'] }),
          { requireOwner },
        );
        expect(result).toEqual({ ok: false, status: 404, body: AGENT_NOT_FOUND });
      });
    });
  }

  it('user share -> ok shared when requireOwner is false', () => {
    const agent = makeAgent();
    const shares = [makeShare({ principalType: 'user', principal: 'shared-sub' })];
    const result = decideAgentAccess({ agent, shares }, caller({ sub: 'shared-sub' }), {
      requireOwner: false,
    });
    expect(result).toEqual({ ok: true, agent, shares, role: 'shared' });
  });

  it('user share -> 403 agent_owner_required when requireOwner is true', () => {
    const agent = makeAgent();
    const shares = [makeShare({ principalType: 'user', principal: 'shared-sub' })];
    const result = decideAgentAccess({ agent, shares }, caller({ sub: 'shared-sub' }), {
      requireOwner: true,
    });
    expect(result).toEqual({ ok: false, status: 403, body: AGENT_OWNER_REQUIRED });
  });

  it('group share -> ok shared when requireOwner is false', () => {
    const agent = makeAgent();
    const shares = [makeShare({ principalType: 'group', principal: '/team-a' })];
    const result = decideAgentAccess(
      { agent, shares },
      caller({ sub: 'member-sub', groups: ['/team-a'] }),
      { requireOwner: false },
    );
    expect(result).toEqual({ ok: true, agent, shares, role: 'shared' });
  });

  it('group share -> 403 agent_owner_required when requireOwner is true', () => {
    const agent = makeAgent();
    const shares = [makeShare({ principalType: 'group', principal: '/team-a' })];
    const result = decideAgentAccess(
      { agent, shares },
      caller({ sub: 'member-sub', groups: ['/team-a'] }),
      { requireOwner: true },
    );
    expect(result).toEqual({ ok: false, status: 403, body: AGENT_OWNER_REQUIRED });
  });

  // #196 — exact full-path matching: a nested path the caller could mint
  // under a group they manage, and a legacy leaf name, both match nothing.
  it('a nested group path does not match a root share', () => {
    const agent = makeAgent();
    const shares = [makeShare({ principalType: 'group', principal: '/team-a' })];
    const result = decideAgentAccess(
      { agent, shares },
      caller({ sub: 'member-sub', groups: ['/team-x/team-a'] }),
      { requireOwner: false },
    );
    expect(result).toEqual({ ok: false, status: 404, body: AGENT_NOT_FOUND });
  });

  it('a short group name does not match a full-path share', () => {
    const agent = makeAgent();
    const shares = [makeShare({ principalType: 'group', principal: '/team-a' })];
    const result = decideAgentAccess(
      { agent, shares },
      caller({ sub: 'member-sub', groups: ['team-a'] }),
      { requireOwner: false },
    );
    expect(result).toEqual({ ok: false, status: 404, body: AGENT_NOT_FOUND });
  });

  it('the 404 body is content-equal across not-found cases', () => {
    const r1 = decideAgentAccess(undefined, caller(), { requireOwner: false });
    const agent = makeAgent();
    const r2 = decideAgentAccess({ agent, shares: [] }, caller({ sub: 'stranger-sub' }), {
      requireOwner: false,
    });
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    if (!r1.ok && !r2.ok) {
      expect(r1.body).toEqual(r2.body);
    }
  });
});

describe('callerFromRequest', () => {
  function req(groups: string[]): { user: { sub: string; username: string; groups: string[] } } {
    return { user: { sub: 'u1', username: 'u1', groups } };
  }

  it('admin true only when groups contains the configured group', () => {
    const caller = callerFromRequest(
      req(['/agents-jukebox-admins']) as never,
      '/agents-jukebox-admins',
    );
    expect(caller.admin).toBe(true);
  });

  it('admin false when groups does not contain the configured group', () => {
    const caller = callerFromRequest(req(['/other']) as never, '/agents-jukebox-admins');
    expect(caller.admin).toBe(false);
  });

  // #196 — both sides are full paths: a nested group the caller manages and
  // a legacy short name can never match the configured root path.
  it('a nested leaf is not admin', () => {
    const caller = callerFromRequest(
      req(['/team-a/agents-jukebox-admins']) as never,
      '/agents-jukebox-admins',
    );
    expect(caller.admin).toBe(false);
  });

  it('a short name is not admin', () => {
    const caller = callerFromRequest(
      req(['agents-jukebox-admins']) as never,
      '/agents-jukebox-admins',
    );
    expect(caller.admin).toBe(false);
  });

  it('admin false when adminGroup is undefined', () => {
    const caller = callerFromRequest(req(['/agents-jukebox-admins']) as never, undefined);
    expect(caller.admin).toBe(false);
  });
});
