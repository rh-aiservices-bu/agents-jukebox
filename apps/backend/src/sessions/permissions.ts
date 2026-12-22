// The console's approval gate (#356, M23; ADR-016, D-F). Manual approval
// only (overall-plan decision 10): the three Jukebox options, one decision
// per ask, first decision wins. `allow_always` is never offered or selected
// (S19: it is process memory, not a platform grant). `allow_session` is
// HOST-OWNED process memory keyed by harness session + tool kind — it
// re-asks after the host restarts and is never surfaced as "always allow".
//
// Invariant 9: this module carries ids, option names, seqs, counts and the
// decider's display name only.
// The request's description (what the harness asked to do) stays in the
// `requested` event payload — the decision route and the sweeper never read
// it, and no log line or audit field here may carry it.
import { randomUUID } from 'node:crypto';

import {
  PERMISSION_OPTIONS,
  type PermissionOption,
  type SessionCommand,
  type SessionEvent,
  type SessionEventDraft,
} from '@agents-jukebox/shared';
import type { FastifyBaseLogger } from 'fastify';

import { type AgentErrorBody, agentError } from '../agents/access.js';
import type { AuditValue } from '../audit.js';
import {
  type DecidePermissionInput,
  type DecidePermissionOutcome,
  type ExpiredPermission,
  type InsertPermissionRequestInput,
  PERMISSION_SWEEP_BATCH,
} from '../db/stores/session-permission-store.js';
import type { SessionBus } from './bus.js';
import type { ChannelRegistry } from './registry.js';
import { canonicalSessionId, type SessionResult } from './service.js';

// The decision body/path errors. One body per meaning, so an unknown option,
// a malformed body and an option the harness never offered all read the same.
export const INVALID_DECISION: AgentErrorBody = agentError(
  'invalid_decision',
  'decision must be one of allow_once, allow_session, deny, and must have been offered for this request',
);
export const PERMISSION_REQUEST_NOT_FOUND: AgentErrorBody = agentError(
  'permission_request_not_found',
  'permission request not found',
);
export const PERMISSION_ALREADY_DECIDED: AgentErrorBody = agentError(
  'permission_already_decided',
  'this permission request has already been decided',
);
/** Host request ids are opaque; the bound keeps a path parameter out of SQL
 *  without a scan (and is defensively large, not user-set). */
export const PERMISSION_REQUEST_ID_MAX_LENGTH = 200;

/** The bound store slice the route/sweeper read (`sessions/index.ts` binds
 *  it over a real pool; the tests use an in-memory double). Declared here —
 *  not in the barrel — so `channel.ts` and `permissions.ts` never import
 *  `sessions/index.ts` (no cycle). */
export interface SessionPermissionStore {
  decide(input: DecidePermissionInput): Promise<DecidePermissionOutcome>;
  expireDue(limit: number): Promise<ExpiredPermission[]>;
}

export interface PermissionDecisionValue {
  seq: number;
  event: SessionEvent;
  command: { id: string; payload: SessionCommand };
}

export interface PermissionDecisionService {
  decide(input: {
    agentId: string;
    sessionId: string;
    requestId: string;
    option: PermissionOption;
    decidedBy: string;
    decidedByName: string;
  }): Promise<SessionResult<PermissionDecisionValue>>;
}

export interface PermissionSweeper {
  start(): void;
  stop(): void;
  /** One tick, exposed for tests and the shutdown drain. Resolves with the
   *  number of requests expired. */
  sweepOnce(): Promise<number>;
}

interface PermissionLog {
  warn(obj: Record<string, unknown>, msg: string): void;
}

export type ChannelSender = Pick<ChannelRegistry, 'has' | 'send' | 'requestDrain'>;

function failure<S extends 400 | 404 | 409>(
  status: S,
  body: AgentErrorBody,
): { ok: false; status: S; body: AgentErrorBody } {
  return { ok: false, status, body };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPermissionOption(value: unknown): value is PermissionOption {
  return typeof value === 'string' && (PERMISSION_OPTIONS as readonly string[]).includes(value);
}

/** `POST …/permissions/:requestId`: the body must be a plain object whose
 *  `decision` is one of the three options; absent/`null`/array/non-object
 *  bodies included in the one `400 invalid_decision`. */
export function parsePermissionDecisionBody(
  body: unknown,
): SessionResult<{ decision: PermissionOption }> {
  if (!isPlainObject(body)) {
    return failure(400, INVALID_DECISION);
  }
  if (!isPermissionOption(body.decision)) {
    return failure(400, INVALID_DECISION);
  }
  return { ok: true, value: { decision: body.decision } };
}

/** The `requested`-row mapping the channel applies before its one append.
 *  Only a `permission` event in state `requested` creates a row; an ask with
 *  no (or a malformed) offered set is stored with `options: []` — it can
 *  only expire to deny (fail-closed), never be granted. */
export function permissionRequestInput(
  draft: SessionEventDraft,
  agentId: string,
  timeoutS: number,
): InsertPermissionRequestInput | undefined {
  if (draft.type !== 'permission' || draft.payload.state !== 'requested') {
    return undefined;
  }
  const options = draft.payload.options ?? [];
  return {
    sessionId: draft.sessionId,
    agentId,
    requestId: draft.payload.requestId,
    options: options.filter(isPermissionOption),
    timeoutS,
  };
}

/** Delivers a committed command when a channel is live (the `service.ts`
 *  shape). A failure is never fatal: the row stays undelivered and #353's
 *  reconnect flush replays it, the host de-duplicating by command id. */
function flushCommand(
  channels: ChannelSender,
  log: PermissionLog,
  agentId: string,
  command: { id: string; payload: SessionCommand },
): void {
  if (!channels.has(agentId)) {
    // #271 — the channel may live on another pod: announce the committed
    // row (the outbox is the source of truth) instead of dropping it.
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

/** The decision service: builds the console-authored `decided` event and the
 *  `permission_decision` command, lets the store commit them with the state
 *  row, then publishes and flushes. Not audited here — the route audits the
 *  committed decision with the acting user's binding. */
export function createPermissionDecision(deps: {
  stores: SessionPermissionStore;
  bus: SessionBus;
  channels: ChannelSender;
  log: PermissionLog;
}): PermissionDecisionService {
  const { stores, bus, channels, log } = deps;
  return {
    async decide(input) {
      // #362 — the route canonicalizes too; the service keeps the store
      // writes, the event and the bus key on the stored spelling whatever
      // caller it gets. A malformed id names no request.
      const sessionId = canonicalSessionId(input.sessionId);
      if (sessionId === undefined) {
        return failure(404, PERMISSION_REQUEST_NOT_FOUND);
      }
      const draft: SessionEventDraft = {
        sessionId,
        hostEventId: `console:${randomUUID()}`,
        type: 'permission',
        at: new Date().toISOString(),
        payload: {
          requestId: input.requestId,
          state: 'decided',
          decision: input.option,
          decidedBy: input.decidedBy,
          decidedByName: input.decidedByName,
        },
      };
      const commandId = randomUUID();
      const payload: SessionCommand = {
        kind: 'permission_decision',
        sessionId,
        requestId: input.requestId,
        decision: input.option,
      };
      const result = await stores.decide({
        sessionId,
        requestId: input.requestId,
        option: input.option,
        decidedBy: input.decidedBy,
        event: draft,
        outbox: {
          id: commandId,
          agentId: input.agentId,
          sessionId,
          kind: 'permission_decision',
          payload,
          createdBy: input.decidedBy,
        },
      });
      switch (result.outcome) {
        case 'not_found':
          return failure(404, PERMISSION_REQUEST_NOT_FOUND);
        case 'already_decided':
          return failure(409, PERMISSION_ALREADY_DECIDED);
        case 'invalid_option':
          return failure(400, INVALID_DECISION);
        case 'decided': {
          const event = { ...draft, seq: result.seq } as SessionEvent;
          // Before the 200 reaches the caller, so a live stream sees the
          // decision first (the #355 message order).
          bus.publish(sessionId, event);
          flushCommand(channels, log, input.agentId, { id: commandId, payload });
          return {
            ok: true,
            value: { seq: result.seq, event, command: { id: commandId, payload } },
          };
        }
      }
    },
  };
}

/** The sweeper's cadence: a quarter of the timeout, clamped to 1–30 s. A
 *  short configured timeout still runs at most every second. */
export function permissionSweepIntervalMs(timeoutS: number): number {
  return Math.min(30_000, Math.max(1_000, Math.floor((timeoutS * 1_000) / 4)));
}

/** The timeout sweep: the console's side of "both sides deny". Each tick
 *  expires due rows (their session ended, or past `expires_at`), publishes
 *  the committed `expired` event, flushes the deny command when a channel is
 *  live and writes one `session.permission` audit line with `option:
 *  'expired'`. A failed tick is logged and the rows stay due for the next. */
export function createPermissionSweeper(deps: {
  stores: SessionPermissionStore;
  bus: SessionBus;
  channels: ChannelSender;
  log: Pick<FastifyBaseLogger, 'warn'> | PermissionLog;
  audit: (fields: Record<string, AuditValue>) => void;
  timeoutS: number;
}): PermissionSweeper {
  const { stores, bus, channels, log, audit, timeoutS } = deps;
  let timer: NodeJS.Timeout | undefined;
  let ticking = false;

  async function sweepOnce(): Promise<number> {
    if (ticking) return 0;
    ticking = true;
    try {
      const expired = await stores.expireDue(PERMISSION_SWEEP_BATCH);
      for (const item of expired) {
        bus.publish(item.sessionId, item.event);
        flushCommand(channels, log, item.agentId, item.command);
        audit({
          agentId: item.agentId,
          sessionId: item.sessionId,
          requestId: item.requestId,
          option: 'expired',
        });
      }
      return expired.length;
    } catch (err) {
      log.warn(
        { code: (err as NodeJS.ErrnoException).code ?? null },
        'session permission sweep failed',
      );
      return 0;
    } finally {
      ticking = false;
    }
  }

  return {
    start() {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        void sweepOnce();
      }, permissionSweepIntervalMs(timeoutS));
      timer.unref();
    },
    stop() {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
    sweepOnce,
  };
}
