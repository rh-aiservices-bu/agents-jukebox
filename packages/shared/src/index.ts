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

export * from './auth.js';
// Per-harness network egress baselines (#71), derived from ccbox's
// firewall-domains*.txt. See network-baselines.ts for provenance and the
// refresh procedure.
export * from './network-baselines.js';
