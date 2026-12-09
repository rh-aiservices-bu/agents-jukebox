import { stubApi } from '@agents-jukebox/client-logic/testing';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { anonymousApi, authenticatedApi, ME_ADMIN, ME_USER } from '../test/fixtures';
import { renderWithProviders } from '../test/renderWithProviders';
import { MAX_TIMER_MS, useAuth } from './AuthContext';
import { useNotifications } from './NotificationContext';

function AuthProbe() {
  const auth = useAuth();
  const { notifications } = useNotifications();
  return (
    <div>
      <output data-testid="status">{auth.status}</output>
      <output data-testid="notice">{auth.notice ?? ''}</output>
      <output data-testid="username">{auth.user?.username ?? ''}</output>
      <output data-testid="isAdmin">{String(auth.isAdmin)}</output>
      <output data-testid="recordStoreUrl">{auth.recordStoreUrl ?? ''}</output>
      <output data-testid="notification-count">{notifications.length}</output>
      <button type="button" onClick={auth.login}>
        Login
      </button>
      <button type="button" onClick={() => void auth.logout()}>
        Logout
      </button>
    </div>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

describe('AuthProvider', () => {
  it('becomes authenticated for a 200 /me', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<AuthProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/));
    expect(screen.getByTestId('username')).toHaveTextContent(/^alice$/);
    expect(screen.getByTestId('isAdmin')).toHaveTextContent(/^false$/);
  });

  it('reports isAdmin for an admin user', async () => {
    stubApi(authenticatedApi(ME_ADMIN));
    renderWithProviders(<AuthProbe />);
    await waitFor(() => expect(screen.getByTestId('isAdmin')).toHaveTextContent(/^true$/));
  });

  // #380 — the public Record Store address rides `/api/auth/info`.
  it('exposes recordStoreUrl from /api/auth/info', async () => {
    stubApi(
      authenticatedApi(ME_USER, {
        'GET /api/auth/info': {
          status: 200,
          body: {
            mode: 'oauth',
            oauthLoginUrl: '/api/auth/login',
            recordStoreUrl: 'https://record-store.example.com',
          },
        },
      }),
    );
    renderWithProviders(<AuthProbe />);
    await waitFor(() =>
      expect(screen.getByTestId('recordStoreUrl')).toHaveTextContent(
        'https://record-store.example.com',
      ),
    );
  });

  it('recordStoreUrl is undefined when the info body omits it', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<AuthProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/));
    expect(screen.getByTestId('recordStoreUrl')).toHaveTextContent(/^$/);
  });

  it('becomes unauthenticated for a 401 /me with no notice', async () => {
    stubApi(anonymousApi());
    renderWithProviders(<AuthProbe />);
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/),
    );
    expect(screen.getByTestId('notice')).toHaveTextContent(/^$/);
  });

  it('becomes denied for a 403 /me', async () => {
    stubApi(authenticatedApi(ME_USER, { 'GET /api/auth/me': { status: 403 } }));
    renderWithProviders(<AuthProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^denied$/));
  });

  it('becomes unauthenticated with auth_unavailable on a 500 /me', async () => {
    stubApi(authenticatedApi(ME_USER, { 'GET /api/auth/me': { status: 500 } }));
    renderWithProviders(<AuthProbe />);
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/),
    );
    expect(screen.getByTestId('notice')).toHaveTextContent(/^auth_unavailable$/);
  });

  it('becomes unauthenticated with auth_unavailable when /me rejects', async () => {
    stubApi(authenticatedApi(ME_USER, { 'GET /api/auth/me': new Error('network down') }));
    renderWithProviders(<AuthProbe />);
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/),
    );
    expect(screen.getByTestId('notice')).toHaveTextContent(/^auth_unavailable$/);
  });

  it('reads and strips a known auth_error from the URL', async () => {
    stubApi(anonymousApi());
    const { getByTestId } = renderWithProviders(<AuthProbe />, {
      route: '/?auth_error=state_expired',
    });
    await waitFor(() => expect(getByTestId('notice')).toHaveTextContent(/^state_expired$/));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/$/));
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/),
    );
  });

  it('skips the auth_error strip for a pathname starting with // (security review L1)', async () => {
    stubApi(anonymousApi());
    const { getByTestId } = renderWithProviders(<AuthProbe />, {
      route: '//evil.example/?auth_error=state_expired',
    });
    // The notice is still read from the query string…
    await waitFor(() => expect(getByTestId('notice')).toHaveTextContent(/^state_expired$/));
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/),
    );
    // …and the strip is skipped. `history.replaceState` would throw a
    // SecurityError for a `//` pathname, so the observable contract is the
    // query string left intact after the passive effect settles (MemoryRouter
    // never throws, so "still there" is the only assertion available).
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId('location')).toHaveTextContent(
      /^\/\/evil\.example\/\?auth_error=state_expired$/,
    );
  });

  it('maps an unknown auth_error value to login_failed', async () => {
    stubApi(anonymousApi());
    renderWithProviders(<AuthProbe />, { route: '/?auth_error=%3Cscript%3E' });
    await waitFor(() => expect(screen.getByTestId('notice')).toHaveTextContent(/^login_failed$/));
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/),
    );
  });

  it('clears a stale auth_error notice once a valid session loads', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<AuthProbe />, { route: '/?auth_error=state_expired' });
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/));
    expect(screen.getByTestId('notice')).toHaveTextContent(/^$/);
  });

  it('login redirects to the oauth login url', async () => {
    stubApi(anonymousApi());
    const { redirect } = renderWithProviders(<AuthProbe />);
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Login' }));
    expect(redirect).toHaveBeenCalledWith('/api/auth/login');
  });

  it('login does nothing when auth info failed to load', async () => {
    stubApi(anonymousApi({ 'GET /api/auth/info': { status: 500 } }));
    const { redirect } = renderWithProviders(<AuthProbe />);
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Login' }));
    expect(redirect).not.toHaveBeenCalled();
  });

  it('logout with an endSessionUrl redirects there', async () => {
    stubApi(
      authenticatedApi(ME_USER, {
        'POST /api/auth/logout': {
          status: 200,
          body: { status: 'success', endSessionUrl: 'https://kc.example/logout?x=1' },
        },
      }),
    );
    const { redirect } = renderWithProviders(<AuthProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/));
    fireEvent.click(screen.getByRole('button', { name: 'Logout' }));
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/),
    );
    expect(redirect).toHaveBeenCalledWith('https://kc.example/logout?x=1');
  });

  it.each(['javascript:alert(1)', 'ftp://kc.example/logout', 'http://'])(
    'logout does not redirect for a non-http(s) endSessionUrl (%s)',
    async (endSessionUrl) => {
      stubApi(
        authenticatedApi(ME_USER, {
          'POST /api/auth/logout': {
            status: 200,
            body: { status: 'success', endSessionUrl },
          },
        }),
      );
      const { redirect } = renderWithProviders(<AuthProbe />);
      await waitFor(() =>
        expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/),
      );
      fireEvent.click(screen.getByRole('button', { name: 'Logout' }));
      await waitFor(() =>
        expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/),
      );
      expect(redirect).not.toHaveBeenCalled();
    },
  );

  it('logout without endSessionUrl stays local', async () => {
    stubApi(
      authenticatedApi(ME_USER, {
        'POST /api/auth/logout': { status: 200, body: { status: 'success' } },
      }),
    );
    const { redirect } = renderWithProviders(<AuthProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/));
    fireEvent.click(screen.getByRole('button', { name: 'Logout' }));
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/),
    );
    expect(redirect).not.toHaveBeenCalled();
  });

  it('logout failure (500) keeps the user signed in and notifies', async () => {
    stubApi(authenticatedApi(ME_USER, { 'POST /api/auth/logout': { status: 500 } }));
    renderWithProviders(<AuthProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/));
    fireEvent.click(screen.getByRole('button', { name: 'Logout' }));
    await waitFor(() => expect(screen.getByTestId('notification-count')).toHaveTextContent(/^1$/));
    expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/);
  });

  it('logout failure (network) keeps the user signed in and notifies', async () => {
    stubApi(authenticatedApi(ME_USER, { 'POST /api/auth/logout': new Error('network down') }));
    renderWithProviders(<AuthProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/));
    fireEvent.click(screen.getByRole('button', { name: 'Logout' }));
    await waitFor(() => expect(screen.getByTestId('notification-count')).toHaveTextContent(/^1$/));
    expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/);
  });

  it('expires the session when expiresAt is reached', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const soon = { ...ME_USER, expiresAt: new Date(Date.now() + 30).toISOString() };
    stubApi(authenticatedApi(soon));
    renderWithProviders(<AuthProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/));
    await act(async () => {
      vi.advanceTimersByTime(40);
    });
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/),
    );
    expect(screen.getByTestId('notice')).toHaveTextContent(/^session_expired$/);
    vi.useRealTimers();
  });

  it('never calls /api/auth/* while the health check keeps failing', async () => {
    const mock = stubApi({});
    renderWithProviders(<AuthProbe />, { health: 'failed' });
    // Give the connection loop (maxWaitMs=20 in renderWithProviders) time to give up.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByTestId('status')).toHaveTextContent(/^loading$/);
    expect(mock).not.toHaveBeenCalledWith('/api/auth/info', expect.anything());
    expect(mock).not.toHaveBeenCalledWith('/api/auth/me', expect.anything());
  });

  it('stays authenticated when expiresAt is far enough out to overflow the timer guard', async () => {
    const farFuture = {
      ...ME_USER,
      expiresAt: new Date(Date.now() + MAX_TIMER_MS + 1_000).toISOString(),
    };
    stubApi(authenticatedApi(farFuture));
    renderWithProviders(<AuthProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/);
  });

  it('never stores anything in localStorage or sessionStorage', async () => {
    stubApi(
      authenticatedApi(ME_USER, {
        'POST /api/auth/logout': { status: 200, body: { status: 'success' } },
      }),
    );
    renderWithProviders(<AuthProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/));
    fireEvent.click(screen.getByRole('button', { name: 'Logout' }));
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/),
    );
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('a mid-session auth:unauthorized event ends the session', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<AuthProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/));
    act(() => {
      window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    });
    expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/);
    expect(screen.getByTestId('notice')).toHaveTextContent(/^session_expired$/);
    expect(screen.getByTestId('username')).toHaveTextContent(/^$/);
  });

  it('an auth:unauthorized event while already unauthenticated leaves the notice alone (quality review M1)', async () => {
    stubApi(anonymousApi());
    renderWithProviders(<AuthProbe />);
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/),
    );
    act(() => {
      window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    });
    expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/);
    expect(screen.getByTestId('notice')).toHaveTextContent(/^$/);
  });

  it('a 401 that arrives just after a deliberate logout does not resurrect "session expired" (quality review M1)', async () => {
    stubApi(
      authenticatedApi(ME_USER, {
        'POST /api/auth/logout': { status: 200, body: { status: 'success' } },
      }),
    );
    renderWithProviders(<AuthProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^authenticated$/));
    fireEvent.click(screen.getByRole('button', { name: 'Logout' }));
    await waitFor(() =>
      expect(screen.getByTestId('status')).toHaveTextContent(/^unauthenticated$/),
    );
    expect(screen.getByTestId('notice')).toHaveTextContent(/^$/);
    // A GET that was in flight when Log out was clicked settles 401 after
    // `logout()` already cleared the notice.
    act(() => {
      window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    });
    expect(screen.getByTestId('notice')).toHaveTextContent(/^$/);
  });
});
