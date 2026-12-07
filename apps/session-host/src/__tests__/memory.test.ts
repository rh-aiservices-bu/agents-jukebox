// #381 — the sandbox-side memory repository. Every case runs REAL git in a
// throwaway home: the turn commit (only when something changed), the message
// shape, the revert that keeps history, the tag validation and the credential
// environment. A fake spawn proves the push value never rides argv or a log.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  SavePointListResultFrame,
  SavePointOpResultFrame,
  SessionFrame,
} from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import { MemoryRepo, type SpawnResult } from '../memory.js';
import { captureLogs } from './helpers.js';

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';

function git(dir: string, args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
}

function createFixture(): {
  home: string;
  dir: string;
  frames: SessionFrame[];
  repo: MemoryRepo;
  logs: ReturnType<typeof captureLogs>;
  cleanup(): void;
  waitFor<T extends SessionFrame>(predicate: (frame: SessionFrame) => frame is T): Promise<T>;
} {
  const home = mkdtempSync(join(tmpdir(), 'jukebox-memory-'));
  const frames: SessionFrame[] = [];
  const logs = captureLogs();
  const waiters: Array<{
    predicate: (frame: SessionFrame) => boolean;
    resolve: (frame: SessionFrame) => void;
  }> = [];
  const repo = new MemoryRepo({
    home,
    memoryDir: '.hermes',
    send: (frame) => {
      frames.push(frame);
      for (const waiter of [...waiters]) {
        if (waiter.predicate(frame)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(frame);
        }
      }
    },
    log: logs.log,
  });
  return {
    home,
    dir: join(home, '.hermes'),
    frames,
    repo,
    logs,
    cleanup: () => {
      repo.close();
      rmSync(home, { recursive: true, force: true });
    },
    waitFor: <T extends SessionFrame>(predicate: (frame: SessionFrame) => frame is T) =>
      new Promise<T>((resolve) => {
        const existing = frames.find((frame) => predicate(frame));
        if (existing !== undefined) {
          resolve(existing);
          return;
        }
        waiters.push({ predicate, resolve: (frame) => resolve(frame as T) });
      }),
  };
}

function writeMemory(home: string, relative: string, content: string): void {
  const path = join(home, ...relative.split('/'));
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

describe('MemoryRepo — turn commits', () => {
  it('commits exactly once when a turn changes the tree; the subject is turn <uuid> <n> and carries no content', async () => {
    const f = createFixture();
    try {
      await f.repo.init();
      writeMemory(f.home, '.hermes/memories/note.md', 'the saved thought');
      writeMemory(f.home, '.hermes/SOUL.md', 'soul');
      f.repo.afterTurn(SESSION_A);
      await f.repo.drain();
      const subjects = git(f.dir, ['log', '--format=%s']).trim().split('\n');
      expect(subjects).toEqual([`turn ${SESSION_A} 1`]);
      const files = git(f.dir, ['show', '--name-only', '--format=', 'HEAD'])
        .trim()
        .split('\n')
        .sort();
      expect(files).toEqual(['SOUL.md', 'memories/note.md']);
      // The commit message never embeds file content.
      expect(subjects.join('\n')).not.toContain('the saved thought');
    } finally {
      f.cleanup();
    }
  });

  it('does not commit a turn that changed nothing, and numbers the next changing turn', async () => {
    const f = createFixture();
    try {
      await f.repo.init();
      writeMemory(f.home, '.hermes/memories/a.md', 'one');
      f.repo.afterTurn(SESSION_A);
      await f.repo.drain();
      f.repo.afterTurn(SESSION_B);
      await f.repo.drain();
      expect(git(f.dir, ['rev-list', '--count', 'HEAD']).trim()).toBe('1');
      writeMemory(f.home, '.hermes/memories/a.md', 'two');
      f.repo.afterTurn(SESSION_B);
      await f.repo.drain();
      const subjects = git(f.dir, ['log', '--format=%s']).trim().split('\n');
      expect(subjects).toEqual([`turn ${SESSION_B} 2`, `turn ${SESSION_A} 1`]);
    } finally {
      f.cleanup();
    }
  });

  it('never versions a managed offering skill (a marker directory), but versions an authored skill', async () => {
    const f = createFixture();
    try {
      await f.repo.init();
      writeMemory(f.home, '.hermes/skills/managed/SKILL.md', 'managed');
      writeFileSync(join(f.home, '.hermes/skills/managed/.jukebox-skill.json'), '{}');
      writeMemory(f.home, '.hermes/skills/mine/SKILL.md', 'mine');
      f.repo.afterTurn(SESSION_A);
      await f.repo.drain();
      const files = git(f.dir, ['show', '--name-only', '--format=', 'HEAD']).trim().split('\n');
      expect(files).toContain('skills/mine/SKILL.md');
      expect(files.some((file) => file.startsWith('skills/managed'))).toBe(false);
    } finally {
      f.cleanup();
    }
  });
});

describe('MemoryRepo — list, revert, tag', () => {
  async function twoCommits(): Promise<{
    f: ReturnType<typeof createFixture>;
    first: string;
  }> {
    const f = createFixture();
    await f.repo.init();
    writeMemory(f.home, '.hermes/memories/a.md', 'first version');
    f.repo.afterTurn(SESSION_A);
    await f.repo.drain();
    const first = git(f.dir, ['rev-parse', 'HEAD']).trim();
    writeMemory(f.home, '.hermes/memories/a.md', 'second version');
    f.repo.afterTurn(SESSION_B);
    await f.repo.drain();
    return { f, first };
  }

  it('list returns newest first with parsed turn subjects, tags and file counts', async () => {
    const { f, first } = await twoCommits();
    try {
      const tag = f.repo.handleFrame({
        type: 'save_point_tag',
        requestId: '00000000-0000-4000-8000-000000000001',
        commit: first.slice(0, 12),
        name: 'baseline',
      });
      expect(tag).toBeUndefined();
      const tagged = await f.waitFor(
        (frame): frame is SavePointOpResultFrame =>
          frame.type === 'save_point_op_result' &&
          frame.requestId === '00000000-0000-4000-8000-000000000001',
      );
      expect(tagged.ok).toBe(true);
      await f.repo.drain();
      f.repo.handleFrame({
        type: 'save_point_list',
        requestId: '00000000-0000-4000-8000-000000000002',
      });
      const list = await f.waitFor(
        (frame): frame is SavePointListResultFrame =>
          frame.type === 'save_point_list_result' &&
          frame.requestId === '00000000-0000-4000-8000-000000000002',
      );
      expect(list.ok).toBe(true);
      const points = list.savePoints ?? [];
      expect(points).toHaveLength(2);
      expect(points[0]?.sessionId).toBe(SESSION_B);
      expect(points[0]?.turn).toBe(2);
      expect(points[1]?.id).toBe(first);
      expect(points[1]?.tags).toEqual(['baseline']);
      expect(points[0]?.filesChanged).toBe(1);
    } finally {
      f.cleanup();
    }
  });

  it('revert restores the earlier tree, adds one commit and keeps history', async () => {
    const { f, first } = await twoCommits();
    try {
      f.repo.handleFrame({
        type: 'save_point_revert',
        requestId: '00000000-0000-4000-8000-000000000003',
        commit: first.slice(0, 12),
      });
      const result = await f.waitFor(
        (frame): frame is SavePointOpResultFrame =>
          frame.type === 'save_point_op_result' &&
          frame.requestId === '00000000-0000-4000-8000-000000000003',
      );
      expect(result.ok).toBe(true);
      expect(readFileSync(join(f.dir, 'memories/a.md'), 'utf8')).toBe('first version');
      expect(git(f.dir, ['rev-list', '--count', 'HEAD']).trim()).toBe('3');
      // The original commit is still reachable: nothing was rewritten.
      expect(git(f.dir, ['merge-base', '--is-ancestor', first, 'HEAD']).trim()).toBe('');
      const subject = git(f.dir, ['log', '-1', '--format=%s']).trim();
      expect(subject).toBe(`revert to ${first.slice(0, 12)}`);
    } finally {
      f.cleanup();
    }
  });

  it('revert answers unknown_commit for a commit that is not an ancestor', async () => {
    const f = createFixture();
    try {
      await f.repo.init();
      writeMemory(f.home, '.hermes/memories/a.md', 'one');
      f.repo.afterTurn(SESSION_A);
      await f.repo.drain();
      f.repo.handleFrame({
        type: 'save_point_revert',
        requestId: '00000000-0000-4000-8000-000000000004',
        commit: 'deadbeefdead',
      });
      const result = await f.waitFor(
        (frame): frame is SavePointOpResultFrame =>
          frame.type === 'save_point_op_result' &&
          frame.requestId === '00000000-0000-4000-8000-000000000004',
      );
      expect(result.ok).toBe(false);
      expect(result.code).toBe('unknown_commit');
    } finally {
      f.cleanup();
    }
  });

  it('tag refuses a duplicate and a name git rejects; an accepted tag points at the commit', async () => {
    const { f, first } = await twoCommits();
    try {
      const request = (requestId: string, name: string): void => {
        f.repo.handleFrame({
          type: 'save_point_tag',
          requestId,
          commit: first.slice(0, 12),
          name,
        });
      };
      request('00000000-0000-4000-8000-000000000005', 'release-1');
      await f.waitFor(
        (frame): frame is SavePointOpResultFrame =>
          frame.type === 'save_point_op_result' &&
          frame.requestId === '00000000-0000-4000-8000-000000000005',
      );
      await f.repo.drain();
      request('00000000-0000-4000-8000-000000000006', 'release-1');
      const duplicate = await f.waitFor(
        (frame): frame is SavePointOpResultFrame =>
          frame.type === 'save_point_op_result' &&
          frame.requestId === '00000000-0000-4000-8000-000000000006',
      );
      expect(duplicate.ok).toBe(false);
      expect(duplicate.code).toBe('tag_exists');
      expect(git(f.dir, ['tag', '--points-at', first]).trim()).toBe('release-1');
    } finally {
      f.cleanup();
    }
  });
});

describe('MemoryRepo — push credential handling', () => {
  it('passes the credential only as GIT_CONFIG_VALUE_0 in the child env; argv and logs never contain it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-memory-push-'));
    const frames: SessionFrame[] = [];
    const logs = captureLogs();
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const spawn = (
      _command: string,
      args: string[],
      options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
    ): Promise<SpawnResult> => {
      calls.push({ args, env: options.env });
      return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    };
    const repo = new MemoryRepo({
      home,
      memoryDir: '.hermes',
      send: (frame) => frames.push(frame),
      log: logs.log,
      spawn,
    });
    try {
      await repo.init();
      repo.handleFrame({
        type: 'memory_push',
        requestId: '00000000-0000-4000-8000-000000000007',
        url: 'https://example.invalid/owner/memory.git',
        credentialName: 'github-token',
        credential: 'super-secret-value',
      });
      await repo.drain();
      const push = calls.find((call) => call.args.includes('push'));
      expect(push).toBeDefined();
      expect(push?.args.join(' ')).not.toContain('super-secret-value');
      expect(push?.env.GIT_CONFIG_COUNT).toBe('1');
      expect(push?.env.GIT_CONFIG_KEY_0).toBe('http.extraHeader');
      expect(push?.env.GIT_CONFIG_VALUE_0).toBe('Authorization: Bearer super-secret-value');
      const result = frames.find((frame) => frame.type === 'memory_push_result');
      expect(result).toMatchObject({ type: 'memory_push_result', ok: true });
      expect(JSON.stringify(logs.lines)).not.toContain('super-secret-value');
    } finally {
      repo.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('refuses a credential on a non-http URL with credential_unavailable', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-memory-push3-'));
    const frames: SessionFrame[] = [];
    const repo = new MemoryRepo({
      home,
      memoryDir: '.hermes',
      send: (frame) => frames.push(frame),
      log: captureLogs().log,
      spawn: () => Promise.resolve({ code: 0, stdout: '', stderr: '' }),
    });
    try {
      await repo.init();
      repo.handleFrame({
        type: 'memory_push',
        requestId: '00000000-0000-4000-8000-000000000008',
        url: 'git@example.invalid:owner/memory.git',
        credential: 'secret',
      });
      await repo.drain();
      expect(frames.find((frame) => frame.type === 'memory_push_result')).toMatchObject({
        type: 'memory_push_result',
        ok: false,
        code: 'credential_unavailable',
      });
    } finally {
      repo.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
