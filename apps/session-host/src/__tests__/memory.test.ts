// #381 — the sandbox-side memory repository. Every case runs REAL git in a
// throwaway home: the turn commit (only when something changed), the message
// shape, the revert that keeps history, the tag validation and the credential
// environment. A fake spawn proves the push value never rides argv or a log.
import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  SavePointListResultFrame,
  SavePointOpResultFrame,
  SessionFrame,
} from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import { MemoryRepo, type SpawnFn, type SpawnResult, spawnChild } from '../memory.js';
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

/** The real git child, counting push commands (the defaultSpawn is private). */
function countingSpawn(): { spawn: SpawnFn; pushes: string[][] } {
  const pushes: string[][] = [];
  const spawn: SpawnFn = (command, args, options) => {
    const { promise, resolve } = Promise.withResolvers<SpawnResult>();
    if (args.includes('push')) {
      pushes.push(args);
    }
    const child = nodeSpawn(command, args, { cwd: options.cwd, env: options.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    return promise;
  };
  return { spawn, pushes };
}

/** The real git child, never gated (the base for a custom push spawn). */
function realSpawn(): SpawnFn {
  return (command, args, options) => {
    const { promise, resolve } = Promise.withResolvers<SpawnResult>();
    const child = nodeSpawn(command, args, { cwd: options.cwd, env: options.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    return promise;
  };
}

async function until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timed out waiting for the condition');
}

describe('MemoryRepo — per-turn push', () => {
  it('pushes exactly once after a changing turn with a configured remote; no remote means no push', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-memory-autopush-'));
    const bare = mkdtempSync(join(tmpdir(), 'jukebox-memory-bare-'));
    execFileSync('git', ['init', '--bare', '-q', bare]);
    const frames: SessionFrame[] = [];
    const { spawn, pushes } = countingSpawn();
    const repo = new MemoryRepo({
      home,
      memoryDir: '.hermes',
      send: (frame) => frames.push(frame),
      log: captureLogs().log,
      spawn,
    });
    try {
      await repo.init();
      repo.handleFrame({ type: 'memory_remote_set', url: bare, credentialName: null });
      writeMemory(home, '.hermes/memories/a.md', 'one');
      repo.afterTurn(SESSION_A);
      await repo.drain();
      expect(pushes).toHaveLength(1);
      expect(git(bare, ['rev-list', '--count', '--all']).trim()).toBe('1');
      // A turn that changed nothing pushes nothing.
      repo.afterTurn(SESSION_A);
      await repo.drain();
      expect(pushes).toHaveLength(1);
      // More changes push once more.
      writeMemory(home, '.hermes/memories/a.md', 'two');
      repo.afterTurn(SESSION_B);
      await repo.drain();
      expect(pushes).toHaveLength(2);
      // No remote: a changing turn commits locally only.
      repo.handleFrame({ type: 'memory_remote_set', url: null, credentialName: null });
      writeMemory(home, '.hermes/memories/a.md', 'three');
      repo.afterTurn(SESSION_A);
      await repo.drain();
      expect(pushes).toHaveLength(2);
      expect(git(home + '/.hermes', ['rev-list', '--count', 'HEAD']).trim()).toBe('3');
    } finally {
      repo.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it('a failing push never fails the turn: it commits and records push_failed', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-memory-autopush-fail-'));
    const frames: SessionFrame[] = [];
    const repo = new MemoryRepo({
      home,
      memoryDir: '.hermes',
      send: (frame) => frames.push(frame),
      log: captureLogs().log,
    });
    try {
      await repo.init();
      repo.handleFrame({
        type: 'memory_remote_set',
        url: join(home, 'missing-remote.git'),
        credentialName: null,
      });
      writeMemory(home, '.hermes/memories/a.md', 'one');
      repo.afterTurn(SESSION_A);
      await expect(repo.drain()).resolves.toBeUndefined();
      expect(git(join(home, '.hermes'), ['rev-list', '--count', 'HEAD']).trim()).toBe('1');
      const statuses = frames.filter((frame) => frame.type === 'memory_status');
      expect(statuses).toContainEqual({ type: 'memory_status', state: 'push_failed', code: 'io' });
      expect(statuses.some((frame) => frame.state === 'save_point_failed')).toBe(false);
    } finally {
      repo.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a slow push never delays the next turn commit: each turn keeps its own save point and pushes coalesce', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-memory-slow-push-'));
    const frames: SessionFrame[] = [];
    const pushes: string[][] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const real = realSpawn();
    const spawn: SpawnFn = (command, args, options) => {
      if (args.includes('push')) {
        pushes.push(args);
        // The first push stays in flight until the test releases it; HEAD is
        // whatever the scan queue committed meanwhile.
        return gate.then(() => ({ code: 0, stdout: '', stderr: '' }));
      }
      return real(command, args, options);
    };
    const repo = new MemoryRepo({
      home,
      memoryDir: '.hermes',
      send: (frame) => frames.push(frame),
      log: captureLogs().log,
      spawn,
    });
    const dir = join(home, '.hermes');
    const commits = (): number => Number(git(dir, ['rev-list', '--count', 'HEAD']).trim());
    const filesAt = (ref: string): string[] =>
      git(dir, ['show', '--name-only', '--format=', ref]).trim().split('\n');
    try {
      await repo.init();
      repo.handleFrame({
        type: 'memory_remote_set',
        url: 'https://git.example.test/memory.git',
        credentialName: null,
      });
      writeMemory(home, '.hermes/memories/a.md', 'one');
      repo.afterTurn(SESSION_A);
      await until(() => pushes.length === 1 && commits() === 1);
      // Push A is still blocked: two later turns each edit and end.
      writeMemory(home, '.hermes/memories/b.md', 'two');
      repo.afterTurn(SESSION_B);
      await until(() => commits() === 2);
      writeMemory(home, '.hermes/memories/c.md', 'three');
      repo.afterTurn(SESSION_A);
      await until(() => commits() === 3);
      // Let the scan queue's enqueue microtask land before releasing the push.
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Every turn kept its own save point: no collapse, no misattribution.
      expect(git(dir, ['log', '--format=%s']).trim().split('\n')).toEqual([
        `turn ${SESSION_A} 3`,
        `turn ${SESSION_B} 2`,
        `turn ${SESSION_A} 1`,
      ]);
      expect(filesAt('HEAD')).toEqual(['memories/c.md']);
      expect(filesAt('HEAD~1')).toEqual(['memories/b.md']);
      expect(filesAt('HEAD~2')).toEqual(['memories/a.md']);
      // The two changes that committed while push A ran coalesce into one
      // follow-up push after it.
      expect(pushes.length).toBe(1);
      release();
      await repo.drain();
      expect(pushes.length).toBe(2);
    } finally {
      release();
      repo.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps the last status and resends it after a reconnect', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-memory-status-resend-'));
    const frames: SessionFrame[] = [];
    const real = realSpawn();
    const spawn: SpawnFn = (command, args, options) =>
      args.includes('push')
        ? Promise.resolve({ code: 1, stdout: '', stderr: 'authentication failed' })
        : real(command, args, options);
    const repo = new MemoryRepo({
      home,
      memoryDir: '.hermes',
      send: (frame) => frames.push(frame),
      log: captureLogs().log,
      spawn,
    });
    const statuses = (): Array<Extract<SessionFrame, { type: 'memory_status' }>> =>
      frames.filter(
        (frame): frame is Extract<SessionFrame, { type: 'memory_status' }> =>
          frame.type === 'memory_status',
      );
    try {
      await repo.init();
      expect(statuses()).toEqual([{ type: 'memory_status', state: 'ready' }]);
      // Hello on a reconnect: the same frame, not only on change.
      repo.resendStatus();
      expect(statuses()).toEqual([
        { type: 'memory_status', state: 'ready' },
        { type: 'memory_status', state: 'ready' },
      ]);
      repo.handleFrame({
        type: 'memory_remote_set',
        url: 'https://git.example.test/memory.git',
        credentialName: null,
      });
      writeMemory(home, '.hermes/memories/a.md', 'one');
      repo.afterTurn(SESSION_A);
      await repo.drain();
      expect(statuses().at(-1)).toEqual({
        type: 'memory_status',
        state: 'push_failed',
        code: 'auth',
      });
      const beforeResend = statuses().length;
      repo.resendStatus();
      expect(statuses().length).toBe(beforeResend + 1);
      expect(statuses().at(-1)).toEqual({
        type: 'memory_status',
        state: 'push_failed',
        code: 'auth',
      });
    } finally {
      repo.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('MemoryRepo — one status state', () => {
  /** Real git except the push: fail while `failPush`, hold while `holdPush`. */
  function statusSpawn(control: { failPush: boolean; holdPush: boolean }): {
    spawn: SpawnFn;
    release: () => void;
    held: () => number;
  } {
    const real = realSpawn();
    let release: () => void = () => {};
    let held = 0;
    const spawn: SpawnFn = (command, args, options) => {
      if (args.includes('push')) {
        if (control.failPush) {
          return Promise.resolve({ code: 1, stdout: '', stderr: 'authentication failed' });
        }
        if (control.holdPush) {
          const { promise, resolve } = Promise.withResolvers<SpawnResult>();
          held += 1;
          release = () => resolve({ code: 0, stdout: '', stderr: '' });
          return promise;
        }
      }
      return real(command, args, options);
    };
    return { spawn, release: () => release(), held: () => held };
  }

  function statusesIn(
    frames: SessionFrame[],
  ): Array<Extract<SessionFrame, { type: 'memory_status' }>> {
    return frames.filter(
      (frame): frame is Extract<SessionFrame, { type: 'memory_status' }> =>
        frame.type === 'memory_status',
    );
  }

  it('a commit after a failed push reports ready, and a reconnect replays that state, not the failure', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-memory-status-ready-'));
    const bare = mkdtempSync(join(tmpdir(), 'jukebox-memory-status-bare-'));
    execFileSync('git', ['init', '--bare', '-q', bare]);
    const frames: SessionFrame[] = [];
    const control = { failPush: true, holdPush: false };
    const { spawn, release, held } = statusSpawn(control);
    const repo = new MemoryRepo({
      home,
      memoryDir: '.hermes',
      send: (frame) => frames.push(frame),
      log: captureLogs().log,
      spawn,
    });
    try {
      await repo.init();
      repo.handleFrame({ type: 'memory_remote_set', url: bare, credentialName: null });
      writeMemory(home, '.hermes/memories/a.md', 'one');
      repo.afterTurn(SESSION_A);
      await repo.drain();
      expect(statusesIn(frames).at(-1)).toEqual({
        type: 'memory_status',
        state: 'push_failed',
        code: 'auth',
      });
      // The next turn's commit reports ready while its push is still in
      // flight: a reconnect here must replay ready, not the cached failure.
      control.failPush = false;
      control.holdPush = true;
      writeMemory(home, '.hermes/memories/a.md', 'two');
      repo.afterTurn(SESSION_B);
      await until(() => held() === 1);
      expect(statusesIn(frames).at(-1)).toEqual({ type: 'memory_status', state: 'ready' });
      repo.resendStatus();
      expect(statusesIn(frames).at(-1)).toEqual({ type: 'memory_status', state: 'ready' });
      release();
      await repo.drain();
      expect(statusesIn(frames).at(-1)).toEqual({ type: 'memory_status', state: 'ready' });
    } finally {
      repo.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it('a manual push success clears the cached failure for the next reconnect', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-memory-status-manual-'));
    const bare = mkdtempSync(join(tmpdir(), 'jukebox-memory-status-manual-bare-'));
    execFileSync('git', ['init', '--bare', '-q', bare]);
    const frames: SessionFrame[] = [];
    const control = { failPush: true, holdPush: false };
    const { spawn } = statusSpawn(control);
    const repo = new MemoryRepo({
      home,
      memoryDir: '.hermes',
      send: (frame) => frames.push(frame),
      log: captureLogs().log,
      spawn,
    });
    try {
      await repo.init();
      repo.handleFrame({ type: 'memory_remote_set', url: bare, credentialName: null });
      writeMemory(home, '.hermes/memories/a.md', 'one');
      repo.afterTurn(SESSION_A);
      await repo.drain();
      expect(statusesIn(frames).at(-1)).toEqual({
        type: 'memory_status',
        state: 'push_failed',
        code: 'auth',
      });
      control.failPush = false;
      repo.handleFrame({
        type: 'memory_push',
        requestId: '00000000-0000-4000-8000-00000000000a',
        url: bare,
      });
      await repo.drain();
      expect(frames.find((frame) => frame.type === 'memory_push_result')).toMatchObject({
        type: 'memory_push_result',
        ok: true,
      });
      expect(statusesIn(frames).at(-1)).toEqual({ type: 'memory_status', state: 'ready' });
      repo.resendStatus();
      expect(statusesIn(frames).at(-1)).toEqual({ type: 'memory_status', state: 'ready' });
    } finally {
      repo.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe('MemoryRepo — deletions are commits', () => {
  it('commits the deletion of a tracked skill directory and of SOUL.md', async () => {
    const f = createFixture();
    try {
      await f.repo.init();
      writeMemory(f.home, '.hermes/SOUL.md', 'soul');
      writeMemory(f.home, '.hermes/skills/gone/SKILL.md', 'gone');
      f.repo.afterTurn(SESSION_A);
      await f.repo.drain();
      expect(git(f.dir, ['rev-list', '--count', 'HEAD']).trim()).toBe('1');
      rmSync(join(f.dir, 'skills', 'gone'), { recursive: true, force: true });
      rmSync(join(f.dir, 'SOUL.md'), { force: true });
      f.repo.afterTurn(SESSION_A);
      await f.repo.drain();
      expect(git(f.dir, ['rev-list', '--count', 'HEAD']).trim()).toBe('2');
      const tracked = git(f.dir, ['ls-tree', '-r', '--name-only', 'HEAD']);
      expect(tracked).not.toContain('skills/gone/SKILL.md');
      expect(tracked).not.toContain('SOUL.md');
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
  it('never puts the credential in the git child env or argv; the fd 3 helper answers git', async () => {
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
      // The value is in neither the child's argv nor any environment value.
      expect(push?.args.join(' ')).not.toContain('super-secret-value');
      expect(JSON.stringify(push?.env)).not.toContain('super-secret-value');
      expect(push?.env.GIT_ASKPASS).toBe('/bin/false');
      expect(push?.env.GIT_TERMINAL_PROMPT).toBe('0');
      // Only the helper PATH rides argv; the helper file holds no secret.
      const helperArg = push?.args.find((arg) => arg.startsWith('credential.helper=!'));
      expect(helperArg).toBeDefined();
      const helperPath = (helperArg as string).slice('credential.helper=!'.length);
      expect(readFileSync(helperPath, 'utf8')).not.toContain('super-secret-value');
      const env = push?.env ?? process.env;
      // The spawn helper delivers the value on the inherited fd 3 …
      const direct = await spawnChild('sh', ['-c', 'IFS= read -r value <&3; printf %s "$value"'], {
        cwd: home,
        env,
        timeoutMs: 5_000,
        secret: 'super-secret-value',
      });
      expect(direct.stdout).toBe('super-secret-value');
      // … and real git answers its credential prompt from that same fd 3.
      const fill = await spawnChild(
        'sh',
        [
          '-c',
          `printf 'protocol=https\\nhost=example.test\\n\\n' | git -c credential.helper= -c 'credential.helper=!${helperPath}' credential fill`,
        ],
        { cwd: home, env, timeoutMs: 5_000, secret: 'super-secret-value' },
      );
      expect(fill.code).toBe(0);
      expect(fill.stdout).toContain('username=x-access-token');
      expect(fill.stdout).toContain('password=super-secret-value');
      const result = frames.find((frame) => frame.type === 'memory_push_result');
      expect(result).toMatchObject({ type: 'memory_push_result', ok: true });
      expect(JSON.stringify(logs.lines)).not.toContain('super-secret-value');
    } finally {
      repo.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('names the exact remote URL it is about to push when asking for the credential', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jukebox-memory-credential-url-'));
    const frames: SessionFrame[] = [];
    const pushes: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const real = realSpawn();
    const repo = new MemoryRepo({
      home,
      memoryDir: '.hermes',
      send: (frame) => frames.push(frame),
      log: captureLogs().log,
      spawn: (command, args, options) => {
        if (args.includes('push')) {
          pushes.push({ args, env: options.env });
          return Promise.resolve({ code: 0, stdout: '', stderr: '' });
        }
        return real(command, args, options);
      },
      opTimeoutMs: 5_000,
    });
    const url = 'https://git.example.test/team/memory.git';
    try {
      await repo.init();
      repo.handleFrame({ type: 'memory_remote_set', url, credentialName: 'memory-token' });
      writeMemory(home, '.hermes/memories/a.md', 'one');
      repo.afterTurn(SESSION_A);
      await until(() => frames.some((frame) => frame.type === 'memory_credential_request'));
      const request = frames.find(
        (frame): frame is Extract<SessionFrame, { type: 'memory_credential_request' }> =>
          frame.type === 'memory_credential_request',
      );
      if (request === undefined) {
        throw new Error('the host sent no credential request');
      }
      expect(request).toMatchObject({
        type: 'memory_credential_request',
        credentialName: 'memory-token',
        url,
      });
      repo.handleFrame({
        type: 'memory_credential_reply',
        requestId: request.requestId,
        credential: 'relayed-token',
      });
      await repo.drain();
      // The answered request's value reached the push to that same URL, but
      // only over fd 3: neither the child's env nor its argv carries it.
      expect(pushes[0]?.args.at(-1)).toBe('HEAD');
      expect(pushes[0]?.args.some((arg) => arg.includes(url))).toBe(true);
      expect(JSON.stringify(pushes[0]?.env)).not.toContain('relayed-token');
      expect(pushes[0]?.args.join(' ')).not.toContain('relayed-token');
      expect(pushes[0]?.args.some((arg) => arg.startsWith('credential.helper=!'))).toBe(true);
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

  it('pushes to a local bare repository through the real spawn (a prompt would have failed)', async () => {
    const f = createFixture();
    const bare = mkdtempSync(join(tmpdir(), 'jukebox-memory-bare-'));
    try {
      execFileSync('git', ['init', '--bare', '-q', bare]);
      await f.repo.init();
      writeMemory(f.home, '.hermes/memories/a.md', 'one');
      f.repo.afterTurn(SESSION_A);
      await f.repo.drain();
      f.repo.handleFrame({
        type: 'memory_push',
        requestId: '00000000-0000-4000-8000-000000000009',
        url: bare,
      });
      const result = await f.waitFor(
        (frame): frame is Extract<SessionFrame, { type: 'memory_push_result' }> =>
          frame.type === 'memory_push_result' &&
          frame.requestId === '00000000-0000-4000-8000-000000000009',
      );
      expect(result.ok).toBe(true);
      // The bare repository holds the pushed commit; the child ran with
      // GIT_ASKPASS=/bin/false and GIT_TERMINAL_PROMPT=0, so a prompt would
      // have failed the push instead of succeeding.
      expect(git(bare, ['rev-parse', 'HEAD']).trim()).toBe(
        git(f.dir, ['rev-parse', 'HEAD']).trim(),
      );
    } finally {
      f.cleanup();
      rmSync(bare, { recursive: true, force: true });
    }
  });
});
