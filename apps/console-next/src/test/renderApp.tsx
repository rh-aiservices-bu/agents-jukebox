/** The test renderer: the UI provider, a MemoryRouter with basename `/next`,
 *  the shipped settings defaults and a session stub (admin by default; pass
 *  `roles: []` for a non-admin). */
import { type RenderResult, render } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { SessionContext, type SessionUser } from '../auth/AuthGate';
import { DEFAULT_SETTINGS, type Settings } from '../settings/store';
import { UiProvider } from '../settings/UiProvider';
import { TEST_THEME } from './theme';

export const TEST_SESSION: SessionUser = {
  user: {
    sub: 'user-1',
    username: 'admin@example.com',
    email: 'admin@example.com',
    groups: [],
    roles: ['admin'],
    authMode: 'oauth',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  },
  authInfo: null,
  signOut: async () => {},
};

export interface RenderWithUiOptions {
  entries?: string[];
  settings?: Settings;
  session?: SessionUser;
}

export function renderWithUi(
  ui: ReactNode,
  options: RenderWithUiOptions = {},
): RenderResult {
  const session = options.session ?? TEST_SESSION;
  return render(
    <SessionContext.Provider value={session}>
      <UiProvider
        initialSettings={options.settings ?? DEFAULT_SETTINGS}
        initialTheme={TEST_THEME}
        baseTheme={TEST_THEME}
        initialThemeIndex={[{ id: 'redhat', name: 'Red Hat', file: 'themes/redhat.json' }]}
      >
        <MemoryRouter basename="/next" initialEntries={options.entries ?? ['/next/']}>
          {ui as ReactElement}
        </MemoryRouter>
      </UiProvider>
    </SessionContext.Provider>,
  );
}
