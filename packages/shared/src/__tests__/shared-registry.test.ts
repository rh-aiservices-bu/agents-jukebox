// #92 — pure wire-type pins for the shared-registry shapes in
// `shared-registry.ts`: the path builders, the `NetworkHostSource`
// extension and the invariant-3 absence pin (no `value` field anywhere —
// the `AgentCredential` precedent in `agents.test.ts`).
import { describe, expect, it } from 'vitest';

import type { NetworkHostSource } from '../network-policy.js';
import {
  type AvailableProviderProfile,
  adminSharedProviderPath,
  adminSharedProvidersAvailablePath,
  adminSharedProvidersPath,
  adminSharedVolumePath,
  adminSharedVolumesPath,
  agentSharedProvidersPath,
  SHARED_REGISTRY_TEXT_MAX_LENGTH,
  type SharedProvider,
  type SharedProviderSummary,
  type SharedVolume,
  sharedVolumesPath,
} from '../shared-registry.js';

describe('NetworkHostSource (#92)', () => {
  it("includes 'shared-provider' in the composer's source collection", () => {
    const sources: readonly NetworkHostSource[] = [
      'baseline',
      'agent',
      'shared-provider',
      'approved',
      'advisor',
    ];
    expect(sources).toContain('shared-provider');
  });
});

describe('path builders (#92)', () => {
  it('every builder returns the exact documented route', () => {
    expect(sharedVolumesPath()).toBe('/api/shared-volumes');
    expect(agentSharedProvidersPath('agent-1')).toBe('/api/agents/agent-1/shared-providers');
    expect(agentSharedProvidersPath('a b')).toBe('/api/agents/a%20b/shared-providers');
    expect(adminSharedProvidersPath()).toBe('/api/admin/shared-providers');
    expect(adminSharedProvidersAvailablePath()).toBe('/api/admin/shared-providers/available');
    expect(adminSharedProviderPath('m8-ccbox-claude-maas')).toBe(
      '/api/admin/shared-providers/m8-ccbox-claude-maas',
    );
    expect(adminSharedProviderPath('a b')).toBe('/api/admin/shared-providers/a%20b');
    expect(adminSharedVolumesPath()).toBe('/api/admin/shared-volumes');
    expect(adminSharedVolumePath('team-data')).toBe('/api/admin/shared-volumes/team-data');
    expect(adminSharedVolumePath('a b')).toBe('/api/admin/shared-volumes/a%20b');
  });

  it('the text bound is a positive number', () => {
    expect(SHARED_REGISTRY_TEXT_MAX_LENGTH).toBeGreaterThan(0);
  });
});

describe('SharedProviderSummary wire shape (invariant 3)', () => {
  const summary: SharedProviderSummary = {
    providerName: 'm8-ccbox-claude-maas',
    displayName: 'Claude (MaaS)',
    harness: 'ccbox',
    hosts: ['maas.example.com'],
    envVar: 'ANTHROPIC_AUTH_TOKEN',
    platformEnvConflicts: ['ccbox'],
    bindingRefs: ['org-model-default'],
    accessRule: { kind: 'everyone' },
  };

  it('carries exactly the providerName/displayName/harness/hosts/envVar/platformEnvConflicts/bindingRefs/accessRule keys', () => {
    expect(Object.keys(summary).sort()).toEqual([
      'accessRule',
      'bindingRefs',
      'displayName',
      'envVar',
      'harness',
      'hosts',
      'platformEnvConflicts',
      'providerName',
    ]);
  });

  it('no value field: a shared provider is metadata, never a credential value', () => {
    expect(summary).not.toHaveProperty('value');
    expect(JSON.stringify(summary)).not.toContain('value');
    const full: SharedProvider = {
      ...summary,
      createdBy: 'admin-sub',
      createdAt: '2026-11-06T00:00:00.000Z',
    };
    expect(JSON.stringify(full)).not.toContain('value');
    const volume: SharedVolume = {
      pvcName: 'team-data',
      displayName: 'Team data',
      description: '',
      createdBy: 'admin-sub',
      createdAt: '2026-11-06T00:00:00.000Z',
    };
    expect(JSON.stringify(volume)).not.toContain('value');
  });
});

describe('AvailableProviderProfile wire shape (#92)', () => {
  const available: AvailableProviderProfile = {
    // The gateway provider INSTANCE name — the submitted registry key (the
    // runbook's `github` from `github-https`), never the profile id.
    providerName: 'github',
    type: 'github-https',
    displayName: 'GitHub (HTTPS)',
    category: 'scm',
    hosts: ['github.example.com'],
    envVars: ['GITHUB_TOKEN'],
    profileFound: true,
    registered: false,
  };

  it('carries exactly the instance-name contract keys', () => {
    expect(Object.keys(available).sort()).toEqual([
      'category',
      'displayName',
      'envVars',
      'hosts',
      'profileFound',
      'providerName',
      'registered',
      'type',
    ]);
  });

  it('no value field: the projection is metadata, never a credential value', () => {
    expect(available).not.toHaveProperty('value');
    expect(JSON.stringify(available)).not.toContain('value');
  });
});
