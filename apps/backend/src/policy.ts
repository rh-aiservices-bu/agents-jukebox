import { REPOS_MOUNT_PATH } from '@agents-jukebox/shared';

// Re-declared locally (mirrors launch.ts and clone.ts — each route module
// carries its own) so policy.ts stays route-free.
const REPO_NAME_PATTERN = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/;
const REPO_NAME_MAX_LENGTH = 63;
const MAX_TOTAL_PATHS = 256;

/** Local structural shape of the S2-settled sandbox policy. Mirrors the
 *  proto (gen/sandbox_pb.d.ts:14-57 SandboxPolicy, :68-87 FilesystemPolicy,
 *  :98-105 LandlockPolicy) structurally — no SDK import in this module
 *  (single-SDK-import-point, ADR-006 invariant 3: a plain structural
 *  literal is what the raw createSandbox init shape accepts).
 *
 *  Provenance: docs/project/spikes/S2-filesystem-policy-viability.md:54-71
 *  (candidate.yaml verbatim), translated to the proto's camelCase
 *  (`filesystem_policy` → `filesystem`, `read_only` → `readOnly`,
 *  `read_write` → `readWrite`). Backend deltas vs the S2 candidate:
 *  `readOnly` gains `${reposRoot}/.config` (the central per-harness
 *  AGENTS.md dir — prover-unverifiable, S2:233-240; its enforcement
 *  evidence is the live denial matrix, not the prover) and `readWrite`
 *  gains the per-harness state dirs (#68 — each dir is pre-created by the
 *  image; Landlock (landlock.rs) silently skips any policy path missing at
 *  sandbox start, so the image's `/etc/codebox/sandbox-state-dirs`
 *  manifest and `HARNESS_STATE_DIRS` must match exactly).
 *  `includeWorkdir` stays ABSENT: the proto default false is exactly the
 *  S2-verified behavior (S2:85-87) — never emit the key. */
export interface LaunchPolicy {
  version: number; // uint32 in the proto; 1 = the S2-verified revision
  filesystem: {
    readOnly: string[];
    readWrite: string[];
  };
  landlock: {
    compatibility: string; // 'hard_requirement' — a plain string field (sandbox_pb.d.ts:100-104)
  };
}

/** Compose the per-sandbox filesystem policy (#26): pins the working repo
 *  read-write, denies siblings/PVC-root/gateway-internal, keeps `/tmp`,
 *  under `hard_requirement` (fail-closed — S2 shape verbatim).
 *
 *  Pure: no I/O, no clocks, no env reads — unit-testable without the
 *  cluster. Fails loud: throws on any input/output invariant violation.
 *  A throw is a server-side composition bug, not a client error — the
 *  launch route sits the call inside its create try, so the non-SDK catch
 *  arm maps it to a sanitized 500 (CWE-209: the message goes to the server
 *  log only).
 *
 *  `repoName` — the working repo. The launch route already validated it
 *  against the same name pattern/length; compose re-asserts it.
 *  `stateDirs` — the per-harness absolute dirs under `/sandbox` from
 *  `HARNESS_STATE_DIRS` (#68 — pre-created by the image); deduped here,
 *  order-preserving.
 *  `reposRoot` — defaults to `REPOS_MOUNT_PATH` so tests can inject a
 *  tree root without the cluster; the launch route never passes it.
 */
export function composePolicy(
  repoName: string,
  stateDirs: readonly string[],
  reposRoot: string = REPOS_MOUNT_PATH,
): LaunchPolicy {
  if (
    repoName.length === 0 ||
    repoName.length > REPO_NAME_MAX_LENGTH ||
    !REPO_NAME_PATTERN.test(repoName)
  ) {
    throw new Error(`repo name violates the launch name pattern: ${JSON.stringify(repoName)}`);
  }

  // Dedupe state dirs against the rw baseline (order-preserving): a state
  // dir equal to a baseline path (/tmp, /dev/null, /dev/pts) would
  // otherwise appear twice in readWrite and fail the S2 duplicate check.
  const baseline = ['/tmp', '/dev/null', '/dev/pts'];
  const dedupedStateDirs = stateDirs.filter(
    (dir, i) => stateDirs.indexOf(dir) === i && !baseline.includes(dir),
  );

  const readOnly = [
    // The seven S2 system paths (S2:57-64) + the .config extra (S2:233-237).
    '/bin',
    '/usr',
    '/lib',
    '/proc',
    '/dev/urandom',
    '/etc',
    '/var/log',
    `${reposRoot}/.config`,
  ];
  const readWrite = [
    // Pinned repo first, then state dirs (deduped), then the rw baseline.
    `${reposRoot}/${repoName}`,
    ...dedupedStateDirs,
    '/tmp',
    '/dev/null',
    // S3 re-run (2026-10-13): /dev/pts MUST be in readWrite for tmux —
    // deny-by-default Landlock otherwise denies posix_openpt and every
    // tmux window fork fails with the misleading "fork failed: Permission
    // denied" (root-caused in the #27 Step-0 S3 residuals re-run).
    '/dev/pts',
  ];

  // S2 schema constraints (S2:88-90) — asserted fail-loud.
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
  };
}
