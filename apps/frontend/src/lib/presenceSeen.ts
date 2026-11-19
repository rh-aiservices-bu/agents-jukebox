/**
 * Presence last-viewed (#203) — per-principal, per-browser tracking of
 * which agents' `done` presence the user has already seen. Client-side
 * only (issue #203's decision comment, 2026-11-06: no server-side
 * last-viewed persistence in M12). Shares `theme.ts`'s throw-safe
 * `localStorage` pattern: a throwing store (private mode, blocked
 * storage) degrades to "nothing seen", never a crash.
 *
 * Unseen rule (pinned by the #203 spec handoff): a `done` presence is
 * unseen when its `lastActivityAt` is newer than the agent's recorded
 * last-viewed timestamp. Every other state is never unseen.
 *
 * Bound: the map is deliberately never pruned — one ~40-byte entry per
 * agent this principal has ever opened in this browser; ids of deleted
 * agents linger until the per-principal key is cleared. Harmless at the
 * product's scale (a user has a handful of agents, not hundreds).
 */
import type { AgentPresence } from '@agents-jukebox/shared';

export const PRESENCE_VIEWED_KEY_PREFIX = 'agents-jukebox-presence-viewed-';

function storageKey(sub: string): string {
  return `${PRESENCE_VIEWED_KEY_PREFIX}${sub}`;
}

export function readLastViewed(sub: string | undefined): Record<string, number> {
  if (sub === undefined) {
    return {};
  }
  try {
    const raw = localStorage.getItem(storageKey(sub));
    if (raw === null) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const seen: Record<string, number> = {};
    for (const [agentId, at] of Object.entries(parsed)) {
      if (typeof at === 'number' && Number.isFinite(at)) {
        seen[agentId] = at;
      }
    }
    return seen;
  } catch {
    return {};
  }
}

export function markSeen(sub: string, agentId: string, at: number = Date.now()): void {
  try {
    const viewed = readLastViewed(sub);
    viewed[agentId] = at;
    localStorage.setItem(storageKey(sub), JSON.stringify(viewed));
  } catch {
    // ignore a throwing localStorage
  }
}

// A `done` presence is unseen when its state-word-change stamp is newer
// than the last time this browser (for this principal) looked at the
// agent. A missing or unparsable `lastActivityAt` is never unseen.
export function isPresenceUnseen(
  presence: AgentPresence | null | undefined,
  lastViewedAt?: number,
): boolean {
  if (presence?.state !== 'done') {
    return false;
  }
  const at = Date.parse(presence.lastActivityAt);
  if (Number.isNaN(at)) {
    return false;
  }
  return at > (lastViewedAt ?? 0);
}
