// #193 (M14 groundwork G1) — the ONE live-apply composition expression,
// extracted from the config PUT (`routes.ts` pre-#193 closure) so the
// revoke route recomposes through the identical inputs: fresh ceiling,
// harness, the agent's hosts (a caller override or the stored config), the
// approved rows, the attached shared providers' declared hosts, and the
// #171 onDroppedRule warn. `credentialHosts` is deliberately absent (#177):
// the live apply never composes a credential-declared host into a rule.
//
// The returned object has exactly four entries — `compose`, `apply`,
// `locked`, `andApply` — and #192 is the next consumer (`andApply` per
// agent, with the optional per-call `{ lockWaitMs }` override landed: an
// incident push must not queue 30 s behind a lifecycle holder per agent);
// the names are pinned by #192's spec. Extend additively, never rename.
//
// Lock discipline (#179, agent-lock.ts): the primitive is NON-REENTRANT.
// `locked` is the holder-callee (the caller already holds
// `withAgentLock(agentId)` and this entry never acquires it); `andApply`
// is the lock-acquiring entry for callers that hold nothing. A route that
// holds the lock and calls `andApply` deadlocks until the wait bound
// expires.
import {
  type Agent,
  type AgentStatus,
  type EffectivePolicy,
  type Harness,
  type HarnessCatalogEntry,
  isChatCatalogDeclared,
  memoryRemotePushEndpoint,
  type NetworkPolicyRule,
} from '@agents-jukebox/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { SharedRegistryStore } from '../admin/index.js';
import { composeEffectiveNetworkPolicy } from '../policy/network.js';
import { type NetworkCeilingProvider, resolveCeiling } from '../policy/network-ceiling.js';
import { withAgentLock } from './agent-lock.js';
import type { AgentRuntime } from './runtime.js';
import type { AgentStore } from './store.js';

/** The composer's output (unchanged shape; the config PUT's `composed`). */
export type ComposedPolicy = Omit<EffectivePolicy, 'harness' | 'apply'> & { harness: Harness };

export interface RecomposeDeps {
  store: Pick<AgentStore, 'getAgentWithShares' | 'getConfig' | 'listApprovedNetworkRules'>;
  runtime: Pick<AgentRuntime, 'statusOf' | 'applyNetworkPolicy'>;
  networkGlobalAllow: readonly string[];
  networkCeiling?: NetworkCeilingProvider;
  sharedRegistry?: SharedRegistryStore;
  // #354 — the harness catalog row (chat declaration) and the console's
  // public origin: together they emit the platform rule and drop every
  // non-platform console-host source. Optional like `sharedRegistry`:
  // absent = pre-#354 composition (byte-identical).
  getHarness?: (harness: Harness) => Promise<HarnessCatalogEntry | undefined>;
  sessionChannel?: { publicOrigin: string };
  // #514 — the stored save-point remote: the live apply must keep the push
  // endpoint's rule when the owner sets a remote on a running agent (and
  // when any other recompose runs afterwards, since the apply replaces the
  // whole policy). Optional = pre-#514 composition.
  memoryRemote?: { get(agentId: string): Promise<{ url: string | null } | undefined> };
  // The route's resolved bound (routes.ts `lockWaitMs`): the same value the
  // route-layer spans use, so `andApply` waits exactly as long.
  lockWaitMs: number;
}

export type ApplyOutcome =
  | { kind: 'applied'; status: AgentStatus; composed: ComposedPolicy }
  | { kind: 'not-running'; status: AgentStatus; composed: ComposedPolicy }
  | { kind: 'apply-failed'; status: 'running'; composed: ComposedPolicy; error: unknown };

export type RecomposeOutcome = { kind: 'not-found' } | ApplyOutcome;

/** G1's contract — the four entries every consumer may rely on (#192
 *  extends it additively, never renames). Named so consumers import this
 *  type instead of deriving it from the factory. */
export interface Recompose {
  compose(
    log: FastifyBaseLogger,
    op: string,
    agent: Agent,
    opts?: { allowedHosts?: readonly string[] },
  ): Promise<ComposedPolicy>;
  apply(
    log: FastifyBaseLogger,
    op: string,
    agent: Agent,
    composed: ComposedPolicy,
  ): Promise<ApplyOutcome>;
  locked(log: FastifyBaseLogger, op: string, agentId: string): Promise<RecomposeOutcome>;
  andApply(
    log: FastifyBaseLogger,
    op: string,
    agentId: string,
    // #192 — the per-call wait override (an incident push narrows the wait);
    // absent = `deps.lockWaitMs`, exactly as before.
    opts?: { lockWaitMs?: number },
  ): Promise<RecomposeOutcome>;
}

// Moved from routes.ts (#80): a status-projection failure degrades to
// `error` and logs a warn — never a 5xx for a read that has an honest
// degraded answer. The caller supplies the request-scoped logger.
export async function statusOfOrDegraded(
  log: FastifyBaseLogger,
  runtime: Pick<AgentRuntime, 'statusOf'>,
  agent: Agent,
): Promise<AgentStatus> {
  try {
    return await runtime.statusOf(agent);
  } catch (err) {
    log.warn({ agentId: agent.id, err }, 'agent status: projection failed; reporting error');
    return 'error';
  }
}

export function createRecompose(deps: RecomposeDeps): Recompose {
  async function compose(
    log: FastifyBaseLogger,
    op: string,
    agent: Agent,
    opts?: { allowedHosts?: readonly string[] },
  ): Promise<ComposedPolicy> {
    // #91 — the live ceiling (TTL provider over the admin-saved row), read
    // before every composition: a cold provider failure propagates and the
    // caller answers its sanitized 502 with nothing persisted or applied.
    const ceiling = await resolveCeiling(deps.networkCeiling, deps.networkGlobalAllow);
    // #354 — the chat declaration decides the platform rule/drop. A failed
    // read propagates like the ceiling read (the caller's sanitized 502).
    const harnessRow =
      deps.getHarness === undefined ? undefined : await deps.getHarness(agent.harness);
    const remote =
      deps.memoryRemote === undefined ? undefined : await deps.memoryRemote.get(agent.id);
    const pushEndpoint =
      remote?.url === null || remote?.url === undefined
        ? undefined
        : memoryRemotePushEndpoint(remote.url);
    return composeEffectiveNetworkPolicy({
      harness: agent.harness,
      agentHosts: opts?.allowedHosts ?? (await deps.store.getConfig(agent.id)).allowedHosts,
      // #111: the stored approved rows — the curated setPolicy REPLACES the
      // whole policy, so a live apply composed without them would wipe every
      // approved rule off a running sandbox.
      approvedRules: await deps.store.listApprovedNetworkRules(agent.id),
      // #92: the attached shared providers' declared hosts — REQUIRED here
      // for the same replace-the-whole-policy reason.
      sharedHosts:
        deps.sharedRegistry === undefined
          ? []
          : (await deps.sharedRegistry.listAttachedSharedProviders(agent.id)).flatMap(
              (provider) => provider.hosts,
            ),
      // #514 — the push endpoint rides every live apply (the apply replaces
      // the whole policy, so dropping it would break the next push).
      ...(pushEndpoint === undefined ? {} : { pushHosts: [pushEndpoint] }),
      globalAllow: ceiling.globalAllow,
      globalBlock: ceiling.globalBlock,
      // #354 — platform rule + console-host drop, matching the create
      // compose (endpoint exclusivity).
      ...(deps.sessionChannel === undefined
        ? {}
        : {
            sessionChannel: {
              publicOrigin: deps.sessionChannel.publicOrigin,
              chatDeclared: harnessRow !== undefined && isChatCatalogDeclared(harnessRow),
            },
          }),
      // #171: a stored row the composer cannot represent is dropped with a
      // warn (agent + host) instead of failing the live apply. `op` keeps
      // the line attributable to its caller; #354 also drops console-host
      // sources through this seam.
      onDroppedRule: (drop) =>
        log.warn(
          { agentId: agent.id, host: drop.host, port: drop.port, reason: drop.reason },
          `${op}: network rule dropped`,
        ),
    });
  }

  async function apply(
    log: FastifyBaseLogger,
    op: string,
    agent: Agent,
    composed: ComposedPolicy,
  ): Promise<ApplyOutcome> {
    const status = await statusOfOrDegraded(log, deps.runtime, agent);
    if (status !== 'running') {
      // No live apply for off/stopped/starting/stopping/error — the caller
      // maps the honest pending signal from the returned status.
      return { kind: 'not-running', status, composed };
    }
    try {
      await deps.runtime.applyNetworkPolicy(agent, composed.network.rules);
    } catch (error) {
      // Log the cause once here (CWE-209: callers answer a fixed body) and
      // return it — a gateway failure is never thrown from this entry.
      log.error({ agentId: agent.id, op, err: error }, `${op}: live network policy apply failed`);
      return { kind: 'apply-failed', status: 'running', composed, error };
    }
    // #179 (D2 variant b): the approval path mutates approved rows WITHOUT
    // this lock, so an approval landing between the compose and the apply
    // would leave the sandbox without it (the wipe direction — approvals
    // only ADD rows). Re-read + re-compose + compare against the rules just
    // applied; on drift re-apply, bounded at 2 extra iterations. The
    // recompose uses the STORED hosts: for the PUT that equals the parsed
    // override because `apply` runs after `replaceConfig`, and the revoke
    // composes from stored hosts anyway. Residual: an approval inside the
    // final round-trip (or any in-loop failure) converges on the next
    // recreate/PUT — the same one-round-trip class #171 documents; no
    // pending signal is suppressed either way.
    let appliedRules: readonly NetworkPolicyRule[] = composed.network.rules;
    let driftPersisted = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      let recomposed: ComposedPolicy;
      try {
        recomposed = await compose(log, op, agent);
      } catch (err) {
        log.error(
          { agentId: agent.id, op, err },
          `${op}: approval-drift recompose failed; the next recreate converges`,
        );
        driftPersisted = false;
        break;
      }
      // Plain stringify equality: the composer's output is deterministic
      // (stable order), so no createHash is needed.
      if (JSON.stringify(recomposed.network.rules) === JSON.stringify(appliedRules)) {
        driftPersisted = false;
        break;
      }
      try {
        await deps.runtime.applyNetworkPolicy(agent, recomposed.network.rules);
      } catch (err) {
        log.error(
          { agentId: agent.id, op, err },
          `${op}: approval-drift re-apply failed; the next recreate converges`,
        );
        driftPersisted = false;
        break;
      }
      appliedRules = recomposed.network.rules;
      driftPersisted = true;
    }
    if (driftPersisted) {
      log.warn(
        { agentId: agent.id, op },
        `${op}: approval drift persisted after re-applies; the next recreate converges`,
      );
    }
    return { kind: 'applied', status, composed };
  }

  async function locked(
    log: FastifyBaseLogger,
    op: string,
    agentId: string,
  ): Promise<RecomposeOutcome> {
    // The mandatory in-lock re-check: the caller's authorization read may
    // predate a concurrent delete's commit. A vanished agent is
    // `not-found`, never a second auth pass.
    const fresh = await deps.store.getAgentWithShares(agentId);
    if (fresh === undefined) {
      return { kind: 'not-found' };
    }
    // Stored hosts: the config document is unchanged by a revoke.
    const composed = await compose(log, op, fresh.agent);
    return apply(log, op, fresh.agent, composed);
  }

  return {
    compose,
    apply,
    locked,
    // Lock-free callers only (#192's admin sweep). Never call this from a
    // route that already holds the same key — the primitive is
    // non-reentrant.
    andApply: (log, op, agentId, opts) =>
      withAgentLock(agentId, opts?.lockWaitMs ?? deps.lockWaitMs, () => locked(log, op, agentId)),
  };
}
