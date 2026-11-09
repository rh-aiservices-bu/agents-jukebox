import { fireEvent, screen, within } from '@testing-library/react';
import { useNavigate } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { stubApi } from '../test/api';
import {
  AGENT_ADMIN_VIEW,
  AGENT_OWNED,
  AGENT_SHARED,
  authenticatedApi,
  ME_ADMIN,
  makeNetworkRequest,
  makePresence,
  toSummary,
} from '../test/fixtures';
import { renderWithProviders } from '../test/renderWithProviders';

const terminalProps: Array<{ agentId: string; label: string }> = [];
vi.mock('../term/Terminal', () => {
  function Terminal(props: { agentId: string; label: string }) {
    terminalProps.push(props);
    return <div data-testid="mock-terminal">terminal for {props.agentId}</div>;
  }
  return { Terminal };
});

afterEach(() => {
  vi.unstubAllGlobals();
  terminalProps.length = 0;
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
    expect(screen.getByRole('tab', { name: 'Terminal' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Sharing' })).toBeInTheDocument();
    expect(screen.getByText('The agent is not running')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Open terminal/ })).not.toBeInTheDocument();
    const breadcrumbLink = screen
      .getAllByRole('link', { name: 'Agents' })
      .find((el) => el.className.includes('breadcrumb'));
    fireEvent.click(breadcrumbLink as HTMLElement);
    await vi.waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/agents$/));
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
        'GET /api/agents': { status: 200, body: [summary] },
        [`GET /api/agents/${AGENT_SHARED.id}`]: { status: 200, body: running },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_SHARED.id}` });
    await screen.findByRole('heading', { name: 'team-bot', level: 2 });
    await screen.findByTestId('mock-terminal');
    expect(terminalProps).toEqual([{ agentId: AGENT_SHARED.id, label: 'team-bot' }]);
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
    expect(screen.getByRole('tab', { name: 'Sharing' })).toBeInTheDocument();
  });

  it('live status: the store returning running overrides the header label and mounts the terminal', async () => {
    const summary = { ...toSummary(AGENT_OWNED), status: 'running' as const };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': { status: 200, body: [summary] },
        [`GET /api/agents/${AGENT_OWNED.id}`]: { status: 200, body: AGENT_OWNED },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_OWNED.id}` });
    await screen.findByRole('heading', { name: 'demo', level: 2 });
    expect(await screen.findByText('Running')).toBeInTheDocument();
    await screen.findByTestId('mock-terminal');
    expect(terminalProps).toEqual([{ agentId: AGENT_OWNED.id, label: 'demo' }]);
    expect(screen.queryByText('The agent is not running')).not.toBeInTheDocument();
  });

  it('the Terminal tab EmptyState tracks the live status for starting/stopping/error', async () => {
    const summary = { ...toSummary(AGENT_OWNED), status: 'starting' as const };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': { status: 200, body: [summary] },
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
    handlers['GET /api/agents'] = { status: 200, body: [] };
    // Scoped to the dialog (quality review L9): relies on the modal's own
    // "Delete" button, not on the header one being hidden behind it.
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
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
    expect(screen.getByRole('tab', { name: 'Configuration' })).toBeInTheDocument();
  });

  it('a shared user sees the Configuration tab too (read-only surface)', async () => {
    stubApi(
      authenticatedApi(undefined, {
        [`GET /api/agents/${AGENT_SHARED.id}`]: { status: 200, body: AGENT_SHARED },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_SHARED.id}` });
    await screen.findByRole('heading', { name: 'team-bot', level: 2 });
    expect(screen.getByRole('tab', { name: 'Configuration' })).toBeInTheDocument();
  });

  it('an admin sees the Configuration tab', async () => {
    stubApi(
      authenticatedApi(ME_ADMIN, {
        [`GET /api/agents/${AGENT_ADMIN_VIEW.id}`]: { status: 200, body: AGENT_ADMIN_VIEW },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_ADMIN_VIEW.id}` });
    await screen.findByRole('heading', { name: 'ops-agent', level: 2 });
    expect(screen.getByRole('tab', { name: 'Configuration' })).toBeInTheDocument();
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
    fireEvent.click(screen.getByRole('tab', { name: 'Configuration' }));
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
    fireEvent.click(screen.getByRole('tab', { name: 'Configuration' }));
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
    fireEvent.click(screen.getByRole('tab', { name: 'Sharing' }));
    expect(screen.getByRole('tab', { name: 'Sharing', selected: true })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'go-to-shared' }));
    await screen.findByRole('heading', { name: 'team-bot', level: 2 });
    expect(screen.queryByRole('tab', { name: 'Sharing' })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Terminal', selected: true })).toBeInTheDocument();
    expect(screen.getByText('The agent is not running')).toBeInTheDocument();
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
        'GET /api/agents': { status: 200, body: [summary] },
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
        'GET /api/agents': { status: 200, body: [summary] },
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
          'GET /api/agents': { status: 200, body: [summary] },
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
        'GET /api/agents': { status: 200, body: [summary] },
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
