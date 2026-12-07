// Skill installation into the agent home (#368, M33 item 25.5).
//
// The console delivers one skill as chunked `install_skills` commands. This
// module assembles a skill in a temporary directory under the adapter's
// skill directory, validates every path AGAIN (defence in depth: the console
// already checked the fetched directory), normalizes modes and publishes the
// skill atomically.
//
// Layout: `<skillDir>/<id>` is a symlink to
// `<skillDir>/.jukebox/<id>/<revision>/` (the version directory, marked and
// read-only). A first install creates the version directory and renames a
// staged symlink into place; a revision change stages the new version, then
// swaps the symlink with one rename(2) — the discovery path
// `<skillDir>/<id>/SKILL.md` is present at EVERY instant (a POSIX rename over
// a non-empty directory is not atomic, a symlink swap is). An agent-written
// directory (no marker) is never touched.
//
// The per-skill bounds are the CONSOLE's effective settings, carried on the
// first chunk of the delivery and enforced here against a compiled ceiling
// (the same maximum the backend config accepts). Absent limits use the
// compiled defaults, so an old console keeps working.
//
// Containment is checked on REAL paths after staging: the staging directory
// must resolve under the adapter skill directory's real path, and every file
// parent must resolve under the staging directory — a pre-existing symlink
// cannot redirect a write. A failure midway removes everything staged.
//
// Modes, bound names, ids and revisions are the only metadata; skill content
// is never logged (invariant 9).
import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

import {
  type SessionCommand,
  SKILL_ID_PATTERN,
  type SkillInstalledFrame,
  type SkillInstallLimits,
} from '@agents-jukebox/shared';

/** Compiled defaults: used only while the console has not sent its limits. */
export const SKILL_DEFAULT_LIMITS: SkillInstallLimits = {
  maxBytes: 5 * 1024 * 1024,
  maxFiles: 200,
  maxDepth: 8,
};

/** The hard ceiling (the backend config's accepted maxima): a sent limit above
 *  one of these is refused, naming the bound, never silently clamped. */
export const SKILL_CEILING_LIMITS: SkillInstallLimits = {
  maxBytes: 64 * 1024 * 1024,
  maxFiles: 1000,
  maxDepth: 32,
};

/** The revision shape the offering schema pins: a full 40-character commit. */
const REVISION_PATTERN = /^[0-9a-f]{40}$/;

/** The marker that separates console-installed skills from agent-written
 *  ones; only a directory carrying it may be replaced. */
export const SKILL_MARKER = '.jukebox-skill.json';

/** Where versioned skill directories live under the adapter skill directory. */
export const SKILL_VERSIONS_DIR = '.jukebox';

export type SkillBound = 'bytes' | 'files' | 'depth';
export type SkillInstallCode = 'unsupported' | 'invalid_entry' | 'limit_exceeded' | 'io';

export type SkillInstallResult =
  | { status: 'pending' }
  | { status: 'installed'; ok: true }
  | { status: 'installed'; ok: false; code: SkillInstallCode; bound?: SkillBound };

/** Test seam: called immediately before the ONE atomic symlink swap, so a
 *  test can prove the discovery path is still present at that instant. */
export interface SkillInstallerHooks {
  beforeSwap?: () => void;
}

export interface SkillInstallerOptions {
  /** The agent home the adapter's skill directory must resolve under. */
  home: string;
  hooks?: SkillInstallerHooks;
}

interface PendingFile {
  chunks: number;
  received: Map<number, Buffer>;
}

interface PendingInstall {
  skillId: string;
  revision: string;
  limits: SkillInstallLimits;
  files: Map<string, PendingFile>;
  done: boolean;
}

function invalid(): SkillInstallResult {
  return { status: 'installed', ok: false, code: 'invalid_entry' };
}

function limitExceeded(bound: SkillBound): SkillInstallResult {
  return { status: 'installed', ok: false, code: 'limit_exceeded', bound };
}

export function skillInstalledFrame(
  installId: string,
  skillId: string,
  revision: string,
  ok: boolean,
  code?: SkillInstallCode,
  bound?: SkillBound,
): SkillInstalledFrame {
  return {
    type: 'skill_installed',
    installId,
    skillId,
    revision,
    ok,
    ...(code === undefined ? {} : { code }),
    ...(bound === undefined ? {} : { bound }),
  };
}

/** Reject a path that could leave its skill directory on any platform. */
function safeRelativePath(path: string, depth: number): boolean {
  if (path.length === 0 || path.startsWith('/') || path.includes('\0') || path.includes('\\')) {
    return false;
  }
  const segments = path.split('/');
  return segments.length <= depth && segments.every((s) => s !== '' && s !== '.' && s !== '..');
}

function readMarker(directory: string, skillId: string): string | undefined {
  try {
    const marker = JSON.parse(readFileSync(join(directory, SKILL_MARKER), 'utf8')) as {
      id?: unknown;
      revision?: unknown;
    };
    // The revision derives a cleanup path: a marker that does not parse, or a
    // revision that is not the pinned 40-hex shape, is never trusted.
    return marker.id === skillId &&
      typeof marker.revision === 'string' &&
      REVISION_PATTERN.test(marker.revision)
      ? marker.revision
      : undefined;
  } catch {
    return undefined;
  }
}

/** The installed revision of `<root>/<skillId>`, or undefined when the path is
 *  absent, unmarked (agent-owned) or a link outside this installer's tree. */
function installedRevision(root: string, skillId: string): string | undefined {
  const final = join(root, skillId);
  let stat: Stats;
  try {
    stat = lstatSync(final);
  } catch {
    return undefined;
  }
  if (stat.isSymbolicLink()) {
    let real: string;
    let realRoot: string;
    try {
      real = realpathSync(final);
      realRoot = realpathSync(root);
    } catch {
      return undefined;
    }
    const versions = join(realRoot, SKILL_VERSIONS_DIR, skillId);
    if (real !== versions && !real.startsWith(versions + sep)) {
      return undefined;
    }
    return readMarker(real, skillId);
  }
  if (stat.isDirectory()) {
    return readMarker(final, skillId);
  }
  return undefined;
}

/** The first bound a sent limit exceeds, if any. */
function ceilingBreach(limits: SkillInstallLimits): SkillBound | undefined {
  if (limits.maxBytes > SKILL_CEILING_LIMITS.maxBytes) return 'bytes';
  if (limits.maxFiles > SKILL_CEILING_LIMITS.maxFiles) return 'files';
  if (limits.maxDepth > SKILL_CEILING_LIMITS.maxDepth) return 'depth';
  return undefined;
}

function validLimits(limits: SkillInstallLimits): boolean {
  return (
    Number.isInteger(limits.maxBytes) &&
    Number.isInteger(limits.maxFiles) &&
    Number.isInteger(limits.maxDepth) &&
    limits.maxBytes > 0 &&
    limits.maxFiles > 0 &&
    limits.maxDepth > 0
  );
}

export class SkillInstaller {
  private readonly root: string;
  private readonly home: string;
  private readonly hooks: SkillInstallerHooks;
  /** Lexical anchor: the adapter's skill directory must sit under the home. */
  private readonly anchored: boolean;
  private readonly pending = new Map<string, PendingInstall>();
  /** Installs already answered (the no-op repeat or a failed one). */
  private readonly settled = new Map<string, SkillInstallResult>();

  constructor(root: string, options: SkillInstallerOptions) {
    this.root = root;
    this.home = options.home;
    this.hooks = options.hooks ?? {};
    const nominalRoot = resolve(root);
    const nominalHome = resolve(options.home);
    this.anchored = nominalRoot === nominalHome || nominalRoot.startsWith(nominalHome + sep);
  }

  /** `install_skills` is chunked; return `pending` until the last chunk of a
   *  complete skill arrives, then the one result to send. */
  async handle(command: SessionCommand & { kind: 'install_skills' }): Promise<SkillInstallResult> {
    // The wire is untrusted: the ids are STRINGS (a coercible number/array
    // is not a string), the directory name and the revision are checked
    // before any filesystem join, exactly like an entry path.
    if (
      typeof command.installId !== 'string' ||
      typeof command.skillId !== 'string' ||
      typeof command.revision !== 'string' ||
      !SKILL_ID_PATTERN.test(command.skillId) ||
      !REVISION_PATTERN.test(command.revision)
    ) {
      return invalid();
    }
    if (!this.anchored) {
      const result: SkillInstallResult = { status: 'installed', ok: false, code: 'unsupported' };
      this.settled.set(command.installId, result);
      return result;
    }
    const settled = this.settled.get(command.installId);
    if (settled !== undefined) {
      return settled;
    }
    const existing = installedRevision(this.root, command.skillId);
    if (existing === command.revision) {
      const result: SkillInstallResult = { status: 'installed', ok: true };
      this.settled.set(command.installId, result);
      return result;
    }
    let install = this.pending.get(command.installId);
    if (install === undefined) {
      install = {
        skillId: command.skillId,
        revision: command.revision,
        limits: { ...SKILL_DEFAULT_LIMITS },
        files: new Map(),
        done: false,
      };
      this.pending.set(command.installId, install);
    }
    if (install.skillId !== command.skillId || install.revision !== command.revision) {
      return this.finish(command.installId, invalid());
    }
    if (command.limits !== undefined) {
      const limits = command.limits;
      if (!validLimits(limits)) {
        return this.finish(command.installId, invalid());
      }
      const breach = ceilingBreach(limits);
      if (breach !== undefined) {
        return this.finish(command.installId, limitExceeded(breach));
      }
      if (install.done) {
        return this.finish(command.installId, invalid());
      }
      install.limits = {
        maxBytes: limits.maxBytes,
        maxFiles: limits.maxFiles,
        maxDepth: limits.maxDepth,
      };
    }

    if (command.entry !== undefined) {
      const { path, bytesBase64 } = command.entry;
      if (
        !safeRelativePath(path, install.limits.maxDepth) ||
        command.chunkIndex >= command.chunks ||
        command.chunks <= 0
      ) {
        return this.finish(command.installId, invalid());
      }
      if (
        command.chunkIndex === 0 &&
        install.files.size >= install.limits.maxFiles &&
        !install.files.has(path)
      ) {
        return this.finish(command.installId, limitExceeded('files'));
      }
      let file = install.files.get(path);
      if (file === undefined) {
        file = { chunks: command.chunks, received: new Map() };
        install.files.set(path, file);
      } else if (file.chunks !== command.chunks) {
        return this.finish(command.installId, invalid());
      }
      if (file.received.has(command.chunkIndex)) {
        return this.finish(command.installId, invalid());
      }
      if (bytesBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(bytesBase64)) {
        return this.finish(command.installId, invalid());
      }
      const bytes = Buffer.from(bytesBase64, 'base64');
      file.received.set(command.chunkIndex, bytes);
      if (installBytes(install) > install.limits.maxBytes) {
        return this.finish(command.installId, limitExceeded('bytes'));
      }
    } else if (!command.done) {
      // A frame without an entry must be the final one.
      return this.finish(command.installId, invalid());
    }
    if (!command.done) {
      return { status: 'pending' };
    }
    install.done = true;
    if (install.files.size === 0) {
      return this.finish(command.installId, invalid());
    }
    if (install.files.size > install.limits.maxFiles) {
      return this.finish(command.installId, limitExceeded('files'));
    }
    for (const file of install.files.values()) {
      if (file.received.size !== file.chunks) {
        return this.finish(command.installId, invalid());
      }
    }
    return this.finish(command.installId, await this.write(install));
  }

  private finish(installId: string, result: SkillInstallResult): SkillInstallResult {
    this.pending.delete(installId);
    this.settled.set(installId, result);
    // The settled map is per-process and bounded by deliveries; keep it small
    // (a reconnect after a restart re-sends and the marker makes it a no-op).
    if (this.settled.size > 512) {
      const oldest = this.settled.keys().next();
      if (oldest.done !== true) {
        this.settled.delete(oldest.value);
      }
    }
    return result;
  }

  private async write(install: PendingInstall): Promise<SkillInstallResult> {
    const temp = join(this.root, `.tmp-${randomUUID()}`);
    let stagedVersion: string | undefined;
    let stagedLink: string | undefined;
    try {
      // REAL-path anchor BEFORE staging: the skill directory (and everything
      // under it) must resolve inside the agent home. The root itself is
      // created only at its lexically validated path.
      const realHome = realpathSync(this.home);
      mkdirSync(this.root, { recursive: true, mode: 0o755 });
      const realRoot = realpathSync(this.root);
      if (realRoot !== realHome && !realRoot.startsWith(realHome + sep)) {
        return { status: 'installed', ok: false, code: 'unsupported' };
      }
      mkdirSync(temp, { recursive: true, mode: 0o700 });
      // A pre-existing symlink under the skill root must not redirect the
      // staging directory outside it either.
      const realTemp = realpathSync(temp);
      if (realTemp !== realRoot && !realTemp.startsWith(realRoot + sep)) {
        throw new Error('staging_escape');
      }
      for (const [path, file] of install.files) {
        const target = resolve(realTemp, ...path.split('/'));
        mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
        const realParent = realpathSync(dirname(target));
        if (realParent !== realTemp && !realParent.startsWith(realTemp + sep)) {
          throw new Error('path_escape');
        }
        const ordered = [...file.received.entries()].sort((a, b) => a[0] - b[0]);
        const bytes = Buffer.concat(ordered.map(([, chunk]) => chunk));
        writeFileSync(target, bytes, { mode: 0o444 });
        chmodSync(target, 0o444);
      }
      writeFileSync(
        join(temp, SKILL_MARKER),
        JSON.stringify({ id: install.skillId, revision: install.revision }),
        { mode: 0o444 },
      );
      chmodSync(join(temp, SKILL_MARKER), 0o444);

      const final = join(this.root, install.skillId);
      let previousRevision: string | undefined;
      let finalExists = false;
      try {
        const stat = lstatSync(final);
        finalExists = true;
        previousRevision = installedRevision(this.root, install.skillId);
        if (previousRevision === undefined && !stat.isSymbolicLink()) {
          // An agent-owned directory: never overwritten (read-only contract).
          forceRemove(temp);
          return { status: 'installed', ok: false, code: 'invalid_entry' };
        }
        if (previousRevision === install.revision) {
          forceRemove(temp);
          return { status: 'installed', ok: true };
        }
        if (previousRevision === undefined) {
          // A link this installer does not own.
          forceRemove(temp);
          return { status: 'installed', ok: false, code: 'invalid_entry' };
        }
        if (!stat.isSymbolicLink()) {
          // The unreleased r1 layout (a marked real directory): it cannot be
          // swapped atomically, so it is never replaced in place.
          forceRemove(temp);
          return { status: 'installed', ok: false, code: 'invalid_entry' };
        }
      } catch {
        finalExists = false;
      }

      // Stage the version directory, then swap the discovery symlink with one
      // atomic rename: `<root>/<id>` is never absent.
      const versions = join(this.root, SKILL_VERSIONS_DIR, install.skillId);
      mkdirSync(versions, { recursive: true, mode: 0o755 });
      const version = join(versions, install.revision);
      forceRemove(version);
      renameSync(temp, version);
      stagedVersion = version;
      // Read-only only AFTER the move: Linux refuses to rename a directory
      // whose own mode denies write (it updates the moved dir's `..`).
      lockDirectories(version);
      const linkTarget = `./${SKILL_VERSIONS_DIR}/${install.skillId}/${install.revision}`;
      const linkTemp = join(this.root, `.link-${randomUUID()}`);
      symlinkSync(linkTarget, linkTemp);
      stagedLink = linkTemp;
      if (finalExists) {
        // The discovery path is present right now (the old link); the test
        // hook proves the swap instant, and rename(2) makes the change atomic.
        this.hooks.beforeSwap?.();
        renameSync(linkTemp, final);
      } else {
        renameSync(linkTemp, final);
      }
      if (
        previousRevision !== undefined &&
        previousRevision !== install.revision &&
        REVISION_PATTERN.test(previousRevision)
      ) {
        forceRemove(join(versions, previousRevision));
      }
      return { status: 'installed', ok: true };
    } catch {
      forceRemove(temp);
      if (stagedLink !== undefined) forceRemove(stagedLink);
      if (stagedVersion !== undefined) forceRemove(stagedVersion);
      return { status: 'installed', ok: false, code: 'io' };
    }
  }
}

/** Remove a temporary directory even after it was made read-only. */
function forceRemove(root: string): void {
  try {
    chmodSync(root, 0o755);
    for (const directory of listDirectories(root)) {
      chmodSync(directory, 0o755);
    }
  } catch {
    // Already gone, never created, or a symlink (rmSync removes it).
  }
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Best effort: the caller answers an error and never renames it in.
  }
}

function installBytes(install: PendingInstall): number {
  let total = 0;
  for (const file of install.files.values()) {
    for (const chunk of file.received.values()) {
      total += chunk.length;
    }
  }
  return total;
}

/** Read-only directories, deepest first. */
function lockDirectories(root: string): void {
  const directories = new Set<string>();
  for (const line of listDirectories(root)) {
    directories.add(line);
  }
  const ordered = [...directories].sort((a, b) => b.length - a.length);
  for (const directory of ordered) {
    chmodSync(directory, 0o555);
  }
  chmodSync(root, 0o555);
}

function listDirectories(root: string): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const child = join(directory, entry.name);
        walk(child);
        found.push(child);
      }
    }
  };
  walk(root);
  return found;
}
