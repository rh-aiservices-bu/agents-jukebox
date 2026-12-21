// #209 — every shared-registry listing is bounded by
// `SHARED_REGISTRY_LIST_MAX` (a hard cap, no pagination): pin the SQL
// `LIMIT` and the bound parameter for each of the five queries. The
// behavioural proof (a real `LIMIT`, more rows than the bound) lives in
// `shared-registry-store.integration.test.ts`; this file pins the no-DB
// contract. Fake-`Queryable` pattern: `agent-store.test.ts`.
import { SHARED_REGISTRY_LIST_MAX } from '@agents-jukebox/shared';
import { describe, expect, it, type Mock, vi } from 'vitest';

import {
  listAttachedSharedProviders,
  listAvailableSharedProviders,
  listSharedProviders,
  listSharedVolumesForUser,
  listSharedVolumesWithUsage,
} from '../db/stores/shared-registry-store.js';

interface FakeDb {
  query: Mock;
}

function fakeDb(rows: unknown[] = []): FakeDb {
  return { query: vi.fn().mockResolvedValue({ rows }) };
}

function lastCall(fake: FakeDb): { text: string; params: unknown[] } {
  const [text, params] = fake.query.mock.calls[0] as [string, unknown[]];
  return { text, params };
}

const providerRow = {
  provider_name: 'm8-ccbox-claude-maas',
  display_name: 'Claude shared',
  harness: 'ccbox',
  hosts: ['maas.example.com'],
  env_var: 'ANTHROPIC_AUTH_TOKEN',
  created_by: 'admin-sub',
  created_at: new Date('2026-01-01T00:00:00.000Z'),
  binding_refs: ['org-model-default'],
  access_rule: { kind: 'everyone' },
};

const volumeRow = {
  pvc_name: 'team-data',
  display_name: 'Team data',
  description: 'shared',
  created_by: 'admin-sub',
  created_at: new Date('2026-01-01T00:00:00.000Z'),
};

describe('listSharedProviders', () => {
  it('caps at SHARED_REGISTRY_LIST_MAX by default', async () => {
    const fake = fakeDb();
    await listSharedProviders(fake);
    const { text, params } = lastCall(fake);
    expect(text).toContain('FROM shared_providers sp');
    expect(text).toContain('ORDER BY sp.display_name LIMIT $1');
    expect(params).toEqual([SHARED_REGISTRY_LIST_MAX]);
  });

  it('binds an explicit limit instead', async () => {
    const fake = fakeDb([providerRow]);
    const rows = await listSharedProviders(fake, 1);
    expect(lastCall(fake).params).toEqual([1]);
    expect(rows).toEqual([
      {
        providerName: 'm8-ccbox-claude-maas',
        displayName: 'Claude shared',
        harness: 'ccbox',
        hosts: ['maas.example.com'],
        envVar: 'ANTHROPIC_AUTH_TOKEN',
        platformEnvConflicts: ['ccbox'],
        createdBy: 'admin-sub',
        createdAt: '2026-01-01T00:00:00.000Z',
        bindingRefs: ['org-model-default'],
        accessRule: { kind: 'everyone' },
      },
    ]);
  });
});

describe('listSharedVolumesWithUsage', () => {
  it('caps at SHARED_REGISTRY_LIST_MAX by default', async () => {
    const fake = fakeDb();
    await listSharedVolumesWithUsage(fake);
    const { text, params } = lastCall(fake);
    expect(text).toContain('ORDER BY sv.display_name LIMIT $1');
    expect(params).toEqual([SHARED_REGISTRY_LIST_MAX]);
  });

  it('binds an explicit limit and maps attachedAgents', async () => {
    const fake = fakeDb([{ ...volumeRow, attached_agents: 2 }]);
    const rows = await listSharedVolumesWithUsage(fake, 1);
    expect(lastCall(fake).params).toEqual([1]);
    expect(rows).toEqual([
      {
        pvcName: 'team-data',
        displayName: 'Team data',
        description: 'shared',
        createdBy: 'admin-sub',
        createdAt: '2026-01-01T00:00:00.000Z',
        attachedAgents: 2,
      },
    ]);
  });
});

describe('listSharedVolumesForUser', () => {
  it('caps the any-session listing at SHARED_REGISTRY_LIST_MAX by default', async () => {
    const fake = fakeDb();
    await listSharedVolumesForUser(fake);
    const { text, params } = lastCall(fake);
    expect(text).toBe(
      'SELECT pvc_name, display_name, description FROM shared_volumes ORDER BY display_name LIMIT $1',
    );
    expect(params).toEqual([SHARED_REGISTRY_LIST_MAX]);
  });

  it('binds an explicit limit and keeps the summary projection', async () => {
    const fake = fakeDb([volumeRow]);
    const rows = await listSharedVolumesForUser(fake, 1);
    expect(lastCall(fake).params).toEqual([1]);
    expect(rows).toEqual([
      { pvcName: 'team-data', displayName: 'Team data', description: 'shared' },
    ]);
  });
});

describe('listAttachedSharedProviders', () => {
  it('caps at SHARED_REGISTRY_LIST_MAX by default', async () => {
    const fake = fakeDb();
    await listAttachedSharedProviders(fake, 'a0000000-0000-4000-8000-000000000001');
    const { text, params } = lastCall(fake);
    expect(text).toContain('WHERE asp.agent_id = $1 ORDER BY sp.provider_name LIMIT $2');
    expect(params).toEqual(['a0000000-0000-4000-8000-000000000001', SHARED_REGISTRY_LIST_MAX]);
  });

  it('binds an explicit limit after the agent id', async () => {
    const fake = fakeDb([providerRow]);
    await listAttachedSharedProviders(fake, 'agent-1', 1);
    expect(lastCall(fake).params).toEqual(['agent-1', 1]);
  });
});

describe('listAvailableSharedProviders', () => {
  it('caps at SHARED_REGISTRY_LIST_MAX by default', async () => {
    const fake = fakeDb();
    await listAvailableSharedProviders(fake, 'agent-1', 'ccbox');
    const { text, params } = lastCall(fake);
    expect(text).toContain('ORDER BY sp.provider_name LIMIT $3');
    expect(params).toEqual(['agent-1', 'ccbox', SHARED_REGISTRY_LIST_MAX]);
  });

  it('binds an explicit limit after the harness', async () => {
    const fake = fakeDb([providerRow]);
    await listAvailableSharedProviders(fake, 'agent-1', 'ccbox', 1);
    expect(lastCall(fake).params).toEqual(['agent-1', 'ccbox', 1]);
  });
});
