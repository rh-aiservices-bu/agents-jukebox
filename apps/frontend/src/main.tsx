import '@patternfly/patternfly/patternfly.css';
// PF's utility classes (`.pf-v6-u-*`: text-color-disabled, screen-reader,
// …) live in the addons bundle, not in `patternfly.css` — without it the
// classes are silent no-ops.
import '@patternfly/patternfly/patternfly-addons.css';
import './assets/fonts/fonts.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';

import { App } from './App';
import { AuthProvider } from './contexts/AuthContext';
import { ConnectionProvider } from './contexts/ConnectionContext';
import { NotificationProvider } from './contexts/NotificationContext';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root element #root not found');
}

createRoot(rootElement).render(
  <StrictMode>
    <NotificationProvider>
      <BrowserRouter>
        <ConnectionProvider>
          <AuthProvider>
            <App />
          </AuthProvider>
        </ConnectionProvider>
      </BrowserRouter>
    </NotificationProvider>
  </StrictMode>,
);
