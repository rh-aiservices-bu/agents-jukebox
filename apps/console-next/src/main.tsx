/**
 * Boot (#522). Fonts first (the terminal measures after load), then the
 * saved settings and theme; a theme load failure is retried once, and only a
 * second failure replaces the document with the one unthemed message.
 */
import '@xterm/xterm/css/xterm.css';
import './styles/fonts.css';
import './styles/app.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { App } from './App';
import { BASENAME } from './app/paths';
import { loadSettings } from './settings/store';
import { UiProvider } from './settings/UiProvider';
import { applyTheme } from './theme/contract';
import { type LoadedInitialTheme, loadInitialTheme } from './theme/load';

async function boot(): Promise<void> {
  const settings = loadSettings();
  let loaded: LoadedInitialTheme | undefined;
  for (let attempt = 0; attempt < 2 && loaded === undefined; attempt += 1) {
    try {
      loaded = await loadInitialTheme(settings.theme);
    } catch {
      loaded = undefined;
    }
  }
  if (loaded === undefined) {
    document.body.textContent = 'The theme files could not be loaded.';
    return;
  }
  applyTheme(loaded.theme, settings.terminalMode);
  const root = document.getElementById('root');
  if (root === null) {
    document.body.textContent = 'The theme files could not be loaded.';
    return;
  }
  createRoot(root).render(
    <StrictMode>
      <UiProvider
        initialSettings={settings}
        initialTheme={loaded.theme}
        baseTheme={loaded.base}
        initialThemeIndex={loaded.index}
      >
        <BrowserRouter basename={BASENAME}>
          <App />
        </BrowserRouter>
      </UiProvider>
    </StrictMode>,
  );
}

void boot();
