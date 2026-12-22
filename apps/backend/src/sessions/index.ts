// Session layer module barrel (#351/#353/#355, M23). Builds the four bound
// channel stores and the session API store slice once (the
// `bindAgentStore` pattern) and exposes the channel registration, the
// in-process bus, the service and the API/stream routes.
import { AGENT_ID_PATTERN, type SessionEventDraft } from '@agents-jukebox/shared';

import type { TransactionalDb } from '../db/connection.js';
import {
  type ChannelKeyRow,
  getChannelKey,
  upsertChannelKey,
} from '../db/stores/channel-key-store.js';
import { deliverFirstTask, recordFirstTask } from '../db/stores/first-task-store.js';
import {
  appendSessionEventWithEffect,
  appendSessionEventWithOutbox,
  listSessionEvents,
} from '../db/stores/session-event-store.js';
import {
  enqueueOutboxForActiveSession,
  listUndeliveredOutbox,
  listUndeliveredOutboxSessions,
  markOutboxDelivered,
} from '../db/stores/session-outbox-store.js';
import type { InsertPermissionRequestInput } from '../db/stores/session-permission-store.js';
import {
  decidePermissionRequest,
  expireDuePermissionRequests,
  insertPermissionRequest,
} from '../db/stores/session-permission-store.js';
import {
  bindHarnessSession,
  createSessionWithOutbox,
  deleteSession,
  deleteSessionContent,
  endSession,
  getSessionForAgent,
  listExpiredSessionIds,
  listSessionsForAgent,
  replaceHarnessSession,
  type SessionRow,
  tryAcquireSessionRetentionLock,
} from '../db/stores/session-store.js';
import {
  listAgentSkillInstalls,
  recordAgentSkillInstall,
} from '../db/stores/skill-install-store.js';
import { insertChannelNotification } from '../db/stores/telegram-channel-store.js';
import type { SessionBus } from './bus.js';
import type {
  FirstTaskStore,
  SessionChannelDeps,
  SessionEventStore,
  SessionOutboxStore,
  SessionStore,
  SkillInstallStore,
} from './channel.js';
import type { ChannelKeyStore } from './channel-credential.js';
import type { SessionPermissionStore } from './permissions.js';
import type { ChannelRegistry } from './registry.js';
import type { RetentionLock, RetentionStores } from './retention.js';
import type { SessionApiStores } from './service.js';

export interface SessionStores {
  keyStore: ChannelKeyStore;
  sessionStore: SessionStore;
  eventStore: SessionEventStore;
  outboxStore: SessionOutboxStore;
  /** #368 — offering skill confirmations (migration 032). */
  skillInstalls: SkillInstallStore;
  /** #369 — the first task written at provisioning and delivered once after
   *  the skill confirmation (migration 033). */
  firstTasks: FirstTaskStore;
}

export function bindSessionStores(
  db: TransactionalDb,
  options?: { sessionEventLimitBytes?: number },
): SessionStores {
  return {
    keyStore: {
      get: (agentId) => getChannelKey(db, agentId),
      upsert: (input) => upsertChannelKey(db, input),
    },
    sessionStore: {
      listForAgent: (agentId, limit) => listSessionsForAgent(db, agentId, limit),
      getForAgent: (agentId, sessionId) => getSessionForAgent(db, agentId, sessionId),
      bindHarnessSession: (sessionId, harnessSessionId) =>
        bindHarnessSession(db, sessionId, harnessSessionId),
      replaceHarnessSession: (sessionId, harnessSessionId) =>
        replaceHarnessSession(db, sessionId, harnessSessionId),
      end: (sessionId) => endSession(db, sessionId),
    },
    // #607 — per-agent caps for the channel path: resolve the agent from
    // the session row inside the same transaction (channel path only; the HTTP
    // message path passes agentId explicitly via SessionApiStores).
    eventStore: (() => {
      const limitBytes = options?.sessionEventLimitBytes ?? 0;
      const capped = limitBytes > 0;
      // Channel path cannot pre-resolve agentId (no caller-provided agentId);
      // instead we pass a lazy resolver that the store's advisory-lock path
      // will use. Until the store supports async limit resolution, enforce it
      // here by wrapping append with a session->agent lookup.
      if (!capped) {
        return {
          append: (draft: SessionEventDraft) =>
            appendSessionEventWithEffect(
              db,
              draft,
              draft.type === 'lifecycle' &&
                typeof draft.payload === 'object' &&
                draft.payload !== null &&
                'state' in draft.payload &&
                (draft.payload as { state: string }).state === 'turn_ended'
                ? (client) =>
                    insertChannelNotification(client, {
                      sessionId: draft.sessionId,
                      kind: 'turn_finished',
                    })
                : undefined,
            ),
          appendPermissionRequested: (
            draft: SessionEventDraft,
            input: InsertPermissionRequestInput,
          ) =>
            appendSessionEventWithEffect(db, draft, async (client) => {
              await insertPermissionRequest(client, input);
              await insertChannelNotification(client, {
                sessionId: input.sessionId,
                kind: 'permission_requested',
                requestId: input.requestId,
              });
            }),
        } satisfies SessionEventStore;
      }
      const resolveAgentLimit = (
        draft: SessionEventDraft,
      ): Promise<{ agentId: string; limitBytes: number } | undefined> =>
        db
          .query<{ agent_id: string }>('SELECT agent_id FROM sessions WHERE id = $1', [
            draft.sessionId,
          ])
          .then((r) => {
            const row = r.rows[0];
            if (row === undefined) return undefined;
            return { agentId: row.agent_id, limitBytes };
          });
      const isTurnEnded = (draft: SessionEventDraft): boolean => {
        if (draft.type !== 'lifecycle') return false;
        const payload = draft.payload;
        if (payload === null || typeof payload !== 'object') return false;
        if (!('state' in payload)) return false;
        const state = (payload as { state: unknown }).state;
        return state === 'turn_ended';
      };
      return {
        append: async (draft) => {
          const enforceLimit = await resolveAgentLimit(draft);
          return appendSessionEventWithEffect(
            db,
            draft,
            isTurnEnded(draft)
              ? (client) =>
                  insertChannelNotification(client, {
                    sessionId: draft.sessionId,
                    kind: 'turn_finished',
                  })
              : undefined,
            enforceLimit === undefined ? undefined : { enforceLimit },
          );
        },
        appendPermissionRequested: async (draft, input) => {
          const enforceLimit = await resolveAgentLimit(draft);
          return appendSessionEventWithEffect(
            db,
            draft,
            async (client) => {
              await insertPermissionRequest(client, input);
              await insertChannelNotification(client, {
                sessionId: input.sessionId,
                kind: 'permission_requested',
                requestId: input.requestId,
              });
            },
            enforceLimit === undefined ? undefined : { enforceLimit },
          );
        },
      } satisfies SessionEventStore;
    })(),
    outboxStore: {
      listPendingSessions: (agentId) => listUndeliveredOutboxSessions(db, agentId),
      listUndelivered: (agentId, sessionId, limit, after) =>
        listUndeliveredOutbox(db, agentId, sessionId, limit, after),
      markDelivered: (agentId, id) => markOutboxDelivered(db, id, agentId),
    },
    skillInstalls: {
      listConfirmed: (agentId, generation) => listAgentSkillInstalls(db, agentId, generation),
      record: (agentId, generation, skillId, revision) =>
        recordAgentSkillInstall(db, { agentId, generation, skillId, revision }),
    },
    firstTasks: {
      record: (agentId, text, createdBy) => recordFirstTask(db, agentId, text, createdBy),
      deliver: (agentId, input) => deliverFirstTask(db, agentId, input),
    },
  };
}

/** #355 — the session API's store slice. The two `…WithOutbox` functions
 *  keep the exactly-once writes atomic (event + prompt command commit in one
 *  transaction; session row + `session_new` likewise). */
export function bindSessionApiStores(
  db: TransactionalDb,
  options?: { sessionEventLimitBytes?: number },
): SessionApiStores {
  const limitBytes = options?.sessionEventLimitBytes ?? 0;
  return {
    create: (input, outbox) => createSessionWithOutbox(db, input, outbox),
    get: (agentId, sessionId) => getSessionForAgent(db, agentId, sessionId),
    list: (agentId, limit) => listSessionsForAgent(db, agentId, limit),
    eventLimitForAgent: limitBytes <= 0 ? undefined : async (agentId) => ({ agentId, limitBytes }),
    appendEvent: (draft, outbox, effects, options) =>
      appendSessionEventWithOutbox(db, draft, outbox, effects, options),
    listEvents: (sessionId, afterSeq, limit) => listSessionEvents(db, sessionId, afterSeq, limit),
    enqueueOutboxForActiveSession: (input) => enqueueOutboxForActiveSession(db, input),
    remove: (agentId, sessionId) => deleteSession(db, agentId, sessionId),
  };
}

/** #462 — the ordered outbox walk's stop gate, bound once. It takes the agents
 *  row `FOR NO KEY UPDATE` (the accept's lock) and re-checks the durable stop
 *  token inside the same transaction; `markStopIntent` takes `FOR UPDATE` on
 *  that row, so a marker can never be written between the token read and a
 *  send. The callback only writes frames (the outbox page is read BEFORE the
 *  lock), so the guard is the sole pool checkout while its transaction is
 *  open — a small pool cannot deadlock on its own walk. Sends are synchronous
 *  buffered writes, not awaited I/O.
 */
export function bindSessionDrainGuard(db: TransactionalDb): SessionChannelDeps['drainGuard'] {
  return async (agentId, run) => {
    if (!AGENT_ID_PATTERN.test(agentId)) {
      return 'absent';
    }
    const client = await db.connect();
    let destroy = false;
    try {
      await client.query('BEGIN');
      try {
        const locked = await client.query('SELECT 1 FROM agents WHERE id = $1 FOR NO KEY UPDATE', [
          agentId,
        ]);
        if ((locked.rowCount ?? 0) === 0) {
          await client.query('ROLLBACK');
          return 'absent';
        }
        const pending = await client.query<{ pending: boolean }>(
          `SELECT (stop_intent IS NOT NULL OR observed_state = 'stopping') AS pending
             FROM agent_runtime WHERE agent_id = $1`,
          [agentId],
        );
        if (pending.rows[0]?.pending === true) {
          await client.query('ROLLBACK');
          return 'stopped';
        }
        await run();
        await client.query('COMMIT');
        return 'ran';
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          destroy = true;
        }
        throw err;
      }
    } finally {
      client.release(destroy ? true : undefined);
    }
  };
}

/** #356 — the permission store slice, bound once (the `bindSessionStores`
 *  pattern) and shared by the decision route and the timeout sweeper. */
export function bindSessionPermissionStore(db: TransactionalDb): SessionPermissionStore {
  return {
    decide: (input) => decidePermissionRequest(db, input),
    expireDue: (limit) => expireDuePermissionRequests(db, limit),
  };
}

/** #362 — the retention sweep's bound slice + cross-replica lock. The one
 *  composition point, shared by the process and the integration test so the
 *  production and test wiring cannot drift. */
export function bindSessionRetention(db: TransactionalDb): {
  stores: RetentionStores;
  tryLock: () => Promise<RetentionLock | undefined>;
} {
  return {
    stores: {
      listExpired: (days, limit, exclude) => listExpiredSessionIds(db, days, limit, exclude),
      deleteContent: async (id, days) => (await deleteSessionContent(db, id, days)) !== undefined,
    },
    tryLock: () => tryAcquireSessionRetentionLock(db),
  };
}

export {
  createPostgresSessionBus,
  createSessionBus,
  type PostgresSessionBus,
  type SessionBus,
  type SessionEventReader,
} from './bus.js';
/** #271 — the instances app.ts builds for the multi-replica seam, handed
 *  back to the bootstrap: the reconciler, the permission sweeper and the
 *  boot-time tier clear are wired after `createApp` and must use the same
 *  cluster registry and bus the routes and the channel use. */
export interface CrossPodWire {
  registry?: ChannelRegistry;
  bus?: SessionBus;
  /** Resolves when the pod's LISTEN connection is subscribed (a test seam;
   *  a notice published before it is repaired by the backlog/polls). */
  listenersReady?: Promise<void>;
}
export {
  type ChannelLog,
  type DeliveredFirstTask,
  type FirstTaskStore,
  registerSessionChannelRoutes,
  type SessionChannelDeps,
  type SessionEventStore,
  type SessionOutboxStore,
  type SessionStore,
  type SkillInstallStore,
} from './channel.js';
export {
  bindGithubProviderStore,
} from './github-provider-store.js';
export {
  CHANNEL_PROVIDER_NAME_PATTERN,
  type ChannelAgent,
  type ChannelCredentialGateway,
  type ChannelKeyStore,
  channelProviderName,
  channelProviderProfile,
  channelSecretHash,
  type EnsureChannelCredentialDeps,
  ensureChannelCredential,
  type EnsureGithubProviderDeps,
  type GithubProviderStore,
  ensureGithubProvider,
  GITHUB_PROVIDER_NAME_PATTERN,
  githubProviderName,
  githubSentinel,
} from './channel-credential.js';
export {
  contentDisposition,
  createFileTransfers,
  type DownloadHandle,
  FILE_LENGTH_REQUIRED,
  FILE_LIMITS_DEFAULT,
  FILE_NOT_FOUND,
  FILE_TOO_LARGE,
  FILE_TRANSFER_BUSY,
  FILE_TRANSFER_FAILED,
  FILE_TRANSFER_TIMEOUT,
  FILE_TRANSFER_WAIT_MS,
  FILES_UNSUPPORTED,
  type FileFailureCode,
  type FileHostResult,
  type FileLimits,
  type FileTransfers,
  fileFailureResponse,
  INVALID_DIR,
  INVALID_FILE_PATH,
  parseDownloadPath,
  parseUploadPath,
  SESSION_FILES_MAX_BYTES_DEFAULT,
  SESSION_FILES_MAX_PER_REQUEST_DEFAULT,
  SESSION_FILES_RATE_PER_MINUTE_DEFAULT,
  type StartResult,
  TOO_MANY_FILES,
  type UploadHandle,
  uploadedFileNote,
} from './files.js';
export {
  createMemoryBroker,
  type MemoryBroker,
  type MemoryBrokerCode,
  type MemoryResult,
} from './memory.js';
export {
  createPermissionDecision,
  createPermissionSweeper,
  INVALID_DECISION,
  PERMISSION_ALREADY_DECIDED,
  PERMISSION_REQUEST_ID_MAX_LENGTH,
  PERMISSION_REQUEST_NOT_FOUND,
  type PermissionDecisionService,
  type PermissionDecisionValue,
  type PermissionSweeper,
  parsePermissionDecisionBody,
  permissionRequestInput,
  permissionSweepIntervalMs,
  type SessionPermissionStore,
} from './permissions.js';
export { type ChannelRegistry, createChannelRegistry } from './registry.js';
export {
  createRetentionSweeper,
  type RetentionLock,
  type RetentionStores,
  type RetentionSweeper,
  SESSION_RETENTION_BATCH,
  SESSION_RETENTION_FIRST_SWEEP_DELAY_MS,
  SESSION_RETENTION_INTERVAL_MS,
  SESSION_RETENTION_MAX_BATCHES,
} from './retention.js';
export { registerSessionRoutes, type SessionRouteDeps } from './routes.js';
export {
  canonicalSessionId,
  createSessionService,
  INVALID_AFTER,
  INVALID_MESSAGE,
  parseAfterValue,
  parseSessionCreateBody,
  parseSessionMessageBody,
  SESSION_ENDED,
  SESSION_NOT_FOUND,
  SESSION_TITLE_MAX_LENGTH,
  type SessionApiStores,
  type SessionResult,
  type SessionService,
  toSessionSummary,
} from './service.js';
export {
  createSessionStreams,
  SESSION_STREAM_HEADERS,
  SESSION_STREAM_HEARTBEAT_MS,
  type SessionStreamDeps,
  type SessionStreamLimits,
  type SessionStreams,
  STREAM_LIMIT_REACHED,
} from './stream.js';

export type { ChannelKeyRow, SessionRow };
