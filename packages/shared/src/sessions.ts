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

export const SESSION_EVENT_TYPES = [
  'message',
  'tool',
  'permission',
  'status',
  'file',
  'usage',
  'lifecycle',
] as const;
export type SessionEventType = (typeof SESSION_EVENT_TYPES)[number];

export const PERMISSION_OPTIONS = ['allow_once', 'allow_session', 'deny'] as const;
export type PermissionOption = (typeof PERMISSION_OPTIONS)[number];

/** `hello.protocol`; a host reporting another value is refused (#353).
 *  Version 2 (#368): `install_skills` is a shared command kind, so a console
 *  that must deliver offering skills refuses a version-1 host at hello with
 *  `skill_install_unsupported` (an old host would close the socket as an
 *  invalid frame instead). An agent with no recorded skills still accepts 1. */
export const SESSION_PROTOCOL_VERSION = 2;
/** The owner's 256 KiB cap applies to one serialized FRAME (#353 rejects above it). */
export const SESSION_FRAME_MAX_BYTES = 262_144;
/** Agent text is split at this payload bound so the frame that carries it fits. */
export const SESSION_EVENT_PAYLOAD_MAX_BYTES = 245_760;
/** One user message's text (#355 validates it; the event payload bound is wider). */
export const SESSION_MESSAGE_MAX_BYTES = 32_768;
/** Raw bytes of one `install_skills` chunk (#368): base64 inflates by 4/3, so
 *  a chunk is ~171 KiB of base64 and its frame stays well under the cap. */
export const SKILL_INSTALL_CHUNK_BYTES = 131_072;

/** App-defined upgrade close codes, distinct from the TERM_CLOSE_* set. */
export const SESSION_CLOSE_PROTOCOL = 4410;
export const SESSION_CLOSE_FRAME_TOO_LARGE = 4411;
export const SESSION_CLOSE_RATE_LIMIT = 4412;
export const SESSION_CLOSE_FOREIGN = 4413;
export const SESSION_CLOSE_REPLACED = 4414;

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
  | SessionLifecycleEvent;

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

export type SessionFrame =
  | SessionHelloFrame
  | SessionEventFrame
  | SessionAckFrame
  | SessionRevokedFrame
  | SessionCommandFrame
  | SessionCommandAckFrame
  | SkillInstalledFrame;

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

export function isSessionFrame(value: unknown): value is SessionFrame {
  if (!isRecord(value)) {
    return false;
  }
  switch (value.type) {
    case 'hello':
      return (
        typeof value.protocol === 'number' &&
        Number.isInteger(value.protocol) &&
        isNonEmptyString(value.agentId)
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

/** The provider-injected placeholder key; never set by the composer. */
export const SESSION_CHANNEL_TOKEN_ENV = 'JUKEBOX_CHANNEL_TOKEN';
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
