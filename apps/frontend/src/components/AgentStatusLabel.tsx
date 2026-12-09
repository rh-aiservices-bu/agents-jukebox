/**
 * Agent status label (#82; #374 idle stop) — colored `Label` by runtime
 * status. Exemplars: sardeenz `components/ModelStatusBadge.tsx`.
 * No icon and no `Spinner` inside the label: a `progressbar` role inside a
 * label is screen-reader noise.
 * #373 — a projected `error` behind a fixed code can carry the actionable
 * remedy: the session-service bound (`session_channel_unavailable`, the
 * reconciler's 8-attempt supervision bound) shows the "try Recreate" copy
 * instead of a bare `Error`. Every other code keeps the generic word — the
 * wire never carries text, only codes.
 *
 * #374: an agent stopped by the platform idle rule projects `off`; the label
 * then reads "Sleeping" (grey) with the wake copy in its title. The five-key
 * `AGENT_STATUS_PRESENTATION` table stays exactly five keys (the test pins
 * the `AgentStatus` mirror); the sleeping variant is a render branch.
 */

import { SESSION_CHANNEL_UNAVAILABLE_MESSAGE } from '@agents-jukebox/client-logic/agentApi';
import type { AgentStatus } from '@agents-jukebox/shared';
import { SESSION_CHANNEL_UNAVAILABLE_CODE } from '@agents-jukebox/shared';
import { Label } from '@patternfly/react-core';

export const AGENT_STATUS_PRESENTATION: Record<
  AgentStatus,
  { color: 'grey' | 'blue' | 'green' | 'orange' | 'red'; text: string }
> = {
  off: { color: 'grey', text: 'Off' },
  starting: { color: 'blue', text: 'Starting' },
  running: { color: 'green', text: 'Running' },
  stopping: { color: 'orange', text: 'Stopping' },
  error: { color: 'red', text: 'Error' },
};

export const SLEEPING_COPY = 'Sleeping — wakes on a message';

export interface AgentStatusLabelProps {
  status: AgentStatus;
  /** The durable fixed code behind the projected status (AgentSummary
   *  `.errorCode`; absent/null = none recorded). */
  errorCode?: string | null;
  /** #374 — `'idle'` renders `off` as "Sleeping". */
  stopReason?: 'idle' | null;
  isCompact?: boolean;
}

export function AgentStatusLabel({
  status,
  errorCode,
  stopReason,
  isCompact,
}: AgentStatusLabelProps) {
  if (status === 'off' && stopReason === 'idle') {
    return (
      <Label color="grey" isCompact={isCompact} title={SLEEPING_COPY}>
        Sleeping
      </Label>
    );
  }
  const presentation = AGENT_STATUS_PRESENTATION[status];
  const sessionServiceDown = status === 'error' && errorCode === SESSION_CHANNEL_UNAVAILABLE_CODE;
  return (
    <Label color={presentation.color} isCompact={isCompact}>
      {sessionServiceDown ? SESSION_CHANNEL_UNAVAILABLE_MESSAGE : presentation.text}
    </Label>
  );
}
