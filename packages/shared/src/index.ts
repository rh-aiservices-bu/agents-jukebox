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

// Per-harness state dirs each harness needs in `read_write` (S2:136-149 — dirs
// do not pre-exist on the k8s path; #26 also needs the pinned repo + /tmp for
// tmux sockets + /dev/null + the .config read-only entry, S2:233-237).
export const HARNESS_STATE_DIRS: Record<Harness, readonly string[]> = {
  ccbox: ['/sandbox/.claude'], // S8:104 — ANTHROPIC_API_KEY, ~/.claude
  ocbox: ['/sandbox/.local/share/opencode'], // S8:105 — auth.json at ~/.local/share/opencode
  qcbox: ['/sandbox/.qwen'], // S8:106 — oauth_creds.json at ~/.qwen
  cxbox: ['/sandbox/.codex'], // S8:107 — CODEX_AUTH_* env; dir inferred [INFERENCE]
  ompbox: ['/sandbox/.omp/agent'], // S8:108 — ~/.omp/agent/.env
};

export * from './auth.js';
// Per-harness network egress baselines (#71), derived from ccbox's
// firewall-domains*.txt. See network-baselines.ts for provenance and the
// refresh procedure.
export * from './network-baselines.js';
