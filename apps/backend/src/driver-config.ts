import { REPOS_MOUNT_PATH } from '@agents-jukebox/shared';

export { REPOS_MOUNT_PATH };

/** S4-verified Kubernetes driver config mounting the repos PVC.
 *  Output must deep-equal the shape at
 *  docs/project/spikes/S4-pvc-mounts-admission.md:53-58 (claim name
 *  substituted). M1 composes read-write; per-sandbox read-only mount
 *  variants are M2's policy work (#26). */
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
