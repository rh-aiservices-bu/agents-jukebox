// #369 — the offering setup page: the missing list, the shared credential
// form (connection id as its read-only name), the start action and the
// stopped "Finish later" path. The value never echoes (invariant 3).

import { stubApi } from '@agents-jukebox/client-logic/testing';
import type { AgentDetail, AgentOfferingRelease } from '@agents-jukebox/shared';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { anonymousApi, authenticatedApi, ME_USER, makeAgent } from '../test/fixtures';
import { renderWithProviders } from '../test/renderWithProviders';
import { SETUP_PENDING_MAX_POLLS, SETUP_PENDING_POLL_MS } from './AgentSetup';

const AGENT_ID = '22222222-2222-4222-8222-222222222222';
const SENTINEL = 'sentinel-credential-value';

const CONNECTIONS = [
  {
    id: 'gitlab',
    kind: 'tool',
    source: 'user',
    required: true,
    description: 'The GitLab token the agent uses to read repositories.',
  },
  {
    id: 'model',
    kind: 'model',
    source: 'organization',
    bindingRef: 'model-binding',
    required: true,
    description: 'Model access.',
  },
] as const;

// The page reads only the release's identity and connection declarations;
// the full release shape is the backend's fixture, not this test's subject.
const OFFERING = {
  id: 'paul',
  version: '1.3.1',
  connections: CONNECTIONS,
} as unknown as AgentOfferingRelease;

function agentDetail(over: Partial<AgentDetail> = {}) {
  return makeAgent({
    id: AGENT_ID,
    name: 'lisa-paul',
    status: 'off',
    offering: OFFERING,
    ...over,
  });
}

function setupHandlers(over: {
  agent?: ReturnType<typeof agentDetail>;
  setup?: Record<string, unknown>;
  extra?: Record<string, { status: number; body?: unknown }>;
}) {
  return authenticatedApi(ME_USER, {
    [`GET /api/agents/${AGENT_ID}`]: { status: 200, body: over.agent ?? agentDetail() },
    [`GET /api/agents/${AGENT_ID}/setup`]: {
      status: 200,
      body: over.setup ?? {
        ready: false,
        missing: [
          { kind: 'connection', name: 'gitlab' },
          { kind: 'shared-provider', name: 'model-binding', bindingRef: 'model-binding' },
        ],
      },
    },
    ...over.extra,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe('AgentSetup', () => {
  it('lists each missing connection with its kind and its add action, and keeps start disabled', async () => {
    stubApi(setupHandlers({}));
    renderWithProviders(<App />, { route: `/agents/${AGENT_ID}/setup` });
    expect(await screen.findByText('gitlab', { selector: 'strong' })).toBeInTheDocument();
    expect(screen.getByText('Tool connection')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add credential' })).toBeInTheDocument();
    // The unresolved organization binding is a copy-only state on its own
    // row — the user cannot add it.
    expect(screen.getByText(/no shared provider is registered/i)).toBeInTheDocument();
    expect(screen.getByTestId('setup-start')).toBeDisabled();
  });

  it('lists an attached required organization connection as read-only Ready beside a missing tool', async () => {
    stubApi(
      setupHandlers({
        setup: { ready: false, missing: [{ kind: 'connection', name: 'gitlab' }] },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_ID}/setup` });
    const model = await screen.findByTestId('setup-connection-model');
    // The satisfied organization connection is visible and read-only: a
    // Ready label, no credential form for it.
    expect(within(model).getByText('Ready')).toBeInTheDocument();
    expect(within(model).getByText(/organization/i)).toBeInTheDocument();
    expect(within(model).queryByRole('button', { name: 'Add credential' })).toBeNull();

    const tool = screen.getByTestId('setup-connection-gitlab');
    expect(within(tool).queryByText('Ready')).toBeNull();
    const add = within(tool).getByRole('button', { name: 'Add credential' });
    fireEvent.click(add);
    // The tool's credential form opens with its connection id prefilled.
    expect(screen.getByLabelText('Name', { exact: false })).toHaveValue('gitlab');
  });

  it('shows a ceiling-refused opening with an action to the network requests surface (#456)', async () => {
    stubApi(
      setupHandlers({
        setup: {
          ready: true,
          missing: [{ kind: 'network-opening', name: 'api.example.com', host: 'api.example.com' }],
        },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_ID}/setup` });
    // The host is named and the gateway mechanism is explained, not a silent
    // "not allowed".
    expect(await screen.findByText(/api\.example\.com/)).toBeInTheDocument();
    expect(screen.getByText(/network request you can approve/i)).toBeInTheDocument();
    // The opening never blocks the start.
    expect(screen.getByTestId('setup-start')).toBeEnabled();
    fireEvent.click(screen.getByTestId('setup-open-network-requests'));
    expect(screen.getByTestId('location')).toHaveTextContent(
      `/agents/${AGENT_ID}?tab=configuration`,
    );
  });

  it('lists every required connection as Ready when the setup is complete', async () => {
    stubApi(setupHandlers({ setup: { ready: true, missing: [] } }));
    renderWithProviders(<App />, { route: `/agents/${AGENT_ID}/setup` });
    const model = await screen.findByTestId('setup-connection-model');
    const tool = screen.getByTestId('setup-connection-gitlab');
    expect(within(model).getByText('Ready')).toBeInTheDocument();
    expect(within(tool).getByText('Ready')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add credential' })).toBeNull();
    expect(screen.getByText('The agent is ready to start.')).toBeInTheDocument();
  });

  it('offers no network action for a plain agent with nothing missing (#456)', async () => {
    stubApi(setupHandlers({ setup: { ready: true, missing: [] } }));
    renderWithProviders(<App />, { route: `/agents/${AGENT_ID}/setup` });
    expect(await screen.findByText('The agent is ready to start.')).toBeInTheDocument();
    expect(screen.queryByTestId('setup-open-network-requests')).toBeNull();
  });

  it('adds a credential through the existing route with the connection id as its read-only name', async () => {
    const base = stubApi(
      setupHandlers({
        extra: {
          [`POST /api/agents/${AGENT_ID}/credentials`]: {
            status: 201,
            body: {
              id: 'cred-1',
              name: 'gitlab',
              envVar: 'GITLAB_TOKEN',
              hosts: ['gitlab.com'],
              createdAt: '2026-12-06T00:00:00.000Z',
            },
          },
        },
      }),
    );
    // The POST answers after the modal's focus trap has activated, so the
    // unmount cannot race the trap's own timer (the production answer is a
    // network round trip, not a resolved stub).
    const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        // The frontend tsconfig lib predates `Promise.withResolvers`.
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return base(input, init);
    });
    vi.stubGlobal('fetch', mock);
    renderWithProviders(<App />, { route: `/agents/${AGENT_ID}/setup` });
    fireEvent.click(await screen.findByRole('button', { name: 'Add credential' }));
    const name = screen.getByLabelText('Name', { exact: false });
    expect(name).toHaveValue('gitlab');
    expect(name).toHaveAttribute('readonly');
    fireEvent.change(screen.getByLabelText('Environment variable', { exact: false }), {
      target: { value: 'GITLAB_TOKEN' },
    });
    fireEvent.change(screen.getByLabelText('Add an authorized host'), {
      target: { value: 'gitlab.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add host' }));
    fireEvent.change(screen.getByLabelText('Value', { exact: false }), {
      target: { value: SENTINEL },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await vi.waitFor(() => {
      const posts = mock.mock.calls.filter(([, init]) => init?.method === 'POST');
      expect(posts).toHaveLength(1);
      expect(JSON.parse(String(posts[0]?.[1]?.body))).toEqual({
        name: 'gitlab',
        envVar: 'GITLAB_TOKEN',
        hosts: ['gitlab.com'],
        value: SENTINEL,
        // #455 — the setup page links the credential to the connection id.
        connectionId: 'gitlab',
      });
    });
    // The value never stays in the DOM (the modal unmounts after the save).
    await vi.waitFor(() => expect(screen.queryByLabelText('Value', { exact: false })).toBeNull());
    expect(document.body.innerHTML).not.toContain(SENTINEL);
  });

  it('starts the agent and opens the chat when the setup is ready', async () => {
    stubApi(
      setupHandlers({
        setup: { ready: true, missing: [] },
        extra: {
          [`POST /api/agents/${AGENT_ID}/start`]: { status: 202, body: agentDetail() },
        },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_ID}/setup` });
    const start = await screen.findByTestId('setup-start');
    expect(start).toBeEnabled();
    fireEvent.click(start);
    await vi.waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(`/agents/${AGENT_ID}`),
    );
  });

  it('a cap-refused start shows the server copy and does not navigate', async () => {
    stubApi(
      setupHandlers({
        setup: { ready: true, missing: [] },
        extra: {
          [`POST /api/agents/${AGENT_ID}/start`]: {
            status: 409,
            body: {
              error: {
                code: 'running_limit_reached',
                message: 'The owner already has the maximum number of running agents.',
              },
            },
          },
        },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_ID}/setup` });
    fireEvent.click(await screen.findByTestId('setup-start'));
    expect(
      await screen.findByText('The owner already has the maximum number of running agents.'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(`/agents/${AGENT_ID}/setup`);
  });

  it('Finish later starts nothing and returns to the agent page', async () => {
    const mock = stubApi(setupHandlers({}));
    renderWithProviders(<App />, { route: `/agents/${AGENT_ID}/setup` });
    fireEvent.click(await screen.findByTestId('setup-finish-later'));
    await vi.waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(`/agents/${AGENT_ID}`),
    );
    const starts = mock.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(starts).toHaveLength(0);
  });

  it('polls a pending skill installation away and then enables the start', async () => {
    vi.useFakeTimers();
    try {
      const handlers = setupHandlers({
        setup: {
          ready: false,
          missing: [{ kind: 'start', name: 'skills', code: 'skill_install_pending' }],
        },
      });
      stubApi(handlers);
      renderWithProviders(<App />, { route: `/agents/${AGENT_ID}/setup` });
      // Flush the initial fetches (promise microtasks under the fake clock).
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByText(/skills are still being installed/i)).toBeInTheDocument();
      expect(screen.queryByText('The agent is ready to start.')).toBeNull();

      // The channel confirmed the skills: the next poll sees the ready status.
      handlers[`GET /api/agents/${AGENT_ID}/setup`] = {
        status: 200,
        body: { ready: true, missing: [] },
      };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SETUP_PENDING_POLL_MS);
      });
      expect(screen.getByText('The agent is ready to start.')).toBeInTheDocument();
      expect(screen.getByTestId('setup-start')).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops polling after the bound while the skills stay pending', async () => {
    vi.useFakeTimers();
    try {
      const mock = stubApi(
        setupHandlers({
          setup: {
            ready: false,
            missing: [{ kind: 'start', name: 'skills', code: 'skill_install_pending' }],
          },
        }),
      );
      renderWithProviders(<App />, { route: `/agents/${AGENT_ID}/setup` });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const setupCalls = () =>
        mock.mock.calls.filter(([input]) => String(input).endsWith(`/agents/${AGENT_ID}/setup`))
          .length;
      // One initial fetch; the page stays pending for every poll.
      expect(setupCalls()).toBe(1);
      for (let tick = 0; tick < SETUP_PENDING_MAX_POLLS + 5; tick += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(SETUP_PENDING_POLL_MS);
        });
      }
      // The initial fetch plus the bounded 40 polls, then nothing more.
      expect(setupCalls()).toBe(1 + SETUP_PENDING_MAX_POLLS);
      for (let tick = 0; tick < 5; tick += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(SETUP_PENDING_POLL_MS);
        });
      }
      expect(setupCalls()).toBe(1 + SETUP_PENDING_MAX_POLLS);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a recoverable start failure keeps its message visible and allows the retry', async () => {
    stubApi(
      setupHandlers({
        setup: {
          ready: false,
          missing: [{ kind: 'start', name: 'start', code: 'agent_runtime_failed' }],
        },
        extra: {
          [`POST /api/agents/${AGENT_ID}/start`]: { status: 202, body: agentDetail() },
        },
      }),
    );
    renderWithProviders(<App />, { route: `/agents/${AGENT_ID}/setup` });
    expect(
      await screen.findByText(/The last start failed \(agent_runtime_failed\)/),
    ).toBeInTheDocument();
    const start = screen.getByTestId('setup-start');
    expect(start).toBeEnabled();
    fireEvent.click(start);
    await vi.waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(`/agents/${AGENT_ID}`),
    );
  });

  it('an unauthenticated visit goes through login', async () => {
    stubApi(anonymousApi());
    renderWithProviders(<App />, { route: `/agents/${AGENT_ID}/setup` });
    expect(
      await screen.findByRole('heading', { name: 'Log in to agents-jukebox' }),
    ).toBeInTheDocument();
  });
});
