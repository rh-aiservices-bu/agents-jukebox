export const REPOS_MOUNT_PATH = '/sandbox/repos'; // ADR-002/ADR-003, S4

export interface RepoSummary {
  name: string;
  path: string; // `${REPOS_MOUNT_PATH}/${name}`
  defaultBranch?: string;
}
