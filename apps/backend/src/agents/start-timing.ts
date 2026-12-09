/**
 * #585 — start-latency telemetry. One content-free line per start/wake when
 * the start completes (session channel open, or observed `running` when the
 * agent has no chat channel), carrying ids, closed enums and phase deltas in
 * ms only (invariant 9: no message text, no gateway text, no error string).
 *
 * The stamps live in `agent_runtime` (migration 047) so the phases survive a
 * pod hop: the intent writer, the reconciler's accepted step and the pod
 * that terminates the channel hello may be different replicas. `running_since`
 * (migration 031) is the observed -> running stamp.
 */
import type { Pool } from 'pg';

/** Closed vocabulary (migration 047's CHECK). */
export type StartTimingTrigger = 'manual' | 'wake' | 'reconcile';
/** `channel` = a chat sandbox's channel opened; `running` = a non-chat
 *  sandbox was observed running; `failed`/`unavailable` = the attempt bound
 *  ended without either. */
export type StartTimingOutcome = 'channel' | 'running' | 'failed' | 'unavailable';

export interface StartTimingInput {
  agentId: string;
  harness: string;
  trigger: StartTimingTrigger;
  outcome: StartTimingOutcome;
  /** The start intent's stamp — the common key of one start's lines. */
  intentAt: Date;
  /** The gateway accept: the create RPC (fresh sandbox) or StartSandbox. */
  acceptedAt?: Date | null;
  /** `agent_runtime.running_since` (the observed -> running transition). */
  runningAt?: Date | null;
  /** The channel hello (chat sandboxes only). */
  channelAt?: Date | null;
}

/** A phase delta, or undefined when an endpoint is missing or the order is
 *  impossible (a stale stamp must never print a negative duration). */
function delta(from: Date | null | undefined, to: Date | null | undefined): number | undefined {
  if (from === null || from === undefined || to === null || to === undefined) {
    return undefined;
  }
  const ms = to.getTime() - from.getTime();
  return ms >= 0 ? ms : undefined;
}

/** The wire/log shape: fixed keys, omitted rather than null, numbers only. */
export function startTimingFields(input: StartTimingInput): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    agentId: input.agentId,
    harness: input.harness,
    trigger: input.trigger,
    outcome: input.outcome,
    intentAt: input.intentAt.toISOString(),
  };
  const add = (key: string, value: number | undefined): void => {
    if (value !== undefined) {
      fields[key] = value;
    }
  };
  add('intentToStartMs', delta(input.intentAt, input.acceptedAt));
  add('startToRunningMs', delta(input.acceptedAt, input.runningAt));
  add('runningToChannelMs', delta(input.runningAt, input.channelAt));
  add('requestToRunningMs', delta(input.intentAt, input.runningAt));
  add('requestToChannelMs', delta(input.intentAt, input.channelAt));
  return fields;
}

/** A stored trigger word maps to the closed vocabulary; anything else (a
 *  legacy/hand-written row) is the reconciler's own start. */
export function wireStartTrigger(value: string | null | undefined): StartTimingTrigger {
  return value === 'manual' || value === 'wake' ? value : 'reconcile';
}

/** The start the claimed row is converging, as the loop classifies it:
 *  a NULL intent, or one stamped at/before the current run's `running_since`
 *  (a stale stamp from a previous run), is a reconciler-only start and is
 *  timed from the claim (the loop cannot know an intent it never saw). */
export function reconcileStartIntent(
  row: {
    startIntentAt: Date | null;
    startIntentTrigger: string | null;
    runningSince: Date | null;
  },
  claimStartedAt: Date,
): { trigger: StartTimingTrigger; intentAt: Date } {
  const stale =
    row.runningSince !== null &&
    row.startIntentAt !== null &&
    row.startIntentAt.getTime() <= row.runningSince.getTime();
  if (row.startIntentAt === null || stale) {
    return { trigger: 'reconcile', intentAt: claimStartedAt };
  }
  return { trigger: wireStartTrigger(row.startIntentTrigger), intentAt: row.startIntentAt };
}

/** The accept belongs to THIS start only when it happened after the intent;
 *  a stale accept from an earlier run is dropped, not printed as a phase. */
export function acceptedForIntent(
  intentAt: Date,
  acceptedAt: Date | null | undefined,
): Date | undefined {
  if (acceptedAt === null || acceptedAt === undefined) {
    return undefined;
  }
  return acceptedAt.getTime() >= intentAt.getTime() ? acceptedAt : undefined;
}

interface TimingRow {
  harness: string;
  start_intent_at: Date | null;
  start_intent_trigger: string | null;
  start_accepted_at: Date | null;
  running_since: Date | null;
}

/** The channel-open line's source: one row read on the pod that terminated
 *  the hello. Returns undefined when no start intent is stamped (a
 *  reconciler-only channel or a console restart) — the caller logs nothing.
 *  A reconnect after a start emits another line with the same `intentAt`;
 *  the aggregator keeps the FIRST channel line per start. */
export async function readStartTiming(
  pool: Pick<Pool, 'query'>,
  agentId: string,
): Promise<Record<string, unknown> | undefined> {
  const result = await pool.query<TimingRow>(
    `SELECT a.harness,
            ar.start_intent_at,
            ar.start_intent_trigger,
            ar.start_accepted_at,
            ar.running_since
       FROM agent_runtime ar
       JOIN agents a ON a.id = ar.agent_id
      WHERE ar.agent_id = $1`,
    [agentId],
  );
  const row = result.rows[0];
  if (row === undefined || row.start_intent_at === null) {
    return undefined;
  }
  return startTimingFields({
    agentId,
    harness: row.harness,
    trigger: wireStartTrigger(row.start_intent_trigger),
    outcome: 'channel',
    intentAt: row.start_intent_at,
    acceptedAt: row.start_accepted_at,
    runningAt: row.running_since,
    channelAt: new Date(),
  });
}
