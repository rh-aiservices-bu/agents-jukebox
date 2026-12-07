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

/** #374 fix r2 — the visible-warning grace: a stop whose deadline was never
 *  published (or was published further out than this, e.g. a period
 *  shortened while the agent was idle) first republishes `idle_stop_at` at
 *  now + this and defers. Two sweeps keep the warning visible for at least
 *  one full poll of the UI before the stop commits. */
export const IDLE_WARNING_GRACE_MS = 2 * RECONCILE_IDLE_INTERVAL_MS;

/** #374 fix r4 — the stale status-word grace: a session-tier `working` /
 *  `blocked` word with NO live turn marker counts as a turn in progress only
 *  while it is this fresh. A live turn is lifecycle evidence (an open
 *  `turn_started` in this run — the newest start, not closed by a
 *  `turn_ended` of the same host incarnation), which NEVER ages: a long turn
 *  must never be stopped regardless of its prompt-delivery ACKs (acceptance:
 *  a five-minute turn under a two-minute policy). The host ends turns at the
 *  source: `turn_ended` on a recoverable prompt failure (fix r3), when the
 *  harness exits mid-turn, and, at boot, `turn_ended` reason `host_restart`
 *  for every turn another incarnation left open, stamped with that
 *  incarnation's id (fix r5/r6). Past the grace a status word left with no
 *  marker is stale and the idle clock starts at its stamp. Two sweeps keep
 *  the window at least one full cadence wide, like the prompt and warning
 *  graces. */
export const IDLE_STALE_WORD_GRACE_MS = 2 * RECONCILE_IDLE_INTERVAL_MS;

export interface IdleEvidence {
  sessionState: string | null;
  reportedState: string | null;
  manifestState: string | null;
  lastActivityAt: Date | null;
  /** #374 fix r2 — the last observed -> running transition; the chat
   *  baseline when the session tier is empty/cleared. */
  runningSince: Date | null;
  /** #374 fix r4/r6 — any session of the agent has a live turn: the newest
   *  `turn_started` in this run is not closed by a later `turn_ended` of the
   *  same host incarnation. Never aged. */
  hasActiveTurn: boolean;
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

/** #374 fix r2 — the provisioned interface declaration refines the catalog
 *  class: an offering that declares only `web` on a terminal-capable harness
 *  is web-only and exempt. A catalogue-only agent (no declaration) keeps its
 *  catalog class; an agent provisioned for terminal-only/chat-only use gets
 *  that interface's period. `chat` additionally requires the catalog/channel
 *  support the runtime classifier already gated (a non-chat class never
 *  becomes chat here). */
export function refinedIdleClass(
  catalogClass: AgentIdleClass,
  provisionedInterfaces: readonly string[] | null,
): AgentIdleClass {
  if (catalogClass === 'web' || provisionedInterfaces === null) {
    return catalogClass;
  }
  if (catalogClass === 'chat' && provisionedInterfaces.includes('chat')) {
    return 'chat';
  }
  return provisionedInterfaces.includes('terminal') ? 'terminal' : 'web';
}

/** The idle-since stamp, or undefined when any condition is not idle (D4).
 *  `last_activity_at` is the shared state-word-change stamp — a lower bound
 *  on the true idle age (the rule may stop late, never early).
 *
 *  #374 fix r2:
 *  - any session's in-progress turn blocks every class (the single
 *    `session_state` word is only the last session to report);
 *  - an activity stamp older than the current run's `running_since` belongs
 *    to a previous run: the clock restarts at the observed -> running
 *    transition (a wake/restart never inherits a stale idle age);
 *  - chat with a cleared session tier (channel down, or never prompted) is
 *    idle from the run's start — a fresh agent must warn and sleep without
 *    an explicit `idle` word.
 *
 *  #374 fix r3/r4: the session tier's `error` word is terminal evidence (a
 *  failed turn) — the clock starts at the error stamp and the period still
 *  has to elapse; `working`/`blocked` with NO live turn marker
 *  (`hasActiveTurn` false, so the early return above did not fire) block
 *  only while the word is fresh, past `IDLE_STALE_WORD_GRACE_MS` they are
 *  stale and the clock starts at their stamp. `hasActiveTurn` itself never
 *  ages — a long live turn is never stopped (fix r4). The M12 screen tiers
 *  keep their r2 contract (no aging): they are inferred presence, not the
 *  host's turn lifecycle. */
export function idleSinceOf(
  className: AgentIdleClass,
  evidence: IdleEvidence,
  now: Date,
): Date | undefined {
  if (className === 'web') {
    return undefined;
  }
  if (
    evidence.hasActiveTurn ||
    evidence.terminalAttached ||
    evidence.pendingPermission ||
    evidence.undeliveredPrompt
  ) {
    return undefined;
  }
  const latest = (a: Date | null, b: Date | null): Date | null => {
    if (a === null) {
      return b;
    }
    if (b === null) {
      return a;
    }
    return a.getTime() >= b.getTime() ? a : b;
  };
  const stampFor = (state: string | null): Date | undefined => {
    if (state !== 'idle' || evidence.lastActivityAt === null) {
      return undefined;
    }
    // A stamp from before this run's start is not evidence of idle time in
    // this run; the start is the latest lower bound.
    return latest(evidence.lastActivityAt, evidence.runningSince) ?? undefined;
  };
  // #374 fix r3/r4 — the session tier: `error` is a failed (terminal) turn;
  // `working`/`blocked` with no live turn marker are in progress only while
  // the word is fresh (a live marker already returned above, unaged).
  const sessionStampFor = (state: string): Date | undefined => {
    if (evidence.lastActivityAt === null) {
      return undefined;
    }
    const stamp = latest(evidence.lastActivityAt, evidence.runningSince) ?? undefined;
    if (stamp === undefined || state === 'idle' || state === 'error') {
      return stamp;
    }
    return now.getTime() - stamp.getTime() >= IDLE_STALE_WORD_GRACE_MS ? stamp : undefined;
  };
  if (className === 'chat') {
    if (evidence.sessionState !== null) {
      return sessionStampFor(evidence.sessionState);
    }
    // No live session tier: idle from the run's start (never-used agent) or
    // from the last activity stamp, whichever is later.
    return latest(evidence.runningSince, evidence.lastActivityAt) ?? undefined;
  }
  // Terminal: a non-null session tier still wins (a stray host's live tier
  // must block) and is aged r3; otherwise the M12 tiers with the resolver's
  // precedence (`reported` first, then `manifest`), without aging: a stale
  // working/blocked blocks, a stale idle counts, a null/absent row is not
  // evidence.
  if (evidence.sessionState !== null) {
    return sessionStampFor(evidence.sessionState);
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
      // One instant for the whole sweep: every per-candidate decision shares
      // it. The candidate read has no ageing cutoff — a live turn marker
      // never ages (fix r4).
      const now = deps.now?.() ?? new Date();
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
            now,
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
    now: Date,
    classOf: (harness: Harness) => Promise<AgentIdleClass>,
    chatMinutes: number,
    terminalMinutes: number,
  ): Promise<keyof IdleSweepResult | undefined> {
    // The catalog read is cached per harness; the agent's provisioned
    // declaration (fix r2) refines it per candidate without another read.
    const className = refinedIdleClass(
      await classOf(candidate.harness),
      candidate.provisionedInterfaces,
    );
    const periodMinutes = effectiveIdleMinutes(
      className === 'chat' ? chatMinutes : terminalMinutes,
      candidate.offeringIdleStopMinutes,
    );
    const attached = deps.attachments.count(candidate.agentId) > 0;
    const lastDetach = deps.attachments.lastDetachedAt(candidate.agentId);
    let since: Date | undefined = idleSinceOf(
      className,
      {
        sessionState: candidate.sessionState,
        reportedState: candidate.reportedState,
        manifestState: candidate.manifestState,
        lastActivityAt: candidate.lastActivityAt,
        runningSince: candidate.runningSince,
        hasActiveTurn: candidate.hasActiveTurn,
        terminalAttached: attached,
        pendingPermission: candidate.hasPendingPermission,
        undeliveredPrompt: candidate.hasUndeliveredPrompt,
      },
      now,
    );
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

    // #374 fix r2 — never stop without a visible warning deadline. A null
    // deadline (never published, or cleared by an intent) or one further out
    // than the grace (a period shortened while the agent was idle) is
    // republished at now + the grace and the stop deferred; a deadline still
    // in the future within that window is waited out. Only an arrived
    // deadline — the warning was published, visible and its time came — may
    // stop.
    const published = candidate.idleStopAt;
    const warnBy = new Date(now.getTime() + IDLE_WARNING_GRACE_MS);
    if (published === null || published.getTime() > warnBy.getTime()) {
      await deps.store.setDeadline(candidate.agentId, warnBy);
      return 'waiting';
    }
    if (published.getTime() > now.getTime()) {
      return 'waiting';
    }

    // The deadline is due: read the agent-side hold — the sweep's ONE
    // gateway call, once per agent per hold. A read failure defers (fails
    // closed for the stop): the visible deadline stays and the next sweep
    // retries.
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
        await deps.store.setDeadline(candidate.agentId, published);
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
      // #374 fix r2 — the warning the stop acts on, and (in the store) the
      // per-session active turn / running_since evidence re-checked under
      // the same lock. A live turn marker never ages (fix r4), so no turn
      // cutoff is passed.
      warnUntil: published,
      attached: () => deps.attachments.count(candidate.agentId) > 0,
      // #374 fix r7 — the detach stamp, re-read under the lock: a terminal
      // that attached AND detached during the hold exec leaves the count at
      // zero, but the fresh idle period starts at that detach, so an
      // arrived deadline that predates it must not commit.
      lastDetachedAt: () => deps.attachments.lastDetachedAt(candidate.agentId),
    });
    if (stopped === undefined) {
      return 'failed';
    }
    if (!stopped.committed) {
      // The evidence moved under the lock: nothing written, no audit line;
      // the next sweep re-decides. Keep the arrived deadline for the UI.
      await deps.store.setDeadline(candidate.agentId, published);
      return undefined;
    }
    holdCache.delete(candidate.agentId);
    deps.audit({ agentId: candidate.agentId, status: projectAgentStatus(stopped) });
    return 'stopped';
  }
}
