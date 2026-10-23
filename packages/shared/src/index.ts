export const REPOS_MOUNT_PATH = '/sandbox/repos'; // ADR-002/ADR-003, S4

export interface RepoSummary {
  name: string;
  path: string; // `${REPOS_MOUNT_PATH}/${name}`
  defaultBranch?: string;
}

export type Harness = 'ccbox' | 'ocbox' | 'qcbox' | 'cxbox' | 'ompbox';

export const HARNESS_NAMES: readonly Harness[] = ['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox'];

// Sandbox naming conventions (issue #45): the shapes the console composes and
// the labels the panel, sweeper and #43/#44 guardrails key on. Documented in
// docs/architecture/overview.md § Sandbox naming conventions; the requestId
// derivations are ADR-008 §2 (clone) / ADR-009 §2 (launch) — never restated.
export const WORKER_LABEL_KEY = 'agents-jukebox.io/launch';
export const CLONE_LABEL_KEY = 'agents-jukebox.io/clone';
// Unbounded on purpose: length is a separate NAME_MAX_LENGTH check at the
// call sites (launch/clone admission, panel routes), not part of the regex.
export const NAME_PATTERN = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/;
export const NAME_MAX_LENGTH = 63;

export function workerSandboxName(harness: Harness, repo: string): string {
  return `${harness}-${repo}`;
}

export function cloneSandboxName(name: string): string {
  return `clone-${name}`;
}

// The CLI each harness image puts on PATH (/usr/local/bin, #68 L2). The term
// bridge starts it inside the tmux session (#69).
export const HARNESS_CLI: Record<Harness, string> = {
  ccbox: 'claude',
  ocbox: 'opencode',
  qcbox: 'qwen',
  cxbox: 'codex',
  ompbox: 'omp',
};

/**
 * Inverse of `workerSandboxName`: `<harness>-<repo>` → parts, else `null`.
 * Harness names contain no `-` (HARNESS_NAMES), so the first `-` splits
 * unambiguously. Returns `null` for anything a launch could not have
 * produced (clone-* sandboxes, ad hoc test names, malformed repo segments) —
 * callers fall back to the legacy behaviour for those names (#69).
 */
export function parseWorkerSandboxName(name: string): { harness: Harness; repo: string } | null {
  const dashIndex = name.indexOf('-');
  if (dashIndex === -1) return null;
  const harness = name.slice(0, dashIndex);
  const repo = name.slice(dashIndex + 1);
  if (!HARNESS_NAMES.includes(harness as Harness)) return null;
  if (repo.length === 0 || repo.length > NAME_MAX_LENGTH || !NAME_PATTERN.test(repo)) return null;
  return { harness: harness as Harness, repo };
}

// Per-harness state dirs each harness needs in `read_write` (#68). Each dir
// is pre-created 0777 in the image and listed in
// `/etc/codebox/sandbox-state-dirs`. Landlock skips any path that does not
// exist at start, so the two lists must match exactly.
export const HARNESS_STATE_DIRS: Record<Harness, readonly string[]> = {
  ccbox: ['/sandbox/.claude'],
  ocbox: [
    '/sandbox/.config/opencode',
    '/sandbox/.local/share/opencode',
    '/sandbox/.local/state/opencode',
    '/sandbox/.cache/opencode',
  ],
  qcbox: ['/sandbox/.qwen'],
  cxbox: ['/sandbox/.codex'],
  ompbox: ['/sandbox/.omp'],
};

// Agent entity and shares (ADR-010, ADR-011, #77).
export * from './agents.js';
export * from './auth.js';
// Per-harness network egress baselines (#71), derived from ccbox's
// firewall-domains*.txt. See network-baselines.ts for provenance and the
// refresh procedure.
export * from './network-baselines.js';
// Terminal bridge protocol constants (#81).
export * from './term.js';
