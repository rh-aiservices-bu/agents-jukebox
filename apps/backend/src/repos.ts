import type { Stats } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';

import { REPOS_MOUNT_PATH, type RepoSummary } from '@agents-jukebox/shared';

const DEFAULT_BRANCH_PATTERN = /^ref: refs\/heads\/(.+)$/;

export async function listRepos(root: string): Promise<RepoSummary[]> {
  const entries = await readdir(root, { withFileTypes: true });

  const repos: RepoSummary[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue; // symlinks and files at the root are not repos
    }
    if (entry.name.startsWith('.')) {
      continue; // hidden dirs (central .config/, .state/, ...)
    }

    const dir = `${root}/${entry.name}`;
    const gitStat = await statPath(`${dir}/.git`);

    let headFile: string | undefined;
    if (gitStat?.isDirectory()) {
      // normal clone
      headFile = `${dir}/.git/HEAD`;
    } else if (gitStat?.isFile()) {
      // git worktree: .git is a file pointing at the real gitdir (ADR-003)
      headFile = `${dir}/HEAD`;
    } else {
      // bare-repo layout: HEAD file + objects/ + refs/
      const [head, objects, refs] = await Promise.all([
        statPath(`${dir}/HEAD`),
        statPath(`${dir}/objects`),
        statPath(`${dir}/refs`),
      ]);
      if (head?.isFile() && objects?.isDirectory() && refs?.isDirectory()) {
        headFile = `${dir}/HEAD`;
      }
    }

    if (!headFile) {
      continue; // not a repo (also excludes empty dirs — no .git)
    }

    const defaultBranch = await defaultBranchOf(headFile);
    repos.push({
      name: entry.name,
      path: `${REPOS_MOUNT_PATH}/${entry.name}`,
      ...(defaultBranch !== undefined ? { defaultBranch } : {}),
    });
  }

  return repos.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

async function statPath(path: string): Promise<Stats | undefined> {
  try {
    return await stat(path);
  } catch {
    return undefined;
  }
}

async function defaultBranchOf(headFile: string): Promise<string | undefined> {
  try {
    const head = (await readFile(headFile, 'utf8')).trim();
    const match = DEFAULT_BRANCH_PATTERN.exec(head);
    return match?.[1];
  } catch {
    return undefined; // detached HEAD, unreadable file — omit, never fail the list
  }
}
