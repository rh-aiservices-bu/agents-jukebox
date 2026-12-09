/** A labelled status dot (#522): pod status or live presence, colour from
 *  the theme's data-state rules. */
import type { AgentPresenceState, AgentStatus } from '@agents-jukebox/shared';
import type { ReactElement } from 'react';

export interface StatusDotProps {
  status?: AgentStatus;
  presence?: AgentPresenceState;
  /** The accessible label; defaults to the state word. */
  label?: string;
}

export function StatusDot({ status, presence, label }: StatusDotProps): ReactElement {
  const state = presence ?? status ?? 'off';
  return (
    <span
      className="dot"
      data-state={state}
      role="img"
      aria-label={label ?? state}
      title={label ?? state}
    />
  );
}
