/**
 * Agent status label (#82) — colored `Label` by runtime status. Exemplars:
 * sardeenz `components/ModelStatusBadge.tsx`; local
 * `src/lib/sandboxStore.ts` (`phaseBadge`) and `src/components/SandboxPanel.tsx`.
 * No icon and no `Spinner` inside the label: a `progressbar` role inside a
 * label is screen-reader noise.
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

export interface AgentStatusLabelProps {
  status: AgentStatus;
  isCompact?: boolean;
}

export function AgentStatusLabel({ status, isCompact }: AgentStatusLabelProps) {
  const presentation = AGENT_STATUS_PRESENTATION[status];
  return (
    <Label color={presentation.color} isCompact={isCompact}>
      {presentation.text}
    </Label>
  );
}
