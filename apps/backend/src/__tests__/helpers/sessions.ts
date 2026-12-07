// In-memory session stores (#355 test double). Mirrors the SQL semantics the
// session API relies on: create/append write their outbox row in the same
// "transaction", `appendEvent` returns the stored seq for a duplicate
// `hostEventId` without inserting a second outbox row, seqs are per-session
// and gap-free, and `markDelivered` flips at most once. The channel stores
// (`sessionStore`/`eventStore`/`outboxStore`) double as #353's store slice so
// one fixture can serve both surfaces.
//
// Invariant 9 still applies to the tests: nothing here prints an event.
import { randomUUID } from 'node:crypto';

import type {
  AgentStatus,
  SessionCommand,
  SessionEvent,
  SessionEventDraft,
} from '@agents-jukebox/shared';

import { AgentNotFoundError } from '../../db/stores/agent-store.js';
import {
  type AppendSessionEventResult,
  type AppendSessionOptions,
  type SessionAppendEffects,
  SessionContentDeletedError,
  SessionEndedError,
  SessionNotFoundError,
} from '../../db/stores/session-event-store.js';
import type { EnqueueOutboxInput, OutboxRow } from '../../db/stores/session-outbox-store.js';
import {
  type DecidePermissionInput,
  type DecidePermissionOutcome,
  type ExpiredPermission,
  type InsertPermissionRequestInput,
  PERMISSION_SWEEPER_PRINCIPAL,
  type PermissionRequestRow,
} from '../../db/stores/session-permission-store.js';
import type { SessionRow } from '../../db/stores/session-store.js';
import type {
  ChannelKeyStore,
  DeliveredFirstTask,
  FirstTaskStore,
  SessionApiStores,
  SessionEventStore,
  SessionOutboxStore,
  SessionPermissionStore,
  SessionStore,
  SkillInstallStore,
} from '../../sessions/index.js';
import { deferred } from './deferred.js';

/** #356 — the permission state-row double. `decide` performs the
 *  read-check-claim synchronously before its first await, so it cannot
 *  double-decide; `expireDue` mirrors the SQL predicate (past `expires_at`
 *  or the session ended). */
export interface MemoryPermissionStore extends SessionPermissionStore {
  rows: Map<string, PermissionRequestRow>;
  /** Test-only seed: the row with its `requestedAt`/`expiresAt` from the
   *  fixture clock, without an event. */
  insert(input: InsertPermissionRequestInput): PermissionRequestRow;
}

export interface MemorySessions {
  keyStore: ChannelKeyStore;
  sessionStore: SessionStore;
  eventStore: SessionEventStore;
  outboxStore: SessionOutboxStore;
  skillInstalls: SkillInstallStore;
  /** #369 — a functional in-memory delivery: the task becomes a session with
   *  one user message and the two commands, once. */
  firstTasks: FirstTaskStore;
  api: SessionApiStores;
  permissions: MemoryPermissionStore;
  rows: Map<string, SessionRow>;
  eventsBySession: Map<string, SessionEvent[]>;
  outbox: OutboxRow[];
  /** Flips `delivered_at` at most once; true only for the flipping call. */
  markDelivered(agentId: string, id: string): boolean;
  /** The agent's pending commands, grouped by session (acceptance order is
   *  per session; the SQL store's `ORDER BY accept_seq`, #375). */
  listUndelivered(agentId: string): OutboxRow[];
  /** The next `appendEvent` waits for this before it writes (race tests). */
  deferNextAppend(wait: Promise<void>): void;
  /** Resolves when a deferred `appendEvent` reaches its gate. */
  appendStarted: Promise<void>;
  /** The next guarded outbox write waits for this before its state re-check
   *  (the cancel-vs-expiry/delete race tests). */
  deferNextOutbox(wait: Promise<void>): void;
  /** Resolves when a deferred guarded outbox write reaches its gate. */
  outboxStarted: Promise<void>;
  /** The next `listEvents` waits for this before it returns (race tests). */
  deferNextListEvents(wait: Promise<void>): void;
  /** Resolves when the first backlog read begins. */
  listEventsStarted: Promise<void>;
}

export function createMemorySessions(opts?: {
  now?: () => number;
  /** #374 (fix r8) — the locked projection an `agentLock` append reports, the
   *  way the SQL store reads it under the agents row lock. Defaults to
   *  `running` (the common pre-#374 message fixture); a suite that exercises
   *  the wake branch binds its runtime's `projectionOf`. `undefined` is the
   *  vanished agent row: the double throws `AgentNotFoundError` before it
   *  writes anything, as the SQL transaction rolls back. */
  agentStatusOf?: (agentId: string) => AgentStatus | undefined | Promise<AgentStatus | undefined>;
}): MemorySessions {
  const now = opts?.now ?? (() => Date.now());
  const agentStatusOf = opts?.agentStatusOf ?? (() => 'running' as const);
  const rows = new Map<string, SessionRow>();
  const eventsBySession = new Map<string, SessionEvent[]>();
  const outbox: OutboxRow[] = [];
  const permissionRows = new Map<string, PermissionRequestRow>();
  let appendGate: Promise<void> | undefined;
  let listGate: Promise<void> | undefined;
  let outboxGate: Promise<void> | undefined;
  const started = deferred<void>();
  let startedResolved = false;
  const appendStarted = deferred<void>();
  let appendStartedResolved = false;
  const outboxStarted = deferred<void>();
  let outboxStartedResolved = false;

  // The SQL store bumps the session's acceptance counter at acceptance and
  // numbers the row `GREATEST(counter + 1, <the event's seq>)`; the double
  // mirrors that per session (#375).
  const outboxSeqBySession = new Map<string, number>();

  /** The double's acceptance write: assign the per-session number (the
   *  accepting event's `seq` when the command rode one, else the counter's
   *  next) and build the row. The command id is validated first so a
   *  duplicate throws before any memory write. */
  function newOutboxId(input: EnqueueOutboxInput): string {
    const id = input.id ?? randomUUID();
    if (outbox.some((row) => row.id === id)) {
      throw new Error(`duplicate outbox id: ${id}`);
    }
    return id;
  }

  function buildOutbox(input: EnqueueOutboxInput, id: string, eventSeq: number): OutboxRow {
    const acceptSeq = Math.max((outboxSeqBySession.get(input.sessionId) ?? 0) + 1, eventSeq);
    outboxSeqBySession.set(input.sessionId, acceptSeq);
    return {
      id,
      agentId: input.agentId,
      sessionId: input.sessionId,
      kind: input.kind,
      payload: input.payload,
      createdBy: input.createdBy,
      acceptSeq,
      createdAt: new Date(now()).toISOString(),
      deliveredAt: null,
    };
  }

  function insertRow(input: {
    id: string;
    agentId: string;
    title?: string;
    createdBy: string;
  }): SessionRow {
    if (rows.has(input.id)) {
      throw new Error(`duplicate session id: ${input.id}`);
    }
    const row: SessionRow = {
      id: input.id,
      agentId: input.agentId,
      harnessSessionId: null,
      title: input.title ?? '',
      state: 'active',
      nextSeq: 1,
      lastSeq: 0,
      createdBy: input.createdBy,
      createdAt: new Date(now()).toISOString(),
      lastEventAt: null,
      contentDeletedAt: null,
    };
    rows.set(row.id, row);
    eventsBySession.set(row.id, []);
    return row;
  }

  async function append(
    draft: SessionEventDraft,
    outboxInput?: EnqueueOutboxInput,
    effects?: SessionAppendEffects,
    options?: AppendSessionOptions,
  ): Promise<AppendSessionEventResult> {
    const row = rows.get(draft.sessionId);
    if (row === undefined) {
      throw new Error('session not found');
    }
    // #374 (fix r8) — the accept's locked projection, read before the append
    // as the SQL transaction does. The double holds no row lock; the suite's
    // hook is the single source, and a vanished agent row is the production
    // rollback (nothing written).
    let acceptedAgent: AppendSessionEventResult['acceptedAgent'];
    if (options?.agentLock !== undefined) {
      const status = await agentStatusOf(options.agentLock.agentId);
      if (status === undefined) {
        throw new AgentNotFoundError();
      }
      acceptedAgent = { status };
    }
    const withAgent = (result: AppendSessionEventResult): AppendSessionEventResult =>
      acceptedAgent === undefined ? result : { ...result, acceptedAgent };
    const existing = (eventsBySession.get(draft.sessionId) ?? []).find(
      (event) => event.hostEventId === draft.hostEventId,
    );
    if (existing !== undefined) {
      return withAgent({ seq: existing.seq, duplicate: true });
    }
    // Validate the command id first: a duplicate throws before any write, so
    // the memory "transaction" leaves neither row behind.
    const outboxId = outboxInput === undefined ? undefined : newOutboxId(outboxInput);
    const gate = appendGate;
    appendGate = undefined;
    if (gate !== undefined) {
      if (!appendStartedResolved) {
        appendStartedResolved = true;
        appendStarted.resolve();
      }
      await gate;
    }
    // #362 — the SQL bump re-checks the session under its row lock. A row
    // deleted while this append was parked (the owner-delete race) is the
    // absent arm of the production decision ladder.
    const current = rows.get(draft.sessionId);
    if (current === undefined) {
      throw new SessionNotFoundError(draft.sessionId);
    }
    if (options?.requireActive === true && current.state !== 'active') {
      throw new SessionEndedError(draft.sessionId);
    }
    // #362 — the production wrappers default the content guard on: a late
    // host event may not repopulate a content-deleted session.
    if (current.contentDeletedAt !== null && options?.requireContent !== false) {
      throw new SessionContentDeletedError(draft.sessionId);
    }
    const seq = current.nextSeq;
    const event = { ...draft, seq } as SessionEvent;
    (eventsBySession.get(draft.sessionId) ?? []).push(event);
    current.nextSeq = seq + 1;
    current.lastSeq = seq;
    current.lastEventAt = new Date(now()).toISOString();
    if (outboxInput !== undefined && outboxId !== undefined) {
      outbox.push(buildOutbox(outboxInput, outboxId, seq));
    }
    // #362 — the title rides the same atomic append; a session that already
    // has one is never overwritten (the SQL `WHERE title = ''`).
    if (effects?.sessionTitle !== undefined && current.title === '') {
      current.title = effects.sessionTitle;
    }
    return withAgent({ seq, duplicate: false });
  }

  async function listEvents(
    sessionId: string,
    afterSeq?: number,
    limit?: number,
  ): Promise<SessionEvent[]> {
    if (!startedResolved) {
      startedResolved = true;
      started.resolve();
    }
    const gate = listGate;
    listGate = undefined;
    if (gate !== undefined) await gate;
    const filtered = (eventsBySession.get(sessionId) ?? []).filter(
      (event) => event.seq > (afterSeq ?? 0),
    );
    return limit === undefined ? filtered : filtered.slice(0, limit);
  }

  function markDelivered(agentId: string, id: string): boolean {
    const row = outbox.find((candidate) => candidate.id === id && candidate.agentId === agentId);
    if (row === undefined || row.deliveredAt !== null) return false;
    row.deliveredAt = new Date(now()).toISOString();
    return true;
  }

  function permissionKey(sessionId: string, requestId: string): string {
    return `${sessionId}:${requestId}`;
  }

  function insertPermissionRow(input: InsertPermissionRequestInput): PermissionRequestRow {
    const key = permissionKey(input.sessionId, input.requestId);
    const existing = permissionRows.get(key);
    if (existing !== undefined) return existing;
    const row: PermissionRequestRow = {
      sessionId: input.sessionId,
      requestId: input.requestId,
      agentId: input.agentId,
      state: 'requested',
      options: [...input.options],
      option: null,
      decidedBy: null,
      requestedAt: new Date(now()).toISOString(),
      expiresAt: new Date(now() + input.timeoutS * 1_000).toISOString(),
      decidedAt: null,
    };
    permissionRows.set(key, row);
    return row;
  }

  const permissions: MemoryPermissionStore = {
    rows: permissionRows,
    insert(input) {
      return insertPermissionRow(input);
    },
    async decide(input: DecidePermissionInput): Promise<DecidePermissionOutcome> {
      const row = permissionRows.get(permissionKey(input.sessionId, input.requestId));
      if (row === undefined) return { outcome: 'not_found' };
      if (row.state !== 'requested') return { outcome: 'already_decided' };
      if (!row.options.includes(input.option)) return { outcome: 'invalid_option' };
      // Claim synchronously (no await between the check and this write), so
      // two concurrent decisions cannot both win.
      row.state = 'decided';
      row.option = input.option;
      row.decidedBy = input.decidedBy;
      row.decidedAt = new Date(now()).toISOString();
      const appended = await append(input.event, input.outbox);
      return { outcome: 'decided', seq: appended.seq };
    },
    async expireDue(limit: number): Promise<ExpiredPermission[]> {
      const due = [...permissionRows.values()]
        .filter(
          (row) =>
            row.state === 'requested' &&
            (Date.parse(row.expiresAt) <= now() || rows.get(row.sessionId)?.state === 'ended'),
        )
        .sort((a, b) => (a.expiresAt < b.expiresAt ? -1 : a.expiresAt > b.expiresAt ? 1 : 0))
        .slice(0, limit);
      const expired: ExpiredPermission[] = [];
      for (const row of due) {
        row.state = 'expired';
        row.decidedAt = new Date(now()).toISOString();
        const draft: SessionEventDraft = {
          sessionId: row.sessionId,
          hostEventId: `console:${randomUUID()}`,
          type: 'permission',
          at: new Date(now()).toISOString(),
          payload: { requestId: row.requestId, state: 'expired' },
        };
        const commandId = randomUUID();
        const payload: SessionCommand = {
          kind: 'permission_decision',
          sessionId: row.sessionId,
          requestId: row.requestId,
          decision: 'deny',
        };
        const appended = await append(draft, {
          id: commandId,
          agentId: row.agentId,
          sessionId: row.sessionId,
          kind: 'permission_decision',
          payload,
          createdBy: PERMISSION_SWEEPER_PRINCIPAL,
        });
        expired.push({
          agentId: row.agentId,
          sessionId: row.sessionId,
          requestId: row.requestId,
          event: { ...draft, seq: appended.seq } as SessionEvent,
          command: { id: commandId, payload },
        });
      }
      return expired;
    },
  };

  const keyStore: ChannelKeyStore = {
    async get() {
      return undefined;
    },
    async upsert() {
      throw new Error('channel key upsert is not part of the session API tests');
    },
  };

  const sessionStore: SessionStore = {
    async listForAgent(agentId, limit) {
      return [...rows.values()].filter((row) => row.agentId === agentId).slice(0, limit);
    },
    async getForAgent(agentId, sessionId) {
      const row = rows.get(sessionId);
      return row?.agentId === agentId ? row : undefined;
    },
    async bindHarnessSession(sessionId, harnessSessionId) {
      const row = rows.get(sessionId);
      if (row !== undefined && row.harnessSessionId === null) {
        row.harnessSessionId = harnessSessionId;
      }
      return row;
    },
    async replaceHarnessSession(sessionId, harnessSessionId) {
      const row = rows.get(sessionId);
      if (row !== undefined) {
        row.harnessSessionId = harnessSessionId;
      }
      return row;
    },
    async end(sessionId) {
      const row = rows.get(sessionId);
      if (row !== undefined) row.state = 'ended';
      return row;
    },
  };

  const eventStore: SessionEventStore = {
    async append(draft) {
      return append(draft);
    },
    async appendPermissionRequested(draft, input) {
      const appended = await append(draft);
      if (!appended.duplicate) {
        insertPermissionRow(input);
      }
      return appended;
    },
  };

  // The SQL read is `ORDER BY accept_seq` within a session, keyset-paged
  // (#375). Tests may rewrite `createdAt` on a row to model a transaction
  // that began early but accepted late; delivery order must follow the
  // per-session `acceptSeq`.
  const pendingFor = (agentId: string, sessionId: string, after?: number): OutboxRow[] =>
    outbox
      .filter(
        (row) =>
          row.agentId === agentId &&
          row.sessionId === sessionId &&
          row.deliveredAt === null &&
          (after === undefined || row.acceptSeq > after),
      )
      .sort((a, b) => a.acceptSeq - b.acceptSeq);

  const outboxStore: SessionOutboxStore = {
    async listPendingSessions(agentId) {
      const sessions = new Set(
        outbox
          .filter((row) => row.agentId === agentId && row.deliveredAt === null)
          .map((row) => row.sessionId),
      );
      return [...sessions].sort();
    },
    async listUndelivered(agentId, sessionId, limit, after) {
      return pendingFor(agentId, sessionId, after).slice(0, limit);
    },
    async markDelivered(agentId, id) {
      return markDelivered(agentId, id);
    },
  };

  const api: SessionApiStores = {
    async create(input, outboxInput) {
      const outboxId = newOutboxId(outboxInput);
      const row = insertRow(input);
      outbox.push(buildOutbox(outboxInput, outboxId, 0));
      return row;
    },
    async get(agentId, sessionId) {
      const row = rows.get(sessionId);
      return row?.agentId === agentId ? row : undefined;
    },
    async list(agentId, limit) {
      return [...rows.values()]
        .filter((row) => row.agentId === agentId)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
        .slice(0, limit);
    },
    async appendEvent(draft, outboxInput, effects, options) {
      return append(draft, outboxInput, effects, options);
    },
    async listEvents(sessionId, afterSeq, limit) {
      return listEvents(sessionId, afterSeq, limit);
    },
    async enqueueOutboxForActiveSession(input) {
      const gate = outboxGate;
      outboxGate = undefined;
      if (gate !== undefined) {
        if (!outboxStartedResolved) {
          outboxStartedResolved = true;
          outboxStarted.resolve();
        }
        await gate;
      }
      // The SQL transaction's `FOR UPDATE` re-read: the row the route's
      // pre-check saw may have ended (retention) or been removed (owner
      // DELETE) while the write was parked.
      const row = rows.get(input.sessionId);
      if (row === undefined || row.agentId !== input.agentId) {
        return { ok: false, reason: 'not_found' as const };
      }
      if (row.state !== 'active' || row.contentDeletedAt !== null) {
        return { ok: false, reason: 'ended' as const };
      }
      const outboxId = newOutboxId(input);
      const outboxRow = buildOutbox(input, outboxId, 0);
      outbox.push(outboxRow);
      return { ok: true as const, row: outboxRow };
    },
    async remove(agentId, sessionId) {
      const row = rows.get(sessionId);
      if (row === undefined || row.agentId !== agentId) return false;
      rows.delete(sessionId);
      eventsBySession.delete(sessionId);
      for (let index = outbox.length - 1; index >= 0; index -= 1) {
        if (outbox[index]?.sessionId === sessionId) outbox.splice(index, 1);
      }
      for (const key of [...permissionRows.keys()]) {
        if (key.startsWith(`${sessionId}:`)) permissionRows.delete(key);
      }
      return true;
    },
  };

  const skillInstalls = {
    async listConfirmed() {
      return new Map<string, string>();
    },
    async record() {},
  };

  const firstTaskRows = new Map<string, { text: string; createdBy: string }>();
  const firstTasks: FirstTaskStore = {
    async record(agentId, text, createdBy) {
      if (!firstTaskRows.has(agentId)) firstTaskRows.set(agentId, { text, createdBy });
    },
    async deliver(agentId, input) {
      const task = firstTaskRows.get(agentId);
      if (task === undefined) return undefined;
      // The delivered marker: the next confirmation writes nothing.
      firstTaskRows.delete(agentId);
      const sessionId = randomUUID();
      const at = new Date(now()).toISOString();
      const draft: SessionEventDraft = {
        sessionId,
        hostEventId: `console:${randomUUID()}`,
        type: 'message',
        at,
        payload: {
          role: 'user',
          text: task.text,
          final: true,
          author: { sub: task.createdBy, name: task.createdBy },
        },
      };
      insertRow({ id: sessionId, agentId, title: input.title, createdBy: task.createdBy });
      const appended = await append(draft);
      const sessionNew = buildOutbox(
        {
          agentId,
          sessionId,
          kind: 'session_new',
          payload: { kind: 'session_new', sessionId },
          createdBy: task.createdBy,
        },
        randomUUID(),
        0,
      );
      const prompt = buildOutbox(
        {
          agentId,
          sessionId,
          kind: 'prompt',
          payload: { kind: 'prompt', sessionId, text: task.text },
          createdBy: task.createdBy,
        },
        randomUUID(),
        0,
      );
      outbox.push(sessionNew, prompt);
      const delivered: DeliveredFirstTask = {
        event: { ...draft, seq: appended.seq } as SessionEvent,
        commands: [
          { id: sessionNew.id, payload: sessionNew.payload },
          { id: prompt.id, payload: prompt.payload },
        ],
      };
      return delivered;
    },
  };

  return {
    keyStore,
    sessionStore,
    eventStore,
    outboxStore,
    skillInstalls,
    firstTasks,
    api,
    permissions,
    rows,
    eventsBySession,
    outbox,
    markDelivered,
    listUndelivered(agentId) {
      return outbox
        .filter((row) => row.agentId === agentId && row.deliveredAt === null)
        .sort((a, b) =>
          a.sessionId === b.sessionId
            ? a.acceptSeq - b.acceptSeq
            : a.sessionId < b.sessionId
              ? -1
              : 1,
        );
    },
    deferNextAppend(wait) {
      appendGate = wait;
    },
    appendStarted: appendStarted.promise,
    deferNextOutbox(wait) {
      outboxGate = wait;
    },
    outboxStarted: outboxStarted.promise,
    deferNextListEvents(wait) {
      listGate = wait;
    },
    listEventsStarted: started.promise,
  };
}

/** #353's four store slots with no-op/empty behaviour: for fixtures that
 *  exercise the API/stream only and never open a channel. */
export function channelStubs(): {
  keyStore: ChannelKeyStore;
  sessionStore: SessionStore;
  eventStore: SessionEventStore;
  outboxStore: SessionOutboxStore;
  skillInstalls: SkillInstallStore;
  firstTasks: FirstTaskStore;
} {
  return {
    keyStore: {
      async get() {
        return undefined;
      },
      async upsert() {
        throw new Error('channel key upsert is not part of the session API tests');
      },
    },
    sessionStore: {
      async listForAgent() {
        return [];
      },
      async getForAgent() {
        return undefined;
      },
      async bindHarnessSession() {
        return undefined;
      },
      async replaceHarnessSession() {
        return undefined;
      },
      async end() {
        return undefined;
      },
    },
    eventStore: {
      async append() {
        throw new Error('channel event append is not part of the session API tests');
      },
      async appendPermissionRequested() {
        throw new Error('channel permission append is not part of the session API tests');
      },
    },
    outboxStore: {
      async listPendingSessions() {
        return [];
      },
      async listUndelivered() {
        return [];
      },
      async markDelivered() {
        return false;
      },
    },
    skillInstalls: {
      async listConfirmed() {
        return new Map<string, string>();
      },
      async record() {},
    },
    firstTasks: {
      async record() {},
      async deliver() {
        return undefined;
      },
    },
  };
}

/** #356 — the permission store slot for fixtures that read/stream only and
 *  never decide or sweep. */
export function permissionsStub(): SessionPermissionStore {
  return {
    async decide() {
      throw new Error('permission decide is not part of the session API tests');
    },
    async expireDue() {
      throw new Error('permission sweep is not part of the session API tests');
    },
  };
}
