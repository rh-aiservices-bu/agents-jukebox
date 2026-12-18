// Session API service (#355, M23; ADR-016). The message flow lives here so
// #375 (wake on message) changes one place: validate, then append the user
// event and the prompt outbox row in ONE transaction whose first statement
// takes the agent's intent-row lock and reads the durable projection under
// it (#374 fix r8: the idle stop contends for that row, so the accept and the
// stop serialize), wake when the locked projection is not running/starting,
// publish, then flush the command only when that same projection says a live
// channel is the sandbox that will run it. `delivered_at` is
// never set here — only the host's `command_ack` flips it (#353), so a
// channel-down message is queued and replayed exactly once on reconnect.
//
// Invariant 9: ids, seqs, byte counts, event types and statuses are the only
// things this module may log. Message text, event payloads and command
// bodies never reach a log line or an error body.
import { randomUUID } from 'node:crypto';

import {
  type Agent,
  type AgentStatus,
  SESSION_MESSAGE_MAX_BYTES,
  type SessionCommand,
  type SessionEvent,
  type SessionEventDraft,
  type SessionSummary,
} from '@agents-jukebox/shared';
import type { FastifyBaseLogger } from 'fastify';

import {
  AGENT_NOT_FOUND,
  AGENT_NOT_RUNNING,
  type AgentCaller,
  type AgentErrorBody,
  agentError,
  INVALID_BODY,
} from '../agents/access.js';
import type { PvcHealOutcome } from '../agents/pvc-heal.js';
import type { WakeIntent } from '../agents/runtime.js';
import type { LifecycleActor } from '../db/stores/agent-runtime-store.js';
import { AgentNotFoundError } from '../db/stores/agent-store.js';
import {
  type AppendSessionEventResult,
  type AppendSessionOptions,
  type SessionAppendEffects,
  SessionEndedError,
  SessionEventLimitError,
  SessionNotFoundError,
} from '../db/stores/session-event-store.js';
import type {
  EnqueueOutboxForActiveSessionResult,
  EnqueueOutboxInput,
} from '../db/stores/session-outbox-store.js';
import type { SessionRow } from '../db/stores/session-store.js';
import type { SessionBus } from './bus.js';
import type { FirstTaskStore } from './channel.js';
import { deliverGatedFirstTask } from './first-task.js';
import type { ChannelRegistry } from './registry.js';

/** Console session ids are UUIDs; a malformed one is normalized to
 *  `session_not_found` before any store call (Postgres would cast-fail). */
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** #362 — validates a session id and returns its stored canonical form. The
 *  pattern is case-insensitive (a valid upper-case spelling must still work)
 *  while PostgreSQL accepts upper-case UUID input and returns the lower-case
 *  standard form; SSE registrations, bus keys, revocation frames and audit
 *  lines all use that form. `undefined` keeps the family's one 404. */
export function canonicalSessionId(raw: string): string | undefined {
  return SESSION_ID_PATTERN.test(raw) ? raw.toLowerCase() : undefined;
}

/** `POST /api/agents/:id/sessions` title bound (characters, not bytes). */
export const SESSION_TITLE_MAX_LENGTH = 200;

// The session API's error vocabulary. One body per meaning, shared by every
// route so a caller can never tell "unknown" from "another agent's".
export const SESSION_NOT_FOUND: AgentErrorBody = agentError(
  'session_not_found',
  'session not found',
);
export const SESSION_ENDED: AgentErrorBody = agentError('session_ended', 'this session has ended');
export const INVALID_MESSAGE: AgentErrorBody = agentError(
  'invalid_message',
  `message text must be a non-empty string of at most ${SESSION_MESSAGE_MAX_BYTES} bytes`,
);
export const INVALID_AFTER: AgentErrorBody = agentError(
  'invalid_after',
  'after must be a non-negative integer',
);
/** #607 — per-agent byte cap exceeded; existing history stays readable, delete
 *  a session to free its share. IDs and sizes only on the log line (invariant 9). */
export const SESSION_LIMIT_REACHED: AgentErrorBody = agentError(
  'session_limit_reached',
  'agent storage limit reached — delete a session to free space',
);

export type SessionResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 404 | 409; body: AgentErrorBody };

function failure<S extends 400 | 404 | 409>(
  status: S,
  body: AgentErrorBody,
): { ok: false; status: S; body: AgentErrorBody } {
  return { ok: false, status, body };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `POST /api/agents/:id/sessions`: absent/`null` body or `{}` creates an
 *  untitled session; only `title` is read (extra keys are ignored). */
export function parseSessionCreateBody(body: unknown): SessionResult<{ title?: string }> {
  if (body === undefined || body === null) {
    return { ok: true, value: {} };
  }
  if (!isPlainObject(body)) {
    return failure(400, INVALID_BODY);
  }
  const title = body.title;
  if (title === undefined) {
    return { ok: true, value: {} };
  }
  if (typeof title !== 'string' || title.length > SESSION_TITLE_MAX_LENGTH) {
    return failure(400, INVALID_BODY);
  }
  return { ok: true, value: { title } };
}

/** `POST /api/agents/:id/sessions/:sid/messages`: a non-empty string within
 *  #351's `SESSION_MESSAGE_MAX_BYTES` (UTF-8 bytes). */
export function parseSessionMessageBody(body: unknown): SessionResult<{ text: string }> {
  if (!isPlainObject(body)) {
    return failure(400, INVALID_MESSAGE);
  }
  const text = body.text;
  if (
    typeof text !== 'string' ||
    text.length === 0 ||
    Buffer.byteLength(text, 'utf8') > SESSION_MESSAGE_MAX_BYTES
  ) {
    return failure(400, INVALID_MESSAGE);
  }
  return { ok: true, value: { text } };
}

/** The resume cursor: `Last-Event-ID` first, then `?after=`, default 0.
 *  Any non-string (a repeated header/query is an array) or a value that is
 *  not a plain decimal integer is `400 invalid_after`. */
export function parseAfterValue(raw: unknown): SessionResult<number> {
  if (raw === undefined) {
    return { ok: true, value: 0 };
  }
  if (typeof raw !== 'string' || !/^[0-9]{1,15}$/.test(raw)) {
    return failure(400, INVALID_AFTER);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    return failure(400, INVALID_AFTER);
  }
  return { ok: true, value };
}

/** #362 — the stored title is one line, ≤ SESSION_TITLE_MAX_LENGTH code
 *  points (`String.slice` could split a surrogate pair and store U+FFFD).
 *  A whitespace-only message yields no title; the full text stays only in
 *  the event payload. */
export function sessionTitleFromMessage(text: string): string | undefined {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized === '') return undefined;
  return Array.from(normalized).slice(0, SESSION_TITLE_MAX_LENGTH).join('');
}

/** The wire projection of a session row: exactly the contract's
 *  `SessionSummary` fields (no `harnessSessionId`, no content-deleted marker).
 *  `redactTitle` blanks the title at the list boundary for the callers this
 *  family restricts to `admin_metadata_only` (#362, D1): the stored title is
 *  content-derived metadata, so a non-owner administrator sees `''`. The
 *  create route keeps the plain projection (admins are refused before it)
 *  and owner/shared callers keep the stored value. */
export function toSessionSummary(
  row: SessionRow,
  options?: { redactTitle?: boolean },
): SessionSummary {
  return {
    id: row.id,
    agentId: row.agentId,
    title: options?.redactTitle === true ? '' : row.title,
    state: row.state,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    lastEventAt: row.lastEventAt,
    lastSeq: row.lastSeq,
  };
}

/** The bound store slice the API reads. `sessions/index.ts` binds it over a
 *  real pool; the route tests use an in-memory double. */
export interface SessionApiStores {
  create(
    input: { id: string; agentId: string; title?: string; createdBy: string },
    outbox: EnqueueOutboxInput,
  ): Promise<SessionRow>;
  get(agentId: string, sessionId: string): Promise<SessionRow | undefined>;
  list(agentId: string, limit: number): Promise<SessionRow[]>;
  /** #607 — per-agent byte cap resolver (ids+sizes only). Absent = no cap. */
  eventLimitForAgent?(
    agentId: string,
  ): Promise<{ agentId: string; limitBytes: number } | undefined>;
  /** #374 (fix r8) — the message accept passes `agentLock`: the transaction
   *  locks that agent's intent row before the projection read, appends under
   *  it, and returns the projection as `acceptedAgent`. */
  appendEvent(
    draft: SessionEventDraft,
    outbox: EnqueueOutboxInput,
    effects?: SessionAppendEffects,
    options?: AppendSessionOptions,
  ): Promise<AppendSessionEventResult>;
  listEvents(sessionId: string, afterSeq?: number, limit?: number): Promise<SessionEvent[]>;
  /** #362 — the cancel path's guarded write: the session state re-check and
   *  the insert share one transaction under the session row lock, so an
   *  expiry/owner delete that commits first answers ended/not_found and
   *  never leaves a queued command behind. */
  enqueueOutboxForActiveSession(
    input: EnqueueOutboxInput,
  ): Promise<EnqueueOutboxForActiveSessionResult>;
  /** Owner delete (#362): true when the agent-scoped row was deleted. */
  remove(agentId: string, sessionId: string): Promise<boolean>;
}

export interface MessageAccepted {
  seq: number;
  textBytes: number;
  agentStatus: AgentStatus;
  wakeTimeoutMs?: number;
  /** #375 — present only when this message itself wrote/reset the
   *  `desired_state = 'running'` intent. The route writes it on the one
   *  `session.message` audit line, so the wake needs no second event. */
  woke?: true;
}

export type SessionMessageResult =
  | { ok: true; value: MessageAccepted }
  | {
      ok: false;
      status: 400 | 404 | 409;
      body: AgentErrorBody;
      /** #375 — the cap refusal: the user event and its undelivered prompt
       *  committed before the 409 (the route audits the commit from these
       *  fields). Absent on every other refusal (nothing was written). */
      committed?: { seq: number; textBytes: number };
    };

export interface SessionService {
  create(input: {
    agentId: string;
    createdBy: string;
    title?: string;
  }): Promise<SessionResult<SessionRow>>;
  list(agentId: string, limit: number): Promise<SessionRow[]>;
  get(agentId: string, sessionId: string): Promise<SessionRow | undefined>;
  events(input: {
    agentId: string;
    sessionId: string;
    after?: number;
    limit?: number;
  }): Promise<SessionResult<{ events: SessionEvent[]; nextSeq: number }>>;
  message(input: {
    agent: Agent;
    sessionId: string;
    text: string;
    author: { sub: string; name: string };
    /** #375 — the cap check's principal (admin exemption + owner count). */
    caller: AgentCaller;
  }): Promise<SessionMessageResult>;
  cancel(input: {
    agent: Agent;
    sessionId: string;
    createdBy: string;
  }): Promise<SessionResult<{ sessionId: string }>>;
  /** Owner delete (#362, D1): removes the row and its cascaded content. */
  delete(input: {
    agentId: string;
    sessionId: string;
  }): Promise<SessionResult<{ sessionId: string }>>;
  /** #369 r6 — retry the first-task delivery when the setup becomes ready
   *  while a live executable host is already connected. Writes nothing
   *  without one; never throws. */
  tryDeliverFirstTask(agentId: string): Promise<void>;
}

export function createSessionService(deps: {
  stores: SessionApiStores;
  bus: SessionBus;
  /** #374 (fix r10) — `requestDrain` runs the channel's ordered outbox walk
   *  (the hello drain) after a wake restored `running` on a still-live
   *  sandbox; the delivery decision is the pick's reason. #368 — `canExecute`
   *  gates immediate commands until the offering skills confirm. */
  channels: Pick<ChannelRegistry, 'has' | 'send' | 'canExecute' | 'requestDrain'>;
  /** #375 — the durable projection (one DB read; no gateway call). The
   *  message accept reads it under its own agents-row lock instead (#374
   *  fix r8, `AppendSessionOptions.agentLock`), so this serves the cancel
   *  pre-check. */
  projectionOf(agentId: string): Promise<AgentStatus | undefined>;
  /** #375 — the wake intent (runtime.requestWake); `wrote` is the transition
   *  the audit marker records. */
  wakeAgent(agent: Agent, actor: LifecycleActor): Promise<WakeIntent | undefined>;
  /** #375 — the owner's running cap for a wakeable message; absent in
   *  DB-free apps (the start route's optional `quotas` precedent). */
  checkWakeCap?: (agent: Agent, caller: AgentCaller) => Promise<AgentErrorBody | undefined>;
  /** #375 — the start route's #180 PVC self-heal, reused before the wake
   *  intent (security review). Absent in a DB-free harness; the wake still
   *  works, it just cannot heal. */
  healAgentPvc?: (agent: Agent) => Promise<PvcHealOutcome>;
  /** #375 — SESSION_WAKE_TIMEOUT_S × 1000, projected into the 202. */
  wakeTimeoutMs: number;
  log: Pick<FastifyBaseLogger, 'warn'>;
  /** #369 r6 — readiness-recovery delivery: the task store, the readiness
   *  gate and the agent lookup (title) it needs. Absent = no delivery. */
  firstTasks?: FirstTaskStore;
  isSetupReady?: (agentId: string) => Promise<boolean>;
  firstTaskAgent?: (agentId: string) => Promise<Pick<Agent, 'id' | 'name'> | undefined>;
}): SessionService {
  const {
    stores,
    bus,
    channels,
    projectionOf,
    wakeAgent,
    checkWakeCap,
    healAgentPvc,
    wakeTimeoutMs,
    log,
  } = deps;

  /** Delivers a committed command when a channel is live. A failure here is
   *  never a request failure: the row stays undelivered and #353's reconnect
   *  flush replays it, the host de-duplicating by command id. */
  function flushCommand(agentId: string, command: { id: string; payload: SessionCommand }): void {
    // #368 — a live channel whose offering skills are not confirmed yet must
    // not execute anything: the row stays queued and the channel's flush
    // delivers it after the confirmations. #271 — when the channel is not
    // local (another replica holds it) the committed row is delivered by
    // that pod only if it is told: announce the agent instead of dropping
    // the nudge.
    if (!channels.has(agentId) || !channels.canExecute(agentId)) {
      channels.requestDrain(agentId);
      return;
    }
    try {
      channels.send(agentId, { type: 'command', id: command.id, command: command.payload });
    } catch (err) {
      log.warn(
        { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
        'session command flush failed',
      );
    }
  }

  /** #374 (fix r10) — runs the channel's ordered outbox walk (the same one a
   *  hello runs) after a wake left a live sandbox on its existing socket: a
   *  prompt committed under a `stopping` projection would otherwise wait for
   *  a hello that never comes, because nothing restarted the host. A
   *  channel-less or closing socket is never woken (the row stays
   *  undelivered), and a failure here is never a request failure. */
  function requestDrain(agentId: string): void {
    channels.requestDrain(agentId);
  }

  /** The stored row plus the canonical spelling of the id (the row's own id
   *  in production; the validated lower-case form keeps the memory doubles
   *  and every later write on the same key). */
  async function loadSession(
    agentId: string,
    sessionId: string,
  ): Promise<{ row: SessionRow; sessionId: string } | undefined> {
    const canonical = canonicalSessionId(sessionId);
    if (canonical === undefined) return undefined;
    const row = await stores.get(agentId, canonical);
    return row === undefined ? undefined : { row, sessionId: canonical };
  }

  return {
    async create(input) {
      const sessionId = randomUUID();
      const commandId = randomUUID();
      const outbox = {
        id: commandId,
        agentId: input.agentId,
        sessionId,
        kind: 'session_new',
        payload: { kind: 'session_new', sessionId },
        createdBy: input.createdBy,
      } satisfies EnqueueOutboxInput;
      // No status check: a stopped agent just queues `session_new`; #353's
      // resume flush delivers it after the next start.
      const row = await stores.create(
        { id: sessionId, agentId: input.agentId, title: input.title, createdBy: input.createdBy },
        outbox,
      );
      flushCommand(input.agentId, outbox);
      return { ok: true, value: row };
    },

    async list(agentId, limit) {
      return stores.list(agentId, limit);
    },

    async get(agentId, sessionId) {
      return (await loadSession(agentId, sessionId))?.row;
    },

    async events(input) {
      const found = await loadSession(input.agentId, input.sessionId);
      if (found === undefined) {
        return failure(404, SESSION_NOT_FOUND);
      }
      // History stays readable on an ended session: no status read here.
      const events = await stores.listEvents(found.sessionId, input.after, input.limit);
      const nextSeq = events.at(-1)?.seq ?? input.after ?? 0;
      return { ok: true, value: { events, nextSeq } };
    },

    async message(input) {
      const found = await loadSession(input.agent.id, input.sessionId);
      if (found === undefined) {
        return failure(404, SESSION_NOT_FOUND);
      }
      const { row: session, sessionId } = found;
      if (session.state !== 'active') {
        return failure(409, SESSION_ENDED);
      }
      const draft: SessionEventDraft = {
        sessionId,
        hostEventId: `console:${randomUUID()}`,
        type: 'message',
        at: new Date().toISOString(),
        payload: {
          role: 'user',
          text: input.text,
          final: true,
          author: { sub: input.author.sub, name: input.author.name },
        },
      };
      const outbox = {
        id: randomUUID(),
        agentId: input.agent.id,
        sessionId,
        kind: 'prompt',
        payload: {
          kind: 'prompt',
          sessionId,
          text: input.text,
          ...(session.harnessSessionId !== null
            ? { harnessSessionId: session.harnessSessionId }
            : {}),
        },
        createdBy: input.author.sub,
      } satisfies EnqueueOutboxInput;
      // One transaction: the user event and the prompt command commit
      // together, so a crash between them cannot lose the prompt. #362 — an
      // untitled session takes its title from this first message in the same
      // transaction; a supplied title is never overwritten.
      const sessionTitle = session.title === '' ? sessionTitleFromMessage(input.text) : undefined;
      const textBytes = Buffer.byteLength(input.text, 'utf8');
      let appended: AppendSessionEventResult;
      // #607 — resolve the per-agent byte limit: the store's append checks it
      // inside the same transaction (advisory lock + sum query). When absent
      // (0 = no cap) the check is skipped.
      const enforceLimit = await stores.eventLimitForAgent?.(input.agent.id);
      try {
        appended = await stores.appendEvent(
          draft,
          outbox,
          sessionTitle === undefined ? undefined : { sessionTitle },
          {
            // `requireActive`: re-check the state under the append's row
            // lock, so an expiry tick that committed between the read above
            // and here answers session_ended instead of stranding an event
            // on deleted content (the `state` check above stays the
            // common-path fast no).
            requireActive: true,
            // #374 (fix r8) — the accept takes the agents row lock BEFORE
            // its projection read and holds it through this commit. The idle
            // stop locks the same row first, so the two serialize: an accept
            // that wins makes the guard's post-lock re-read see the queued
            // prompt (the stop aborts), and an accept that loses reads
            // `stopped` in its own locked snapshot and wakes the agent. The
            // old read-before-append could commit the prompt AFTER the stop
            // and still answer 202 `running` with no wake (stranded prompt).
            agentLock: { agentId: input.agent.id },
            ...(enforceLimit !== undefined ? { enforceLimit } : {}),
          },
        );
      } catch (err) {
        if (err instanceof SessionEventLimitError) {
          return failure(409, SESSION_LIMIT_REACHED);
        }
        if (err instanceof SessionEndedError) {
          return failure(409, SESSION_ENDED);
        }
        // #362 — the owner deleted the row between the read above and the
        // append's row lock: the family's one 404, never a sanitized 500.
        if (err instanceof SessionNotFoundError) {
          return failure(404, SESSION_NOT_FOUND);
        }
        // #374 (fix r8) — the agents row vanished during the lock wait (a
        // delete raced the message): the transaction rolled back, so this
        // 404 commits nothing, exactly as the old projection read did.
        if (err instanceof AgentNotFoundError) {
          return failure(404, AGENT_NOT_FOUND);
        }
        throw err;
      }
      if (appended.acceptedAgent === undefined) {
        // The store always answers it when the lock is requested; a missing
        // value is a wiring bug, never a request outcome.
        throw new Error('session message: appendEvent returned no locked agent projection');
      }
      // #375 — the locked projection decides. `running`/`starting` accept
      // without a cap read; off/error/stopping are wakeable. The cap read
      // now rides AFTER the durable commit: it can only refuse the wake (the
      // message is kept, D4), never the message itself.
      const projected = appended.acceptedAgent.status;
      const needsWake = projected === 'off' || projected === 'error' || projected === 'stopping';
      const refusal = needsWake ? await checkWakeCap?.(input.agent, input.caller) : undefined;
      if (!appended.duplicate) {
        // Before the 202 reaches the caller, so a live stream sees it first.
        bus.publish(sessionId, { ...draft, seq: appended.seq } as SessionEvent);
        // #374 (fix r9) — the flush is the locked projection's decision, the
        // same one that chose the wake. Only `running`/`starting` have a
        // channel whose sandbox is the one that will execute the prompt; an
        // `off`/`error`/`stopping` socket belongs to a sandbox the reconciler
        // has already claimed or will tear down, so a prompt sent into it can
        // be lost with that host while its ACK retires the outbox row. Those
        // stay undelivered for the wake's new host hello replay (D4), exactly
        // like the cap refusal.
        if (!needsWake) flushCommand(input.agent.id, outbox);
      }
      if (!needsWake) {
        return {
          ok: true,
          value: {
            seq: appended.seq,
            textBytes,
            agentStatus: projected,
            ...(projected === 'starting' ? { wakeTimeoutMs } : {}),
          },
        };
      }
      if (refusal !== undefined) {
        // The message is kept and its prompt is queued (delivered_at NULL is
        // the durable "undelivered" mark); the wake is not written.
        return {
          ok: false,
          status: 409,
          body: refusal,
          committed: { seq: appended.seq, textBytes },
        };
      }
      // #375 (security review) — the start route's #180 self-heal runs
      // before the intent too: a row cut from the create path would
      // otherwise compose a spec mounting a missing claim and burn the
      // reconcile budget to `error`. After the cap refusal (a refused wake
      // stays zero-volume), fail-closed: a failed heal writes no intent.
      let healFailed = false;
      if (healAgentPvc !== undefined) {
        try {
          healFailed = !(await healAgentPvc(input.agent)).ok;
        } catch (err) {
          healFailed = true;
          log.warn(
            { agentId: input.agent.id, code: (err as NodeJS.ErrnoException).code ?? null },
            'session message: PVC heal failed',
          );
        }
      }
      let woke = false;
      let wakeStatus: AgentStatus | undefined;
      let stopClaimed = false;
      if (!healFailed) {
        try {
          const intent = await wakeAgent(input.agent, { type: 'user', sub: input.author.sub });
          if (intent === undefined) {
            // The row vanished between the append and the intent; its cascade
            // removed the session content too. No committed ref, no audit.
            return failure(404, AGENT_NOT_FOUND);
          }
          // The locked transaction's outcome, not "a wake was attempted": the
          // burst guard's no-op wrote nothing, so it carries no marker.
          woke = intent.wrote;
          wakeStatus = intent.status;
          // #374 (fix r10) / #462 — a stop TOKEN (or an observed stopping
          // phase) means a claimed stop may already be dispatching: the old
          // host is retiring and the prompt must wait for the replacement's
          // hello (or the claim's own aborted-stop drain). A tokenless lease
          // is any other claim; draining is this accept's job (an explicit
          // Start has no drain of its own).
          stopClaimed = intent.stopClaimed;
        } catch (err) {
          // D5: the message is durable and queued; the UI's wait surfaces a
          // retry. Codes only (invariant 3).
          log.warn(
            { agentId: input.agent.id, code: (err as NodeJS.ErrnoException).code ?? null },
            'session message: wake intent write failed',
          );
        }
      }
      // #374 (fix r10) — the wake superseded an UNCLAIMED stop, so the same
      // still-running sandbox keeps its socket and no hello follows to
      // replay the prompt this accept left queued (r9). Run the channel's
      // ordered outbox walk now, the same one a hello runs. A wake that
      // leaves `starting`/`stopping` (the sandbox is being created, replaced
      // or retired) leaves the row to the new host's hello.
      if (wakeStatus === 'running' && !stopClaimed) {
        requestDrain(input.agent.id);
      }
      return {
        ok: true,
        value: {
          seq: appended.seq,
          textBytes,
          agentStatus: 'starting',
          wakeTimeoutMs,
          // The audit line records the lifecycle fact: this message woke the
          // agent. A failed write (above) leaves it absent — nothing committed.
          ...(woke ? { woke: true } : {}),
        },
      };
    },

    async cancel(input) {
      const found = await loadSession(input.agent.id, input.sessionId);
      if (found === undefined) {
        return failure(404, SESSION_NOT_FOUND);
      }
      const { row: session, sessionId } = found;
      if (session.state !== 'active') {
        return failure(409, SESSION_ENDED);
      }
      // A queued cancel would fire against a later host lifetime, so the
      // agent must be running now. #375 — the durable projection decides (a
      // projection read failure is the route handler's 500, not a 502).
      const projected = await projectionOf(input.agent.id);
      if (projected === undefined) {
        return failure(404, AGENT_NOT_FOUND);
      }
      if (projected !== 'running') {
        return failure(409, AGENT_NOT_RUNNING);
      }
      const outbox = {
        id: randomUUID(),
        agentId: input.agent.id,
        sessionId,
        kind: 'cancel',
        payload: { kind: 'cancel', sessionId },
        createdBy: input.createdBy,
      } satisfies EnqueueOutboxInput;
      // #362 — the state above is the fast path only: an expiry tick or the
      // owner's DELETE can commit while the status read is in flight. The
      // guarded write re-checks `state`/`content_deleted_at` under the
      // session row lock and inserts in the same transaction, so the cancel
      // can neither recreate a queued command after expiry nor 500 on the
      // outbox FK after a delete: it answers the family's 409/404 and writes
      // nothing.
      const queued = await stores.enqueueOutboxForActiveSession(outbox);
      if (!queued.ok) {
        return queued.reason === 'not_found'
          ? failure(404, SESSION_NOT_FOUND)
          : failure(409, SESSION_ENDED);
      }
      flushCommand(input.agent.id, queued.row);
      return { ok: true, value: { sessionId } };
    },

    async delete(input) {
      // A malformed id is normalized to the family's one 404 before SQL
      // (PostgreSQL would cast-fail); the row write is agent-scoped, so even
      // a race with an ownership change cannot cross agents. The canonical
      // spelling is what the caller must then revoke and audit. Deliberately
      // unconditional: the owner may delete any of the agent's sessions at
      // any time, including one whose content retention already deleted.
      const sessionId = canonicalSessionId(input.sessionId);
      if (sessionId === undefined) {
        return failure(404, SESSION_NOT_FOUND);
      }
      const removed = await stores.remove(input.agentId, sessionId);
      if (!removed) {
        return failure(404, SESSION_NOT_FOUND);
      }
      return { ok: true, value: { sessionId } };
    },

    async tryDeliverFirstTask(agentId) {
      if (
        deps.firstTasks === undefined ||
        deps.isSetupReady === undefined ||
        deps.firstTaskAgent === undefined
      ) {
        return;
      }
      try {
        const agent = await deps.firstTaskAgent(agentId);
        if (agent === undefined) {
          return;
        }
        // The helper itself requires a connected, executable channel before
        // writing, so a `starting` sandbox with no host writes nothing.
        const delivered = await deliverGatedFirstTask(
          {
            firstTasks: deps.firstTasks,
            channels,
            isSetupReady: deps.isSetupReady,
            publish: (event) => bus.publish(event.sessionId, event),
            log,
          },
          agent,
        );
        // #369 r7 — the committed commands go out now on the live channel
        // (the welcome's own flush cannot run again without a reconnect).
        // #462 — through the channel's ordered walk, never a direct send:
        // the walk is serialized with a stop-intent write (the drain guard),
        // so a Start that lands while an idle stop is dispatching cannot
        // hand the first task's prompt to the retiring host. The rows stay
        // undelivered until the host's `command_ack`, exactly like every
        // other command; a second trigger has no delivery to dispatch.
        if (delivered !== undefined && delivered.commands.length > 0) {
          channels.requestDrain(agentId);
        }
      } catch (err) {
        log.warn(
          { agentId, code: (err as NodeJS.ErrnoException).code ?? null },
          'first task readiness delivery failed',
        );
      }
    },
  };
}
