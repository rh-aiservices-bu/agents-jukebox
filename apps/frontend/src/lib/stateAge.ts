/**
 * Activity stamps (#204, 12.5) — the card's state age and the long-turn
 * predicate, pure with an injectable clock so callers and tests pass an
 * explicit `now` (no timer mocking; `Date.now()` default keeps the
 * component call sites one-liners). Exemplar: `presenceSeen.ts` (pure
 * lib, missing/invalid input degrades to null/false, never a crash).
 *
 * `lastActivityAt` semantics are #201's writer (the stamp updates only
 * when the state *word* changes — Herdr `status.rs stamp()`); this
 * helper only renders its age. Vocabulary (spec-pinned): `just now`,
 * `Nm`, `Nh`.
 */
import type { AgentPresence } from '@agents-jukebox/shared';

// Spec-pinned long-turn threshold: a `working` turn ≥ 5 min old pulses
// on the card ("stuck vs cruising at a glance").
export const LONG_TURN_MINUTES = 5;
const MINUTE_MS = 60_000;
const LONG_TURN_MS = LONG_TURN_MINUTES * MINUTE_MS;

const HOUR_MS = 60 * MINUTE_MS;

export function formatStateAge(
  lastActivityAt: string | null | undefined,
  now: number = Date.now(),
): string | null {
  const at =
    lastActivityAt === null || lastActivityAt === undefined
      ? Number.NaN
      : Date.parse(lastActivityAt);
  if (Number.isNaN(at)) {
    return null;
  }
  // A future stamp (clock skew between gateway and browser) clamps to 0 —
  // "just now", never a negative age.
  const ageMs = Math.max(0, now - at);
  if (ageMs < MINUTE_MS) {
    return 'just now';
  }
  if (ageMs < HOUR_MS) {
    return `${Math.floor(ageMs / MINUTE_MS)}m`;
  }
  // The writer re-stamps on every state-word change, so hours are honest;
  // days+ show as accumulated hours (no d/w bucket in the vocabulary).
  return `${Math.floor(ageMs / HOUR_MS)}h`;
}

// The pulse predicate: a `working` turn that has held for at least
// LONG_TURN_MS. Every other state — and any missing/invalid stamp — is a
// plain (non-pulsing) label. `stale` is the caller's concern (AgentCard's
// label owns it): the display-only staleness caveat applies to the chip,
// not to the age of the turn.
export function isLongWorkingTurn(
  presence: AgentPresence | null | undefined,
  now: number = Date.now(),
): boolean {
  if (presence?.state !== 'working') {
    return false;
  }
  const at = Date.parse(presence.lastActivityAt);
  if (Number.isNaN(at)) {
    return false;
  }
  return now - at >= LONG_TURN_MS;
}
