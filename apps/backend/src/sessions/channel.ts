// Session channel endpoint (#353, M23; ADR-016 § 3-4, D-D). The session host
// in the sandbox dials `wss://<console>/agent-channel/<agentId>`; the
// OpenShell provider substitutes the bearer credential in the handshake and
// the console verifies `sha256(value)` against `agent_channel_keys` before
// the WebSocket upgrade completes. Only ids, types, counts and close codes
// are logged — never a frame, a header or a payload (invariant 9).
//
// The handler owns one frame pipeline per channel: hello (5 s) → resume acks
// + outbox flush → events (stored, acked) / command_ack. A second valid
// channel replaces the first (4414). A foreign agent `hello` closes 4413; an
// event for a session this agent does not have (deleted, another agent's) or
// whose content retention already deleted answers a per-session `revoked`
// frame and is never stored, acked or published — the channel stays open for
// the agent's other sessions (#362).
// Frames above the protocol cap close 4411; the token bucket closes 4412.

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';

import {
  AGENT_ID_PATTERN,
  CONSOLE_CHANNEL_PATH_PREFIX,
  checkSessionEventDraft,
  type OfferingSkillRevision,
  SESSION_CLOSE_FOREIGN,
  SESSION_CLOSE_FRAME_TOO_LARGE,
  SESSION_CLOSE_PROTOCOL,
  SESSION_CLOSE_RATE_LIMIT,
  SESSION_CLOSE_REPLACED,
  SESSION_FRAME_MAX_BYTES,
  SESSION_PROTOCOL_VERSION,
  type SessionCommand,
  type SessionEvent,
  type SessionEventDraft,
  type SessionFrame,
  SKILL_INSTALL_CHUNK_BYTES,
} from '@agents-jukebox/shared';
import { type RawData, type WebSocket, WebSocketServer } from 'ws';

import type { AgentRuntimeErrorCode } from '../agents/runtime.js';
import type { AgentStore } from '../agents/store.js';
import type { AgentWithShares } from '../db/stores/agent-store.js';
import type { ChannelKeyRow } from '../db/stores/channel-key-store.js';
import {
  type AppendSessionEventResult,
  SessionContentDeletedError,
  SessionNotFoundError,
} from '../db/stores/session-event-store.js';
import type { OutboxRow } from '../db/stores/session-outbox-store.js';
import type { InsertPermissionRequestInput } from '../db/stores/session-permission-store.js';
import type { SessionRow } from '../db/stores/session-store.js';
import type { PreparedSkill, SkillDelivery } from '../offerings/skills.js';
import {
  awaitUpgradeLookup,
  rejectUpgrade,
  type UpgradeLookup,
  type UpgradeRoute,
} from '../upgrade.js';
import type { ChannelKeyStore } from './channel-credential.js';
import { deliverGatedFirstTask } from './first-task.js';
import { permissionRequestInput } from './permissions.js';
import { type ChannelRegistry, createChannelRegistry } from './registry.js';

/** One channel per agent carries at most this many sessions on resume; the
 *  same bound batches the outbox. Both are defensively large, not user-set. */
const RESUME_SESSION_LIMIT = 1000;
const OUTBOX_FLUSH_LIMIT = 1000;
/** The host has this long to send its first `hello`. */
const HELLO_TIMEOUT_MS = 5_000;
/** S18 held a channel open 60 min with 20 s pings; two misses terminate. */
const PING_INTERVAL_MS = 20_000;
/** One skill's chunks must be confirmed within this window (#368); a host
 *  without the command never answers, so this is also the unsupported path. */
const SKILL_INSTALL_TIMEOUT_MS = 60_000;
/** An install chunk's command id: `<install uuid>:<sequence>`. The host acks
 *  every chunk; those acks must never reach the UUID-only outbox (#368 r2). */
const INSTALL_COMMAND_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9]+$/;
const PING_MISS_LIMIT = 2;

/** The session stores the channel reads. The bound forms live in
 *  `sessions/index.ts`; the channel never sees a pool. */
export interface SessionStore {
  listForAgent(agentId: string, limit: number): Promise<SessionRow[]>;
  getForAgent(agentId: string, sessionId: string): Promise<SessionRow | undefined>;
  bindHarnessSession(sessionId: string, harnessSessionId: string): Promise<SessionRow | undefined>;
  end(sessionId: string): Promise<SessionRow | undefined>;
}

export interface SessionEventStore {
  append(draft: SessionEventDraft): Promise<AppendSessionEventResult>;
  /** #356 — one transaction: the `requested` event and its permission row
   *  commit together. Required (not optional): a miswired app is a compile
   *  error, never a silently unrow'd approval. */
  appendPermissionRequested(
    draft: SessionEventDraft,
    input: InsertPermissionRequestInput,
  ): Promise<AppendSessionEventResult>;
}

export interface SessionOutboxStore {
  listUndelivered(agentId: string, limit: number): Promise<OutboxRow[]>;
  markDelivered(agentId: string, id: string): Promise<boolean>;
}

export interface ChannelLog {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

/** #368 — the skill-install confirmations (migration 030). */
export interface SkillInstallStore {
  listConfirmed(agentId: string, generation: number): Promise<Map<string, string>>;
  record(agentId: string, generation: number, skillId: string, revision: string): Promise<void>;
}

/** #369 — the first task (migration 031): stored at provisioning, delivered
 *  once after the skill confirmation. `deliver` returns the published user
 *  event, or undefined when there is nothing left to deliver. */
/** #369 r7 — one committed delivery: the published user event plus the two
 *  commands (in replay order) a live executable channel must receive. */
export interface DeliveredFirstTask {
  event: SessionEvent;
  commands: readonly { id: string; payload: SessionCommand }[];
}

export interface FirstTaskStore {
  record(agentId: string, text: string, createdBy: string): Promise<void>;
  deliver(agentId: string, input: { title: string }): Promise<DeliveredFirstTask | undefined>;
}

/** An install result the console waits for. `unsupported` (an adapter or host
 *  without skill installation) is a named start error distinct from a failed
 *  write or a timeout. */
interface SkillInstallOutcome {
  ok: boolean;
  code?: 'unsupported' | 'invalid_entry' | 'limit_exceeded' | 'io' | 'timeout' | 'closed';
}

export interface SessionChannelDeps {
  store: Pick<AgentStore, 'getAgentWithShares'>;
  keyStore: ChannelKeyStore;
  sessionStore: SessionStore;
  eventStore: SessionEventStore;
  outboxStore: SessionOutboxStore;
  frameRate: number;
  upgradeRoutes: UpgradeRoute[];
  log: ChannelLog;
  /** #356 — the deploy setting every `requested` row's `expires_at` uses
   *  (the same value #354 composes into the sandbox as the host backstop). */
  permissionTimeoutS: number;
  /** #355 wires the in-process event bus; absent is a no-op in #353. */
  publish?: (event: SessionEvent) => void;
  /** #361 — the session presence tier: a stored `status` event writes it,
   *  an identity-checked close clears it. Injected (the collector's
   *  `upsertReported` pattern), never a pool. */
  upsertSession: (
    agentId: string,
    input: { state: string; kind: string | null },
  ) => Promise<unknown>;
  clearSession: (agentId: string) => Promise<unknown>;
  /** Test seam; production uses the module constants. */
  helloTimeoutMs?: number;
  pingIntervalMs?: number;
  registry?: ChannelRegistry;
  /** #368 — offering skills must be confirmed before any prompt is released. */
  skillInstalls: SkillInstallStore;
  /** #369 — the undelivered first task, released with the same gate. Absent
   *  = no first-task delivery (a DB-free app / a channel test). */
  firstTasks?: FirstTaskStore;
  /** #369 r2 — the full setup readiness (the `GET /setup` computation). The
   *  task is delivered only when it is true; absent = fail closed. */
  isSetupReady?: (agentId: string) => Promise<boolean>;
  /** The console-side fetcher; absent means every declared skill fails the
   *  start (`skill_install_failed`), never a prompt without its skills. */
  skills?: SkillDelivery;
  /** One skill's chunks must all be confirmed within this window. */
  skillInstallTimeoutMs?: number;
  /** #368 — the recorded start failure #367's setup status surfaces. */
  setOfferingStartError?: (agentId: string, error: string | null) => Promise<unknown>;
}

// #361 — one presence chain per agent: the session-tier write and the close
// clear run in enqueue order across sockets, so a predecessor's in-flight
// write can never commit after (and clobber) a successor's, and a clear
// always runs after the writes enqueued before it. The queue's map entry is
// dropped once the chain drains.
const presenceChains = new Map<string, Promise<void>>();

function enqueuePresence(agentId: string, run: () => Promise<void>): Promise<void> {
  const next = (presenceChains.get(agentId) ?? Promise.resolve()).catch(() => undefined).then(run);
  presenceChains.set(agentId, next);
  void next
    .catch(() => undefined)
    .then(() => {
      if (presenceChains.get(agentId) === next) {
        presenceChains.delete(agentId);
      }
    });
  return next;
}

interface ChannelState {
  hello: boolean;
  closeReason: string;
  events: number;
  commands: number;
}

function rawBytes(data: RawData): number {
  if (Array.isArray(data)) {
    return data.reduce((total, chunk) => total + chunk.length, 0);
  }
  return Buffer.isBuffer(data) ? data.length : data.byteLength;
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString('utf8');
  }
  return Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data).toString('utf8');
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function secretMatches(value: string, expectedHex: string): boolean {
  const actual = sha256Hex(value);
  if (actual.length !== expectedHex.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expectedHex, 'hex'));
}

function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1];
}

function send(socket: WebSocket, frame: SessionFrame | Record<string, unknown>): void {
  if (socket.readyState === 1) {
    socket.send(JSON.stringify(frame));
  }
}

function closeWith(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    socket.terminate();
  }
}

interface ChannelLookup {
  agentId: string;
  key: ChannelKeyRow;
  /** The row the upgrade's own lookup already read (#368 uses its offering). */
  agent: AgentWithShares;
}

/**
 * Registers the `/agent-channel/` upgrade surface. The caller owns the one
 * dispatcher (`app.ts` installs it after every surface has pushed its route).
 */
export function registerSessionChannelRoutes(deps: SessionChannelDeps): void {
  const registry = deps.registry ?? createChannelRegistry();
  const frameRate = deps.frameRate;
  const helloTimeoutMs = deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS;
  const pingIntervalMs = deps.pingIntervalMs ?? PING_INTERVAL_MS;
  const skillInstallTimeoutMs = deps.skillInstallTimeoutMs ?? SKILL_INSTALL_TIMEOUT_MS;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 2 * SESSION_FRAME_MAX_BYTES,
  });

  function handleUpgrade(
    req: Parameters<UpgradeRoute['handle']>[0],
    socket: Parameters<UpgradeRoute['handle']>[1],
    head: Buffer,
    _url: URL,
    pathname: string,
  ): void {
    const rawId = pathname.slice(CONSOLE_CHANNEL_PATH_PREFIX.length);
    if (!AGENT_ID_PATTERN.test(rawId)) {
      rejectUpgrade(socket, 404, 'agent_not_found');
      return;
    }
    const token = bearerToken(req.headers.authorization);
    if (token === undefined) {
      rejectUpgrade(socket, 401, 'channel_unauthorized');
      return;
    }
    const lookup = (async (): Promise<ChannelLookup | undefined> => {
      const agent = await deps.store.getAgentWithShares(rawId);
      if (agent === undefined) {
        return undefined;
      }
      const key = await deps.keyStore.get(rawId);
      if (key === undefined) {
        return undefined;
      }
      return { agentId: rawId, key, agent };
    })();
    void (async () => {
      let outcome: UpgradeLookup<ChannelLookup>;
      try {
        outcome = await awaitUpgradeLookup(socket, lookup);
      } catch (err) {
        deps.log.error(
          { agentId: rawId, code: (err as NodeJS.ErrnoException).code ?? null },
          'session channel: agent lookup failed',
        );
        rejectUpgrade(socket, 500, 'channel_lookup_failed');
        return;
      }
      if (outcome.kind === 'timeout') {
        rejectUpgrade(socket, 503, 'channel_lookup_timeout');
        return;
      }
      if (outcome.kind === 'gone' || outcome.found === undefined) {
        rejectUpgrade(socket, 404, 'agent_not_found');
        return;
      }
      if (!secretMatches(token, outcome.found.key.keySha256)) {
        rejectUpgrade(socket, 401, 'channel_unauthorized');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        attach(ws, outcome.found as ChannelLookup);
      });
    })();
  }

  function attach(ws: WebSocket, lookup: ChannelLookup): void {
    const { agentId } = lookup;
    const state: ChannelState = { hello: false, closeReason: 'peer', events: 0, commands: 0 };
    let tokens = frameRate * 2;
    let lastRefill = Date.now();
    // #368 r7 — install chunk ACKs are admitted against their OWN budget: the
    // number of chunk frames this channel actually sent. Each admitted ACK is
    // refunded to the general bucket, so a 300-file skill cannot trip 4412,
    // while every non-ACK frame still spends a token normally.
    let installFramesSent = 0;
    let installAcksReceived = 0;
    let missedPings = 0;
    let helloTimer: NodeJS.Timeout | undefined;
    let pingTimer: NodeJS.Timeout | undefined;
    let queue = Promise.resolve();

    const close = (code: number, reason: string): void => {
      state.closeReason = reason;
      closeWith(ws, code, reason);
    };

    // Token bucket: `frameRate` frames/s with a 2x burst; every inbound frame
    // (including hello/ack) costs one token.
    const allowFrame = (): boolean => {
      const now = Date.now();
      tokens = Math.min(frameRate * 2, tokens + ((now - lastRefill) / 1000) * frameRate);
      lastRefill = now;
      if (tokens < 1) {
        return false;
      }
      tokens -= 1;
      return true;
    };

    const flushAcks = async (): Promise<void> => {
      const sessions = await deps.sessionStore.listForAgent(agentId, RESUME_SESSION_LIMIT);
      for (const session of sessions) {
        // The resume ack carries no host id; the host trims its journal from
        // event acks, where the host id is known.
        send(ws, {
          type: 'ack',
          sessionId: session.id,
          upTo: session.lastSeq,
          hostEventId: '',
        });
      }
    };

    const flushOutbox = async (): Promise<void> => {
      // A replaced socket must never release prompts the successor will also
      // replay; the successor's own gate re-reads the confirmations.
      if (!registry.isCurrent(agentId, ws)) {
        return;
      }
      const pending = await deps.outboxStore.listUndelivered(agentId, OUTBOX_FLUSH_LIMIT);
      for (const row of pending) {
        send(ws, { type: 'command', id: row.id, command: row.payload });
        state.commands += 1;
      }
    };

    // #368 — a skill install the console is waiting for, keyed by install id.
    // The expected identity rides along: a `skill_installed` that names a
    // different skill or revision is ignored, never a confirmation.
    const pendingSkills = new Map<
      string,
      { skillId: string; revision: string; resolve: (outcome: SkillInstallOutcome) => void }
    >();
    const settleSkill = (installId: string, outcome: SkillInstallOutcome): boolean => {
      const pending = pendingSkills.get(installId);
      if (pending === undefined) {
        return false;
      }
      pendingSkills.delete(installId);
      pending.resolve(outcome);
      return true;
    };
    const settleAllSkills = (outcome: SkillInstallOutcome): void => {
      for (const [installId, pending] of [...pendingSkills]) {
        pendingSkills.delete(installId);
        pending.resolve(outcome);
      }
    };

    const failStart = async (code: AgentRuntimeErrorCode): Promise<void> => {
      // IDs and the code only: never a skill path or content (invariant 9).
      deps.log.warn({ agentId, code }, 'skill delivery failed; prompts held');
      if (deps.setOfferingStartError === undefined) {
        return;
      }
      try {
        await deps.setOfferingStartError(agentId, code);
      } catch (err) {
        deps.log.warn(
          { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
          'skill start error write failed',
        );
      }
    };

    /** Send one prepared skill as chunked `install_skills` commands and wait
     *  for its `skill_installed` (or the unsupported/timeout mapping). */
    const deliverSkill = async (
      skill: PreparedSkill,
    ): Promise<AgentRuntimeErrorCode | undefined> => {
      const installId = randomUUID();
      const outcome = new Promise<SkillInstallOutcome>((resolve) => {
        pendingSkills.set(installId, { skillId: skill.id, revision: skill.revision, resolve });
      });
      const timer = setTimeout(() => {
        settleSkill(installId, { ok: false, code: 'timeout' });
      }, skillInstallTimeoutMs);
      try {
        let sequence = 0;
        for (const [fileIndex, file] of skill.files.entries()) {
          const chunks = Math.max(1, Math.ceil(file.bytes.length / SKILL_INSTALL_CHUNK_BYTES));
          for (let index = 0; index < chunks; index += 1) {
            const slice = file.bytes.subarray(
              index * SKILL_INSTALL_CHUNK_BYTES,
              (index + 1) * SKILL_INSTALL_CHUNK_BYTES,
            );
            const done = fileIndex === skill.files.length - 1 && index === chunks - 1;
            send(ws, {
              type: 'command',
              id: `${installId}:${sequence}`,
              command: {
                kind: 'install_skills',
                installId,
                skillId: skill.id,
                revision: skill.revision,
                chunkIndex: index,
                chunks,
                done,
                // The console's effective bounds ride the first frame so the
                // host enforces the operator's settings, not compiled ones.
                ...(sequence === 0 && deps.skills !== undefined
                  ? {
                      limits: {
                        maxBytes: deps.skills.bounds.maxBytesPerSkill,
                        maxFiles: deps.skills.bounds.maxFilesPerSkill,
                        maxDepth: deps.skills.bounds.maxDepthPerSkill,
                      },
                    }
                  : {}),
                entry: { path: file.path, mode: file.mode, bytesBase64: slice.toString('base64') },
              },
            });
            sequence += 1;
            installFramesSent += 1;
          }
        }
        const result = await outcome;
        if (result.ok) {
          return undefined;
        }
        return result.code === 'unsupported' ? 'skill_install_unsupported' : 'skill_install_failed';
      } finally {
        clearTimeout(timer);
        pendingSkills.delete(installId);
      }
    };

    /** Deliver every unconfirmed skill for the agent's current generation,
     *  then release the queued prompts. Any failure holds them for good. */
    const deliverSkillsThenFlush = async (): Promise<void> => {
      const agent = lookup.agent.agent;
      const revisions: readonly OfferingSkillRevision[] = agent.offering?.skillRevisions ?? [];
      if (revisions.length > 0) {
        const generation = agent.generation;
        const confirmed = await deps.skillInstalls.listConfirmed(agentId, generation);
        const unconfirmed = revisions.filter(
          (revision) => confirmed.get(revision.id) !== revision.revision,
        );
        if (unconfirmed.length > 0) {
          if (deps.skills === undefined) {
            await failStart('skill_install_failed');
            return;
          }
          let prepared: PreparedSkill[];
          try {
            prepared = await deps.skills.prepare(unconfirmed);
          } catch {
            // The typed OfferingError is the console's own words; the start
            // fails with the named runtime code and the prompts stay held.
            await failStart('skill_install_failed');
            return;
          }
          for (const skill of prepared) {
            const failure = await deliverSkill(skill);
            if (failure !== undefined) {
              await failStart(failure);
              return;
            }
            await deps.skillInstalls
              .record(agentId, generation, skill.id, skill.revision)
              .catch((err: unknown) =>
                deps.log.warn(
                  { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
                  'skill install confirmation write failed',
                ),
              );
            if (!registry.isCurrent(agentId, ws)) {
              return;
            }
          }
        }
        // A retry that delivered every skill clears the recorded start
        // failure so #367's setup status stops reporting it.
        if (
          agent.offeringStartError === 'skill_install_failed' ||
          agent.offeringStartError === 'skill_install_unsupported'
        ) {
          await deps
            .setOfferingStartError?.(agentId, null)
            .catch((err: unknown) =>
              deps.log.warn(
                { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
                'skill start error clear failed',
              ),
            );
        }
      }
      // #368 — only now may the session service execute commands on this
      // socket; before this point its prompts/session_new stay in the outbox.
      registry.setExecuteAllowed(agentId, ws);
      // #369 r5 — the first task is attempted only from this executable
      // welcome (the helper re-checks the registry state before writing)
      // and only when the full setup status is ready. The flush below sends
      // its two commands.
      if (deps.firstTasks !== undefined) {
        await deliverGatedFirstTask(
          {
            firstTasks: deps.firstTasks,
            channels: registry,
            ...(deps.isSetupReady === undefined ? {} : { isSetupReady: deps.isSetupReady }),
            ...(deps.publish === undefined ? {} : { publish: deps.publish }),
            log: deps.log,
          },
          lookup.agent.agent,
        );
      }
      await flushOutbox();
    };

    const startSkillDelivery = (): void => {
      void deliverSkillsThenFlush().catch((err: unknown) => {
        deps.log.error(
          { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
          'skill delivery failed',
        );
        void failStart('skill_install_failed');
      });
    };

    const flushResume = async (): Promise<void> => {
      await flushAcks();
      // Not awaited: `skill_installed` arrives on the frame queue that awaits
      // this handler; blocking it here would deadlock the confirmation.
      startSkillDelivery();
    };

    const onHello = async (frame: { protocol: number; agentId: string }): Promise<void> => {
      if (state.hello) {
        close(SESSION_CLOSE_PROTOCOL, 'duplicate_hello');
        return;
      }
      // #368 — protocol 2 is required for an agent that records offering
      // skills. A version-1 host (the pre-#368 image) would close on the
      // first `install_skills` frame as invalid; refusing it at hello names
      // the real cause (`skill_install_unsupported`) before any prompt.
      const agentHasSkills = (lookup.agent.agent.offering?.skillRevisions ?? []).length > 0;
      // Version 1 stays acceptable for an agent with no skills; a version
      // above this console's own cannot be answered at all.
      if (frame.protocol > SESSION_PROTOCOL_VERSION) {
        close(SESSION_CLOSE_PROTOCOL, 'protocol');
        return;
      }
      if (frame.protocol < (agentHasSkills ? SESSION_PROTOCOL_VERSION : 1)) {
        if (agentHasSkills) {
          await failStart('skill_install_unsupported');
        }
        close(SESSION_CLOSE_PROTOCOL, 'protocol');
        return;
      }
      if (frame.agentId !== agentId) {
        close(SESSION_CLOSE_FOREIGN, 'foreign_agent');
        return;
      }
      state.hello = true;
      if (helloTimer !== undefined) {
        clearTimeout(helloTimer);
        helloTimer = undefined;
      }
      const previous = registry.register(agentId, ws);
      if (previous !== undefined) {
        closeWith(previous, SESSION_CLOSE_REPLACED, 'replaced');
      }
      deps.log.info({ agentId }, 'session channel open');
      try {
        await flushResume();
      } catch (err) {
        deps.log.error(
          { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
          'session channel: resume flush failed',
        );
        close(1011, 'resume_failed');
      }
    };

    // #362 — a session whose row is gone (owner delete, or an id that never
    // belonged to this agent) or whose content retention already deleted is
    // terminal per session: tell the host to drop its unacknowledged events
    // instead of closing the whole channel, so a delete/expiry that raced a
    // disconnect cannot turn into a reconnect/replay loop and the agent's
    // other sessions stay live. Nothing is stored, acked or published; ids
    // only (invariant 9).
    const revokeSession = (
      sessionId: string,
      reason: 'session_deleted' | 'session_not_found',
      log: { code: string; message: string },
    ): void => {
      send(ws, { type: 'revoked', sessionId, reason });
      deps.log.warn({ agentId, sessionId, code: log.code }, log.message);
    };
    const revokeMissing = (sessionId: string): void => {
      revokeSession(sessionId, 'session_not_found', {
        code: 'session_not_found',
        message: 'session event refused: session not found',
      });
    };

    const onEvent = async (draft: SessionEventDraft): Promise<void> => {
      const session = await deps.sessionStore.getForAgent(agentId, draft.sessionId);
      if (session === undefined) {
        revokeMissing(draft.sessionId);
        return;
      }
      const permission = permissionRequestInput(draft, agentId, deps.permissionTimeoutS);
      let appended: AppendSessionEventResult;
      try {
        appended =
          permission === undefined
            ? await deps.eventStore.append(draft)
            : await deps.eventStore.appendPermissionRequested(draft, permission);
      } catch (err) {
        if (err instanceof SessionContentDeletedError) {
          // #362 — a late host event (a replay after reconnect) for a session
          // whose content retention deleted. The row and its next_seq stay
          // (that is what keeps a stale resume cursor safe), so the per-session
          // `revoked` frame is what makes the host drop its unacknowledged
          // journal lines: without it one event per reconnect would replay
          // forever. Nothing is stored, acked or published, and the channel
          // stays open for every other session. Ids only: never the payload
          // (invariant 9).
          revokeSession(draft.sessionId, 'session_deleted', {
            code: 'content_deleted',
            message: 'session event refused: content deleted',
          });
          return;
        }
        if (err instanceof SessionNotFoundError) {
          // The owner deleted the row between the check above and the
          // append's row lock: the same per-session terminal answer.
          revokeMissing(draft.sessionId);
          return;
        }
        throw err;
      }
      if (draft.type === 'lifecycle') {
        const harnessSessionId = draft.payload.harnessSessionId;
        if (
          (draft.payload.state === 'started' || draft.payload.state === 'resumed') &&
          typeof harnessSessionId === 'string' &&
          harnessSessionId.length > 0
        ) {
          await deps.sessionStore.bindHarnessSession(draft.sessionId, harnessSessionId);
        } else if (draft.payload.state === 'ended') {
          await deps.sessionStore.end(draft.sessionId);
        }
      }
      state.events += 1;
      deps.publish?.({ ...draft, seq: appended.seq } as SessionEvent);
      // #361 — the session presence tier: a stored `status` event is the only
      // writer (never the payload's detail/commandId). Awaited inside the
      // frame queue so a write still in flight at disconnect finishes before
      // the close-path clear (security review LOW); a failed write is logged
      // and never fails the channel.
      if (draft.type === 'status') {
        const { state, detail } = draft.payload;
        await enqueuePresence(agentId, async () => {
          // A replaced socket's queued write is dropped at its turn; a write
          // that already passed this check still orders before a successor's
          // (per-agent FIFO), so the live tier is never clobbered.
          if (!registry.isCurrent(agentId, ws)) {
            return;
          }
          await deps
            .upsertSession(agentId, {
              state,
              kind: state === 'blocked' && detail === 'permission_requested' ? 'permission' : null,
            })
            .catch((err: unknown) =>
              deps.log.warn(
                { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
                'session presence write failed',
              ),
            );
          // The write may land after its channel left and after a successor's
          // close already cleared: never leave an unaged tier with no live
          // channel (replaced-socket sequence, acceptance review).
          if (!registry.has(agentId)) {
            await deps
              .clearSession(agentId)
              .catch((err: unknown) =>
                deps.log.warn(
                  { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
                  'session presence clear failed',
                ),
              );
          }
        }).catch((err: unknown) =>
          deps.log.warn(
            { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
            'session presence chain failed',
          ),
        );
      }
      send(ws, {
        type: 'ack',
        sessionId: draft.sessionId,
        upTo: appended.seq,
        hostEventId: draft.hostEventId,
      });
    };

    const onMessage = async (data: RawData, isBinary: boolean): Promise<void> => {
      if (isBinary) {
        close(SESSION_CLOSE_PROTOCOL, 'binary_frame');
        return;
      }
      if (rawBytes(data) > SESSION_FRAME_MAX_BYTES) {
        close(SESSION_CLOSE_FRAME_TOO_LARGE, 'frame_too_large');
        return;
      }
      if (!allowFrame()) {
        close(SESSION_CLOSE_RATE_LIMIT, 'rate_limit');
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText(data));
      } catch {
        close(SESSION_CLOSE_PROTOCOL, 'invalid_json');
        return;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        close(SESSION_CLOSE_PROTOCOL, 'invalid_frame');
        return;
      }
      const frame = parsed as Record<string, unknown>;
      if (
        frame.type === 'command_ack' &&
        typeof frame.id === 'string' &&
        INSTALL_COMMAND_ID.test(frame.id) &&
        installAcksReceived < installFramesSent
      ) {
        installAcksReceived += 1;
        // Refund the token this ACK consumed: install bookkeeping has its own
        // bound (chunks actually sent) and never borrows from the general
        // limiter the prompts/events depend on.
        tokens = Math.min(frameRate * 2, tokens + 1);
      }
      switch (frame.type) {
        case 'hello': {
          if (
            typeof frame.protocol !== 'number' ||
            !Number.isInteger(frame.protocol) ||
            typeof frame.agentId !== 'string' ||
            frame.agentId.length === 0
          ) {
            close(SESSION_CLOSE_PROTOCOL, 'invalid_hello');
            return;
          }
          await onHello({ protocol: frame.protocol, agentId: frame.agentId });
          return;
        }
        case 'event': {
          if (!state.hello) {
            close(SESSION_CLOSE_PROTOCOL, 'hello_required');
            return;
          }
          const checked = checkSessionEventDraft(frame.event);
          if (!checked.ok) {
            close(
              checked.reason === 'too_large'
                ? SESSION_CLOSE_FRAME_TOO_LARGE
                : SESSION_CLOSE_PROTOCOL,
              checked.reason,
            );
            return;
          }
          await onEvent(checked.event);
          return;
        }
        case 'command_ack': {
          if (!state.hello || typeof frame.id !== 'string' || frame.id.length === 0) {
            close(SESSION_CLOSE_PROTOCOL, 'invalid_command_ack');
            return;
          }
          // #368 — an install chunk's ack is delivery bookkeeping for a frame
          // that is not an outbox row; forwarding its `<uuid>:<n>` id to the
          // UUID-only outbox refused the frame and closed the channel.
          if (INSTALL_COMMAND_ID.test(frame.id)) {
            return;
          }
          await deps.outboxStore.markDelivered(agentId, frame.id);
          return;
        }
        case 'skill_installed': {
          if (
            !state.hello ||
            typeof frame.installId !== 'string' ||
            typeof frame.ok !== 'boolean'
          ) {
            close(SESSION_CLOSE_PROTOCOL, 'invalid_skill_installed');
            return;
          }
          const pending = pendingSkills.get(frame.installId);
          // A confirmation must name the skill and the revision this console
          // delivered; anything else is ignored (no identity, no record).
          if (
            pending === undefined ||
            frame.skillId !== pending.skillId ||
            frame.revision !== pending.revision
          ) {
            return;
          }
          const code = frame.code;
          settleSkill(frame.installId, {
            ok: frame.ok,
            ...(code === 'unsupported' ||
            code === 'invalid_entry' ||
            code === 'limit_exceeded' ||
            code === 'io'
              ? { code }
              : {}),
          });
          return;
        }
        default:
          close(SESSION_CLOSE_PROTOCOL, 'unexpected_frame');
      }
    };

    ws.on('message', (data, isBinary) => {
      queue = queue
        .then(() => onMessage(data, isBinary))
        .catch((err: unknown) => {
          deps.log.error(
            { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
            'session channel: frame handling failed',
          );
          close(1011, 'internal_error');
        });
    });

    ws.on('pong', () => {
      missedPings = 0;
    });
    pingTimer = setInterval(() => {
      if (missedPings >= PING_MISS_LIMIT) {
        close(1011, 'ping_timeout');
        return;
      }
      missedPings += 1;
      try {
        ws.ping();
      } catch {
        close(1011, 'ping_failed');
      }
    }, pingIntervalMs);

    helloTimer = setTimeout(() => {
      if (!state.hello) {
        close(SESSION_CLOSE_PROTOCOL, 'hello_timeout');
      }
    }, helloTimeoutMs);

    ws.on('close', (code) => {
      clearTimeout(helloTimer);
      clearInterval(pingTimer);
      // A dropped socket cannot confirm anything; the start fails and the
      // successor gate retries the unconfirmed skills.
      settleAllSkills({ ok: false, code: 'closed' });
      // #361 — the session tier's lifetime is the connection. Only the socket
      // that was still the registered one may clear it: a replaced socket's
      // close must not clear its successor's tier. Chained onto the frame
      // queue (prior errors swallowed) so an in-flight status write always
      // lands before the clear — otherwise it could resurrect the tier.
      if (registry.remove(agentId, ws)) {
        void enqueuePresence(agentId, async () => {
          // A successor may have registered before this clear's turn: its
          // tier is live, so the predecessor must not clear it.
          if (registry.has(agentId)) {
            return;
          }
          await deps
            .clearSession(agentId)
            .catch((err: unknown) =>
              deps.log.warn(
                { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
                'session presence clear failed',
              ),
            );
        });
      }
      deps.log.info(
        {
          agentId,
          closeCode: code,
          reason: state.closeReason,
          events: state.events,
          commands: state.commands,
        },
        'session channel closed',
      );
    });
    ws.on('error', (err: NodeJS.ErrnoException) => {
      deps.log.warn({ agentId, code: err.code ?? null }, 'session channel socket error');
    });
  }

  deps.upgradeRoutes.push({ pathPrefix: CONSOLE_CHANNEL_PATH_PREFIX, handle: handleUpgrade });
}
