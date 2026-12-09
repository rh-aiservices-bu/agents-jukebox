/** The app's routes (#522). `main.tsx` owns the router; this component is
 *  exported for the tests, which mount it under a MemoryRouter. */
import { type ReactElement, useState } from 'react';
import { Route, Routes } from 'react-router';
import { AuthGate, useSession } from './auth/AuthGate';
import { Shell } from './components/Shell';
import { Home } from './pages/Home';
import { NotFound } from './pages/NotFound';
import { Workspace } from './pages/Workspace';

function NewAgentPlaceholder({ onClose }: { onClose: () => void }): ReactElement {
  const { authInfo } = useSession();
  return (
    <div className="dialog-backdrop">
      <div className="dialog" role="dialog" aria-label="New agent">
        <h2>New agent</h2>
        <p className="muted">
          The examples gallery and the from-an-offering-file path arrive with the gallery build.
          Until then, create agents in the classic console.
        </p>
        {authInfo?.recordStoreUrl !== undefined ? (
          <p>
            <a
              className="btn btn-quiet btn-small"
              href={authInfo.recordStoreUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open the Record Store
            </a>
          </p>
        ) : null}
        <div className="dialog-actions">
          <a className="btn btn-quiet" href="/">
            Classic console
          </a>
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

export function App(): ReactElement {
  const [newAgentOpen, setNewAgentOpen] = useState(false);
  return (
    <AuthGate>
      <Shell onNewAgent={() => setNewAgentOpen(true)}>
        <Routes>
          <Route path="/" element={<Home onNewAgent={() => setNewAgentOpen(true)} />} />
          <Route path="/agents/:agentId" element={<Workspace />} />
          <Route path="/agents/:agentId/terminal" element={<Workspace />} />
          <Route path="/agents/:agentId/sessions/:sessionId" element={<Workspace />} />
          <Route path="/agents/:agentId/settings" element={<Workspace settingsOpen />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </Shell>
      {newAgentOpen ? <NewAgentPlaceholder onClose={() => setNewAgentOpen(false)} /> : null}
    </AuthGate>
  );
}
