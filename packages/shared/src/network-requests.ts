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
  // #178 review fields — the proposed rule's fields beyond the composer's
  // representable shape, omitted when at the composer default (allowedIps
  // empty; protocol ''; enforcement 'ENFORCE'; tls/access 'UNSPECIFIED';
  // rules 0), so the wire is unchanged for every chunk the console could
  // already approve. ANY of these on any endpoint refuses approval
  // (`network_request_unapproved_field`) — with ONE correlated exception
  // (#249): an endpoint whose `protocol` is '' (a plain host:port L4
  // rule) may also carry `enforcement: 'UNSPECIFIED'` (the gateway's own
  // draft shape — the field is not consumed without an L7 protocol) and
  // still approve; any other occurrence on any endpoint refuses.
  // `unapprovableFields` on NetworkRequest is the derived per-request
  // verdict. The refusal is an
  // ALLOWLIST: an endpoint is approvable only if it carries nothing
  // outside the composer's emitted shape (`{host, port(s), protocol '',
  // tls UNSPECIFIED, enforcement ENFORCE, access UNSPECIFIED, no rules,
  // no allowedIps, advisorProposed}`), so the verdict names may also
  // include any other populated proto field outside that shape
  // (`credentialBinding`, `allowUninspectedCredentials`, `denyRules`,
  // `path`, … — the composer emits none of them). enforcement/tls/access
  // carry proto enum-value NAMES; rules is the L7 rule count.
  allowedIps?: string[]; // each entry bounded at 64 characters (…-cut); at most 64 entries (then one `…` entry)
  enforcement?: string;
  tls?: string;
  access?: string;
  rules?: number;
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
  // #178 — the deduped review-field names (fixed order: allowedIps,
  // enforcement, tls, access, rules, then any other populated proto field
  // outside the composer's emitted shape in proto field order) that make
  // this request unapprovable. Derived backend-side (invariant 8): the UI
  // badge, the Approve gating and the approve refusal read the same
  // value. An endpoint with `protocol ''` carrying
  // `enforcement: 'UNSPECIFIED'` contributes no name (#249); the accepted
  // endpoint still carries `enforcement: 'UNSPECIFIED'` on the wire for
  // information, and `protocol` never rides this type. Empty = no
  // review-field refusal — NOT itself approvable: an
  // `unsupportedHosts` refusal (and the non-admin ceiling) is independent
  // and can still refuse approval.
  unapprovableFields: string[];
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
// approval of a ceiling-blocked host succeeds and merges the rule live
// (S11 Q4) — the next composed apply (config PUT / recreate) closes the
// blocked hosts again until the admin policy admits them, and the UI must
// say so (the decided row is gone from `requests`, so it cannot be
// inferred). `decided` is also the only place the removed row's provenance
// survives, so it carries `origin`.
export interface NetworkRequestDecided {
  chunkId: string;
  ruleName: string;
  blockedByPolicy: boolean;
  blockedHosts: string[];
  /** The chunk's gateway origin at decide time. An `advisor` approval is
   *  recorded but does not take effect (`docs/architecture/deployment.md`
   *  § Policy advisor); a `denial` approval is live at merge time. The UI's
   *  post-decision note branches on this. */
  origin: 'denial' | 'advisor';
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
