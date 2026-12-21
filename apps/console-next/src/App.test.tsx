import { AUTH_GROUP_REQUIRED_EVENT } from '@agents-jukebox/client-logic/api';
import type * as TransitionRefreshModule from '@agents-jukebox/client-logic/useTransitionRefresh';
import {
  type AgentSummary,
  AUTH_ERROR_CHANNEL,
  type CurrentUserResponse,
  type SessionSummary,
} from '@agents-jukebox/shared';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { SIGN_IN_MAX_MS, SIGN_IN_POLL_MS } from './auth/useAuth';
import { dismissNotice, notifyNotice } from './data/notices';
import { WAKE_UPLOAD_CANCELLED_MESSAGE } from './lib/useWakeUpload';
import { renderWithUi } from './test/renderApp';

// #586 — the hook's cadence lives in client-logic's unit test; here the
// workspace wiring (which summary drives it) is pinned.
const transitionCalls = vi.hoisted(() => [] as boolean[]);
vi.mock('@agents-jukebox/client-logic/useTransitionRefresh', async (importOriginal) => {
  const actual = await importOriginal<typeof TransitionRefreshModule>();
  return {
    ...actual,
    useTransitionRefresh: (active: boolean) => {
      transitionCalls.push(active);
    },
  };
});

const USER: CurrentUserResponse = {
  sub: 'user-sub',
  username: 'console-user',
  groups: ['admins'],
  roles: ['admin'],
  authMode: 'oauth',
  expiresAt: '2030-01-01T00:00:00.000Z',
};

const AGENT: AgentSummary = {
  id: 'a1',
  name: 'Data analysis',
  description: '',
  ownerSub: 'user-sub',
  harness: 'ocbox',
  storageMode: 'private',
  volumeName: 'agent-a1',
  sharedVolumeName: null,
  generation: 1,
  sandboxName: 'sb-a1',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  status: 'running',
  role: 'owner',
  primaryInterface: 'chat',
  pendingNetworkRequests: 2,
};

const TERMINAL_AGENT: AgentSummary = { ...AGENT, primaryInterface: 'terminal' };

// #581 — a non-owner administrator: may operate, must not read content.
const ADMIN_AGENT: AgentSummary = { ...AGENT, role: 'admin' };

const SESSION: SessionSummary = {
  id: 's1',
  agentId: 'a1',
  title: 'Q4 report',
  state: 'active',
  createdBy: 'user-sub',
  createdAt: '2026-12-07T09:00:00.000Z',
  lastEventAt: '2026-12-07T10:00:00.000Z',
  lastSeq: 3,
};

interface FetchState {
  me: 'signed-out' | 'signed-in' | 'refused';
  agents: AgentSummary[];
  sessions: SessionSummary[];
}

function installFetch(state: FetchState): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async (input: unknown) => {
    const url = String(input);
    const reply = (status: number, body?: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });
    if (url === '/api/auth/logout') {
      return reply(200, { status: 'success' });
    }
    if (url === '/api/auth/me') {
      if (state.me === 'refused') {
        return reply(403, { error: { code: 'group_required', message: 'not in a group' } });
      }
      return state.me === 'signed-in'
        ? reply(200, USER)
        : reply(401, { error: { code: 'unauthenticated', message: 'not signed in' } });
    }
    if (url === '/api/auth/info') {
      return reply(200, { mode: 'oauth', oauthLoginUrl: '/api/auth/login' });
    }
    if (url === '/api/harnesses') {
      return reply(200, [{ key: 'ocbox', interfaces: ['chat', 'terminal'] }]);
    }
    if (url === '/api/agents') {
      return reply(200, { agents: state.agents, total: state.agents.length, truncated: false });
    }
    if (url === '/api/agents/a1/sessions') {
      return reply(200, { sessions: state.sessions });
    }
    if (url === '/api/quotas') {
      return reply(200, {
        maxAgentsPerUser: 8,
        maxRunningAgentsPerUser: 4,
        ownedAgents: 1,
        runningAgents: 1,
        keptVolumes: 0,
      });
    }
    return reply(404, { error: { code: 'route_not_found', message: 'not stubbed' } });
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  transitionCalls.length = 0;
  dismissNotice();
});

describe('App auth', () => {
  it('shows the sign-in screen on a 401 from /api/auth/me', async () => {
    installFetch({ me: 'signed-out', agents: [], sessions: [] });
    renderWithUi(<App />);
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.getByText(/opens in a separate tab/i)).toBeInTheDocument();
  });

  it('opens the auth URL in a popup, polls me and renders the shell on success', async () => {
    vi.useFakeTimers();
    const state: FetchState = { me: 'signed-out', agents: [], sessions: [] };
    installFetch(state);
    const close = vi.fn();
    const open = vi.spyOn(window, 'open').mockReturnValue({ close } as unknown as Window);
    renderWithUi(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]?.[0]).toBe('/api/auth/login');
    expect(open.mock.calls[0]?.[1]).toBe('aj-next-signin');

    state.me = 'signed-in';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.getByText('Jukebox')).toBeInTheDocument();
    expect(close).toHaveBeenCalled();
  });

  it('shows the group refusal on a 403 from /api/auth/me and signs out on request (#627)', async () => {
    const fetchMock = installFetch({ me: 'refused', agents: [], sessions: [] });
    renderWithUi(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/not in a group allowed/);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with another account' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/auth/logout',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
  });

  it('shows the refusal notice when a call reports auth:group-required mid-session (#627)', async () => {
    installFetch({ me: 'signed-in', agents: [], sessions: [] });
    renderWithUi(<App />);
    expect(await screen.findByText('Mine')).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new CustomEvent(AUTH_GROUP_REQUIRED_EVENT));
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(/not in a group allowed/);
    expect(
      screen.getByRole('button', { name: 'Sign in with another account' }),
    ).toBeInTheDocument();
  });

  it('ignores auth:group-required while signed out (#627)', async () => {
    installFetch({ me: 'signed-out', agents: [], sessions: [] });
    renderWithUi(<App />);
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new CustomEvent(AUTH_GROUP_REQUIRED_EVENT));
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('returns to the sign-in screen when a call reports auth:unauthorized', async () => {
    installFetch({ me: 'signed-in', agents: [], sessions: [] });
    renderWithUi(<App />);
    expect(await screen.findByText('Mine')).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new CustomEvent('auth:unauthorized'));
    });
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });
});

// #627 — the popup lands on the classic console, which posts the refusal code
// on a same-origin channel; the poll itself must keep ignoring a 403 from /me.
describe('App sign-in popup refusal (#627)', () => {
  it('a 403 from /me during the poll neither stops it nor closes the popup', async () => {
    vi.useFakeTimers();
    installFetch({ me: 'refused', agents: [], sessions: [] });
    const close = vi.fn();
    vi.spyOn(window, 'open').mockReturnValue({ close } as unknown as Window);
    renderWithUi(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(close).not.toHaveBeenCalled();
  });

  it('after the time limit the last refused read shows the refusal, not popup blocked', async () => {
    vi.useFakeTimers();
    installFetch({ me: 'refused', agents: [], sessions: [] });
    vi.spyOn(window, 'open').mockReturnValue({ close: vi.fn() } as unknown as Window);
    renderWithUi(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    // The bootstrap read already showed the notice; Sign in clears it.
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SIGN_IN_MAX_MS + 2 * SIGN_IN_POLL_MS);
    });
    expect(screen.getByRole('alert')).toHaveTextContent(/not in a group allowed/);
    expect(screen.queryByText(/popup/i)).not.toBeInTheDocument();
  });

  it('the auth-error channel closes the popup and shows the refusal, only for the exact code', async () => {
    installFetch({ me: 'signed-out', agents: [], sessions: [] });
    const close = vi.fn();
    vi.spyOn(window, 'open').mockReturnValue({ close } as unknown as Window);
    renderWithUi(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    const sender = new BroadcastChannel(AUTH_ERROR_CHANNEL);
    sender.postMessage('login_failed');
    sender.postMessage({ code: 'group_required' });
    sender.postMessage('group_required ');
    // Delivery is in order: once the exact code has been handled, the earlier
    // ones have been too.
    sender.postMessage('group_required');
    expect(await screen.findByRole('alert')).toHaveTextContent(/not in a group allowed/);
    expect(close).toHaveBeenCalledTimes(1);
    sender.close();
  });

  it('ignores unknown channel messages', async () => {
    installFetch({ me: 'signed-out', agents: [], sessions: [] });
    const close = vi.fn();
    vi.spyOn(window, 'open').mockReturnValue({ close } as unknown as Window);
    renderWithUi(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    const sender = new BroadcastChannel(AUTH_ERROR_CHANNEL);
    sender.postMessage('login_failed');
    sender.postMessage('<b>x</b>');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(close).not.toHaveBeenCalled();
    sender.close();
  });
});

describe('App routes', () => {
  it('renders Home at /next/', async () => {
    installFetch({ me: 'signed-in', agents: [AGENT], sessions: [SESSION] });
    renderWithUi(<App />, { entries: ['/next/'] });
    expect(await screen.findByText('Mine')).toBeInTheDocument();
    expect((await screen.findAllByText('Data analysis')).length).toBeGreaterThan(0);
  });

  it('renders the workspace at a session route and links sessions under /next', async () => {
    installFetch({ me: 'signed-in', agents: [AGENT], sessions: [SESSION] });
    renderWithUi(<App />, { entries: ['/next/agents/a1/sessions/s1'] });
    expect(await screen.findByRole('heading', { name: 'Q4 report' })).toBeInTheDocument();
    const link = await screen.findByRole('link', { name: /Q4 report/ });
    expect(link).toHaveAttribute('href', '/next/agents/a1/sessions/s1');
  });

  it('opens the New agent dialog from the shell providers', async () => {
    installFetch({ me: 'signed-in', agents: [AGENT], sessions: [SESSION] });
    renderWithUi(<App />, { entries: ['/next/'] });
    fireEvent.click(await screen.findByRole('button', { name: 'New agent' }));
    expect(await screen.findByRole('dialog', { name: 'New agent' })).toBeInTheDocument();
  });

  it('opens Chat by its explicit path for a terminal-first agent with both interfaces', async () => {
    installFetch({ me: 'signed-in', agents: [TERMINAL_AGENT], sessions: [SESSION] });
    renderWithUi(<App />, { entries: ['/next/agents/a1/chat'] });
    expect(
      await screen.findByText('Pick a session above, or start a new one.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Chat' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Terminal' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('resolves a session deep link to Chat for a terminal-first agent', async () => {
    installFetch({ me: 'signed-in', agents: [TERMINAL_AGENT], sessions: [SESSION] });
    renderWithUi(<App />, { entries: ['/next/agents/a1/sessions/s1'] });
    expect(await screen.findByRole('heading', { name: 'Q4 report' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Chat' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('#586: a starting agent activates the transition fast follow', async () => {
    installFetch({
      me: 'signed-in',
      agents: [{ ...AGENT, status: 'starting', channelState: 'connecting' }],
      sessions: [SESSION],
    });
    renderWithUi(<App />, { entries: ['/next/agents/a1'] });
    expect(await screen.findByText('Conversation')).toBeInTheDocument();
    await vi.waitFor(() => expect(transitionCalls).toContain(true));
    expect(transitionCalls.at(-1)).toBe(true);
  });

  it('#586: a running, connected agent never activates the fast follow', async () => {
    installFetch({
      me: 'signed-in',
      agents: [{ ...AGENT, status: 'running', channelState: 'connected' }],
      sessions: [SESSION],
    });
    renderWithUi(<App />, { entries: ['/next/agents/a1'] });
    expect(await screen.findByText('Conversation')).toBeInTheDocument();
    expect(transitionCalls).not.toContain(true);
  });

  it('gives a non-owner admin the note instead of the Chat/Terminal switch, keeping Settings and lifecycle', async () => {
    installFetch({ me: 'signed-in', agents: [ADMIN_AGENT], sessions: [SESSION] });
    renderWithUi(<App />, { entries: ['/next/agents/a1'] });
    expect(
      await screen.findByText(
        'Administrators can see and operate this agent, but not read its conversation.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Chat' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Terminal' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
  });

  it('lists no session or terminal entry in the sidebar for an admin-viewed agent', async () => {
    installFetch({ me: 'signed-in', agents: [ADMIN_AGENT], sessions: [SESSION] });
    renderWithUi(<App />, { entries: ['/next/'] });
    expect(await screen.findByText('Mine')).toBeInTheDocument();
    // The agent row itself stays.
    expect(
      screen
        .getAllByRole('link', { name: /Data analysis/ })
        .some((link) => link.getAttribute('href') === '/next/agents/a1'),
    ).toBe(true);
    expect(screen.queryByRole('link', { name: /Q4 report/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Terminal/ })).toBeNull();
  });

  it('renders NotFound for an unknown route', async () => {
    installFetch({ me: 'signed-in', agents: [], sessions: [] });
    renderWithUi(<App />, { entries: ['/next/nope'] });
    expect(await screen.findByText('Page not found')).toBeInTheDocument();
  });

  it('renders an app-level notice in the shell and dismisses it', async () => {
    installFetch({ me: 'signed-in', agents: [AGENT], sessions: [SESSION] });
    renderWithUi(<App />, { entries: ['/next/'] });
    await screen.findByText('Mine');
    act(() => {
      notifyNotice(WAKE_UPLOAD_CANCELLED_MESSAGE);
    });
    expect(screen.getByText(WAKE_UPLOAD_CANCELLED_MESSAGE)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(WAKE_UPLOAD_CANCELLED_MESSAGE)).toBeNull();
  });
});
