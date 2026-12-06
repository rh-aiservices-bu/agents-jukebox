// Idle stop (#374, M26 26.3; ADR-018 amendment): the reconciler loop's third
// path, beside the lifecycle step and #373's session-host supervision. Every
// RECONCILE_IDLE_INTERVAL_MS the loop sweeps the agents whose durable row says
// running/current-generation/not-errored, decides per agent from one catalog
// read and the stored evidence, publishes the visible warning (`idle_stop_at`)
// and, when the deadline is reached and both holds are clear, writes the
// stopped intent as a SYSTEM actor through the guarded `setDesiredState`.
//
// The rule is pure and fully unit-testable (`effectiveIdleMinutes`,
// `idleSinceOf`, `decideIdleStop`); the sweep shell reads/writes only through
// the stores and the runtime's two bounded reads. No lease (the evidence read
// is read-only; the guarded intent re-checks the volatile conditions under
// the agents row lock), no gateway call except the hold read, and that only
// once per agent when the deadline is due. Invariant 3: logs carry the agent
// id, a code and counts only — never a hold value or hold content.
import type { AgentStatus, Harness } from '@agents-jukebox/shared';

import type { QuotasStore } from '../admin/store.js';
import {
  type AgentIdleClass,
  type AgentRuntime,
  AgentRuntimeError,
  projectAgentStatus,
} from '../agents/runtime.js';
import type { AgentRuntimeStore, LifecycleActor } from '../db/stores/agent-runtime-store.js';
import type { IdleCandidate, IdleStore } from '../db/stores/idle-store.js';
import type { TermAttachments } from '../term/attachments.js';
import type { ReconcileLogger } from './loop.js';

export const RECONCILE_IDLE_INTERVAL_MS = 30_000;

/** #374 fix r1 — the delivered-prompt grace: a prompt the host ACKED within
 *  two sweeps of the commit blocks the stop. The ack (`delivered_at`) lands
 *  a channel round-trip before the turn's first `working` status event, so
 *  without it the guarded stop can kill a just-delivered turn. Two sweeps
 *  keep the grace at least one full cadence wide; the bound stops a host
 *  that acked and then died from pinning the agent running forever. */
export const IDLE_PROMPT_GRACE_MS = 2 * RECONCILE_IDLE_INTERVAL_MS;

export interface IdleEvidence {
  sessionState: string | null;
  reportedState: string | null;
  manifestState: string | null;
  lastActivityAt: Date | null;
  terminalAttached: boolean;
  pendingPermission: boolean;
  undeliveredPrompt: boolean;
}

/** #374 — admin value, shortened only by an offering (D5). An offering can
 *  never disable, extend or outlive policy. */
export function effectiveIdleMinutes(adminMinutes: number, offeringMinutes: number | null): number {
  if (adminMinutes <= 0) {
    return 0;
  }
  if (offeringMinutes === null || offeringMinutes <= 0) {
    return adminMinutes;
  }
  return Math.min(adminMinutes, offeringMinutes);
}

/** The idle-since stamp, or undefined when any condition is not idle (D4).
 *  `last_activity_at` is the shared state-word-change stamp — a lower bound
 *  on the true idle age (the rule may stop late, never early). */
export function idleSinceOf(className: AgentIdleClass, evidence: IdleEvidence): Date | undefined {
  if (className === 'web') {
    return undefined;
  }
  if (evidence.terminalAttached || evidence.pendingPermission || evidence.undeliveredPrompt) {
    return undefined;
  }
  const stampFor = (state: string | null): Date | undefined =>
    state === 'idle' && evidence.lastActivityAt !== null ? evidence.lastActivityAt : undefined;
  if (className === 'chat') {
    // Chat: the session tier only. A cleared tier (channel down) is not
    // evidence — no stop.
    return stampFor(evidence.sessionState);
  }
  // Terminal: a non-null session tier still wins (a stray host's live tier
  // must block); otherwise the M12 tiers with the resolver's precedence
  // (`reported` first, then `manifest`), without aging: a stale
  // working/blocked blocks, a stale idle counts, a null/absent row is not
  // evidence.
  if (evidence.sessionState !== null) {
    return stampFor(evidence.sessionState);
  }
  if (evidence.reportedState !== null) {
    return stampFor(evidence.reportedState);
  }
  if (evidence.manifestState !== null) {
    return stampFor(evidence.manifestState);
  }
  return undefined;
}

export type IdleAction = 'none' | 'wait' | 'hold' | 'stop';
export interface IdleDecision {
  action: IdleAction;
  idleStopAt: Date | null;
}

/** The whole timing contract (pure):
 *  - class web or period 0 or no idleSince -> none/null;
 *  - now < idleSince + period -> wait at that deadline;
 *  - keepRunningUntil > now -> wait at the switch expiry;
 *  - holdUntil > now -> hold at the hold expiry;
 *  - otherwise stop, null. Exactly at the deadline -> stop. */
export function decideIdleStop(input: {
  now: Date;
  className: AgentIdleClass;
  periodMinutes: number;
  idleSince: Date | undefined;
  keepRunningUntil: Date | null;
  holdUntil: Date | null;
}): IdleDecision {
  if (input.className === 'web' || input.periodMinutes <= 0 || input.idleSince === undefined) {
    return { action: 'none', idleStopAt: null };
  }
  const nowMs = input.now.getTime();
  const deadline = new Date(input.idleSince.getTime() + input.periodMinutes * 60_000);
  if (nowMs < deadline.getTime()) {
    return { action: 'wait', idleStopAt: deadline };
  }
  if (input.keepRunningUntil !== null && input.keepRunningUntil.getTime() > nowMs) {
    return { action: 'wait', idleStopAt: input.keepRunningUntil };
  }
  if (input.holdUntil !== null && input.holdUntil.getTime() > nowMs) {
    return { action: 'hold', idleStopAt: input.holdUntil };
  }
  return { action: 'stop', idleStopAt: null };
}

export interface IdleSweepDeps {
  store: Pick<IdleStore, 'listIdleCandidates' | 'setDeadline'>;
  runtime: Pick<AgentRuntime, 'idleClass' | 'readIdleHold'>;
  intents: Pick<AgentRuntimeStore, 'setDesiredState'>;
  quotas: Pick<QuotasStore, 'getQuotas'>;
  attachments: Pick<TermAttachments, 'count' | 'lastDetachedAt'>;
  audit: (fields: { agentId: string; status: AgentStatus }) => void;
  log: ReconcileLogger;
  attemptBound: number; // RECONCILE_MAX_ATTEMPTS
  now?: () => Date;
}

export interface IdleSweepResult {
  candidates: number;
  stopped: number;
  waiting: number;
  held: number;
  cleared: number;
  failed: number;
}

export interface IdleStopSweeper {
  sweep(): Promise<IdleSweepResult>;
}

/** The error's fixed code — never its message (invariant 3). */
function codeOf(err: unknown): string | undefined {
  return err instanceof AgentRuntimeError ? err.code : undefined;
}

export function createIdleStopSweeper(deps: IdleSweepDeps): IdleStopSweeper {
  // Process-local: a restart forgets cached holds (safe — each due agent is
  // re-read once), and the map only ever holds FUTURE expiries.
  const holdCache = new Map<string, number>();

  return {
    async sweep(): Promise<IdleSweepResult> {
      const result: IdleSweepResult = {
        candidates: 0,
        stopped: 0,
        waiting: 0,
        held: 0,
        cleared: 0,
        failed: 0,
      };
      // A failed quotas read or candidate list throws out of the sweep: the
      // loop logs it and the next tick retries (D14). These are not
      // per-candidate failures.
      const quotas = await deps.quotas.getQuotas();
      const candidates = await deps.store.listIdleCandidates(deps.attemptBound);
      result.candidates = candidates.length;
      const classByHarness = new Map<string, AgentIdleClass>();
      const classOf = async (harness: Harness): Promise<AgentIdleClass> => {
        const cached = classByHarness.get(harness);
        if (cached !== undefined) {
          return cached;
        }
        const resolved = await deps.runtime.idleClass(harness);
        classByHarness.set(harness, resolved);
        return resolved;
      };

      for (const candidate of candidates) {
        try {
          const outcome = await evaluate(
            candidate,
            classOf,
            quotas.idleStopMinutes,
            quotas.idleStopTerminalMinutes,
          );
          if (outcome !== undefined) {
            result[outcome] += 1;
          }
        } catch (err) {
          // One per-candidate failure never fails the sweep (D14).
          result.failed += 1;
          deps.log.warn(
            `reconciler: idle sweep candidate failed (${codeOf(err) ?? 'unexpected_error'})`,
            { agentId: candidate.agentId },
          );
        }
      }

      if (result.candidates > 0) {
        deps.log.info(
          `reconciler: idle sweep (candidates ${result.candidates}, stopped ${result.stopped}, ` +
            `waiting ${result.waiting}, held ${result.held}, cleared ${result.cleared}, ` +
            `failed ${result.failed})`,
        );
      }
      return result;
    },
  };

  /** Counts one outcome label for the sweep, or undefined for the guarded
   *  write's benign `committed: false` (evidence moved; no line, no count). */
  async function evaluate(
    candidate: IdleCandidate,
    classOf: (harness: Harness) => Promise<AgentIdleClass>,
    chatMinutes: number,
    terminalMinutes: number,
  ): Promise<keyof IdleSweepResult | undefined> {
    const now = deps.now?.() ?? new Date();
    const className = await classOf(candidate.harness);
    const periodMinutes = effectiveIdleMinutes(
      className === 'chat' ? chatMinutes : terminalMinutes,
      candidate.offeringIdleStopMinutes,
    );
    const attached = deps.attachments.count(candidate.agentId) > 0;
    const lastDetach = deps.attachments.lastDetachedAt(candidate.agentId);
    let since: Date | undefined = idleSinceOf(className, {
      sessionState: candidate.sessionState,
      reportedState: candidate.reportedState,
      manifestState: candidate.manifestState,
      lastActivityAt: candidate.lastActivityAt,
      terminalAttached: attached,
      pendingPermission: candidate.hasPendingPermission,
      undeliveredPrompt: candidate.hasUndeliveredPrompt,
    });
    if (since !== undefined && lastDetach !== undefined && lastDetach.getTime() > since.getTime()) {
      since = lastDetach;
    }
    const keepRunningUntil =
      candidate.keepRunningUntil !== null && candidate.keepRunningUntil.getTime() > now.getTime()
        ? candidate.keepRunningUntil
        : null;

    const pre = decideIdleStop({
      now,
      className,
      periodMinutes,
      idleSince: since,
      keepRunningUntil,
      holdUntil: null,
    });
    if (pre.action !== 'stop') {
      await deps.store.setDeadline(candidate.agentId, pre.idleStopAt);
      return pre.idleStopAt !== null ? 'waiting' : 'cleared';
    }

    // The deadline is due: read the agent-side hold — the sweep's ONE
    // gateway call, once per agent per hold. A read failure defers (fails
    // closed for the stop): the warning deadline is mirrored and the next
    // sweep retries.
    let holdUntil: Date | null = null;
    const cached = holdCache.get(candidate.agentId);
    if (cached !== undefined) {
      if (cached > now.getTime()) {
        holdUntil = new Date(cached);
      } else {
        holdCache.delete(candidate.agentId);
      }
    }
    if (holdUntil === null && !holdCache.has(candidate.agentId)) {
      try {
        const read = await deps.runtime.readIdleHold(candidate.agentId);
        holdUntil = read ?? null;
      } catch (err) {
        deps.log.warn(`reconciler: idle hold read failed (${codeOf(err) ?? 'unexpected_error'})`, {
          agentId: candidate.agentId,
        });
        await deps.store.setDeadline(candidate.agentId, pre.idleStopAt);
        return 'failed';
      }
      if (holdUntil !== null) {
        holdCache.set(candidate.agentId, holdUntil.getTime());
      }
    }
    const post = decideIdleStop({
      now,
      className,
      periodMinutes,
      idleSince: since,
      keepRunningUntil,
      holdUntil,
    });
    if (post.action === 'hold') {
      await deps.store.setDeadline(candidate.agentId, post.idleStopAt);
      return 'held';
    }

    const actor: LifecycleActor = { type: 'system', reason: 'idle' };
    const stopped = await deps.intents.setDesiredState(candidate.agentId, 'stopped', actor, {
      idleSince: since as Date,
      // #374 fix r1 — the volatile evidence the sweep's snapshot cannot
      // cover: a prompt acked since the read (the turn's first `working`
      // event may not have landed yet) and a terminal attached during the
      // hold exec. The store re-checks both under the agents row lock;
      // either one aborts the write and the next sweep re-decides.
      promptGraceSince: new Date(now.getTime() - IDLE_PROMPT_GRACE_MS),
      attached: () => deps.attachments.count(candidate.agentId) > 0,
    });
    if (stopped === undefined) {
      return 'failed';
    }
    if (!stopped.committed) {
      // The evidence moved under the lock: nothing written, no audit line;
      // the next sweep re-decides. Mirror the deadline for the UI.
      await deps.store.setDeadline(candidate.agentId, pre.idleStopAt);
      return undefined;
    }
    holdCache.delete(candidate.agentId);
    deps.audit({ agentId: candidate.agentId, status: projectAgentStatus(stopped) });
    return 'stopped';
  }
}
