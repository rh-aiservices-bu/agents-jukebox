// Host wiring (#352): starts the channel, owns the harness child lazily,
// executes the five commands, journals before sending, and owns the
// host-side permission scope and backstop. `allow_session` is process
// memory keyed by harness session + tool kind: it re-asks after the host
// restarts and is never a permanent grant (the console never surfaces it as
// "always allow"). All conversation content stays in session events; logs
// carry ids, types, sizes and codes only (invariant 9).
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  checkSessionEventDraft,
  type Harness,
  type PermissionOption,
  SESSION_FRAME_MAX_BYTES,
  type SessionAckFrame,
  type SessionCommand,
  type SessionCommandFrame,
  type SessionEventDraft,
  type SessionEventType,
  type SessionFrame,
  type SessionRevokedFrame,
} from '@agents-jukebox/shared';

import { AcpClient, AcpRpcError } from './acp/client.js';
import type {
  AcpPermissionReply,
  AcpPermissionRequest,
  AcpPromptResult,
  HarnessAdapter,
} from './adapters/adapter.js';
import { selectAdapter } from './adapters/factory.js';
import { ChannelClient, type ChannelHandlers } from './channel/client.js';
import { FileService } from './files.js';
import { GithubAccessRelay } from './github-access.js';
import { DEFAULT_JOURNAL_MAX_BYTES, Journal } from './journal.js';
import { createLogger, type Logger } from './log.js';
import { MemoryRepo } from './memory.js';
import { SkillInstaller, skillInstalledFrame } from './skills.js';

export class AlreadyRunningError extends Error {
  constructor() {
    super('session host already running');
    this.name = 'AlreadyRunningError';
  }
}

export interface SessionHostOptions {
  agentId: string;
  channelUrl: string;
  sessionCommand: string[];
  home: string;
  /** The provider placeholder sent as the bearer credential (S18). */
  channelToken?: string;
  permissionTimeoutS?: number;
  /** Test-only override; production derives it from permissionTimeoutS. */
  permissionBackstopMs?: number;
  journalMaxBytes?: number;
  log?: Logger;
  onFatal?: (code: string) => void;
  now?: () => Date;
  bootId?: string;
  singleInstance?: boolean;
  /** Test-only: the boot replay flush delay (default 50 ms). */
  resendDelayMs?: number;
  /** #378 — the harness key the composed env carries (`JUKEBOX_HARNESS`);
   *  selects the adapter. Absent = ocbox (a pre-#378 console). */
  harness?: Harness;
  /** Test-only adapter override; production builds the catalog's adapter
   *  (OpenCode for every key but hmbox). The canResume=false fallback is
   *  unreachable with a real fake harness otherwise. */
  adapter?: HarnessAdapter;
  /** #381 — the home-relative memory directory (SESSION_HOST_MEMORY_DIR).
   *  Absent = the hmbox default `.hermes`; undefined for every other harness. */
  memoryDir?: string;
}

interface SessionState {
  sessionId: string;
  harnessSessionId: string | null;
  /** Prompt turns (#352/#438): one turn at a time. */
  chain: Promise<void>;
  /** #376 — session_new/session_load (and a prompt's implicit load) run one
   *  at a time, in arrival order. */
  setupChain: Promise<void>;
}

/** #506 — the ACP session warmed at hello, before any console session
 *  exists. In memory only, one per host incarnation: the client that
 *  created it owns it, so a harness exit or a host restart discards it. */
interface WarmSession {
  /** The in-flight (or settled) warm-up: the creating client and its
   *  harness session id, or undefined when it failed or was cancelled. */
  result: Promise<{ client: AcpClient; harnessSessionId: string } | undefined>;
  /** The id once the warm-up settled while still unclaimed; used only to
   *  drop its notifications without the lost-binding warning. */
  harnessSessionId?: string;
  /** Claimed synchronously by the first `session_new` (one winner). */
  claimed: boolean;
}

interface PendingPermission {
  requestId: string;
  sessionId: string;
  harnessSessionId: string;
  toolKind: string | null;
  request: AcpPermissionRequest;
  resolve: (reply: AcpPermissionReply) => void;
  timer: NodeJS.Timeout;
}

/** ACP's own initialize version (S19 proved v1) — deliberately distinct from
 *  the Jukebox channel protocol version (#368 r2 acceptance note). */
export const ACP_PROTOCOL_VERSION = 1;

/** The host's permission backstop: the console's setting + 30 s (S19: the
 *  harness never times out, so the host must). */
export const PERMISSION_BACKSTOP_GRACE_S = 30;

/** The host's permission deadline: the console setting + 30 s (S19). */
export function permissionBackstopMs(permissionTimeoutS: number): number {
  return (permissionTimeoutS + PERMISSION_BACKSTOP_GRACE_S) * 1_000;
}

export class SessionHost {
  private readonly options: Required<
    Pick<SessionHostOptions, 'agentId' | 'channelUrl' | 'sessionCommand' | 'home'>
  > &
    SessionHostOptions;
  private readonly log: Logger;
  private readonly now: () => Date;
  private readonly journal: Journal;
  private readonly channel: ChannelClient;
  private readonly adapter: HarnessAdapter;
  /** #368 — present only when the adapter names a skill directory. */
  private readonly skillInstaller: SkillInstaller | undefined;
  /** #379 — the sandbox-side end of the file transfer frames. */
  private readonly files: FileService;
  /** #381 — the versioned memory repository (hmbox only, when configured). */
  private readonly memory: MemoryRepo | undefined;
  /** #639 — the git-helper/gh local socket relay. */
  private readonly githubAccess: GithubAccessRelay;
  private readonly backstopMs: number;
  private readonly resendDelayMs: number;
  private readonly sessions = new Map<string, SessionState>();
  private readonly consoleByHarness = new Map<string, string>();
  private readonly suppressed = new Set<string>();
  /** #362 — sessions the console revoked: never journal or send again. */
  private readonly revokedSessions = new Set<string>();
  /** #374 fix r6 — sessions with a turn open in THIS incarnation. Every
   *  `turn_ended` for one is stamped with the incarnation id it closes;
   *  an `open` journal record from another incarnation is boot-ended. */
  private readonly openTurns = new Set<string>();
  /** #374 fix r9 — command ids this process is executing. A replay of one is
   *  ignored (the in-flight run journals `completed` and acks); an id the
   *  journal holds as `started` but this set does not is a crashed
   *  incarnation's, so the replay re-executes it. */
  private readonly runningCommands = new Set<string>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  /** Host-owned `allow_session`: keyed by harness session + tool kind (S19). */
  private readonly allowSessionKinds = new Map<string, Set<string>>();
  private acp: AcpClient | undefined;
  private acpStarting: Promise<AcpClient> | undefined;
  /** #506 — the warm ACP session (one per incarnation), and whether the one
   *  attempt has been spent (a reconnect never retries). */
  private warm: WarmSession | undefined;
  private warmAttempted = false;
  private lastProtocolError: string | undefined;
  private resendTimer: NodeJS.Timeout | undefined;
  /** #374 fix r6 — from hello until the boot replay flush, live event frames
   *  are journaled but not sent: the flush sends every pending event in
   *  journal order, so the console's per-session `seq` order always matches
   *  the host's emission order. Without it a delayed replay of an older
   *  `turn_ended` could be stored after a newer live `turn_started`. */
  private replayPending = false;
  private journalPaused = false;
  private journalFullNotified = false;
  private started = false;

  constructor(options: SessionHostOptions) {
    this.options = options;
    this.log = options.log ?? createLogger();
    this.now = options.now ?? (() => new Date());
    this.backstopMs =
      options.permissionBackstopMs ?? permissionBackstopMs(options.permissionTimeoutS ?? 300);
    this.resendDelayMs = options.resendDelayMs ?? 50;
    this.journal = Journal.open({
      dir: join(options.home, '.jukebox', 'session-host'),
      agentId: options.agentId,
      maxBytes: options.journalMaxBytes ?? DEFAULT_JOURNAL_MAX_BYTES,
      log: this.log,
      ...(options.bootId === undefined ? {} : { bootId: options.bootId }),
    });
    this.adapter =
      options.adapter ??
      selectAdapter(options.harness ?? 'ocbox', {
        nextHostEventId: () => this.journal.nextHostEventId(),
        now: this.now,
        emit: (events) => this.emitMany(events),
      });
    const skillDir = this.adapter.skillDir(options.home);
    this.skillInstaller =
      skillDir === undefined ? undefined : new SkillInstaller(skillDir, { home: options.home });
    this.files = new FileService({
      home: options.home,
      send: (frame) => this.channel.sendAsync(frame),
      emitFile: (sessionId, path, bytes) =>
        this.emit(this.event(sessionId, 'file', { path, change: 'uploaded', bytes })),
      log: this.log,
    });
    const memoryDir =
      options.memoryDir ??
      (this.adapter.key === 'hmbox' ? join(options.home, '.hermes') : undefined);
    this.memory =
      memoryDir === undefined
        ? undefined
        : new MemoryRepo({
            home: options.home,
            memoryDir,
            send: (frame) => this.channel.send(frame),
            log: this.log,
          });
    this.githubAccess = new GithubAccessRelay({
      home: options.home,
      send: (frame) => this.channel.send(frame),
      log: this.log,
    });
    this.channel = new ChannelClient({
      url: options.channelUrl,
      agentId: options.agentId,
      log: this.log,
      // #639 — the local socket relay for the git credential helper and the
      // gh wrapper rides hello beside the file/memory features.
      ...(this.memory === undefined
        ? { features: ['files', 'github-access'] as const }
        : { features: ['files', 'memory', 'github-access'] as const }),
      ...(options.channelToken === undefined ? {} : { token: options.channelToken }),
      handlers: this.channelHandlers(),
    });
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    if (this.options.singleInstance !== false) {
      this.acquireLock();
    }
    this.endAbandonedTurns();
    void this.memory?.init();
    void this.githubAccess.listen();
    this.channel.start();
  }

  /** #374 fix r6 — a host incarnation boundary ends every turn another
   *  incarnation left open. On boot the journal is the new process's only
   *  memory; two evidence kinds answer the same question:
   *
   *  - the turn-ownership record (r6) survives the event ACK that trims a
   *    persisted `turn_started`, so a turn the console already stored and an
   *    ACKed crash cannot escape the rule;
   *  - a journal written before r6 has only events; its last pending lifecycle
   *    `turn_started` is the same evidence the previous rule used.
   *
   *  An `open` record of THIS incarnation is a live turn and is never ended.
   *  Every end is journaled like any other event before it is sent, and the
   *  closing record is appended after it: a crash in between re-emits the end
   *  on the next boot instead of losing it, while a second boot after a
   *  completed pass sees the closed record and appends nothing (idempotent).
   */
  private endAbandonedTurns(): void {
    const self = this.journal.incarnationId;
    const witnessed = new Set<string>();
    for (const [sessionId, turn] of this.journal.latestTurns()) {
      witnessed.add(sessionId);
      if (!turn.open || turn.hostId === self) {
        continue;
      }
      this.endTurnAtBoot(sessionId, turn.hostId);
      this.journal.appendTurn(sessionId, turn.hostId, false);
    }
    type LifecycleDraft = Extract<SessionEventDraft, { type: 'lifecycle' }>;
    const lastLifecycle = new Map<string, LifecycleDraft>();
    for (const record of this.journal.pendingEvents()) {
      const event = record.event;
      if (event.type === 'lifecycle') {
        lastLifecycle.set(record.sessionId, event);
      }
    }
    for (const [sessionId, event] of lastLifecycle) {
      if (witnessed.has(sessionId) || event.payload.state !== 'turn_started') {
        continue;
      }
      // A pre-r6 journal: no incarnation stamp exists, so the end carries none
      // and the idle predicate's legacy any-end pairing closes the turn.
      this.endTurnAtBoot(sessionId, undefined);
    }
  }

  private endTurnAtBoot(sessionId: string, hostId: string | undefined): void {
    this.log({ level: 'info', code: 'turn_ended_host_restart', sessionId });
    this.emit(
      this.event(sessionId, 'lifecycle', {
        state: 'turn_ended',
        reason: 'host_restart',
        ...(hostId === undefined ? {} : { hostId }),
      }),
    );
  }

  stop(): void {
    this.warm = undefined;
    this.files.close();
    this.memory?.close();
    this.githubAccess.close();
    this.adapter.reset();
    this.channel.stop();
    if (this.resendTimer !== undefined) {
      clearTimeout(this.resendTimer);
      this.resendTimer = undefined;
    }
    this.acp?.stop();
    this.acp = undefined;
    for (const pending of this.pendingPermissions.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ outcome: { outcome: 'cancelled' } });
    }
    this.pendingPermissions.clear();
    if (this.options.singleInstance !== false) {
      try {
        rmSync(this.lockPath(), { force: true });
      } catch {
        // Best effort.
      }
    }
  }

  private channelHandlers(): ChannelHandlers {
    return {
      onReady: () => {
        // #381 — the console drops the agent's memory status when the socket
        // closes; resend the last one so a reconnect never reports unknown.
        this.memory?.resendStatus();
        this.scheduleResend();
        // #506 — the sandbox is idle: open the ACP session now so the first
        // console "Start session" finds it (S23: 7.03 s on ocbox).
        this.warmAcpSession();
      },
      onFrame: (frame) => this.onFrame(frame),
      onFatal: (code) => {
        this.stop();
        this.options.onFatal?.(code);
      },
    };
  }

  /** Let the console's one-ack-per-session trim arrive first, then resend
   *  whatever is still pending (spec § Channel client). #374 fix r6 — from
   *  hello until this flush every newly journaled event is withheld (see
   *  `replayPending`), so the flush sends the whole journal, oldest first:
   *  the console's per-session `seq` order is the host's emission order even
   *  when a command is served during the window. The 50 ms also lets the
   *  resume acks land, exactly as before. */
  private scheduleResend(): void {
    if (this.resendTimer !== undefined) {
      clearTimeout(this.resendTimer);
    }
    this.replayPending = true;
    this.resendTimer = setTimeout(() => {
      this.resendTimer = undefined;
      this.resendPending();
      this.replayPending = false;
    }, this.resendDelayMs);
  }

  private onFrame(frame: SessionFrame): void {
    switch (frame.type) {
      case 'ack':
        this.onAck(frame);
        return;
      case 'command':
        this.onCommand(frame);
        return;
      case 'revoked':
        this.onRevoked(frame);
        return;
      case 'file_put_begin':
      case 'file_chunk':
      case 'file_put_end':
      case 'file_abort':
      case 'file_get':
      case 'file_chunk_ack':
      case 'file_list':
      case 'file_export':
      case 'file_import_begin':
        this.files.handleFrame(frame);
        return;
      case 'save_point_list':
      case 'save_point_revert':
      case 'save_point_tag':
      case 'memory_push':
      case 'memory_remote_set':
      case 'memory_credential_reply':
        this.memory?.handleFrame(frame);
        return;
      case 'github_access_reply':
        this.githubAccess.handleFrame(frame);
        return;
      default:
        // hello/event/command_ack and the host → console file frames; ignore
        // an echo.
        return;
    }
  }

  private resendPending(): void {
    for (const record of this.journal.pendingEvents()) {
      this.channel.send({ type: 'event', event: record.event });
    }
  }

  private onAck(frame: SessionAckFrame): void {
    this.journal.acknowledge(frame.sessionId, frame.upTo, frame.hostEventId);
    this.maybeResumeAfterTrim();
  }

  private maybeResumeAfterTrim(): void {
    if (this.journalFullNotified && this.journal.hasSpace()) {
      this.journalFullNotified = false;
      this.journalPaused = false;
      this.acp?.resume();
    }
  }

  /**
   * #362 — the console revoked this session: the owner deleted its row, or a
   * connect/replay found it gone. Drop its unacknowledged events so a
   * reconnect can never replay them again, forget the session and stop its
   * harness turn. The channel stays open: the agent's other sessions are
   * unaffected, and no event for the revoked id is journaled or sent again.
   */
  private onRevoked(frame: SessionRevokedFrame): void {
    this.revokedSessions.add(frame.sessionId);
    this.journal.revoke(frame.sessionId);
    const state = this.sessions.get(frame.sessionId);
    if (state !== undefined) {
      this.sessions.delete(frame.sessionId);
      if (state.harnessSessionId !== null) {
        this.consoleByHarness.delete(state.harnessSessionId);
        this.allowSessionKinds.delete(state.harnessSessionId);
        if (this.acp?.running === true) {
          try {
            this.acp.notify('session/cancel', { sessionId: state.harnessSessionId });
          } catch {
            // The harness is gone or busy; its updates are filtered anyway.
          }
        }
      }
    }
    // Never leave a console permission prompt waiting on a session that no
    // longer exists.
    for (const pending of [...this.pendingPermissions.values()]) {
      if (pending.sessionId === frame.sessionId) {
        this.resolvePermission(pending, { outcome: { outcome: 'cancelled' } }, undefined);
      }
    }
    this.maybeResumeAfterTrim();
    this.log({
      level: 'info',
      code: 'session_revoked',
      sessionId: frame.sessionId,
    });
  }

  /** #374 fix r9 — a command is at-least-once with a durable dedupe point:
   *
   *  1. `started` is journaled BEFORE the command runs;
   *  2. the command runs;
   *  3. `completed` is journaled AFTER it returned and BEFORE the
   *     `command_ack` that retires the console's outbox row.
   *
   *  A replay (`commandState`) therefore means: `completed` — the previous
   *  incarnation finished it and was killed before the ACK, so re-ack only;
   *  `started` — it died between the start record and the completion record,
   *  so execute it now (a crash before execution must not lose an accepted
   *  message); unknown — a new command, journal the start. An id this
   *  process is already running is never started twice (the in-flight run's
   *  own completion acks it). Order is the console's: the outbox drain
   *  replays in `accept_seq` order and the per-session chains below preserve
   *  it. The console keeps deduping stored events by `seq`. */
  private onCommand(frame: SessionCommandFrame): void {
    const phase = this.journal.commandState(frame.id);
    if (phase === 'completed') {
      this.ackCommand(frame.id);
      return;
    }
    if (this.runningCommands.has(frame.id)) {
      return;
    }
    if (phase === undefined) {
      this.journal.appendCommandStarted(frame.id);
    }
    this.runningCommands.add(frame.id);
    void this.runCommand(frame.command, frame.id)
      .catch((error: unknown) => {
        const sessionId = 'sessionId' in frame.command ? frame.command.sessionId : undefined;
        this.log({
          level: 'error',
          code: 'command_failed',
          ...(sessionId === undefined ? {} : { sessionId }),
        });
        if (sessionId !== undefined) {
          this.emitStatus(sessionId, 'error', 'command_failed', frame.id);
        }
        if (error instanceof Error && error.message === 'acp_not_running') {
          this.acp = undefined;
        }
      })
      .finally(() => {
        // Durable before the ACK: a kill in between leaves a completed id,
        // so the replay re-acks instead of running the command twice.
        this.journal.appendCommandCompleted(frame.id);
        this.runningCommands.delete(frame.id);
        this.ackCommand(frame.id);
      });
  }

  private ackCommand(id: string): void {
    this.channel.send({ type: 'command_ack', id });
  }

  /** #362 — a revoked session is terminal: a command that was already queued
   *  behind an earlier turn must not start new work after the console deleted
   *  or purged the session. The command is still acked by `onCommand`'s
   *  finally (delivery happened); nothing is sent or journaled. */
  private droppedByRevoke(sessionId: string, commandId?: string): boolean {
    if (!this.revokedSessions.has(sessionId)) {
      return false;
    }
    this.log({
      level: 'info',
      code: 'command_dropped_revoked',
      sessionId,
      ...(commandId === undefined ? {} : { commandId }),
    });
    return true;
  }

  private async runCommand(command: SessionCommand, commandId: string): Promise<void> {
    // #368 — skill installation is agent-scoped: it runs before any session
    // exists, so it is answered here and never touches the session machinery.
    if (command.kind === 'install_skills') {
      await this.runInstallSkills(command);
      return;
    }
    if (this.droppedByRevoke(command.sessionId, commandId)) {
      // A command that was already in flight when the console revoked the
      // session: ack it (the caller's finally) and never execute it.
      return;
    }
    switch (command.kind) {
      case 'session_new':
        await this.enqueueSetup(this.sessionState(command.sessionId), () =>
          this.runSessionNew(command.sessionId, commandId, command.continuesFrom),
        );
        return;
      case 'session_load':
        await this.enqueueSetup(this.sessionState(command.sessionId), () =>
          this.runSessionLoad(command.sessionId, command.harnessSessionId, commandId),
        );
        return;
      case 'prompt':
        await this.enqueuePrompt(command.sessionId, command, commandId);
        return;
      case 'cancel':
        this.runCancel(command.sessionId, commandId);
        return;
      case 'permission_decision':
        this.runPermissionDecision(
          command.sessionId,
          command.requestId,
          command.decision,
          commandId,
        );
        return;
      default: {
        // A future shared command kind must be answered, never ignored.
        const unknown = command as unknown as { sessionId: string };
        this.emitStatus(unknown.sessionId, 'error', 'unknown_command', commandId);
      }
    }
  }

  /** One chunk of one skill file; the last chunk answers `skill_installed`.
   *  An unsupported adapter answers on the FIRST chunk so the console fails
   *  the start at once instead of uploading a skill the host cannot store. */
  private async runInstallSkills(
    command: SessionCommand & { kind: 'install_skills' },
  ): Promise<void> {
    this.discardWarmForSkills();
    if (this.skillInstaller === undefined) {
      if (command.chunkIndex === 0) {
        this.channel.send(
          skillInstalledFrame(
            command.installId,
            command.skillId,
            command.revision,
            false,
            'unsupported',
          ),
        );
      }
      return;
    }
    let result: Awaited<ReturnType<SkillInstaller['handle']>>;
    try {
      result = await this.skillInstaller.handle(command);
    } catch {
      result = { status: 'installed', ok: false, code: 'io' } as const;
    }
    if (result.status === 'installed') {
      this.channel.send(
        skillInstalledFrame(
          command.installId,
          command.skillId,
          command.revision,
          result.ok,
          result.ok ? undefined : result.code,
          result.ok ? undefined : result.bound,
        ),
      );
    }
  }

  /** #506 — a harness process must not outlive the pre-install state: today
   *  the first command that starts it (a prompt or `session_new`) can only
   *  run after the console's skill gate, so the skill files are always on
   *  disk first. A warm-up that started before the install burst is dropped
   *  and its client stopped — nothing is bound to it yet (skill delivery
   *  precedes execution), so the first real session starts a fresh harness. */
  private discardWarmForSkills(): void {
    const warm = this.warm;
    if (warm === undefined || warm.claimed) {
      return;
    }
    this.warm = undefined;
    this.log({ level: 'info', code: 'acp_warm_cancelled' });
    if (this.consoleByHarness.size === 0) {
      this.acp?.stop();
      this.acp = undefined;
    }
  }

  private sessionState(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId);
    if (state === undefined) {
      state = {
        sessionId,
        harnessSessionId: null,
        chain: Promise.resolve(),
        setupChain: Promise.resolve(),
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private bindHarness(state: SessionState, harnessSessionId: string): void {
    if (state.harnessSessionId !== null && state.harnessSessionId !== harnessSessionId) {
      this.allowSessionKinds.delete(state.harnessSessionId);
      this.consoleByHarness.delete(state.harnessSessionId);
    }
    state.harnessSessionId = harnessSessionId;
    this.consoleByHarness.set(harnessSessionId, state.sessionId);
    // #506 — once a console session owns the id, the warm slot must never
    // hand it to a second session. (The claim cleared it; this also covers a
    // `session/load` naming the warm id, reachable only in a replay test.)
    if (this.warm?.harnessSessionId === harnessSessionId) {
      this.warm = undefined;
    }
  }

  /** #376 — the prompt `chain`'s shape for session setup: the stored chain
   *  swallows failures so it stays usable; the returned promise keeps the
   *  rejection so `runCommand`'s catch still reports `command_failed`. */
  private enqueueSetup(state: SessionState, run: () => Promise<void>): Promise<void> {
    const next = state.setupChain.catch(() => undefined).then(run);
    state.setupChain = next.catch(() => undefined);
    return next;
  }

  private async runSessionNew(
    sessionId: string,
    commandId: string,
    continuesFrom?: string,
  ): Promise<void> {
    if (this.droppedByRevoke(sessionId, commandId)) {
      return;
    }
    const state = this.sessionState(sessionId);
    if (state.harnessSessionId !== null) {
      // #376 — a reconnect's gate for a non-resuming harness: the host still
      // holds this console session, so nothing was started and nothing new
      // is reported (no duplicate `started`, no divider).
      if (continuesFrom !== undefined) {
        return;
      }
      this.emit(
        this.event(sessionId, 'lifecycle', {
          state: 'started',
          harnessSessionId: state.harnessSessionId,
        }),
      );
      return;
    }
    await this.startFreshSession(state, sessionId, commandId, continuesFrom);
  }

  /** #376 — the one `session/new` path: runSessionNew's first start and every
   *  resume fallback. `continuesFrom` rides the event only when a session
   *  really was replaced, so the console marks the boundary exactly once. */
  private async startFreshSession(
    state: SessionState,
    sessionId: string,
    commandId: string | undefined,
    continuesFrom?: string,
  ): Promise<void> {
    const acp = await this.ensureAcp(sessionId);
    if (this.droppedByRevoke(sessionId, commandId)) {
      return;
    }
    // #506 — the host may already hold an empty ACP session it warmed at
    // hello. The console's first `session_new` adopts it; the ordinary
    // `started` event is the binding (the console stores its
    // harnessSessionId first-wins, sessions.bindHarnessSession). A warm-up
    // that failed falls through to the one `session/new` below — the retry.
    let harnessSessionId = await this.claimWarmSession(acp, sessionId);
    if (this.droppedByRevoke(sessionId, commandId)) {
      return;
    }
    if (harnessSessionId === undefined) {
      const result = await acp.request('session/new', {
        cwd: this.options.home,
        mcpServers: [],
      });
      harnessSessionId = stringField(result, 'sessionId');
      if (harnessSessionId === undefined) {
        this.emitStatus(sessionId, 'error', 'session_new_failed', commandId);
        return;
      }
      await this.applyInitialMode(acp, harnessSessionId);
    }
    this.bindHarness(state, harnessSessionId);
    this.emit(
      this.event(sessionId, 'lifecycle', {
        state: 'started',
        harnessSessionId,
        ...(continuesFrom === undefined ? {} : { continuesFrom }),
      }),
    );
  }

  private async runSessionLoad(
    sessionId: string,
    harnessSessionId: string,
    commandId?: string,
  ): Promise<void> {
    if (this.droppedByRevoke(sessionId, commandId)) {
      return;
    }
    const state = this.sessionState(sessionId);
    // #376 — a live host never reloads: this is a reconnect, not a restart
    // (the console's gate re-sends the command on every hello; the map is
    // empty only in a new process, i.e. after a stop/start).
    if (state.harnessSessionId !== null) {
      return;
    }
    const acp = await this.ensureAcp(sessionId);
    if (this.droppedByRevoke(sessionId, commandId)) {
      return;
    }
    if (!this.adapter.canResume) {
      this.log({ level: 'info', code: 'session_load_unsupported', sessionId });
      await this.startFreshSession(state, sessionId, commandId, harnessSessionId);
      return;
    }
    let loaded = false;
    this.suppressed.add(harnessSessionId);
    try {
      const result = await acp.request('session/load', {
        sessionId: harnessSessionId,
        cwd: this.options.home,
        mcpServers: [],
      });
      // #378 — a harness may answer a known-but-not-loadable id with a
      // non-error empty object (Hermes `session/load` → `{}`); only the
      // adapter knows. Absent hook = every non-throwing response is a load.
      loaded = this.adapter.isLoadResultValid?.(result) ?? true;
      if (loaded) {
        await this.applyInitialMode(acp, harnessSessionId);
      }
      if (!loaded) {
        this.log({ level: 'warn', code: 'session_load_failed', sessionId });
      }
    } catch {
      // The harness no longer knows the session (or its store is gone): the
      // fallback path, never a command failure — the user gets the marker and
      // a working session instead of an error.
      this.log({ level: 'warn', code: 'session_load_failed', sessionId });
    } finally {
      this.suppressed.delete(harnessSessionId);
    }
    if (!loaded) {
      await this.startFreshSession(state, sessionId, commandId, harnessSessionId);
      return;
    }
    this.bindHarness(state, harnessSessionId);
    this.emit(this.event(sessionId, 'lifecycle', { state: 'resumed', harnessSessionId }));
  }

  private enqueuePrompt(
    sessionId: string,
    command: SessionCommand & { kind: 'prompt' },
    commandId: string,
  ): Promise<void> {
    const state = this.sessionState(sessionId);
    state.chain = state.chain
      // #450 — a loaded session is a precondition for its first prompt: wait
      // for a pending `session_new`/`session_load` before the turn, so a
      // prompt sent back to back with its session's creation runs after the
      // load instead of answering `session_not_loaded`.
      .then(() => state.setupChain.catch(() => undefined))
      .then(() => this.promptTurn(state, command.text, command.harnessSessionId, commandId))
      .catch(() => {
        // promptTurn reports its own error; the chain must stay usable.
      });
    return state.chain;
  }

  /** #374 fix r6 — the journal owns the turn before the console sees it: the
   *  ownership record is appended first, so a crash between the record and
   *  the `turn_started` still leaves the turn owed a boot end. The record
   *  survives the ACK that trims the event. */
  private startTurn(sessionId: string): void {
    this.journal.appendTurn(sessionId, this.journal.incarnationId, true);
    this.openTurns.add(sessionId);
  }

  private async promptTurn(
    state: SessionState,
    text: string,
    harnessSessionId: string | undefined,
    commandId: string,
  ): Promise<void> {
    if (this.droppedByRevoke(state.sessionId, commandId)) {
      return;
    }
    const acp = await this.ensureAcp(state.sessionId);
    if (this.droppedByRevoke(state.sessionId, commandId)) {
      return;
    }
    if (state.harnessSessionId === null && harnessSessionId !== undefined) {
      await this.enqueueSetup(state, () =>
        this.runSessionLoad(state.sessionId, harnessSessionId, commandId),
      );
    }
    if (this.droppedByRevoke(state.sessionId, commandId)) {
      return;
    }
    if (state.harnessSessionId === null) {
      this.emitStatus(state.sessionId, 'error', 'session_not_loaded', commandId);
      return;
    }
    this.adapter.beginTurn(state.sessionId);
    this.startTurn(state.sessionId);
    this.emit(this.event(state.sessionId, 'status', { state: 'working' }));
    this.emit(
      this.event(state.sessionId, 'lifecycle', {
        state: 'turn_started',
        hostId: this.journal.incarnationId,
      }),
    );
    let result: unknown;
    try {
      result = await acp.request('session/prompt', {
        sessionId: state.harnessSessionId,
        prompt: [{ type: 'text', text }],
      });
    } catch {
      // Text the harness produced before the prompt failed still ends with its
      // final slice, before the error status; nothing stays buffered into the
      // next turn (#438).
      this.emitMany(this.adapter.endTurn(state.sessionId));
      // #381 — a turn that wrote memory and then failed still gets its commit.
      this.memory?.afterTurn(state.sessionId);
      this.emitStatus(state.sessionId, 'error', 'prompt_failed', commandId);
      // #374 fix r3 — a recoverable prompt failure ENDS the turn. Without the
      // terminal event the session's last lifecycle stays `turn_started`,
      // which the console's idle evidence reads as a turn in progress and the
      // agent never sleeps. Fixed code only (invariant 3).
      this.emit(
        this.event(state.sessionId, 'lifecycle', {
          state: 'turn_ended',
          reason: 'prompt_failed',
        }),
      );
      return;
    }
    this.emitMany(
      this.adapter.toEvents({
        type: 'prompt_result',
        sessionId: state.sessionId,
        result: normalizePromptResult(result),
      }),
    );
    // #381 — the commit is chained, never awaited: a slow git must not delay
    // the prompt result, and the chain serialises turns.
    this.memory?.afterTurn(state.sessionId);
  }

  private runCancel(sessionId: string, commandId: string): void {
    const state = this.sessions.get(sessionId);
    if (state?.harnessSessionId === null || state?.harnessSessionId === undefined) {
      this.emitStatus(sessionId, 'error', 'session_not_loaded', commandId);
      return;
    }
    this.acp?.notify('session/cancel', { sessionId: state.harnessSessionId });
    for (const pending of [...this.pendingPermissions.values()]) {
      if (pending.sessionId === sessionId) {
        this.resolvePermission(pending, { outcome: { outcome: 'cancelled' } }, undefined);
      }
    }
  }

  private runPermissionDecision(
    sessionId: string,
    requestId: string,
    decision: PermissionOption,
    commandId: string,
  ): void {
    const pending = this.pendingPermissions.get(requestId);
    if (pending === undefined || pending.sessionId !== sessionId) {
      this.emitStatus(sessionId, 'error', 'unknown_permission_request', commandId);
      return;
    }
    this.resolvePermission(pending, this.adapter.fromDecision(pending.request, decision), decision);
    // A harness can end its turn while a request is still open (hermes does
    // after its own wait). The decision then answers nobody: claiming
    // `working` leaves both frontends showing a running turn that never ends
    // (live finding on console-next, 2026-12-09).
    if (this.openTurns.has(sessionId)) {
      this.emitStatus(sessionId, 'working', 'permission_decided');
    }
  }

  private resolvePermission(
    pending: PendingPermission,
    reply: AcpPermissionReply,
    decision: PermissionOption | undefined,
  ): void {
    clearTimeout(pending.timer);
    this.pendingPermissions.delete(pending.requestId);
    if (decision === 'allow_session' && pending.toolKind !== null) {
      let kinds = this.allowSessionKinds.get(pending.harnessSessionId);
      if (kinds === undefined) {
        kinds = new Set();
        this.allowSessionKinds.set(pending.harnessSessionId, kinds);
      }
      kinds.add(pending.toolKind);
    }
    // No `permission_decided` event here: a console decision is recorded
    // durably by the console's route (with `decidedBy`) and the console's
    // sweep owns the durable `expired`, so the host must not append a second
    // record. The auto-answered `allow_session` short-circuit in
    // `requestPermission` emits its own event — that ask never reached the
    // console, so it has no other record.
    pending.resolve(reply);
  }

  /** #506 — warm the harness's ACP session while the sandbox is idle (S23:
   *  7.03 s on ocbox for initialize + session/new). Detached on purpose: the
   *  channel never waits for it, a failure is a code-only log, and the first
   *  console `session_new` either adopts the result or pays the normal path.
   *  One attempt per host incarnation; a reconnect is not evidence the
   *  harness can start, so it never retries. */
  private warmAcpSession(): void {
    if (this.warmAttempted) {
      return;
    }
    this.warmAttempted = true;
    const startedAt = Date.now();
    const slot: WarmSession = { result: Promise.resolve(undefined), claimed: false };
    this.warm = slot;
    slot.result = (async () => {
      try {
        const client = await this.ensureAcp();
        // The exact request the console's first `session_new` would send, so
        // the adopted session is indistinguishable from a console-made one.
        const result = await client.request('session/new', {
          cwd: this.options.home,
          mcpServers: [],
        });
        const harnessSessionId = stringField(result, 'sessionId');
        if (harnessSessionId !== undefined) {
          await this.applyInitialMode(client, harnessSessionId);
        }
        if (harnessSessionId === undefined) {
          if (this.warm === slot) {
            this.log({ level: 'warn', code: 'acp_warm_failed' });
          }
          return undefined;
        }
        if (this.warm === slot) {
          slot.harnessSessionId = harnessSessionId;
          this.log({ level: 'info', code: 'acp_warm_ready', delayMs: Date.now() - startedAt });
        }
        return { client, harnessSessionId };
      } catch {
        // initialize/session-new failure, a stopped client or a spawn error:
        // the first console open retries the normal path (§3).
        if (this.warm === slot) {
          this.log({ level: 'warn', code: 'acp_warm_failed' });
        }
        return undefined;
      }
    })();
  }

  /** #506 — hand a console session the warm ACP session instead of paying a
   *  second `session/new`. The claim is synchronous, so two first opens have
   *  exactly one winner; an in-flight warm-up is awaited, never duplicated.
   *  Refused when the warm-up failed, was cancelled (skill delivery) or
   *  dropped (harness exit), belongs to another harness process, or another
   *  session already took it. */
  private async claimWarmSession(
    client: AcpClient,
    sessionId: string,
  ): Promise<string | undefined> {
    const warm = this.warm;
    if (warm === undefined || warm.claimed) {
      return undefined;
    }
    warm.claimed = true;
    const result = await warm.result;
    if (this.warm !== warm) {
      return undefined;
    }
    this.warm = undefined;
    if (result === undefined || result.client !== client || client.running !== true) {
      return undefined;
    }
    this.log({ level: 'info', code: 'acp_warm_adopted', sessionId });
    return result.harnessSessionId;
  }

  /** The shared harness process. #506 — the error is reported per waiter:
   *  the warm-up has no console session (a code-only log), while a console
   *  command reports `acp_initialize_failed` on its own session exactly as
   *  the single-caller path always did. */
  private ensureAcp(sessionId?: string): Promise<AcpClient> {
    if (this.acp?.running === true) {
      return Promise.resolve(this.acp);
    }
    if (this.acpStarting === undefined) {
      this.acpStarting = this.startAcp().finally(() => {
        this.acpStarting = undefined;
      });
    }
    return this.acpStarting.catch((error: unknown) => {
      if (sessionId === undefined) {
        this.log({ level: 'error', code: 'acp_initialize_failed' });
      } else {
        this.emitStatus(sessionId, 'error', 'acp_initialize_failed');
      }
      throw error;
    });
  }

  /** #386 — a harness that declares an initial ACP mode gets
   *  `session/set_mode {sessionId, modeId}` once per harness session (new,
   *  warm or loaded), before any prompt. Undeclared = no call; a refusal is
   *  a code-only warning, never a command failure (the harness keeps its own
   *  default mode). */
  private async applyInitialMode(acp: AcpClient, harnessSessionId: string): Promise<void> {
    const modeId = this.adapter.initialModeId?.();
    if (modeId === undefined || modeId.length === 0) {
      return;
    }
    try {
      await acp.request('session/set_mode', { sessionId: harnessSessionId, modeId });
    } catch {
      this.log({ level: 'warn', code: 'session_set_mode_failed' });
    }
  }

  /** Spawn the harness and initialize ACP; the one place that owns the
   *  client's life so a failed start never leaves `this.acp` set. */
  private async startAcp(): Promise<AcpClient> {
    this.lastProtocolError = undefined;
    const client = new AcpClient({
      command: this.options.sessionCommand,
      cwd: this.options.home,
      log: this.log,
      handlers: {
        onNotification: (method, params) => this.onNotification(method, params),
        onRequest: (method, params, id) => this.onRequest(method, params, id),
        onExit: (info) => this.onAcpExit(info.code),
        onProtocolError: (code) => this.onProtocolError(code),
      },
    });
    this.acp = client;
    client.start();
    try {
      await client.request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      });
      // #384 — a harness that needs an explicit ACP authenticate (codex-acp
      // refuses `session/new` until `codex-api-key` is accepted) gets it on
      // this one path, so the warm-up and the first console open both send
      // it. A refusal fails the start exactly like a refused initialize.
      const methodId = this.adapter.authenticateMethodId?.();
      if (methodId !== undefined && methodId.length > 0) {
        await client.request('authenticate', { methodId });
      }
    } catch (error) {
      client.stop();
      if (this.acp === client) {
        this.acp = undefined;
      }
      throw error;
    }
    return client;
  }

  private onProtocolError(code: string): void {
    this.lastProtocolError = code;
    this.log({ level: 'error', code });
    for (const sessionId of new Set(this.consoleByHarness.values())) {
      this.emitStatus(sessionId, 'error', code);
    }
  }

  private onNotification(method: string, params: unknown): void {
    if (method !== 'session/update' || !isRecord(params)) {
      return;
    }
    const harnessSessionId = stringField(params, 'sessionId');
    const update = params.update;
    if (harnessSessionId === undefined || !isRecord(update)) {
      return;
    }
    if (this.suppressed.has(harnessSessionId)) {
      return;
    }
    const sessionId = this.consoleByHarness.get(harnessSessionId);
    if (sessionId === undefined) {
      // #506 — the unclaimed warm session is expected to be unbound; its
      // updates are not a lost binding.
      if (this.warm?.harnessSessionId === harnessSessionId) {
        return;
      }
      this.log({ level: 'warn', code: 'acp_unknown_session' });
      return;
    }
    this.emitMany(this.adapter.toEvents({ type: 'session_update', sessionId, update }));
  }

  private async onRequest(method: string, params: unknown, _id: number | string): Promise<unknown> {
    switch (method) {
      case 'fs/write_text_file':
        return this.writeTextFile(params);
      case 'fs/read_text_file':
        return this.readTextFile(params);
      case 'session/request_permission':
        return this.requestPermission(params);
      default:
        throw new AcpRpcError({ code: -32601, message: 'method not found' });
    }
  }

  private writeTextFile(params: unknown): Record<string, never> {
    if (!isRecord(params)) {
      throw new AcpRpcError({ code: -32602, message: 'invalid params' });
    }
    const path = stringField(params, 'path');
    const content = typeof params.content === 'string' ? params.content : '';
    if (path === undefined) {
      throw new AcpRpcError({ code: -32602, message: 'invalid params' });
    }
    const existed = existsSync(path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    const harnessSessionId = stringField(params, 'sessionId');
    const sessionId =
      harnessSessionId === undefined ? undefined : this.consoleByHarness.get(harnessSessionId);
    if (sessionId !== undefined) {
      this.emit(
        this.event(sessionId, 'file', {
          path,
          change: existed ? 'modified' : 'created',
          bytes: Buffer.byteLength(content),
        }),
      );
    }
    return {};
  }

  private readTextFile(params: unknown): { content: string } {
    if (!isRecord(params)) {
      throw new AcpRpcError({ code: -32602, message: 'invalid params' });
    }
    const path = stringField(params, 'path');
    if (path === undefined) {
      throw new AcpRpcError({ code: -32602, message: 'invalid params' });
    }
    const content = readFileSync(path, 'utf8');
    const line = typeof params.line === 'number' ? params.line : undefined;
    const limit = typeof params.limit === 'number' ? params.limit : undefined;
    if (line === undefined) {
      return { content };
    }
    const lines = content.split('\n');
    const start = Math.max(0, line - 1);
    const end = limit === undefined ? undefined : start + limit;
    return { content: lines.slice(start, end).join('\n') };
  }

  private requestPermission(params: unknown): Promise<AcpPermissionReply> {
    if (!isRecord(params)) {
      return Promise.reject(new AcpRpcError({ code: -32602, message: 'invalid params' }));
    }
    const harnessSessionId = stringField(params, 'sessionId');
    if (harnessSessionId === undefined) {
      return Promise.reject(new AcpRpcError({ code: -32602, message: 'invalid params' }));
    }
    const sessionId = this.consoleByHarness.get(harnessSessionId);
    if (sessionId === undefined) {
      return Promise.reject(new AcpRpcError({ code: -32602, message: 'unknown session' }));
    }
    const request: AcpPermissionRequest = {
      sessionId: harnessSessionId,
      ...(isRecord(params.toolCall)
        ? {
            toolCall: {
              toolCallId: stringField(params.toolCall, 'toolCallId'),
              title: stringField(params.toolCall, 'title'),
              kind: stringField(params.toolCall, 'kind'),
              status: stringField(params.toolCall, 'status'),
            },
          }
        : {}),
      options: Array.isArray(params.options)
        ? params.options.flatMap((option) =>
            isRecord(option) && typeof option.optionId === 'string'
              ? [
                  {
                    optionId: option.optionId,
                    name: typeof option.name === 'string' ? option.name : undefined,
                    kind: typeof option.kind === 'string' ? option.kind : undefined,
                  },
                ]
              : [],
          )
        : [],
    };
    const toolKind = request.toolCall?.kind ?? null;
    const requestId = randomUUID();
    const allowed = this.allowSessionKinds.get(harnessSessionId);
    if (toolKind !== null && allowed?.has(toolKind) === true) {
      this.emitMany(
        this.adapter.toEvents({
          type: 'permission_decided',
          sessionId,
          requestId,
          decision: 'allow_session',
        }),
      );
      return Promise.resolve(this.adapter.fromDecision(request, 'allow_session'));
    }

    this.emitStatus(sessionId, 'blocked', 'permission_requested');
    this.emitMany(
      this.adapter.toEvents({
        type: 'permission_request',
        sessionId,
        requestId,
        request,
      }),
    );
    const { promise, resolve } = Promise.withResolvers<AcpPermissionReply>();
    const timer = setTimeout(() => {
      // Backstop: answer deny/cancelled and emit no `expired` event — the
      // console's sweeper owns the durable event (#356).
      this.resolvePermission(
        {
          requestId,
          sessionId,
          harnessSessionId,
          toolKind,
          request,
          resolve,
          timer,
        },
        this.adapter.fromDecision(request, 'deny'),
        undefined,
      );
      if (this.openTurns.has(sessionId)) {
        this.emitStatus(sessionId, 'working', 'permission_timeout');
      }
    }, this.backstopMs);
    this.pendingPermissions.set(requestId, {
      requestId,
      sessionId,
      harnessSessionId,
      toolKind,
      request,
      resolve,
      timer,
    });
    return promise;
  }

  private onAcpExit(code: number | null): void {
    this.log({ level: 'warn', code: 'acp_exited', closeCode: code ?? undefined });
    // #506 — the warm ACP session died with its harness process; a later
    // console open must start a fresh one, never adopt a stale id.
    this.warm = undefined;
    const protocolError = this.lastProtocolError;
    this.lastProtocolError = undefined;
    for (const state of this.sessions.values()) {
      if (state.harnessSessionId !== null) {
        // Text the harness produced before the exit still ends with its final
        // slice, before the error status and the ended event (#438).
        this.emitMany(this.adapter.endTurn(state.sessionId));
        if (this.openTurns.has(state.sessionId)) {
          // #374 fix r6 — the harness died mid-turn: end the turn before the
          // session-level `ended`, so the idle evidence never keeps a turn
          // open on a session whose harness is gone (the `ended` event is
          // not a turn terminal).
          this.emit(
            this.event(state.sessionId, 'lifecycle', {
              state: 'turn_ended',
              reason: 'harness_exited',
            }),
          );
        }
        if (protocolError === undefined) {
          this.emitStatus(state.sessionId, 'error', 'acp_exited');
        }
        this.emit(
          this.event(state.sessionId, 'lifecycle', {
            state: 'ended',
            harnessSessionId: state.harnessSessionId,
            reason: 'harness_exited',
          }),
        );
        this.allowSessionKinds.delete(state.harnessSessionId);
        this.consoleByHarness.delete(state.harnessSessionId);
        state.harnessSessionId = null;
      }
    }
    this.adapter.reset();
    for (const pending of [...this.pendingPermissions.values()]) {
      this.resolvePermission(pending, { outcome: { outcome: 'cancelled' } }, undefined);
    }
    this.acp = undefined;
  }

  private emitStatus(
    sessionId: string,
    state: 'working' | 'idle' | 'blocked' | 'error',
    detail: string,
    commandId?: string,
  ): void {
    if (sessionId.length === 0) {
      this.log({ level: 'warn', code: detail });
      return;
    }
    this.emit(
      this.event(sessionId, 'status', {
        state,
        detail,
        ...(commandId === undefined ? {} : { commandId }),
      }),
    );
  }

  private emitMany(drafts: SessionEventDraft[]): void {
    for (const draft of drafts) {
      this.emit(draft);
    }
  }

  private emit(draft: SessionEventDraft): void {
    if (this.revokedSessions.has(draft.sessionId)) {
      return;
    }
    // #374 fix r6 — a `turn_ended` for a turn this incarnation started is
    // stamped with its incarnation id (the idle evidence pairs the two), and
    // the open record becomes closed. The marker write follows the event's
    // journal append: a crash in between leaves the turn open, so the next
    // boot re-emits the end rather than losing it.
    const closesTurn = this.closesOpenTurn(draft);
    const event: SessionEventDraft =
      closesTurn && draft.type === 'lifecycle'
        ? { ...draft, payload: { ...draft.payload, hostId: this.journal.incarnationId } }
        : draft;
    const check = checkSessionEventDraft(event);
    if (!check.ok) {
      this.log({
        level: 'warn',
        code: 'event_invalid',
        sessionId: event.sessionId,
        eventType: event.type,
        bytes: check.reason.length,
      });
      return;
    }
    const frame: SessionFrame = { type: 'event', event };
    if (Buffer.byteLength(JSON.stringify(frame), 'utf8') > SESSION_FRAME_MAX_BYTES) {
      this.log({
        level: 'error',
        code: 'frame_too_large',
        sessionId: event.sessionId,
        eventType: event.type,
      });
      return;
    }
    const record = this.journal.appendEvent(event);
    if (closesTurn) {
      this.openTurns.delete(event.sessionId);
      this.journal.appendTurn(event.sessionId, this.journal.incarnationId, false);
    }
    // While the boot replay is pending the flush owns delivery, in journal
    // order; sending here would let a live event overtake an older replay.
    if (!this.replayPending) {
      this.channel.send({ type: 'event', event: record.event });
    }
    if (this.journal.isFull() && !this.journalFullNotified) {
      this.journalFullNotified = true;
      this.journalPaused = true;
      this.acp?.pause();
      this.emit(this.event(event.sessionId, 'status', { state: 'error', detail: 'journal_full' }));
    }
  }

  /** True when the draft ends a turn this incarnation has open. An end that
   *  already carries a `hostId` (the boot's `host_restart`) is already
   *  scoped and is not re-stamped. */
  private closesOpenTurn(draft: SessionEventDraft): boolean {
    return (
      draft.type === 'lifecycle' &&
      draft.payload.state === 'turn_ended' &&
      draft.payload.hostId === undefined &&
      this.openTurns.has(draft.sessionId)
    );
  }

  private event(
    sessionId: string,
    type: SessionEventType,
    payload: Record<string, unknown>,
  ): SessionEventDraft {
    return {
      sessionId,
      hostEventId: this.journal.nextHostEventId(),
      type,
      at: this.now().toISOString(),
      payload,
    } as SessionEventDraft;
  }

  private lockPath(): string {
    return join(this.journal.dir, 'host.lock');
  }

  private acquireLock(): void {
    try {
      const pid = Number(readFileSync(this.lockPath(), 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        try {
          process.kill(pid, 0);
          throw new AlreadyRunningError();
        } catch (error) {
          if (error instanceof AlreadyRunningError) {
            throw error;
          }
          // ESRCH/EPERM: a stale pid is replaced below.
        }
      }
    } catch (error) {
      if (error instanceof AlreadyRunningError) {
        throw error;
      }
      // No lock file yet.
    }
    writeFileSync(this.lockPath(), String(process.pid), { mode: 0o600 });
  }

  /** Test seam: journal paused because it hit the cap. */
  get pausedForJournal(): boolean {
    return this.journalPaused;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const field = value[key];
  return typeof field === 'string' && field.length > 0 ? field : undefined;
}

function normalizePromptResult(value: unknown): AcpPromptResult {
  if (!isRecord(value)) {
    return {};
  }
  const result: AcpPromptResult = {};
  if (typeof value.stopReason === 'string') {
    result.stopReason = value.stopReason;
  }
  if (isRecord(value.usage)) {
    result.usage = {
      inputTokens: numberField(value.usage.inputTokens),
      outputTokens: numberField(value.usage.outputTokens),
      totalTokens: numberField(value.usage.totalTokens),
    };
  }
  return result;
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
