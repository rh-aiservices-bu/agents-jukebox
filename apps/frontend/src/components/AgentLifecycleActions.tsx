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

// Empty when enabled: PF6's Tooltip only surfaces on hover/focus of its
// child, so an enabled Start/Stop button never shows a "why disabled"
// string — see the `wrap` comment below for why the Tooltip still stays
// mounted in that case.
function startTooltip(status: AgentStatus, pending: PendingAction, enabled: boolean): string {
  if (enabled) {
    return '';
  }
  if (pending !== null) {
    return ACTION_IN_PROGRESS_TOOLTIP;
  }
  return status === 'stopping' ? STOPPING_TOOLTIP : ALREADY_RUNNING_TOOLTIP;
}

function stopTooltip(status: AgentStatus, pending: PendingAction, enabled: boolean): string {
  if (enabled) {
    return '';
  }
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

  // #80 round-1 fix (sb-r1 LOW): always mount the Tooltip, same as the Open
  // button below — switching between the bare button and a Tooltip-wrapped
  // one on every enabled/disabled transition remounts the Button (Tooltip
  // clones its child onto a different element), dropping keyboard focus
  // mid-click whenever a start/stop reply flips `enabled`.
  //
  // #80 round-2 fix (review-80-r2 M1): the round-1 fix left the Tooltip's
  // default trigger ('mouseenter focus') active even when `enabled`, where
  // `tooltip` is `''` — PF6's Tooltip has no empty-content guard, so hover
  // or keyboard focus on an enabled button popped a visible, empty bubble
  // and pointed `aria-describedby` at it. When enabled, switch the trigger
  // to 'manual' and force `isVisible={false}`: the Tooltip never calls
  // `show()` (no mouseenter/focus listeners are wired, and the `isVisible`
  // effect stays off), so nothing renders and no aria attribute is added —
  // while still being the same mounted element, so focus is preserved.
  function wrap(tooltip: string, enabled: boolean, button: ReactElement): ReactElement {
    return (
      <Tooltip
        content={tooltip}
        trigger={enabled ? 'manual' : 'mouseenter focus'}
        isVisible={enabled ? false : undefined}
      >
        {button}
      </Tooltip>
    );
  }

  return (
    <>
      {wrap(
        startTooltip(agent.status, pending, startEnabled),
        startEnabled,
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
        stopTooltip(agent.status, pending, stopEnabled),
        stopEnabled,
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
