/**
 * Session lists for the sidebar and the chat picker (#522). One
 * `listSessions` read per agent, at most four in flight, each guarded by a
 * per-agent generation so a stale response can never overwrite a newer one.
 * No polling: the open conversation is streamed, and the list refreshes on
 * window focus, after a create and after a turn's file activity.
 */

import { listSessions } from '@agents-jukebox/client-logic/sessionApi';
import type { SessionSummary } from '@agents-jukebox/shared';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAgentsContext } from './agents';

export const SESSION_LIST_CONCURRENCY = 4;

export interface SessionsContextValue {
  byAgent: Record<string, SessionSummary[] | undefined>;
  errors: Record<string, string>;
  refreshAgent: (agentId: string) => Promise<void>;
  refreshAll: (agentIds: readonly string[]) => Promise<void>;
}

export const SessionsContext = createContext<SessionsContextValue | undefined>(undefined);

export function useSessionsContext(): SessionsContextValue {
  const value = useContext(SessionsContext);
  if (value === undefined) {
    throw new Error('useSessionsContext must be used inside SessionsProvider');
  }
  return value;
}

export function SessionsProvider({ children }: { children: ReactNode }): ReactNode {
  const [byAgent, setByAgent] = useState<Record<string, SessionSummary[] | undefined>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const { agents } = useAgentsContext();
  const generations = useRef(new Map<string, number>());
  const inFlight = useRef(0);
  const queue = useRef<Array<() => void>>([]);

  const runNext = useCallback(() => {
    while (inFlight.current < SESSION_LIST_CONCURRENCY) {
      const next = queue.current.shift();
      if (next === undefined) return;
      inFlight.current += 1;
      next();
    }
  }, []);

  const refreshAgent = useCallback(
    (agentId: string): Promise<void> => {
      const generation = (generations.current.get(agentId) ?? 0) + 1;
      generations.current.set(agentId, generation);
      // Executor form: the app's ES2022 lib predates `Promise.withResolvers`
      // (the same exception as `sessionApi.ts`'s upload path).
      return new Promise<void>((resolve) => {
        const task = (): void => {
          void listSessions(agentId)
            .then((page) => {
              if (generations.current.get(agentId) !== generation) return;
              setByAgent((current) => ({ ...current, [agentId]: page.sessions }));
              setErrors((current) => {
                if (!(agentId in current)) return current;
                const next = { ...current };
                delete next[agentId];
                return next;
              });
            })
            .catch((err: unknown) => {
              if (generations.current.get(agentId) !== generation) return;
              setErrors((current) => ({
                ...current,
                [agentId]: err instanceof Error ? err.message : 'Could not load sessions.',
              }));
            })
            .finally(() => {
              inFlight.current -= 1;
              runNext();
              resolve();
            });
        };
        queue.current.push(task);
        runNext();
      });
    },
    [runNext],
  );

  const refreshAll = useCallback(
    async (agentIds: readonly string[]): Promise<void> => {
      await Promise.all(agentIds.map((agentId) => refreshAgent(agentId)));
    },
    [refreshAgent],
  );

  // Focus refresh: the list catches up when the user comes back to the tab.
  const agentKey = agents.map((agent) => agent.id).join(',');
  const agentsRef = useRef<readonly string[]>([]);
  useEffect(() => {
    const ids = agentKey === '' ? [] : agentKey.split(',');
    agentsRef.current = ids;
    // First sight of an agent (or a changed roster) loads its sessions.
    void refreshAll(ids);
  }, [agentKey, refreshAll]);

  useEffect(() => {
    const onFocus = (): void => {
      void refreshAll(agentsRef.current);
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshAll]);

  const value = useMemo<SessionsContextValue>(
    () => ({ byAgent, errors, refreshAgent, refreshAll }),
    [byAgent, errors, refreshAgent, refreshAll],
  );

  return <SessionsContext.Provider value={value}>{children}</SessionsContext.Provider>;
}
