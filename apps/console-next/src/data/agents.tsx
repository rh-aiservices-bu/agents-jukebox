/**
 * Agents for the shell (#522): one `useAgents()` subscription (the shared
 * 500 ms poll) plus one `GET /api/harnesses` read that maps each harness key
 * to its declared interfaces. The catalog is optional: when the read fails,
 * both views are offered (the workspace then trusts `primaryInterface`).
 */

import { refresh as refreshAgents, useAgents } from '@agents-jukebox/client-logic/agentStore';
import { apiJson } from '@agents-jukebox/client-logic/api';
import type { AgentSummary } from '@agents-jukebox/shared';
import {
  type Harness,
  type HarnessCatalogEntry,
  type HarnessInterface,
  harnessesPath,
} from '@agents-jukebox/shared';
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from 'react';

export interface AgentsContextValue {
  agents: AgentSummary[];
  loading: boolean;
  truncated: boolean;
  error?: string;
  /** `undefined` = the catalog read failed; both views are offered. */
  interfaces: Record<string, HarnessInterface[]> | undefined;
  refresh: () => Promise<void>;
}

export const AgentsContext = createContext<AgentsContextValue | undefined>(undefined);

export function useAgentsContext(): AgentsContextValue {
  const value = useContext(AgentsContext);
  if (value === undefined) {
    throw new Error('useAgentsContext must be used inside AgentsProvider');
  }
  return value;
}

export function useHarnessInterfaces(): Record<string, HarnessInterface[]> | undefined {
  return useAgentsContext().interfaces;
}

export function agentInterfaces(
  agent: AgentSummary,
  catalog: Record<string, HarnessInterface[]> | undefined,
): HarnessInterface[] | undefined {
  return catalog?.[agent.harness];
}

export function AgentsProvider({ children }: { children: ReactNode }): ReactNode {
  const store = useAgents();
  const [interfaces, setInterfaces] = useState<Record<string, HarnessInterface[]> | undefined>(
    undefined,
  );

  useEffect(() => {
    let cancelled = false;
    void apiJson<HarnessCatalogEntry[]>(harnessesPath())
      .then((entries) => {
        if (cancelled) return;
        const map: Record<string, HarnessInterface[]> = {};
        for (const entry of entries) {
          map[entry.key as Harness] = entry.interfaces;
        }
        setInterfaces(map);
      })
      .catch(() => {
        // Both views stay available; the workspace falls back to
        // `primaryInterface` for its default tab.
        if (!cancelled) setInterfaces(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const value = useMemo<AgentsContextValue>(
    () => ({
      agents: store.agents,
      loading: store.loading,
      truncated: store.truncated,
      ...(store.error === undefined ? {} : { error: store.error }),
      interfaces,
      refresh: refreshAgents,
    }),
    [store.agents, store.loading, store.truncated, store.error, interfaces],
  );

  return <AgentsContext.Provider value={value}>{children}</AgentsContext.Provider>;
}
