// #192 (M14) — the admin-save live ceiling push: one PUT of the global
// network policy recomposes the effective policy for every RUNNING agent
// through the ONE composition expression (`agents/recompose.ts`, G1's
// `andApply`) and reports one outcome per candidate before the route
// answers. The admin save is the ONLY trigger: no retry, no timer, no
// queue, no detached promise — `runPolicyPush` resolves only after every
// STARTED push settles.
//
// Candidate selection is one status sweep plus the exported projection
// (`projectAgentStatus`), never a second phase mapping (`countActiveAgents`
// precedent). The sweep rides the #183 cache, so a WARM failure serves the
// last-known map (≤ STATUS_MAP_TTL_MS = 3 s) — accepted: an agent started
// concurrently with the save can be missing from a ≤3 s stale sweep, and
// if its create compose also read the pre-invalidate ceiling it runs the
// old rules until its next apply. Same one-round-trip class as #169/#179;
// the report does not name it. A COLD sweep failure is `unavailable`: no
// compose call is made at all.
//
// Two independent bounds stop STARTING new pushes; whichever trips first
// wins: the count (`maxAgents`) and the wall clock (`budgetMs`, measured
// through the injectable `now`). The unattempted tail is reported
// `skipped` with the bound that stopped it — never silently dropped. The
// `route.timeoutSeconds` arithmetic (values.yaml) owns the wall clock:
// `budgetMs` bounds STARTS, not completion, and one started attempt can
// run ~47 s (~107 s if both approval-drift re-apply rounds fire).
//
// Per-agent isolation: one try/catch per candidate, so a throw never
// aborts the pool. `failed` is the only outcome that writes — the honest
// `restartRequired` signal (the config-PUT failed-live-apply precedent);
// `busy` / `gone` / `not_running` write nothing (the concurrent holder
// converges, a vanished or stopped agent needs no push).
//
// CWE-209: report entries carry ids, names and outcome codes only — never
// a gateway/SDK message. Causes are logged server-side once per failure.
import type { Agent } from '@agents-jukebox/shared';
import type { FastifyBaseLogger } from 'fastify';
import { AgentLockWaitTimeoutError } from '../agents/agent-lock.js';
import type { RecomposeOutcome } from '../agents/recompose.js';
import { AgentRuntimeError, projectAgentStatus } from '../agents/runtime.js';
import type { SandboxSummary } from '../gateway/client.js';

// The pool's width (hand-rolled, no p-limit — the DRAFT_READ_CONCURRENCY
// precedent): N workers pull from the sorted candidate list so one save
// never fires one compose+apply per running agent at once. Exported for
// the unit test.
export const POLICY_PUSH_CONCURRENCY = 4;

// The per-candidate lock-wait override: an incident push must not queue
// 30 s behind a lifecycle holder per agent. A busy agent is reported and
// skipped — it converges through the holder: a config save re-composes
// after the invalidate (its drift re-apply picks the new ceiling up), and
// a create/recreate composes the ceiling inside its own composition. A
// start of an existing stopped sandbox composes nothing, but such an
// agent was not running at the sweep, so it is never a candidate.
// Two narrow non-converging windows remain, both reported `busy`:
// (a) a create/recreate holder whose ceiling read predated the
// invalidate, and (b) a config-save holder whose drift re-apply failed —
// each keeps the old rules until its next create/recreate/config save
// (the one-round-trip class of #169/#179). Separately, a failed ceiling
// refresh after the invalidate serves the last-known (pre-save) ceiling
// for up to the 15 s TTL while this report may say `applied`; the next
// compose converges (the #91 warm-serve semantics).
export const POLICY_PUSH_LOCK_WAIT_MS = 2_000;

export type PolicyPushOutcome = 'applied' | 'failed' | 'busy' | 'gone' | 'not_running' | 'skipped';

export interface PolicyPushAgentOutcome {
  id: string;
  name: string;
  outcome: PolicyPushOutcome;
  // `failed`: how the push failed; `skipped`: which bound stopped it.
  code?: 'compose' | 'apply' | 'cap' | 'budget';
}

export interface PolicyPushReport {
  status: 'complete' | 'partial' | 'unavailable';
  // Running agents found by the sweep (0 when unavailable).
  candidates: number;
  applied: number;
  // === candidates - applied === agents.filter(o => o.outcome !== 'applied').length
  notApplied: number;
  // A cap/budget skip exists.
  truncated: boolean;
  // EVERY candidate in agent-id order, the unattempted tail included.
  agents: PolicyPushAgentOutcome[];
}

export interface PolicyPushDeps {
  // AgentStore['listAllAgents'], called with NO limit.
  listAllAgents(): Promise<Agent[]>;
  // AgentStore['bumpConfigVersion'] — the `failed` outcome's only write.
  bumpConfigVersion(id: string): Promise<unknown>;
  // AgentRuntime['statusMap'] — ONE gateway sweep for the whole push.
  statusMap(): Promise<Map<string, SandboxSummary>>;
  // G1 (#193): the lock-acquiring recompose+apply entry. The op string is
  // bound at the wiring site; the optional wait override is #192's additive
  // extension to G1.
  recomposeAndApply(
    log: FastifyBaseLogger,
    agentId: string,
    opts?: { lockWaitMs?: number },
  ): Promise<RecomposeOutcome>;
  // networkPolicyPushMaxAgents — no more than this many pushes START.
  maxAgents: number;
  // networkPolicyPushBudgetMs — no push starts after this wall clock.
  budgetMs: number;
  // The runtime's AGENT_LOCK_WAIT_TIMEOUT_MS value (the cap the override
  // narrows; absent = the same 30 s default the routes resolve).
  lockWaitMs?: number;
  // Test-injectable clock.
  now?: () => number;
}

/** The synthesized "could not list / could not push" report: zero
 *  candidates, no compose call. Also the route's net for a throw that
 *  escapes `runPolicyPush` (the save itself always lands). */
export function unavailableReport(): PolicyPushReport {
  return {
    status: 'unavailable',
    candidates: 0,
    applied: 0,
    notApplied: 0,
    truncated: false,
    agents: [],
  };
}

export async function runPolicyPush(
  deps: PolicyPushDeps & { log: FastifyBaseLogger },
): Promise<PolicyPushReport> {
  const { log } = deps;
  const now = deps.now ?? Date.now;

  // Steps 1-2: every row, ONE status sweep. A cold throw is the honest
  // "could not list" answer — no compose call is ever made.
  let agents: Agent[];
  let statuses: Map<string, SandboxSummary>;
  try {
    agents = await deps.listAllAgents();
    statuses = await deps.statusMap();
  } catch (err) {
    log.error({ err }, 'admin network policy push: agent/status sweep failed');
    return unavailableReport();
  }

  // Candidates: the exported projection over the sweep, never a second
  // phase mapping (the `countActiveAgents` precedent). Sorted by agent id
  // so the attempted prefix under a bound is deterministic.
  const candidates = agents
    .filter(
      (agent) =>
        projectAgentStatus(statuses.get(agent.sandboxName) ?? null, agent.id) === 'running',
    )
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // One slot per candidate, in id order; each worker writes its slot
  // exactly once (an attempt, or the skip that stopped it). The initial
  // value is the conservative "never attempted" shape and is overwritten
  // before the report is read.
  const outcomes: PolicyPushAgentOutcome[] = candidates.map((agent) => ({
    id: agent.id,
    name: agent.name,
    outcome: 'skipped',
    code: 'cap',
  }));

  const lockWaitMs = Math.min(deps.lockWaitMs ?? 30_000, POLICY_PUSH_LOCK_WAIT_MS);
  const startMs = now();
  let started = 0;
  let cursor = 0;

  async function bump(agent: Agent): Promise<void> {
    try {
      await deps.bumpConfigVersion(agent.id);
    } catch (err) {
      // The revoke precedent: a bump failure is logged, never rethrown —
      // the report keeps its `failed` outcome and the route still answers.
      log.error({ agentId: agent.id, err }, 'admin network policy push: bumpConfigVersion failed');
    }
  }

  async function attempt(agent: Agent): Promise<PolicyPushAgentOutcome> {
    try {
      const result = await deps.recomposeAndApply(log, agent.id, { lockWaitMs });
      switch (result.kind) {
        case 'applied':
          // A ceiling push is not a config write: no markConfigApplied,
          // `restartRequired` untouched.
          return { id: agent.id, name: agent.name, outcome: 'applied' };
        case 'not-running':
          return { id: agent.id, name: agent.name, outcome: 'not_running' };
        case 'not-found':
          return { id: agent.id, name: agent.name, outcome: 'gone' };
        case 'apply-failed':
          // Logged once inside G1's `apply`; the bump is the pending signal.
          await bump(agent);
          return { id: agent.id, name: agent.name, outcome: 'failed', code: 'apply' };
      }
    } catch (err) {
      if (err instanceof AgentLockWaitTimeoutError) {
        // The queued push was refused, never deferred; the holder
        // converges on its own — reported, never bumped.
        return { id: agent.id, name: agent.name, outcome: 'busy' };
      }
      await bump(agent);
      if (err instanceof AgentRuntimeError) {
        log.error({ agentId: agent.id, err }, 'admin network policy push: apply failed');
        return { id: agent.id, name: agent.name, outcome: 'failed', code: 'apply' };
      }
      // G1's `apply` catches gateway failures, so an escaping throw is a
      // ceiling/store/compose failure.
      log.error({ agentId: agent.id, err }, 'admin network policy push: compose failed');
      return { id: agent.id, name: agent.name, outcome: 'failed', code: 'compose' };
    }
  }

  const worker = async (): Promise<void> => {
    while (cursor < candidates.length) {
      const index = cursor;
      cursor += 1;
      const agent = candidates[index];
      if (agent === undefined) {
        return; // noUncheckedIndexedAccess guard; unreachable by the loop bound
      }
      // Both bounds are checked BEFORE a new push starts, so the
      // unattempted tail is deterministic in candidate order.
      if (started >= deps.maxAgents) {
        outcomes[index] = { id: agent.id, name: agent.name, outcome: 'skipped', code: 'cap' };
        continue;
      }
      if (now() - startMs >= deps.budgetMs) {
        outcomes[index] = { id: agent.id, name: agent.name, outcome: 'skipped', code: 'budget' };
        continue;
      }
      started += 1;
      outcomes[index] = await attempt(agent);
    }
  };
  // `Promise.all` only — the module resolves after every started push
  // settles; nothing is detached.
  await Promise.all(
    Array.from({ length: Math.min(POLICY_PUSH_CONCURRENCY, candidates.length) }, () => worker()),
  );

  let applied = 0;
  let truncated = false;
  for (const entry of outcomes) {
    if (entry.outcome === 'applied') {
      applied += 1;
    }
    if (entry.outcome === 'skipped') {
      truncated = true;
    }
  }
  const notApplied = outcomes.length - applied;
  return {
    status: notApplied === 0 ? 'complete' : 'partial',
    candidates: outcomes.length,
    applied,
    notApplied,
    truncated,
    agents: outcomes,
  };
}
