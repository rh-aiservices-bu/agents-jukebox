/**
 * #586 — a transition fast-follow on top of the shared 500 ms agent poll
 * (#361's bound). While the open agent is starting or its chat channel is
 * not connected yet, the page refreshes the store every 250 ms; it stops as
 * soon as the agent is `running`/`connected` (or off). The 500 ms list poll
 * is untouched: other pages and the notification drawers depend on it.
 */
import type { AgentChannelState, AgentStatus } from '@agents-jukebox/shared';
import { useEffect } from 'react';
import { refresh } from './agentStore';

/** The fast-follow cadence — half the list poll, so a transition lands
 *  within ~250 ms of the reconciler's observation. */
export const TRANSITION_POLL_MS = 250;

/** One spelling for "the page has a reason to look faster": a start in
 *  flight, or a chat channel that is not connected yet. `stopping`/`off`/
 *  `error` do not fast-follow (nothing will change within a tick). */
export function isTransitionPhase(
  status: AgentStatus,
  channelState: AgentChannelState | null | undefined,
): boolean {
  return status === 'starting' || channelState === 'connecting' || channelState === 'disconnected';
}

/** Runs the fast follow while `active`; cleans the timer on flip/unmount. */
export function useTransitionRefresh(active: boolean): void {
  useEffect(() => {
    if (!active) {
      return;
    }
    // One immediate read: the phase may have changed between the render that
    // set `active` and this effect.
    void refresh();
    const timer = window.setInterval(() => {
      void refresh();
    }, TRANSITION_POLL_MS);
    return () => window.clearInterval(timer);
  }, [active]);
}
