/**
 * Agent card secondary actions (#380) — a PatternFly dropdown mirroring the
 * dense card's lifecycle contract: Start/Stop post once then refresh and
 * toast a mapped error; Share/Configure navigate to the agent page's tab
 * deep link; Delete opens the existing confirm modal owned by the page.
 * Role gating here is presentation only — the backend re-decides every call
 * (invariant 8). Keyboard behavior (Enter opens, ArrowDown moves, Escape
 * closes and returns focus) is PF's, never custom div handlers.
 */

import { mapLifecycleError, startAgent, stopAgent } from '@agents-jukebox/client-logic/agentApi';
import { refresh } from '@agents-jukebox/client-logic/agentStore';
import type { AgentSummary } from '@agents-jukebox/shared';
import { Dropdown, DropdownItem, DropdownList, MenuToggle } from '@patternfly/react-core';
import EllipsisVIcon from '@patternfly/react-icons/dist/esm/icons/ellipsis-v-icon';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useNotifications } from '../contexts/NotificationContext';
import { agentTabPath } from '../lib/agentTabs';
import { START_ENABLED_STATUSES, STOP_ENABLED_STATUSES } from './AgentLifecycleActions';

export interface AgentCardMenuProps {
  agent: AgentSummary;
  onDelete: (agent: AgentSummary) => void;
}

export function AgentCardMenu({ agent, onDelete }: AgentCardMenuProps) {
  const { addNotification } = useNotifications();
  const navigate = useNavigate();
  const [isOpen, setIsOpen] = useState(false);
  const [pending, setPending] = useState<'start' | 'stop' | null>(null);
  const canShare = agent.role !== 'shared';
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

  return (
    <Dropdown
      isOpen={isOpen}
      onSelect={() => setIsOpen(false)}
      onOpenChange={setIsOpen}
      popperProps={{ position: 'right' }}
      shouldFocusToggleOnSelect
      toggle={(toggleRef) => (
        <MenuToggle
          ref={toggleRef}
          variant="plain"
          icon={<EllipsisVIcon />}
          aria-label={`Actions for ${agent.name}`}
          isExpanded={isOpen}
          onClick={() => setIsOpen((open) => !open)}
        />
      )}
    >
      <DropdownList>
        <DropdownItem key="start" isAriaDisabled={!startEnabled} onClick={() => void run('start')}>
          Start
        </DropdownItem>
        <DropdownItem key="stop" isAriaDisabled={!stopEnabled} onClick={() => void run('stop')}>
          Stop
        </DropdownItem>
        {canShare && (
          <DropdownItem key="share" onClick={() => navigate(agentTabPath(agent.id, 'sharing'))}>
            Share
          </DropdownItem>
        )}
        <DropdownItem
          key="configure"
          onClick={() => navigate(agentTabPath(agent.id, 'configuration'))}
        >
          Configure
        </DropdownItem>
        {canShare && (
          <DropdownItem
            key="delete"
            isDanger
            onClick={() => {
              setIsOpen(false);
              onDelete(agent);
            }}
          >
            Delete
          </DropdownItem>
        )}
      </DropdownList>
    </Dropdown>
  );
}
