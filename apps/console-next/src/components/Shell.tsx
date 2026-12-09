/** The app shell (#522): one persistent sidebar and the routed main area,
 *  wrapped in the agent and session providers for the whole tree. */
import type { ReactElement, ReactNode } from 'react';
import { AgentsProvider } from '../data/agents';
import { SessionsProvider } from '../data/sessions';
import { Sidebar } from './Sidebar';

export interface ShellProps {
  children: ReactNode;
  onNewAgent: () => void;
}

export function Shell({ children, onNewAgent }: ShellProps): ReactElement {
  return (
    <AgentsProvider>
      <SessionsProvider>
        <div className="app">
          <Sidebar onNewAgent={onNewAgent} />
          <main className="app-main">{children}</main>
        </div>
      </SessionsProvider>
    </AgentsProvider>
  );
}
