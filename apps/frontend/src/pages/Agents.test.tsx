import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { POLL_INTERVAL_MS } from '@agents-jukebox/client-logic/agentStore';
import { stubApi } from '@agents-jukebox/client-logic/testing';
import {
  AGENT_ADMIN_VIEW,
  AGENT_OWNED,
  AGENT_SHARED,
  authenticatedApi,
  ME_ADMIN,
  makeOfferingAgent,
  makePresence,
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// #380 — the home card's Delete lives in the actions menu (the dense card
// keeps its visible Delete button).
function deleteFromMenu(name: string) {
  fireEvent.click(screen.getByRole('button', { name: `Actions for ${name}` }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
}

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
    // #225: the empty state explains why an agent the user could see before
    // is no longer listed (unshared or deleted).
    expect(screen.getByText(/removed from this list/)).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Create agent' });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toBeEnabled();
  });

  it('the Create from file action opens the from-offering modal (#370)', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />, { route: '/agents' });
    expect(await screen.findByText('No agents yet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create from file' }));
    expect(
      await screen.findByRole('dialog', { name: 'Create agent from an offering file' }),
    ).toBeInTheDocument();
    expect(document.getElementById('create-from-offering-file')).not.toBeNull();
  });

  it('home, mixed roles: groups, provenance, owner text, menu gating and Open', async () => {
    const owned = { ...toSummary(AGENT_OWNED), status: 'off' as const };
    const shared = {
      ...toSummary(AGENT_SHARED),
      status: 'running' as const,
      ownerName: 'dana',
    };
    const other = {
      ...toSummary(AGENT_ADMIN_VIEW),
      name: 'ops-agent',
      role: 'owner' as const,
      status: 'error' as const,
    };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [owned, shared, other], total: 3, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    // #380 — a non-admin sees Mine and Shared with me only.
    expect(screen.getByRole('heading', { name: 'Mine' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Shared with me' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: "Other users' agents" })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'demo' })).toHaveAttribute(
      'href',
      `/agents/${owned.id}`,
    );
    expect(screen.getByText('Owner: you')).toBeInTheDocument();
    // #135 — the shared card shows the owner's username, not the sub.
    expect(screen.getByText('Owner: dana')).toBeInTheDocument();
    expect(screen.queryByText(`Owner: ${shared.ownerSub}`)).not.toBeInTheDocument();
    expect(screen.getByText(`Owner: ${other.ownerSub}`)).toBeInTheDocument();
    expect(screen.getByText('Shared with you')).toBeInTheDocument();

    // Menu role gating: the shared card has Configure only.
    fireEvent.click(screen.getByRole('button', { name: `Actions for ${shared.name}` }));
    expect(screen.getByRole('menuitem', { name: 'Configure' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Share' })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: `Actions for ${shared.name}` }));

    // Start/Stop enablement follows each card's live status (demo=off,
    // team-bot=running).
    fireEvent.click(screen.getByRole('button', { name: 'Actions for demo' }));
    expect(screen.getByRole('menuitem', { name: 'Start' })).not.toHaveAttribute('aria-disabled');
    expect(screen.getByRole('menuitem', { name: 'Stop' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('menuitem', { name: 'Share' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Actions for demo' }));

    fireEvent.click(screen.getByRole('button', { name: `Actions for ${shared.name}` }));
    expect(screen.getByRole('menuitem', { name: 'Start' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('menuitem', { name: 'Stop' })).not.toHaveAttribute('aria-disabled');
    fireEvent.click(screen.getByRole('button', { name: `Actions for ${shared.name}` }));

    // Open leads to the agent page (no web primary in these fixtures).
    expect(screen.getByRole('link', { name: `Open ${shared.name}` })).toHaveAttribute(
      'href',
      `/agents/${shared.id}`,
    );
    expect(screen.getByRole('link', { name: 'Open demo' })).toHaveAttribute(
      'href',
      `/agents/${owned.id}`,
    );
  });

  // #183 — the truncation notice: rendered iff the envelope says truncated.
  it('a truncated response renders the truncation notice', async () => {
    const owned = toSummary(AGENT_OWNED);
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [owned], total: 3, truncated: true },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    expect(await screen.findByText('Agent list truncated')).toBeInTheDocument();
  });

  it('a non-truncated response renders no truncation notice', async () => {
    const owned = toSummary(AGENT_OWNED);
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [owned], total: 1, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    expect(screen.queryByText('Agent list truncated')).not.toBeInTheDocument();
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
        'GET /api/agents': {
          status: 200,
          body: { agents: [withBadge, zero], total: 2, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    // The Badge renders a plain span (PF role none): find by accessible name.
    expect(screen.getByLabelText('2 pending network requests')).toBeInTheDocument();
    expect(screen.queryByLabelText('0 pending network requests')).not.toBeInTheDocument();
  });

  // #204 r1 — the harness chip on every card (restored after the #204
  // diff dropped it): the card's agent.harness renders as an outline
  // label beside the pod-phase and presence chips.
  it('renders the harness chip on cards', async () => {
    const owned = { ...toSummary(AGENT_OWNED), status: 'off' as const };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': { status: 200, body: { agents: [owned], total: 1, truncated: false } },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    const card = screen.getByText('demo').closest('.pf-v6-c-card') as HTMLElement;
    expect(within(card).getByText('ompbox')).toBeInTheDocument();
  });

  it('error: shows Could not load agents, Retry re-fetches', async () => {
    const handlers = authenticatedApi(undefined, {
      'GET /api/agents': { status: 500, body: { error: { code: 'internal', message: 'db down' } } },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    expect(await screen.findByText('Could not load agents')).toBeInTheDocument();
    expect(screen.getByText('db down')).toBeInTheDocument();
    handlers['GET /api/agents'] = {
      status: 200,
      body: { agents: [toSummary(AGENT_OWNED)], total: 1, truncated: false },
    };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('demo')).toBeInTheDocument();
  });

  it('refresh error keeps the cards and shows a warning alert', async () => {
    const handlers = authenticatedApi(undefined, {
      'GET /api/agents': {
        status: 200,
        body: { agents: [toSummary(AGENT_OWNED)], total: 1, truncated: false },
      },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    handlers['GET /api/agents'] = {
      status: 500,
      body: { error: { code: 'internal', message: 'flaky' } },
    };
    const { refresh } = await import('@agents-jukebox/client-logic/agentStore');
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
      within(await screen.findByRole('listbox', { name: 'Harnesses' })).getByText('ompbox'),
    );
    handlers['POST /api/agents'] = { status: 201, body: created };
    handlers['GET /api/agents'] = {
      status: 200,
      body: { agents: [created], total: 1, truncated: false },
    };
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('demo created')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Create agent' })).not.toBeInTheDocument();
  });

  it('delete flow: switch on, confirm sends ?deleteData=true and toasts', async () => {
    const owned = toSummary(AGENT_OWNED);
    const handlers = authenticatedApi(undefined, {
      'GET /api/agents': { status: 200, body: { agents: [owned], total: 1, truncated: false } },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    deleteFromMenu('demo');
    fireEvent.click(screen.getByLabelText("Also delete the agent's data"));
    handlers[`DELETE /api/agents/${owned.id}?deleteData=true`] = { status: 204 };
    handlers['GET /api/agents'] = { status: 200, body: { agents: [], total: 0, truncated: false } };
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
      'GET /api/agents': {
        status: 200,
        body: { agents: [owned, shared], total: 2, truncated: false },
      },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    deleteFromMenu('demo');
    handlers[`DELETE /api/agents/${owned.id}?deleteData=false`] = { status: 204 };
    handlers['GET /api/agents'] = {
      status: 200,
      body: { agents: [shared], total: 1, truncated: false },
    };
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await screen.findByText('demo deleted');
    expect(screen.queryByText('demo')).not.toBeInTheDocument();
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Create agent' })),
    );
  });

  // #137 — the header Create button unmounts with the list, so the empty
  // state's Create button is the only survivor to take focus.
  it('delete flow: deleting the last agent focuses the empty-state Create agent button (#137)', async () => {
    const owned = toSummary(AGENT_OWNED);
    const handlers = authenticatedApi(undefined, {
      'GET /api/agents': { status: 200, body: { agents: [owned], total: 1, truncated: false } },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    deleteFromMenu('demo');
    handlers[`DELETE /api/agents/${owned.id}?deleteData=false`] = { status: 204 };
    handlers['GET /api/agents'] = { status: 200, body: { agents: [], total: 0, truncated: false } };
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await screen.findByText('No agents yet');
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Create agent' })),
    );
  });

  it('transition toast: a status change on refresh shows the running toast', async () => {
    const owned = toSummary(AGENT_OWNED);
    const handlers = authenticatedApi(undefined, {
      'GET /api/agents': { status: 200, body: { agents: [owned], total: 1, truncated: false } },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    handlers['GET /api/agents'] = {
      status: 200,
      body: { agents: [{ ...owned, status: 'running' }], total: 1, truncated: false },
    };
    const { refresh } = await import('@agents-jukebox/client-logic/agentStore');
    await act(async () => {
      await refresh();
    });
    expect(await screen.findByText('demo is running')).toBeInTheDocument();
  });

  // #203 — card vocabulary: every presence state renders its label beside
  // the pod-phase label; absent/null render the neutral "—".
  it('presence labels on cards: blocked shows Needs you, absent presence shows the pod status', async () => {
    const blocked = { ...toSummary(AGENT_OWNED), presence: makePresence() };
    const none = { ...toSummary(AGENT_SHARED), presence: null };
    const working = {
      ...toSummary(AGENT_ADMIN_VIEW),
      name: 'worker',
      role: 'owner' as const,
      presence: makePresence({ state: 'working', kind: undefined, msg: undefined }),
    };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [blocked, none, working], total: 3, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    expect(screen.getByText('Needs you')).toBeInTheDocument();
    expect(screen.getByText('Working')).toBeInTheDocument();
    expect(screen.getByText('Off')).toBeInTheDocument();
  });
  // #204 — the state age rides beside the presence chip: a working card
  // with a 4-minute-old stamp renders the muted `· 4m` span in its own
  // card; a null-presence card renders no age (nothing to stamp).
  it('activity stamps: working + 4min renders the age; null presence renders none', async () => {
    const working = {
      ...toSummary(AGENT_OWNED),
      name: 'age-worker',
      presence: makePresence({
        state: 'working',
        kind: undefined,
        msg: undefined,
        lastActivityAt: new Date(Date.now() - 4 * 60_000).toISOString(),
      }),
    };
    const none = { ...toSummary(AGENT_SHARED), name: 'age-none', presence: null };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [working, none], total: 2, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('age-worker');
    const workingCard = screen.getByText('age-worker').closest('.pf-v6-c-card') as HTMLElement;
    expect(within(workingCard).getByText('Working')).toBeInTheDocument();
    expect(within(workingCard).getByText('Last activity 4m ago')).toBeInTheDocument();
    const noneCard = screen.getByText('age-none').closest('.pf-v6-c-card') as HTMLElement;
    expect(within(noneCard).queryByText('4m')).toBeNull();
    expect(within(noneCard).getByText('Off')).toBeInTheDocument();
  });

  // #204 — the pulse is a long-turn-only signal: two working cards, the
  // 10-minute-old turn carries PF's `m-thinking` modifier on its label,
  // the fresh one does not.
  it('activity pulse: only a long working turn carries the thinking class', async () => {
    const long = {
      ...toSummary(AGENT_OWNED),
      name: 'pulse-long',
      presence: makePresence({
        state: 'working',
        kind: undefined,
        msg: undefined,
        lastActivityAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      }),
    };
    const fresh = {
      ...toSummary(AGENT_SHARED),
      name: 'pulse-fresh',
      presence: makePresence({
        state: 'working',
        kind: undefined,
        msg: undefined,
        lastActivityAt: new Date(Date.now() - 30_000).toISOString(),
      }),
    };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [long, fresh], total: 2, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('pulse-long');
    const longLabel = within(screen.getByText('pulse-long').closest('.pf-v6-c-card') as HTMLElement)
      .getByText('Working')
      .closest('.pf-v6-c-label') as HTMLElement;
    expect(longLabel).toHaveClass('pf-v6-m-thinking');
    const freshLabel = within(
      screen.getByText('pulse-fresh').closest('.pf-v6-c-card') as HTMLElement,
    )
      .getByText('Working')
      .closest('.pf-v6-c-label') as HTMLElement;
    expect(freshLabel).not.toHaveClass('pf-v6-m-thinking');
  });

  // #203 — done-unseen at the card level: a `done` report newer than this
  // principal's last view carries the "Done, unseen" marker; a seen Done
  // (or a blocked chip, whatever the view state) does not. localStorage
  // is empty here, so any done is unseen.
  it('card done-unseen vs done-seen: the unseen marker rides the last-viewed map', async () => {
    const doneUnseen = {
      ...toSummary(AGENT_OWNED),
      name: 'fresh-done',
      presence: makePresence({ state: 'done', kind: undefined, msg: undefined }),
    };
    const doneSeen = {
      ...toSummary(AGENT_SHARED),
      name: 'stale-done',
      presence: makePresence({ state: 'done', kind: undefined, msg: undefined }),
    };
    const key = 'agents-jukebox-presence-viewed-user-1';
    // The viewer (ME_USER, user-1) has seen stale-done before its report:
    // pre-seed the principal's map with a view AFTER the report's stamp.
    localStorage.setItem(
      key,
      JSON.stringify({ [doneSeen.id]: Date.parse('2026-11-10T00:00:00.000Z') }),
    );
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [doneUnseen, doneSeen], total: 2, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('fresh-done');
    expect(screen.getByLabelText('Done, unseen')).toBeInTheDocument();
    // The seen card's chip is content-named (no aria-label) but its text
    // node is a plain 'Done'; scope the query to that card's DOM.
    const seenCardText = screen.getByText('stale-done').closest('.pf-v6-c-card') as HTMLElement;
    const seenLabel = within(seenCardText)
      .getByText('Done')
      .closest('.pf-v6-c-label') as HTMLElement;
    expect(seenLabel).not.toHaveAttribute('aria-label');
    expect(seenLabel).not.toHaveAttribute('title');
    expect(within(seenCardText).queryByText('•')).toBeNull();
    // Exactly one marker across the whole list.
    expect(screen.getAllByText('•').length).toBe(1);
    localStorage.removeItem(key);
  });

  it('presence toast: entering blocked fires the "waiting for you" warning', async () => {
    const owned = toSummary(AGENT_OWNED);
    const handlers = authenticatedApi(undefined, {
      'GET /api/agents': { status: 200, body: { agents: [owned], total: 1, truncated: false } },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    handlers['GET /api/agents'] = {
      status: 200,
      body: { agents: [{ ...owned, presence: makePresence() }], total: 1, truncated: false },
    };
    const { refresh } = await import('@agents-jukebox/client-logic/agentStore');
    await act(async () => {
      await refresh();
    });
    expect(await screen.findByText('demo needs you')).toBeInTheDocument();
    expect(await screen.findByText('waiting for you: Allow /usr/bin/curl?')).toBeInTheDocument();
  });

  // #203 — the rate limit itself (60 s per agent per state, module map) is
  // unit-tested in `agentNotifications.test.tsx` (pure function, explicit
  // `now`); here one end-to-end proof that the limiter sits between the
  // detector and the toast queue: a blocked → idle → blocked flap inside
  // the window still shows the single original toast, not a second.
  it('presence toasts rate-limited: a blocked flap inside 60 s does not add a second toast', async () => {
    const owned = {
      ...toSummary(AGENT_OWNED),
      name: 'flap-bot',
      id: '55555555-5555-4555-8555-555555555555',
    };
    const blocked = { ...owned, presence: makePresence() };
    const handlers = authenticatedApi(undefined, {
      'GET /api/agents': { status: 200, body: { agents: [owned], total: 1, truncated: false } },
    });
    stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('flap-bot');
    handlers['GET /api/agents'] = {
      status: 200,
      body: { agents: [blocked], total: 1, truncated: false },
    };
    const { refresh } = await import('@agents-jukebox/client-logic/agentStore');
    await act(async () => {
      await refresh();
    });
    expect(await screen.findByText('flap-bot needs you')).toBeInTheDocument();
    // Flap: leave blocked and re-enter within the 60 s window.
    handlers['GET /api/agents'] = {
      status: 200,
      body: { agents: [owned], total: 1, truncated: false },
    };
    await act(async () => {
      await refresh();
    });
    handlers['GET /api/agents'] = {
      status: 200,
      body: { agents: [blocked], total: 1, truncated: false },
    };
    await act(async () => {
      await refresh();
    });
    // The limiter drops the second toast synchronously in the same act();
    // waitFor just rides out the async state propagation instead of a
    // real sleep (review L5 — no flake surface).
    await vi.waitFor(() => expect(screen.getAllByText('flap-bot needs you').length).toBe(1));
  });
  it('clicking the demo link navigates to /agents/<id>', async () => {
    const owned = toSummary(AGENT_OWNED);
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [owned], total: 1, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    fireEvent.click(screen.getByRole('link', { name: 'demo' }));
    await vi.waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(`/agents/${owned.id}`),
    );
  });
  it('mounts the owner kept-volumes section outside the list states', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('No agents yet');
    // #143 — the section is not inside a list-state branch: an owner with no
    // agents (the empty state above) is exactly who needs it.
    expect(await screen.findByText('Kept volumes')).toBeInTheDocument();
    expect(await screen.findByText(/Volumes kept before this version/)).toBeInTheDocument();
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
        'GET /api/agents': {
          status: 200,
          body: { agents: [owned, shared], total: 2, truncated: false },
        },
        'GET /api/quotas': {
          status: 200,
          body: {
            maxAgentsPerUser: 5,
            maxRunningAgentsPerUser: 2,
            maxKeptVolumesPerUser: 5,
            ownedAgents: 1,
            runningAgents: 0,
            keptVolumes: 0,
          },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    // #189 — the running half is part of the same count line now.
    expect(await screen.findByText('1 of 5 agents · 0 of 2 running')).toBeInTheDocument();
  });

  it('admin sees no count', async () => {
    const owned = { ...toSummary(AGENT_OWNED), role: 'owner' as const };
    stubApi(
      authenticatedApi(ME_ADMIN, {
        'GET /api/agents': { status: 200, body: { agents: [owned], total: 1, truncated: false } },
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
            maxKeptVolumesPerUser: 5,
            ownedAgents: 0,
            runningAgents: 0,
            keptVolumes: 0,
          },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    expect(await screen.findByText('0 agents · 0 running')).toBeInTheDocument();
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

// #189 — the running cap made visible before a 409: the count line carries
// the running half, the Create entry point is aria-disabled with a cap
// tooltip at the agent limit, and the quota read refreshes on its own timer
// plus after a lifecycle status transition.
describe('Agents running cap (#189)', () => {
  const OWNED_OFF = { ...toSummary(AGENT_OWNED), role: 'owner' as const, status: 'off' as const };
  const OWNED_RUNNING = { ...OWNED_OFF, status: 'running' as const };

  function quotas(over: { maxAgents?: number; maxRunning?: number; running?: number }) {
    return {
      maxAgentsPerUser: over.maxAgents ?? 5,
      maxRunningAgentsPerUser: over.maxRunning ?? 2,
      maxKeptVolumesPerUser: 5,
      ownedAgents: 1,
      runningAgents: over.running ?? 0,
      keptVolumes: 0,
    };
  }

  it('renders the running count from the quotas read', async () => {
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [OWNED_RUNNING], total: 1, truncated: false },
        },
        'GET /api/quotas': { status: 200, body: quotas({ running: 1 }) },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    expect(await screen.findByText('1 of 5 agents · 1 of 2 running')).toBeInTheDocument();
  });

  it('Create is aria-disabled with the cap tooltip at the agent limit', async () => {
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [OWNED_OFF], total: 1, truncated: false },
        },
        'GET /api/quotas': { status: 200, body: quotas({ maxAgents: 1 }) },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    expect(await screen.findByText('1 of 1 agents · 0 of 2 running')).toBeInTheDocument();
    const create = screen.getByRole('button', { name: 'Create agent' });
    expect(create).toHaveAttribute('aria-disabled', 'true');
    fireEvent.mouseEnter(create);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'At your 1-agent limit. Delete an agent to create another.',
    );
  });

  it('Create stays enabled below the agent limit', async () => {
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [OWNED_OFF], total: 1, truncated: false },
        },
        'GET /api/quotas': { status: 200, body: quotas({ maxAgents: 2 }) },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    expect(await screen.findByText('1 of 2 agents · 0 of 2 running')).toBeInTheDocument();
    const create = screen.getByRole('button', { name: 'Create agent' });
    expect(create).not.toHaveAttribute('aria-disabled');
    fireEvent.mouseEnter(create);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('a cap of 0 (no bound) keeps Create enabled and shows the used running count', async () => {
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [OWNED_RUNNING], total: 1, truncated: false },
        },
        'GET /api/quotas': {
          status: 200,
          body: quotas({ maxAgents: 0, maxRunning: 0, running: 1 }),
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    expect(await screen.findByText('1 agents · 1 running')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create agent' })).not.toHaveAttribute(
      'aria-disabled',
    );
  });

  it('refetches the quotas on the 30 s timer and after a status transition', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const handlers = authenticatedApi(undefined, {
      'GET /api/agents': {
        status: 200,
        body: { agents: [OWNED_OFF], total: 1, truncated: false },
      },
      'GET /api/quotas': { status: 200, body: quotas({}) },
    });
    const mock = stubApi(handlers);
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('1 of 5 agents · 0 of 2 running');
    const quotaReads = () => mock.mock.calls.filter(([path]) => path === '/api/quotas').length;
    const initial = quotaReads();
    // The 30 s tick refreshes the counts even when nothing in the list moved.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(quotaReads()).toBe(initial + 1);
    // A lifecycle Start's refresh lands as a status transition: the counts
    // follow on the next poll, not only on the next 30 s tick.
    handlers['GET /api/agents'] = {
      status: 200,
      body: { agents: [OWNED_RUNNING], total: 1, truncated: false },
    };
    handlers['GET /api/quotas'] = { status: 200, body: quotas({ running: 1 }) };
    const beforeTransition = quotaReads();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    });
    expect(quotaReads()).toBe(beforeTransition + 1);
    expect(screen.getByText('1 of 5 agents · 1 of 2 running')).toBeInTheDocument();
  });
});

// #195 — the admin-only owner filter control: hidden for non-admins (the
// backend ignores their param anyway), trimmed exact-sub submit, its own
// filtered empty state, filter-scoped truncation notice, and Clear.
describe('Agents owner filter (#195)', () => {
  it('admin sees the owner filter control; Clear is absent until applied', async () => {
    stubApi(authenticatedApi(ME_ADMIN));
    renderWithProviders(<App />, { route: '/agents' });
    expect(await screen.findByLabelText('Filter by owner sub')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Filter' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument();
  });

  it('non-admin does not see the owner filter control', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('No agents yet');
    expect(screen.queryByLabelText('Filter by owner sub')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Filter' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument();
  });

  it('submitting a trimmed sub requests the filtered URL and renders only its cards', async () => {
    const unfiltered = toSummary(AGENT_OWNED);
    const filtered = toSummary(AGENT_ADMIN_VIEW);
    stubApi(
      authenticatedApi(ME_ADMIN, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [unfiltered], total: 1, truncated: false },
        },
        'GET /api/agents?owner=owner-sub': {
          status: 200,
          body: { agents: [filtered], total: 1, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    fireEvent.change(screen.getByLabelText('Filter by owner sub'), {
      target: { value: ' owner-sub ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    expect(await screen.findByText('ops-agent')).toBeInTheDocument();
    expect(screen.queryByText('demo')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear' })).toBeInTheDocument();
  });

  it('Enter in the input applies the filter too', async () => {
    const unfiltered = toSummary(AGENT_OWNED);
    const filtered = toSummary(AGENT_ADMIN_VIEW);
    stubApi(
      authenticatedApi(ME_ADMIN, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [unfiltered], total: 1, truncated: false },
        },
        'GET /api/agents?owner=owner-sub': {
          status: 200,
          body: { agents: [filtered], total: 1, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    const input = screen.getByLabelText('Filter by owner sub');
    fireEvent.change(input, { target: { value: 'owner-sub' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('ops-agent')).toBeInTheDocument();
    expect(screen.queryByText('demo')).not.toBeInTheDocument();
  });

  it('filtered empty result -> filtered empty state with no Create button', async () => {
    const unfiltered = toSummary(AGENT_OWNED);
    stubApi(
      authenticatedApi(ME_ADMIN, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [unfiltered], total: 1, truncated: false },
        },
        'GET /api/agents?owner=owner-sub': {
          status: 200,
          body: { agents: [], total: 0, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    fireEvent.change(screen.getByLabelText('Filter by owner sub'), {
      target: { value: 'owner-sub' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    expect(
      await screen.findByRole('heading', { name: 'No agents owned by owner-sub' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create agent' })).not.toBeInTheDocument();
  });

  it('a long sub is bounded in the filtered empty state; the full value stays in title', async () => {
    const longSub = 'a'.repeat(80);
    stubApi(
      authenticatedApi(ME_ADMIN, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [toSummary(AGENT_OWNED)], total: 1, truncated: false },
        },
        [`GET /api/agents?owner=${longSub}`]: {
          status: 200,
          body: { agents: [], total: 0, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    fireEvent.change(screen.getByLabelText('Filter by owner sub'), {
      target: { value: longSub },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    const heading = await screen.findByRole('heading', {
      name: `No agents owned by ${'a'.repeat(39)}…`,
    });
    // #195 review r1 — bounded for display, the whole sub on `title`.
    expect(heading.querySelector('[title]')).toHaveAttribute('title', longSub);
    expect(heading.textContent).not.toContain(longSub);
  });

  it('truncated under a filter -> filter-scoped notice with a bounded sub', async () => {
    const longSub = 'a'.repeat(80);
    const unfiltered = toSummary(AGENT_OWNED);
    const filtered = toSummary(AGENT_ADMIN_VIEW);
    stubApi(
      authenticatedApi(ME_ADMIN, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [unfiltered], total: 1, truncated: false },
        },
        [`GET /api/agents?owner=${longSub}`]: {
          status: 200,
          body: { agents: [filtered], total: 5, truncated: true },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    fireEvent.change(screen.getByLabelText('Filter by owner sub'), {
      target: { value: longSub },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    expect(await screen.findByText('Agent list truncated')).toBeInTheDocument();
    // #195 review r1 — the notice bounds the sub for display; full value on `title`.
    expect(screen.getByText(`${'a'.repeat(39)}…`)).toHaveAttribute('title', longSub);
    expect(screen.getByText(/more agents are owned by this user/)).toBeInTheDocument();
  });

  it('Clear requests the unfiltered URL again and restores the list', async () => {
    const unfiltered = toSummary(AGENT_OWNED);
    const filtered = toSummary(AGENT_ADMIN_VIEW);
    stubApi(
      authenticatedApi(ME_ADMIN, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [unfiltered], total: 1, truncated: false },
        },
        'GET /api/agents?owner=owner-sub': {
          status: 200,
          body: { agents: [filtered], total: 1, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    fireEvent.change(screen.getByLabelText('Filter by owner sub'), {
      target: { value: 'owner-sub' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    await screen.findByText('ops-agent');
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(await screen.findByText('demo')).toBeInTheDocument();
    expect(screen.queryByText('ops-agent')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument();
  });
});

// #374 — the card's status label follows the idle-stop projection.
describe('Agents page — sleeping (#374)', () => {
  it('an idle-stopped agent card reads Sleeping, a plain off reads Off', async () => {
    const sleeping = {
      ...toSummary(AGENT_OWNED),
      status: 'off' as const,
      stopReason: 'idle' as const,
    };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [sleeping], total: 1, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    expect(screen.getByText('Sleeping')).toBeInTheDocument();
    expect(screen.queryByText('Off')).not.toBeInTheDocument();
  });
});

// #380 — the Agents home, the admin dense-view option and the Record Store
// header action.
describe('Agents home (#380)', () => {
  it("home shows a manual agent's harness and an offering agent's recorded name and role", async () => {
    const offering = { ...toSummary(makeOfferingAgent()), primaryInterface: 'chat' as const };
    const manual = { ...toSummary(AGENT_OWNED), name: 'plain', harness: 'ompbox' as const };
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [offering, manual], total: 2, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    const paulLink = await screen.findByRole('link', { name: 'Paul' });
    const offeringCard = paulLink.closest('.pf-v6-c-card') as HTMLElement;
    expect(within(offeringCard).getByText('Coding Assistant')).toBeInTheDocument();
    expect(within(offeringCard).getByText(/From/)).toHaveTextContent('From Paul');
    const manualCard = screen.getByText('plain').closest('.pf-v6-c-card') as HTMLElement;
    expect(within(manualCard).getByText(/From/)).toHaveTextContent('From ompbox');
  });

  it('admin defaults to All agents (dense), toggles to Home and Home clears an applied owner filter', async () => {
    const owned = toSummary(AGENT_OWNED);
    const mock = stubApi(
      authenticatedApi(ME_ADMIN, {
        'GET /api/agents': {
          status: 200,
          body: { agents: [owned], total: 1, truncated: false },
        },
        'GET /api/agents?owner=someone': {
          status: 200,
          body: { agents: [owned], total: 1, truncated: false },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('demo');
    // Dense (today's card) by default: visible lifecycle buttons, no groups.
    expect(screen.getByRole('button', { name: 'Start demo' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Mine' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Filter by owner sub'), {
      target: { value: 'someone' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    await vi.waitFor(() =>
      expect(mock).toHaveBeenCalledWith('/api/agents?owner=someone', expect.anything()),
    );

    const unfilteredReads = mock.mock.calls.filter((call) => call[0] === '/api/agents').length;
    fireEvent.click(screen.getByRole('button', { name: 'Home' }));
    expect(await screen.findByRole('heading', { name: 'Mine' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Filter by owner sub')).not.toBeInTheDocument();
    await vi.waitFor(() =>
      expect(mock.mock.calls.filter((call) => call[0] === '/api/agents').length).toBeGreaterThan(
        unfilteredReads,
      ),
    );
    expect(await screen.findByRole('button', { name: 'Actions for demo' })).toBeInTheDocument();
  });

  it('a non-admin sees no view toggle', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('No agents yet');
    expect(screen.queryByRole('button', { name: 'Home' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'All agents' })).not.toBeInTheDocument();
  });

  it('Record Store configured: New agent is an external anchor and manual creation stays', async () => {
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/auth/info': {
          status: 200,
          body: {
            mode: 'oauth',
            oauthLoginUrl: '/api/auth/login',
            recordStoreUrl: 'https://record-store.example.com/store',
          },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('No agents yet');
    const link = screen.getByRole('link', { name: 'New agent' });
    expect(link).toHaveAttribute('href', 'https://record-store.example.com/store');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByRole('button', { name: 'Create manually' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create from file' })).toBeInTheDocument();
    expect(screen.getByText(/Get one from the Record Store/)).toBeInTheDocument();
  });

  it('Record Store unset: no New agent link and the manual Create agent stays', async () => {
    stubApi(authenticatedApi());
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('No agents yet');
    expect(screen.queryByRole('link', { name: 'New agent' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Create agent' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Create from file' })).toBeInTheDocument();
    expect(screen.queryByText(/Get one from the Record Store/)).not.toBeInTheDocument();
  });

  it('a Record Store value that is not an absolute http(s) URL renders no link', async () => {
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/auth/info': {
          status: 200,
          body: {
            mode: 'oauth',
            oauthLoginUrl: '/api/auth/login',
            recordStoreUrl: 'javascript:alert(1)',
          },
        },
      }),
    );
    renderWithProviders(<App />, { route: '/agents' });
    await screen.findByText('No agents yet');
    expect(screen.queryByRole('link', { name: 'New agent' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create agent' })).toBeInTheDocument();
  });
});
