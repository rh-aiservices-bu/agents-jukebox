/**
 * Typed agent API routes (#82) plus form-error mapping. Wire types come
 * only from `@agents-jukebox/shared` — see `docs/architecture/api.md` for
 * the route contracts this mirrors.
 */
import {
  type AgentDetail,
  type AgentShare,
  type AgentSummary,
  agentTermTicketPath,
  type CreateAgentRequest,
  type ReplaceSharesResponse,
  type ShareGrantRequest,
  type TermTicketResponse,
  type UpdateAgentRequest,
} from '@agents-jukebox/shared';
import { ApiError, apiFetch, apiJson, jsonRequest } from './api';

export function listAgents(): Promise<AgentSummary[]> {
  return apiJson<AgentSummary[]>('/api/agents');
}

export function getAgent(id: string): Promise<AgentDetail> {
  return apiJson<AgentDetail>(`/api/agents/${encodeURIComponent(id)}`);
}

export function createAgent(req: CreateAgentRequest): Promise<AgentDetail> {
  return apiJson<AgentDetail>('/api/agents', jsonRequest('POST', req));
}

export function updateAgent(id: string, req: UpdateAgentRequest): Promise<AgentDetail> {
  return apiJson<AgentDetail>(`/api/agents/${encodeURIComponent(id)}`, jsonRequest('PATCH', req));
}

export async function deleteAgent(id: string, deleteData: boolean): Promise<void> {
  await apiFetch(
    `/api/agents/${encodeURIComponent(id)}?deleteData=${deleteData ? 'true' : 'false'}`,
    {
      method: 'DELETE',
    },
  );
}

// #80 — agent runtime lifecycle. All three answer 202 with the projected
// post-action `AgentDetail` (D12); the body is always `{}` (no payload).
export function startAgent(id: string): Promise<AgentDetail> {
  return apiJson<AgentDetail>(
    `/api/agents/${encodeURIComponent(id)}/start`,
    jsonRequest('POST', {}),
  );
}

export function stopAgent(id: string): Promise<AgentDetail> {
  return apiJson<AgentDetail>(
    `/api/agents/${encodeURIComponent(id)}/stop`,
    jsonRequest('POST', {}),
  );
}

export function recreateAgent(id: string): Promise<AgentDetail> {
  return apiJson<AgentDetail>(
    `/api/agents/${encodeURIComponent(id)}/recreate`,
    jsonRequest('POST', {}),
  );
}

// #81 — mints the per-agent terminal ticket through `apiJson` (unlike the
// legacy name-based ticket, which keeps a plain `fetch` in Terminal.tsx):
// a 401 here also ends the SPA session via `auth:unauthorized`.
export function getAgentTermTicket(id: string): Promise<TermTicketResponse> {
  return apiJson<TermTicketResponse>(agentTermTicketPath(id), jsonRequest('POST', {}));
}

export async function replaceShares(
  id: string,
  shares: ShareGrantRequest[],
): Promise<AgentShare[]> {
  const res = await apiJson<ReplaceSharesResponse>(
    `/api/agents/${encodeURIComponent(id)}/shares`,
    jsonRequest('PUT', { shares }),
  );
  return res.shares;
}

export interface AgentFormErrors {
  name?: string;
  description?: string;
  harness?: string;
  form?: string;
}

export const NAME_TAKEN_MESSAGE = 'An agent with this name already exists for this owner.';
export const OWNER_REQUIRED_MESSAGE = 'Only the owner or an administrator can change this agent.';
export const AGENT_GONE_MESSAGE = 'This agent no longer exists.';
export const UNEXPECTED_ERROR_MESSAGE = 'Unexpected error. Try again.';
// #80 — start/stop lifecycle error mapping (AgentLifecycleActions).
export const AGENT_BUSY_MESSAGE = 'The agent is busy. Try again in a moment.';
// #81 — per-agent terminal status banners (term/Terminal.tsx).
export const AGENT_NOT_RUNNING_MESSAGE = 'The agent is not running.';

export function mapLifecycleError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 404) {
      return AGENT_GONE_MESSAGE;
    }
    if (err.status === 409 && err.code === 'agent_busy') {
      return AGENT_BUSY_MESSAGE;
    }
  }
  return UNEXPECTED_ERROR_MESSAGE;
}

export function mapAgentFormError(err: unknown): AgentFormErrors {
  if (!(err instanceof ApiError)) {
    return { form: UNEXPECTED_ERROR_MESSAGE };
  }
  switch (err.code) {
    case 'agent_name_taken':
      return { name: NAME_TAKEN_MESSAGE };
    case 'invalid_name':
      return { name: err.message };
    case 'invalid_description':
      return { description: err.message };
    case 'invalid_harness':
      return { harness: err.message };
    case 'agent_owner_required':
      return { form: OWNER_REQUIRED_MESSAGE };
    case 'agent_not_found':
      return { form: AGENT_GONE_MESSAGE };
    default:
      return { form: err.message };
  }
}
