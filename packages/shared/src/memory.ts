// Save points and the memory remote (#381, M27 item 27.4). The agent's memory
// directory is one local git repository inside `$HERMES_HOME`; the console
// lists its commits, reverts to one, tags one and optionally pushes it to a
// plain git remote. Nothing here touches storage snapshots or RWX volumes.
//
// Invariant 9: the repository holds conversation-derived content. This module
// carries ids, counts and codes only; the URL is owner content and is never
// audited or logged, and a credential value never appears in any type here
// (the pushed value rides the channel frame alone, `sessions.ts`).
//
// Like sessions.ts this module stands alone (no sibling import) except for
// the shared `Harness` type.

/** A save point's name as the owner writes it. The regex is the first gate;
 *  the session host additionally runs `git check-ref-format`. */
export const SAVE_POINT_TAG_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
/** A commit id as the console accepts it in a path/body: short or full hex. */
export const SAVE_POINT_COMMIT_PATTERN = /^[0-9a-f]{7,40}$/;

export const SAVE_POINT_LIST_MAX = 500;
export const MEMORY_REMOTE_URL_MAX = 2048;
export const MEMORY_REMOTE_SCHEMES = ['https', 'http', 'ssh'] as const;

export interface SavePoint {
  /** Full commit id. */
  id: string;
  /** ISO-8601 committer time. */
  time: string;
  /** Parsed from the `turn <sessionId> <n>` subject; null for a commit the
   *  console did not make (the initial import or a manual commit). */
  sessionId: string | null;
  turn: number | null;
  filesChanged: number;
  tags: string[];
}

export interface SavePointMemoryStatus {
  /** A memory repo is configured and answered. */
  ready: boolean;
  /** The last setup failure (`save_point_failed`), never content. */
  lastErrorCode: string | null;
}

export interface SavePointList {
  savePoints: SavePoint[];
  memory: SavePointMemoryStatus;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

/** Parses the fixed per-turn commit subject. Nulls for anything else. */
export function parseSavePointSubject(subject: string): {
  sessionId: string | null;
  turn: number | null;
} {
  const match = /^turn (\S{1,64}) (\d{1,9})$/.exec(subject);
  if (match === null) {
    return { sessionId: null, turn: null };
  }
  const sessionId = match[1] as string;
  const turn = Number(match[2]);
  return isUuid(sessionId) && turn >= 1 ? { sessionId, turn } : { sessionId: null, turn: null };
}

/** The exact per-turn subject; never carries content. */
export function savePointSubject(sessionId: string, turn: number): string {
  return `turn ${sessionId} ${turn}`;
}

/** An owner-supplied tag: the pattern plus the leading-dash refusal the git
 *  command line needs (a value starting with `-` would be read as an option).
 *  `check-ref-format` still runs host-side. */
export function parseSavePointTag(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.startsWith('-')) {
    return undefined;
  }
  if (!SAVE_POINT_TAG_PATTERN.test(value)) {
    return undefined;
  }
  // `.` and `..` match the regex but git refuses them.
  if (value === '.' || value === '..') {
    return undefined;
  }
  return value;
}

/** An owner-supplied commit id: lowercase hex, short or full. Uppercase is
 *  refused rather than normalized so the audit line and the response carry
 *  exactly what was requested. */
export function parseSavePointCommit(value: unknown): string | undefined {
  return typeof value === 'string' && SAVE_POINT_COMMIT_PATTERN.test(value) ? value : undefined;
}

/** C0 + DEL per code unit (Biome bans the regex form; sessions.ts's rule). */
function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** A plain git remote URL. Accepts `https://`, `http://`, `ssh://` and the
 *  scp-like `user@host:path` form. Refuses a local transport (`file:`, `ext:`,
 *  `fd:`), a leading `-`, whitespace/control characters and a URL that embeds
 *  a password (`https://user:secret@host/...`): the owner content rule forbids
 *  persisting a secret in the row, and a password in the URL would be exactly
 *  that (invariant 3). A username alone is allowed. */
export function parseMemoryRemoteUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const url = value.trim();
  if (url.length === 0 || url.length > MEMORY_REMOTE_URL_MAX) {
    return undefined;
  }
  if (url.startsWith('-') || hasControlChar(url) || /\s/.test(url)) {
    return undefined;
  }
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url);
  if (scheme === null) {
    // scp-like: user@host:path — one `@`, no `://`.
    return /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^:].*$/.test(url) ? url : undefined;
  }
  const name = (scheme[1] as string).toLowerCase();
  if (!(MEMORY_REMOTE_SCHEMES as readonly string[]).includes(name)) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.username === '' && parsed.password !== '') {
    return undefined;
  }
  if (parsed.password !== '') {
    return undefined;
  }
  if (name === 'ssh' && parsed.hostname === '') {
    return undefined;
  }
  if ((name === 'https' || name === 'http') && parsed.hostname === '') {
    return undefined;
  }
  return url;
}

/** #514 — the egress executables a save-point push needs. git's HTTPS
 *  transport runs as a separate helper process, and the supervisor matches
 *  the RESOLVED real path (`/usr/libexec/git-core/git-remote-http`, verified
 *  live: OCSF `DENIED /usr/libexec/git-core/git-remote-http(...) ->
 *  github.com:443`), not argv[0]. `/usr/bin/git` never opens the connection
 *  itself but is kept beside the helper so the rule survives a git layout
 *  where the helper resolves differently. The list is scoped by the composed
 *  rule to the ONE host/port the owner's remote names — never a baseline. */
export const MEMORY_PUSH_BINARIES = [
  '/usr/bin/git',
  '/usr/libexec/git-core/git-remote-http',
  '/usr/libexec/git-core/git-remote-https',
] as const;

/** #638 (M43) — the two hosts the GitHub access path composes rules for:
 *  git over HTTPS to github.com and the App-installation-token leg against
 *  api.github.com. Both are fixed; the App lives at api.github.com (or the
 *  deployment's apiBaseUrl, which never widens rule composition). */
export const GITHUB_ACCESS_HOSTS = ['github.com', 'api.github.com'] as const;

/** #638 — the egress executables a waiting `git push`/`gh`/`git clone` need
 *  on github.com and api.github.com: the git transport helpers and the GitHub
 *  CLI (gh opens the connection itself; its path is the image's). */
export const GITHUB_ACCESS_BINARIES = [
  '/usr/bin/git',
  '/usr/libexec/git-core/git-remote-http',
  '/usr/libexec/git-core/git-remote-https',
  '/usr/bin/gh',
  '/usr/local/bin/gh',
  '/usr/bin/curl',
  '/usr/local/bin/curl',
] as const;

/** #514 — the push endpoint a memory remote names: an http(s) URL's host and
 *  port (443/80 default). An `ssh`/scp remote composes no rule: the relayed
 *  value is HTTP basic auth only (the host refuses a credential for a
 *  non-http URL), so a push there cannot use it. */
export function memoryRemotePushEndpoint(
  url: string | null | undefined,
): { host: string; port: number } | undefined {
  if (typeof url !== 'string' || url.length === 0) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const scheme = parsed.protocol.toLowerCase();
  if (scheme !== 'https:' && scheme !== 'http:') {
    return undefined;
  }
  if (parsed.hostname === '') {
    return undefined;
  }
  const port = parsed.port === '' ? (scheme === 'https:' ? 443 : 80) : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return undefined;
  }
  return { host: parsed.hostname, port };
}

export interface MemoryRemote {
  url: string | null;
  credentialName: string | null;
  lastPushAt: string | null;
  lastErrorCode: string | null;
}

export interface MemoryRemoteInput {
  url: string | null;
  credentialName?: string | null;
}

/** The harness catalog's per-harness memory directory, home-relative. One
 *  segment list, no `.`/`..`, no absolute path, no reserved `.jukebox`
 *  prefix (the host's own state stays outside the repository). */
export function parseMemoryDir(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) {
    return undefined;
  }
  if (value.startsWith('/') || value.endsWith('/') || value.includes('\\')) {
    return undefined;
  }
  if (hasControlChar(value)) {
    return undefined;
  }
  const segments = value.split('/');
  if (segments.length > 8) {
    return undefined;
  }
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      return undefined;
    }
    if (segment.startsWith('.jukebox')) {
      return undefined;
    }
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(segment)) {
      return undefined;
    }
  }
  return value;
}

/** The harness-internal names never exported or imported (#381 §3.1): the
 *  session journal, the auth lock, the update check and the managed-skill
 *  version store sit inside the home, not in the owner's archive. */
export const MEMORY_ARCHIVE_RESERVED_PREFIXES = ['.jukebox'] as const;
export const MEMORY_ARCHIVE_RESERVED_NAMES = [
  'state.db',
  'auth.lock',
  '.update_check',
  'context_length_cache.yaml',
] as const;

export function isReservedArchivePath(relativePath: string): boolean {
  const segments = relativePath.split('/');
  const first = segments[0] ?? '';
  // The git metadir, a git ignore file and the managed-skill marker store are
  // never imported into (or exported from) a live home: an archive must not
  // write `.git/config`, replace `.gitignore` or forge `.jukebox-skill.json`.
  if (
    segments.some(
      (segment) => segment === '.git' || segment === '.gitignore' || segment.startsWith('.jukebox'),
    )
  ) {
    return true;
  }
  if ((MEMORY_ARCHIVE_RESERVED_PREFIXES as readonly string[]).some((p) => first.startsWith(p))) {
    return true;
  }
  return (
    (MEMORY_ARCHIVE_RESERVED_NAMES as readonly string[]).includes(first) ||
    first.startsWith('state.db')
  );
}

/** The directory an archive export/import names: home-relative, at most
 *  `SESSION_ARCHIVE_DIR_MAX_DEPTH` segments, no `.`/`..`/absolute/backslash,
 *  no control characters and no harness-internal name (a `.jukebox*` prefix is
 *  never a valid target). The archive's own entry names are validated again,
 *  entry by entry, by the host's tar reader. */
export function parseArchiveDir(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    return undefined;
  }
  if (value.startsWith('/') || value.endsWith('/') || value.includes('\\')) {
    return undefined;
  }
  if (hasControlChar(value)) {
    return undefined;
  }
  const segments = value.split('/');
  if (segments.length > SESSION_ARCHIVE_DIR_MAX_DEPTH) {
    return undefined;
  }
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      return undefined;
    }
    if (segment.startsWith('.jukebox')) {
      return undefined;
    }
  }
  if (isReservedArchivePath(value)) {
    return undefined;
  }
  return value;
}

// --- API paths --------------------------------------------------------------

const enc = encodeURIComponent;

export const agentSavePointsPath = (agentId: string) => `/api/agents/${enc(agentId)}/save-points`;
export const agentSavePointRevertPath = (agentId: string, commit: string) =>
  `${agentSavePointsPath(agentId)}/${enc(commit)}/revert`;
export const agentSavePointTagPath = (agentId: string, commit: string) =>
  `${agentSavePointsPath(agentId)}/${enc(commit)}/tag`;
export const agentMemoryRemotePath = (agentId: string) =>
  `/api/agents/${enc(agentId)}/memory-remote`;
export const agentMemoryRemotePushPath = (agentId: string) =>
  `${agentMemoryRemotePath(agentId)}/push`;
export const agentFilesExportPath = (agentId: string, dir: string) =>
  `/api/agents/${enc(agentId)}/files/export?dir=${enc(dir)}`;
export const agentFilesImportPath = (agentId: string, dir: string) =>
  `/api/agents/${enc(agentId)}/files/import?dir=${enc(dir)}`;

/** Failure codes of a save-point operation (metadata and repository state). */
export const SAVE_POINT_ERROR_CODES = [
  'invalid_commit',
  'invalid_tag',
  'unknown_commit',
  'unknown_tag',
  'tag_exists',
  'repo_unavailable',
  'io',
] as const;
export type SavePointErrorCode = (typeof SAVE_POINT_ERROR_CODES)[number];

/** Failure codes of a remote push; `credential_unavailable` is the setup
 *  state the owner fixes by saving the credential again. */
export const MEMORY_PUSH_ERROR_CODES = [
  'no_remote',
  'credential_unavailable',
  'auth',
  'network',
  'rejected',
  'io',
] as const;
export type MemoryPushErrorCode = (typeof MEMORY_PUSH_ERROR_CODES)[number];

/** The archive bounds (#381): the byte ceiling is the #379 deployment limit
 *  (`SESSION_FILE_MAX_BYTES_CEILING`); these bound the entry count and depth
 *  of one archive in either direction. */
export const SESSION_ARCHIVE_MAX_ENTRIES = 10_000;
export const SESSION_ARCHIVE_DIR_MAX_DEPTH = 8;
