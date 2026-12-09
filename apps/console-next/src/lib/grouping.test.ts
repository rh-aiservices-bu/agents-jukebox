import type { AgentSummary, SessionSummary } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';
import { byAgentSections, dayBucket, hasTerminalView, recentSections, viewsFor } from './grouping';

function makeAgent(over: Partial<AgentSummary> & { id: string }): AgentSummary {
  return {
    name: over.name ?? over.id,
    description: '',
    ownerSub: 'owner',
    harness: over.harness ?? 'ocbox',
    storageMode: 'private',
    volumeName: `agent-${over.id}`,
    sharedVolumeName: null,
    generation: 1,
    sandboxName: `sb-${over.id}`,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    status: over.status ?? 'running',
    role: over.role ?? 'owner',
    ...over,
  };
}

function makeSession(over: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    agentId: 'a1',
    title: over.title ?? over.id,
    state: over.state ?? 'active',
    createdBy: 'owner',
    createdAt: over.createdAt ?? '2026-12-07T10:00:00.000Z',
    lastEventAt: over.lastEventAt ?? null,
    lastSeq: 1,
    ...over,
  };
}

const CATALOG = {
  ocbox: ['chat', 'terminal'] as const,
  qcbox: ['terminal'] as const,
};
const catalog = {
  ocbox: [...CATALOG.ocbox],
  qcbox: [...CATALOG.qcbox],
};

describe('byAgentSections', () => {
  it('nests sessions newest-first under each agent and appends one terminal entry', () => {
    const agents = [makeAgent({ id: 'a1', name: 'Data analysis' })];
    const sessions = {
      a1: [
        makeSession({ id: 'old', title: 'Old', lastEventAt: '2026-12-07T09:00:00.000Z' }),
        makeSession({ id: 'new', title: 'New', lastEventAt: '2026-12-07T11:00:00.000Z' }),
      ],
    };
    const sections = byAgentSections(agents, sessions, catalog);
    expect(sections).toHaveLength(1);
    expect(sections[0]?.label).toBe('Data analysis');
    expect(
      sections[0]?.items.map((item) => (item.kind === 'session' ? item.sessionId : 'terminal')),
    ).toEqual(['new', 'old', 'terminal']);
  });

  it('adds no terminal entry for a chat-only harness', () => {
    const agents = [makeAgent({ id: 'a1', harness: 'ccbox' })];
    const sections = byAgentSections(agents, {}, { ccbox: ['chat'] });
    expect(sections[0]?.items).toEqual([]);
  });

  it('includes shared and admin agents', () => {
    const agents = [
      makeAgent({ id: 'a1', role: 'shared' }),
      makeAgent({ id: 'a2', role: 'admin' }),
    ];
    const sections = byAgentSections(agents, {}, catalog);
    expect(sections.map((section) => section.key)).toEqual(['agent:a1', 'agent:a2']);
  });

  it('offers a terminal when the catalog failed and the primary is not chat', () => {
    const agents = [
      makeAgent({ id: 'a1', primaryInterface: 'terminal' }),
      makeAgent({ id: 'a2', primaryInterface: 'chat' }),
    ];
    const [terminalAgent, chatAgent] = agents;
    expect(terminalAgent).toBeDefined();
    expect(chatAgent).toBeDefined();
    if (terminalAgent === undefined || chatAgent === undefined) return;
    expect(hasTerminalView(terminalAgent, undefined)).toBe(true);
    expect(hasTerminalView(chatAgent, undefined)).toBe(false);
    expect(viewsFor(terminalAgent, undefined)).toEqual(['chat', 'terminal']);
  });

  it('returns nothing for no agents', () => {
    expect(byAgentSections([], {}, catalog)).toEqual([]);
  });

  it('marks ended sessions', () => {
    const agents = [makeAgent({ id: 'a1' })];
    const sessions = { a1: [makeSession({ id: 's1', state: 'ended' })] };
    const item = byAgentSections(agents, sessions, catalog)[0]?.items[0];
    expect(item?.kind).toBe('session');
    if (item?.kind === 'session') expect(item.ended).toBe(true);
  });
});

describe('recentSections', () => {
  const now = new Date(2026, 11, 8, 12, 0, 0);

  it('buckets sessions by local date, newest first, and ends with the terminals group', () => {
    const agents = [
      makeAgent({ id: 'a1', name: 'One' }),
      makeAgent({ id: 'a2', name: 'Two', harness: 'qcbox' }),
    ];
    const sessions = {
      a1: [
        makeSession({
          id: 'today',
          agentId: 'a1',
          lastEventAt: new Date(2026, 11, 8, 9, 0).toISOString(),
        }),
        makeSession({
          id: 'yesterday',
          agentId: 'a1',
          lastEventAt: new Date(2026, 11, 7, 18, 0).toISOString(),
        }),
        makeSession({
          id: 'older',
          agentId: 'a1',
          lastEventAt: new Date(2026, 11, 1, 8, 0).toISOString(),
        }),
      ],
    };
    const sections = recentSections(agents, sessions, catalog, now);
    expect(sections.map((section) => section.label)).toEqual([
      'Today',
      'Yesterday',
      'Earlier',
      'Open terminals',
    ]);
    expect(sections[0]?.items[0]?.kind).toBe('session');
    expect(sections[3]?.items.map((item) => item.kind)).toEqual(['terminal', 'terminal']);
  });

  it('omits empty buckets', () => {
    const agents = [makeAgent({ id: 'a1' })];
    const sessions = {
      a1: [makeSession({ id: 's1', lastEventAt: new Date(2026, 11, 8, 9, 0).toISOString() })],
    };
    const sections = recentSections(agents, sessions, catalog, now);
    expect(sections.map((section) => section.label)).toEqual(['Today', 'Open terminals']);
  });
});

describe('dayBucket', () => {
  it('splits around local midnight', () => {
    const now = new Date(2026, 11, 8, 0, 5, 0);
    expect(dayBucket(new Date(2026, 11, 8, 0, 1).toISOString(), now)).toBe('today');
    expect(dayBucket(new Date(2026, 11, 7, 23, 59).toISOString(), now)).toBe('yesterday');
    expect(dayBucket(new Date(2026, 11, 6, 12, 0).toISOString(), now)).toBe('earlier');
  });
});
