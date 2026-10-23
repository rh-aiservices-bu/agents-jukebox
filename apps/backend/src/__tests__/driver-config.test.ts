import { describe, expect, it } from 'vitest';

import { composeAgentDriverConfig, composeReposMount } from '../driver-config.js';

describe('composeReposMount', () => {
  it('shape — deep-equals the S4-verified driver-config JSON', () => {
    expect(composeReposMount('repos-pvc')).toEqual({
      kubernetes: {
        volumes: [
          {
            name: 'repos',
            persistent_volume_claim: { claim_name: 'repos-pvc', read_only: false },
          },
        ],
        containers: {
          agent: {
            volume_mounts: [{ name: 'repos', mount_path: '/sandbox/repos', read_only: false }],
          },
        },
      },
    });
  });

  it('claim-name passthrough — carries the claim verbatim, nothing else changes', () => {
    expect(composeReposMount('spike-s4-repos')).toEqual({
      kubernetes: {
        volumes: [
          {
            name: 'repos',
            persistent_volume_claim: { claim_name: 'spike-s4-repos', read_only: false },
          },
        ],
        containers: {
          agent: {
            volume_mounts: [{ name: 'repos', mount_path: '/sandbox/repos', read_only: false }],
          },
        },
      },
    });
  });
});

describe('composeAgentDriverConfig', () => {
  it('private — mounts only the agent-home PVC at /sandbox/home', () => {
    expect(composeAgentDriverConfig({ agentClaim: 'agent-abc' })).toEqual({
      kubernetes: {
        volumes: [
          {
            name: 'agent-home',
            persistent_volume_claim: { claim_name: 'agent-abc', read_only: false },
          },
        ],
        containers: {
          agent: {
            volume_mounts: [{ name: 'agent-home', mount_path: '/sandbox/home', read_only: false }],
          },
        },
      },
    });
  });

  it('shared — adds the shared PVC mounted at /sandbox/shared/<name>', () => {
    expect(
      composeAgentDriverConfig({
        agentClaim: 'agent-abc',
        shared: { name: 'team-a', claimName: 'shared-team-a' },
      }),
    ).toEqual({
      kubernetes: {
        volumes: [
          {
            name: 'agent-home',
            persistent_volume_claim: { claim_name: 'agent-abc', read_only: false },
          },
          {
            name: 'shared',
            persistent_volume_claim: { claim_name: 'shared-team-a', read_only: false },
          },
        ],
        containers: {
          agent: {
            volume_mounts: [
              { name: 'agent-home', mount_path: '/sandbox/home', read_only: false },
              { name: 'shared', mount_path: '/sandbox/shared/team-a', read_only: false },
            ],
          },
        },
      },
    });
  });

  it('failure — throws on a claim name that is not a DNS-1123 subdomain', () => {
    expect(() => composeAgentDriverConfig({ agentClaim: 'Agent_Abc' })).toThrow();
    expect(() => composeAgentDriverConfig({ agentClaim: '' })).toThrow();
  });

  it('failure — throws on an invalid shared volume name', () => {
    expect(() =>
      composeAgentDriverConfig({
        agentClaim: 'agent-abc',
        shared: { name: 'Team A', claimName: 'shared-team-a' },
      }),
    ).toThrow();
  });

  it('failure — throws on an invalid shared claim name', () => {
    expect(() =>
      composeAgentDriverConfig({
        agentClaim: 'agent-abc',
        shared: { name: 'team-a', claimName: 'Shared_Team_A' },
      }),
    ).toThrow();
  });

  // #79 round-1 conformance L3: pin the two blueprint-named guards that
  // were implemented but never directly exercised by a test.
  it('never mounts at /sandbox itself — every mount_path is strictly below /sandbox', () => {
    const out = composeAgentDriverConfig({
      agentClaim: 'agent-abc',
      shared: { name: 'team-a', claimName: 'shared-team-a' },
    });
    const mounts = (
      (out.kubernetes as Record<string, unknown>).containers as Record<string, unknown>
    ).agent as Record<string, unknown>;
    for (const mount of mounts.volume_mounts as Array<Record<string, unknown>>) {
      const path = mount.mount_path as string;
      expect(path).not.toBe('/sandbox');
      expect(path.startsWith('/sandbox/')).toBe(true);
    }
  });

  it('volume names are DNS-1123 labels and never the reserved "workspace"', () => {
    const out = composeAgentDriverConfig({
      agentClaim: 'agent-abc',
      shared: { name: 'team-a', claimName: 'shared-team-a' },
    });
    const DNS_LABEL_PATTERN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
    for (const volume of (out.kubernetes as Record<string, unknown>).volumes as Array<
      Record<string, unknown>
    >) {
      const name = volume.name as string;
      expect(name).not.toBe('workspace');
      expect(DNS_LABEL_PATTERN.test(name)).toBe(true);
    }
  });
});
