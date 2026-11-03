import { strict as assert } from 'node:assert';
import type { NetworkRequest, NetworkRequestsResponse } from '@agents-jukebox/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapNetworkRequestError, NETWORK_REQUEST_BLOCKED_MESSAGE } from '../lib/agentApi';
import { ApiError } from '../lib/api';
import { stubApi } from '../test/api';
import { makeNetworkRequest } from '../test/fixtures';
import { renderWithProviders } from '../test/renderWithProviders';
import { NetworkRequestsList } from './NetworkRequestsList';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';
const LIST_PATH = `/api/agents/${AGENT_ID}/network-requests`;
const APPROVE_PATH = `${LIST_PATH}/allow_github_com_443/approve`;
const REJECT_PATH = `${LIST_PATH}/allow_github_com_443/reject`;

type DecisionBody = NetworkRequestsResponse & {
  decision?: 'approved' | 'rejected';
  policyVersion?: string | null;
  policyHash?: string | null;
};

function pendingResponse(
  requests: NetworkRequest[],
  over: Partial<Omit<DecisionBody, 'requests'>> = {},
): DecisionBody {
  return {
    requests,
    pendingCount: requests.length,
    sandboxPresent: true,
    applyNote: 'live',
    ...over,
  };
}

// The flagged fixture row with the prover text populated (the verbatim
// rendering is a blueprint requirement — never collapsed).
function flaggedRequest(over: Partial<NetworkRequest> = {}): NetworkRequest {
  return makeNetworkRequest({
    securityNotes: 'needs review: credential-shaped endpoint',
    validationResult: 'validation pending',
    applicationError: 'dial tcp: connect refused',
    ...over,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('NetworkRequestsList', () => {
  it('renders host:port labels, the binary, the origin and the prover text verbatim', async () => {
    stubApi({ [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([flaggedRequest()]) } });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    expect(await screen.findByText('github.com:443')).toBeInTheDocument();
    expect(screen.getByText('Denied')).toBeInTheDocument();
    expect(screen.getByText(/binary: \/usr\/bin\/gh/)).toBeInTheDocument();
    // The prover text is always rendered, never collapsed.
    expect(screen.getByText(/Security notes: needs review/)).toBeInTheDocument();
    expect(screen.getByText(/Validation: validation pending/)).toBeInTheDocument();
    expect(screen.getByText(/Application error: dial tcp/)).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Pending network requests' })).toBeInTheDocument();
  });

  it('an advisor-origin row carries the Policy advisor label', async () => {
    stubApi({
      [`GET ${LIST_PATH}`]: {
        status: 200,
        body: pendingResponse([makeNetworkRequest({ origin: 'advisor' })]),
      },
    });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    expect(await screen.findByText('Policy advisor')).toBeInTheDocument();
  });

  it('a blocked row shows the red label naming the blocked hosts', async () => {
    stubApi({ [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([flaggedRequest()]) } });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    await screen.findByText('github.com:443');
    expect(screen.getByText('Blocked by administrator policy: github.com')).toBeInTheDocument();
  });

  it('Approve is disabled for a non-admin with the reachable tooltip on a blocked row', async () => {
    stubApi({ [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([flaggedRequest()]) } });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    await screen.findByText('github.com:443');
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    // The sibling-ref trigger is focusable; keyboard focus shows the reason.
    const trigger = document.querySelector('[tabindex="0"]') as HTMLElement | null;
    expect(trigger).not.toBeNull();
    assert(trigger !== null);
    trigger.focus();
    expect(trigger).toHaveFocus();
    // Popper resolves `triggerRef.current` in an effect and attaches its
    // trigger listeners one render later, so the first focus dispatch can
    // land before the listener exists. Re-dispatch inside `waitFor` (real
    // timers, no fixed sleep) until the tooltip is open.
    const tooltip = await waitFor(() => {
      fireEvent.focus(trigger);
      return screen.getByRole('tooltip');
    });
    expect(tooltip).toHaveTextContent(
      'Only an administrator can approve a host blocked by the network policy.',
    );
  });

  it('Approve is enabled for an admin even on a blocked row', async () => {
    stubApi({ [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([flaggedRequest()]) } });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={true} />);
    await screen.findByText('github.com:443');
    expect(screen.getByRole('button', { name: 'Approve' })).not.toBeDisabled();
  });

  it('Approve POSTs immediately and adopts the computed decision response', async () => {
    const handlers: Record<string, { status: number; body: unknown }> = {
      [`GET ${LIST_PATH}`]: {
        status: 200,
        body: pendingResponse([makeNetworkRequest({ blockedByPolicy: false, blockedHosts: [] })]),
      },
      [`POST ${APPROVE_PATH}`]: {
        status: 200,
        body: {
          ...pendingResponse([], {
            decision: 'approved',
            policyVersion: '3',
            policyHash: 'abc123',
          }),
        },
      },
    };
    const mock = stubApi(handlers);
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    // The POST carries an empty body (the term/ticket precedent).
    await vi.waitFor(() => {
      const post = mock.mock.calls.find(
        ([, init]) => init?.method === 'POST' && String(init?.body ?? '') === '{}',
      );
      expect(post).toBeDefined();
    });
    // The decision response empties the list.
    expect(
      await screen.findByText('Requests appear here when a connection is denied.'),
    ).toBeInTheDocument();
  });

  it('a 403 ceiling refusal maps to the blocked message (mapNetworkRequestError)', async () => {
    // The UI disables Approve for a non-admin on a blocked row, so the 403 is
    // reached only through a racing decision; the mapper carries the copy.
    expect(
      mapNetworkRequestError(
        new ApiError(
          403,
          'network_request_blocked_by_policy',
          'this host is blocked by the administrator\u2019s network policy',
        ),
      ),
    ).toBe(NETWORK_REQUEST_BLOCKED_MESSAGE);
  });

  it('a 409 stale answer shows the reload copy and refetches', async () => {
    const handlers: Record<string, { status: number; body: unknown }> = {
      [`GET ${LIST_PATH}`]: {
        status: 200,
        body: pendingResponse([makeNetworkRequest({ blockedByPolicy: false, blockedHosts: [] })]),
      },
      [`POST ${APPROVE_PATH}`]: {
        status: 409,
        body: {
          error: {
            code: 'network_request_stale',
            message: 'the request changed since it was loaded; reload and review again',
          },
        },
      },
    };
    const mock = stubApi(handlers);
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(/Reload the list and review again/)).toBeInTheDocument();
    await vi.waitFor(() => {
      const gets = mock.mock.calls.filter(([input]) => String(input) === LIST_PATH);
      expect(gets.length).toBeGreaterThanOrEqual(2);
    });
  });

  it('Reject opens the bounded-reason modal and POSTs the trimmed reason', async () => {
    const handlers: Record<string, { status: number; body: unknown }> = {
      [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([flaggedRequest()]) },
      [`POST ${REJECT_PATH}`]: {
        status: 200,
        body: {
          ...pendingResponse([], { decision: 'rejected', policyVersion: null, policyHash: null }),
        },
      },
    };
    const mock = stubApi(handlers);
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    const dialog = screen.getByRole('dialog');
    const input = within(dialog).getByLabelText('Reason (optional)') as HTMLInputElement;
    expect(input.maxLength).toBe(500);
    fireEvent.change(input, { target: { value: '  covered by the baseline  ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reject' }));
    await vi.waitFor(() => {
      const post = mock.mock.calls.find(([, init]) => init?.method === 'POST');
      expect(post).toBeDefined();
      expect(JSON.parse(String(post?.[1]?.body))).toEqual({ reason: 'covered by the baseline' });
    });
  });

  it('the reject modal closes without a reason (optional field)', async () => {
    const handlers: Record<string, { status: number; body: unknown }> = {
      [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([flaggedRequest()]) },
      [`POST ${REJECT_PATH}`]: {
        status: 200,
        body: {
          ...pendingResponse([], { decision: 'rejected', policyVersion: null, policyHash: null }),
        },
      },
    };
    stubApi(handlers);
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reject' }));
    expect(
      await screen.findByText('Requests appear here when a connection is denied.'),
    ).toBeInTheDocument();
  });

  it('shows the empty state for a present sandbox with no requests', async () => {
    stubApi({ [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([]) } });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    expect(
      await screen.findByText('Requests appear here when a connection is denied.'),
    ).toBeInTheDocument();
  });

  it('the sandboxPresent:false variant tells the user to start the agent', async () => {
    stubApi({
      [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([], { sandboxPresent: false }) },
    });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    expect(
      await screen.findByText('Start the agent to see its pending requests.'),
    ).toBeInTheDocument();
  });

  it('a GET failure shows the error alert and Retry refetches', async () => {
    const handlers: Record<string, { status: number; body: unknown }> = {
      [`GET ${LIST_PATH}`]: {
        status: 502,
        body: {
          error: {
            code: 'network_requests_unavailable',
            message: 'pending network requests are unavailable',
          },
        },
      },
    };
    stubApi(handlers);
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    expect(await screen.findByText('pending network requests are unavailable')).toBeInTheDocument();
    handlers[`GET ${LIST_PATH}`] = { status: 200, body: pendingResponse([flaggedRequest()]) };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('github.com:443')).toBeInTheDocument();
  });

  it('the applyNote alerts render both fixed copies', async () => {
    stubApi({
      [`GET ${LIST_PATH}`]: {
        status: 200,
        body: pendingResponse([], { applyNote: 'new-connections-only' }),
      },
    });
    const { unmount } = renderWithProviders(
      <NetworkRequestsList agentId={AGENT_ID} admin={false} />,
    );
    expect(
      await screen.findByText(
        'New connections pick this up; restart the agent if the harness keeps using its existing connection.',
      ),
    ).toBeInTheDocument();
    unmount();
    stubApi({
      [`GET ${LIST_PATH}`]: {
        status: 200,
        body: pendingResponse([], { applyNote: 'restart-required' }),
      },
    });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    expect(await screen.findByText('Restart the agent to apply.')).toBeInTheDocument();
  });

  it('no applyNote alert for the live value', async () => {
    stubApi({ [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([]) } });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    await screen.findByText('Requests appear here when a connection is denied.');
    expect(screen.queryByText('Network policy note')).not.toBeInTheDocument();
  });

  it('refetches on mount, after each decision and on the 15 s interval cleared on unmount', async () => {
    vi.useFakeTimers();
    let approved = false;
    const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const path = String(input);
      if (method === 'GET' && path === LIST_PATH) {
        return {
          ok: true,
          status: 200,
          // Not blocked: the fixture default is a policy-blocked row, whose
          // Approve is disabled for a non-admin (the decision click below
          // must reach the button).
          json: async () =>
            pendingResponse(
              approved ? [] : [flaggedRequest({ blockedByPolicy: false, blockedHosts: [] })],
            ),
        };
      }
      if (method === 'POST' && path === APPROVE_PATH) {
        approved = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ...pendingResponse([], { decision: 'approved', policyVersion: '3', policyHash: 'h' }),
          }),
        };
      }
      // The ConnectionProvider's reachability poll shares the mock — 503 so
      // it never interferes with the list assertions.
      return { ok: false, status: 503, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', mock);
    const listCalls = () => mock.mock.calls.filter(([input]) => String(input) === LIST_PATH).length;
    const { unmount } = renderWithProviders(
      <NetworkRequestsList agentId={AGENT_ID} admin={false} />,
    );
    // Mount fetch. `act` flushes React's scheduler: the resolved fetch and
    // the re-render both need a turn (the `agentStore.test.tsx` rule — a bare
    // `advanceTimersByTimeAsync` leaves PF's spinner mounted).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const afterMount = listCalls();
    expect(afterMount).toBe(1);
    // The 15 s interval fires exactly one more list fetch.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(listCalls()).toBe(afterMount + 1);
    // Unmount stops the interval.
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
    });
    expect(listCalls()).toBe(afterMount + 1);
    // A fresh mount + a decision adopts the computed response ([] here).
    const { unmount: unmount2 } = renderWithProviders(
      <NetworkRequestsList agentId={AGENT_ID} admin={false} />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true);
    expect(
      screen.getByText('Requests appear here when a connection is denied.'),
    ).toBeInTheDocument();
    unmount2();
  });
});
