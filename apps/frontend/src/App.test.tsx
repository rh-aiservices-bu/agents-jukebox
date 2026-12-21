import { AUTH_GROUP_REQUIRED_EVENT } from '@agents-jukebox/client-logic/api';
import { stubApi } from '@agents-jukebox/client-logic/testing';
import { AUTH_ERROR_CHANNEL } from '@agents-jukebox/shared';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { rememberLoginReturn } from './lib/loginReturn';
import {
  anonymousApi,
  authenticatedApi,
  ME_ADMIN,
  ME_USER,
  makeHarnessEntry,
} from './test/fixtures';
import { renderWithProviders } from './test/renderWithProviders';

vi.mock('./term/Terminal', () => {
  function Terminal(props: { agentId?: string }): string {
    return `${props.agentId}`;
  }
  return { Terminal };
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.classList.remove('pf-v6-theme-dark');
});

describe('App', () => {
  it('shows a retry button when health always fails', async () => {
    stubApi({});
    renderWithProviders(<App />, { health: 'failed' });
    expect(await screen.findByText('Unable to connect to server')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry connection' })).toBeInTheDocument();
  });

  it('anonymous at / lands on the login page and logs in via SSO', async () => {
    stubApi(anonymousApi());
    const redirect = vi.fn();
    renderWithProviders(<App />, { redirect });
    expect(
      await screen.findByRole('heading', { name: 'Log in to agents-jukebox' }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Log in with SSO' }));
    expect(redirect).toHaveBeenCalledWith('/api/auth/login');
  });

  it('shows the state_expired notice text', async () => {
    stubApi(anonymousApi());
    renderWithProviders(<App />, { route: '/?auth_error=state_expired' });
    expect(await screen.findByText('The sign-in request expired. Try again.')).toBeInTheDocument();
  });

  it('shows the session_too_large notice text', async () => {
    stubApi(anonymousApi());
    renderWithProviders(<App />, { route: '/?auth_error=session_too_large' });
    expect(
      await screen.findByText(
        'Your account belongs to too many groups to start a session. Contact an administrator.',
      ),
    ).toBeInTheDocument();
  });

  it('shows the group_required notice and the log-in-with-another-account action (#627)', async () => {
    stubApi(
      anonymousApi({
        'POST /api/auth/logout': {
          status: 200,
          body: { status: 'success', endSessionUrl: 'https://kc.example/logout?x=1' },
        },
      }),
    );
    const redirect = vi.fn();
    renderWithProviders(<App />, { route: '/?auth_error=group_required', redirect });
    expect(
      await screen.findByText(/not in a group allowed to use agents-jukebox/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Log in with another account' }));
    await waitFor(() => expect(redirect).toHaveBeenCalledWith('https://kc.example/logout?x=1'));
  });

  it('a mid-session group_required ends the session on the Access denied screen (#627)', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />);
    await screen.findByText('No agents yet');
    act(() => {
      window.dispatchEvent(new CustomEvent(AUTH_GROUP_REQUIRED_EVENT));
    });
    expect(await screen.findByRole('heading', { name: 'Access denied' })).toBeInTheDocument();
    expect(screen.getByText(/not in a group allowed to use agents-jukebox/)).toBeInTheDocument();
  });

  it('posts a refused callback code on the auth-error channel, and only a valid code (#627)', async () => {
    const received: unknown[] = [];
    const listener = new BroadcastChannel(AUTH_ERROR_CHANNEL);
    listener.onmessage = (event: MessageEvent) => received.push(event.data);
    stubApi(anonymousApi());
    renderWithProviders(<App />, { route: '/?auth_error=group_required' });
    await screen.findByText(/not in a group allowed to use agents-jukebox/);
    await waitFor(() => expect(received).toEqual(['group_required']));
    cleanup();
    stubApi(anonymousApi());
    renderWithProviders(<App />, { route: '/?auth_error=%3Cb%3Ex' });
    await screen.findByRole('heading', { name: 'Log in to agents-jukebox' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toEqual(['group_required']);
    listener.close();
  });

  it('the other notices show no extra action (#627)', async () => {
    stubApi(anonymousApi());
    renderWithProviders(<App />, { route: '/?auth_error=state_expired' });
    expect(await screen.findByText('The sign-in request expired. Try again.')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Log in with another account' }),
    ).not.toBeInTheDocument();
  });

  it('a 403 /me shows the group refusal text on the full-page Access denied (#627)', async () => {
    stubApi(authenticatedApi(ME_USER, { 'GET /api/auth/me': { status: 403 } }));
    renderWithProviders(<App />);
    expect(
      await screen.findByText(/not in a group allowed to use agents-jukebox/),
    ).toBeInTheDocument();
  });

  it('redirects an anonymous visit to /agents to login', async () => {
    stubApi(anonymousApi());
    renderWithProviders(<App />, { route: '/agents' });
    expect(
      await screen.findByRole('heading', { name: 'Log in to agents-jukebox' }),
    ).toBeInTheDocument();
  });

  it('authenticated at / lands on Agents with the empty state and footer', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />);
    await screen.findByRole('heading', { name: 'agents-jukebox', level: 1 });
    // Fresh query, same tick as the assertion: the polling store re-renders
    // this page, so a node returned by findByRole can be detached before a
    // later assertion runs.
    expect(screen.getByRole('heading', { name: 'agents-jukebox', level: 1 })).toBeInTheDocument();
    expect(await screen.findByText('No agents yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create agent' })).toBeEnabled();
    expect(screen.getByText(`Version ${__APP_VERSION__}`)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Source on GitHub' });
    expect(link).toHaveAttribute('href', 'https://github.com/rh-aiservices-bu/agents-jukebox');
  });

  it('non-admin sees Agents only, no Administration nav link', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />);
    await screen.findByText('No agents yet');
    expect(screen.getByRole('link', { name: 'Agents' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('link', { name: 'Administration' })).not.toBeInTheDocument();
  });

  it('non-admin sees Access denied on /administration', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />, { route: '/administration' });
    expect(await screen.findByRole('heading', { name: 'Access denied' })).toBeInTheDocument();
  });

  it('admin sees Administration nav and can navigate to it', async () => {
    // #90 — the Administration page fetches the harness catalog on mount.
    stubApi(
      authenticatedApi(ME_ADMIN, {
        'GET /api/admin/harnesses': { status: 200, body: [makeHarnessEntry()] },
      }),
    );
    renderWithProviders(<App />);
    await screen.findByText('No agents yet');
    const adminLink = screen.getByRole('link', { name: 'Administration' });
    expect(adminLink).toBeInTheDocument();
    fireEvent.click(adminLink);
    expect(await screen.findByText('ccbox')).toBeInTheDocument();
    expect(adminLink).toHaveAttribute('aria-current', 'page');
  });

  it('renders Page not found for an unknown path', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />, { route: '/nope' });
    expect(await screen.findByText('Page not found')).toBeInTheDocument();
  });

  it('toggles the theme class and persists it', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />);
    await screen.findByText('No agents yet');
    fireEvent.click(screen.getByRole('button', { name: 'Dark theme' }));
    expect(document.documentElement.classList.contains('pf-v6-theme-dark')).toBe(true);
    expect(localStorage.getItem('agents-jukebox-theme')).toBe('dark');
    fireEvent.click(screen.getByRole('button', { name: 'Light theme' }));
    expect(document.documentElement.classList.contains('pf-v6-theme-dark')).toBe(false);
  });

  it('shows the dark class on the Login page when stored dark and anonymous', async () => {
    localStorage.setItem('agents-jukebox-theme', 'dark');
    stubApi(anonymousApi());
    renderWithProviders(<App />);
    await screen.findByRole('heading', { name: 'Log in to agents-jukebox' });
    expect(document.documentElement.classList.contains('pf-v6-theme-dark')).toBe(true);
  });

  it('opens the notification drawer showing no notifications', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />);
    await screen.findByText('No agents yet');
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(await screen.findByText('No notifications')).toBeInTheDocument();
  });

  it('user menu shows the admin label and logs out', async () => {
    stubApi(
      authenticatedApi(ME_ADMIN, {
        'POST /api/auth/logout': {
          status: 200,
          body: { status: 'success', endSessionUrl: 'https://kc.example/logout' },
        },
      }),
    );
    const redirect = vi.fn();
    renderWithProviders(<App />, { redirect });
    await screen.findByText('No agents yet');
    fireEvent.click(screen.getByRole('button', { name: 'User menu for carol' }));
    expect(screen.getByText(/carol \(admin\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Log out'));
    await waitFor(() => expect(redirect).toHaveBeenCalledWith('https://kc.example/logout'));
  });

  it('hamburger toggles aria-expanded', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />);
    await screen.findByText('No agents yet');
    const toggle = screen.getByRole('button', { name: 'Global navigation' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('shows a full-page Access denied with a Log out button on a 403 /me', async () => {
    stubApi(authenticatedApi(undefined, { 'GET /api/auth/me': { status: 403 } }));
    renderWithProviders(<App />);
    expect(await screen.findByRole('heading', { name: 'Access denied' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log out' })).toBeInTheDocument();
  });

  it('shows a visible notification when logout fails on the full-page Access denied screen', async () => {
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/auth/me': { status: 403 },
        'POST /api/auth/logout': { status: 500 },
      }),
    );
    renderWithProviders(<App />);
    expect(await screen.findByRole('heading', { name: 'Access denied' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
    expect(await screen.findByText('Log out failed')).toBeInTheDocument();
  });

  it('a retired /terminal/<name> URL renders NotFound', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />, { route: '/terminal/sb-1' });
    expect(await screen.findByText('Page not found')).toBeInTheDocument();
  });

  it('a mid-session 401 on the agent list returns to the login page', async () => {
    stubApi(authenticatedApi(undefined, { 'GET /api/agents': { status: 401 } }));
    renderWithProviders(<App />);
    expect(
      await screen.findByRole('heading', { name: 'Log in to agents-jukebox' }),
    ).toBeInTheDocument();
    expect(await screen.findByText('Your session expired. Log in again.')).toBeInTheDocument();
  });

  it('highlights the Agents nav link while on an agent detail page', async () => {
    stubApi(authenticatedApi(undefined, { 'GET /api/agents/not-a-uuid': { status: 404 } }));
    renderWithProviders(<App />, { route: '/agents/not-a-uuid' });
    await screen.findByText('Agent not found');
    expect(screen.getByRole('link', { name: 'Agents' })).toHaveAttribute('aria-current', 'page');
  });

  it('#369 — an anonymous visit to the setup page is remembered across the login round trip', async () => {
    stubApi(anonymousApi());
    renderWithProviders(<App />, { route: '/agents/22222222-2222-4222-8222-222222222222/setup' });
    expect(
      await screen.findByRole('heading', { name: 'Log in to agents-jukebox' }),
    ).toBeInTheDocument();
    expect(sessionStorage.getItem('agents-jukebox.login-return')).toBe(
      '/agents/22222222-2222-4222-8222-222222222222/setup',
    );
  });

  it('#369 — the post-login root restores the remembered internal path and nothing else', async () => {
    stubApi(authenticatedApi());
    rememberLoginReturn('/agents/22222222-2222-4222-8222-222222222222/setup');
    renderWithProviders(<App />, { route: '/' });
    await waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(
        '/agents/22222222-2222-4222-8222-222222222222/setup',
      ),
    );
  });
});
