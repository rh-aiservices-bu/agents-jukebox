/**
 * Agent status label (#82) — colored `Label` by runtime status. Exemplars:
 * sardeenz `components/ModelStatusBadge.tsx`.
 * No icon and no `Spinner` inside the label: a `progressbar` role inside a
 * label is screen-reader noise.
 * #373 — a projected `error` behind a fixed code can carry the actionable
 * remedy: the session-service bound (`session_channel_unavailable`, the
 * reconciler's 8-attempt supervision bound) shows the "try Recreate" copy
 * instead of a bare `Error`. Every other code keeps the generic word — the
 * wire never carries text, only codes.
 */
import type { AgentStatus } from '@agents-jukebox/shared';
import { SESSION_CHANNEL_UNAVAILABLE_CODE } from '@agents-jukebox/shared';
import { Label } from '@patternfly/react-core';
import { SESSION_CHANNEL_UNAVAILABLE_MESSAGE } from '../lib/agentApi';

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

export interface AgentStatusLabelProps {
  status: AgentStatus;
  /** The durable fixed code behind the projected status (AgentSummary
   *  `.errorCode`; absent/null = none recorded). */
  errorCode?: string | null;
  isCompact?: boolean;
}

export function AgentStatusLabel({ status, errorCode, isCompact }: AgentStatusLabelProps) {
  const presentation = AGENT_STATUS_PRESENTATION[status];
  const sessionServiceDown = status === 'error' && errorCode === SESSION_CHANNEL_UNAVAILABLE_CODE;
  return (
    <Label color={presentation.color} isCompact={isCompact}>
      {sessionServiceDown ? SESSION_CHANNEL_UNAVAILABLE_MESSAGE : presentation.text}
    </Label>
  );
}
