/**
 * Status-transition toasts (#82) and presence toasts (#203) — wire
 * `agentStore`'s two transition detectors to the notification drawer/toast
 * queue. Each hook mounts once in `pages/Agents.tsx` and once in
 * `pages/AgentPage.tsx` (separate routes, never mounted together, so there
 * are no duplicate toasts). Status is always `off` today
 * (`docs/architecture/api.md`), so no status transition fires yet; this is
 * proven by unit tests with scripted fixtures. Presence toasts (blocked /
 * done) are rate-limited per agent per state (module-level map, 60 s) so a
 * flapping harness cannot spam the queue (review L5).
 */

import {
  type AgentPresenceTransition,
  type AgentStatusTransition,
  subscribePresenceTransitions,
  subscribeTransitions,
} from '@agents-jukebox/client-logic/agentStore';
import { useEffect } from 'react';
import type { NewNotification } from '../contexts/NotificationContext';
import { useNotifications } from '../contexts/NotificationContext';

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

// #203 — presence toasts. `msg` is untrusted harness text: it rides the
// notification object only (rendered as text by `AlertToastGroup`, never
// logged) and is never echoed to the console.
export const PRESENCE_TOAST_RATE_MS = 60_000;
const presenceToastAt = new Map<string, number>(); // `<agentId>:<state>` → epoch ms

export function presenceNotification(t: AgentPresenceTransition): NewNotification | null {
  if (t.to === 'blocked') {
    return {
      variant: 'warning',
      title: `${t.agent.name} needs you`,
      ...(t.agent.presence?.msg !== undefined
        ? { description: `waiting for you: ${t.agent.presence.msg}` }
        : {}),
    };
  }
  if (t.to === 'done') {
    return { variant: 'success', title: `${t.agent.name} is done` };
  }
  return null;
}

// Rate limit per agent per state word, module lifetime (reset per session):
// the first toast for a `<agentId>:<state>` key fires immediately; a repeat
// within 60 s is dropped, not queued.
export function presenceToastAllowed(agentId: string, state: string, now: number): boolean {
  const key = `${agentId}:${state}`;
  const last = presenceToastAt.get(key);
  if (last !== undefined && now - last < PRESENCE_TOAST_RATE_MS) {
    return false;
  }
  presenceToastAt.set(key, now);
  return true;
}

export function useAgentPresenceNotifications(): void {
  const { addNotification } = useNotifications();
  useEffect(
    () =>
      subscribePresenceTransitions((transitions) => {
        for (const t of transitions) {
          const notification = presenceNotification(t);
          if (notification && presenceToastAllowed(t.agent.id, t.to, Date.now())) {
            addNotification(notification);
          }
        }
      }),
    [addNotification],
  );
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
