// Agent entity (ADR-010) and shares (ADR-011), #77. Wire shapes shared by the
// backend agent store/API and the frontend; dates are ISO-8601 strings.
// The string lists mirror the CHECK constraints in
// apps/backend/src/db/migrations/004-agents.sql — change both together.
import type { Harness } from './index.js';

export const STORAGE_MODES = ['private', 'shared'] as const;
export type StorageMode = (typeof STORAGE_MODES)[number];

export const PRINCIPAL_TYPES = ['user', 'group'] as const;
export type PrincipalType = (typeof PRINCIPAL_TYPES)[number];

// Runtime status projected onto an agent by 8.4; never stored.
export const AGENT_STATUSES = ['off', 'starting', 'running', 'stopping', 'error'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

// Canonical lowercase UUID (crypto.randomUUID output): keeps agent-<id> a
// valid Kubernetes name and lets callers reject malformed ids before SQL.
export const AGENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface Agent {
  id: string;
  name: string;
  description: string;
  ownerSub: string;
  harness: Harness;
  storageMode: StorageMode;
  volumeName: string;
  sharedVolumeName: string | null;
  generation: number;
  createdAt: string; // ISO
  updatedAt: string; // ISO
}

export interface AgentShare {
  principalType: PrincipalType;
  principal: string; // a user `sub` or a Keycloak group name
  grantedBy: string; // sub of the owner or admin who granted it
  createdAt: string; // ISO
}
