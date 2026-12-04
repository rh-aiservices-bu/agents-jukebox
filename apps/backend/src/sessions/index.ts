// Session layer module barrel (#353, M23). Builds the four bound stores once
// (the `bindAgentStore` pattern) and exposes the channel registration and
// credential helpers. #355 adds the routes/bus on top of the same stores.

import type { TransactionalDb } from '../db/connection.js';
import {
  type ChannelKeyRow,
  getChannelKey,
  upsertChannelKey,
} from '../db/stores/channel-key-store.js';
import { appendSessionEvent } from '../db/stores/session-event-store.js';
import { listUndeliveredOutbox, markOutboxDelivered } from '../db/stores/session-outbox-store.js';
import {
  bindHarnessSession,
  endSession,
  getSessionForAgent,
  listSessionsForAgent,
  type SessionRow,
} from '../db/stores/session-store.js';
import type { SessionEventStore, SessionOutboxStore, SessionStore } from './channel.js';
import type { ChannelKeyStore } from './channel-credential.js';

export interface SessionStores {
  keyStore: ChannelKeyStore;
  sessionStore: SessionStore;
  eventStore: SessionEventStore;
  outboxStore: SessionOutboxStore;
}

export function bindSessionStores(db: TransactionalDb): SessionStores {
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
      end: (sessionId) => endSession(db, sessionId),
    },
    eventStore: {
      append: (draft) => appendSessionEvent(db, draft),
    },
    outboxStore: {
      listUndelivered: (agentId, limit) => listUndeliveredOutbox(db, agentId, limit),
      markDelivered: (agentId, id) => markOutboxDelivered(db, id, agentId),
    },
  };
}

export {
  type ChannelLog,
  registerSessionChannelRoutes,
  type SessionChannelDeps,
  type SessionEventStore,
  type SessionOutboxStore,
  type SessionStore,
} from './channel.js';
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
} from './channel-credential.js';
export { type ChannelRegistry, createChannelRegistry } from './registry.js';

export type { ChannelKeyRow, SessionRow };
