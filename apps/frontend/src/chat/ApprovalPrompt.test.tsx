import { strict as assert } from 'node:assert';
import type { NetworkRequest } from '@agents-jukebox/shared';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PERMISSION_DECIDED_MESSAGE } from '../lib/sessionApi';
import { stubApi } from '../test/api';
import { makeNetworkRequest } from '../test/fixtures';
import { ApprovalPrompt } from './ApprovalPrompt';
import type { ChatPermissionItem } from './viewModel';

const AGENT_ID = 'agent-1';
const SESSION_ID = 'session-1';
const DECISION_PATH = `/api/agents/${AGENT_ID}/sessions/${SESSION_ID}/permissions/req-1`;

function requested(over: Partial<ChatPermissionItem> = {}): ChatPermissionItem {
  return {
    kind: 'permission',
    key: 'permission:req-1',
    requestId: 'req-1',
    state: 'requested',
    description: 'Run a command?',
    options: ['allow_once', 'allow_session', 'deny'],
    ...over,
  };
}

function renderPermission(item: ChatPermissionItem) {
  return render(
    <ApprovalPrompt kind="permission" item={item} agentId={AGENT_ID} sessionId={SESSION_ID} />,
  );
}

type DeferredReply = {
  promise: Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
  resolve: () => void;
};

// `Promise.withResolvers` needs the ES2024 lib; the frontend tsconfig is
// ES2022, so defer the resolver by hand.
function deferredReply(): DeferredReply {
  let resolveFn: (() => void) | undefined;
  const promise = new Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>(
    (resolve) => {
      resolveFn = () =>
        resolve({
          ok: true,
          status: 200,
          json: async () => ({ requestId: 'req-1', option: 'allow_once', seq: 2 }),
        });
    },
  );
  return { promise, resolve: () => resolveFn?.() };
}

function network(over: Partial<NetworkRequest> = {}) {
  return makeNetworkRequest({ blockedByPolicy: false, blockedHosts: [], ...over });
}

function renderNetwork(
  request: NetworkRequest,
  { admin = false, onApprove = vi.fn(async () => {}), onReject = vi.fn() } = {},
) {
  render(
    <ApprovalPrompt
      kind="network"
      request={request}
      admin={admin}
      busy={false}
      locked={false}
      onApprove={onApprove}
      onReject={onReject}
    />,
  );
  return { onApprove, onReject };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ApprovalPrompt — permission', () => {
  it('shows one button per offered option, sends the choice once and locks the buttons', async () => {
    const deferred = deferredReply();
    const mock = stubApi({});
    // A held POST: the prompt must not render an outcome before the stream's
    // `decided` event, so the buttons stay disabled while the call runs.
    mock.mockImplementation(async (input: unknown) => {
      if (String(input) === DECISION_PATH) {
        return deferred.promise;
      }
      return {
        ok: false,
        status: 404,
        json: async () => ({ error: { code: 'route_not_found', message: 'not stubbed' } }),
      };
    });
    renderPermission(requested());

    expect(screen.getByText('The agent is waiting for approval')).toBeInTheDocument();
    expect(screen.getByText('Run a command?')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow for this session' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));

    const posts = mock.mock.calls.filter(([input]) => String(input) === DECISION_PATH);
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0]?.[1]?.body))).toEqual({ decision: 'allow_once' });
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Allow for this session' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeDisabled();
    expect(screen.getByText('Waiting for the decision…')).toBeInTheDocument();
    deferred.resolve();
  });

  it('renders only the options the harness offered', () => {
    renderPermission(requested({ options: ['allow_once', 'deny'] }));
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Allow for this session' }),
    ).not.toBeInTheDocument();
  });

  it('a 409 shows the already-answered copy and keeps the request locked', async () => {
    stubApi({
      [`POST ${DECISION_PATH}`]: {
        status: 409,
        body: { error: { code: 'permission_already_decided', message: 'already decided' } },
      },
    });
    renderPermission(requested());
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    expect(await screen.findByText(PERMISSION_DECIDED_MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeDisabled();
  });

  it('renders an expired request with no controls', () => {
    renderPermission(requested({ state: 'expired' }));
    expect(screen.getByText('Expired')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByText('The agent is waiting for approval')).not.toBeInTheDocument();
  });

  it('renders a decided request compactly with the option and the decider', () => {
    renderPermission(
      requested({ state: 'decided', decision: 'allow_session', decidedBy: 'user-2' }),
    );
    expect(screen.getByText('Allowed for this session')).toBeInTheDocument();
    expect(screen.getByText('Decided by user-2')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('renders a denial as denied', () => {
    renderPermission(requested({ state: 'decided', decision: 'deny', decidedBy: 'user-2' }));
    expect(screen.getByText('Denied')).toBeInTheDocument();
  });
});

describe('ApprovalPrompt — network', () => {
  it('disables Approve for a non-admin on a blocked rule and explains why', async () => {
    renderNetwork(network({ blockedByPolicy: true, blockedHosts: ['github.com'] }));
    expect(screen.getByText('Blocked by administrator policy: github.com')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
    const trigger = document.querySelector('[tabindex="0"]') as HTMLElement | null;
    assert(trigger !== null);
    trigger.focus();
    const tooltip = await waitFor(() => {
      fireEvent.focus(trigger);
      return screen.getByRole('tooltip');
    });
    expect(tooltip).toHaveTextContent(
      'Only an administrator can approve a host blocked by the network policy.',
    );
  });

  it('enables Approve for an admin and calls the existing approve path', () => {
    const { onApprove } = renderNetwork(
      network({ blockedByPolicy: true, blockedHosts: ['github.com'] }),
      {
        admin: true,
      },
    );
    const approve = screen.getByRole('button', { name: 'Approve' });
    expect(approve).not.toBeDisabled();
    fireEvent.click(approve);
    expect(onApprove).toHaveBeenCalledWith('allow_github_com_443');
  });

  it('Reject calls the existing reject path', () => {
    const { onReject } = renderNetwork(network());
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect(onReject).toHaveBeenCalledWith('allow_github_com_443');
  });

  it('shows an API-origin proposal as advisory, never as an effective approval', () => {
    renderNetwork(network({ origin: 'advisor' }));
    expect(screen.getByText('Policy advisor')).toBeInTheDocument();
    expect(screen.getByText(/Advisory:/)).toHaveTextContent('ai-openshell/openshell#6212');
  });

  it('renders the refusal reason for an unsupported host and disables Approve for admins too', () => {
    renderNetwork(
      network({ unsupportedHosts: ['10.0.0.5'], endpoints: [], blockedByPolicy: false }),
      { admin: true },
    );
    expect(screen.getByText('Network access request: 10.0.0.5')).toBeInTheDocument();
    expect(screen.getByText(/cannot be approved/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  });
});
