export const REPOS_MOUNT_PATH = '/sandbox/repos'; // ADR-002/ADR-003, S4

export interface RepoSummary {
  name: string;
  path: string; // `${REPOS_MOUNT_PATH}/${name}`
  defaultBranch?: string;
}

export type Harness = 'ccbox' | 'ocbox' | 'qcbox' | 'cxbox' | 'ompbox';

export const HARNESS_NAMES: readonly Harness[] = ['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox'];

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
