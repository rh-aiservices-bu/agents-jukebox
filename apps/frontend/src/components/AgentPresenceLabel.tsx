/**
 * Agent presence label (#203) — colored `Label` by live presence state,
 * rendered beside the pod-phase `AgentStatusLabel` on agent cards.
 * Exemplar: `AgentStatusLabel.tsx` (sardeenz label pattern, ADR-013).
 *
 * Vocabulary (issue #203 spec): Working / Needs you / Done / Error /
 * Idle; `undefined`/`null` presence (layer unwired, or polled with
 * nothing fresh) = neutral "—". `stale: true` keeps the state's text but
 * drops the color (neutral presentation — the report is old, not
 * trustworthy). `unseen` marks a `done` report newer than the
 * principal's last view (`lib/presenceSeen.ts`): a text marker (•) plus
 * a "Done, unseen" accessible name — seen Done renders success without
 * the marker. Blocked carries the kind in `title` + accessible name
 * (shared `PRESENCE_KIND_TEXT` with the page banner). No live `Spinner`
 * inside the label: a `progressbar` role inside a label is
 * screen-reader noise — the Working state uses a static icon with
 * `aria-hidden` instead.
 */
import type { AgentPresence, AgentPresenceKind, AgentPresenceState } from '@agents-jukebox/shared';
import { Label } from '@patternfly/react-core';
import InProgressIcon from '@patternfly/react-icons/dist/esm/icons/in-progress-icon';
import type { ReactNode } from 'react';
import { isLongWorkingTurn } from '../lib/stateAge';

export const AGENT_PRESENCE_PRESENTATION: Record<
  AgentPresenceState,
  { color: 'grey' | 'blue' | 'green' | 'orange' | 'red'; text: string; icon?: ReactNode }
> = {
  idle: { color: 'grey', text: 'Idle' },
  working: {
    color: 'blue',
    text: 'Working',
    icon: <InProgressIcon aria-hidden />, // static glyph, not a live Spinner
  },
  done: { color: 'green', text: 'Done' },
  blocked: { color: 'orange', text: 'Needs you' },
  error: { color: 'red', text: 'Error' },
};

// #203 — kind word for the blocked title (absent kind = plain "Needs
// you"). Shared with the Agent page's Terminal-tab banner.
export const PRESENCE_KIND_TEXT: Record<AgentPresenceKind, string> = {
  permission: 'permission request',
  question: 'question',
  auth: 'sign-in required',
};

export interface AgentPresenceLabelProps {
  presence?: AgentPresence | null;
  /** done-only (`isPresenceUnseen`): the state-word-change stamp is newer than the principal's last view. */
  unseen?: boolean;
  isCompact?: boolean;
}

export function AgentPresenceLabel({ presence, unseen, isCompact }: AgentPresenceLabelProps) {
  if (!presence) {
    // Unknown: the presence layer is unwired or nothing is fresh. Plain
    // muted text, no Label chrome.
    return (
      <span className="pf-v6-u-text-color-disabled" role="status" aria-label="No live presence">
        —
      </span>
    );
  }
  const presentation = AGENT_PRESENCE_PRESENTATION[presence.state];
  // #203 — the blocked card carries the kind too: `title` (native tooltip)
  // + accessible name, shared `PRESENCE_KIND_TEXT` with the page banner.
  // The harness `msg` stays the banner's/toast's job — the card is a chip.
  const kindText =
    presence.state === 'blocked' && presence.kind !== undefined
      ? PRESENCE_KIND_TEXT[presence.kind]
      : undefined;
  const staleSuffix = presence.stale ? ' (stale)' : '';
  const title = kindText !== undefined ? `Needs you: ${kindText}${staleSuffix}` : undefined;
  // Accessible-name policy: speak only what the content can't already say
  // — the blocked kind, the stale caveat, or the done-unseen marker. A
  // plain Done (seen) or Idle stays content-named.
  const ariaLabel =
    title ??
    (presence.stale
      ? `${presentation.text}${staleSuffix}`
      : unseen && presence.state === 'done'
        ? `${presentation.text}, unseen`
        : undefined);
  // #204 — a long `working` turn (≥ 5 min, `isLongWorkingTurn`) pulses:
  // PF's token-driven `m-thinking` modifier (box-shadow only, no color
  // override, both themes) — its animation duration token is 0 outside
  // `prefers-reduced-motion: no-preference`, so reduced motion is safe
  // by construction. A stale working chip stays still (grey, untrusted).
  const pulse = presence.state === 'working' && !presence.stale && isLongWorkingTurn(presence);
  return (
    <Label
      className={pulse ? 'pf-v6-m-thinking' : undefined}
      color={presence.stale ? 'grey' : presentation.color}
      isCompact={isCompact}
      icon={presentation.icon}
      title={title}
      aria-label={ariaLabel}
    >
      {presentation.text}
      {unseen && <span aria-hidden="true"> •</span>}
    </Label>
  );
}
