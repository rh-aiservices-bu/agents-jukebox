import { POLL_INTERVAL_MS } from '@agents-jukebox/client-logic/agentStore';
import { stubApi } from '@agents-jukebox/client-logic/testing';
import type * as TransitionRefreshModule from '@agents-jukebox/client-logic/useTransitionRefresh';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { useNavigate } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { DARK_THEME_CLASS, THEME_STORAGE_KEY, useAppTheme } from '../lib/theme';
import {
  AGENT_ADMIN_VIEW,
  AGENT_OWNED,
  AGENT_SHARED,
  authenticatedApi,
  ME_ADMIN,
  makeAgent,
  makeHarnessEntry,
  makeNetworkRequest,
  makePresence,
  toSummary,
} from '../test/fixtures';
import { renderWithProviders } from '../test/renderWithProviders';
import { sanitizePaneTitle } from './AgentPage';

const terminalProps: Array<{
  agentId: string;
  label: string;
  onTitleChange?: (title: string) => void;
}> = [];
vi.mock('../term/Terminal', () => {
  function Terminal(props: {
    agentId: string;
    label: string;
    onTitleChange?: (title: string) => void;
  }) {
    terminalProps.push(props);
    // #260 — the applied theme the real terminal reads from context.
    const theme = useAppTheme();
    return (
      <div data-testid="mock-terminal" data-theme={theme}>
        terminal for {props.agentId}
      </div>
    );
  }
  return { Terminal };
});

// #586 — the hook's cadence is unit-tested in client-logic; here the page's
// wiring (which status/channel drives it) is pinned without fake timers.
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

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  terminalProps.length = 0;
  transitionCalls.length = 0;
  localStorage.clear();
  document.documentElement.classList.remove(DARK_THEME_CLASS);
});

describe('AgentPage', () => {
  it('a malformed id shows "Agent not found" and sends no request to /api/agents/<id>', async () => {
    const mock = stubApi(authenticatedApi());
    renderWithProviders(<App />, { route: '/agents/not-a-uuid' });
    expect(await screen.findByText('Agent not found')).toBeInTheDocument();
    expect(mock).not.toHaveBeenCalledWith('/api/agents/not-a-uuid', expect.anything());
  });

  it('404 agent_not_found shows "Agent not found"; Back to agents navigates', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: {
          status: 404,
          body: { error: { code: 'agent_not_found', message: 'gone' } },
        },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    expect(await screen.findByText('Agent not found')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to agents' }));
    await vi.waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/agents'));
  });

  it('500 shows "Could not load the agent"; Retry shows the page', async () => {
    const handlers = authenticatedApi(undefined, {
      [`GET /api/agents/${AGENT_OWNED.id}`]: {
        status: 500,
        body: { error: { code: 'internal', message: 'db down' } },
      },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    expect(await screen.findByText('Could not load the agent')).toBeInTheDocument();
    handlers[`GET /api/agents/${AGENT_OWNED.id}`] = { status: 200, body: AGENT_OWNED };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'demo', level: 2 })).toBeInTheDocument();
  });

  it('owner: header, tabs, terminal empty state, breadcrumb', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    expect(await screen.findByRole('heading', { name: 'demo', level: 2 })).toBeInTheDocument();
    expect(screen.getByText('Off')).toBeInTheDocument();
    expect(screen.getByText('ompbox')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: 'Terminal' })).toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: 'Sharing' })).toBeInTheDocument();
    expect(screen.getByText('The agent is not running')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Open terminal/ })).not.toBeInTheDocument();
    const breadcrumbLink = screen
      .getAllByRole('link', { name: 'Agents' })
      .find((el) => el.className.includes('breadcrumb'));
    fireEvent.click(breadcrumbLink as HTMLElement);
    await vi.waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/agents$/));
  });

  it('shows Complete setup when the setup status reports missing entries (#369 r4)', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
        [`GET /api/agents/${AGENT_OWNED.id}/setup`]: {
          status: 200,
          body: { ready: false, missing: [{ kind: 'connection', name: 'gitlab' }] },
        },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    fireEvent.click(await screen.findByRole('button', { name: 'Complete setup' }));
    await vi.waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(`/agents/${AGENT_OWNED.id}/setup`),
    );
  });

  it('hides Complete setup when the setup status is ready (#369 r4)', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
        [`GET /api/agents/${AGENT_OWNED.id}/setup`]: {
          status: 200,
          body: { ready: true, missing: [] },
        },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    expect(await screen.findByRole('heading', { name: 'demo', level: 2 })).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Complete setup' })).not.toBeInTheDocument(),
    );
  });

  it('the Chat tab is hidden when the harness row does not declare chat (#361)', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    expect(await screen.findByRole('heading', { name: 'demo', level: 2 })).toBeInTheDocument();
    // The default fixture's row declares terminal only: no Chat tab and
    // Terminal stays the default (24.3).
    await vi.waitFor(() =>
      expect(screen.queryByRole('tab', { name: 'Chat' })).not.toBeInTheDocument(),
    );
    expect(
      await screen.findByRole('tab', { name: 'Terminal', selected: true }),
    ).toBeInTheDocument();
  });

  it('a chat-declared agent opens on Chat and wakes the stopped agent once (#375)', async () => {
    const mock = stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
        [`GET /api/agents/${AGENT_OWNED.id}/sessions`]: {
          status: 200,
          body: { sessions: [] },
        },
        [`POST /api/agents/${AGENT_OWNED.id}/start`]: {
          status: 200,
          body: { ...AGENT_OWNED, status: 'starting' },
        },
        'GET /api/harnesses': {
          status: 200,
          body: [
            makeHarnessEntry({
              key: AGENT_OWNED.harness,
              interfaces: ['terminal', 'chat'],
              sessionCommand: ['opencode', 'acp'],
            }),
          ],
        },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    const chat = await screen.findByRole('tab', { name: 'Chat' });
    // The tab appears and the default effect selects it in the next commit.
    await vi.waitFor(() => expect(chat).toHaveAttribute('aria-selected', 'true'));
    expect(await screen.findByRole('tab', { name: 'Terminal' })).toHaveAttribute(
      'aria-selected',
      'false',
    );
    // #375 — the streamed view mounts for every status: opening a stopped
    // agent's chat writes the running intent (the existing start route).
    expect(await screen.findByText('Start a conversation')).toBeInTheDocument();
    expect(screen.queryByText('Start the agent to chat with it.')).not.toBeInTheDocument();
    await vi.waitFor(() =>
      expect(
        mock.mock.calls.filter(
          ([input]) => String(input) === `/api/agents/${AGENT_OWNED.id}/start`,
        ),
      ).toHaveLength(1),
    );
    // The decided switch note is on the tab the user switches at.
    expect(
      screen.getByText(
        'Chat and Terminal are separate processes of this agent; they share files and settings, not the conversation in progress.',
      ),
    ).toBeInTheDocument();
  });

  it('#586: a starting agent activates the transition fast follow', async () => {
    const starting = { ...AGENT_OWNED, status: 'starting' as const };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: {
            agents: [{ ...toSummary(starting), channelState: 'connecting' }],
            total: 1,
            truncated: false,
          },
        },
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: starting },
        [`GET /api/agents/${AGENT_OWNED.id}/sessions`]: {
          status: 200,
          body: { sessions: [] },
        },
        [`POST /api/agents/${AGENT_OWNED.id}/start`]: { status: 200, body: starting },
        'GET /api/harnesses': {
          status: 200,
          body: [
            makeHarnessEntry({
              key: AGENT_OWNED.harness,
              interfaces: ['terminal', 'chat'],
              sessionCommand: ['opencode', 'acp'],
            }),
          ],
        },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('tab', { name: 'Chat' });
    await vi.waitFor(() => expect(transitionCalls).toContain(true));
    expect(transitionCalls.at(-1)).toBe(true);
  });

  it('#586: a running, connected agent never activates the fast follow', async () => {
    const running = {
      ...AGENT_OWNED,
      status: 'running' as const,
      channelState: 'connected' as const,
    };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [toSummary(running)], total: 1, truncated: false },
        },
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: running },
        [`GET /api/agents/${AGENT_OWNED.id}/sessions`]: {
          status: 200,
          body: { sessions: [] },
        },
        'GET /api/harnesses': {
          status: 200,
          body: [
            makeHarnessEntry({
              key: AGENT_OWNED.harness,
              interfaces: ['terminal', 'chat'],
              sessionCommand: ['opencode', 'acp'],
            }),
          ],
        },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('tab', { name: 'Chat' });
    expect(transitionCalls).not.toContain(true);
  });

  it('the Chat stays mounted across tab switches, and the default follows the user (#361)', async () => {
    const running = { ...AGENT_OWNED, status: 'running' as const };
    const summary = {
      ...toSummary(running),
      status: 'running' as const,
      // #508 — a running agent's chat is ready once the reconciler recorded a
      // connected channel; without the phase the Chat tab honestly shows
      // "connecting" and withholds its start control.
      channelState: 'connected' as const,
      presence: makePresence({ state: 'working', kind: undefined, msg: undefined }),
    };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': { status: 200, body: { agents: [summary], total: 1, truncated: false } },
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: running },
        'GET /api/harnesses': {
          status: 200,
          body: [
            makeHarnessEntry({
              key: AGENT_OWNED.harness,
              interfaces: ['terminal', 'chat'],
              sessionCommand: ['opencode', 'acp'],
            }),
          ],
        },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    expect(await screen.findByText('Start a conversation')).toBeInTheDocument();
    // The page-level presence follows the same poll as the cards, outside
    // the selected conversation.
    expect(await screen.findByText('Working')).toBeInTheDocument();
    // Switching away keeps Chat mounted (a tab switch must not tear down
    // its EventSource and reconnect), and the user's choice is not overridden.
    fireEvent.click(await screen.findByRole('tab', { name: 'Terminal' }));
    expect(
      await screen.findByRole('tab', { name: 'Terminal', selected: true }),
    ).toBeInTheDocument();
    // The panel is hidden, not unmounted: the stream and its state survive.
    expect(screen.getByText('Start a conversation')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('tab', { name: 'Chat' }));
    expect(await screen.findByRole('button', { name: 'Start session' })).toBeInTheDocument();
  });

  it('shared: no Edit, no Delete, no Sharing tab, no Open button; lifecycle actions present', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_SHARED.id}`]: { status: 200, body: AGENT_SHARED },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_SHARED.id}` });
    await screen.findByRole('heading', { name: 'team-bot', level: 2 });
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Sharing' })).not.toBeInTheDocument();
    // AGENT_SHARED is 'off' (#80): Start is enabled, Stop is disabled.
    expect(screen.getByRole('button', { name: 'Start team-bot' })).not.toHaveAttribute(
      'aria-disabled',
    );
    expect(screen.getByRole('button', { name: 'Stop team-bot' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    // `AgentPage` passes `showOpen={false}` — the page itself is the
    // terminal (#81), so no Open button appears here for any role.
    expect(screen.queryByRole('button', { name: /Open terminal/ })).not.toBeInTheDocument();
  });

  it('a shared user with a running agent sees the live terminal too (#81 — no role gate)', async () => {
    const running = { ...AGENT_SHARED, status: 'running' as const };
    const summary = { ...toSummary(running), status: 'running' as const };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': { status: 200, body: { agents: [summary], total: 1, truncated: false } },
        [`GET /api/agents/${AGENT_SHARED.id}`]: { status: 200, body: running },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_SHARED.id}` });
    await screen.findByRole('heading', { name: 'team-bot', level: 2 });
    await screen.findByTestId('mock-terminal');
    expect(terminalProps.at(-1)).toEqual({
      agentId: AGENT_SHARED.id,
      label: 'team-bot',
      onTitleChange: expect.any(Function),
    });
  });

  it('admin: Edit, Delete and the Sharing tab are present', async () => {
    stubApi(
      authenticatedApi(ME_ADMIN, {
        [`GET /api/agents/${AGENT_ADMIN_VIEW.id}`]: { status: 200, body: AGENT_ADMIN_VIEW },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_ADMIN_VIEW.id}` });
    await screen.findByRole('heading', { name: 'ops-agent', level: 2 });
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: 'Sharing' })).toBeInTheDocument();
  });

  it('live status: the store returning running overrides the header label and mounts the terminal', async () => {
    const summary = { ...toSummary(AGENT_OWNED), status: 'running' as const };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': { status: 200, body: { agents: [summary], total: 1, truncated: false } },
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('heading', { name: 'demo', level: 2 });
    expect(await screen.findByText('Running')).toBeInTheDocument();
    await screen.findByTestId('mock-terminal');
    expect(terminalProps.at(-1)).toEqual({
      agentId: AGENT_OWNED.id,
      label: 'demo',
      onTitleChange: expect.any(Function),
    });
    expect(screen.queryByText('The agent is not running')).not.toBeInTheDocument();
    // #260 — the provider above the routed page hands the terminal the
    // applied theme (light by default here).
    expect(screen.getByTestId('mock-terminal')).toHaveAttribute('data-theme', 'light');
  });

  it('a stored dark theme reaches a terminal rendered under App', async () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    const summary = { ...toSummary(AGENT_OWNED), status: 'running' as const };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': { status: 200, body: { agents: [summary], total: 1, truncated: false } },
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('heading', { name: 'demo', level: 2 });
    const terminal = await screen.findByTestId('mock-terminal');
    // React-level half of the dark deep-link requirement: the provider is
    // above the routed page, and the class is applied before paint.
    expect(terminal).toHaveAttribute('data-theme', 'dark');
    expect(document.documentElement.classList.contains(DARK_THEME_CLASS)).toBe(true);
  });

  it('the Terminal tab EmptyState tracks the live status for starting/stopping/error', async () => {
    const summary = { ...toSummary(AGENT_OWNED), status: 'starting' as const };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': { status: 200, body: { agents: [summary], total: 1, truncated: false } },
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('heading', { name: 'demo', level: 2 });
    expect(await screen.findByText('The agent is starting')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-terminal')).not.toBeInTheDocument();
  });

  it('edit: changing the name updates the heading and shows a toast', async () => {
    const handlers = authenticatedApi(undefined, {
      [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('heading', { name: 'demo', level: 2 });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const updated = { ...AGENT_OWNED, name: 'renamed' };
    handlers[`PATCH /api/agents/${AGENT_OWNED.id}`] = { status: 200, body: updated };
    fireEvent.change(within(screen.getByRole('dialog')).getByLabelText('Name', { exact: false }), {
      target: { value: 'renamed' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('heading', { name: 'renamed', level: 2 })).toBeInTheDocument();
    expect(screen.getByText('renamed updated')).toBeInTheDocument();
  });

  it('delete: confirm navigates to /agents', async () => {
    const handlers = authenticatedApi(undefined, {
      [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('heading', { name: 'demo', level: 2 });
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    handlers[`DELETE /api/agents/${AGENT_OWNED.id}?deleteData=false`] = { status: 204 };
    handlers['GET /api/agents'] = { status: 200, body: { agents: [], total: 0, truncated: false } };
    // Scoped to the dialog (quality review L9): relies on the modal's own
    // "Delete" button, not on the header one being hidden behind it. Wait for
    // focus-trap to attach first: confirming while its delayed initial-focus
    // timer is pending unmounts the modal first, and the timer then throws
    // (unhandled "needs at least one focusable element" flake).
    const dialog = screen.getByRole('dialog');
    await vi.waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await vi.waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/agents$/));
  });

  it('the Configuration tab exists for owner, admin and shared roles', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('heading', { name: 'demo', level: 2 });
    expect(await screen.findByRole('tab', { name: 'Configuration' })).toBeInTheDocument();
  });

  it('a shared user sees the Configuration tab too (read-only surface)', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_SHARED.id}`]: { status: 200, body: AGENT_SHARED },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_SHARED.id}` });
    await screen.findByRole('heading', { name: 'team-bot', level: 2 });
    expect(await screen.findByRole('tab', { name: 'Configuration' })).toBeInTheDocument();
  });

  it('an admin sees the Configuration tab', async () => {
    stubApi(
      authenticatedApi(ME_ADMIN, {
        [`GET /api/agents/${AGENT_ADMIN_VIEW.id}`]: { status: 200, body: AGENT_ADMIN_VIEW },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_ADMIN_VIEW.id}` });
    await screen.findByRole('heading', { name: 'ops-agent', level: 2 });
    expect(await screen.findByRole('tab', { name: 'Configuration' })).toBeInTheDocument();
  });

  it('an admin session enables Approve on a blocked row of the agent they own (#111 — the session flag, not the projected role)', async () => {
    stubApi(
      authenticatedApi(ME_ADMIN, {
        // AGENT_OWNED projects `role: 'owner'` (the caller is the owner); the
        // admin flag lives on the session. Keying the #111 gate on
        // `agent.role` would disable this admin's Approve on a blocked row.
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
        [`GET /api/agents/${AGENT_OWNED.id}/config`]: {
          status: 200,
          body: {
            allowedHosts: [],
            env: {},
            configVersion: 1,
            appliedGeneration: 1,
            restartRequired: false,
            updatedAt: null,
          },
        },
        [`GET /api/agents/${AGENT_OWNED.id}/effective-policy`]: {
          status: 200,
          body: {
            harness: 'ompbox',
            network: { mode: 'open', globalAllow: ['*'], binaries: [], rules: [], hosts: [] },
            apply: { mode: 'live', runningHarnessPicksUp: 'immediately' },
          },
        },
        [`GET /api/agents/${AGENT_OWNED.id}/credentials`]: { status: 200, body: [] },
        // #92 — the Configuration tab mounts the shared-providers section.
        [`GET /api/agents/${AGENT_OWNED.id}/shared-providers`]: {
          status: 200,
          body: { attached: [], available: [] },
        },
        [`GET /api/agents/${AGENT_OWNED.id}/network-requests`]: {
          status: 200,
          body: {
            requests: [makeNetworkRequest()],
            pendingCount: 1,
            sandboxPresent: true,
            applyNote: 'live',
          },
        },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('heading', { name: 'demo', level: 2 });
    fireEvent.click(await screen.findByRole('tab', { name: 'Configuration' }));
    // The fixture row is policy-blocked (`blockedByPolicy: true`).
    expect(await screen.findByText('github.com:443')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).not.toBeDisabled();
  });

  it('the Configuration tab fetches the config only when selected (mountOnEnter)', async () => {
    const handlers = authenticatedApi(undefined, {
      [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      [`GET /api/agents/${AGENT_OWNED.id}/config`]: {
        status: 200,
        body: {
          allowedHosts: [],
          env: {},
          configVersion: 1,
          appliedGeneration: 1,
          restartRequired: false,
          updatedAt: null,
        },
      },
      [`GET /api/agents/${AGENT_OWNED.id}/effective-policy`]: {
        status: 200,
        body: {
          harness: 'ompbox',
          network: { mode: 'open', globalAllow: ['*'], binaries: [], rules: [], hosts: [] },
          apply: { mode: 'live', runningHarnessPicksUp: 'immediately' },
        },
      },
      [`GET /api/agents/${AGENT_OWNED.id}/credentials`]: { status: 200, body: [] },
      // #92 — the Configuration tab mounts the shared-providers section.
      [`GET /api/agents/${AGENT_OWNED.id}/shared-providers`]: {
        status: 200,
        body: { attached: [], available: [] },
      },
    });
    const mock = stubApi(handlers);
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('heading', { name: 'demo', level: 2 });
    const configCalls = () =>
      mock.mock.calls.filter(([input]) => String(input).endsWith('/config')).length;
    expect(configCalls()).toBe(0);
    fireEvent.click(await screen.findByRole('tab', { name: 'Configuration' }));
    // The tab mounts on selection and hits the config route exactly once;
    // the credentials section (which always renders once the tab body is up)
    // confirms the body mounted.
    await vi.waitFor(() => expect(configCalls()).toBe(1));
    expect(await screen.findByText('No credentials yet')).toBeInTheDocument();
  });

  it('switching :id from an owned agent to a shared one resets the active tab (quality review M2)', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
        [`GET /api/agents/${AGENT_SHARED.id}`]: { status: 200, body: AGENT_SHARED },
      }),
    );
    function Harness() {
      const navigate = useNavigate();
      return (
        <>
          <button type="button" onClick={() => navigate(`/agents/${AGENT_SHARED.id}`)}>
            go-to-shared
          </button>
          <App />
        </>
      );
    }
    renderWithProviders(<Harness />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('heading', { name: 'demo', level: 2 });
    fireEvent.click(await screen.findByRole('tab', { name: 'Sharing' }));
    expect(await screen.findByRole('tab', { name: 'Sharing', selected: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'go-to-shared' }));
    await screen.findByRole('heading', { name: 'team-bot', level: 2 });
    expect(screen.queryByRole('tab', { name: 'Sharing' })).not.toBeInTheDocument();
    expect(
      await screen.findByRole('tab', { name: 'Terminal', selected: true }),
    ).toBeInTheDocument();
    expect(screen.getByText('The agent is not running')).toBeInTheDocument();
  });

  it('a pending catalog never exposes Terminal before capability is known (#361)', async () => {
    const mock = stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    const realFetch = global.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) =>
        String(input) === '/api/harnesses'
          ? new Promise<Response>(() => {})
          : mock(input as RequestInfo, init),
      ),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    expect(await screen.findByRole('heading', { name: 'demo', level: 2 })).toBeInTheDocument();
    // Header renders; the tab bar does not: nothing to attach to before the
    // catalog answers (the fallback timer settles later, outside this test).
    expect(screen.getByLabelText('Loading agent capabilities')).toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    vi.stubGlobal('fetch', realFetch);
  });

  it('a harness with no enabled catalog row gets no Chat tab (#361)', async () => {
    // A genuinely different harness: the shared fixture is also `ompbox`.
    const ccboxAgent = { ...AGENT_SHARED, harness: 'ccbox' };
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
        [`GET /api/agents/${AGENT_SHARED.id}`]: { status: 200, body: ccboxAgent },
        'GET /api/harnesses': {
          status: 200,
          body: [makeHarnessEntry({ key: 'ompbox', interfaces: ['terminal'] })],
        },
      }),
    );
    function Harness() {
      const navigate = useNavigate();
      return (
        <>
          <button type="button" onClick={() => navigate(`/agents/${AGENT_SHARED.id}`)}>
            go-to-ccbox
          </button>
          <App />
        </>
      );
    }
    renderWithProviders(<Harness />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('heading', { name: 'demo', level: 2 });
    await vi.waitFor(() =>
      expect(screen.queryByRole('tab', { name: 'Chat' })).not.toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'go-to-ccbox' }));
    await screen.findByRole('heading', { name: 'team-bot', level: 2 });
    // ccbox has no enabled catalog row: unknown is not a declaration, so the
    // tab neither shows nor leaks from the previous harness (24.3).
    await vi.waitFor(() =>
      expect(screen.queryByRole('tab', { name: 'Chat' })).not.toBeInTheDocument(),
    );
  });

  // #205 — the pane's OSC 0/2 title in the Terminal tab header: rendered
  // next to the static label while running, absent before any title,
  // reset when the agent id changes, and dropped the moment the agent
  // leaves `running` (stop or same-id restart).
  it('pane title: renders in the Terminal tab header next to the static label while running (#205)', async () => {
    const running = { ...AGENT_OWNED, status: 'running' as const };
    const summary = { ...toSummary(running), status: 'running' as const };
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: running },
        'GET /api/agents': { status: 200, body: { agents: [summary], total: 1, truncated: false } },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByTestId('mock-terminal');

    // Before any OSC 0/2: the static label only — no title span exists
    // (the accessible-name assertion alone would also pass with a title
    // present, so assert the span's absence directly).
    expect(await screen.findByRole('tab', { name: 'Terminal' })).toBeInTheDocument();
    expect(document.querySelector('span[aria-hidden="true"] .pf-v6-c-truncate')).toBeNull();

    // The mock Terminal records the wiring prop; firing it mimics the
    // bridge delivering an OSC 0/2 sequence.
    const wired = terminalProps.at(-1);
    if (wired?.onTitleChange === undefined) {
      throw new Error('Terminal mounted without onTitleChange');
    }

    // Untrusted title: control characters are stripped, the rest renders
    // React-escaped inside the (aria-hidden) header span — including a
    // markup-bearing title, which must come out as text, never elements.
    wired.onTitleChange('claude \u0007\u001b]0;evil\u0007 /home/demo');
    expect(await screen.findByText(/claude .*evil \/home\/demo/u)).toBeInTheDocument();
    wired.onTitleChange('<img src=x onerror=alert(1)>');
    expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(document.querySelector('span[aria-hidden="true"] img')).toBeNull();

    // The accessible tab name stays the static label.
    expect(await screen.findByRole('tab', { name: 'Terminal' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /claude/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /img/ })).not.toBeInTheDocument();
  });

  it('pane title: a long title is character-truncated and cannot widen the tab (#205)', async () => {
    const running = { ...AGENT_OWNED, status: 'running' as const };
    const summary = { ...toSummary(running), status: 'running' as const };
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: running },
        'GET /api/agents': { status: 200, body: { agents: [summary], total: 1, truncated: false } },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByTestId('mock-terminal');
    const wired = terminalProps.at(-1);
    if (wired?.onTitleChange === undefined) {
      throw new Error('Terminal mounted without onTitleChange');
    }
    // Far beyond any real harness title — with `maxCharsDisplayed` PF
    // slices deterministically (visible head + … + screen-reader tail);
    // without it the whole string would land in the DOM and blow out the
    // horizontal tab.
    const long = '/home/node/work/agents-jukebox/apps/frontend/src/pages/AgentPage.tsx';
    wired.onTitleChange(long);
    const truncated = await screen.findByText(
      (_, el) => el?.className === 'pf-v6-c-truncate__text',
    );
    expect(truncated.textContent).toBe(long.slice(0, 40));
    expect(document.querySelector('.pf-v6-c-truncate__omission')).not.toBeNull();
    // The full string survives only in the screen-reader tail.
    expect(document.querySelector('.pf-v6-screen-reader')?.textContent).toBe(long.slice(40));
    // PF's truncation span must never be focusable inside the
    // aria-hidden header subtree.
    const truncateSpan = document.querySelector('span[aria-hidden="true"] .pf-v6-c-truncate');
    expect(truncateSpan?.getAttribute('tabindex')).toBe('-1');
  });

  it('pane title: disappears when the agent leaves running (stop or same-id restart) (#205)', async () => {
    // `shouldAdvanceTime` (the AuthContext-test pattern): real time keeps
    // flowing so connection/auth bootstrap resolves, while the store's 5 s
    // interval is fake and can be driven deterministically below.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const handlers = authenticatedApi(undefined, {
      [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
    });
    const runningSummary = { ...toSummary(AGENT_OWNED), status: 'running' as const };
    handlers['GET /api/agents'] = {
      status: 200,
      body: { agents: [runningSummary], total: 1, truncated: false },
    };
    stubApi(handlers);
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByTestId('mock-terminal');
    const wired = terminalProps.at(-1);
    if (wired?.onTitleChange === undefined) {
      throw new Error('Terminal mounted without onTitleChange');
    }
    wired.onTitleChange('claude: ~/project');
    expect(await screen.findByText('claude: ~/project')).toBeInTheDocument();

    // The 5 s store poll flips the status to `off`: the tab body swaps to
    // the EmptyState and the header must drop the title with it.
    handlers['GET /api/agents'] = {
      status: 200,
      body: {
        agents: [{ ...toSummary(AGENT_OWNED), status: 'off' as const }],
        total: 1,
        truncated: false,
      },
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    expect(screen.getByText('The agent is not running')).toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: 'Terminal' })).toBeInTheDocument();
    expect(screen.queryByText('claude: ~/project')).not.toBeInTheDocument();

    // A same-id restart (no id change, so no reset block) starts empty:
    // the old title must not re-appear with the new pane.
    handlers['GET /api/agents'] = {
      status: 200,
      body: { agents: [runningSummary], total: 1, truncated: false },
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    await screen.findByTestId('mock-terminal');
    expect(screen.queryByText('claude: ~/project')).not.toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: 'Terminal' })).toBeInTheDocument();
  });

  it('pane title: resets when the agent id changes (#205)', async () => {
    const running = { ...AGENT_OWNED, status: 'running' as const };
    const summary = { ...toSummary(running), status: 'running' as const };
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: running },
        [`GET /api/agents/${AGENT_SHARED.id}`]: { status: 200, body: AGENT_SHARED },
        'GET /api/agents': { status: 200, body: { agents: [summary], total: 1, truncated: false } },
      }),
    );
    function Harness() {
      const navigate = useNavigate();
      return (
        <>
          <button type="button" onClick={() => navigate(`/agents/${AGENT_SHARED.id}`)}>
            go-to-shared
          </button>
          <App />
        </>
      );
    }
    renderWithProviders(<Harness />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByTestId('mock-terminal');
    const wired = terminalProps.at(-1);
    if (wired?.onTitleChange === undefined) {
      throw new Error('Terminal mounted without onTitleChange');
    }
    wired.onTitleChange('first agent pane');
    expect(await screen.findByText('first agent pane')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'go-to-shared' }));
    await screen.findByRole('heading', { name: 'team-bot', level: 2 });
    expect(screen.queryByText('first agent pane')).not.toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: 'Terminal' })).toBeInTheDocument();
  });
});

describe('sanitizePaneTitle (#205)', () => {
  it('strips C0, C1 and DEL control characters and trims', () => {
    expect(sanitizePaneTitle('  claude\u0007\u001b]0;evil\u0007: ~/project\u007f')).toBe(
      'claude]0;evil: ~/project',
    );
  });

  it('keeps surrogate pairs intact (per-code-point filtering)', () => {
    const emoji = 'claude 😀 ~/project';
    expect(sanitizePaneTitle(emoji)).toBe(emoji);
    // An astral character at the 256-code-point boundary must survive as a
    // pair: slicing UTF-16 units before conversion (the r1 shape) keeps only
    // its high surrogate — a lone surrogate in state/DOM, rendering as U+FFFD.
    const atBoundary = `${'x'.repeat(255)}😀`; // 256 code points, 257 UTF-16 units
    expect(sanitizePaneTitle(atBoundary)).toBe(atBoundary);
    // One code point past the cap: truncated to 256 code points, pair intact.
    expect(sanitizePaneTitle(`${atBoundary}😀`)).toBe(atBoundary);
  });

  it('caps the length independently of rendering', () => {
    expect(sanitizePaneTitle('x'.repeat(1000))).toHaveLength(256);
    expect(sanitizePaneTitle('x'.repeat(10))).toHaveLength(10);
  });

  it('reduces a control-character-only title to the empty string', () => {
    expect(sanitizePaneTitle('\u0007\u001b\u007f')).toBe('');
  });
});

// #203 — the Terminal tab's presence banner (blocked → warning, error →
// danger, other states → none). The banner rides the live summary from
// the polling store. The presence chip itself is card-list-only (review
// round 1: the unplanned page-header label was dropped).
describe('AgentPage presence (#203)', () => {
  it('blocked presence shows the warning banner with the kind and msg', async () => {
    const summary = {
      ...toSummary(AGENT_OWNED),
      status: 'running' as const,
      presence: makePresence(),
    };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': { status: 200, body: { agents: [summary], total: 1, truncated: false } },
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('heading', { name: 'demo', level: 2 });
    expect(await screen.findByText('Needs you: permission request')).toBeInTheDocument();
    expect(screen.getByText('Allow /usr/bin/curl?')).toBeInTheDocument();
  });

  it('error presence shows the danger banner with the msg', async () => {
    const summary = {
      ...toSummary(AGENT_OWNED),
      status: 'running' as const,
      presence: makePresence({ state: 'error', kind: undefined, msg: 'boom' }),
    };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': { status: 200, body: { agents: [summary], total: 1, truncated: false } },
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('heading', { name: 'demo', level: 2 });
    expect(await screen.findByText('The agent reported an error')).toBeInTheDocument();
    expect(screen.getByText('boom')).toBeInTheDocument();
  });

  it('done, working, idle and null presence show no banner', async () => {
    for (const state of ['done', 'working', 'idle', null] as const) {
      const summary = {
        ...toSummary(AGENT_OWNED),
        status: 'running' as const,
        presence: state === null ? null : makePresence({ state, kind: undefined, msg: undefined }),
      };
      stubApi(
        authenticatedApi(undefined, {
          'GET /api/agents': {
            status: 200,
            body: { agents: [summary], total: 1, truncated: false },
          },
          [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
        }),
      );
      const { unmount } = renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
      await screen.findByRole('heading', { name: 'demo', level: 2 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.queryByText(/Needs you/)).not.toBeInTheDocument();
      expect(screen.queryByText('The agent reported an error')).not.toBeInTheDocument();
      unmount();
    }
  });

  it('mounting the page marks the agent seen for the principal', async () => {
    localStorage.clear();
    const summary = {
      ...toSummary(AGENT_OWNED),
      status: 'off' as const,
      presence: makePresence({ state: 'done', kind: undefined, msg: undefined }),
    };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': { status: 200, body: { agents: [summary], total: 1, truncated: false } },
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('heading', { name: 'demo', level: 2 });
    const viewed = JSON.parse(
      localStorage.getItem('agents-jukebox-presence-viewed-user-1') ?? '{}',
    ) as Record<string, number>;
    expect(viewed[AGENT_OWNED.id]).toBeGreaterThan(0);
  });
});

// #187 — the polling store is the authority on existence and name/role: an
// agent deleted (or a share revoked) must not keep rendering a usable page.
// One detail re-read per store transition, never one per poll.
describe('AgentPage store truth (#187)', () => {
  const detailGets = (calls: ReadonlyArray<readonly unknown[]>, id: string) =>
    calls.filter(([url]) => String(url) === `/api/agents/${id}`).length;
  // The store lands its first poll before the page's `ready` view can prove
  // it: a list summary `running` mounts the (mocked) terminal, which is the
  // store-derived signal these cases wait on.
  const runningSummary = { ...toSummary(AGENT_OWNED), status: 'running' as const };

  it('an id missing from the loaded store re-probes the detail once, not once per poll', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const mock = stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
        // Beyond the #183 cap: the id is legitimately absent from the list,
        // so the probe must not be gated on `truncated`.
        'GET /api/agents': { status: 200, body: { agents: [], total: 1, truncated: true } },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    expect(await screen.findByRole('heading', { name: 'demo', level: 2 })).toBeInTheDocument();
    // One mount fetch plus exactly one probe.
    await vi.waitFor(() => expect(detailGets(mock.mock.calls, AGENT_OWNED.id)).toBe(2));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    });
    expect(detailGets(mock.mock.calls, AGENT_OWNED.id)).toBe(2);
    // A 200 probe never blanks the page.
    expect(screen.getByRole('heading', { name: 'demo', level: 2 })).toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: 'Configuration' })).toBeInTheDocument();
  });

  it('a 404 on the re-probe shows "Agent not found"', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const handlers = authenticatedApi(undefined, {
      [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      'GET /api/agents': {
        status: 200,
        body: { agents: [runningSummary], total: 1, truncated: false },
      },
    });
    const mock = stubApi(handlers);
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByTestId('mock-terminal');
    expect(detailGets(mock.mock.calls, AGENT_OWNED.id)).toBe(1); // in sync: nothing to probe

    handlers['GET /api/agents'] = {
      status: 200,
      body: { agents: [], total: 0, truncated: false },
    };
    handlers[`GET /api/agents/${AGENT_OWNED.id}`] = {
      status: 404,
      body: { error: { code: 'agent_not_found', message: 'gone' } },
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    expect(await screen.findByText('Agent not found')).toBeInTheDocument();
    expect(detailGets(mock.mock.calls, AGENT_OWNED.id)).toBe(2);
    // No lifecycle action, no Configuration/Sharing tab on a dead agent.
    expect(screen.queryByRole('button', { name: /^Start/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Stop/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Configuration' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Sharing' })).not.toBeInTheDocument();
  });

  it("the store's name change refreshes the detail", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const handlers = authenticatedApi(undefined, {
      [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      'GET /api/agents': {
        status: 200,
        body: { agents: [runningSummary], total: 1, truncated: false },
      },
    });
    const mock = stubApi(handlers);
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByTestId('mock-terminal');
    expect(screen.getByRole('heading', { name: 'demo', level: 2 })).toBeInTheDocument();
    expect(detailGets(mock.mock.calls, AGENT_OWNED.id)).toBe(1); // in sync: no probe

    handlers['GET /api/agents'] = {
      status: 200,
      body: {
        agents: [{ ...runningSummary, name: 'renamed' }],
        total: 1,
        truncated: false,
      },
    };
    handlers[`GET /api/agents/${AGENT_OWNED.id}`] = {
      status: 200,
      body: { ...AGENT_OWNED, name: 'renamed' },
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    expect(await screen.findByRole('heading', { name: 'renamed', level: 2 })).toBeInTheDocument();
    expect(detailGets(mock.mock.calls, AGENT_OWNED.id)).toBe(2);

    // The refreshed detail now matches the store: later polls probe nothing.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    expect(detailGets(mock.mock.calls, AGENT_OWNED.id)).toBe(2);
  });

  it("the store's role change refreshes the detail", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const handlers = authenticatedApi(undefined, {
      [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      'GET /api/agents': {
        status: 200,
        body: { agents: [runningSummary], total: 1, truncated: false },
      },
    });
    const mock = stubApi(handlers);
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByTestId('mock-terminal');
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();

    handlers['GET /api/agents'] = {
      status: 200,
      body: {
        agents: [{ ...runningSummary, role: 'shared' as const }],
        total: 1,
        truncated: false,
      },
    };
    handlers[`GET /api/agents/${AGENT_OWNED.id}`] = {
      status: 200,
      body: { ...AGENT_OWNED, role: 'shared' as const },
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    expect(await screen.findByText('Shared with you')).toBeInTheDocument();
    expect(detailGets(mock.mock.calls, AGENT_OWNED.id)).toBe(2);
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Sharing' })).not.toBeInTheDocument();
  });

  it('a transient store error keeps the loaded page and re-probes nothing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const handlers = authenticatedApi(undefined, {
      [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      'GET /api/agents': {
        status: 200,
        body: { agents: [runningSummary], total: 1, truncated: false },
      },
    });
    const mock = stubApi(handlers);
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByTestId('mock-terminal');
    expect(detailGets(mock.mock.calls, AGENT_OWNED.id)).toBe(1);

    handlers['GET /api/agents'] = {
      status: 500,
      body: { error: { code: 'internal', message: 'db down' } },
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    });
    // The errored store neither probes nor blanks the usable page.
    expect(screen.getByRole('heading', { name: 'demo', level: 2 })).toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: 'Configuration' })).toBeInTheDocument();
    expect(detailGets(mock.mock.calls, AGENT_OWNED.id)).toBe(1);

    // The list recovers without the id: the probe re-arms exactly once.
    handlers['GET /api/agents'] = {
      status: 200,
      body: { agents: [], total: 0, truncated: false },
    };
    handlers[`GET /api/agents/${AGENT_OWNED.id}`] = {
      status: 404,
      body: { error: { code: 'agent_not_found', message: 'gone' } },
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    expect(await screen.findByText('Agent not found')).toBeInTheDocument();
    expect(detailGets(mock.mock.calls, AGENT_OWNED.id)).toBe(2);
  });

  it('a failed probe never blanks a loaded page', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const handlers = authenticatedApi(undefined, {
      [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      'GET /api/agents': {
        status: 200,
        body: { agents: [runningSummary], total: 1, truncated: false },
      },
    });
    const mock = stubApi(handlers);
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByTestId('mock-terminal');

    // The id drops out of the list and the probe's own read fails with a
    // non-404: the page must stay exactly as it was (no error view, no
    // toast, no retry loop).
    handlers['GET /api/agents'] = {
      status: 200,
      body: { agents: [], total: 0, truncated: false },
    };
    handlers[`GET /api/agents/${AGENT_OWNED.id}`] = {
      status: 502,
      body: { error: { code: 'gateway_unavailable', message: 'boom' } },
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    await vi.waitFor(() => expect(detailGets(mock.mock.calls, AGENT_OWNED.id)).toBe(2));
    expect(screen.getByRole('heading', { name: 'demo', level: 2 })).toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: 'Configuration' })).toBeInTheDocument();
    expect(screen.queryByText('Could not load the agent')).not.toBeInTheDocument();
    // Exactly one attempt: the deps do not move until the next transition.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);
    });
    expect(detailGets(mock.mock.calls, AGENT_OWNED.id)).toBe(2);
  });
});

describe('AgentPage — #113 Open app', () => {
  const APP_PATH = `/apps/${AGENT_OWNED.id}/`;

  async function renderDetail(over: Record<string, unknown>): Promise<void> {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: {
          status: 200,
          body: { ...AGENT_OWNED, ...over },
        },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('heading', { name: 'demo', level: 2 });
  }

  function openLink(): HTMLElement {
    const anchor = screen.getByText('Open app').closest('a');
    if (anchor === null) {
      throw new Error('the Open app label is not inside an anchor');
    }
    return anchor;
  }

  it.each([
    ['absent', {}],
    ['null', { appPath: null }],
  ] as const)('is hidden when appPath is %s', async (_label, over) => {
    await renderDetail(over);
    expect(screen.queryByText('Open app')).not.toBeInTheDocument();
  });

  it('a running agent renders the server path in a new noopener tab', async () => {
    await renderDetail({ status: 'running', appPath: APP_PATH });
    const link = openLink();
    expect(link).toHaveAttribute('href', APP_PATH);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link).not.toHaveAttribute('aria-disabled');
  });

  it('a not-running agent is aria-disabled with the start-the-agent tooltip', async () => {
    await renderDetail({ status: 'off', appPath: APP_PATH });
    const link = openLink();
    expect(link).toHaveAttribute('aria-disabled', 'true');
    fireEvent.mouseEnter(link);
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('Start the agent to open its app.');
  });
});

// #374 — the idle-stop copy: "Sleeping — wakes on a message" after a platform
// stop, and the warning deadline before it.
describe('AgentPage — idle stop (#374)', () => {
  it('an idle-stopped agent shows Sleeping and the wake copy', async () => {
    const sleeping = makeAgent({ stopReason: 'idle' });
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${sleeping.id}`]: { status: 200, body: sleeping },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${sleeping.id}` });
    expect(await screen.findByText('Sleeping')).toBeInTheDocument();
    expect(screen.getByText('Sleeping — wakes on a message.')).toBeInTheDocument();
  });

  it('off without the idle reason shows Off and no sleeping copy', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    expect(await screen.findByText('Off')).toBeInTheDocument();
    expect(screen.queryByText('Sleeping — wakes on a message.')).not.toBeInTheDocument();
  });

  it('a running agent with a future idleStopAt shows the warning with a time', async () => {
    const running = makeAgent({
      status: 'running',
      idleStopAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    });
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${running.id}`]: { status: 200, body: running },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${running.id}` });
    expect(await screen.findByText(/Sleeps at .+ unless it gets a message\./)).toBeInTheDocument();
  });

  it('no warning without an idleStopAt', async () => {
    const running = makeAgent({ status: 'running' });
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${running.id}`]: { status: 200, body: running },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${running.id}` });
    expect(await screen.findByText('Running')).toBeInTheDocument();
    expect(screen.queryByText(/Sleeps at /)).not.toBeInTheDocument();
  });
});

// #380 — the card menu's Share/Configure deep links and the shared-caller
// clamp.
describe('AgentPage tab deep links (#380)', () => {
  // #380 round-2 acceptance — a running agent whose list row records Chat as
  // its primary interface, on a harness that declares both interfaces. The
  // running status is what would mount the Terminal panel (and request a
  // ticket) if the page selected it before the data settled.
  function stubRunningChatPrimary(): void {
    const running = { ...AGENT_OWNED, status: 'running' as const };
    const summary = { ...toSummary(running), primaryInterface: 'chat' as const };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [summary], total: 1, truncated: false },
        },
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: running },
        'GET /api/harnesses': {
          status: 200,
          body: [
            makeHarnessEntry({
              key: 'ompbox',
              interfaces: ['terminal', 'chat'],
              sessionCommand: ['opencode', 'acp'],
            }),
          ],
        },
      }),
    );
  }

  it('?tab=sharing opens the Sharing tab for an owner', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    renderWithProviders(<App />, {
      route: `/agents/${AGENT_OWNED.id}?tab=sharing`,
    });
    expect(await screen.findByRole('tab', { name: 'Sharing', selected: true })).toBeInTheDocument();
  });

  it('?tab=configuration opens Configuration', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    renderWithProviders(<App />, {
      route: `/agents/${AGENT_OWNED.id}?tab=configuration`,
    });
    expect(
      await screen.findByRole('tab', { name: 'Configuration', selected: true }),
    ).toBeInTheDocument();
  });

  it('?tab=configuration wins over a chat-declared default tab', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
        'GET /api/harnesses': {
          status: 200,
          body: [
            makeHarnessEntry({
              key: 'ompbox',
              interfaces: ['chat', 'terminal'],
              sessionCommand: ['omp'],
            }),
          ],
        },
      }),
    );
    renderWithProviders(<App />, {
      route: `/agents/${AGENT_OWNED.id}?tab=configuration`,
    });
    expect(
      await screen.findByRole('tab', { name: 'Configuration', selected: true }),
    ).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Chat' })).toBeInTheDocument();
  });

  it('selecting Terminal removes tab but keeps session', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    renderWithProviders(<App />, {
      route: `/agents/${AGENT_OWNED.id}?tab=configuration&session=abc`,
    });
    fireEvent.click(await screen.findByRole('tab', { name: 'Terminal' }));
    await vi.waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(
        `/agents/${AGENT_OWNED.id}?session=abc`,
      ),
    );
  });

  it('a shared caller on ?tab=sharing falls back to Terminal', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_SHARED.id}`]: { status: 200, body: AGENT_SHARED },
      }),
    );
    renderWithProviders(<App />, {
      route: `/agents/${AGENT_SHARED.id}?tab=sharing`,
    });
    expect(
      await screen.findByRole('tab', { name: 'Terminal', selected: true }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Sharing' })).not.toBeInTheDocument();
    await vi.waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(`/agents/${AGENT_SHARED.id}`),
    );
  });

  // #380 acceptance — Open leads to the recorded primary, not to whatever the
  // catalog happens to declare.
  it('a recorded Terminal primary is the default on a chat-capable harness, and Chat never mounts', async () => {
    const summary = { ...toSummary(AGENT_OWNED), primaryInterface: 'terminal' as const };
    const mock = stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [summary], total: 1, truncated: false },
        },
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
        'GET /api/harnesses': {
          status: 200,
          body: [
            makeHarnessEntry({
              key: 'ompbox',
              interfaces: ['terminal', 'chat'],
              sessionCommand: ['opencode', 'acp'],
            }),
          ],
        },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    expect(await screen.findByRole('tab', { name: 'Chat' })).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Terminal' })).toHaveAttribute(
        'aria-selected',
        'true',
      ),
    );
    expect(screen.getByRole('tab', { name: 'Chat' })).toHaveAttribute('aria-selected', 'false');
    // Chat is mounted only while selected: a stopped agent must not be woken
    // by the catalog-only default.
    expect(
      mock.mock.calls.filter(([input]) => String(input) === `/api/agents/${AGENT_OWNED.id}/start`),
    ).toHaveLength(0);
  });

  it('?tab=terminal wins over the catalog Chat default', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
        'GET /api/harnesses': {
          status: 200,
          body: [
            makeHarnessEntry({
              key: 'ompbox',
              interfaces: ['terminal', 'chat'],
              sessionCommand: ['opencode', 'acp'],
            }),
          ],
        },
      }),
    );
    renderWithProviders(<App />, {
      route: `/agents/${AGENT_OWNED.id}?tab=terminal`,
    });
    expect(await screen.findByRole('tab', { name: 'Chat' })).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Terminal' })).toHaveAttribute(
        'aria-selected',
        'true',
      ),
    );
  });

  it('an unknown ?tab= is ignored and the recorded primary applies', async () => {
    const summary = { ...toSummary(AGENT_OWNED), primaryInterface: 'terminal' as const };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [summary], total: 1, truncated: false },
        },
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
        'GET /api/harnesses': {
          status: 200,
          body: [
            makeHarnessEntry({
              key: 'ompbox',
              interfaces: ['terminal', 'chat'],
              sessionCommand: ['opencode', 'acp'],
            }),
          ],
        },
      }),
    );
    renderWithProviders(<App />, {
      route: `/agents/${AGENT_OWNED.id}?tab=bogus`,
    });
    expect(await screen.findByRole('tab', { name: 'Chat' })).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Terminal' })).toHaveAttribute(
        'aria-selected',
        'true',
      ),
    );
  });

  it('?tab=chat on a harness without Chat falls back to Terminal and drops the param', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    renderWithProviders(<App />, {
      route: `/agents/${AGENT_OWNED.id}?tab=chat`,
    });
    expect(
      await screen.findByRole('tab', { name: 'Terminal', selected: true }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Chat' })).not.toBeInTheDocument();
    await vi.waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe(`/agents/${AGENT_OWNED.id}`),
    );
  });

  // #380 round-2 acceptance — a running Chat-primary agent must never mount
  // the Terminal panel (its ticket and second harness process) on the way to
  // the Chat default.
  it('a bare entry on a running Chat-primary agent never mounts Terminal (#380 r2)', async () => {
    stubRunningChatPrimary();
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    expect(await screen.findByRole('tab', { name: 'Chat', selected: true })).toBeInTheDocument();
    expect(terminalProps).toHaveLength(0);
    expect(screen.queryByTestId('mock-terminal')).not.toBeInTheDocument();
  });

  // #380 round-2 acceptance — a search-only navigation on the mounted page
  // (same id) must honour a new explicit tab; the seeding effect alone ran
  // only on id/reload.
  it('a same-route navigation to ?tab=terminal selects Terminal (#380 r2)', async () => {
    stubRunningChatPrimary();
    function Harness() {
      const navigate = useNavigate();
      return (
        <>
          <button type="button" onClick={() => navigate(`/agents/${AGENT_OWNED.id}?tab=terminal`)}>
            go-terminal
          </button>
          <App />
        </>
      );
    }
    renderWithProviders(<Harness />, { route: `/agents/${AGENT_OWNED.id}` });
    expect(await screen.findByRole('tab', { name: 'Chat', selected: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'go-terminal' }));
    await vi.waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Terminal' })).toHaveAttribute(
        'aria-selected',
        'true',
      ),
    );
    expect(await screen.findByTestId('mock-terminal')).toBeInTheDocument();
  });

  // #380 round-2 acceptance — a user click is respected for the same request,
  // but a NEW explicit valid tab (a later navigation) wins and resets it.
  it('a new explicit tab wins over a user click (#380 r2)', async () => {
    stubRunningChatPrimary();
    function Harness() {
      const navigate = useNavigate();
      return (
        <>
          <button type="button" onClick={() => navigate(`/agents/${AGENT_OWNED.id}?tab=sharing`)}>
            go-sharing
          </button>
          <App />
        </>
      );
    }
    renderWithProviders(<Harness />, { route: `/agents/${AGENT_OWNED.id}` });
    expect(await screen.findByRole('tab', { name: 'Chat', selected: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Terminal' }));
    await vi.waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Terminal' })).toHaveAttribute(
        'aria-selected',
        'true',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'go-sharing' }));
    await vi.waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Sharing' })).toHaveAttribute('aria-selected', 'true'),
    );
  });

  // #380 round-2 acceptance — a new but invalid tab is ignored: the recorded
  // primary (Chat here) stays selected.
  it('an invalid tab on a same-route navigation is ignored (#380 r2)', async () => {
    stubRunningChatPrimary();
    function Harness() {
      const navigate = useNavigate();
      return (
        <>
          <button type="button" onClick={() => navigate(`/agents/${AGENT_OWNED.id}?tab=bogus`)}>
            go-bogus
          </button>
          <App />
        </>
      );
    }
    renderWithProviders(<Harness />, { route: `/agents/${AGENT_OWNED.id}` });
    expect(await screen.findByRole('tab', { name: 'Chat', selected: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'go-bogus' }));
    await vi.waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(
        `/agents/${AGENT_OWNED.id}?tab=bogus`,
      ),
    );
    expect(screen.getByRole('tab', { name: 'Chat' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Terminal' })).toHaveAttribute('aria-selected', 'false');
  });
});

describe('AgentPage owner name (#135)', () => {
  it('the header shows the owner username when the agent carries one', async () => {
    const shared = { ...AGENT_SHARED, ownerName: 'dana' };
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${shared.id}`]: { status: 200, body: shared },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${shared.id}` });
    expect(await screen.findByRole('heading', { name: 'team-bot', level: 2 })).toBeInTheDocument();
    expect(screen.getByText('Owner: dana')).toBeInTheDocument();
    expect(screen.queryByText(`Owner: ${shared.ownerSub}`)).not.toBeInTheDocument();
  });

  it('an absent ownerName falls back to the sub', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_SHARED.id}`]: { status: 200, body: AGENT_SHARED },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_SHARED.id}` });
    expect(await screen.findByRole('heading', { name: 'team-bot', level: 2 })).toBeInTheDocument();
    expect(screen.getByText(`Owner: ${AGENT_SHARED.ownerSub}`)).toBeInTheDocument();
  });
});

// #581 — an administrator may operate an agent, never read its content: the
// backend refuses the terminal, the proxied app and session content for a
// non-owner admin, so the page offers none of them.
describe('AgentPage — #581 admin content gate', () => {
  const APP_PATH = `/apps/${AGENT_ADMIN_VIEW.id}/`;

  function stubAdmin(over: Record<string, unknown> = {}): void {
    stubApi(
      authenticatedApi(ME_ADMIN, {
        'GET /api/harnesses': {
          status: 200,
          body: [makeHarnessEntry({ key: 'ompbox', interfaces: ['chat', 'terminal'] })],
        },
        [`GET /api/agents/${AGENT_ADMIN_VIEW.id}`]: {
          status: 200,
          body: { ...AGENT_ADMIN_VIEW, status: 'running', appPath: APP_PATH, ...over },
        },
      }),
    );
  }

  it('hides Chat, Terminal and Open app behind one note and keeps the operating surfaces', async () => {
    stubAdmin();
    renderWithProviders(<App />, { route: `/agents/${AGENT_ADMIN_VIEW.id}` });
    await screen.findByRole('heading', { name: 'ops-agent', level: 2 });
    expect(await screen.findByRole('tab', { name: 'Configuration' })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Chat' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Terminal' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('mock-terminal')).not.toBeInTheDocument();
    expect(screen.queryByText('Open app')).not.toBeInTheDocument();
    expect(
      screen.getByText(
        'Administrators can see and operate this agent, but not read its conversation.',
      ),
    ).toBeInTheDocument();
    // Operating surfaces are unchanged: shares, edit, lifecycle.
    expect(screen.getByRole('tab', { name: 'Sharing' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop ops-agent' })).toBeInTheDocument();
  });

  it('a ?tab=terminal deep link lands on Configuration and mounts no terminal', async () => {
    stubAdmin();
    renderWithProviders(<App />, { route: `/agents/${AGENT_ADMIN_VIEW.id}?tab=terminal` });
    await screen.findByRole('heading', { name: 'ops-agent', level: 2 });
    await vi.waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Configuration' })).toHaveAttribute(
        'aria-selected',
        'true',
      ),
    );
    expect(screen.queryByTestId('mock-terminal')).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Terminal' })).not.toBeInTheDocument();
  });
});
