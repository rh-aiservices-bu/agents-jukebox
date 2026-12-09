/**
 * Start/Stop/Open actions (#80, #81) — Start/Stop write the desired state
 * and answer with the projected status (#372: the response returns before
 * the gateway converges, and the store's poll renders `starting`/
 * `stopping` until it does); Open navigates to the agent page, where the
 * per-agent terminal (8.5) lives (`AgentPage` passes `showOpen={false}` —
 * the page already IS the terminal). `isAriaDisabled`, not `isDisabled`:
 * the button stays focusable, so keyboard and hover users both get the
 * tooltip (the PF6 pattern for a disabled control with a tooltip).
 * Exemplar: sardeenz `ModelTable.tsx`.
 */

import { mapLifecycleError, startAgent, stopAgent } from '@agents-jukebox/client-logic/agentApi';
import { refresh } from '@agents-jukebox/client-logic/agentStore';
import type { AgentStatus, AgentSummary } from '@agents-jukebox/shared';
import { Button, Tooltip } from '@patternfly/react-core';
import PlayIcon from '@patternfly/react-icons/dist/esm/icons/play-icon';
import StopIcon from '@patternfly/react-icons/dist/esm/icons/stop-icon';
import TerminalIcon from '@patternfly/react-icons/dist/esm/icons/terminal-icon';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useNotifications } from '../contexts/NotificationContext';

export const ALREADY_RUNNING_TOOLTIP = 'Already running.';
export const NOT_RUNNING_TOOLTIP = 'Not running.';
export const STOPPING_TOOLTIP = 'Stopping…';
export const ACTION_IN_PROGRESS_TOOLTIP = 'An action is already in progress.';

/** #380 — exported for `AgentCardMenu`, which mirrors the same enablement. */
export const START_ENABLED_STATUSES: readonly AgentStatus[] = ['off', 'error'];
export const STOP_ENABLED_STATUSES: readonly AgentStatus[] = ['starting', 'running', 'error'];

export interface AgentLifecycleActionsProps {
  agent: Pick<AgentSummary, 'id' | 'name' | 'status'>;
  size?: 'sm' | 'default';
  /** Default `true`. `AgentPage` passes `false`: the page itself already
   *  is the terminal, so an Open button there would navigate to itself. */
  showOpen?: boolean;
}

type PendingAction = 'start' | 'stop' | null;

// Tooltips are only ever rendered while the matching button is disabled
// (see the per-button `!xEnabled && <Tooltip .../>` below) — these only
// need to cover the disabled reasons.
function startTooltip(status: AgentStatus, pending: PendingAction): string {
  if (pending !== null) {
    return ACTION_IN_PROGRESS_TOOLTIP;
  }
  return status === 'stopping' ? STOPPING_TOOLTIP : ALREADY_RUNNING_TOOLTIP;
}

function stopTooltip(status: AgentStatus, pending: PendingAction): string {
  if (pending !== null) {
    return ACTION_IN_PROGRESS_TOOLTIP;
  }
  return status === 'stopping' ? STOPPING_TOOLTIP : NOT_RUNNING_TOOLTIP;
}

export function AgentLifecycleActions({
  agent,
  size,
  showOpen = true,
}: AgentLifecycleActionsProps) {
  const { addNotification } = useNotifications();
  const navigate = useNavigate();
  const [pending, setPending] = useState<PendingAction>(null);
  const startRef = useRef<HTMLButtonElement>(null);
  const stopRef = useRef<HTMLButtonElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);

  const startEnabled = pending === null && START_ENABLED_STATUSES.includes(agent.status);
  const stopEnabled = pending === null && STOP_ENABLED_STATUSES.includes(agent.status);
  const openEnabled = agent.status === 'running';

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

  // #80 round-1 fix (sb-r1 LOW): keep the Button itself mounted across every
  // enabled/disabled transition — wrapping/unwrapping it in a Tooltip on
  // every transition remounts the Button (Tooltip used to re-render its child
  // onto a different element), dropping keyboard focus mid-click whenever a
  // start/stop reply flips `enabled`.
  //
  // #80 round-3 fix (review-80-r3 M1): a child-cloning Tooltip has no way to
  // be told to hide once mounted, so a bubble open at the moment a button
  // flips disabled → enabled (e.g. `stopping` → `off`, poll-driven) got
  // stuck visible with `bodyContent === ''` and `aria-describedby` still
  // set — round 2's `isVisible={false}`/`trigger='manual'` toggle never ran
  // the `[isVisible]` effect because both branches already resolved to
  // `false`. Fixed with the ref form instead: the Tooltip is a *sibling* of
  // the Button, targeting it via `triggerRef`, and is only rendered at all
  // while disabled. The Button node itself never moves (the round-1 fix
  // above still holds); only the Tooltip mounts/unmounts, and unmounting it
  // tears down its listeners, its popper and the `aria-describedby` it
  // added — nothing is left dangling when a reply flips `enabled`.
  return (
    <>
      <Button
        ref={startRef}
        variant="secondary"
        size={size}
        isAriaDisabled={!startEnabled}
        isLoading={pending === 'start'}
        icon={<PlayIcon />}
        aria-label={`Start ${agent.name}`}
        onClick={() => void run('start')}
      >
        Start
      </Button>
      {!startEnabled && (
        <Tooltip triggerRef={startRef} content={startTooltip(agent.status, pending)} />
      )}
      <Button
        ref={stopRef}
        variant="secondary"
        size={size}
        isAriaDisabled={!stopEnabled}
        isLoading={pending === 'stop'}
        icon={<StopIcon />}
        aria-label={`Stop ${agent.name}`}
        onClick={() => void run('stop')}
      >
        Stop
      </Button>
      {!stopEnabled && (
        <Tooltip triggerRef={stopRef} content={stopTooltip(agent.status, pending)} />
      )}
      {showOpen && (
        <>
          <Button
            ref={openRef}
            variant="secondary"
            size={size}
            isAriaDisabled={!openEnabled}
            icon={<TerminalIcon />}
            aria-label={`Open terminal of ${agent.name}`}
            onClick={() => navigate(`/agents/${agent.id}`)}
          >
            Open
          </Button>
          {!openEnabled && <Tooltip triggerRef={openRef} content={NOT_RUNNING_TOOLTIP} />}
        </>
      )}
    </>
  );
}
