import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import { testAuthDeps, withSession } from './helpers/auth.js';

const savedReposRoot = process.env.REPOS_ROOT;
const tempRoots: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'repos-'));
  tempRoots.push(root);
  return root;
}

async function cloneDir(root: string, name: string, branch: string) {
  await mkdir(join(root, name, '.git'), { recursive: true });
  await writeFile(join(root, name, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
}

async function worktreeDir(root: string, name: string, branch: string) {
  await mkdir(join(root, name), { recursive: true });
  await writeFile(join(root, name, '.git'), 'gitdir: /elsewhere/real.git\n');
  await writeFile(join(root, name, 'HEAD'), `ref: refs/heads/${branch}\n`);
}

async function bareDir(root: string, name: string, branch: string) {
  await mkdir(join(root, name, 'objects'), { recursive: true });
  await mkdir(join(root, name, 'refs'), { recursive: true });
  await writeFile(join(root, name, 'HEAD'), `ref: refs/heads/${branch}\n`);
}

afterEach(async () => {
  if (savedReposRoot === undefined) {
    delete process.env.REPOS_ROOT;
  } else {
    process.env.REPOS_ROOT = savedReposRoot;
  }
  await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })));
  tempRoots.length = 0;
});

describe('GET /api/repos', () => {
  it('returns 200 with clones and worktrees sorted by name', async () => {
    const root = await makeRoot();
    process.env.REPOS_ROOT = root;
    await cloneDir(root, 'repo-a', 'main');
    await worktreeDir(root, 'repo-b', 'dev');

    const app = await createApp({ auth: await testAuthDeps() });
    const res = await withSession(app)({ method: 'GET', url: '/api/repos' });

    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual([
      { name: 'repo-a', path: '/sandbox/repos/repo-a', defaultBranch: 'main' },
      { name: 'repo-b', path: '/sandbox/repos/repo-b', defaultBranch: 'dev' },
    ]);
  });

  it('lists bare repos, omits defaultBranch for detached HEAD', async () => {
    const root = await makeRoot();
    process.env.REPOS_ROOT = root;
    await bareDir(root, 'bare', 'trunk');
    await mkdir(join(root, 'detached', '.git'), { recursive: true });
    await writeFile(
      join(root, 'detached', '.git', 'HEAD'),
      '0123456789abcdef0123456789abcdef01234567\n',
    );

    const app = await createApp({ auth: await testAuthDeps() });
    const res = await withSession(app)({ method: 'GET', url: '/api/repos' });

    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual([
      { name: 'bare', path: '/sandbox/repos/bare', defaultBranch: 'trunk' },
      { name: 'detached', path: '/sandbox/repos/detached' },
    ]);

    const empty = await makeRoot();
    process.env.REPOS_ROOT = empty;
    const emptyApp = await createApp({ auth: await testAuthDeps() });
    const emptyRes = await withSession(emptyApp)({
      method: 'GET',
      url: '/api/repos',
    });

    expect(emptyRes.statusCode).toBe(200);
    expect(await emptyRes.json()).toEqual([]);
  });

  it('excludes non-repos, empty dirs, hidden dirs and stray files', async () => {
    const root = await makeRoot();
    process.env.REPOS_ROOT = root;
    await mkdir(join(root, 'not-a-repo'), { recursive: true });
    await writeFile(join(root, 'not-a-repo', 'README.md'), 'x\n');
    await mkdir(join(root, 'empty'), { recursive: true });
    await mkdir(join(root, '.config'), { recursive: true });
    await writeFile(join(root, '.config', 'AGENTS.md'), 'central\n');
    await writeFile(join(root, 'stray.txt'), 'x\n');

    const app = await createApp({ auth: await testAuthDeps() });
    const res = await withSession(app)({ method: 'GET', url: '/api/repos' });

    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it('returns 503 naming the root when REPOS_ROOT does not exist', async () => {
    const missing = join(tmpdir(), 'repos-does-not-exist-22');
    process.env.REPOS_ROOT = missing;

    const app = await createApp({ auth: await testAuthDeps() });
    const res = await withSession(app)({ method: 'GET', url: '/api/repos' });

    expect(res.statusCode).toBe(503);
    expect(await res.json()).toEqual({
      error: {
        code: 'repos_root_unavailable',
        message: `repos root not accessible: ${missing}`,
      },
    });
  });

  it('falls back to /sandbox/repos when REPOS_ROOT is unset', async () => {
    delete process.env.REPOS_ROOT;

    const app = await createApp({ auth: await testAuthDeps() });
    const res = await withSession(app)({ method: 'GET', url: '/api/repos' });

    expect(res.statusCode).toBe(503);
    expect(await res.json()).toEqual({
      error: {
        code: 'repos_root_unavailable',
        message: 'repos root not accessible: /sandbox/repos',
      },
    });
  });

  it('401s anonymously', async () => {
    const app = await createApp({ auth: await testAuthDeps() });
    const res = await app.inject({ method: 'GET', url: '/api/repos' });
    expect(res.statusCode).toBe(401);
  });
});
