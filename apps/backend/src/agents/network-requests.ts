// Pending network-request review routes (#111, ADR-012 § Amendment
// 2026-10-22): GET /api/agents/:id/network-requests and POST
// /api/agents/:id/network-requests/:chunkId/{approve,reject}.
//
// Authorized roles: `loadAgentForUser(req, id, { requireOwner: false })`
// FIRST on all three routes — owner, admin and shared principals may read
// and decide (the ADR-012 amendment governs over the issue title); only
// the CALLER's admin flag (`callerFromRequest(req, adminGroup).admin`)
// bypasses the ceiling refusal below — not the projected relationship
// role, which is `owner` for an admin who owns the agent (invariant 8:
// the backend always re-decides, the UI is never the only gate).
//
// Endpoint hosts are normalized with `normalizeAgentHost` before the
// ceiling compare and before recording (the SAME helper the #86 composer
// runs, so the flag can never disagree with the composed rule); a host it
// refuses is collected into the wire `unsupportedHosts` and the decision
// is refused with 400 `network_request_unsupported_host` for every
// caller, admins included — a recorded unsupported host would break every
// composition site until someone revoked it (#193's hard delete is
// incident response, never a substitute for refusing here: a bad row must
// not land). #178:
// the same every-caller 400 refusal (`network_request_unapproved_field`)
// covers a proposal carrying composer-unrepresentable review fields
// before the decision RPC. Round 1 (review F1): the verdict is an
// ALLOWLIST over the composer's emitted shape (client.ts
// composeNetworkPolicies) — an endpoint is approvable only if it carries
// nothing outside `{host, port(s), protocol '', tls UNSPECIFIED,
// enforcement ENFORCE, access UNSPECIFIED, no rules, no allowedIps,
// advisorProposed}`; the six named criteria below plus the facade's
// `unapprovableExtras` (every OTHER populated proto field) refuse.
// #178 has ONE correlated exception (#249): an endpoint whose `protocol` is
// '' (a plain host:port L4 rule) may also carry `enforcement UNSPECIFIED`
// — the gateway's own draft shape; the field is not consumed without an L7
// protocol (`parse_l7_config` returns None), and the live 0.1.11 probe
// showed the approved rule still blocks every other host
// (`.omp/reports/live-probe-249-l4-unspecified.md`; ADR-012 § Amendment
// 2026-12-02). `AUDIT` anywhere, `UNSPECIFIED` with any non-empty
// protocol, and every other non-default review field still refuse.
//
// applyNote mapping — one source, `deriveApplyNote()`: derived from #86's
// shipped `NETWORK_POLICY_APPLY` (policy/network.ts) —
// `{ mode: 'live', runningHarnessPicksUp: 'immediately' }` → `'live'`;
// `runningHarnessPicksUp: 'new-connections'` → `'new-connections-only'`;
// `mode: 'restart-required'` or `runningHarnessPicksUp: 'not-until-restart'`
// → `'restart-required'`.
//
// Restart semantics (pinned): an approval is a host change under the
// shipped #85/#86 semantics — the gateway merges the rule live (S11 Q4:
// supervisor reload + immediate re-connect success), `agent_config` is
// NOT written, `restartRequired`/the banner is unaffected, `applyNote`
// stays `'live'`.
//
// Review token: backend-only (facade → route), re-read from the gateway at
// decide time, never serialized to a response and never logged (the
// `redact.paths` belt-and-braces in logging.ts + a sentinel test).
import {
  AGENT_HOST_MAX_LENGTH,
  type Harness,
  type HarnessCatalogEntry,
  hasControlChar,
  isChatCatalogDeclared,
  isConsoleChannelHost,
  NETWORK_REQUEST_REASON_MAX_LENGTH,
  type NetworkApplyNote,
  type NetworkRequest,
  type NetworkRequestDecisionResponse,
  type NetworkRequestEndpoint,
  type NetworkRequestsResponse,
  normalizeAgentHost,
} from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';
import { AUDIT_EVENTS, auditWrite } from '../audit.js';
import {
  type DraftChunkView,
  type DraftDecisionResult,
  type DraftPolicyView,
  errorCode,
  type GatewayClient,
  isStaleDraftDecision,
} from '../gateway/client.js';
import { adminCeilingAllows, NETWORK_POLICY_APPLY, withinRuleBudget } from '../policy/network.js';
import {
  AGENT_BUSY,
  type AgentErrorBody,
  agentError,
  CONSOLE_HOST_RESERVED,
  callerFromRequest,
  INVALID_BODY,
  type LoadAgentForUser,
  NETWORK_REQUEST_BLOCKED_BY_POLICY,
  NETWORK_REQUEST_NOT_FOUND,
  NETWORK_REQUEST_RULE_BUDGET_EXCEEDED,
  NETWORK_REQUEST_STALE,
  NETWORK_REQUEST_UNAPPROVED_FIELD,
  NETWORK_REQUEST_UNSUPPORTED_HOST,
  NETWORK_REQUESTS_UNAVAILABLE,
  routeErrorHandlerFor,
} from './access.js';
import { AgentLockWaitTimeoutError, networkApprovalLockKey, withAgentLock } from './agent-lock.js';
import type { PendingNetworkRequestCounts } from './network-request-counts.js';
import type { AgentStore } from './store.js';
// AgentRuntimeGateway pattern (runtime.ts): the slice of GatewayClient the
// routes need — tests fake exactly this.
export type DraftPolicyGateway = Pick<
  GatewayClient,
  'getDraftPolicy' | 'approveDraftChunk' | 'rejectDraftChunk'
>;

// The admin ceiling seam: delegates to `adminCeilingAllows`
// (policy/network.ts) — never a second matcher. #91: the blocklist rides the
// same call (deny precedence is the matcher's, not this route's).
export interface NetworkCeiling {
  allows(host: string): boolean;
}

export function createNetworkCeiling(opts: {
  globalAllow: readonly string[];
  globalBlock?: readonly string[];
}): NetworkCeiling {
  return {
    allows: (host) => adminCeilingAllows(opts.globalAllow, host, opts.globalBlock ?? []),
  };
}

export interface NetworkRequestRouteDeps {
  store: AgentStore;
  loadAgentForUser: LoadAgentForUser;
  adminGroup: string | undefined;
  drafts: DraftPolicyGateway;
  // #91 — read FRESH at every request (the TTL ceiling provider, site 4 of
  // the four-site resolution): the projection must follow an admin edit
  // without re-registering routes. A rejection reaches the route error
  // handler (logged 500 — fail-closed, the callers' sanitized mapping).
  getCeiling: () => Promise<NetworkCeiling>;
  counts: PendingNetworkRequestCounts;
  // #175 — the approve route's lock wait (`AGENT_LOCK_WAIT_TIMEOUT_MS`, the
  // `AgentRouteDeps`/`CredentialRouteDeps` shape). Optional-with-default
  // 30_000; production always wires it (app.ts from index.ts), so only a
  // DB-free route-only test app falls back to the compiled-in default.
  lockWaitMs?: number;
  // #92 — the attached shared providers' declared hosts for one agent: the
  // ceiling-blind projection must count what recreate will compose, or an
  // approval could brick the agent the moment a shared provider's hosts push
  // it over MAX_RULES (the guard's own contract). Optional like the rest of
  // the block; absent = no shared hosts in the projection. Production
  // ALWAYS provides it whenever `sharedRegistry` is wired — `createApp`
  // derives it from that same store (review r1 H1).
  listSharedProviderHosts?: (agentId: string) => Promise<readonly string[]>;
  // #354 — the harness catalog row (chat declaration) and the console's
  // public origin: the approval budget counts the platform rule, and an
  // endpoint naming the console host is refused (endpoint exclusivity,
  // S18). Optional like the rest of the block: absent = pre-#354 behavior.
  getHarness?: (harness: Harness) => Promise<HarnessCatalogEntry | undefined>;
  sessionChannel?: { publicOrigin: string };
}

export function deriveApplyNote(apply: {
  mode: 'live' | 'restart-required';
  runningHarnessPicksUp: 'immediately' | 'new-connections' | 'not-until-restart';
}): NetworkApplyNote {
  if (apply.mode === 'restart-required' || apply.runningHarnessPicksUp === 'not-until-restart') {
    return 'restart-required';
  }
  if (apply.runningHarnessPicksUp === 'new-connections') {
    return 'new-connections-only';
  }
  return 'live';
}

const APPLY_NOTE: NetworkApplyNote = deriveApplyNote(NETWORK_POLICY_APPLY);

// Cut + ellipsis: the four free-text fields are bounded at 4096 chars on
// the wire IN TOTAL (the ellipsis is inside the cap — the proto fields are
// unbounded text; a runaway gateway string would otherwise flood the UI
// card). The same bound caps the gateway-authored `ruleName` on the two
// `network.*` audit lines: the decision response keeps the wire value
// verbatim, but the audit record never carries a runaway string.
function boundText(v: string, max = 4096): string {
  return v.length > max ? `${v.slice(0, max - 1)}…` : v;
}

// #178 — the wire bound for a gateway-drafted `allowedIps` CIDR entry
// (the AGENT_HOST_MAX_LENGTH pattern): an IPv4/IPv6 CIDR tops out at 51
// characters; 64 leaves headroom, and the cut is marked like every other
// gateway-authored string.
const NETWORK_CIDR_MAX_LENGTH = 64;

// #178 r1 (review F3) — the wire bound for a gateway-drafted `allowedIps`
// ARRAY: each entry is 64-bounded above, but the count is not, and the
// values ride every GET and both decision responses; `ports[]` expansion
// multiplies the array per expanded entry (#184 note). The composer never
// emits allowedIps (a non-empty array is already a refusal), so 64
// entries + one `…` marker bounds the wire without hiding that the
// proposal carried more.
const NETWORK_ALLOWED_IPS_MAX_COUNT = 64;

// Local twin of validation.ts's `isPlainObject`; the control-char predicate
// now comes from `@agents-jukebox/shared` (a C0/DEL loop —
// noControlCharactersInRegex bans the regex).
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

type Validated<T> = { ok: true; value: T } | { ok: false; body: AgentErrorBody };

function parseRejectBody(body: unknown): Validated<string | undefined> {
  if (body === undefined || (isPlainObject(body) && Object.keys(body).length === 0)) {
    return { ok: true, value: undefined };
  }
  if (!isPlainObject(body)) {
    return {
      ok: false,
      body: agentError('invalid_body', 'request body must be a JSON object'),
    };
  }
  if (!Object.keys(body).every((k) => k === 'reason')) {
    return { ok: false, body: agentError('invalid_body', 'unknown body key') };
  }
  const reason = body.reason;
  if (reason === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof reason !== 'string') {
    return { ok: false, body: agentError('invalid_body', 'reason must be a string') };
  }
  if (hasControlChar(reason)) {
    return {
      ok: false,
      body: agentError('invalid_body', 'reason must not contain control characters'),
    };
  }
  if (reason.length > NETWORK_REQUEST_REASON_MAX_LENGTH) {
    return {
      ok: false,
      body: agentError(
        'invalid_body',
        `reason must be at most ${NETWORK_REQUEST_REASON_MAX_LENGTH} characters`,
      ),
    };
  }
  return { ok: true, value: reason };
}

// Same body for a malformed chunk id and an unknown id — a caller can't
// tell the two apart (ADR-011), and the id never reaches the gateway.
const CHUNK_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function projectChunk(chunk: DraftChunkView, ceiling: NetworkCeiling): NetworkRequest {
  // Normalize every endpoint host once — the SAME helper the #86 composer
  // runs (normalizeAgentHost, shared/src/agent-config.ts) so the flag can
  // never disagree with the composed rule (spec constraint): an exact
  // lowercase compare only after trim+lowercase. The raw DraftChunkEndpoint
  // rides along for the #178 review fields (allowedIps/enforcement/tls/
  // access/rules/unapprovableExtras — per-endpoint on the facade view).
  const endpoints = chunk.endpoints.map((e) => ({
    host: e.host,
    port: e.port,
    review: e,
    normalized: normalizeAgentHost(e.host),
  }));
  // Hosts the console cannot represent in a composed policy — an IP
  // literal, a `*.` wildcard, anything normalizeAgentHost rejects. #86's
  // composer throws on them, so approving such a chunk would break every
  // composition path for the agent until someone revoked it (#193's hard
  // delete is incident response, not a substitute for refusing here).
  // They are collected verbatim (deduped, and bounded like every other
  // gateway-authored string: a runaway host cannot flood the row) for the
  // wire and excluded from blockedHosts: "unsupported" is not "blocked by
  // policy". An empty entry is an endpoint without a host name (a
  // proto-legal IP-scoped rule); it is refused the same way.
  const unsupportedHosts = Array.from(
    new Set(
      endpoints
        .filter((e) => e.normalized === undefined || e.normalized.startsWith('*.'))
        .map((e) => boundText(e.host, AGENT_HOST_MAX_LENGTH)),
    ),
  );
  const supported = endpoints.filter(
    (e) => e.normalized !== undefined && !e.normalized.startsWith('*.'),
  );
  const blockedHosts = Array.from(
    new Set(
      supported
        .filter((e) => !ceiling.allows(e.normalized as string))
        .map((e) => e.normalized as string),
    ),
  );
  // #178 — the review-field verdict over the supported endpoints, in a
  // fixed order. enforcement ≠ 'ENFORCE' refuses, EXCEPT `UNSPECIFIED` on
  // the SAME endpoint's `protocol ''` (#249 — the one correlated
  // exception): a plain host:port L4 rule has no L7 inspection, so the
  // gateway does not consume the field (`parse_l7_config` returns None
  // without an L7 protocol; the draft builder's L4 arm leaves it unset);
  // unset is log-and-allow only where L7 is inspected — S11 probe 10.
  // Live proof: `.omp/reports/live-probe-249-l4-unspecified.md`;
  // ADR-012 § Amendment 2026-12-02. `AUDIT` anywhere and `UNSPECIFIED`
  // with any non-empty protocol still refuse; unknown enum names
  // (`unknown_<code>`) fail closed. Mirrors the blockedHosts derivation.
  // An unsupported host is refused first, so its fields are moot — the
  // verdict covers only what the wire lists.
  // Round 1 (review F1/F2): the verdict is an ALLOWLIST of the composer's
  // emitted shape — the five criteria below PLUS `protocol` (any non-''
  // protocol is an L7 surface the console cannot compose; the composer
  // writes `protocol: ''`) PLUS the facade's `unapprovableExtras` (every
  // OTHER populated proto field outside the shape — credential binding,
  // SigV4 signing, the uninspected-credential escape hatch, deny rules,
  // L7 path/query controls, … — named after the proto field, proto field
  // order). An endpoint is approvable only if it trips none of these.
  const unapprovable = new Set<string>();
  for (const e of supported) {
    if (e.review.allowedIps.length > 0) unapprovable.add('allowedIps');
    if (e.review.protocol !== '') unapprovable.add('protocol');
    // #249 — the one accepted exception, correlated per endpoint: a plain
    // host:port endpoint (protocol '') has no L7 inspection, so
    // `enforcement` is not consumed for it (the draft builder's L4 arm
    // leaves it unset; parse_l7_config returns None without a protocol).
    // Live proof: .omp/reports/live-probe-249-l4-unspecified.md;
    // ADR-012 § Amendment 2026-12-02. UNSPECIFIED with any non-empty
    // protocol, and AUDIT everywhere, still refuse.
    const l4Unspecified = e.review.protocol === '' && e.review.enforcement === 'UNSPECIFIED';
    if (e.review.enforcement !== 'ENFORCE' && !l4Unspecified) unapprovable.add('enforcement');
    if (e.review.tls !== 'UNSPECIFIED') unapprovable.add('tls');
    if (e.review.access !== 'UNSPECIFIED') unapprovable.add('access');
    if (e.review.rules > 0) unapprovable.add('rules');
    for (const extra of e.review.unapprovableExtras) unapprovable.add(extra);
  }
  const unapprovableFields = [
    'allowedIps',
    'protocol',
    'enforcement',
    'tls',
    'access',
    'rules',
  ].filter((f) => unapprovable.has(f));
  // Extras ride through AFTER the named criteria, in the facade's proto
  // field order (unfiltered — a new field family can never be dropped by
  // an ordering merge).
  for (const f of unapprovable) {
    if (!unapprovableFields.includes(f)) unapprovableFields.push(f);
  }
  const request: NetworkRequest = {
    chunkId: chunk.chunkId,
    ruleName: chunk.ruleName,
    endpoints: supported.map((e) => {
      // #178 — the review fields ride the supported subset, omitted when
      // at the composer default so the wire is byte-identical for every
      // chunk the console could already approve; each allowedIps entry is
      // bounded like every other gateway-authored string, and the array
      // itself is capped at 64 entries with a `…` overflow marker (review
      // F3: the count was unbounded, and ports[] expansion multiplies it).
      const endpoint: NetworkRequestEndpoint = { host: e.normalized as string, port: e.port };
      if (e.review.allowedIps.length > 0) {
        const ips = e.review.allowedIps.map((ip) => boundText(ip, NETWORK_CIDR_MAX_LENGTH));
        endpoint.allowedIps =
          ips.length > NETWORK_ALLOWED_IPS_MAX_COUNT
            ? [...ips.slice(0, NETWORK_ALLOWED_IPS_MAX_COUNT), '…']
            : ips;
      }
      if (e.review.enforcement !== 'ENFORCE') endpoint.enforcement = e.review.enforcement;
      if (e.review.tls !== 'UNSPECIFIED') endpoint.tls = e.review.tls;
      if (e.review.access !== 'UNSPECIFIED') endpoint.access = e.review.access;
      if (e.review.rules > 0) endpoint.rules = e.review.rules;
      return endpoint;
    }),
    binary: chunk.binary,
    origin: chunk.origin,
    stage: chunk.stage,
    rationale: boundText(chunk.rationale),
    securityNotes: boundText(chunk.securityNotes),
    validationResult: boundText(chunk.validationResult),
    applicationError: boundText(chunk.applicationError),
    hitCount: chunk.hitCount,
    firstSeen: chunk.firstSeen,
    lastSeen: chunk.lastSeen,
    blockedHosts,
    blockedByPolicy: blockedHosts.length > 0,
    unsupportedHosts,
    unapprovableFields,
  };
  if (chunk.supersedesChunkId !== '') {
    request.supersedesChunkId = chunk.supersedesChunkId;
  }
  return request;
}

function projectRequests(
  chunks: DraftChunkView[],
  ceiling: NetworkCeiling,
): { requests: NetworkRequest[]; pendingCount: number } {
  const requests = chunks.map((chunk) => projectChunk(chunk, ceiling));
  return { requests, pendingCount: requests.length };
}

const networkRequestRouteErrorHandler = routeErrorHandlerFor('network request', INVALID_BODY);

export function registerNetworkRequestRoutes(
  app: FastifyInstance,
  deps: NetworkRequestRouteDeps,
): void {
  const { store, loadAgentForUser, adminGroup, drafts, getCeiling, counts } = deps;
  // #92 — hoisted so both budget guards narrow it (the `drafts` pattern).
  const { listSharedProviderHosts, getHarness, sessionChannel } = deps;
  // #175 — the same compiled-in default as the credential POST (#176) and
  // the agent DELETE/config PUT (#179); production wires
  // AGENT_LOCK_WAIT_TIMEOUT_MS through app.ts.
  const lockWaitMs = deps.lockWaitMs ?? 30_000;

  // 1. List — the pending set for one agent. A vanished sandbox
  // (`not_found`) answers 200 with `sandboxPresent: false` (unprobed on a
  // stopped sandbox → the documented empty behaviour); any other gateway
  // error is a 502 with a warn (a gateway blip is not an app fault; never
  // the token in the log).
  app.get<{ Params: { id: string } }>(
    '/api/agents/:id/network-requests',
    { errorHandler: networkRequestRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      let policy: DraftPolicyView;
      try {
        policy = await drafts.getDraftPolicy(lookup.agent.sandboxName, { statusFilter: 'pending' });
      } catch (err) {
        if (errorCode(err) === 'not_found') {
          const response: NetworkRequestsResponse = {
            requests: [],
            pendingCount: 0,
            sandboxPresent: false,
            applyNote: APPLY_NOTE,
          };
          return reply.code(200).send(response);
        }
        req.log.warn(
          { agentId: lookup.agent.id, code: errorCode(err) },
          'network requests: gateway read failed',
        );
        return reply.code(502).send(NETWORK_REQUESTS_UNAVAILABLE);
      }
      // #91 site 4 — the ceiling is read per request (TTL-cached provider),
      // so a projection follows an admin edit without a restart. A cold
      // provider failure fails the request closed through the route error
      // handler rather than projecting against an unknown ceiling.
      const ceiling = await getCeiling();
      const projected = projectRequests(policy.chunks, ceiling);
      const response: NetworkRequestsResponse = {
        ...projected,
        sandboxPresent: true,
        applyNote: APPLY_NOTE,
      };
      return reply.code(200).send(response);
    },
  );

  // 2. Approve — owner/admin/shared may decide (the ADR-012 amendment);
  // only the admin ceiling blocks a non-admin's Approve of a blocked host.
  // Body ignored (`{}`) — the term/ticket precedent.
  app.post<{ Params: { id: string; chunkId: string }; Body: unknown }>(
    '/api/agents/:id/network-requests/:chunkId/approve',
    { errorHandler: networkRequestRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      if (!CHUNK_ID_PATTERN.test(req.params.chunkId)) {
        return reply.code(404).send(NETWORK_REQUEST_NOT_FOUND);
      }
      let policy: DraftPolicyView;
      try {
        policy = await drafts.getDraftPolicy(lookup.agent.sandboxName, { statusFilter: 'pending' });
      } catch (err) {
        if (errorCode(err) === 'not_found') {
          return reply.code(404).send(NETWORK_REQUEST_NOT_FOUND);
        }
        req.log.warn(
          { agentId: lookup.agent.id, code: errorCode(err) },
          'network request approve: gateway read failed',
        );
        return reply.code(502).send(NETWORK_REQUESTS_UNAVAILABLE);
      }
      const chunk = policy.chunks.find((c) => c.chunkId === req.params.chunkId);
      if (chunk === undefined) {
        // Unknown id or already decided — the role check already happened,
        // nothing leaks.
        return reply.code(404).send(NETWORK_REQUEST_NOT_FOUND);
      }
      // #91 site 4 — the ceiling decides the 403 refusal below and the
      // recorded/blocked projection, so it is read before `projectChunk`.
      const ceiling = await getCeiling();
      // Ceiling + unsupported-host projection (approve only) — the SAME
      // helpers as the list (projectChunk): normalizeAgentHost before the
      // ceiling compare (an exact lowercase compare after trim+lowercase —
      // the composer's own order), `unsupportedHosts` collected verbatim.
      const projectedChunk = projectChunk(chunk, ceiling);
      // Unsupported host (approve only): a chunk naming a host the #86
      // composer refuses is refused for EVERY caller, admins included,
      // BEFORE any gateway call — the row would break every composition
      // path for the agent until someone revoked it (#193's hard delete is
      // incident response, never the first line). 400: the caller asked the
      // console to store something it cannot represent.
      if (projectedChunk.unsupportedHosts.length > 0) {
        return reply.code(400).send(NETWORK_REQUEST_UNSUPPORTED_HOST);
      }
      // #354 — endpoint exclusivity (S18): a chunk naming the console's own
      // host is refused for EVERY caller (admins included), BEFORE the
      // ceiling check and any gateway call; nothing is recorded (the same
      // placement discipline as the unsupported-host refusal above).
      if (
        sessionChannel !== undefined &&
        projectedChunk.endpoints.some((e) =>
          isConsoleChannelHost(e.host, sessionChannel.publicOrigin),
        )
      ) {
        return reply.code(400).send(CONSOLE_HOST_RESERVED);
      }
      // Ceiling: keyed on the CALLER's admin flag, not the projected
      // relationship role — decideAgentAccess projects owner first, so an
      // admin who owns the agent is `role: 'owner'` and a `role !==
      // 'admin'` check would refuse them (round-1 H2). An admin may
      // approve: the row is recorded and the gateway merges the rule
      // LIVE (S11 Q4) — a ceiling-blocked host OPENS on the sandbox at
      // approve time; #86's ceiling filter re-applies only at the next
      // composed apply (config PUT / recreate), which closes it again
      // until the admin policy admits the host — no composition
      // special-case.
      const caller = callerFromRequest(req, adminGroup);
      if (!caller.admin && projectedChunk.blockedHosts.length > 0) {
        return reply.code(403).send(NETWORK_REQUEST_BLOCKED_BY_POLICY);
      }
      // #178 — a proposal carrying fields the composer cannot represent is
      // refused for EVERY caller, admins included, BEFORE any gateway call
      // — the recorded row would break every composition path until it was
      // revoked (#193 is incident response, not a substitute), and the
      // gateway's approve RPC has no field filter (ApproveDraftChunkRequest
      // carries chunkId + reviewToken only), so approving would merge the
      // FULL proposed rule live. Round 1 (review F1): the verdict is an
      // ALLOWLIST of the composer's emitted shape (projectChunk) — any
      // populated proto field outside it (an allowlist replacing the SSRF
      // check, S11 probe 9; unset enforcement log-and-allow only where L7
      // is inspected, probe 10; the L4 plain host:port carve-out is the
      // verdict's one exception (#249); a
      // credential binding, the uninspected-credential escape hatch, L7
      // controls, …) refuses, not a denylist of five names. 400 —
      // the caller asked the console to store something it cannot
      // represent. Placement after the ceiling check is the spec's pin
      // (Decision 7): a non-admin on a blocked host gets the ceiling 403
      // first; both refuse and record nothing.
      if (projectedChunk.unapprovableFields.length > 0) {
        return reply
          .code(400)
          .send(NETWORK_REQUEST_UNAPPROVED_FIELD(projectedChunk.unapprovableFields));
      }
      // #354 — the budget projection counts the platform rule too. One read
      // for both guard calls (the pre-decision check and the pre-record
      // re-check must see the same chat declaration).
      const harnessRow =
        getHarness === undefined ? undefined : await getHarness(lookup.agent.harness);
      const sessionPolicy =
        sessionChannel === undefined
          ? undefined
          : {
              publicOrigin: sessionChannel.publicOrigin,
              chatDeclared: harnessRow !== undefined && isChatCatalogDeclared(harnessRow),
            };
      // #175 — the approval budget is check-then-act across the gateway
      // RPC: two concurrent approvals of distinct chunks could both pass
      // the pre-decision guard below and both record past MAX_RULES (512),
      // which re-bricks every composition site for the agent. One
      // in-process per-agent lock (its own `network-approval:` key space —
      // networkApprovalLockKey) covers the stored-rule reads → guard →
      // decision RPC → pre-record re-check → record span, so the second
      // approval reads the first's row and answers the shipped 409
      // `network_request_rule_budget_exceeded`. Locking only this tail is
      // safe: the pre-lock prefix above only READS the gateway's pending
      // set (the gateway is the decision authority), so a chunk decided in
      // between still answers 409 `network_request_stale` from the RPC.
      // The wait is bounded — a timeout answers the shipped 409
      // `agent_busy` and the queued closure is CANCELLED, never deferred
      // (agent-lock.ts). In-process only (one replica at steady state; a
      // RollingUpdate window is two) — the documented residual.
      try {
        return await withAgentLock(
          networkApprovalLockKey(lookup.agent.id),
          lockWaitMs,
          async () => {
            // Budget (#171, approve only): the composed policy's `MAX_RULES`
            // budget is a capacity invariant, not an authorization grant — it
            // binds every caller, admins included (the ceiling bypass above is
            // an authorization grant; an over-budget approval would brick the
            // very agent it approves for: the composer would 502 the
            // effective-policy report, the PUT live apply and every recreate).
            // The projection is ceiling-blind (`withinRuleBudget` composes with
            // `globalAllow: ['*']`): an admin's approval of a ceiling-blocked
            // host IS recorded today and merges the rule live (S11 Q4) — the
            // host opens now, before any admin-policy admission — so blocked
            // rows must be budgeted now.
            // Conservative by design — the guard may refuse an approval whose
            // true composed count would fit today (accepted trade-off). 409 +
            // nothing recorded (the same every-caller shape as the
            // unsupported-host refusal above). The candidate endpoints are
            // already normalized (`projectChunk`).
            const agentConfig = await store.getConfig(lookup.agent.id);
            const storedRules = await store.listApprovedNetworkRules(lookup.agent.id);
            const candidateRules = projectedChunk.endpoints.map((e) => ({
              host: e.host,
              port: e.port,
              binaries: chunk.binaries.length > 0 ? chunk.binaries : [chunk.binary].filter(Boolean),
              // #93 — the candidate's origin is the chunk's own (the same value
              // the record below stores): the budget check's composer maps it to
              // the EffectiveNetworkHost source exactly like a stored row.
              origin: chunk.origin,
            }));
            if (
              !withinRuleBudget({
                harness: lookup.agent.harness,
                agentHosts: agentConfig.allowedHosts,
                approvedRules: [...storedRules, ...candidateRules],
                // #92 — the projection counts what recreate will compose.
                sharedHosts:
                  listSharedProviderHosts === undefined
                    ? []
                    : await listSharedProviderHosts(lookup.agent.id),
                // #354 — a chat-declared harness's platform rule counts.
                sessionChannel: sessionPolicy,
              })
            ) {
              return reply.code(409).send(NETWORK_REQUEST_RULE_BUDGET_EXCEEDED);
            }
            let result: DraftDecisionResult;
            try {
              result = await drafts.approveDraftChunk(
                lookup.agent.sandboxName,
                req.params.chunkId,
                chunk.reviewToken,
              );
            } catch (err) {
              if (isStaleDraftDecision(err)) {
                return reply.code(409).send(NETWORK_REQUEST_STALE);
              }
              req.log.error(
                { agentId: lookup.agent.id, chunkId: req.params.chunkId, code: errorCode(err) },
                'network request approve: gateway decision failed',
              );
              return reply.code(502).send(NETWORK_REQUESTS_UNAVAILABLE);
            }
            // Record (after the gateway confirmed — the gateway is the decision
            // authority). A failed record is logged at error and absorbed: the
            // decision already succeeded gateway-side and a retry would 404 (the
            // chunk left the pending set), so success must never turn into an
            // error; the recreate-copy loss is visible in the effective-policy
            // report.
            //
            // #171 belt-and-braces (security review round 1): the pre-decision
            // budget guard is check-then-act across the gateway RPC, so a second
            // approval racing this one can land between that check and this
            // insert. Re-checking immediately before the write narrows the
            // window to one DB round-trip, and an over-budget re-check SKIPS the
            // insert — the row is the console's copy, so the composed policy
            // stays within MAX_RULES and the gateway decision stands (the
            // record-failure path below has the same absorb shape). Residual:
            // two approvals interleaving inside that one round-trip can still
            // over-record; closing it fully needs a transactional recount
            // (a store API change, out of #171's scope) — the console runs a
            // single replica by design (docs/architecture/deployment.md
            // § Console topology: `replicaCount: 1`), and the outcome of the
            // narrow race is bounded by the composer's own MAX_RULES throw.
            // #175 now serializes in-process approvals before this re-check;
            // it stays because the two-pod RollingUpdate window is the only
            // place the race survives.
            try {
              const beforeRecordConfig = await store.getConfig(lookup.agent.id);
              const beforeRecordStored = await store.listApprovedNetworkRules(lookup.agent.id);
              if (
                !withinRuleBudget({
                  harness: lookup.agent.harness,
                  agentHosts: beforeRecordConfig.allowedHosts,
                  approvedRules: [...beforeRecordStored, ...candidateRules],
                  // #92 — the re-check counts what recreate will compose too.
                  sharedHosts:
                    listSharedProviderHosts === undefined
                      ? []
                      : await listSharedProviderHosts(lookup.agent.id),
                  // #354 — the platform rule counts here too.
                  sessionChannel: sessionPolicy,
                })
              ) {
                req.log.error(
                  { agentId: lookup.agent.id, chunkId: req.params.chunkId },
                  'network request approve: recording skipped — the composed policy is over its rule budget',
                );
              } else {
                await store.recordApprovedNetworkRule({
                  agentId: lookup.agent.id,
                  chunkId: req.params.chunkId,
                  ruleName: chunk.ruleName,
                  // The NORMALIZED hosts only (round-1 H3: the raw gateway host is
                  // verbatim for the wire, but the row the composer reads must be
                  // one the composer admits — an unsupported host was already
                  // refused above, so every remaining endpoint normalizes).
                  endpoints: projectedChunk.endpoints,
                  binaries:
                    chunk.binaries.length > 0 ? chunk.binaries : [chunk.binary].filter(Boolean),
                  approvedBy: caller.sub,
                  // #93/#112 (c): the chunk's gateway origin at decide time —
                  // 'advisor' for a policy-advisor proposal, 'denial' otherwise
                  // (the composer maps it to the EffectiveNetworkHost source).
                  origin: chunk.origin,
                });
              }
            } catch (err) {
              req.log.error(
                { agentId: lookup.agent.id, chunkId: req.params.chunkId, err },
                'network request approve: recording the approved rule failed',
              );
            }
            // Response computed locally — remaining chunks (fetched set minus
            // the decided one), no second RPC. `decided` carries the decided
            // chunk as it read at decide time — the chunk's `origin` included,
            // so the UI can distinguish a live denial approval from an
            // advisory one — and an admin's approval of a ceiling-blocked
            // `denial` host succeeds and merges the rule live (the note above
            // says so; the decided row is gone from `requests`, so it cannot
            // be inferred); an `advisor` approval is recorded and does not
            // open the host.
            const remaining = policy.chunks.filter((c) => c.chunkId !== req.params.chunkId);
            const projected = projectRequests(remaining, ceiling);
            const response: NetworkRequestDecisionResponse = {
              ...projected,
              sandboxPresent: true,
              applyNote: APPLY_NOTE,
              decision: 'approved',
              policyVersion: String(result.policyVersion),
              policyHash: result.policyHash,
              decided: {
                chunkId: projectedChunk.chunkId,
                ruleName: projectedChunk.ruleName,
                blockedByPolicy: projectedChunk.blockedByPolicy,
                blockedHosts: projectedChunk.blockedHosts,
                origin: projectedChunk.origin,
              },
            };
            counts.invalidate(lookup.agent.id);
            auditWrite(req, AUDIT_EVENTS.networkApprove, {
              agentId: lookup.agent.id,
              chunkId: projectedChunk.chunkId,
              ruleName: boundText(projectedChunk.ruleName),
            });
            return reply.code(200).send(response);
          },
        );
      } catch (err) {
        if (err instanceof AgentLockWaitTimeoutError) {
          return reply.code(409).send(AGENT_BUSY);
        }
        throw err;
      }
    },
  );

  // 3. Reject — body `{ reason? }`: unknown keys, control chars or an
  // over-length reason are 400 `invalid_body`; the reason rides the RPC.
  app.post<{ Params: { id: string; chunkId: string }; Body: unknown }>(
    '/api/agents/:id/network-requests/:chunkId/reject',
    { errorHandler: networkRequestRouteErrorHandler },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const v = parseRejectBody(req.body);
      if (!v.ok) {
        return reply.code(400).send(v.body);
      }
      if (!CHUNK_ID_PATTERN.test(req.params.chunkId)) {
        return reply.code(404).send(NETWORK_REQUEST_NOT_FOUND);
      }
      let policy: DraftPolicyView;
      try {
        policy = await drafts.getDraftPolicy(lookup.agent.sandboxName, { statusFilter: 'pending' });
      } catch (err) {
        if (errorCode(err) === 'not_found') {
          return reply.code(404).send(NETWORK_REQUEST_NOT_FOUND);
        }
        req.log.warn(
          { agentId: lookup.agent.id, code: errorCode(err) },
          'network request reject: gateway read failed',
        );
        return reply.code(502).send(NETWORK_REQUESTS_UNAVAILABLE);
      }
      const chunk = policy.chunks.find((c) => c.chunkId === req.params.chunkId);
      if (chunk === undefined) {
        return reply.code(404).send(NETWORK_REQUEST_NOT_FOUND);
      }
      // #91 site 4 — the decision response's `decided` projection carries
      // the ceiling verdict, so the fresh ceiling is read here too.
      const ceiling = await getCeiling();
      const projectedChunk = projectChunk(chunk, ceiling);
      try {
        await drafts.rejectDraftChunk(
          lookup.agent.sandboxName,
          req.params.chunkId,
          v.value,
          chunk.reviewToken,
        );
      } catch (err) {
        if (isStaleDraftDecision(err)) {
          return reply.code(409).send(NETWORK_REQUEST_STALE);
        }
        req.log.error(
          { agentId: lookup.agent.id, chunkId: req.params.chunkId, code: errorCode(err) },
          'network request reject: gateway decision failed',
        );
        return reply.code(502).send(NETWORK_REQUESTS_UNAVAILABLE);
      }
      // Reject writes nothing (no row, no config bump). `decided` carries
      // the decided chunk as it read at decide time, the chunk's `origin`
      // included, so the UI can distinguish a live denial approval from an
      // advisory one — the decided row is gone from `requests`, so it cannot
      // be inferred.
      const remaining = policy.chunks.filter((c) => c.chunkId !== req.params.chunkId);
      const projected = projectRequests(remaining, ceiling);
      const response: NetworkRequestDecisionResponse = {
        ...projected,
        sandboxPresent: true,
        applyNote: APPLY_NOTE,
        decision: 'rejected',
        policyVersion: null,
        policyHash: null,
        decided: {
          chunkId: projectedChunk.chunkId,
          ruleName: projectedChunk.ruleName,
          blockedByPolicy: projectedChunk.blockedByPolicy,
          blockedHosts: projectedChunk.blockedHosts,
          origin: projectedChunk.origin,
        },
      };
      counts.invalidate(lookup.agent.id);
      auditWrite(req, AUDIT_EVENTS.networkReject, {
        agentId: lookup.agent.id,
        chunkId: projectedChunk.chunkId,
        ruleName: boundText(projectedChunk.ruleName),
      });
      return reply.code(200).send(response);
    },
  );
}
