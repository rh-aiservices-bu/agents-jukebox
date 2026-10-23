/**
 * Start/Stop/Open actions (#80) — Start/Stop are wired to the agent runtime
 * (8.4); Open stays `isAriaDisabled` until the per-agent terminal (8.5).
 * `isAriaDisabled`, not `isDisabled`: the button stays focusable, so
 * keyboard and hover users both get the tooltip (the PF6 pattern for a
 * disabled control with a tooltip). Exemplar: `src/components/SandboxPanel.tsx`;
 * sardeenz `ModelTable.tsx`.
 */
import type { AgentStatus, AgentSummary } from '@agents-jukebox/shared';
import { Button, Tooltip } from '@patternfly/react-core';
import PlayIcon from '@patternfly/react-icons/dist/esm/icons/play-icon';
import StopIcon from '@patternfly/react-icons/dist/esm/icons/stop-icon';
import TerminalIcon from '@patternfly/react-icons/dist/esm/icons/terminal-icon';
import { type ReactElement, useState } from 'react';
import { useNotifications } from '../contexts/NotificationContext';
import { mapLifecycleError, startAgent, stopAgent } from '../lib/agentApi';
import { refresh } from '../lib/agentStore';

export const TERMINAL_PENDING_TOOLTIP = 'Arrives with the agent terminal (8.5).';
export const ALREADY_RUNNING_TOOLTIP = 'Already running.';
export const NOT_RUNNING_TOOLTIP = 'Not running.';
export const STOPPING_TOOLTIP = 'Stopping…';
export const ACTION_IN_PROGRESS_TOOLTIP = 'An action is already in progress.';

const START_ENABLED_STATUSES: readonly AgentStatus[] = ['off', 'error'];
const STOP_ENABLED_STATUSES: readonly AgentStatus[] = ['starting', 'running', 'error'];

export interface AgentLifecycleActionsProps {
  agent: Pick<AgentSummary, 'id' | 'name' | 'status'>;
  size?: 'sm' | 'default';
}

type PendingAction = 'start' | 'stop' | null;

function startDisabledTooltip(status: AgentStatus, pending: PendingAction): string {
  if (pending !== null) {
    return ACTION_IN_PROGRESS_TOOLTIP;
  }
  return status === 'stopping' ? STOPPING_TOOLTIP : ALREADY_RUNNING_TOOLTIP;
}

function stopDisabledTooltip(status: AgentStatus, pending: PendingAction): string {
  if (pending !== null) {
    return ACTION_IN_PROGRESS_TOOLTIP;
  }
  return status === 'stopping' ? STOPPING_TOOLTIP : NOT_RUNNING_TOOLTIP;
}

export function AgentLifecycleActions({ agent, size }: AgentLifecycleActionsProps) {
  const { addNotification } = useNotifications();
  const [pending, setPending] = useState<PendingAction>(null);

  const startEnabled = pending === null && START_ENABLED_STATUSES.includes(agent.status);
  const stopEnabled = pending === null && STOP_ENABLED_STATUSES.includes(agent.status);

  async function run(action: 'start' | 'stop'): Promise<void> {
    setPending(action);
    try {
      if (action === 'start') {
        await startAgent(agent.id);
      } else {
        await stopAgent(agent.id);
      }
      await refresh();
    } catch (err) {
      addNotification({ variant: 'danger', title: mapLifecycleError(err) });
    } finally {
      setPending(null);
    }
  }

  function wrap(enabled: boolean, tooltip: string, button: ReactElement): ReactElement {
    return enabled ? button : <Tooltip content={tooltip}>{button}</Tooltip>;
  }

  return (
    <>
      {wrap(
        startEnabled,
        startDisabledTooltip(agent.status, pending),
        <Button
          variant="secondary"
          size={size}
          isAriaDisabled={!startEnabled}
          isLoading={pending === 'start'}
          icon={<PlayIcon />}
          aria-label={`Start ${agent.name}`}
          onClick={() => void run('start')}
        >
          Start
        </Button>,
      )}
      {wrap(
        stopEnabled,
        stopDisabledTooltip(agent.status, pending),
        <Button
          variant="secondary"
          size={size}
          isAriaDisabled={!stopEnabled}
          isLoading={pending === 'stop'}
          icon={<StopIcon />}
          aria-label={`Stop ${agent.name}`}
          onClick={() => void run('stop')}
        >
          Stop
        </Button>,
      )}
      <Tooltip content={TERMINAL_PENDING_TOOLTIP}>
        <Button
          variant="secondary"
          size={size}
          isAriaDisabled
          icon={<TerminalIcon />}
          aria-label={`Open terminal of ${agent.name}`}
        >
          Open
        </Button>
      </Tooltip>
    </>
  );
}
