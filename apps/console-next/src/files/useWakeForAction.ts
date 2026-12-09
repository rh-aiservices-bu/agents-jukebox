/**
 * Explicit-action wake (#522). A stopped agent is started ONLY by a Start
 * click, a Send or a file drop — never by rendering a pane. The caller runs
 * this from the drop/picker/send handler; it starts the agent when needed,
 * waits (bounded) for `running` plus a usable channel, opens a session when
 * there is none, then runs the action. Pure hook with test seams.
 */
import { startAgent as startAgentDefault } from '@agents-jukebox/client-logic/agentApi';
import { createSession as createSessionDefault } from '@agents-jukebox/client-logic/sessionApi';
import type { AgentSummary } from '@agents-jukebox/shared';
import { useCallback, useRef } from 'react';

export const WAKE_ACTION_TIMEOUT_MS = 120_000;
export const WAKE_ACTION_POLL_MS = 500;

/** The bounded wait expired; the caller shows `WAKE_TIMEOUT_MESSAGE`. */
export class WakeTimeoutError extends Error {
  constructor() {
    super('wake_timeout');
    this.name = 'WakeTimeoutError';
  }
}

export interface WakeForActionOptions {
  agentId: string;
  agent: AgentSummary | undefined;
  sessionId: string | undefined;
  refreshAgents: () => Promise<void>;
  /** Test seams; production uses the shared API functions. */
  startAgentFn?: (id: string) => Promise<unknown>;
  createSessionFn?: (id: string) => Promise<{ id: string }>;
  wakeTimeoutMs?: number;
  pollMs?: number;
}

export type WakeAction = (sessionId: string) => Promise<void>;

export function waitForRunningAgent(
  read: () => AgentSummary | undefined,
  refreshAgents: () => Promise<void>,
  deadline: number,
  pollMs: number,
): Promise<void> {
  return (async () => {
    for (;;) {
      const agent = read();
      const channel = agent?.channelState ?? null;
      if (
        agent?.status === 'running' &&
        (channel === 'connected' || channel === 'none' || channel === null)
      ) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new WakeTimeoutError();
      }
      await refreshAgents();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, pollMs);
      });
    }
  })();
}

export function useWakeForAction(
  options: WakeForActionOptions,
): (action: WakeAction) => Promise<void> {
  const latest = useRef(options);
  latest.current = options;

  return useCallback(async (action: WakeAction): Promise<void> => {
    const {
      agentId,
      refreshAgents,
      startAgentFn = startAgentDefault,
      createSessionFn = createSessionDefault,
      wakeTimeoutMs = WAKE_ACTION_TIMEOUT_MS,
      pollMs = WAKE_ACTION_POLL_MS,
    } = latest.current;
    const running = (): AgentSummary | undefined => latest.current.agent;

    const current = running();
    if (current !== undefined && current.status !== 'running' && current.status !== 'starting') {
      await startAgentFn(agentId);
    }
    if (running()?.status !== 'running') {
      await waitForRunningAgent(running, refreshAgents, Date.now() + wakeTimeoutMs, pollMs);
    }
    let sessionId = latest.current.sessionId;
    if (sessionId === undefined) {
      const created = await createSessionFn(agentId);
      sessionId = created.id;
    }
    await action(sessionId);
  }, []);
}
