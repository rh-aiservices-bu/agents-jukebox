/**
 * Start/Stop/Open actions (#82) — rendered in their final place, disabled,
 * for every role and every status (decision 1). Enable rules per status
 * arrive with the agent runtime (8.4). `isAriaDisabled`, not `isDisabled`:
 * the button stays focusable, so keyboard and hover users both get the
 * tooltip (the PF6 pattern for a disabled control with a tooltip). Exemplar:
 * `src/components/SandboxPanel.tsx`; sardeenz `ModelTable.tsx`.
 */
import { Button, Tooltip } from '@patternfly/react-core';
import PlayIcon from '@patternfly/react-icons/dist/esm/icons/play-icon';
import StopIcon from '@patternfly/react-icons/dist/esm/icons/stop-icon';
import TerminalIcon from '@patternfly/react-icons/dist/esm/icons/terminal-icon';

export const LIFECYCLE_PENDING_TOOLTIP = 'Arrives with the agent runtime (8.4).';

export interface AgentLifecycleActionsProps {
  agentName: string;
  size?: 'sm' | 'default';
}

export function AgentLifecycleActions({ agentName, size }: AgentLifecycleActionsProps) {
  return (
    <>
      <Tooltip content={LIFECYCLE_PENDING_TOOLTIP}>
        <Button
          variant="secondary"
          size={size}
          isAriaDisabled
          icon={<PlayIcon />}
          aria-label={`Start ${agentName}`}
        >
          Start
        </Button>
      </Tooltip>
      <Tooltip content={LIFECYCLE_PENDING_TOOLTIP}>
        <Button
          variant="secondary"
          size={size}
          isAriaDisabled
          icon={<StopIcon />}
          aria-label={`Stop ${agentName}`}
        >
          Stop
        </Button>
      </Tooltip>
      <Tooltip content={LIFECYCLE_PENDING_TOOLTIP}>
        <Button
          variant="secondary"
          size={size}
          isAriaDisabled
          icon={<TerminalIcon />}
          aria-label={`Open terminal of ${agentName}`}
        >
          Open
        </Button>
      </Tooltip>
    </>
  );
}
