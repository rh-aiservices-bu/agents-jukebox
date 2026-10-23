/**
 * Status-transition toasts (#82) — wires `agentStore`'s transition detector
 * to the notification drawer/toast queue. Mounted once in `pages/Agents.tsx`
 * and once in `pages/AgentPage.tsx` (separate routes, never mounted
 * together, so there are no duplicate toasts). Status is always `off` today
 * (`docs/architecture/api.md`), so no transition fires yet; this is proven
 * by unit tests with scripted fixtures.
 */
import { useEffect } from 'react';
import type { NewNotification } from '../contexts/NotificationContext';
import { useNotifications } from '../contexts/NotificationContext';
import { type AgentStatusTransition, subscribeTransitions } from './agentStore';

// Only settled states get a toast; `starting`/`stopping` are transient and
// usually user-initiated, so a toast there would be noise.
export function transitionNotification(t: AgentStatusTransition): NewNotification | null {
  if (t.to === 'running') {
    return { variant: 'success', title: `${t.agent.name} is running` };
  }
  if (t.to === 'off') {
    return { variant: 'info', title: `${t.agent.name} stopped` };
  }
  if (t.to === 'error') {
    return {
      variant: 'danger',
      title: `${t.agent.name} failed`,
      description: 'The agent runtime reported an error.',
    };
  }
  return null;
}

export function useAgentStatusNotifications(): void {
  const { addNotification } = useNotifications();
  useEffect(
    () =>
      subscribeTransitions((transitions) => {
        for (const t of transitions) {
          const notification = transitionNotification(t);
          if (notification) {
            addNotification(notification);
          }
        }
      }),
    [addNotification],
  );
}
