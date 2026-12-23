import type { NetworkRequest, NetworkRequestsResponse } from '@agents-jukebox/shared';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithUi, TEST_SESSION } from '../test/renderApp';
import { NetworkRequests } from './NetworkRequests';

function request(overrides: Partial<NetworkRequest> = {}): NetworkRequest {
  return {
    chunkId: 'c1',
    ruleName: 'allow pypi',
    endpoints: [{ host: 'pypi.org', port: 443 }],
    binary: 'python',
    origin: 'denial',
    stage: 'draft',
    rationale: 'install a package',
    securityNotes: '',
    validationResult: '',
    applicationError: '',
    hitCount: 2,
    firstSeen: null,
    lastSeen: null,
    blockedByPolicy: false,
    blockedHosts: [],
    unsupportedHosts: [],
    unapprovableFields: [],
    ...overrides,
  };
}

function listResponse(requests: NetworkRequest[]): NetworkRequestsResponse {
  return {
    requests,
    pendingCount: requests.length,
    sandboxPresent: true,
    applyNote: 'live',
  };
}

type Reply = { status: number; body?: unknown };

function stubApi(handlers: Record<string, Reply>) {
  const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const key = `${init?.method ?? 'GET'} ${url.pathname}`;
    const reply = handlers[key] ?? {
      status: 404,
      body: { error: { code: 'network_request_not_found', message: 'gone' } },
    };
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      headers: new Headers(),
      json: async () => reply.body,
    };
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

function decisionResponse(decided: NetworkRequest): unknown {
  return {
    ...listResponse([]),
    decision: 'approved',
    policyVersion: 'v2',
    policyHash: 'h2',
    decided: {
      chunkId: decided.chunkId,
      ruleName: decided.ruleName,
      blockedByPolicy: decided.blockedByPolicy,
      blockedHosts: decided.blockedHosts,
      origin: decided.origin,
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('NetworkRequests', () => {
  it('renders a row and approves through the hook path', async () => {
    const decided = request();
    const mock = stubApi({
      'GET /api/agents/a1/network-requests': { status: 200, body: listResponse([decided]) },
      'POST /api/agents/a1/network-requests/c1/approve': {
        status: 200,
        body: {
          ...(decisionResponse(decided) as Record<string, unknown>),
          decided: {
            chunkId: decided.chunkId,
            ruleName: decided.ruleName,
            blockedByPolicy: true,
            blockedHosts: ['pypi.org'],
            origin: decided.origin,
          },
        },
      },
    });
    renderWithUi(<NetworkRequests agentId="a1" />);
    expect(await screen.findByText('allow pypi')).toBeInTheDocument();
    expect(screen.getByText(/pypi.org:443/)).toBeInTheDocument();
    expect(screen.getByText(/2 hits/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(
        mock.mock.calls.some(
          ([url, init]) =>
            String(url) === '/api/agents/a1/network-requests/c1/approve' &&
            (init as RequestInit | undefined)?.method === 'POST',
        ),
      ).toBe(true);
    });
    expect(await screen.findByText(/The rule is live now/)).toBeInTheDocument();
    expect(screen.getByText(/still blocks pypi.org/)).toBeInTheDocument();
  });

  it('disables Approve for a non-admin on a policy-blocked host, with the reason', async () => {
    stubApi({
      'GET /api/agents/a1/network-requests': {
        status: 200,
        body: listResponse([request({ blockedByPolicy: true, blockedHosts: ['pypi.org'] })]),
      },
    });
    renderWithUi(<NetworkRequests agentId="a1" />, {
      session: {
        ...TEST_SESSION,
        user: { ...TEST_SESSION.user, roles: [] },
      },
    });
    expect(
      await screen.findByText(/blocked by the administrator's network policy/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled();
  });

  it('lets an administrator approve a policy-blocked host', async () => {
    stubApi({
      'GET /api/agents/a1/network-requests': {
        status: 200,
        body: listResponse([request({ blockedByPolicy: true, blockedHosts: ['pypi.org'] })]),
      },
    });
    renderWithUi(<NetworkRequests agentId="a1" />);
    await screen.findByText(/blocked by the administrator's network policy/);
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
  });

  it('disables Approve for a host the console cannot compose', async () => {
    stubApi({
      'GET /api/agents/a1/network-requests': {
        status: 200,
        body: listResponse([request({ endpoints: [], unsupportedHosts: ['10.0.0.5'] })]),
      },
    });
    renderWithUi(<NetworkRequests agentId="a1" />);
    expect(await screen.findByText(/cannot put this host in a network policy/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  });

  it('maps a load failure', async () => {
    stubApi({
      'GET /api/agents/a1/network-requests': {
        status: 502,
        body: { error: { code: 'agent_runtime_failed', message: 'gateway unavailable' } },
      },
    });
    renderWithUi(<NetworkRequests agentId="a1" />);
    expect(await screen.findByText('gateway unavailable')).toBeInTheDocument();
  });
});
