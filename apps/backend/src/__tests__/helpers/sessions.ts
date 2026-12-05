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

import type { SessionEvent, SessionEventDraft } from '@agents-jukebox/shared';

import type { AppendSessionEventResult } from '../../db/stores/session-event-store.js';
import type { EnqueueOutboxInput, OutboxRow } from '../../db/stores/session-outbox-store.js';
import type { SessionRow } from '../../db/stores/session-store.js';
import type {
  ChannelKeyStore,
  SessionApiStores,
  SessionEventStore,
  SessionOutboxStore,
  SessionStore,
} from '../../sessions/index.js';
import { deferred } from './deferred.js';

export interface MemorySessions {
  keyStore: ChannelKeyStore;
  sessionStore: SessionStore;
  eventStore: SessionEventStore;
  outboxStore: SessionOutboxStore;
  api: SessionApiStores;
  rows: Map<string, SessionRow>;
  eventsBySession: Map<string, SessionEvent[]>;
  outbox: OutboxRow[];
  /** Flips `delivered_at` at most once; true only for the flipping call. */
  markDelivered(agentId: string, id: string): boolean;
  listUndelivered(agentId: string): OutboxRow[];
  /** The next `appendEvent` waits for this before it writes (race tests). */
  deferNextAppend(wait: Promise<void>): void;
  /** The next `listEvents` waits for this before it returns (race tests). */
  deferNextListEvents(wait: Promise<void>): void;
  /** Resolves when the first backlog read begins. */
  listEventsStarted: Promise<void>;
}

export function createMemorySessions(opts?: { now?: () => number }): MemorySessions {
  const now = opts?.now ?? (() => Date.now());
  const rows = new Map<string, SessionRow>();
  const eventsBySession = new Map<string, SessionEvent[]>();
  const outbox: OutboxRow[] = [];
  let appendGate: Promise<void> | undefined;
  let listGate: Promise<void> | undefined;
  const started = deferred<void>();
  let startedResolved = false;

  function buildOutbox(input: EnqueueOutboxInput): OutboxRow {
    const id = input.id ?? randomUUID();
    if (outbox.some((row) => row.id === id)) {
      throw new Error(`duplicate outbox id: ${id}`);
    }
    return {
      id,
      agentId: input.agentId,
      sessionId: input.sessionId,
      kind: input.kind,
      payload: input.payload,
      createdBy: input.createdBy,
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
  ): Promise<AppendSessionEventResult> {
    const row = rows.get(draft.sessionId);
    if (row === undefined) {
      throw new Error('session not found');
    }
    const existing = (eventsBySession.get(draft.sessionId) ?? []).find(
      (event) => event.hostEventId === draft.hostEventId,
    );
    if (existing !== undefined) {
      return { seq: existing.seq, duplicate: true };
    }
    // Build the outbox row first: a duplicate id throws before any write,
    // so the memory "transaction" leaves neither row behind.
    const outboxRow = outboxInput === undefined ? undefined : buildOutbox(outboxInput);
    const gate = appendGate;
    appendGate = undefined;
    if (gate !== undefined) await gate;
    const seq = row.nextSeq;
    const event = { ...draft, seq } as SessionEvent;
    (eventsBySession.get(draft.sessionId) ?? []).push(event);
    row.nextSeq = seq + 1;
    row.lastSeq = seq;
    row.lastEventAt = new Date(now()).toISOString();
    if (outboxRow !== undefined) outbox.push(outboxRow);
    return { seq, duplicate: false };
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
  };

  const outboxStore: SessionOutboxStore = {
    async listUndelivered(agentId, limit) {
      return outbox
        .filter((row) => row.agentId === agentId && row.deliveredAt === null)
        .slice(0, limit);
    },
    async markDelivered(agentId, id) {
      return markDelivered(agentId, id);
    },
  };

  const api: SessionApiStores = {
    async create(input, outboxInput) {
      const outboxRow = buildOutbox(outboxInput);
      const row = insertRow(input);
      outbox.push(outboxRow);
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
    async appendEvent(draft, outboxInput) {
      return append(draft, outboxInput);
    },
    async listEvents(sessionId, afterSeq, limit) {
      return listEvents(sessionId, afterSeq, limit);
    },
    async enqueueOutbox(input) {
      const row = buildOutbox(input);
      outbox.push(row);
      return row;
    },
  };

  return {
    keyStore,
    sessionStore,
    eventStore,
    outboxStore,
    api,
    rows,
    eventsBySession,
    outbox,
    markDelivered,
    listUndelivered(agentId) {
      return outbox.filter((row) => row.agentId === agentId && row.deliveredAt === null);
    },
    deferNextAppend(wait) {
      appendGate = wait;
    },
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
      async end() {
        return undefined;
      },
    },
    eventStore: {
      async append() {
        throw new Error('channel event append is not part of the session API tests');
      },
    },
    outboxStore: {
      async listUndelivered() {
        return [];
      },
      async markDelivered() {
        return false;
      },
    },
  };
}
