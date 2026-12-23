import { strict as assert } from 'node:assert';
import {
  mapNetworkRequestError,
  NETWORK_REQUEST_BLOCKED_MESSAGE,
  NETWORK_REQUEST_STALE_MESSAGE,
  NETWORK_REQUEST_UNAPPROVED_MESSAGE,
} from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import { stubApi } from '@agents-jukebox/client-logic/testing';
import type {
  NetworkRequest,
  NetworkRequestDecided,
  NetworkRequestsResponse,
} from '@agents-jukebox/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeNetworkRequest } from '../test/fixtures';
import { renderWithProviders } from '../test/renderWithProviders';
import { NetworkRequestsList } from './NetworkRequestsList';
import { ADVISOR_APPROVED_NOTE } from '@agents-jukebox/client-logic/networkRequestView';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';
const LIST_PATH = `/api/agents/${AGENT_ID}/network-requests`;
const APPROVE_PATH = `${LIST_PATH}/allow_github_com_443/approve`;
const REJECT_PATH = `${LIST_PATH}/allow_github_com_443/reject`;

type DecisionBody = NetworkRequestsResponse & {
  decision?: 'approved' | 'rejected';
  policyVersion?: string | null;
  policyHash?: string | null;
  decided?: NetworkRequestDecided;
};

// The minimal reply shape these tests stub in place of a real `Response`.
type MockFetchReply = { ok: boolean; status: number; json: () => Promise<unknown> };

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

// The `decided` record every decision response carries (the chunk as it read
// at decide time). The component reads `blockedByPolicy` for the ceiling
// note, so no decision mock may omit it.
function decided(over: Partial<NetworkRequestDecided> = {}): NetworkRequestDecided {
  return {
    chunkId: 'allow_github_com_443',
    ruleName: 'allow_github_com_443',
    blockedByPolicy: false,
    blockedHosts: [],
    origin: 'denial',
    ...over,
  };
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

  it('#112 (a): a non-empty rationale renders as justification; an empty one does not', async () => {
    stubApi({
      [`GET ${LIST_PATH}`]: {
        status: 200,
        body: pendingResponse([
          flaggedRequest({ rationale: 'the harness needs to reach its API' }),
        ]),
      },
    });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    expect(
      await screen.findByText(/Justification: the harness needs to reach its API/),
    ).toBeInTheDocument();
  });

  it('#112 (a): an empty rationale renders no justification line', async () => {
    stubApi({
      [`GET ${LIST_PATH}`]: {
        status: 200,
        body: pendingResponse([flaggedRequest({ rationale: '' })]),
      },
    });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    await screen.findByText('github.com:443');
    expect(screen.queryByText(/Justification:/)).not.toBeInTheDocument();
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
            decided: decided(),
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
    // A plain approval is not blocked by the ceiling — no policy note.
    expect(screen.queryByText(/the rule is live now/)).not.toBeInTheDocument();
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

  it('a 400 unapproved-field refusal maps to its fixed message (mapNetworkRequestError)', async () => {
    // The UI disables Approve on flagged rows, so the 400 is reached only
    // through a racing decision; the mapper carries the copy.
    expect(
      mapNetworkRequestError(
        new ApiError(
          400,
          'network_request_unapproved_field',
          'this request cannot be approved: the proposal carries allowedIps, which the console cannot represent in a network policy',
        ),
      ),
    ).toBe(NETWORK_REQUEST_UNAPPROVED_MESSAGE);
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
          ...pendingResponse([], {
            decision: 'rejected',
            policyVersion: null,
            policyHash: null,
            decided: decided(),
          }),
        },
      },
    };
    const mock = stubApi(handlers);
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    const dialog = screen.getByRole('dialog');
    // A multi-line `TextArea` (the blueprint's control), not a single-line
    // `TextInput`, with the wire's reason bound.
    const input = within(dialog).getByLabelText('Reason (optional)');
    expect(input.tagName).toBe('TEXTAREA');
    expect((input as HTMLTextAreaElement).maxLength).toBe(500);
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
          ...pendingResponse([], {
            decision: 'rejected',
            policyVersion: null,
            policyHash: null,
            decided: decided(),
          }),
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

  it('the 15 s interval refetches and unmount stops it', async () => {
    vi.useFakeTimers();
    const mock = vi.fn(async (input: unknown) => {
      if (String(input) === LIST_PATH) {
        return {
          ok: true,
          status: 200,
          json: async () =>
            pendingResponse([flaggedRequest({ blockedByPolicy: false, blockedHosts: [] })]),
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
    expect(listCalls()).toBe(1);
    // The 15 s interval fires exactly one more list fetch.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(listCalls()).toBe(2);
    // Unmount stops the interval.
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45_000);
    });
    expect(listCalls()).toBe(2);
  });

  it('a decision adopts the decision response without a refetch', async () => {
    vi.useFakeTimers();
    const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const path = String(input);
      if (method === 'GET' && path === LIST_PATH) {
        // The GET keeps returning the row: a refetch after the decision
        // would resurrect it, so the assertion below is meaningful.
        return {
          ok: true,
          status: 200,
          json: async () =>
            pendingResponse([flaggedRequest({ blockedByPolicy: false, blockedHosts: [] })]),
        };
      }
      if (method === 'POST' && path === APPROVE_PATH) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ...pendingResponse([], {
              decision: 'approved',
              policyVersion: '3',
              policyHash: 'h',
              decided: decided(),
            }),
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
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(listCalls()).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true);
    // The computed response is adopted as-is — the decision fired no
    // refetch (spec § C step 6).
    expect(listCalls()).toBe(1);
    expect(
      screen.getByText('Requests appear here when a connection is denied.'),
    ).toBeInTheDocument();
    unmount();
  });

  it('an unsupported host disables Approve for admins too, with the reachable tooltip', async () => {
    stubApi({
      [`GET ${LIST_PATH}`]: {
        status: 200,
        body: pendingResponse([
          makeNetworkRequest({
            unsupportedHosts: ['8.8.8.8'],
            blockedByPolicy: false,
            blockedHosts: [],
          }),
        ]),
      },
    });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={true} />);
    await screen.findByText('github.com:443');
    // The danger label names the host the console cannot compose.
    expect(
      screen.getByText(
        'The console cannot put 8.8.8.8 in a network policy (for example an IP address), so the request cannot be approved.',
      ),
    ).toBeInTheDocument();
    // An admin gets no bypass: the route refuses this for every caller.
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    // The sibling-ref trigger is focusable; keyboard focus shows why.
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
      'The console cannot put this host in a network policy (for example an IP address), so the request cannot be approved.',
    );
  });

  it('a flagged review row shows the orange badge, disables Approve for an admin, with the reachable tooltip', async () => {
    stubApi({
      [`GET ${LIST_PATH}`]: {
        status: 200,
        body: pendingResponse([
          makeNetworkRequest({
            unapprovableFields: ['allowedIps'],
            endpoints: [{ host: 'github.com', port: 443, allowedIps: ['10.0.0.0/8'] }],
            blockedByPolicy: false,
            blockedHosts: [],
          }),
        ]),
      },
    });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={true} />);
    await screen.findByText('github.com:443');
    // The warning badge names the offending fields.
    expect(
      screen.getByText('Cannot be approved: the proposal carries allowedIps'),
    ).toBeInTheDocument();
    // An admin gets no bypass: the route refuses this for every caller.
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    // The sibling-ref trigger is focusable; keyboard focus shows why.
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
      'The proposal carries allowedIps — the console cannot represent them in a network policy, so the request cannot be approved.',
    );
  });

  it('an unflagged row renders no badge and an enabled Approve', async () => {
    stubApi({
      [`GET ${LIST_PATH}`]: {
        status: 200,
        body: pendingResponse([
          makeNetworkRequest({
            blockedByPolicy: false,
            blockedHosts: [],
          }),
        ]),
      },
    });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    await screen.findByText('github.com:443');
    expect(screen.queryByText(/Cannot be approved/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).not.toBeDisabled();
  });

  it('an approval of a ceiling-blocked host says the rule is live and what will close it', async () => {
    const handlers: Record<string, { status: number; body: unknown }> = {
      [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([flaggedRequest()]) },
      [`POST ${APPROVE_PATH}`]: {
        status: 200,
        body: {
          ...pendingResponse([], {
            decision: 'approved',
            policyVersion: '3',
            policyHash: 'abc123',
            decided: decided({ blockedByPolicy: true, blockedHosts: ['github.com'] }),
          }),
        },
      },
    };
    stubApi(handlers);
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={true} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    // The decided row is gone, so the note is the only signal that the
    // rule merged live (S11 Q4) and that the next composed apply closes it.
    expect(
      await screen.findByText(
        'The request was approved and the rule is live now; the administrator\u2019s policy does not admit github.com, so the next configuration change or recreate will close them again until the ceiling admits them.',
      ),
    ).toBeInTheDocument();
  });

  it('an advisor approval shows the recorded-not-effective note, never live', async () => {
    stubApi({
      [`GET ${LIST_PATH}`]: {
        status: 200,
        body: pendingResponse([
          flaggedRequest({ origin: 'advisor', blockedByPolicy: false, blockedHosts: [] }),
        ]),
      },
      [`POST ${APPROVE_PATH}`]: {
        status: 200,
        body: pendingResponse([], {
          decision: 'approved',
          policyVersion: '3',
          policyHash: 'abc123',
          decided: decided({ origin: 'advisor' }),
        }),
      },
    });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={true} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(ADVISOR_APPROVED_NOTE)).toBeInTheDocument();
    expect(screen.queryByText(/the rule is live now/)).not.toBeInTheDocument();
  });

  it('the ceiling note is cleared by a later plain decision', async () => {
    const blockedRow = makeNetworkRequest({ chunkId: 'c-blocked', ruleName: 'c-blocked' });
    const plainRow = makeNetworkRequest({
      chunkId: 'c-plain',
      ruleName: 'c-plain',
      blockedByPolicy: false,
      blockedHosts: [],
    });
    const handlers: Record<string, { status: number; body: unknown }> = {
      [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([blockedRow, plainRow]) },
      [`POST ${LIST_PATH}/c-blocked/approve`]: {
        status: 200,
        body: {
          ...pendingResponse([plainRow], {
            decision: 'approved',
            policyVersion: '3',
            policyHash: 'h',
            decided: decided({
              chunkId: 'c-blocked',
              blockedByPolicy: true,
              blockedHosts: ['github.com'],
            }),
          }),
        },
      },
      [`POST ${LIST_PATH}/c-plain/approve`]: {
        status: 200,
        body: {
          ...pendingResponse([], {
            decision: 'approved',
            policyVersion: '4',
            policyHash: 'h',
            decided: decided({ chunkId: 'c-plain' }),
          }),
        },
      },
    };
    stubApi(handlers);
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={true} />);
    // Two rows carry an Approve button; the first is the blocked one.
    const [firstApprove] = await screen.findAllByRole('button', { name: 'Approve' });
    assert(firstApprove !== undefined);
    fireEvent.click(firstApprove);
    expect(
      await screen.findByText(/the rule is live now.*does not admit github\.com/s),
    ).toBeInTheDocument();
    // A later decision describes a different chunk: the note must not
    // outlive the decision that produced it.
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await vi.waitFor(() => {
      expect(
        screen.queryByText(/the rule is live now.*does not admit github\.com/s),
      ).not.toBeInTheDocument();
    });
  });

  it('an unsupported-only row shows its refused host instead of an empty endpoint label', async () => {
    stubApi({
      [`GET ${LIST_PATH}`]: {
        status: 200,
        body: pendingResponse([
          makeNetworkRequest({
            endpoints: [],
            unsupportedHosts: [''],
            blockedByPolicy: false,
            blockedHosts: [],
          }),
        ]),
      },
    });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    // The endpoint cell falls back to the refused host, and an endpoint
    // without a host name is named rather than rendered as an empty label.
    const fallback = await screen.findAllByText('an unnamed (IP-scoped) endpoint');
    expect(fallback.length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  });

  it('a failed reject shows the mapped copy inside the open modal after one click', async () => {
    const handlers: Record<string, { status: number; body: unknown }> = {
      [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([flaggedRequest()]) },
      [`POST ${REJECT_PATH}`]: {
        status: 404,
        body: {
          error: {
            code: 'network_request_not_found',
            message: 'the pending request was not found',
          },
        },
      },
    };
    stubApi(handlers);
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reject' }));
    // ONE click: the modal carries the mapped reload copy (reading the
    // render-time `error` state left a first failure with no modal alert).
    expect(await within(dialog).findByText(NETWORK_REQUEST_STALE_MESSAGE)).toBeInTheDocument();
    // The modal stays open for a retry.
    expect(within(dialog).getByRole('button', { name: 'Reject' })).toBeInTheDocument();
  });

  it('a failed reject shows the server copy inside the open modal (502)', async () => {
    const handlers: Record<string, { status: number; body: unknown }> = {
      [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([flaggedRequest()]) },
      [`POST ${REJECT_PATH}`]: {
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
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reject' }));
    // An unmapped code falls back to the server's fixed message, and the
    // modal renders it on the first attempt.
    expect(
      await within(dialog).findByText('pending network requests are unavailable'),
    ).toBeInTheDocument();
  });

  it('a 404 network_request_not_found on a decision shows the reload copy and refetches', async () => {
    const handlers: Record<string, { status: number; body: unknown }> = {
      [`GET ${LIST_PATH}`]: {
        status: 200,
        body: pendingResponse([makeNetworkRequest({ blockedByPolicy: false, blockedHosts: [] })]),
      },
      [`POST ${APPROVE_PATH}`]: {
        status: 404,
        body: {
          error: {
            code: 'network_request_not_found',
            message: 'the pending request was not found',
          },
        },
      },
    };
    const mock = stubApi(handlers);
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    // The mapped reload copy — not the raw server message, not the generic one.
    expect(await screen.findByText(NETWORK_REQUEST_STALE_MESSAGE)).toBeInTheDocument();
    // The list refetches so the ghost row leaves with the live set.
    await vi.waitFor(() => {
      const gets = mock.mock.calls.filter(([input]) => String(input) === LIST_PATH);
      expect(gets.length).toBeGreaterThanOrEqual(2);
    });
  });

  it('a reload requested during an in-flight poll is queued, not swallowed', async () => {
    vi.useFakeTimers();
    const row = makeNetworkRequest({ blockedByPolicy: false, blockedHosts: [] });
    let releaseHeldGet: (() => void) | undefined;
    const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const path = String(input);
      if (method === 'GET' && path === LIST_PATH) {
        const n = mock.mock.calls.filter(([i]) => String(i) === LIST_PATH).length;
        if (n === 1) {
          return { ok: true, status: 200, json: async () => pendingResponse([row]) };
        }
        if (n === 2) {
          // The interval poll: held in flight across the decision. Plain
          // executor form because the app's TS lib target predates ES2024
          // (`Promise.withResolvers` does not typecheck here).
          return new Promise<MockFetchReply>((resolve) => {
            releaseHeldGet = () =>
              resolve({ ok: true, status: 200, json: async () => pendingResponse([row]) });
          });
        }
        return { ok: true, status: 200, json: async () => pendingResponse([]) };
      }
      if (method === 'POST' && path === APPROVE_PATH) {
        return {
          ok: false,
          status: 404,
          json: async () => ({
            error: {
              code: 'network_request_not_found',
              message: 'the pending request was not found',
            },
          }),
        };
      }
      return { ok: false, status: 503, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', mock);
    const getCount = () => mock.mock.calls.filter(([i]) => String(i) === LIST_PATH).length;
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(getCount()).toBe(2);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText(NETWORK_REQUEST_STALE_MESSAGE)).toBeInTheDocument();
    // The refetch was queued behind the held poll instead of being dropped
    // by the in-flight guard (which would leave the ghost row until the
    // next 15 s tick).
    expect(getCount()).toBe(2);
    await act(async () => {
      releaseHeldGet?.();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getCount()).toBe(3);
    expect(
      screen.getByText('Requests appear here when a connection is denied.'),
    ).toBeInTheDocument();
  });

  it('a GET resolved after the decision response cannot resurrect the decided row', async () => {
    vi.useFakeTimers();
    const row = makeNetworkRequest({ blockedByPolicy: false, blockedHosts: [] });
    const withRow = pendingResponse([row]);
    let releaseGet: (() => void) | undefined;
    const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const path = String(input);
      if (method === 'GET' && path === LIST_PATH) {
        // The mount GET resolves; every later GET is held until the test
        // releases it (the interval poll that races the decision).
        if (mock.mock.calls.filter(([i]) => String(i) === LIST_PATH).length === 1) {
          return { ok: true, status: 200, json: async () => withRow };
        }
        // Plain executor form: the app's TS lib target predates ES2024.
        return new Promise<MockFetchReply>((resolve) => {
          releaseGet = () => resolve({ ok: true, status: 200, json: async () => withRow });
        });
      }
      if (method === 'POST' && path === APPROVE_PATH) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ...pendingResponse([], {
              decision: 'approved',
              policyVersion: '3',
              policyHash: 'h',
              decided: decided(),
            }),
          }),
        };
      }
      // The ConnectionProvider's reachability poll shares the mock — 503 so
      // it never interferes with the list assertions.
      return { ok: false, status: 503, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', mock);
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('github.com:443')).toBeInTheDocument();
    // The interval GET starts and is held in flight.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(releaseGet).toBeDefined();
    // The decision lands while that GET is in flight.
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByText('github.com:443')).not.toBeInTheDocument();
    // The pre-decision GET resolves last — it must be dropped, or the
    // decided row would reappear and a second Approve would 404.
    await act(async () => {
      releaseGet?.();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByText('github.com:443')).not.toBeInTheDocument();
    expect(
      screen.getByText('Requests appear here when a connection is denied.'),
    ).toBeInTheDocument();
  });

  it('every row button is disabled while a decision is in flight', async () => {
    const rowA = makeNetworkRequest({ blockedByPolicy: false, blockedHosts: [] });
    const rowB = makeNetworkRequest({
      chunkId: 'allow_pypi_org_443',
      ruleName: 'allow_pypi_org_443',
      endpoints: [{ host: 'pypi.org', port: 443 }],
      blockedByPolicy: false,
      blockedHosts: [],
    });
    let releasePost: (() => void) | undefined;
    const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const path = String(input);
      if (method === 'GET' && path === LIST_PATH) {
        return { ok: true, status: 200, json: async () => pendingResponse([rowA, rowB]) };
      }
      if (method === 'POST' && path === APPROVE_PATH) {
        // Held: the assertions below run while the decision is in flight.
        return new Promise((resolve) => {
          releasePost = () =>
            resolve({
              ok: true,
              status: 200,
              json: async () => ({
                ...pendingResponse([rowB], {
                  decision: 'approved',
                  policyVersion: '3',
                  policyHash: 'h',
                  decided: decided(),
                }),
              }),
            });
        });
      }
      return { ok: false, status: 503, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', mock);
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    const approves = await screen.findAllByRole('button', { name: 'Approve' });
    expect(approves).toHaveLength(2);
    fireEvent.click(approves[0] as HTMLElement);
    // Every row's Approve and Reject wait for the in-flight decision — a
    // second decision on another row cannot race it.
    await waitFor(() => {
      for (const button of screen.getAllByRole('button', { name: 'Approve' })) {
        expect(button).toBeDisabled();
      }
      for (const button of screen.getAllByRole('button', { name: 'Reject' })) {
        expect(button).toBeDisabled();
      }
    });
    // Releasing the POST adopts the response and frees the remaining row.
    releasePost?.();
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Approve' })).toHaveLength(1);
    });
    expect(screen.getByRole('button', { name: 'Approve' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: 'Reject' })).not.toBeDisabled();
  });

  it('a row with both timestamps null renders no time element', async () => {
    stubApi({
      [`GET ${LIST_PATH}`]: {
        status: 200,
        body: pendingResponse([makeNetworkRequest({ firstSeen: null, lastSeen: null })]),
      },
    });
    renderWithProviders(<NetworkRequestsList agentId={AGENT_ID} admin={false} />);
    await screen.findByText('github.com:443');
    // Both null means the gateway never flushed a denial counter: an em
    // dash, never "now" posing as the last-seen time.
    expect(document.querySelector('time')).toBeNull();
    expect(screen.getByText(/3 hits · —/)).toBeInTheDocument();
  });
});
