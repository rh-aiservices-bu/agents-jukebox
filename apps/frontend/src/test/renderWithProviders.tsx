import { type RenderResult, render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { vi } from 'vitest';
import { AuthProvider } from '../contexts/AuthContext';
import { ConnectionProvider } from '../contexts/ConnectionContext';
import { NotificationProvider } from '../contexts/NotificationContext';

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {location.pathname}
      {location.search}
    </output>
  );
}

export function renderWithProviders(
  ui: ReactElement,
  { route = '/', redirect = vi.fn() }: { route?: string; redirect?: (url: string) => void } = {},
): RenderResult & { redirect: (url: string) => void } {
  const result = render(
    <NotificationProvider>
      <MemoryRouter initialEntries={[route]}>
        <ConnectionProvider initialDelayMs={1} maxDelayMs={1} maxWaitMs={20}>
          <AuthProvider redirect={redirect}>
            {ui}
            <LocationProbe />
          </AuthProvider>
        </ConnectionProvider>
      </MemoryRouter>
    </NotificationProvider>,
  );
  return { ...result, redirect };
}
