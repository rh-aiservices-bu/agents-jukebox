// Sandbox-side memory repository (#381, M27 item 27.4). `$HERMES_HOME`
// (`/sandbox/home/.hermes`) is one git repository; the console lists its
// commits ("save points"), reverts to one without rewriting history, tags one
// and optionally pushes it to a plain git remote.
//
// Rules implemented here:
// - one promise chain serialises every git command (the FileService pattern);
// - fixed committer identity via `-c user.name/-c user.email`, never `git
//   config`; the message is `turn <sessionId> <n>` and NEVER carries content;
// - managed offering skills live INSIDE `$HERMES_HOME/skills` (#368): a turn
//   commit stages only real, marker-less directories there, so a pinned skill
//   revision is not versioned with the agent's own memory; `skills/.jukebox/`
//   is ignored by the image's .gitignore;
// - a push credential reaches the git child only over an inherited pipe
//   (stdio fd 3) that a private credential-helper script reads to answer git's
//   credential prompt; the value never rides an environment variable, argv, a
//   file, a log line or the console DB (invariant 3);
// - invariant 9: no file content, no stderr text (which can embed the URL) and
//   no path beyond the fixed memory dir ever reaches a log line.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import {
  type MemoryPushErrorCode,
  parseSavePointSubject,
  type SavePoint,
  type SavePointErrorCode,
  type SessionFrame,
  savePointSubject,
} from '@agents-jukebox/shared';

import type { Logger } from './log.js';

/** The console's metadata wait; a push gets its own, longer bound. */
export const MEMORY_OP_TIMEOUT_MS = 15_000;
export const MEMORY_PUSH_TIMEOUT_MS = 120_000;
/** One git command's stdout/stderr bound; a git log of 500 commits is small. */
const GIT_OUTPUT_MAX_BYTES = 8 * 1024 * 1024;

export const MEMORY_GITIGNORE = [
  'state.db*',
  'logs/',
  'cache/',
  'sessions/',
  'auth.lock',
  '.update_check',
  'context_length_cache.yaml',
  '*.lock',
  'pairing/',
  'image_cache/',
  'audio_cache/',
  'hooks/',
  'skills/.jukebox/',
  '',
].join('\n');

const SKILL_MARKER = '.jukebox-skill.json';
const COMMIT_NAME = 'Jukebox';
const COMMIT_EMAIL = 'jukebox@localhost';

export interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type SpawnFn = (
  command: string,
  args: string[],
  // `secret` is written to the child's inherited fd 3 and nowhere else: not
  // the environment, not argv, not a file.
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; secret?: string },
) => Promise<SpawnResult>;

/** The inherited descriptor a push credential reaches the git child on; git
 *  hands it to the credential helper it runs for the HTTP transport. */
export const PUSH_CREDENTIAL_FD = 3;

/** Spawn one child and collect bounded stdout/stderr. A `secret` opens one
 *  extra pipe (fd 3) and writes the value into it; no environment variable,
 *  argument or file ever carries it. */
export function spawnChild(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; secret?: string },
): Promise<SpawnResult> {
  const { promise, resolve: resolvePromise } = Promise.withResolvers<SpawnResult>();
  let stdout = '';
  let stderr = '';
  let settled = false;
  const done = (result: SpawnResult): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolvePromise(result);
  };
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio:
      options.secret === undefined
        ? ['ignore', 'pipe', 'pipe']
        : ['ignore', 'pipe', 'pipe', 'pipe'],
  });
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    done({ code: null, stdout, stderr });
  }, options.timeoutMs);
  timer.unref?.();
  if (options.secret !== undefined) {
    const pipe = child.stdio[PUSH_CREDENTIAL_FD] as { on?: unknown; end?: unknown } | undefined;
    if (typeof pipe?.on === 'function' && typeof pipe.end === 'function') {
      // An EPIPE only means the child never asked for the credential.
      pipe.on('error', () => undefined);
      (pipe.end as (chunk: string) => void)(`${options.secret}\n`);
    }
  }
  child.stdout?.on('data', (data: Buffer) => {
    if (stdout.length + data.length <= GIT_OUTPUT_MAX_BYTES) stdout += data.toString('utf8');
  });
  child.stderr?.on('data', (data: Buffer) => {
    if (stderr.length + data.length <= GIT_OUTPUT_MAX_BYTES) stderr += data.toString('utf8');
  });
  child.on('error', () => done({ code: null, stdout, stderr }));
  child.on('close', (code) => done({ code, stdout, stderr }));
  return promise;
}

/** The credential helper git runs for a credential-bearing push. It reads the
 *  value from the inherited fd 3 and answers git's `get` with an
 *  `x-access-token` username and the token as the password (HTTP basic auth:
 *  the standard form for forge PATs; a credential helper cannot mint an
 *  arbitrary `Bearer` header without putting the value in env, argv or a
 *  file). The script holds no secret, so a private temp copy is not a
 *  credential at rest. */
const CREDENTIAL_HELPER_SOURCE = [
  '#!/bin/sh',
  '# agents-jukebox push credential helper: the value arrives on fd 3.',
  'case "$1" in',
  'get)',
  '  IFS= read -r value <&3 || exit 0',
  '  printf \'username=x-access-token\\npassword=%s\\n\' "$value"',
  '  ;;',
  'esac',
  'exit 0',
  '',
].join('\n');

let credentialHelper: string | undefined;

/** The helper's path, written once into a private (0700) temp directory. */
function pushCredentialHelper(): string {
  if (credentialHelper !== undefined) {
    return credentialHelper;
  }
  const dir = mkdtempSync(join(tmpdir(), 'jukebox-git-credential-'));
  const file = join(dir, 'credential-helper');
  writeFileSync(file, CREDENTIAL_HELPER_SOURCE, { mode: 0o700 });
  credentialHelper = file;
  return file;
}

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root + sep);
}

/** The git child's environment: no system config, no terminal prompt, no
 *  interactive askpass, C locale. A push credential never rides here; it is
 *  written to fd 3 (see PUSH_CREDENTIAL_FD). */
function gitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ASKPASS: '/bin/false',
    LC_ALL: 'C',
    GIT_HTTP_LOW_SPEED_LIMIT: '1000',
    GIT_HTTP_LOW_SPEED_TIME: '30',
  };
}

export interface MemoryRepoOptions {
  home: string;
  /** Home-relative memory directory from the harness catalog (`.hermes`). */
  memoryDir: string;
  send: (frame: SessionFrame) => void;
  log: Logger;
  spawn?: SpawnFn;
  now?: () => Date;
  opTimeoutMs?: number;
  pushTimeoutMs?: number;
}

interface Op {
  kind: 'metadata' | 'push';
  timer: NodeJS.Timeout;
}

/** The one status state the host keeps and reports: readiness
 *  (`state === 'ready'`), the failure code behind a non-ready state, and when
 *  the state last changed. Every path writes it through `setStatus`; a
 *  reconnect resends exactly this, never a frame an older path left behind. */
interface MemoryStatusState {
  state: Extract<SessionFrame, { type: 'memory_status' }>['state'];
  lastErrorCode: string | null;
  lastAt: string;
}

export class MemoryRepo {
  private readonly options: MemoryRepoOptions;
  private readonly spawn: SpawnFn;
  private readonly opTimeoutMs: number;
  private readonly pushTimeoutMs: number;
  private dir: string | undefined;
  /** The scan queue: turn commits and metadata operations. A push never
   *  blocks it, so a later turn's change is committed on its own before the
   *  earlier push has finished. */
  private chain: Promise<void> = Promise.resolve();
  /** The push queue: one push in flight per agent; a change committed while
   *  a push runs coalesces into a single follow-up push. */
  private pushChain: Promise<void> = Promise.resolve();
  private pushQueued = false;
  /** One metadata op plus one push may be in flight; a second of either is
   *  refused with a fixed code (the console maps it to 409). */
  private readonly busy = new Set<'metadata' | 'push'>();
  private readonly pending = new Map<string, Op>();
  private readonly now: () => Date;
  /** The one status the console last learned. Kept so a reconnect can resend
   *  it: the console clears its copy when the socket closes and never assumes
   *  ready. */
  private status: MemoryStatusState | undefined;
  /** The backend owns the row; the host holds only the last copy it sent
   *  (hello or a PUT), so a per-turn push never needs the console first. */
  private remote: { url: string; credentialName: string | null } | null = null;
  /** One push-time credential request per auto-push; the value is only ever
   *  handed to the git child's environment. */
  private readonly credentialWaiters = new Map<
    string,
    { timer: NodeJS.Timeout; resolve: (value: string | undefined) => void }
  >();

  constructor(options: MemoryRepoOptions) {
    this.options = options;
    this.spawn = options.spawn ?? spawnChild;
    this.now = options.now ?? (() => new Date());
    this.opTimeoutMs = options.opTimeoutMs ?? MEMORY_OP_TIMEOUT_MS;
    this.pushTimeoutMs = options.pushTimeoutMs ?? MEMORY_PUSH_TIMEOUT_MS;
  }

  /** Resolve and validate the repository once; `git init` + the ignore file
   *  are idempotent (the image does the same at first start). */
  async init(): Promise<void> {
    try {
      const realHome = realpathSync(this.options.home);
      const dir = resolve(this.options.home, this.options.memoryDir);
      if (!isUnder(dir, realHome)) {
        this.fail('io');
        return;
      }
      mkdirSync(dir, { recursive: true, mode: 0o755 });
      const realDir = realpathSync(dir);
      if (!isUnder(realDir, realHome)) {
        this.fail('io');
        return;
      }
      this.dir = realDir;
      if (!existsSync(join(realDir, '.gitignore'))) {
        writeFileSync(join(realDir, '.gitignore'), MEMORY_GITIGNORE, { mode: 0o644 });
      }
      if (!existsSync(join(realDir, '.git'))) {
        const init = await this.git(['init', '-q', '.'], this.opTimeoutMs);
        if (init.code !== 0) {
          this.fail('repo_unavailable');
          return;
        }
      }
      const status = await this.git(['status', '--porcelain'], this.opTimeoutMs);
      if (status.code !== 0) {
        this.fail('repo_unavailable');
        return;
      }
      this.setStatus('ready');
    } catch {
      this.fail('io');
    }
  }

  /** Called by the host after a turn ended (prompt result or prompt failure).
   *  Never awaited by the turn path: a slow git must not delay the console.
   *  The commit runs on the scan queue; only then is the push queued (never
   *  awaited here), so a slow push cannot collapse or misattribute a later
   *  turn's change. A failed push is a setup problem and never fails the
   *  turn. */
  afterTurn(sessionId: string): void {
    if (this.dir === undefined) {
      return;
    }
    this.chain = this.chain
      .then(async () => {
        if (await this.commitTurn(sessionId)) {
          this.enqueueAutoPush();
        }
      })
      .catch(() => this.fail('io'));
  }

  /** Test seam and shutdown aid: resolves when every queued git operation
   *  (turn commits, metadata and the pushes they queued) has settled. Never
   *  awaited by the turn path. */
  async drain(): Promise<void> {
    await this.chain;
    await this.pushChain;
  }

  /** Resend the current status (host hello/reconnect): the console deletes
   *  its copy when the socket closes and reports ready only for a fresh frame.
   *  The frame is rebuilt from the one state, so it can never be stale. */
  resendStatus(): void {
    if (this.status !== undefined) {
      this.options.send(statusFrame(this.status));
    }
  }

  /** Route one console → host memory frame. Unknown types are ignored. */
  handleFrame(frame: SessionFrame): void {
    switch (frame.type) {
      case 'save_point_list':
        this.metadata(frame.requestId, () => this.list(frame.requestId));
        return;
      case 'save_point_revert':
        this.metadata(frame.requestId, () => this.revert(frame.requestId, frame.commit));
        return;
      case 'save_point_tag':
        this.metadata(frame.requestId, () => this.tag(frame.requestId, frame.commit, frame.name));
        return;
      case 'memory_push':
        this.push(frame.requestId, frame.url, frame.credential);
        return;
      case 'memory_remote_set':
        this.remote =
          frame.url === null ? null : { url: frame.url, credentialName: frame.credentialName };
        return;
      case 'memory_credential_reply': {
        const waiter = this.credentialWaiters.get(frame.requestId);
        if (waiter !== undefined) {
          this.credentialWaiters.delete(frame.requestId);
          clearTimeout(waiter.timer);
          waiter.resolve(frame.credential);
        }
        return;
      }
      default:
        return;
    }
  }

  close(): void {
    for (const op of this.pending.values()) {
      clearTimeout(op.timer);
    }
    this.pending.clear();
    for (const waiter of this.credentialWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve(undefined);
    }
    this.credentialWaiters.clear();
  }

  private metadata(requestId: string, run: () => Promise<void>): void {
    if (this.dir === undefined) {
      this.options.send({
        type: 'save_point_op_result',
        requestId,
        ok: false,
        code: 'repo_unavailable',
      });
      return;
    }
    if (this.busy.has('metadata')) {
      this.options.send({ type: 'save_point_op_result', requestId, ok: false, code: 'io' });
      return;
    }
    this.busy.add('metadata');
    const timer = setTimeout(() => {
      this.pending.delete(requestId);
      this.busy.delete('metadata');
    }, this.opTimeoutMs);
    timer.unref?.();
    this.pending.set(requestId, { kind: 'metadata', timer });
    this.chain = this.chain
      .then(run)
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        this.busy.delete('metadata');
      });
  }

  private push(requestId: string, url: string, credential: string | undefined): void {
    if (this.dir === undefined) {
      this.options.send({ type: 'memory_push_result', requestId, ok: false, code: 'io' });
      return;
    }
    if (this.busy.has('push')) {
      this.options.send({ type: 'memory_push_result', requestId, ok: false, code: 'io' });
      return;
    }
    this.busy.add('push');
    const timer = setTimeout(() => {
      this.pending.delete(requestId);
      this.busy.delete('push');
    }, this.pushTimeoutMs);
    timer.unref?.();
    this.pending.set(requestId, { kind: 'push', timer });
    this.pushChain = this.pushChain
      .then(() => this.runPush(requestId, url, credential))
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        this.busy.delete('push');
      });
  }

  /** Returns true only when a commit was created (the caller then pushes). */
  private async commitTurn(sessionId: string): Promise<boolean> {
    if (this.dir === undefined) {
      return false;
    }
    const status = await this.git(['status', '--porcelain'], this.opTimeoutMs);
    if (status.code !== 0) {
      this.fail('io');
      return false;
    }
    if (status.stdout.trim() === '') {
      return false;
    }
    const paths = await this.stageablePaths();
    if (paths.length > 0) {
      const add = await this.git(['add', '-A', '--', ...paths], this.opTimeoutMs);
      if (add.code !== 0) {
        this.fail('io');
        return false;
      }
    }
    const staged = await this.git(['diff', '--cached', '--quiet'], this.opTimeoutMs);
    // exit 0 = no staged difference; exit 1 = staged changes; anything else is
    // a git failure.
    if (staged.code === 0) {
      return false;
    }
    if (staged.code !== 1) {
      this.fail('io');
      return false;
    }
    const count = await this.git(['rev-list', '--count', 'HEAD'], this.opTimeoutMs);
    const turn = count.code === 0 ? Number(count.stdout.trim()) + 1 : 1;
    const commit = await this.git(
      [
        '-c',
        `user.name=${COMMIT_NAME}`,
        '-c',
        `user.email=${COMMIT_EMAIL}`,
        'commit',
        '-q',
        '-m',
        savePointSubject(sessionId, Number.isFinite(turn) ? turn : 1),
      ],
      this.opTimeoutMs,
    );
    if (commit.code !== 0) {
      this.fail('io');
      return false;
    }
    this.setStatus('ready');
    return true;
  }

  /** The only paths a turn stages: memories, SOUL.md, and real marker-less
   *  skill directories. A symlink or a `.jukebox-skill.json` directory is a
   *  managed offering skill and is never versioned. Tracked paths that
   *  vanished are included too, so `git add -A` records the deletion (a
   *  removed skill directory or SOUL.md is a change like any other). */
  private async stageablePaths(): Promise<string[]> {
    const dir = this.dir as string;
    const paths: string[] = [];
    for (const name of ['memories', 'SOUL.md']) {
      if (existsSync(join(dir, name))) {
        paths.push(name);
      }
    }
    const skills = join(dir, 'skills');
    try {
      for (const entry of readdirSync(skills)) {
        if (entry.startsWith('.')) {
          continue;
        }
        const path = join(skills, entry);
        try {
          const stat = lstatSync(path);
          if (!stat.isDirectory() || stat.isSymbolicLink()) {
            continue;
          }
          if (existsSync(join(path, SKILL_MARKER))) {
            continue;
          }
          paths.push(`skills/${entry}`);
        } catch {
          // Vanished between readdir and lstat: it is tracked-or-gone, and the
          // tracked set below stages the deletion.
        }
      }
    } catch {
      // No skills directory.
    }
    // Deletions: a pathspec only matches a vanished path when git tracks it.
    const tracked = await this.git(
      ['ls-files', '--', 'memories', 'SOUL.md', 'skills'],
      this.opTimeoutMs,
    );
    if (tracked.code !== 0) {
      return paths;
    }
    const roots = new Set<string>();
    for (const line of tracked.stdout.split('\n')) {
      const path = line.trim();
      if (path === 'SOUL.md') {
        roots.add('SOUL.md');
      } else if (path.startsWith('memories/')) {
        roots.add('memories');
      } else if (path.startsWith('skills/')) {
        const top = path.split('/')[1];
        if (top !== undefined && top !== '') {
          roots.add(`skills/${top}`);
        }
      }
    }
    for (const root of roots) {
      if (paths.includes(root)) {
        continue;
      }
      if (root.startsWith('skills/')) {
        // A directory that now carries the marker became managed and is not
        // versioned any more; everything else (including a vanished one) is
        // staged so its deletion is recorded.
        if (existsSync(join(dir, root, SKILL_MARKER))) {
          continue;
        }
        paths.push(root);
      } else if (!existsSync(join(dir, root))) {
        paths.push(root);
      }
    }
    return paths;
  }

  private async list(requestId: string): Promise<void> {
    const log = await this.git(
      ['log', '--max-count=500', '--format=%H%x09%ct%x09%s', '--name-only', 'HEAD'],
      this.opTimeoutMs,
    );
    if (log.code !== 0) {
      this.options.send({
        type: 'save_point_list_result',
        requestId,
        ok: false,
        code: 'repo_unavailable',
      });
      return;
    }
    const tags = await this.tagsByCommit();
    const savePoints: SavePoint[] = [];
    for (const line of log.stdout.split('\n')) {
      const header = /^([0-9a-f]{40})\t(\d+)\t(.*)$/.exec(line);
      if (header !== null) {
        const id = header[1] as string;
        const time = new Date(Number(header[2]) * 1000).toISOString();
        const parsed = parseSavePointSubject(header[3] as string);
        savePoints.push({
          id,
          time,
          ...parsed,
          filesChanged: 0,
          tags: tags.get(id) ?? [],
        });
        continue;
      }
      const last = savePoints.at(-1);
      if (last !== undefined && line.trim() !== '') {
        last.filesChanged += 1;
      }
    }
    this.options.send({
      type: 'save_point_list_result',
      requestId,
      ok: true,
      savePoints,
      memory: {
        ready: this.status?.state === 'ready',
        lastErrorCode: this.status?.lastErrorCode ?? null,
      },
    });
  }

  private async tagsByCommit(): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    const refs = await this.git(
      ['for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/tags'],
      this.opTimeoutMs,
    );
    if (refs.code !== 0) {
      return map;
    }
    for (const line of refs.stdout.split('\n')) {
      const match = /^([0-9a-f]{40}) (\S{1,64})$/.exec(line);
      if (match === null) continue;
      const list = map.get(match[1] as string) ?? [];
      list.push(match[2] as string);
      map.set(match[1] as string, list);
    }
    return map;
  }

  private async revert(requestId: string, commit: string): Promise<void> {
    const sha = await this.verifyCommit(commit);
    if (sha === undefined) {
      this.options.send({
        type: 'save_point_op_result',
        requestId,
        ok: false,
        code: 'unknown_commit',
      });
      return;
    }
    const ancestor = await this.git(['merge-base', '--is-ancestor', sha, 'HEAD'], this.opTimeoutMs);
    if (ancestor.code !== 0) {
      this.options.send({
        type: 'save_point_op_result',
        requestId,
        ok: false,
        code: 'unknown_commit',
      });
      return;
    }
    const restore = await this.git(
      ['restore', `--source=${sha}`, '--staged', '--worktree', '--', '.'],
      this.opTimeoutMs,
    );
    if (restore.code !== 0) {
      this.options.send({ type: 'save_point_op_result', requestId, ok: false, code: 'io' });
      return;
    }
    const staged = await this.git(['diff', '--cached', '--quiet'], this.opTimeoutMs);
    if (staged.code === 0) {
      // The tree already matched: history is unchanged and the current HEAD is
      // the answer (no empty commit, never a rewrite).
      const head = await this.git(['rev-parse', 'HEAD'], this.opTimeoutMs);
      this.options.send({
        type: 'save_point_op_result',
        requestId,
        ok: true,
        commit: head.code === 0 ? head.stdout.trim() : sha,
      });
      return;
    }
    if (staged.code !== 1) {
      this.options.send({ type: 'save_point_op_result', requestId, ok: false, code: 'io' });
      return;
    }
    const short = sha.slice(0, 12);
    const made = await this.git(
      [
        '-c',
        `user.name=${COMMIT_NAME}`,
        '-c',
        `user.email=${COMMIT_EMAIL}`,
        'commit',
        '-q',
        '-m',
        `revert to ${short}`,
      ],
      this.opTimeoutMs,
    );
    if (made.code !== 0) {
      this.options.send({ type: 'save_point_op_result', requestId, ok: false, code: 'io' });
      return;
    }
    const head = await this.git(['rev-parse', 'HEAD'], this.opTimeoutMs);
    const newSha = head.code === 0 ? head.stdout.trim() : short;
    const savePoint = await this.savePointFor(newSha);
    // The revert created a commit: the configured remote gets it too, after
    // the answer (the push never delays or fails the metadata operation).
    this.enqueueAutoPush();
    this.options.send({
      type: 'save_point_op_result',
      requestId,
      ok: true,
      commit: newSha,
      ...(savePoint === undefined ? {} : { savePoint }),
    });
  }

  private async tag(requestId: string, commit: string, name: string): Promise<void> {
    const sha = await this.verifyCommit(commit);
    if (sha === undefined) {
      this.options.send({
        type: 'save_point_op_result',
        requestId,
        ok: false,
        code: 'unknown_commit',
      });
      return;
    }
    const format = await this.git(['check-ref-format', `refs/tags/${name}`], this.opTimeoutMs);
    if (format.code !== 0) {
      this.options.send({
        type: 'save_point_op_result',
        requestId,
        ok: false,
        code: 'invalid_tag',
      });
      return;
    }
    const exists = await this.git(['rev-parse', '--verify', `refs/tags/${name}`], this.opTimeoutMs);
    if (exists.code === 0) {
      this.options.send({ type: 'save_point_op_result', requestId, ok: false, code: 'tag_exists' });
      return;
    }
    const made = await this.git(['tag', name, sha], this.opTimeoutMs);
    if (made.code !== 0) {
      this.options.send({ type: 'save_point_op_result', requestId, ok: false, code: 'io' });
      return;
    }
    this.options.send({
      type: 'save_point_op_result',
      requestId,
      ok: true,
      commit: sha,
      tag: name,
    });
  }

  private async savePointFor(sha: string): Promise<SavePoint | undefined> {
    const log = await this.git(['log', '-1', '--format=%H%x09%ct%x09%s', sha], this.opTimeoutMs);
    const match = log.code === 0 ? /^([0-9a-f]{40})\t(\d+)\t(.*)$/.exec(log.stdout.trim()) : null;
    if (match === null) {
      return undefined;
    }
    const tags = await this.tagsByCommit();
    const id = match[1] as string;
    return {
      id,
      time: new Date(Number(match[2]) * 1000).toISOString(),
      ...parseSavePointSubject(match[3] as string),
      filesChanged: 0,
      tags: tags.get(id) ?? [],
    };
  }

  private async verifyCommit(commit: string): Promise<string | undefined> {
    const result = await this.git(
      ['rev-parse', '--verify', `${commit}^{commit}`],
      this.opTimeoutMs,
    );
    if (result.code !== 0) {
      return undefined;
    }
    const sha = result.stdout.trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
  }

  private async runPush(
    requestId: string,
    url: string,
    credential: string | undefined,
  ): Promise<void> {
    const code = await this.pushToRemote(url, credential);
    if (code === null) {
      this.setStatus('ready');
      this.options.send({ type: 'memory_push_result', requestId, ok: true });
      return;
    }
    this.markPushFailure(code);
    this.options.send({ type: 'memory_push_result', requestId, ok: false, code });
  }

  /** The one git push command: `null` on success, the mapped code otherwise. */
  private async pushToRemote(
    url: string,
    credential: string | undefined,
  ): Promise<MemoryPushErrorCode | null> {
    if (credential !== undefined && !/^https?:\/\//i.test(url)) {
      // Basic/credential-helper semantics do not apply to ssh/scp.
      return 'credential_unavailable';
    }
    // A credential-bearing push resets every configured helper and installs
    // only ours: git runs it with the operation as its argument, and it reads
    // the value from the inherited fd 3. Neither the environment nor argv nor
    // any file carries the value. The helper path is the only config argument.
    const result =
      credential === undefined
        ? await this.spawnGit(['push', '--porcelain', url, 'HEAD'], this.pushTimeoutMs, gitEnv())
        : await this.spawnGit(
            [
              '-c',
              'credential.helper=',
              '-c',
              `credential.helper=!${pushCredentialHelper()}`,
              'push',
              '--porcelain',
              url,
              'HEAD',
            ],
            this.pushTimeoutMs,
            gitEnv(),
            credential,
          );
    return result.code === 0 ? null : classifyPushFailure(result.stderr);
  }

  /** Per-turn push: only with a remote; the credential value is requested
   *  from the console at push time and never kept here. Never throws. */
  private async autoPush(): Promise<void> {
    const remote = this.remote;
    if (remote === null || this.dir === undefined) {
      return;
    }
    let credential: string | undefined;
    if (remote.credentialName !== null) {
      credential = await this.requestCredential(remote.credentialName, remote.url);
      if (credential === undefined) {
        this.markPushFailure('credential_unavailable');
        return;
      }
    }
    const code = await this.pushToRemote(remote.url, credential);
    if (code === null) {
      this.setStatus('ready');
      return;
    }
    this.markPushFailure(code);
  }

  /** Queue a push behind the push chain, never behind the scan queue. While a
   *  push runs (or is already queued) further changes coalesce into one
   *  follow-up: HEAD is the same for every pending change, so one push after
   *  the last commit carries them all. */
  private enqueueAutoPush(): void {
    if (this.remote === null || this.dir === undefined || this.pushQueued) {
      return;
    }
    this.pushQueued = true;
    this.pushChain = this.pushChain
      .then(async () => {
        this.pushQueued = false;
        await this.autoPush();
      })
      .catch(() => undefined);
  }

  private requestCredential(name: string, url: string): Promise<string | undefined> {
    const { promise, resolve } = Promise.withResolvers<string | undefined>();
    const requestId = randomUUID();
    const timer = setTimeout(() => {
      this.credentialWaiters.delete(requestId);
      resolve(undefined);
    }, this.opTimeoutMs);
    timer.unref?.();
    this.credentialWaiters.set(requestId, {
      timer,
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
    });
    // The URL rides along: the console answers only when its configured
    // remote still matches this name AND this URL, so a remote the owner
    // changed meanwhile can never lend its credential to the older URL git
    // is about to use.
    this.options.send({ type: 'memory_credential_request', requestId, credentialName: name, url });
    return promise;
  }

  private markPushFailure(code: MemoryPushErrorCode): void {
    // Never log stderr: it can embed the URL with a username and server text.
    this.options.log({ level: 'warn', code });
    this.setStatus('push_failed', code);
  }

  private fail(code: string): void {
    this.options.log({ level: 'warn', code });
    this.setStatus('save_point_failed', code);
  }

  /** Record one status and send it. Every path goes through here, so the
   *  single kept state and the last frame the console saw never diverge. */
  private setStatus(
    state: Extract<SessionFrame, { type: 'memory_status' }>['state'],
    code?: string,
  ): void {
    this.status = {
      state,
      lastErrorCode: code ?? null,
      lastAt: this.now().toISOString(),
    };
    this.options.send(statusFrame(this.status));
  }

  private git(args: string[], timeoutMs: number): Promise<SpawnResult> {
    return this.spawnGit(args, timeoutMs, gitEnv());
  }

  private spawnGit(
    args: string[],
    timeoutMs: number,
    env: NodeJS.ProcessEnv,
    secret?: string,
  ): Promise<SpawnResult> {
    const dir = this.dir;
    if (dir === undefined) {
      return Promise.resolve({ code: null, stdout: '', stderr: '' });
    }
    return this.spawn('git', ['-C', dir, ...args], {
      cwd: dir,
      env,
      timeoutMs,
      ...(secret === undefined ? {} : { secret }),
    });
  }
}

/** The wire form of the one status state; a failure code never rides a ready
 *  frame. */
function statusFrame(status: MemoryStatusState): Extract<SessionFrame, { type: 'memory_status' }> {
  return {
    type: 'memory_status',
    state: status.state,
    ...(status.lastErrorCode === null ? {} : { code: status.lastErrorCode }),
  };
}

function classifyPushFailure(stderr: string): MemoryPushErrorCode {
  const text = stderr.toLowerCase();
  if (
    /authentication failed|permission denied|401|403|invalid username|invalid credentials/.test(
      text,
    )
  ) {
    return 'auth';
  }
  if (
    /could not resolve|connection|timed out|network|unable to access|temporary failure/.test(text)
  ) {
    return 'network';
  }
  if (/rejected|non-fast-forward|fetch first|protected branch/.test(text)) {
    return 'rejected';
  }
  return 'io';
}

/** The host emits this code into the log only; never content. */
export type MemoryFailureCode = SavePointErrorCode | MemoryPushErrorCode;
