// Pending network-request review wire types (#111, ADR-012 § Amendment
// 2026-10-22): the shapes `GET /api/agents/:id/network-requests` and
// `POST /api/agents/:id/network-requests/:chunkId/{approve,reject}` return,
// plus the frontend path builders. Change both protocol homes together —
// see docs/architecture/api.md § Pending network requests. The review
// token never appears here: it is backend-only (facade → route), never
// serialized to the wire (invariant 3, ADR-012).

// One source of truth for the apply-note copy: derived from #86's shipped
// `NETWORK_POLICY_APPLY` semantics (apps/backend/src/policy/network.ts).
export type NetworkApplyNote = 'live' | 'new-connections-only' | 'restart-required';

export interface NetworkRequestEndpoint {
  host: string;
  port: number;
}

// One pending draft chunk projected for the review list. The four free-text
// fields are bounded at 4096 characters each (cut with an ellipsis suffix by
// the route); `hitCount` is the gateway's denial-flush counter.
export interface NetworkRequest {
  chunkId: string;
  ruleName: string;
  endpoints: NetworkRequestEndpoint[];
  binary: string;
  origin: 'denial' | 'advisor';
  stage: string;
  supersedesChunkId?: string; // omitted when ''
  rationale: string;
  securityNotes: string;
  validationResult: string;
  applicationError: string;
  hitCount: number;
  firstSeen: string | null;
  lastSeen: string | null;
  blockedByPolicy: boolean; // any endpoint host outside the admin ceiling
  blockedHosts: string[]; // the deduped blocked subset of the endpoints
}

export interface NetworkRequestsResponse {
  requests: NetworkRequest[];
  pendingCount: number; // = requests.length
  sandboxPresent: boolean; // false = the gateway reports no such sandbox
  applyNote: NetworkApplyNote;
}

// The decision response is computed locally from the fetched set minus the
// decided chunk — no second RPC. `policyVersion`/`policyHash` come from the
// approve result; a rejection is a void RPC, so both are null there.
export interface NetworkRequestDecisionResponse extends NetworkRequestsResponse {
  decision: 'approved' | 'rejected';
  policyVersion: string | null;
  policyHash: string | null;
}

// The reject reason's input bound, enforced by the API (the gateway field
// is unbounded text).
export const NETWORK_REQUEST_REASON_MAX_LENGTH = 500;

/** `GET` route returning one agent's pending network requests. */
export function agentNetworkRequestsPath(agentId: string): string {
  return `/api/agents/${encodeURIComponent(agentId)}/network-requests`;
}

/** `POST` decision route for one chunk (`decision` = `approve` | `reject`). */
export function agentNetworkRequestDecisionPath(
  agentId: string,
  chunkId: string,
  decision: 'approve' | 'reject',
): string {
  return `/api/agents/${encodeURIComponent(agentId)}/network-requests/${encodeURIComponent(
    chunkId,
  )}/${decision}`;
}
