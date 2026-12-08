// Admin advanced policy panel routes (#93, 10.4): the composed OpenShell
// policy report for one agent and the per-agent policy override write.
// Two routes, both `preHandler: app.requireAdmin` (the #90/#91 decorator
// convention — 403 `forbidden` BEFORE any agent lookup, so a non-admin
// learns nothing about id existence) plus `loadAgentForUser` inside the
// handler (404 `agent_not_found` for an unknown id; invariant 8 — the UI
// gating is presentation-only). The global session gate (invariant 4) and
// the unsafe-method Origin/Sec-Fetch-Site check run before these handlers.
//
// The PUT stores the raw YAML validated by `policy/override.ts` (the pure
// boundary: proto camelCase dialect per decision OQ2, fs/landlock/process
// only per OQ1 — a `network_policies` section is refused, so the
// ceiling-governed network surface stays single-source) and makes NO
// gateway call: the override applies at the agent's NEXT recreate only
// (filesystem policy is startup-only, S2 §6). `created_by` records the
// caller's Keycloak sub (the `updated_by` precedent, never a display name,
// OQ5).
//
// The GET reuses the same composers as the effective-policy route
// (fail-loud; a composition throw is a sanitized 502, never the error
// text) and degrades the gateway-sourced sections (approved chunks +
// history) to `[]` with ONE warn on any gateway failure — the report is
// still 200. Hosts, paths and subs are non-secret policy/principal data
// (ADR-012); no token and no credential value can reach this module
// (invariant 3): the facade's history mapping carries the four public
// fields only, and the chunk verdicts are the prover's `validationResult`
// text bounded at 4096 (OQ3 — displayed verbatim, never swallowed).
import {
  type AgentPolicyReport,
  type EffectiveNetworkHost,
  type Harness,
  type HarnessCatalogEntry,
  isChatCatalogDeclared,
  memoryRemotePushEndpoint,
  type PolicyAuditEntry,
} from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';

import type { LoadAgentForUser } from '../agents/access.js';
import { callerFromRequest } from '../agents/access.js';
import type { AgentStore } from '../agents/store.js';
import { AUDIT_EVENTS, auditWrite } from '../audit.js';
import {
  composeNetworkPolicies,
  type DraftHistoryEntryView,
  type GatewayClient,
} from '../gateway/client.js';
import { composeAgentPolicy } from '../policy/filesystem.js';
import { composeEffectiveNetworkPolicy } from '../policy/network.js';
import type { NetworkCeilingProvider } from '../policy/network-ceiling.js';
import { resolveCeiling } from '../policy/network-ceiling.js';
import {
  parsePolicyOverrideYaml,
  serializeComposedPolicyYaml,
  serializeOverrideYaml,
  validatePolicyOverride,
} from '../policy/override.js';
import type { NetworkPolicyStore } from './network-policy-store.js';
import { adminRouteErrorHandlerFor } from './routes.js';

const ERROR_HANDLER = adminRouteErrorHandlerFor('admin agent policy');

/** The facade slice the report reads: the approved chunks' prover verdicts
 *  and the decision history. Tests fake exactly this. */
export type PolicyReportGateway = Pick<GatewayClient, 'getDraftPolicy' | 'getDraftHistory'>;

export interface PolicyRouteDeps {
  store: AgentStore;
  loadAgentForUser: LoadAgentForUser;
  adminGroup: string | undefined;
  // #91 — the live ceiling (TTL provider). Optional like the agents block's
  // wiring: absent = `envGlobalAllow` (the deployment default), so a
  // route-only test app behaves as before.
  networkCeiling?: NetworkCeilingProvider;
  // The deployment default (`AGENT_NETWORK_GLOBAL_ALLOW`): the fallback
  // when no provider is wired.
  envGlobalAllow: readonly string[];
  // #91 — the ceiling-provenance block's source row (OQ4: the `admin`
  // origin label is this block, not per-rule). Optional: absent = the env
  // fallback provenance (nulls) like the network-policy GET.
  networkPolicyStore?: NetworkPolicyStore;
  // The gateway slice; absent (DB-free/route-only app) = the chunks and
  // audit sections degrade to `[]` — the panel still renders the composed
  // policy and the override.
  drafts?: PolicyReportGateway;
  // #92 — the attached shared providers' declared hosts for one agent (the
  // report's own comment pins provenance parity with the create compose).
  // Optional like `drafts`: absent = no shared hosts in the compose.
  // Production ALWAYS wires it (index.ts derives it from the shared
  // registry store — review r1 H1: an unwired producer made the report
  // under-report egress and the #171 guard under-count rules).
  listSharedProviderHosts?: (agentId: string) => Promise<readonly string[]>;
  // #177 — the relayed credentials' declared hosts for one agent (the
  // report's own comment pins provenance parity with the create compose
  // and the effective-policy report). Optional like `listSharedProviderHosts`:
  // absent = no credential hosts in the compose. Production ALWAYS wires
  // it (index.ts derives it through `deriveCredentialHosts`).
  listCredentialHosts?: (agentId: string) => Promise<readonly string[]>;
  // #354 — the harness catalog row: decides the chat-declared platform rule
  // and the console-host drop. Optional like the host producers: absent =
  // no platform rule (the route-only test app behavior).
  getHarness?: (harness: Harness) => Promise<HarnessCatalogEntry | undefined>;
  // #354 — the console's public origin (endpoint exclusivity + platform
  // rule). Optional: absent = no platform rule and no drop.
  sessionChannel?: { publicOrigin: string };
  // #514 — the stored save-point remote, so the admin report composes the
  // same push rule the create would (provenance parity).
  memoryRemote?: { get(agentId: string): Promise<{ url: string | null } | undefined> };
}

/** The free-text bound the review list uses (network-requests.ts): the
 *  proto fields are unbounded text; a runaway string must not flood the
 *  panel. The cut is INSIDE the cap with an ellipsis, and the prover
 *  verdict is never collapsed beyond this (OQ3). */
const TEXT_BOUND = 4096;

function boundText(v: string): string {
  return v.length > TEXT_BOUND ? `${v.slice(0, TEXT_BOUND - 1)}…` : v;
}

export function registerPolicyRoutes(app: FastifyInstance, deps: PolicyRouteDeps): void {
  const { store, loadAgentForUser, adminGroup, networkCeiling, envGlobalAllow } = deps;

  // 1. The composed policy report. Order: 401 (gate) → 403 `forbidden`
  //    (non-admin, requireAdmin) → 404 `agent_not_found` → 200.
  app.get<{ Params: { id: string } }>(
    '/api/admin/agents/:id/policy',
    { preHandler: app.requireAdmin, errorHandler: ERROR_HANDLER },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      let composedYaml: string;
      let hosts: readonly EffectiveNetworkHost[];
      let ceiling: AgentPolicyReport['ceiling'];
      try {
        // Same inputs as the effective-policy route (#86): one live ceiling
        // read, the agent's config, the stored approved rows — the report's
        // provenance matches what the create compose would produce.
        const config = await store.getConfig(lookup.agent.id);
        const resolved = await resolveCeiling(networkCeiling, envGlobalAllow);
        // #354 — the catalog row decides the platform rule/drop (one read,
        // inside the try: a failed read is the sanitized 502 like the rest).
        const harnessRow =
          deps.getHarness === undefined ? undefined : await deps.getHarness(lookup.agent.harness);
        const composed = composeEffectiveNetworkPolicy({
          harness: lookup.agent.harness,
          agentHosts: config.allowedHosts,
          approvedRules: await store.listApprovedNetworkRules(lookup.agent.id),
          // #92 — the attached shared providers' declared hosts: the
          // report's provenance matches the create compose (parity).
          sharedHosts:
            deps.listSharedProviderHosts === undefined
              ? []
              : await deps.listSharedProviderHosts(lookup.agent.id),
          // #177 — the relayed credentials' declared hosts: the report's
          // provenance matches the create compose and the effective-policy
          // report (parity). A failed read is the try's sanitized path.
          credentialHosts:
            deps.listCredentialHosts === undefined
              ? []
              : await deps.listCredentialHosts(lookup.agent.id),
          // #514 — the push endpoint named by the stored save-point remote.
          pushHosts: await (async (): Promise<Array<{ host: string; port: number }>> => {
            const remote = await deps.memoryRemote?.get(lookup.agent.id);
            const endpoint =
              remote?.url === null || remote?.url === undefined
                ? undefined
                : memoryRemotePushEndpoint(remote.url);
            return endpoint === undefined ? [] : [endpoint];
          })(),
          globalAllow: resolved.globalAllow,
          globalBlock: resolved.globalBlock,
          // #354 — the platform console-channel rule for a chat-declared
          // harness; every non-platform source naming the console host is
          // dropped with a warn.
          sessionChannel:
            deps.sessionChannel === undefined
              ? undefined
              : {
                  publicOrigin: deps.sessionChannel.publicOrigin,
                  chatDeclared: harnessRow !== undefined && isChatCatalogDeclared(harnessRow),
                },
          // #171: a stored row the composer cannot represent is dropped
          // with a warn (agent + host) instead of failing the report.
          onDroppedRule: (drop) =>
            req.log.warn(
              {
                agentId: lookup.agent.id,
                host: drop.host,
                port: drop.port,
                reason: drop.reason,
              },
              'agent policy report: network rule dropped',
            ),
        });
        hosts = composed.network.hosts;
        // One dialect (OQ2): the composed fs/landlock block rendered
        // camelCase, plus the composer's network_policies map in the same
        // shape the gateway mapper emits (`composeNetworkPolicies` — the
        // camelCase proto field names). Never an override's YAML: the
        // report shows what the create request WOULD carry.
        composedYaml = serializeComposedPolicyYaml({
          ...composeAgentPolicy({}),
          networkPolicies: composeNetworkPolicies(composed.network.rules),
        });
        // OQ4 — the `admin` origin label is the ceiling-provenance block:
        // the effective #91 state, `updatedBy`/`updatedAt` null while the
        // deployment default is in effect.
        const row = deps.networkPolicyStore ? await deps.networkPolicyStore.get() : undefined;
        ceiling =
          row !== undefined
            ? {
                mode: row.mode,
                allowedHosts: row.allowedHosts,
                blockedHosts: row.blockedHosts,
                updatedBy: row.updatedBy,
                updatedAt: row.updatedAt,
                source: 'database' as const,
              }
            : {
                mode: resolved.globalAllow[0] === '*' ? ('open' as const) : ('allowlist' as const),
                allowedHosts: resolved.globalAllow[0] === '*' ? [] : [...resolved.globalAllow],
                blockedHosts: [...resolved.globalBlock],
                updatedBy: null,
                updatedAt: null,
                source: 'env' as const,
              };
      } catch (err) {
        // Fail-loud composition (a stored wildcard host, a cold ceiling
        // read) — sanitized 502, cause logged, never the error text (the
        // effective-policy precedent, agents/routes.ts).
        req.log.error({ agentId: lookup.agent.id, err }, 'agent policy report: composition failed');
        return reply.code(502).send({
          error: {
            code: 'agent_runtime_failed',
            message: 'the agent runtime operation failed',
          },
        });
      }
      // Gateway-sourced sections: the approved chunks' prover verdicts
      // (statusFilter 'approved') and the decision history. ANY gateway
      // failure degrades BOTH to `[]` with one warn and still 200s — the
      // report's composed half stays authoritative. `not_found` (a stopped
      // or vanished sandbox) is the quiet empty case.
      let chunks: AgentPolicyReport['chunks'] = [];
      let audit: PolicyAuditEntry[] = [];
      const drafts = deps.drafts;
      if (drafts !== undefined) {
        try {
          const [policy, history] = await Promise.all([
            drafts.getDraftPolicy(lookup.agent.sandboxName, { statusFilter: 'approved' }),
            drafts.getDraftHistory(lookup.agent.sandboxName),
          ]);
          chunks = policy.chunks
            .filter((c) => c.validationResult !== '')
            .map((c) => ({
              chunkId: c.chunkId,
              ruleName: c.ruleName,
              validationResult: boundText(c.validationResult),
            }));
          // The audit join (H2 fix): the gateway history is the RPC
          // corroboration (when/what); the console's approved-rule rows are
          // authoritative for WHO (`approved_by`, migration 007). A history
          // entry with no console row keeps `approvedBy: null`.
          const consoleRows = await store.listApprovedRuleAudit(lookup.agent.id);
          const byChunk = new Map(consoleRows.map((r) => [r.chunkId, r]));
          audit = history.map(
            (entry: DraftHistoryEntryView): PolicyAuditEntry => ({
              eventTime: entry.eventTime,
              eventType: entry.eventType,
              description: boundText(entry.description),
              chunkId: entry.chunkId,
              approvedBy: byChunk.get(entry.chunkId)?.approvedBy ?? null,
            }),
          );
        } catch (err) {
          chunks = [];
          audit = [];
          req.log.warn(
            { agentId: lookup.agent.id, sandbox: lookup.agent.sandboxName, err },
            'agent policy report: gateway history read failed; degrading chunks and audit',
          );
        }
      }
      const overrideRow = await store.getPolicyOverride(lookup.agent.id);
      const report: AgentPolicyReport = {
        composedYaml,
        hosts,
        ceiling,
        override:
          overrideRow === undefined
            ? null
            : {
                rawYaml: overrideRow.rawYaml,
                createdBy: overrideRow.createdBy,
                updatedAt: overrideRow.updatedAt,
              },
        audit,
        chunks,
      };
      return reply.code(200).send(report);
    },
  );

  // 2. Store the override — parse+validate at the boundary (the fixed
  //    400 `invalid_policy_override` reasons from the pure validator),
  //    store, answer. NO gateway call, no live apply: the override lands
  //    at the agent's next recreate.
  app.put<{ Params: { id: string }; Body: unknown }>(
    '/api/admin/agents/:id/policy-override',
    { preHandler: app.requireAdmin, errorHandler: ERROR_HANDLER },
    async (req, reply) => {
      const lookup = await loadAgentForUser(req, req.params.id, { requireOwner: false });
      if (!lookup.ok) {
        return reply.code(lookup.status).send(lookup.body);
      }
      const body = req.body;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return reply.code(400).send({
          error: {
            code: 'invalid_body',
            message: 'request body must be a JSON object',
          },
        });
      }
      const yamlField = (body as Record<string, unknown>).yaml;
      if (typeof yamlField !== 'string') {
        return reply.code(400).send({
          error: { code: 'invalid_policy_override', message: 'yaml must be a string' },
        });
      }
      const parsed = parsePolicyOverrideYaml(yamlField);
      if (!parsed.ok) {
        return reply.code(400).send({
          error: { code: 'invalid_policy_override', message: parsed.reason },
        });
      }
      // Belt-and-braces re-validation through the typed lens (the same
      // function the create path's read-back uses) — the parse result is
      // already valid; this guards a future drift between the two paths.
      const revalidated = validatePolicyOverride(parsed.value);
      if (!revalidated.ok) {
        return reply.code(400).send({
          error: { code: 'invalid_policy_override', message: revalidated.reason },
        });
      }
      const caller = callerFromRequest(req, adminGroup);
      await store.putPolicyOverride({
        agentId: lookup.agent.id,
        rawYaml: serializeOverrideYaml(parsed.value),
        createdBy: caller.sub,
      });
      auditWrite(req, AUDIT_EVENTS.policyOverrideUpdate, { agentId: lookup.agent.id });
      return reply.code(200).send({ saved: true });
    },
  );
}
