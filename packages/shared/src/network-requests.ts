// Pending network-request review wire types (#111, ADR-012 § Amendment
// 2026-10-22): the shapes `GET /api/agents/:id/network-requests` and
// `POST /api/agents/:id/network-requests/:chunkId/{approve,reject}` return,
// plus the frontend path builders. Change both protocol homes together —
// see the three route sections in docs/architecture/api.md
// (`GET /api/agents/:id/network-requests` and the two decision routes).
// The review token never appears here: it is backend-only (facade → route),
// never serialized to the wire (invariant 3, ADR-012).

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
  // Endpoint hosts the console cannot represent in a composed policy — an IP
  // literal, a `*.` wildcard, anything `normalizeAgentHost` rejects. #86's
  // composer throws on them, so approving such a request would break every
  // composition path for the agent: the route refuses it
  // (`network_request_unsupported_host`, 400) for every caller, admins
  // included, and the UI shows it as not approvable.
  unsupportedHosts: string[];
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
// `decided` describes the chunk as it read at decide time: an admin's
// approval of a ceiling-blocked host succeeds, but #86 keeps the rule off
// the sandbox until the admin policy admits the host, and the UI must say so
// (the decided row is gone from `requests`, so it cannot be inferred).
export interface NetworkRequestDecided {
  chunkId: string;
  ruleName: string;
  blockedByPolicy: boolean;
  blockedHosts: string[];
}

export interface NetworkRequestDecisionResponse extends NetworkRequestsResponse {
  decision: 'approved' | 'rejected';
  policyVersion: string | null;
  policyHash: string | null;
  decided: NetworkRequestDecided;
}

// The reject body. `reason` is optional; the backend rejects unknown keys,
// control characters and values over NETWORK_REQUEST_REASON_MAX_LENGTH.
export interface RejectNetworkRequestBody {
  reason?: string;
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
