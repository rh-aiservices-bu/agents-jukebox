/**
 * Read-time presence resolver (#201, M12 12.2): pure — one row + one pod
 * phase in, the wire shape (or null) out. No DB write, no aging job:
 * volatile-state aging is computed here per read (Decision #6), and a
 * non-running pod clears presence read-time (pod-phase liveness).
 *
 * Lifetimes (spec-exact, §3 Contracts):
 *   - working/blocked die on harness exit (the collector's session-end
 *     clear) and on `clear`; OSC 133 A is not implemented (Decision #9);
 *   - done/error persist until clear / a new report / session end /
 *     pod-phase ≠ running — never aged;
 *   - idle ages with the volatile window: past it the report resolves to
 *     NULL (plan :255-259 — "unknown, not falsely idle"; review r1 HIGH 3
 *     reverts the round-1 `stale:true` deviation). The `stale` wire field
 *     is #202's manifest-tier surface only (Decision #15 pins its
 *     serialization, not the reported tier's precedence);
 *   - no session ⇒ null (session end is a `clear`, never an `idle`
 *     write); pod-phase ≠ running ⇒ read-time null.
 *
 * Precedence (12.3's guard, read-time, #361 adds the session tier): a
 * present session tier (its lifetime is the channel, not the clock) wins;
 * otherwise a FRESH reported tier wins; a stale or absent reported tier
 * falls through to the manifest tier
 * (#202 fills it — today the manifest columns are NULL, so the
 * fall-through reads null).
 *
 * Mirror rule (review r1 CONF): DB-sourced state words are routed
 * through explicit allow-lists over AGENT_PRESENCE_STATES — no
 * `as AgentPresence['state']` cast on a DB string. A CHECK word the
 * union does not know resolves to null (executes the CHECK↔type
 * mirror instead of trusting it); migration 013's manifest 'unknown'
 * is the live case (pinned decision: unknown ⇒ null this item; #202
 * owns whether 'unknown' joins the wire union).
 */
import {
  AGENT_PRESENCE_STATES,
  type AgentPresence,
  type AgentStatus,
} from '@agents-jukebox/shared';

import type { AgentStatusRow } from '../../db/stores/agent-status-store.js';

/** The compiled allow-list (the shared union's runtime image) — the
 *  compiler-level CHECK↔type mirror for DB-sourced state words. */
const STATE_ALLOWED: Record<string, true> = Object.fromEntries(
  AGENT_PRESENCE_STATES.map((s) => [s, true as const]),
);

/** Volatile = ages out past the window. done/error never stale. */
function isVolatile(state: string): boolean {
  return state === 'idle' || state === 'working' || state === 'blocked';
}

/** A DB state word is wire-worthy only if the shared union knows it. */
function allowedState(state: string): AgentPresence['state'] | undefined {
  return STATE_ALLOWED[state] === true ? (state as AgentPresence['state']) : undefined;
}

/**
 * @param row the agent's `agent_status` row (`undefined` = no presence data)
 * @param podStatus the agent's projected pod-phase status (runtime's `projectAgentStatus`)
 * @param now the read instant
 * @param volatileMs the volatile window — 3 × presencePollMs (Decision #6)
 * @returns the wire presence, or null when the agent has no live presence
 *   (pod not running / no row / nothing fresh / manifest tier absent)
 */
export function resolvePresence(
  row: AgentStatusRow | undefined,
  podStatus: AgentStatus,
  now: Date,
  volatileMs: number,
): AgentPresence | null {
  if (podStatus !== 'running') {
    return null;
  }
  if (row === undefined) {
    return null;
  }

  // #361 (24.3) — the session tier: written from the host's `status` events
  // while its channel is connected, cleared on close and on console start.
  // It outranks both screen-derived tiers and is NOT aged: its lifetime is
  // the connection, and ageing would falsely expire a long turn or a long
  // blocked hold (the "unknown, not falsely idle" rule below).
  const sessionState = row.sessionState === null ? undefined : allowedState(row.sessionState);
  if (sessionState !== undefined) {
    const presence: AgentPresence = {
      state: sessionState,
      lastActivityAt: row.lastActivityAt ?? now.toISOString(),
    };
    if (row.sessionKind === 'permission') presence.kind = 'permission';
    return presence;
  }

  const reported = row.reportedState === null ? undefined : allowedState(row.reportedState);
  if (reported !== undefined) {
    const stale =
      isVolatile(reported) &&
      (row.reportedAt === null || now.getTime() - Date.parse(row.reportedAt) > volatileMs);
    if (!stale) {
      const presence: AgentPresence = {
        state: reported,
        // #204 (12.5): the wire stamp is the state-word-change stamp
        // (`last_activity_at`, CASE-guarded in upsertReported) — how long
        // the state has HELD (a lower bound across a tier hand-off, see
        // the manifest projection below). Aging above stays keyed on
        // `reportedAt`: the volatile window measures REPORT freshness, a
        // different quantity. The report-time fallback is DEFENSIVE,
        // unreachable by construction in the shipped code — migration 013
        // shipped the column together with this writer's stamp, the
        // writer stamps a first write, and a `clear` keeps the stamp but
        // nulls the report time (Decision #10).
        lastActivityAt: row.lastActivityAt ?? row.reportedAt ?? now.toISOString(),
      };
      if (row.reportedKind !== null) presence.kind = row.reportedKind as AgentPresence['kind'];
      if (row.reportedMsg !== null) presence.msg = row.reportedMsg;
      if (row.reportedProgress !== null) presence.progress = row.reportedProgress;
      return presence;
    }
    // Stale volatile report ⇒ fall through to the manifest tier (12.3).
  }

  // Reported tier stale or absent ⇒ manifest tier (12.3 fills it).
  // Read-time aging (review r1 MED-2): a manifest verdict describes the
  // screen AT manifest_at — past the volatile window it is a stale
  // answer (the harness may have exited, a dialog may have been
  // dismissed) and resolves to null, the same "unknown, not falsely
  // <state>" honesty the reported tier's volatile states get. Every
  // manifest state ages (state-agnostic — the writer produces
  // idle|working|blocked plus, for a harness with no tap, the pack's
  // declared heuristic done/error (#229); all of them age the same way,
  // which is why a manifest done is not sticky like a reported one).
  // The session-end clear is the collector's second guard
  // (clearManifestTier on sweep exit 1).
  const manifest = row.manifestState === null ? undefined : allowedState(row.manifestState);
  if (
    manifest !== undefined &&
    row.manifestAt !== null &&
    now.getTime() - Date.parse(row.manifestAt) <= volatileMs
  ) {
    return {
      state: manifest,
      // #204 (12.5): same stamp-first projection as the reported tier —
      // the freshness check above stays keyed on `manifestAt`. The
      // manifest tier's stamp is its own: upsertManifest stamps
      // `last_activity_at` CASE-guarded on the manifest state word (r2),
      // so when the MANIFEST word was the most recent state-word change
      // this is its entry time; across a tier hand-off (a later
      // reported word change moved the shared stamp) the projection is
      // a LOWER BOUND on the age — never overstated — not a
      // report-time fallback that always reads fresh.
      lastActivityAt: row.lastActivityAt ?? row.manifestAt ?? now.toISOString(),
    };
  }
  return null;
}
