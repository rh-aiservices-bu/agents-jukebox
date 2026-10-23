import { NAME_MAX_LENGTH, NAME_PATTERN, REPOS_MOUNT_PATH } from '@agents-jukebox/shared';

// DNS-1123 subdomain: PVC claim names (driver.rs:520-560 — `claim_name` is
// a subdomain, `name` a label; the two literal volume names below are
// always labels, never user input).
const DNS_SUBDOMAIN_PATTERN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
const DNS_SUBDOMAIN_MAX_LENGTH = 253;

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

/** #79 (ADR-010 as amended 2026-10-23): OpenShell 0.1.5 rejects a caller
 *  mount at `/sandbox` itself (driver_mounts.rs:200-208), so the agent PVC
 *  mounts one level down and 8.4's inline spec sets HOME to it. */
export const AGENT_HOME_MOUNT_PATH = '/sandbox/home';
export const SHARED_MOUNT_ROOT = '/sandbox/shared';

export interface AgentMountInput {
  agentClaim: string; // PVC name, `agent-<id>`
  shared?: { name: string; claimName: string }; // #92 maps a registered name to its claim
}

function assertDnsSubdomain(value: string, label: string): void {
  if (
    value.length === 0 ||
    value.length > DNS_SUBDOMAIN_MAX_LENGTH ||
    !DNS_SUBDOMAIN_PATTERN.test(value)
  ) {
    throw new Error(`${label} is not a valid DNS-1123 subdomain: ${JSON.stringify(value)}`);
  }
}

/** Compose the per-agent Kubernetes driver config (#79): mounts the
 *  agent's own PVC at `AGENT_HOME_MOUNT_PATH`, plus the registered shared
 *  volume (if any) at `SHARED_MOUNT_ROOT/<name>`. Pure: no I/O. Fails
 *  loud — a server-side composition bug, like `composeReposMount`. */
export function composeAgentDriverConfig(input: AgentMountInput): Record<string, unknown> {
  assertDnsSubdomain(input.agentClaim, 'agentClaim');

  const volumes: Record<string, unknown>[] = [
    {
      name: 'agent-home',
      persistent_volume_claim: { claim_name: input.agentClaim, read_only: false },
    },
  ];
  const volumeMounts: Record<string, unknown>[] = [
    { name: 'agent-home', mount_path: AGENT_HOME_MOUNT_PATH, read_only: false },
  ];

  if (input.shared) {
    assertDnsSubdomain(input.shared.claimName, 'shared.claimName');
    if (
      input.shared.name.length === 0 ||
      input.shared.name.length > NAME_MAX_LENGTH ||
      !NAME_PATTERN.test(input.shared.name)
    ) {
      throw new Error(
        `shared.name is not a valid volume name: ${JSON.stringify(input.shared.name)}`,
      );
    }
    volumes.push({
      name: 'shared',
      persistent_volume_claim: { claim_name: input.shared.claimName, read_only: false },
    });
    volumeMounts.push({
      name: 'shared',
      mount_path: `${SHARED_MOUNT_ROOT}/${input.shared.name}`,
      read_only: false,
    });
  }

  // Defensive post-check: regression guard for the 0.1.5 mount-target
  // rule (driver_mounts.rs:200-208) — every mount must be strictly under
  // `/sandbox`, never `/sandbox` itself.
  for (const mount of volumeMounts) {
    const path = mount.mount_path as string;
    if (path === '/sandbox' || !path.startsWith('/sandbox/')) {
      throw new Error(`composed mount path is not strictly below /sandbox: ${path}`);
    }
  }

  return {
    kubernetes: {
      volumes,
      containers: { agent: { volume_mounts: volumeMounts } },
    },
  };
}
