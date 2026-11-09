import '@patternfly/patternfly/patternfly.css';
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
