import { NAME_MAX_LENGTH, NAME_PATTERN } from '@agents-jukebox/shared';
import { SHARED_MOUNT_ROOT } from '../driver-config.js';
import type { NetworkEnforcementMode, NetworkTlsMode } from '../gateway/client.js'; // type-only — erased, no runtime cycle

const MAX_TOTAL_PATHS = 256;

/** Local structural shape of the per-agent sandbox policy (#79): the
 *  proto policy shape the raw create RPC accepts. `composeAgentPolicy`
 *  below is the filesystem composer; the network side is `policy/network.ts`
 *  (composition + ceiling) and `gateway/client.ts` (proto mapping). */
export interface AgentPolicy {
  version: number; // 1 = the S2-verified revision
  filesystem: {
    readOnly: string[];
    readWrite: string[];
  };
  landlock: {
    compatibility: string; // 'hard_requirement'
  };
  networkPolicies: Record<
    string,
    {
      name: string;
      endpoints: {
        host: string;
        port: number;
        protocol: string;
        enforcement: NetworkEnforcementMode;
        tls?: NetworkTlsMode;
      }[];
      binaries: { path: string }[];
    }
  >;
}

/** Compose the per-agent filesystem policy (#79): the agent's whole
 *  `/sandbox` tree is read-write (it covers the agent-home PVC mounted at
 *  `AGENT_HOME_MOUNT_PATH` by `composeAgentDriverConfig`), plus the
 *  registered shared volume's mount (if any) listed explicitly, under
 *  `hard_requirement` (fail-closed — S2 shape verbatim).
 *
 *  Pure: no I/O, no clocks, no env reads. Fails loud: throws on any
 *  input/output invariant violation — a server-side composition bug, not
 *  a client error (the create route's non-SDK catch arm maps it to a
 *  sanitized 500).
 *
 *  `sharedName` — the registered shared-volume name (#92); the create
 *  route already validated it against `NAME_PATTERN`/`NAME_MAX_LENGTH`
 *  via `parseCreateAgentBody`; compose re-asserts it.
 */
export function composeAgentPolicy(input: { sharedName?: string }): AgentPolicy {
  if (input.sharedName !== undefined) {
    if (
      input.sharedName.length === 0 ||
      input.sharedName.length > NAME_MAX_LENGTH ||
      !NAME_PATTERN.test(input.sharedName)
    ) {
      throw new Error(
        `shared volume name violates the agent name pattern: ${JSON.stringify(input.sharedName)}`,
      );
    }
  }

  const readOnly = [
    // The seven S2 system paths (policy.ts:84-91) — no repos/.config here,
    // the agent tree has no repos mount.
    '/bin',
    '/usr',
    '/lib',
    '/proc',
    '/dev/urandom',
    '/etc',
    '/var/log',
  ];
  const readWrite = [
    '/sandbox',
    ...(input.sharedName !== undefined ? [`${SHARED_MOUNT_ROOT}/${input.sharedName}`] : []),
    '/tmp',
    '/dev/null',
    // S3 (/27): /dev/pts MUST be in readWrite for tmux — deny-by-default
    // Landlock otherwise denies posix_openpt and every tmux window fork
    // fails with "fork failed: Permission denied".
    '/dev/pts',
  ];

  // S2 schema constraints (policy.ts:109-125) — asserted fail-loud.
  for (const path of [...readOnly, ...readWrite]) {
    if (!path.startsWith('/')) {
      throw new Error(`composed policy path is not absolute: ${path}`);
    }
    if (path.split('/').includes('..')) {
      throw new Error(`composed policy path contains a .. segment: ${path}`);
    }
  }
  if (readWrite.includes('/')) {
    throw new Error('composed policy grants the filesystem root read-write (S2 schema forbids it)');
  }
  if (readOnly.length + readWrite.length > MAX_TOTAL_PATHS) {
    throw new Error(`composed policy exceeds ${MAX_TOTAL_PATHS} total paths`);
  }
  const total = [...readOnly, ...readWrite];
  if (total.some((path, i) => total.indexOf(path) !== i)) {
    throw new Error('composed policy contains duplicate paths');
  }

  return {
    version: 1,
    filesystem: { readOnly, readWrite },
    landlock: { compatibility: 'hard_requirement' },
    networkPolicies: {},
  };
}
