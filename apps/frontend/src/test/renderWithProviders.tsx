import { type RenderResult, render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { vi } from 'vitest';
import { AuthProvider } from '../contexts/AuthContext';
import { ConnectionProvider, HEALTH_PATH } from '../contexts/ConnectionContext';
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

/** `fetch` accepts a string, a `URL`, or a `Request`; all three name the health path. */
function isHealthRequest(input: unknown): boolean {
  if (typeof input === 'string') {
    return input === HEALTH_PATH;
  }
  if (input instanceof URL) {
    return input.pathname === HEALTH_PATH;
  }
  // A Request's url is absolute (relative cannot be constructed without a base).
  return input instanceof Request && new URL(input.url).pathname === HEALTH_PATH;
}

export interface RenderOptions {
  route?: string;
  redirect?: (url: string) => void;
  /** Default `'connected'`; `'failed'` makes the health check fail. */
  health?: 'connected' | 'failed';
}

export function renderWithProviders(
  ui: ReactElement,
  { route = '/', redirect = vi.fn(), health = 'connected' }: RenderOptions = {},
): RenderResult & { redirect: (url: string) => void } {
  // Capture at render, delegate per call: tests install their stub before
  // rendering and then mutate the handlers object (Agents.test.tsx), so a
  // snapshot of the handlers would go stale.
  const capturedFetch = globalThis.fetch;
  const healthReply =
    health === 'failed'
      ? { ok: false, status: 503, json: async () => ({ error: { code: 'unavailable' } }) }
      : { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
  const installed = (async (input: unknown, init?: RequestInit) => {
    if (isHealthRequest(input)) {
      return healthReply;
    }
    // With no stub installed the provider stack must stay offline: happy-dom
    // logs every failed request (lib/fetch/Fetch.js:539), and a connected
    // health stub makes AuthProvider fetch /api/auth/* for real. Answer like
    // stubApi's unstubbed path instead.
    if (!vi.isMockFunction(capturedFetch)) {
      return {
        ok: false,
        status: 404,
        json: async () => ({ error: { code: 'route_not_found', message: 'not stubbed' } }),
      };
    }
    return capturedFetch(input as RequestInfo, init);
  }) as unknown as typeof fetch;
  vi.stubGlobal('fetch', installed);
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
  return {
    ...result,
    redirect,
    unmount: () => {
      result.unmount();
      // Order-independent: a test's own `vi.unstubAllGlobals()` may already
      // have restored the real fetch (this file's setup `cleanup()` and a
      // test file's own afterEach run in an order no test controls).
      if (globalThis.fetch === installed) {
        globalThis.fetch = capturedFetch;
      }
    },
  };
}
