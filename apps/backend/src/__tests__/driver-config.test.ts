import { describe, expect, it } from 'vitest';

import { composeReposMount } from '../driver-config.js';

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
            volume_mounts: [
              { name: 'repos', mount_path: '/sandbox/repos', read_only: false },
            ],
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
            volume_mounts: [
              { name: 'repos', mount_path: '/sandbox/repos', read_only: false },
            ],
          },
        },
      },
    });
  });
});
