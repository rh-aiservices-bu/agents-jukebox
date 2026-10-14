import { REPOS_MOUNT_PATH } from '@agents-jukebox/shared';

/** S4-verified Kubernetes driver config mounting the repos PVC.
 *  Output must deep-equal the shape at
 *  docs/project/spikes/S4-pvc-mounts-admission.md:53-58 (claim name
 *  substituted). M1 composes read-write and M2 keeps it so — the per-
 *  sandbox read-only pin the spike deferred here landed in #26 as a
 *  request-level filesystem policy (src/policy.ts), not as mount variants. */
export function composeReposMount(claimName: string): Record<string, unknown> {
  return {
    kubernetes: {
      volumes: [
        {
          name: 'repos',
          persistent_volume_claim: { claim_name: claimName, read_only: false },
        },
      ],
      containers: {
        agent: {
          volume_mounts: [{ name: 'repos', mount_path: REPOS_MOUNT_PATH, read_only: false }],
        },
      },
    },
  };
}
