/** The app's routes (#522). `main.tsx` owns the router; this component is
 *  exported for the tests, which mount it under a MemoryRouter. */
import { type ReactElement, useState } from 'react';
import { Route, Routes } from 'react-router';
import { NewAgentDialog } from './agents/NewAgentDialog';
import { AuthGate } from './auth/AuthGate';
import { Shell } from './components/Shell';
import { Approvals } from './pages/Approvals';
import { Home } from './pages/Home';
import { NotFound } from './pages/NotFound';
import { Workspace } from './pages/Workspace';

export function App(): ReactElement {
  const [newAgentOpen, setNewAgentOpen] = useState(false);
  return (
    <AuthGate>
      <Shell onNewAgent={() => setNewAgentOpen(true)}>
        <Routes>
          <Route path="/" element={<Home onNewAgent={() => setNewAgentOpen(true)} />} />
          <Route path="/approvals" element={<Approvals />} />
          <Route path="/agents/:agentId" element={<Workspace />} />
          <Route path="/agents/:agentId/chat" element={<Workspace />} />
          <Route path="/agents/:agentId/terminal" element={<Workspace />} />
          <Route path="/agents/:agentId/sessions/:sessionId" element={<Workspace />} />
          <Route path="/agents/:agentId/settings" element={<Workspace settingsOpen />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
        {/* The dialog reads the agent context, so it must render inside
         *  Shell's providers (a sibling of Shell throws on open). */}
        {newAgentOpen ? <NewAgentDialog onClose={() => setNewAgentOpen(false)} /> : null}
      </Shell>
    </AuthGate>
  );
}
