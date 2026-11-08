import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { stubApi } from '../test/api';
import {
  AGENT_ADMIN_VIEW,
  AGENT_OWNED,
  AGENT_SHARED,
  authenticatedApi,
  ME_ADMIN,
  toSummary,
} from '../test/fixtures';
import { renderWithProviders } from '../test/renderWithProviders';

vi.mock('../term/Terminal', () => {
  function Terminal(): string {
    return 'terminal';
  }
  return { Terminal };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Agents page', () => {
  it('loading: shows the spinner', async () => {
    // A never-resolving fetch for /api/agents specifically; everything else
    // is answered normally so auth bootstraps past the spinner.
    const handlers = authenticatedApi();
    const base = stubApi(handlers);
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown, init?: RequestInit) =>
        String(input) === '/api/agents' ? new Promise(() => {}) : base(input, init),
      ),
    );
    renderWithProviders(<App />, { route: '/agents' });
    expect(await screen.findByLabelText('Loading agents')).toBeInTheDocument();
  });

  it('empty: shows "No agents yet" with exactly one enabled Create agent button', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />, { route: '/agents' });
    expect(await screen.findByText('No agents yet')).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Create agent' });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toBeEnabled();
  });

  it('populated, mixed roles: cards, owner text, shared badge, delete gating, lifecycle actions', async () => {
    const owned = { ...toSummary(AGENT_OWNED), status: 'off' as const };
    const shared = { ...toSummary(AGENT_SHARED), status: 'running' as const };
    const admin = { ...toSummary(AGENT_ADMIN_VIEW), status: 'error' as const };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': { status: 200, body: [owned, shared, admin] },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    expect(screen.getByRole('link', { name: 'demo' })).toHaveAttribute(
      'href',
      `/agents/${owned.id}`,
    );
    expect(screen.getByText('Owner: you')).toBeInTheDocument();
    expect(screen.getByText(`Owner: ${shared.ownerSub}`)).toBeInTheDocument();
    expect(screen.getByText(`Owner: ${admin.ownerSub}`)).toBeInTheDocument();
    expect(screen.getByText('Shared with you')).toBeInTheDocument();

    expect(screen.getByRole('button', { name: 'Delete demo' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete ops-agent' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete team-bot' })).not.toBeInTheDocument();

    // #80: Start/Stop reflect each card's live status (demo=off,
    // team-bot=running, ops-agent=error); Open stays disabled until 8.5.
    expect(screen.getByRole('button', { name: 'Start demo' })).not.toHaveAttribute('aria-disabled');
    expect(screen.getByRole('button', { name: 'Stop demo' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Start team-bot' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Stop team-bot' })).not.toHaveAttribute(
      'aria-disabled',
    );
    expect(screen.getByRole('button', { name: 'Start ops-agent' })).not.toHaveAttribute(
      'aria-disabled',
    );
    expect(screen.getByRole('button', { name: 'Stop ops-agent' })).not.toHaveAttribute(
      'aria-disabled',
    );
    // #81: Open is enabled only for the running card (team-bot); the
    // off/error cards (demo, ops-agent) keep it aria-disabled.
    expect(screen.getByRole('button', { name: 'Open terminal of team-bot' })).not.toHaveAttribute(
      'aria-disabled',
    );
    for (const name of ['demo', 'ops-agent']) {
      expect(screen.getByRole('button', { name: `Open terminal of ${name}` })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
    }
  });

  it('a pendingNetworkRequests count renders the card badge; absent/0 renders none (#111)', async () => {
    const withBadge = {
      ...toSummary(AGENT_OWNED),
      status: 'off' as const,
      pendingNetworkRequests: 2,
    };
    const zero = {
      ...toSummary(AGENT_SHARED),
      status: 'running' as const,
      pendingNetworkRequests: 0,
    };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': { status: 200, body: [withBadge, zero] },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    // The Badge renders a plain span (PF role none): find by accessible name.
    expect(screen.getByLabelText('2 pending network requests')).toBeInTheDocument();
    expect(screen.queryByLabelText('0 pending network requests')).not.toBeInTheDocument();
  });

  it('error: shows Could not load agents, Retry re-fetches', async () => {
    const handlers = authenticatedApi(undefined, {
      'GET /api/agents': { status: 500, body: { error: { code: 'internal', message: 'db down' } } },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    expect(await screen.findByText('Could not load agents')).toBeInTheDocument();
    expect(screen.getByText('db down')).toBeInTheDocument();
    handlers['GET /api/agents'] = { status: 200, body: [toSummary(AGENT_OWNED)] };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('demo')).toBeInTheDocument();
  });

  it('refresh error keeps the cards and shows a warning alert', async () => {
    const handlers = authenticatedApi(undefined, {
      'GET /api/agents': { status: 200, body: [toSummary(AGENT_OWNED)] },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    handlers['GET /api/agents'] = {
      status: 500,
      body: { error: { code: 'internal', message: 'flaky' } },
    };
    const { refresh } = await import('../lib/agentStore');
    await act(async () => {
      await refresh();
    });
    expect(await screen.findByText('Could not refresh the agent list')).toBeInTheDocument();
    expect(screen.getByText('demo')).toBeInTheDocument();
  });

  it('create flow: toast appears, modal closes, list refetches', async () => {
    const created = { ...toSummary(AGENT_OWNED) };
    const handlers = authenticatedApi();
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('No agents yet');
    fireEvent.click(screen.getByRole('button', { name: 'Create agent' }));
    fireEvent.change(screen.getByLabelText('Name', { exact: false }), {
      target: { value: 'demo' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Harness' }));
    fireEvent.click(
      within(await screen.findByRole('listbox', { name: 'Harnesses', hidden: true })).getByText(
        'ompbox',
      ),
    );
    handlers['POST /api/agents'] = { status: 201, body: created };
    handlers['GET /api/agents'] = { status: 200, body: [created] };
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('demo created')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Create agent' })).not.toBeInTheDocument();
  });

  it('delete flow: switch on, confirm sends ?deleteData=true and toasts', async () => {
    const owned = toSummary(AGENT_OWNED);
    const handlers = authenticatedApi(undefined, {
      'GET /api/agents': { status: 200, body: [owned] },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    fireEvent.click(screen.getByRole('button', { name: 'Delete demo' }));
    fireEvent.click(screen.getByLabelText("Also delete the agent's data"));
    handlers[`DELETE /api/agents/${owned.id}?deleteData=true`] = { status: 204 };
    handlers['GET /api/agents'] = { status: 200, body: [] };
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('demo deleted')).toBeInTheDocument();
    // Proves `refresh()` actually re-renders the list, not just the toast
    // (quality review L9).
    await screen.findByText('No agents yet');
    expect(screen.queryByText('demo')).not.toBeInTheDocument();
  });

  it('delete flow: with another agent still on the page, focus lands on Create agent, not body (verify-82-r2 L2)', async () => {
    const owned = toSummary(AGENT_OWNED);
    const shared = toSummary(AGENT_SHARED);
    const handlers = authenticatedApi(undefined, {
      'GET /api/agents': { status: 200, body: [owned, shared] },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    fireEvent.click(screen.getByRole('button', { name: 'Delete demo' }));
    handlers[`DELETE /api/agents/${owned.id}?deleteData=false`] = { status: 204 };
    handlers['GET /api/agents'] = { status: 200, body: [shared] };
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await screen.findByText('demo deleted');
    expect(screen.queryByText('demo')).not.toBeInTheDocument();
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Create agent' })),
    );
  });

  it('transition toast: a status change on refresh shows the running toast', async () => {
    const owned = toSummary(AGENT_OWNED);
    const handlers = authenticatedApi(undefined, {
      'GET /api/agents': { status: 200, body: [owned] },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    handlers['GET /api/agents'] = { status: 200, body: [{ ...owned, status: 'running' }] };
    const { refresh } = await import('../lib/agentStore');
    await act(async () => {
      await refresh();
    });
    expect(await screen.findByText('demo is running')).toBeInTheDocument();
  });

  it('clicking the demo link navigates to /agents/<id>', async () => {
    const owned = toSummary(AGENT_OWNED);
    stubApi(authenticatedApi(undefined, { 'GET /api/agents': { status: 200, body: [owned] } }));
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    fireEvent.click(screen.getByRole('link', { name: 'demo' }));
    await vi.waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(`/agents/${owned.id}`),
    );
  });
});

// #94 — the header quota count: a non-admin sees "N of M agents" (owned rows
// from the polling store, limit from GET /api/quotas); an admin is exempt and
// sees no count; `max === 0` (no cap) renders only the count.
describe('Agents header quota count (#94)', () => {
  it('non-admin sees owned/limit from the quotas read', async () => {
    const owned = { ...toSummary(AGENT_OWNED), role: 'owner' as const };
    const shared = { ...toSummary(AGENT_SHARED), role: 'shared' as const };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': { status: 200, body: [owned, shared] },
        'GET /api/quotas': {
          status: 200,
          body: {
            maxAgentsPerUser: 5,
            maxRunningAgentsPerUser: 2,
            ownedAgents: 1,
            runningAgents: 0,
          },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    expect(await screen.findByText('1 of 5 agents')).toBeInTheDocument();
  });

  it('admin sees no count', async () => {
    const owned = { ...toSummary(AGENT_OWNED), role: 'owner' as const };
    stubApi(
      authenticatedApi(ME_ADMIN, {
        'GET /api/agents': { status: 200, body: [owned] },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    expect(screen.queryByText(/\d+ of \d+ agents/)).not.toBeInTheDocument();
    expect(screen.queryByText(/\d+ agents/)).not.toBeInTheDocument();
  });

  it('a cap of 0 (no limit) renders only the count', async () => {
    // The header count derives from the agent list (empty here), not the
    // quotas body's ownedAgents.
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/quotas': {
          status: 200,
          body: {
            maxAgentsPerUser: 0,
            maxRunningAgentsPerUser: 0,
            ownedAgents: 0,
            runningAgents: 0,
          },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    expect(await screen.findByText('0 agents')).toBeInTheDocument();
  });

  it('a failed quotas load hides the label without breaking the page', async () => {
    const handlers = authenticatedApi(undefined, {
      'GET /api/quotas': { status: 500, body: { error: { code: 'internal', message: 'db down' } } },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    expect(await screen.findByText('No agents yet')).toBeInTheDocument();
    expect(screen.queryByText(/^\d+ agents$/)).not.toBeInTheDocument();
  });
});
