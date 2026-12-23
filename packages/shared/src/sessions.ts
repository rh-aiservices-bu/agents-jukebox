// Session-layer contract shared by the console, the browser and the session
// host in the sandbox (#351, M23; ADR-016). One file owns the event union, the
// channel frames and commands, the channel constants and the
// endpoint-exclusivity predicate so consumers never edit it in parallel
// (M23 decision D-B). The console adds `seq`, stores the event and enforces
// the frame cap; the host assigns `hostEventId` and splits agent text at the
// payload bound (D-A).
//
// Invariant 9: message/tool/file content lives only in the session event
// tables. Nothing here may be logged or copied into an audit line; ids,
// types and sizes are the allowed metadata.
//
// Like term.ts this module stands alone: no import from the package barrel
// (harness-catalog.ts:74-76 states the rule) and no runtime cycle. The one
// type-only import below is erased and mirrors `term.ts`'s type imports.

import type { AgentStatus } from './agents.js';
// #381 — values from the memory contract. `memory.ts` imports only a type
// from the barrel (erased), so this is a one-way runtime edge, no cycle.
import {
  MEMORY_PUSH_ERROR_CODES,
  type MemoryPushErrorCode,
  parseArchiveDir,
  parseMemoryRemoteUrl,
  parseSavePointCommit,
  parseSavePointTag,
  SAVE_POINT_ERROR_CODES,
  SAVE_POINT_LIST_MAX,
  type SavePoint,
  type SavePointErrorCode,
  type SavePointMemoryStatus,
} from './memory.js';

export const SESSION_EVENT_TYPES = [
  'message',
  'tool',
  'permission',
  'status',
  'file',
  'usage',
  'lifecycle',
  // #638 (M43) — the GitHub access request the session host relayed. NOT a
  // conversation kind: it carries the repository name and a fixed outcome
  // word; it is the card's live signal. Invariant 9: nothing more.
  'github',
] as const;
export type SessionEventType = (typeof SESSION_EVENT_TYPES)[number];

export const PERMISSION_OPTIONS = ['allow_once', 'allow_session', 'deny'] as const;
export type PermissionOption = (typeof PERMISSION_OPTIONS)[number];

/** `hello.protocol`; a host reporting another value is refused (#353).
 *  Version 2 (#368): `install_skills` is a shared command kind, so a console
 *  that must deliver offering skills refuses a version-1 host at hello with
 *  `skill_install_unsupported` (an old host would close the socket as an
 *  invalid frame instead). Version 3 (M43, #638): `github_access_request` /
 *  `github_access_reply` join the channel; a version-2 host does not know
 *  them and would close the socket as an invalid frame, so the console
 *  refuses it at hello when the agent is chat-declared. An agent with no
 *  recorded skills still accepts 1. */
export const SESSION_PROTOCOL_VERSION = 3;
/** The owner's 256 KiB cap applies to one serialized FRAME (#353 rejects above it). */
export const SESSION_FRAME_MAX_BYTES = 262_144;
/** Agent text is split at this payload bound so the frame that carries it fits. */
export const SESSION_EVENT_PAYLOAD_MAX_BYTES = 245_760;
/** One user message's text (#355 validates it; the event payload bound is wider). */
export const SESSION_MESSAGE_MAX_BYTES = 32_768;
/** Raw bytes of one `install_skills` chunk (#368): base64 inflates by 4/3, so
 *  a chunk is ~171 KiB of base64 and its frame stays well under the cap. */
export const SKILL_INSTALL_CHUNK_BYTES = 131_072;

/** #379 — raw bytes of one `file_chunk` frame (base64 inflates 4/3 → ~171 KiB,
 *  well under the 256 KiB frame cap). */
export const SESSION_FILE_CHUNK_BYTES = 131_072;
/** #379 — unacked host→console chunks (download backpressure window). */
export const SESSION_FILE_CHUNK_WINDOW = 4;
/** #379 — compiled ceiling for a carried `limits.maxBytes` (host refusal,
 *  never clamp). */
export const SESSION_FILE_MAX_BYTES_CEILING = 536_870_912; // 512 MiB
export const SESSION_FILE_PATH_MAX_BYTES = 1024;
export const SESSION_FILE_COMPONENT_MAX_BYTES = 255;
export const SESSION_FILE_PATH_MAX_DEPTH = 16;
export const SESSION_FILE_LIST_MAX_ENTRIES = 1000;
/** #379 — serialized-byte budget for one `file_list_result` frame. The frame
 *  cap is 256 KiB and the envelope rides in the same frame; a listing is
 *  truncated (never allowed to close the channel) before this budget. */
export const SESSION_FILE_LIST_MAX_BYTES = 131_072;
export const SESSION_FILE_UPLOADS_DIR = 'uploads';
export const SESSION_FILE_OUTPUTS_DIR = 'outputs';
export const SESSION_FILE_DIRS = [SESSION_FILE_UPLOADS_DIR, SESSION_FILE_OUTPUTS_DIR] as const;
export type SessionFileDir = (typeof SESSION_FILE_DIRS)[number];
/** #379 — hello capability: the host can carry the file frames below.
 *  #381 — `memory` when a memory repository is configured.
 *  M43 (#638) — `github-access` when the host carries the `github.com`
 *  credential helper relay (`github_access_request`/`github_access_reply`). */
export const SESSION_HOST_FEATURES = ['files', 'memory', 'github-access'] as const;
export type SessionHostFeature = (typeof SESSION_HOST_FEATURES)[number];

const UTF8 = new TextEncoder();

/** C0 + DEL, per code unit (Biome's `noControlCharactersInRegex` bans the
 *  regex form; the `harness-catalog.ts` precedent). Local on purpose: this
 *  module stands alone (no sibling import). */
function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** #379 — a safe, home-relative path: non-empty, <= 1024 UTF-8 bytes, <= 16
 *  segments, no leading/trailing '/', no empty/'.'/'..' segment, no '\', no
 *  C0/DEL control, every segment <= 255 UTF-8 bytes and not starting with
 *  '.jukebox' (the host's reserved prefix). Returns the canonical spelling
 *  (segments joined by '/') or undefined. Pure: the backend, the host and
 *  both test suites call this one function, so the checks cannot drift. */
export function normalizeAgentRelativePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    return undefined;
  }
  if (UTF8.encode(value).length > SESSION_FILE_PATH_MAX_BYTES) {
    return undefined;
  }
  if (value.startsWith('/') || value.endsWith('/') || value.includes('\\')) {
    return undefined;
  }
  if (hasControlChar(value)) {
    return undefined;
  }
  const segments = value.split('/');
  if (segments.length > SESSION_FILE_PATH_MAX_DEPTH) {
    return undefined;
  }
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      return undefined;
    }
    if (segment.startsWith('.jukebox')) {
      return undefined;
    }
    if (UTF8.encode(segment).length > SESSION_FILE_COMPONENT_MAX_BYTES) {
      return undefined;
    }
  }
  return segments.join('/');
}

/** App-defined upgrade close codes, distinct from the TERM_CLOSE_* set. */
export const SESSION_CLOSE_PROTOCOL = 4410;
export const SESSION_CLOSE_FRAME_TOO_LARGE = 4411;
export const SESSION_CLOSE_RATE_LIMIT = 4412;
export const SESSION_CLOSE_FOREIGN = 4413;
export const SESSION_CLOSE_REPLACED = 4414;
/** #607 — per-agent byte cap exceeded */
export const SESSION_CLOSE_LIMIT = 4415;
export const SESSION_EVENT_LIMIT_REACHED = 'session_limit_reached';

export interface SessionEventBase {
  sessionId: string; // console session uuid
  seq: number; // assigned by the console, gap-free per session
  hostEventId: string; // assigned by the writer, unique per session
  type: SessionEventType;
  at: string; // ISO-8601
}

export interface SessionMessageEvent extends SessionEventBase {
  type: 'message';
  payload: {
    role: 'user' | 'agent';
    text: string;
    final: boolean;
    messageId?: string;
    author?: { sub: string; name: string };
    /** Optional subclass for reasoning streams: `thinking` carries the
     *  harness's reasoning text for a collapsible row, while an absent value
     *  (or `text`) is ordinary conversation text. The field is additive so a
     *  console that predates it still validates the event as normal agent
     *  text. */
    kind?: 'text' | 'thinking';
  };
}

export interface SessionToolEvent extends SessionEventBase {
  type: 'tool';
  payload: {
    callId: string;
    name: string;
    state: 'started' | 'updated' | 'finished';
    summary?: string;
    outcome?: 'ok' | 'failed';
  };
}

export interface SessionPermissionEvent extends SessionEventBase {
  type: 'permission';
  payload: {
    requestId: string;
    state: 'requested' | 'decided' | 'expired';
    options?: PermissionOption[];
    decision?: PermissionOption;
    decidedBy?: string;
    /** The deciding user's display name from the authenticated session.
     *  Absent on events stored before #360's fix, where consumers fall back
     *  to `decidedBy` (the subject). */
    decidedByName?: string;
    description?: string;
  };
}

export interface SessionStatusEvent extends SessionEventBase {
  type: 'status';
  payload: {
    state: 'working' | 'idle' | 'blocked' | 'error';
    detail?: string;
    /** The outbox/command id a failure answers (#352); absent for host state. */
    commandId?: string;
  };
}

export interface SessionFileEvent extends SessionEventBase {
  type: 'file';
  payload: { path: string; change: 'created' | 'modified' | 'uploaded'; bytes?: number };
}

export interface SessionUsageEvent extends SessionEventBase {
  type: 'usage';
  payload: { inputTokens?: number; outputTokens?: number; totalTokens?: number; model?: string };
}

export interface SessionGithubEvent extends SessionEventBase {
  type: 'github';
  payload: {
    requestId: string;
    /** Lowercase `owner/repo`. */
    repository: string;
    state: 'pending' | GithubAccessResolution;
  };
}

export interface SessionLifecycleEvent extends SessionEventBase {
  type: 'lifecycle';
  payload: {
    state: 'started' | 'resumed' | 'ended' | 'turn_started' | 'turn_ended';
    harnessSessionId?: string;
    reason?: string;
    /** #376 — present only on a `started` event that replaced a harness
     *  session: the id the host was asked to load and could not (adapter
     *  `canResume` false, `session/load` failed) or was not asked to load
     *  (`sessionResume: false`). It marks the restart boundary the chat
     *  renders; the conversation above it may be outside the agent's
     *  memory. Never carries content (an opaque harness id). */
    continuesFrom?: string;
    /** #374 fix r6 — the session-host incarnation that owns the turn: the
     *  process's boot id on a `turn_started`, and the turn's own starting
     *  incarnation on the `turn_ended` that closes it. The idle evidence
     *  pairs an end with the start it may close, so a delayed replay of a
     *  boot's `host_restart` end can never close a turn another incarnation
     *  started. Opaque, never content; absent on session-level states and on
     *  events written by a host predating the field. */
    hostId?: string;
  };
}

export type SessionEvent =
  | SessionMessageEvent
  | SessionToolEvent
  | SessionPermissionEvent
  | SessionStatusEvent
  | SessionFileEvent
  | SessionUsageEvent
  | SessionLifecycleEvent
  | SessionGithubEvent;

type WithoutSeq<E> = E extends SessionEvent ? Omit<E, 'seq'> : never;
/** What the writer sends: everything but the console-assigned `seq`. */
export type SessionEventDraft = WithoutSeq<SessionEvent>;

export type SessionEventInvalidReason = 'unknown_type' | 'invalid_shape' | 'too_large';

export type SessionEventValidation =
  | { ok: true; event: SessionEvent }
  | { ok: false; reason: SessionEventInvalidReason };

export type SessionEventDraftValidation =
  | { ok: true; event: SessionEventDraft }
  | { ok: false; reason: SessionEventInvalidReason };

/** UTF-8 byte length of `JSON.stringify(event.payload)`. */
export function sessionPayloadBytes(event: Pick<SessionEvent, 'payload'>): number {
  return new TextEncoder().encode(JSON.stringify(event.payload)).length;
}

/** Structural check with a named failure: the console uses this on frames and
 *  on user messages, the host before journaling (#352, #353, #355). */
export function checkSessionEvent(value: unknown): SessionEventValidation {
  const parsed = parseEvent(value, true);
  if (!parsed.ok) {
    return parsed;
  }
  return { ok: true, event: parsed.event as SessionEvent };
}

export function isSessionEvent(value: unknown): value is SessionEvent {
  return checkSessionEvent(value).ok;
}

export function checkSessionEventDraft(value: unknown): SessionEventDraftValidation {
  const parsed = parseEvent(value, false);
  if (!parsed.ok) {
    return parsed;
  }
  return { ok: true, event: parsed.event as SessionEventDraft };
}

export function isSessionEventDraft(value: unknown): value is SessionEventDraft {
  return checkSessionEventDraft(value).ok;
}

type ParsedEvent =
  | {
      ok: true;
      event: SessionEvent | SessionEventDraft;
    }
  | { ok: false; reason: SessionEventInvalidReason };

function parseEvent(value: unknown, requireSeq: boolean): ParsedEvent {
  if (!isRecord(value)) {
    return { ok: false, reason: 'invalid_shape' };
  }
  if (!isEventType(value.type)) {
    return { ok: false, reason: 'unknown_type' };
  }
  if (
    !isNonEmptyString(value.sessionId) ||
    !isNonEmptyString(value.hostEventId) ||
    !isNonEmptyString(value.at) ||
    (requireSeq && !isSeq(value.seq))
  ) {
    return { ok: false, reason: 'invalid_shape' };
  }
  if (!isRecord(value.payload) || !isPayloadFor(value.type, value.payload)) {
    return { ok: false, reason: 'invalid_shape' };
  }
  const event = {
    sessionId: value.sessionId,
    hostEventId: value.hostEventId,
    at: value.at,
    type: value.type,
    payload: value.payload,
  } as unknown as SessionEvent | SessionEventDraft;
  if (requireSeq) {
    (event as SessionEvent).seq = value.seq as number;
  }
  if (sessionPayloadBytes(event) > SESSION_EVENT_PAYLOAD_MAX_BYTES) {
    return { ok: false, reason: 'too_large' };
  }
  return { ok: true, event };
}

function isPayloadFor(type: SessionEventType, payload: Record<string, unknown>): boolean {
  switch (type) {
    case 'message':
      return (
        (payload.role === 'user' || payload.role === 'agent') &&
        typeof payload.text === 'string' &&
        typeof payload.final === 'boolean' &&
        (payload.kind === undefined || payload.kind === 'text' || payload.kind === 'thinking') &&
        isOptionalString(payload.messageId) &&
        (payload.author === undefined ||
          (isRecord(payload.author) &&
            isNonEmptyString(payload.author.sub) &&
            typeof payload.author.name === 'string'))
      );
    case 'tool':
      return (
        isNonEmptyString(payload.callId) &&
        isNonEmptyString(payload.name) &&
        (payload.state === 'started' ||
          payload.state === 'updated' ||
          payload.state === 'finished') &&
        isOptionalString(payload.summary) &&
        (payload.outcome === undefined || payload.outcome === 'ok' || payload.outcome === 'failed')
      );
    case 'permission':
      return (
        isNonEmptyString(payload.requestId) &&
        (payload.state === 'requested' ||
          payload.state === 'decided' ||
          payload.state === 'expired') &&
        (payload.options === undefined ||
          (Array.isArray(payload.options) && payload.options.every(isPermissionOption))) &&
        (payload.decision === undefined || isPermissionOption(payload.decision)) &&
        isOptionalString(payload.decidedBy) &&
        isOptionalString(payload.decidedByName) &&
        isOptionalString(payload.description)
      );
    case 'status':
      return (
        (payload.state === 'working' ||
          payload.state === 'idle' ||
          payload.state === 'blocked' ||
          payload.state === 'error') &&
        isOptionalString(payload.detail) &&
        isOptionalString(payload.commandId)
      );
    case 'file':
      return (
        isNonEmptyString(payload.path) &&
        (payload.change === 'created' ||
          payload.change === 'modified' ||
          payload.change === 'uploaded') &&
        isOptionalNumber(payload.bytes)
      );
    case 'usage':
      return (
        isOptionalNumber(payload.inputTokens) &&
        isOptionalNumber(payload.outputTokens) &&
        isOptionalNumber(payload.totalTokens) &&
        isOptionalString(payload.model)
      );
    case 'github':
      return (
        isNonEmptyString(payload.requestId) &&
        isGithubRepository(payload.repository) &&
        (payload.state === 'pending' || isGithubAccessResolution(payload.state))
      );
    case 'lifecycle':
      return (
        (payload.state === 'started' ||
          payload.state === 'resumed' ||
          payload.state === 'ended' ||
          payload.state === 'turn_started' ||
          payload.state === 'turn_ended') &&
        isOptionalString(payload.harnessSessionId) &&
        isOptionalString(payload.reason) &&
        isOptionalString(payload.continuesFrom) &&
        isOptionalString(payload.hostId)
      );
  }
}

export interface SessionHelloFrame {
  type: 'hello';
  protocol: number;
  agentId: string;
  /** #379 — additive capabilities the host can carry. Absent on a pre-#379
   *  host, which answers every file route `409 files_unsupported`. */
  features?: SessionHostFeature[];
}

export interface SessionEventFrame {
  type: 'event';
  event: SessionEventDraft;
}

export interface SessionAckFrame {
  type: 'ack';
  sessionId: string;
  upTo: number;
  /** The host event id of the event at `upTo`; the host trims its journal
   *  through it. Empty on the resume ack: nothing to trim. */
  hostEventId: string;
}

/** Console → host: this session is terminal (the owner deleted its row, or a
 *  connect/replay found it gone). The host drops the session's unacknowledged
 *  journal events and forgets it; the channel stays open for every other
 *  session (#362). */
export interface SessionRevokedFrame {
  type: 'revoked';
  sessionId: string;
  reason: 'session_deleted' | 'session_not_found';
}

export interface SessionCommandFrame {
  type: 'command';
  id: string;
  command: SessionCommand;
}

/** The host confirms one executed command; `id` is the outbox row id. */
export interface SessionCommandAckFrame {
  type: 'command_ack';
  id: string;
}

/** The console's effective per-skill bounds, carried on the first chunk of an
 *  `install_skills` delivery so the host enforces the operator's settings. */
export interface SkillInstallLimits {
  maxBytes: number;
  maxFiles: number;
  maxDepth: number;
}

/** Host → console: the outcome of one `install_skills` delivery (#368). Not a
 *  journaled session event: losing it means the console re-sends the install
 *  after the next hello, which the host answers as a no-op. */
export interface SkillInstalledFrame {
  type: 'skill_installed';
  installId: string;
  skillId: string;
  revision: string;
  ok: boolean;
  /** `unsupported`: the adapter has no skill directory; `invalid_entry`: a
   *  frame failed the host's own path/shape checks; `limit_exceeded`: a SENT
   *  bound (named in `bound`) was hit; `io`: the write failed. */
  code?: 'unsupported' | 'invalid_entry' | 'limit_exceeded' | 'io';
  /** `limit_exceeded`: which bound refused the skill. */
  bound?: 'bytes' | 'files' | 'depth';
}

/** #379 — every terminal file-transfer failure. Codes only: a path, a name or
 *  an `fs` message never travels on a frame. */
export type FileTransferCode =
  | 'busy'
  | 'invalid_transfer'
  | 'invalid_path'
  | 'too_large'
  | 'digest_mismatch'
  | 'not_found'
  | 'not_regular'
  | 'io'
  | 'aborted'
  /** The import failed after replacing entries and at least one original
   *  could not be restored and verified: its backup was left in place for
   *  inspection. The target is not guaranteed to be what it was. */
  | 'rollback_incomplete';

const FILE_TRANSFER_CODES: readonly FileTransferCode[] = [
  'busy',
  'invalid_transfer',
  'invalid_path',
  'too_large',
  'digest_mismatch',
  'not_found',
  'not_regular',
  'io',
  'aborted',
  'rollback_incomplete',
];

/** Console → host. The path is home-relative and its first segment is
 *  `uploads`; `bytes` is the exact body length (Content-Length required). */
export interface FilePutBeginFrame {
  type: 'file_put_begin';
  transferId: string;
  sessionId: string;
  path: string;
  bytes: number;
  limits: { maxBytes: number };
}
export interface FileChunkFrame {
  type: 'file_chunk';
  transferId: string;
  chunkIndex: number;
  /** base64 of at most `SESSION_FILE_CHUNK_BYTES` raw bytes. */
  data: string;
}
export interface FilePutEndFrame {
  type: 'file_put_end';
  transferId: string;
  sha256: string;
}
export interface FileAbortFrame {
  type: 'file_abort';
  transferId: string;
}
export interface FileGetFrame {
  type: 'file_get';
  transferId: string;
  path: string;
  limits: { maxBytes: number };
}
export interface FileChunkAckFrame {
  type: 'file_chunk_ack';
  transferId: string;
  chunkIndex: number;
}
/** The current step's answer: begin accepted / put committed (ok), or the
 *  terminal failure. One frame type keeps the union small; the transfer
 *  state machine knows which step it is waiting for. */
export interface FileResultFrame {
  type: 'file_result';
  transferId: string;
  ok: boolean;
  code?: FileTransferCode;
  bytes?: number;
}
/** Host → console: every chunk of a download has been sent and acked. */
export interface FileEndFrame {
  type: 'file_end';
  transferId: string;
}

/** Console → host (agent-scoped, never an outbox command). */
export interface FileListRequestFrame {
  type: 'file_list';
  requestId: string;
  dir: SessionFileDir;
}
export interface FileListEntry {
  name: string;
  bytes: number;
  modifiedAt: string;
}
export interface FileListResultFrame {
  type: 'file_list_result';
  requestId: string;
  ok: boolean;
  entries?: FileListEntry[];
  /** The directory held more files than fit the frame budget: the list is
   *  the sorted prefix, and the console tells the user it was cut. */
  truncated?: boolean;
  code?: FileTransferCode;
}

// --- #381 — archive export/import over the file channel ---------------------
// One directory under the home travels as a tar stream. `file_export` opens
// an outbound archive (`file_export_begin` announces size/entries, then the
// existing `file_chunk`/`file_chunk_ack`/`file_end` flow carries it);
// `file_import_begin` opens an inbound one (the existing `file_result` acks
// the begin, `file_chunk`s carry the body, `file_put_end` finalises it and
// `file_import_result` reports the committed archive). Every entry is a
// regular file or a directory; links are refused, so an archive can never
// place content outside the named directory.

/** Console → host: export the directory `dir` as a tar stream. */
export interface FileExportFrame {
  type: 'file_export';
  transferId: string;
  dir: string;
  limits: { maxBytes: number };
}
/** Host → console: the export's size and the accepted start. */
export interface FileExportBeginFrame {
  type: 'file_export_begin';
  transferId: string;
  ok: boolean;
  bytes?: number;
  entries?: number;
  code?: FileTransferCode;
}
/** Console → host: import a tar body of `bytes` into `dir`. */
export interface FileImportBeginFrame {
  type: 'file_import_begin';
  transferId: string;
  dir: string;
  bytes: number;
  limits: { maxBytes: number };
}
/** Host → console: the import committed (`bytes`/`entries` verified) or the
 *  terminal failure. Nothing was written on a failure. */
export interface FileImportResultFrame {
  type: 'file_import_result';
  transferId: string;
  ok: boolean;
  bytes?: number;
  entries?: number;
  code?: FileTransferCode;
}

// --- #381 — save points and the memory remote -------------------------------
// The console asks the host; every request carries a UUID `requestId`. None
// of these frames ever carries file content; the only secret is a push
// credential, which rides `memory_push`/`memory_credential_reply` and is
// never logged (invariant 3).

/** A save point as the host reports it (newest first, bounded). */
export interface SessionSavePointListRequestFrame {
  type: 'save_point_list';
  requestId: string;
}
export interface SavePointListResultFrame {
  type: 'save_point_list_result';
  requestId: string;
  ok: boolean;
  savePoints?: SavePoint[];
  memory?: SavePointMemoryStatus;
  code?: SavePointErrorCode;
}
export interface SessionSavePointRevertFrame {
  type: 'save_point_revert';
  requestId: string;
  commit: string;
}
export interface SessionSavePointTagFrame {
  type: 'save_point_tag';
  requestId: string;
  commit: string;
  name: string;
}
/** Revert and tag share one answer; `commit` is the new revert commit or the
 *  tagged commit. */
export interface SavePointOpResultFrame {
  type: 'save_point_op_result';
  requestId: string;
  ok: boolean;
  commit?: string;
  savePoint?: SavePoint;
  tag?: string;
  code?: SavePointErrorCode;
}
/** Console → host: push HEAD to `url`. `credential` (when present) is the
 *  single-use value the console relayed; the host puts it in the child's env
 *  only. `credentialName` is metadata for the host's log code, never a value. */
export interface MemoryPushFrame {
  type: 'memory_push';
  requestId: string;
  url: string;
  credentialName?: string;
  credential?: string;
}
export interface MemoryPushResultFrame {
  type: 'memory_push_result';
  requestId: string;
  ok: boolean;
  code?: MemoryPushErrorCode;
}
/** Unsolicited setup state (never content): `ready` after a successful
 *  `git status` or commit, `save_point_failed` with a fixed code after a
 *  failed commit, `push_failed` with a push code after a failed per-turn
 *  push (a setup problem, never a turn failure). */
export interface MemoryStatusFrame {
  type: 'memory_status';
  state: 'ready' | 'save_point_failed' | 'push_failed';
  code?: string;
}
/** Console → host: the per-agent remote the backend owns (`url: null`
 *  clears it). The host keeps only this in memory; it is resent at hello and
 *  after every PUT. A credential NAME rides it, never a value. */
export interface MemoryRemoteSetFrame {
  type: 'memory_remote_set';
  url: string | null;
  credentialName: string | null;
}
/** Host → console: the console resumes a push that found no in-memory value
 *  by requesting the named credential over the authenticated channel. The
 *  frame names the exact remote URL the host is about to push: the console
 *  answers only when its configured remote matches both, so a remote the
 *  owner changed meanwhile cannot lend its credential to an older URL. */
export interface MemoryCredentialRequestFrame {
  type: 'memory_credential_request';
  requestId: string;
  credentialName: string;
  url: string;
}
export interface MemoryCredentialReplyFrame {
  type: 'memory_credential_reply';
  requestId: string;
  credential?: string;
}
/** #638 — `owner/repo` as the helper delivers it (`credential.useHttpPath`,
 *  `.git` suffix stripped by the host before sending). Lowercased, one
 *  slash, both halves non-empty, no `..`. */
export const GITHUB_REPOSITORY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}$/;
export const GITHUB_REPOSITORY_MAX_CHARS = 201;
/** The fixed set the console can answer with — never GitHub's body text. */
export const GITHUB_ACCESS_RESOLUTIONS = [
  'allowed',
  'needs_grant',
  'not_in_installation',
  'app_not_installed',
  'waiting_for_org_owner',
  'not_possible',
] as const;

/** #638 — the env var under which the sandbox supervisor injects the
 *  GitHub provider placeholder; the console NEVER sets it in the composed
 *  spec (the profile's `env_vars` declares it, like `JUKEBOX_CHANNEL_TOKEN`).
 *  The image-side helper reads exactly this name; its VALUE in the sandbox
 *  is the `openshell:resolve:env:<name>` placeholder the egress proxy
 *  substitutes at github.com/api.github.com (S18 pattern). One name for App
 *  and PAT modes. Non-secret: a placeholder is not a value (invariant 3). */
export const GITHUB_TOKEN_ENV = 'GITHUB_TOKEN';

/** #638 — one non-secret env fact composeAgentEnvironment writes when the
 *  deployment configures a GitHub App: `app` (an installation token will
 *  be minted by the token service) or `pat` (a relayed PAT, #641). The
 *  harness hook reads it to decide co-author attribution. */
export const JUKEBOX_GITHUB_AUTH_ENV = 'JUKEBOX_GITHUB_AUTH';
export type GithubAccessResolution = (typeof GITHUB_ACCESS_RESOLUTIONS)[number];
/** Host → console: the sandbox's credential helper asks whether this agent
 *  may use `owner/repo`. Names the repository and nothing else (invariant 9);
 *  the agent's identity rides the channel, never the frame. */
export interface GithubAccessRequestFrame {
  type: 'github_access_request';
  requestId: string;
  repository: string;
}
/** Console → host: the answer. `pending` tells the helper to keep waiting
 *  (the console polls the installation while the owner decides); every other
 *  value is terminal and maps to a fixed helper message. */
export interface GithubAccessReplyFrame {
  type: 'github_access_reply';
  requestId: string;
  state: 'pending' | GithubAccessResolution;
}

export type SessionFrame =
  | SessionHelloFrame
  | SessionEventFrame
  | SessionAckFrame
  | SessionRevokedFrame
  | SessionCommandFrame
  | SessionCommandAckFrame
  | SkillInstalledFrame
  | FilePutBeginFrame
  | FileChunkFrame
  | FilePutEndFrame
  | FileAbortFrame
  | FileGetFrame
  | FileChunkAckFrame
  | FileResultFrame
  | FileEndFrame
  | FileListRequestFrame
  | FileListResultFrame
  | FileExportFrame
  | FileExportBeginFrame
  | FileImportBeginFrame
  | FileImportResultFrame
  | SessionSavePointListRequestFrame
  | SavePointListResultFrame
  | SessionSavePointRevertFrame
  | SessionSavePointTagFrame
  | SavePointOpResultFrame
  | MemoryPushFrame
  | MemoryPushResultFrame
  | MemoryStatusFrame
  | MemoryRemoteSetFrame
  | MemoryCredentialRequestFrame
  | MemoryCredentialReplyFrame
  | GithubAccessRequestFrame
  | GithubAccessReplyFrame;

export type SessionCommand =
  | {
      kind: 'session_new';
      sessionId: string;
      /** #376 — the harness session this start replaces (the connect gate's
       *  catalog-declined path). The host echoes it on the `started` event
       *  only when it actually created a session; a host that still holds the
       *  console session ignores it. Omitted by the session-create route. */
      continuesFrom?: string;
    }
  | { kind: 'session_load'; sessionId: string; harnessSessionId: string }
  | { kind: 'prompt'; sessionId: string; harnessSessionId?: string; text: string }
  | { kind: 'cancel'; sessionId: string }
  | {
      kind: 'permission_decision';
      sessionId: string;
      requestId: string;
      decision: PermissionOption;
    }
  // #368 — one frame carries ONE chunk of ONE file; `chunks` is that file's
  // chunk count, `chunkIndex` its 0-based position, and `done` marks the last
  // chunk of the skill's last file. `entry.mode` is 0644 or 0755 (normalized
  // to a non-executable 0644 by the host). The command is agent-scoped: it
  // starts before any session, so it carries no `sessionId`.
  | {
      kind: 'install_skills';
      installId: string;
      skillId: string;
      revision: string;
      chunkIndex: number;
      chunks: number;
      done: boolean;
      /** The console's effective per-skill bounds; first chunk only. */
      limits?: SkillInstallLimits;
      entry?: { path: string; mode: number; bytesBase64: string };
    };

export type SessionCommandKind = SessionCommand['kind'];

export const SESSION_COMMAND_KINDS = [
  'session_new',
  'session_load',
  'prompt',
  'cancel',
  'permission_decision',
  'install_skills',
] as const satisfies readonly SessionCommandKind[];

const TRANSFER_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function isTransferId(value: unknown): value is string {
  return typeof value === 'string' && TRANSFER_ID_PATTERN.test(value);
}

function isFileTransferCode(value: unknown): value is FileTransferCode {
  return typeof value === 'string' && (FILE_TRANSFER_CODES as readonly string[]).includes(value);
}

/** Canonical base64: length % 4 === 0, the alphabet, at most two padding
 *  characters; returns the decoded byte count or undefined. */
function base64Bytes(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) {
    return undefined;
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    return undefined;
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

function isFileLimits(value: unknown): value is { maxBytes: number } {
  return (
    isRecord(value) &&
    typeof value.maxBytes === 'number' &&
    Number.isInteger(value.maxBytes) &&
    value.maxBytes >= 1 &&
    value.maxBytes <= SESSION_FILE_MAX_BYTES_CEILING
  );
}

function isFileListEntry(value: unknown): value is FileListEntry {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    UTF8.encode(value.name).length <= SESSION_FILE_COMPONENT_MAX_BYTES &&
    typeof value.bytes === 'number' &&
    Number.isInteger(value.bytes) &&
    value.bytes >= 0 &&
    typeof value.modifiedAt === 'string'
  );
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

// --- #381 — save-point frame validators -------------------------------------

const REQUEST_ID_PATTERN = /^[0-9a-fA-F-]{8,128}$/;
const CREDENTIAL_MAX_CHARS = 65_536;

function isRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value);
}

function isOptionalCredential(value: unknown): value is string | undefined {
  return (
    value === undefined ||
    (typeof value === 'string' && value.length > 0 && value.length <= CREDENTIAL_MAX_CHARS)
  );
}

function isSavePoint(value: unknown): value is SavePoint {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    /^[0-9a-f]{7,40}$/.test(value.id) &&
    typeof value.time === 'string' &&
    value.time.length > 0 &&
    value.time.length <= 40 &&
    (value.sessionId === null || isNonEmptyString(value.sessionId)) &&
    (value.turn === null || isPositiveInt(value.turn)) &&
    isNonNegativeInt(value.filesChanged) &&
    Array.isArray(value.tags) &&
    value.tags.length <= 64 &&
    value.tags.every((tag) => typeof tag === 'string' && tag.length <= 64)
  );
}

function isSavePointMemoryStatus(value: unknown): value is SavePointMemoryStatus {
  return (
    isRecord(value) &&
    typeof value.ready === 'boolean' &&
    (value.lastErrorCode === null ||
      (typeof value.lastErrorCode === 'string' && value.lastErrorCode.length <= 64))
  );
}

function isSavePointErrorCode(value: unknown): value is SavePointErrorCode {
  return typeof value === 'string' && (SAVE_POINT_ERROR_CODES as readonly string[]).includes(value);
}

function isMemoryPushErrorCode(value: unknown): value is MemoryPushErrorCode {
  return (
    typeof value === 'string' && (MEMORY_PUSH_ERROR_CODES as readonly string[]).includes(value)
  );
}

function isGithubRepository(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= GITHUB_REPOSITORY_MAX_CHARS &&
    GITHUB_REPOSITORY_PATTERN.test(value)
  );
}

function isGithubAccessResolution(value: unknown): value is GithubAccessResolution {
  return (
    typeof value === 'string' && (GITHUB_ACCESS_RESOLUTIONS as readonly string[]).includes(value)
  );
}

export function isSessionFrame(value: unknown): value is SessionFrame {
  if (!isRecord(value)) {
    return false;
  }
  switch (value.type) {
    case 'hello':
      return (
        typeof value.protocol === 'number' &&
        Number.isInteger(value.protocol) &&
        isNonEmptyString(value.agentId) &&
        (value.features === undefined ||
          (Array.isArray(value.features) &&
            value.features.every(
              (feature) =>
                typeof feature === 'string' &&
                (SESSION_HOST_FEATURES as readonly string[]).includes(feature),
            )))
      );
    case 'event':
      return isSessionEventDraft(value.event);
    case 'ack':
      return (
        isNonEmptyString(value.sessionId) &&
        isSeqOrZero(value.upTo) &&
        // The resume ack carries no host id (empty = trim nothing); an event
        // ack carries the id of the event at `upTo`.
        typeof value.hostEventId === 'string'
      );
    case 'revoked':
      return (
        isNonEmptyString(value.sessionId) &&
        (value.reason === 'session_deleted' || value.reason === 'session_not_found')
      );
    case 'command':
      return isNonEmptyString(value.id) && isSessionCommand(value.command);
    case 'command_ack':
      return isNonEmptyString(value.id);
    case 'skill_installed':
      return (
        isNonEmptyString(value.installId) &&
        typeof value.skillId === 'string' &&
        isNonEmptyString(value.skillId) &&
        typeof value.revision === 'string' &&
        isNonEmptyString(value.revision) &&
        typeof value.ok === 'boolean' &&
        (value.code === undefined ||
          value.code === 'unsupported' ||
          value.code === 'invalid_entry' ||
          value.code === 'limit_exceeded' ||
          value.code === 'io') &&
        (value.bound === undefined ||
          value.bound === 'bytes' ||
          value.bound === 'files' ||
          value.bound === 'depth')
      );
    case 'file_put_begin':
      return (
        isTransferId(value.transferId) &&
        isNonEmptyString(value.sessionId) &&
        normalizeAgentRelativePath(value.path) !== undefined &&
        isNonNegativeInt(value.bytes) &&
        isFileLimits(value.limits) &&
        value.bytes <= value.limits.maxBytes
      );
    case 'file_get':
      return (
        isTransferId(value.transferId) &&
        normalizeAgentRelativePath(value.path) !== undefined &&
        isFileLimits(value.limits)
      );
    case 'file_chunk': {
      const decoded = base64Bytes(value.data);
      return (
        isTransferId(value.transferId) &&
        isNonNegativeInt(value.chunkIndex) &&
        decoded !== undefined &&
        decoded <= SESSION_FILE_CHUNK_BYTES
      );
    }
    case 'file_put_end':
      return (
        isTransferId(value.transferId) &&
        typeof value.sha256 === 'string' &&
        /^[0-9a-f]{64}$/.test(value.sha256)
      );
    case 'file_abort':
    case 'file_end':
      return isTransferId(value.transferId);
    case 'file_chunk_ack':
      return isTransferId(value.transferId) && isNonNegativeInt(value.chunkIndex);
    case 'file_result':
      return (
        isTransferId(value.transferId) &&
        typeof value.ok === 'boolean' &&
        (value.code === undefined || isFileTransferCode(value.code)) &&
        (value.bytes === undefined || isNonNegativeInt(value.bytes))
      );
    case 'file_list':
      return (
        isNonEmptyString(value.requestId) &&
        typeof value.dir === 'string' &&
        (SESSION_FILE_DIRS as readonly string[]).includes(value.dir)
      );
    case 'file_list_result':
      return (
        isNonEmptyString(value.requestId) &&
        typeof value.ok === 'boolean' &&
        (value.entries === undefined ||
          (Array.isArray(value.entries) &&
            value.entries.length <= SESSION_FILE_LIST_MAX_ENTRIES &&
            value.entries.every(isFileListEntry))) &&
        (value.truncated === undefined || typeof value.truncated === 'boolean') &&
        (value.code === undefined || isFileTransferCode(value.code))
      );
    case 'file_export':
      return (
        isTransferId(value.transferId) &&
        parseArchiveDir(value.dir) !== undefined &&
        isFileLimits(value.limits)
      );
    case 'file_import_begin':
      return (
        isTransferId(value.transferId) &&
        parseArchiveDir(value.dir) !== undefined &&
        isNonNegativeInt(value.bytes) &&
        isFileLimits(value.limits) &&
        value.bytes <= value.limits.maxBytes
      );
    case 'file_export_begin':
    case 'file_import_result':
      return (
        isTransferId(value.transferId) &&
        typeof value.ok === 'boolean' &&
        (value.bytes === undefined || isNonNegativeInt(value.bytes)) &&
        (value.entries === undefined || isNonNegativeInt(value.entries)) &&
        (value.code === undefined || isFileTransferCode(value.code))
      );
    case 'save_point_list':
      return isRequestId(value.requestId);
    case 'save_point_revert':
      return isRequestId(value.requestId) && parseSavePointCommit(value.commit) !== undefined;
    case 'save_point_tag':
      return (
        isRequestId(value.requestId) &&
        parseSavePointCommit(value.commit) !== undefined &&
        parseSavePointTag(value.name) !== undefined
      );
    case 'save_point_list_result':
      return (
        isRequestId(value.requestId) &&
        typeof value.ok === 'boolean' &&
        (value.savePoints === undefined ||
          (Array.isArray(value.savePoints) &&
            value.savePoints.length <= SAVE_POINT_LIST_MAX &&
            value.savePoints.every(isSavePoint))) &&
        (value.memory === undefined || isSavePointMemoryStatus(value.memory)) &&
        (value.code === undefined || isSavePointErrorCode(value.code))
      );
    case 'save_point_op_result':
      return (
        isRequestId(value.requestId) &&
        typeof value.ok === 'boolean' &&
        (value.commit === undefined ||
          (typeof value.commit === 'string' && /^[0-9a-f]{7,40}$/.test(value.commit))) &&
        (value.savePoint === undefined || isSavePoint(value.savePoint)) &&
        (value.tag === undefined ||
          (typeof value.tag === 'string' && value.tag.length > 0 && value.tag.length <= 64)) &&
        (value.code === undefined || isSavePointErrorCode(value.code))
      );
    case 'memory_push':
      return (
        isRequestId(value.requestId) &&
        parseMemoryRemoteUrl(value.url) !== undefined &&
        (value.credentialName === undefined ||
          (isNonEmptyString(value.credentialName) && value.credentialName.length <= 128)) &&
        isOptionalCredential(value.credential)
      );
    case 'memory_push_result':
      return (
        isRequestId(value.requestId) &&
        typeof value.ok === 'boolean' &&
        (value.code === undefined || isMemoryPushErrorCode(value.code))
      );
    case 'memory_status':
      return (
        (value.state === 'ready' ||
          value.state === 'save_point_failed' ||
          value.state === 'push_failed') &&
        (value.code === undefined ||
          (typeof value.code === 'string' && value.code.length > 0 && value.code.length <= 64))
      );
    case 'memory_remote_set':
      return (
        (value.url === null || parseMemoryRemoteUrl(value.url) !== undefined) &&
        (value.credentialName === null ||
          (isNonEmptyString(value.credentialName) && value.credentialName.length <= 128))
      );
    case 'memory_credential_request':
      return (
        isRequestId(value.requestId) &&
        isNonEmptyString(value.credentialName) &&
        value.credentialName.length <= 128 &&
        parseMemoryRemoteUrl(value.url) !== undefined
      );
    case 'memory_credential_reply':
      return isRequestId(value.requestId) && isOptionalCredential(value.credential);
    case 'github_access_request':
      return isRequestId(value.requestId) && isGithubRepository(value.repository);
    case 'github_access_reply':
      return (
        isRequestId(value.requestId) &&
        (value.state === 'pending' || isGithubAccessResolution(value.state))
      );
    default:
      return false;
  }
}

export function isSessionCommand(value: unknown): value is SessionCommand {
  if (!isRecord(value)) {
    return false;
  }
  switch (value.kind) {
    case 'session_new':
      return isNonEmptyString(value.sessionId) && isOptionalString(value.continuesFrom);
    case 'session_load':
      return isNonEmptyString(value.sessionId) && isNonEmptyString(value.harnessSessionId);
    case 'prompt':
      return (
        isNonEmptyString(value.sessionId) &&
        typeof value.text === 'string' &&
        isOptionalString(value.harnessSessionId)
      );
    case 'cancel':
      return isNonEmptyString(value.sessionId);
    case 'permission_decision':
      return (
        isNonEmptyString(value.sessionId) &&
        isNonEmptyString(value.requestId) &&
        isPermissionOption(value.decision)
      );
    case 'install_skills': {
      const entry = value.entry;
      const limits = value.limits;
      return (
        isNonEmptyString(value.installId) &&
        typeof value.skillId === 'string' &&
        SKILL_ID_PATTERN.test(value.skillId) &&
        typeof value.revision === 'string' &&
        /^[0-9a-f]{40}$/.test(value.revision) &&
        isSeqOrZero(value.chunkIndex) &&
        isSeqOrZero(value.chunks) &&
        value.chunks > 0 &&
        value.chunkIndex < value.chunks &&
        typeof value.done === 'boolean' &&
        (limits === undefined ||
          (isRecord(limits) &&
            isPositiveInt(limits.maxBytes) &&
            isPositiveInt(limits.maxFiles) &&
            isPositiveInt(limits.maxDepth))) &&
        (entry === undefined ||
          (isRecord(entry) &&
            isNonEmptyString(entry.path) &&
            typeof entry.mode === 'number' &&
            (entry.mode === 0o644 || entry.mode === 0o755) &&
            typeof entry.bytesBase64 === 'string'))
      );
    }
    default:
      return false;
  }
}

// Channel endpoint. The console host and port come from AUTH_PUBLIC_URL; the
// provider profile and the console's own upgrade listener must agree on them.
export const CONSOLE_CHANNEL_PATH_PREFIX = '/agent-channel/';

export function channelPathFor(agentId: string): string {
  return `${CONSOLE_CHANNEL_PATH_PREFIX}${encodeURIComponent(agentId)}`;
}

/** `wss:` for an https origin; `ws:` only for a loopback origin (local dev).
 *  Host and port are AUTH_PUBLIC_URL's, never a gateway-derived name. */
export function channelUrlFor(publicOrigin: string, agentId: string): string {
  const url = parseOrigin(publicOrigin);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('channelUrlFor: AUTH_PUBLIC_URL must be an http(s) origin');
  }
  const secure = url.protocol === 'https:';
  if (!secure && !isLoopbackHostname(url.hostname)) {
    throw new Error('channelUrlFor: plain ws: is only allowed for a loopback origin');
  }
  return `${secure ? 'wss' : 'ws'}://${url.host}${channelPathFor(agentId)}`;
}

/** The session-host executable baked into the ocbox image (#357). */
export const SESSION_HOST_PATH = '/usr/local/bin/jukebox-session-host';
/** #505 — the canonical-main-process wrapper baked into a chat harness image
 *  (ocbox, hmbox, cxbox, ccbox, qcbox, ompbox): the create spec's `command`
 *  runs it so the host starts with the sandbox instead of the reconciler's
 *  post-grace exec (ADR-016 §7). */
export const SESSION_HOST_MAIN_PATH = '/usr/local/bin/jukebox-session-host-main';
/** The channel provider's binary allow-list — NOT `HARNESS_BINARIES`. */
export const SESSION_CHANNEL_BINARIES = [SESSION_HOST_PATH] as const;

/** Composed non-secret env (#354). No `JUKEBOX_SESSION_HOST`.
 *  `harnessKey` (#378) lets one session host binary select its ACP adapter;
 *  an old console that never sets it leaves the host on its ocbox default. */
export const SESSION_ENV_NAMES = {
  channelUrl: 'JUKEBOX_CHANNEL_URL',
  agentId: 'JUKEBOX_AGENT_ID',
  sessionCommand: 'JUKEBOX_SESSION_COMMAND', // JSON argv array
  permissionTimeout: 'JUKEBOX_PERMISSION_TIMEOUT_S', // mirrors the deploy setting
  harnessKey: 'JUKEBOX_HARNESS',
} as const;

/** #638 — the deterministic name of the per-agent GitHub provider slot.
 *  `aj-github-<agentId>`. The composed sentinel credential is non-functional;
 *  #637's token service and #641's PAT relay replace only the value. */
export const githubAccessProviderName = (agentId: string): string => `aj-github-${agentId}`;
export const GITHUB_ACCESS_PROVIDER_PATTERN = /^aj-github-[0-9a-f-]{36}$/;

/** The provider-injected placeholder key; never set by the composer. */
export const SESSION_CHANNEL_TOKEN_ENV = 'JUKEBOX_CHANNEL_TOKEN';
/** The OpenShell profile the GitHub provider slot uses (and the token
 *  service mints under). Non-secret. */
export const OPENSHELL_GITHUB_PROFILE_ID = 'github-https';
export const OPENSHELL_ENV_PLACEHOLDER_PREFIX = 'openshell:resolve:env:';

/** #373 — the durable `agent_runtime.last_error` code of the session-host
 *  supervision bound (8 failed ensures). The code WORD is the wire contract
 *  (`AgentSummary.errorCode`); the UI maps it to the "try Recreate" copy.
 *  Never carries content: it is a fixed identifier, not gateway text. */
export const SESSION_CHANNEL_UNAVAILABLE_CODE = 'session_channel_unavailable';

/** One argv token of `JUKEBOX_SESSION_COMMAND`: a bare word, or a flag with an
 *  optional value (`-x`, `--model`, `--flag=value`); no whitespace/shell chars. */
export const SESSION_COMMAND_TOKEN_PATTERN =
  /^(?:[A-Za-z0-9_./:@-]+|--?[A-Za-z0-9_./:@-]+(?:=[A-Za-z0-9_./:@-]*)?)$/;

export const HARNESS_INTERFACES = ['chat', 'terminal', 'web'] as const;
export type HarnessInterface = (typeof HARNESS_INTERFACES)[number];

export function isHarnessInterface(value: unknown): value is HarnessInterface {
  return typeof value === 'string' && (HARNESS_INTERFACES as readonly string[]).includes(value);
}

/** The catalog fields that decide whether an agent can start a chat session
 *  (#354 adds them to the catalog row; `web` is accepted but unused in M23). */
export interface ChatCapabilityDeclaration {
  interfaces: readonly HarnessInterface[];
  sessionCommand: readonly string[] | null | undefined;
}

/** A `chat` declaration plus a non-empty, shell-free `session_command` argv. */
export function isChatDeclared(harness: ChatCapabilityDeclaration): boolean {
  if (!harness.interfaces.includes('chat')) {
    return false;
  }
  const command = harness.sessionCommand;
  return (
    Array.isArray(command) &&
    command.length > 0 &&
    command.every((token) => typeof token === 'string' && SESSION_COMMAND_TOKEN_PATTERN.test(token))
  );
}

/** Lowercased hostname of AUTH_PUBLIC_URL, or undefined when unparsable. */
export function consoleChannelHostname(publicOrigin: string): string | undefined {
  const url = tryParseOrigin(publicOrigin);
  return url === undefined ? undefined : bareHostname(url.hostname);
}

/** The endpoint port for the provider profile: AUTH_PUBLIC_URL's port, 443
 *  when the URL omits one; undefined when unparsable. */
export function consoleChannelPort(publicOrigin: string): number | undefined {
  const url = tryParseOrigin(publicOrigin);
  if (url === undefined) {
    return undefined;
  }
  return url.port === '' ? 443 : Number(url.port);
}

/** True only for the console host: trims, strips a :port and IPv6 brackets,
 *  lowercases, strips one trailing dot; false for an unparsable host. */
export function isConsoleChannelHost(host: string, publicOrigin: string): boolean {
  const expected = consoleChannelHostname(publicOrigin);
  if (expected === undefined) {
    return false;
  }
  return normalizeHostToken(host) === expected;
}

// API shapes and path builders (#355 routes; the decision body is #356's).
const enc = encodeURIComponent;

export const agentSessionsPath = (agentId: string) => `/api/agents/${enc(agentId)}/sessions`;
export const agentSessionPath = (agentId: string, sessionId: string) =>
  `${agentSessionsPath(agentId)}/${enc(sessionId)}`;
const after = (path: string, afterSeq?: number) =>
  afterSeq === undefined ? path : `${path}?after=${afterSeq}`;
export const agentSessionEventsPath = (agentId: string, sessionId: string, afterSeq?: number) =>
  after(`${agentSessionPath(agentId, sessionId)}/events`, afterSeq);
export const agentSessionStreamPath = (agentId: string, sessionId: string, afterSeq?: number) =>
  after(`${agentSessionPath(agentId, sessionId)}/stream`, afterSeq);
export const agentSessionMessagesPath = (agentId: string, sessionId: string) =>
  `${agentSessionPath(agentId, sessionId)}/messages`;
export const agentSessionCancelPath = (agentId: string, sessionId: string) =>
  `${agentSessionPath(agentId, sessionId)}/cancel`;
export const agentSessionPermissionPath = (agentId: string, sessionId: string, requestId: string) =>
  `${agentSessionPath(agentId, sessionId)}/permissions/${enc(requestId)}`;

// #379 — the Files API. Uploads and downloads travel over the session channel;
// these paths are only the HTTP face.
export const agentFilesPath = (agentId: string) => `/api/agents/${enc(agentId)}/files`;
/** `path` is home-relative for downloads. */
export const agentFileDownloadPath = (agentId: string, path: string) =>
  `${agentFilesPath(agentId)}?path=${enc(path)}`;
export const agentFileListPath = (agentId: string, dir: SessionFileDir) =>
  `${agentFilesPath(agentId)}/list?dir=${enc(dir)}`;
/** `path` is uploads-relative for uploads. */
export const agentFileUploadPath = (
  agentId: string,
  input: { path: string; sessionId: string; count?: number },
) => {
  const q = new URLSearchParams({ path: input.path, sessionId: input.sessionId });
  if (input.count !== undefined) {
    q.set('count', String(input.count));
  }
  return `${agentFilesPath(agentId)}?${q.toString()}`;
};

export interface FileLimitsInfo {
  maxFileBytes: number;
  maxPerRequest: number;
}
export interface FileListResponse {
  dir: SessionFileDir;
  entries: FileListEntry[];
  /** The host's frame budget cut the listing: `entries` is the sorted prefix. */
  truncated: boolean;
  limits: FileLimitsInfo;
}
export interface FileUploadResponse {
  path: string;
  bytes: number;
  sha256: string;
  notified: boolean;
}

export interface SessionSummary {
  id: string;
  agentId: string;
  title: string;
  state: 'active' | 'ended';
  createdBy: string;
  createdAt: string;
  lastEventAt: string | null;
  lastSeq: number;
}
export interface SessionListResponse {
  sessions: SessionSummary[];
}
export interface SessionCreateRequest {
  title?: string;
}
export interface SessionEventsResponse {
  events: SessionEvent[];
  nextSeq: number;
}
export interface SessionMessageRequest {
  text: string;
}
export interface SessionAcceptedResponse {
  sessionId: string;
  seq: number;
  /** #375 — the agent status the message route acted on: `running` when it
   *  did not wake, `starting` when it wrote (or found in flight) the wake
   *  intent. Additive; a pre-#375 server omits it. */
  agentStatus?: AgentStatus;
  /** #375 — the deploy-time wake wait in milliseconds
   *  (`SESSION_WAKE_TIMEOUT_S`); present only with `agentStatus:
   *  'starting'`. The client shows the waking state for at most this long;
   *  the server never expires the stored message. */
  wakeTimeoutMs?: number;
}
export interface SessionActionResponse {
  sessionId: string;
}
export interface PermissionDecisionRequest {
  decision: PermissionOption;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The catalog's skill-id shape (agent schema): lower-case, hyphenated. */
export const SKILL_ID_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isOptionalNumber(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value));
}

function isSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function isSeqOrZero(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isEventType(value: unknown): value is SessionEventType {
  return typeof value === 'string' && (SESSION_EVENT_TYPES as readonly string[]).includes(value);
}

function isPermissionOption(value: unknown): value is PermissionOption {
  return typeof value === 'string' && (PERMISSION_OPTIONS as readonly string[]).includes(value);
}

function tryParseOrigin(publicOrigin: string): URL | undefined {
  try {
    return new URL(publicOrigin);
  } catch {
    return undefined;
  }
}

function parseOrigin(publicOrigin: string): URL {
  const url = tryParseOrigin(publicOrigin);
  if (url === undefined) {
    throw new Error('invalid AUTH_PUBLIC_URL origin');
  }
  return url;
}

function bareHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

function isLoopbackHostname(hostname: string): boolean {
  const host = bareHostname(hostname);
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

/** Normalise a host token for comparison: trim, strip IPv6 brackets, strip a
 *  `:port` from a DNS/IPv4 host, lowercase, drop one trailing dot. */
function normalizeHostToken(host: string): string {
  let token = host.trim();
  if (token.startsWith('[')) {
    const end = token.indexOf(']');
    token = end === -1 ? token.slice(1) : token.slice(1, end);
  } else if (token.split(':').length === 2) {
    token = token.slice(0, token.indexOf(':'));
  }
  token = token.toLowerCase();
  return token.endsWith('.') ? token.slice(0, -1) : token;
}

// ── #640 — the GitHub-access REST surface (grants list/add/remove, the
// caller's installations, pending requests). Ids + the lowercase `owner/repo`
// the caller already knows; never a token, never GitHub's body text.

/** `GET /api/github/installations` — the installations the caller proved
 *  they may act on (the OAuth Setup round-trip). No repository list. */
export interface GithubInstallationsResponse {
  configured: boolean;
  installUrl: string | null;
  installations: GithubInstallationWire[];
}
export interface GithubInstallationWire {
  installationId: string;
  accountId: string;
  accountType: string;
  /** `selected` = the installation snapshot records repository rows; `all`
   *  = it does not (see the grants route: an `all` match with no rows is
   *  `unresolved_repository`). */
  repositorySelection: 'all' | 'selected';
  createdAt: string;
}
export function githubInstallationsPath(): string {
  return '/api/github/installations';
}

/** One granted repository: ids + the lowercase name. */
export interface GithubGrant {
  agentId: string;
  installationId: string;
  repositoryId: string;
  repositoryFullName: string;
  createdAt: string;
}
export interface GithubGrantsResponse {
  grants: GithubGrant[];
}
/** Write body. The explicit triple wins; a full-name-only body resolves
 *  server-side (see the grants route). */
export interface CreateGithubGrantRequest {
  installationId?: string;
  repositoryId?: string;
  repositoryFullName: string;
}
/** 201 answer to a grant write. */
export interface CreateGithubGrantResponse {
  grant: GithubGrant;
}
export function agentGithubGrantsPath(agentId: string): string {
  return `/api/agents/${encodeURIComponent(agentId)}/github-grants`;
}
export function agentGithubGrantRemovePath(agentId: string, repositoryId: string): string {
  return `${agentGithubGrantsPath(agentId)}/${encodeURIComponent(repositoryId)}`;
}

/** One open pending request the owner may act on. */
export interface GithubPendingRequest {
  id: string;
  requestId: string;
  /** Absent for administrators listing for supervision (invariant 9). */
  repositoryFullName?: string;
  createdAt: string;
  expiresAt: string;
}
export interface GithubPendingRequestsResponse {
  requests: GithubPendingRequest[];
}
export function agentGithubAccessRequestsPath(agentId: string): string {
  return `/api/agents/${encodeURIComponent(agentId)}/github-access/requests`;
}
