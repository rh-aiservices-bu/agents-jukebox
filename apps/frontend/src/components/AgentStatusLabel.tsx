/**
 * Agent status label (#82; #374 idle stop) — colored `Label` by runtime
 * status. Exemplars: sardeenz `components/ModelStatusBadge.tsx`.
 * No icon and no `Spinner` inside the label: a `progressbar` role inside a
 * label is screen-reader noise.
 *
 * #374: an agent stopped by the platform idle rule projects `off`; the label
 * then reads "Sleeping" (grey) with the wake copy in its title. The five-key
 * `AGENT_STATUS_PRESENTATION` table stays exactly five keys (the test pins
 * the `AgentStatus` mirror); the sleeping variant is a render branch.
 */
import type { AgentStatus } from '@agents-jukebox/shared';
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
  /** #374 — `'idle'` renders `off` as "Sleeping". */
  stopReason?: 'idle' | null;
  isCompact?: boolean;
}

export function AgentStatusLabel({ status, stopReason, isCompact }: AgentStatusLabelProps) {
  if (status === 'off' && stopReason === 'idle') {
    return (
      <Label color="grey" isCompact={isCompact} title={SLEEPING_COPY}>
        Sleeping
      </Label>
    );
  }
  const presentation = AGENT_STATUS_PRESENTATION[status];
  return (
    <Label color={presentation.color} isCompact={isCompact}>
      {presentation.text}
    </Label>
  );
}
