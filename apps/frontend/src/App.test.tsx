import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { AuthProvider } from './contexts/AuthContext';
import { ConnectionProvider } from './contexts/ConnectionContext';
import { NotificationProvider } from './contexts/NotificationContext';
import { stubApi } from './test/api';
import { anonymousApi, authenticatedApi, ME_ADMIN } from './test/fixtures';

vi.mock('./term/Terminal', () => {
  function Terminal(props: { sandboxName: string; wsUrl: string }): string {
    return `${props.sandboxName}@${props.wsUrl}`;
  }
  return { Terminal };
});

function renderApp(route = '/', redirect = vi.fn()) {
  window.history.pushState({}, '', route);
  return render(
    <NotificationProvider>
      <BrowserRouter>
        <ConnectionProvider initialDelayMs={1} maxDelayMs={1} maxWaitMs={50}>
          <AuthProvider redirect={redirect}>
            <App />
          </AuthProvider>
        </ConnectionProvider>
      </BrowserRouter>
    </NotificationProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  document.documentElement.classList.remove('pf-v6-theme-dark');
});

describe('App', () => {
  it('shows a retry button when health always fails', async () => {
    stubApi({});
    renderApp('/');
    expect(await screen.findByText('Unable to connect to server')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry connection' })).toBeInTheDocument();
  });

  it('anonymous at / lands on the login page and logs in via SSO', async () => {
    stubApi(anonymousApi());
    const redirect = vi.fn();
    renderApp('/', redirect);
    expect(
      await screen.findByRole('heading', { name: 'Log in to agents-jukebox' }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Log in with SSO' }));
    expect(redirect).toHaveBeenCalledWith('/api/auth/login');
  });

  it('shows the state_expired notice text', async () => {
    stubApi(anonymousApi());
    renderApp('/?auth_error=state_expired');
    expect(await screen.findByText('The sign-in request expired. Try again.')).toBeInTheDocument();
  });

  it('shows the session_too_large notice text', async () => {
    stubApi(anonymousApi());
    renderApp('/?auth_error=session_too_large');
    expect(
      await screen.findByText(
        'Your account belongs to too many groups to start a session. Contact an administrator.',
      ),
    ).toBeInTheDocument();
  });

  it('redirects an anonymous visit to /agents to login', async () => {
    stubApi(anonymousApi());
    renderApp('/agents');
    expect(
      await screen.findByRole('heading', { name: 'Log in to agents-jukebox' }),
    ).toBeInTheDocument();
  });

  it('authenticated at / lands on Agents with the empty state and footer', async () => {
    stubApi(authenticatedApi());
    renderApp('/');
    expect(
      await screen.findByRole('heading', { name: 'agents-jukebox', level: 1 }),
    ).toBeInTheDocument();
    expect(await screen.findByText('No agents yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create agent' })).toBeDisabled();
    expect(screen.getByText(`Version ${__APP_VERSION__}`)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Source on GitHub' });
    expect(link).toHaveAttribute('href', 'https://github.com/rh-aiservices-bu/agents-jukebox');
  });

  it('non-admin sees Agents only and Access denied on /administration', async () => {
    stubApi(authenticatedApi());
    renderApp('/');
    await screen.findByText('No agents yet');
    expect(screen.getByRole('link', { name: 'Agents' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('link', { name: 'Administration' })).not.toBeInTheDocument();
    renderApp('/administration');
    expect(await screen.findByRole('heading', { name: 'Access denied' })).toBeInTheDocument();
  });

  it('admin sees Administration nav and can navigate to it', async () => {
    stubApi(authenticatedApi(ME_ADMIN));
    renderApp('/');
    await screen.findByText('No agents yet');
    const adminLink = screen.getByRole('link', { name: 'Administration' });
    expect(adminLink).toBeInTheDocument();
    fireEvent.click(adminLink);
    expect(await screen.findByText('Nothing to administer yet')).toBeInTheDocument();
    expect(adminLink).toHaveAttribute('aria-current', 'page');
  });

  it('renders Page not found for an unknown path', async () => {
    stubApi(authenticatedApi());
    renderApp('/nope');
    expect(await screen.findByText('Page not found')).toBeInTheDocument();
  });

  it('toggles the theme class and persists it', async () => {
    stubApi(authenticatedApi());
    renderApp('/');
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
    renderApp('/');
    await screen.findByRole('heading', { name: 'Log in to agents-jukebox' });
    expect(document.documentElement.classList.contains('pf-v6-theme-dark')).toBe(true);
  });

  it('opens the notification drawer showing no notifications', async () => {
    stubApi(authenticatedApi());
    renderApp('/');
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
    renderApp('/', redirect);
    await screen.findByText('No agents yet');
    fireEvent.click(screen.getByRole('button', { name: 'User menu for carol' }));
    expect(screen.getByText(/carol/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Log out'));
    await waitFor(() => expect(redirect).toHaveBeenCalledWith('https://kc.example/logout'));
  });

  it('hamburger toggles aria-expanded', async () => {
    stubApi(authenticatedApi());
    renderApp('/');
    await screen.findByText('No agents yet');
    const toggle = screen.getByRole('button', { name: 'Global navigation' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('shows a full-page Access denied with a Log out button on a 403 /me', async () => {
    stubApi(authenticatedApi(undefined, { 'GET /api/auth/me': { status: 403 } }));
    renderApp('/');
    expect(await screen.findByRole('heading', { name: 'Access denied' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log out' })).toBeInTheDocument();
  });

  it('renders the terminal for an authenticated valid name and NotFound for a bad one', async () => {
    stubApi(authenticatedApi());
    renderApp('/terminal/sb-1');
    expect(await screen.findByText(/^sb-1@ws:\/\/.+\/term\/sb-1$/)).toBeInTheDocument();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });

  it('renders NotFound for an invalid terminal name', async () => {
    stubApi(authenticatedApi());
    renderApp('/terminal/BAD_NAME');
    expect(await screen.findByText('Page not found')).toBeInTheDocument();
  });

  it('redirects an anonymous terminal visit to login', async () => {
    stubApi(anonymousApi());
    renderApp('/terminal/sb-1');
    expect(
      await screen.findByRole('heading', { name: 'Log in to agents-jukebox' }),
    ).toBeInTheDocument();
  });
});
