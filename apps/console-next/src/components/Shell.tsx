/** The app shell (#522): one persistent sidebar and the routed main area,
 *  wrapped in the agent and session providers for the whole tree. Notices
 *  live above the route, so a message outlives the view that raised it — a
 *  wake upload cancelled by navigation or by closing the dock still says so
 *  after the dock is gone. */
import type { ReactElement, ReactNode } from 'react';
import { AgentsProvider } from '../data/agents';
import { dismissNotice, useNotice } from '../data/notices';
import { SessionsProvider } from '../data/sessions';
import { Sidebar } from './Sidebar';

export function ShellNotice(): ReactElement | null {
  const notice = useNotice();
  if (notice === null) return null;
  return (
    <div className="shell-notice">
      <span role="status">{notice}</span>
      <button type="button" className="btn btn-quiet btn-small" onClick={dismissNotice}>
        Dismiss
      </button>
    </div>
  );
}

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
          <main className="app-main">
            <ShellNotice />
            {children}
          </main>
        </div>
      </SessionsProvider>
    </AgentsProvider>
  );
}
