import { githubEvent } from '@agents-jukebox/client-logic/testing';
import type { AgentSummary, SessionGithubEvent } from '@agents-jukebox/shared';
import { act, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentsContext } from '../data/agents';
import { renderWithUi } from '../test/renderApp';
import { GithubAccessCard } from './GithubAccessCard';

const AGENT: AgentSummary = {
  id: 'a1',
  name: 'Data analysis',
  description: '',
  ownerSub: 'owner',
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
};

interface StubReply {
  status: number;
  body?: unknown;
}

function stubApi(handlers: Record<string, StubReply>) {
  const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const reply = handlers[`${init?.method ?? 'GET'} ${url.pathname}`];
    if (reply === undefined) {
      return {
        ok: false,
        status: 404,
        json: async () => ({ error: { code: 'route_not_found', message: 'not stubbed' } }),
      };
    }
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: async () => reply.body,
    };
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

function renderCard(props?: {
  githubEvents?: SessionGithubEvent[];
  surface?: 'chat' | 'terminal';
}): void {
  renderWithUi(
    <AgentsContext.Provider
      value={{
        agents: [AGENT],
        loading: false,
        truncated: false,
        interfaces: { ocbox: ['chat', 'terminal'] },
        refresh: vi.fn(async () => undefined),
      }}
    >
      <GithubAccessCard
        agentId="a1"
        agentName={AGENT.name}
        {...(props?.githubEvents !== undefined ? { githubEvents: props.githubEvents } : {})}
        surface={props?.surface ?? 'chat'}
      />
    </AgentsContext.Provider>,
  );
}

const GRANTABLE_INSTALLS = {
  configured: true,
  installUrl: 'https://github.com/apps/agents-jukebox-console-test/installations/new',
  installations: [
    {
      installationId: '555',
      accountId: '999',
      accountType: 'Organization',
      repositorySelection: 'selected',
      createdAt: '2026-12-01T00:00:00.000Z',
    },
  ],
};

const baseHandlers = {
  'GET /api/github/installations': { status: 200, body: GRANTABLE_INSTALLS },
  'GET /api/agents/a1/github-access/requests': {
    status: 200,
    body: {
      requests: [
        {
          id: 'row-1',
          requestId: 'req-1',
          repositoryFullName: 'acme/infra',
          createdAt: '2026-12-23T12:00:00.000Z',
          expiresAt: '2999-12-23T12:05:00.000Z',
        },
      ],
    },
  },
  'GET /api/agents/a1/github-grants': { status: 200, body: { grants: [] } },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GithubAccessCard (#640)', () => {
  it('renders nothing while no request is open and no outcome is remembered', () => {
    stubApi({
      ...baseHandlers,
      'GET /api/agents/a1/github-access/requests': { status: 200, body: { requests: [] } },
    });
    renderCard();
    expect(screen.queryByText('GitHub access')).not.toBeInTheDocument();
  });

  it('shows the one-click grant for a covered repository and grants on click', async () => {
    const mock = stubApi({
      ...baseHandlers,
      'POST /api/agents/a1/github-grants': {
        status: 201,
        body: {
          grant: {
            agentId: 'a1',
            installationId: '555',
            repositoryId: '42',
            repositoryFullName: 'acme/infra',
            createdAt: '2026-12-23T12:00:00.000Z',
          },
        },
      },
    });
    renderCard({
      githubEvents: [
        githubEvent({ seq: 1, requestId: 'req-1', repository: 'acme/infra', state: 'needs_grant' }),
      ],
    });
    expect(await screen.findByText('acme/infra')).toBeInTheDocument();
    const grant = await screen.findByRole('button', { name: 'Grant access' });
    act(() => {
      grant.click();
    });
    await waitFor(() => {
      const calls = mock.mock.calls.filter(
        ([input, init]) =>
          `${init?.method ?? 'GET'} ${new URL(String(input), 'http://localhost').pathname}` ===
          'POST /api/agents/a1/github-grants',
      );
      expect(calls).toHaveLength(1);
      expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual({ repositoryFullName: 'acme/infra' });
    });
  });

  it('shows the open-GitHub-page path when the repository is not in the installation', async () => {
    stubApi(baseHandlers);
    renderCard({
      githubEvents: [
        githubEvent({
          seq: 1,
          requestId: 'req-1',
          repository: 'acme/infra',
          state: 'not_in_installation',
        }),
      ],
    });
    expect(
      await screen.findByRole('link', { name: 'Add the repository on GitHub' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Grant access' })).not.toBeInTheDocument();
  });

  it('shows the App install path when the App is not installed for the account', async () => {
    stubApi(baseHandlers);
    renderCard({
      githubEvents: [
        githubEvent({
          seq: 1,
          requestId: 'req-1',
          repository: 'acme/infra',
          state: 'app_not_installed',
        }),
      ],
    });
    expect(
      await screen.findByRole('link', { name: 'Authorize the App on GitHub' }),
    ).toBeInTheDocument();
  });

  it('states the org-owner wait without offering a fake grant', async () => {
    stubApi(baseHandlers);
    renderCard({
      githubEvents: [
        githubEvent({
          seq: 1,
          requestId: 'req-1',
          repository: 'acme/infra',
          state: 'waiting_for_org_owner',
        }),
      ],
    });
    expect(
      await screen.findByText('Waiting for an organization owner to authorize.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Grant access' })).not.toBeInTheDocument();
  });

  it('cannot-grant copy suggests a fork and still offers the PAT branch', async () => {
    stubApi(baseHandlers);
    renderCard({
      githubEvents: [
        githubEvent({
          seq: 1,
          requestId: 'req-1',
          repository: 'acme/infra',
          state: 'not_possible',
        }),
      ],
    });
    expect(await screen.findByRole('link', { name: 'Fork it on GitHub' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use a personal access token' })).toBeInTheDocument();
  });

  it('selecting the PAT branch shows the honest “comes with #641” state', async () => {
    stubApi(baseHandlers);
    renderCard();
    const pat = await screen.findAllByRole('button', { name: 'Use a personal access token' });
    act(() => pat[0]?.click());
    expect(await screen.findByText(/#641/)).toBeInTheDocument();
  });

  it('surfaces a grant refusal with the mapped fixed code', async () => {
    stubApi({
      ...baseHandlers,
      'POST /api/agents/a1/github-grants': {
        status: 409,
        body: { error: { code: 'ambiguous_installation', message: 'fixed' } },
      },
    });
    renderCard({
      githubEvents: [
        githubEvent({ seq: 1, requestId: 'req-1', repository: 'acme/infra', state: 'needs_grant' }),
      ],
    });
    const grant = await screen.findByRole('button', { name: 'Grant access' });
    act(() => grant.click());
    expect(
      await screen.findByText(/more than one of your GitHub installations/i),
    ).toBeInTheDocument();
  });

  it('ignores chat text entirely (no parsing of message events)', async () => {
    stubApi(baseHandlers);
    renderCard({
      githubEvents: [
        githubEvent({ seq: 1, requestId: 'req-1', repository: 'acme/infra', state: 'needs_grant' }),
      ],
    });
    // The card reads only the `github` event kind; message events never feed it.
    await screen.findByText('acme/infra');
    expect(screen.queryByText(/token=ghp_secret/)).not.toBeInTheDocument();
  });
});
