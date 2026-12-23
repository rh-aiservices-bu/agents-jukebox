import { stubApi } from '@agents-jukebox/client-logic/testing';
import type { ChatItem } from '@agents-jukebox/client-logic/viewModel';
import type { NetworkRequest, NetworkRequestsResponse } from '@agents-jukebox/shared';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADVISOR_APPROVED_NOTE } from '@agents-jukebox/client-logic/networkRequestView';
import { AuthContext } from '../contexts/AuthContext';
import { ME_USER, makeAuthValue, makeNetworkRequest } from '../test/fixtures';
import { MessageList, RESTART_NOTICE } from './MessageList';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const LIST_PATH = `/api/agents/${AGENT_ID}/network-requests`;
const APPROVE_PATH = `${LIST_PATH}/allow_github_com_443/approve`;
const REJECT_PATH = `${LIST_PATH}/allow_github_com_443/reject`;

const EMPTY_REQUESTS: NetworkRequestsResponse = {
  requests: [],
  pendingCount: 0,
  sandboxPresent: true,
  applyNote: 'live',
};

function pendingResponse(requests: NetworkRequest[]): NetworkRequestsResponse {
  return { ...EMPTY_REQUESTS, requests, pendingCount: requests.length };
}

// Every render stubs the network-request poll (the list runs on mount); a
// test that needs pending rules stubs the paths itself.
function renderList(items: readonly ChatItem[], turnRunning = false) {
  stubApi({ [`GET ${LIST_PATH}`]: { status: 200, body: EMPTY_REQUESTS } });
  return render(
    <MessageList
      items={items}
      turnRunning={turnRunning}
      agentId={AGENT_ID}
      sessionId={SESSION_ID}
    />,
  );
}

const USER_MESSAGE: ChatItem = {
  kind: 'message',
  key: 'message:1',
  role: 'user',
  text: 'Hello',
  final: true,
};

const AGENT_MESSAGE: ChatItem = {
  kind: 'message',
  key: 'message:2',
  role: 'agent',
  text: 'First answer',
  final: true,
};

const AGENT_CHUNK: ChatItem = {
  kind: 'message',
  key: 'message:3',
  role: 'agent',
  text: 'more',
  final: false,
};

function pane(container: HTMLElement): HTMLElement {
  const element = container.querySelector<HTMLElement>('.aj-chat-messages');
  if (element === null) {
    throw new Error('conversation pane missing');
  }
  return element;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('MessageList', () => {
  it('renders history in order and a pending permission prompt with its options at the end', () => {
    const items: ChatItem[] = [
      USER_MESSAGE,
      { kind: 'tool', key: 'tool:call-1', callId: 'call-1', name: 'bash', state: 'finished' },
      {
        kind: 'permission',
        key: 'permission:req-1',
        requestId: 'req-1',
        state: 'requested',
        description: 'Run a command?',
        options: ['allow_once', 'allow_session', 'deny'],
      },
    ];
    renderList(items);
    const list = screen.getByRole('list', { name: 'Conversation' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Hello');
    expect(
      within(rows[1] as HTMLElement).getByRole('button', { name: 'Tool call: bash' }),
    ).toBeInTheDocument();
    // The still-pending request is interactive and lives at the end, not in
    // the history list.
    expect(screen.getByText('The agent is waiting for approval')).toBeInTheDocument();
    expect(screen.getByText('Run a command?')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow for this session' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument();
  });

  it('shows the viewer’s own message as "You" and another user’s by name', () => {
    const items: ChatItem[] = [
      {
        kind: 'message',
        key: 'message:1',
        role: 'user',
        text: 'Mine',
        final: true,
        authorSub: ME_USER.sub,
        authorName: 'Me',
      },
      {
        kind: 'message',
        key: 'message:2',
        role: 'user',
        text: 'Theirs',
        final: true,
        authorSub: 'other-user',
        authorName: 'Ada',
      },
    ];
    stubApi({ [`GET ${LIST_PATH}`]: { status: 200, body: EMPTY_REQUESTS } });
    render(
      <AuthContext.Provider value={makeAuthValue()}>
        <MessageList items={items} turnRunning={false} agentId={AGENT_ID} sessionId={SESSION_ID} />
      </AuthContext.Provider>,
    );

    // The viewer's recorded name is dropped for their own message; another
    // user's name still renders.
    expect(screen.queryByText('Me')).toBeNull();
    expect(screen.getByText('You')).toBeInTheDocument();
    expect(screen.getByText('Ada')).toBeInTheDocument();
  });

  it('keeps a decided permission in its history position with the decider and no controls', () => {
    const items: ChatItem[] = [
      USER_MESSAGE,
      {
        kind: 'permission',
        key: 'permission:req-1',
        requestId: 'req-1',
        state: 'decided',
        description: 'Run a command?',
        decision: 'allow_once',
        decidedBy: 'user-2',
      },
      AGENT_MESSAGE,
    ];
    renderList(items);
    const rows = within(screen.getByRole('list', { name: 'Conversation' })).getAllByRole(
      'listitem',
    );
    expect(rows).toHaveLength(3);
    expect(rows[1]).toHaveTextContent('Allowed once');
    expect(rows[1]).toHaveTextContent('Decided by user-2');
    expect(screen.queryByRole('button', { name: 'Allow once' })).not.toBeInTheDocument();
  });

  it('exposes the scroll pane as a labelled, keyboard-focusable region', () => {
    const { container } = renderList([USER_MESSAGE]);
    const region = screen.getByRole('region', { name: 'Conversation history' });
    expect(region).toBe(pane(container));
    expect(region).toHaveAttribute('tabindex', '0');
    region.focus();
    expect(region).toHaveFocus();
  });

  it('announces the newest final agent message and ignores non-final chunks', () => {
    const { rerender } = renderList([USER_MESSAGE, AGENT_MESSAGE, AGENT_CHUNK]);
    const status = screen.getByRole('status', { name: 'Agent messages' });
    expect(status).toHaveTextContent(/^Agent, message 1: First answer$/);

    rerender(
      <MessageList
        items={[
          USER_MESSAGE,
          AGENT_MESSAGE,
          { ...AGENT_CHUNK, key: 'message:4', text: 'even more' },
        ]}
        turnRunning={false}
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
      />,
    );
    expect(status).toHaveTextContent(/^Agent, message 1: First answer$/);
  });

  it('re-announces a repeated final agent reply with the same text', () => {
    const answer: ChatItem = { ...AGENT_MESSAGE, authorName: 'Build', text: 'Same answer' };
    const { rerender } = renderList([USER_MESSAGE, answer]);
    const status = screen.getByRole('status', { name: 'Agent messages' });
    const firstAnnouncement = status.textContent;
    expect(firstAnnouncement).toBe('Build, message 1: Same answer');

    rerender(
      <MessageList
        items={[USER_MESSAGE, answer, { ...answer, key: 'message:5' }]}
        turnRunning={false}
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
      />,
    );
    expect(status.textContent).toBe('Build, message 2: Same answer');
    expect(status.textContent).not.toBe(firstAnnouncement);
  });

  it('autoscrolls while pinned and stays put after the user scrolled up', () => {
    const { container, rerender } = renderList([USER_MESSAGE]);
    const element = pane(container);
    Object.defineProperty(element, 'scrollHeight', { configurable: true, value: 1_000 });
    Object.defineProperty(element, 'clientHeight', { configurable: true, value: 400 });

    rerender(
      <MessageList
        items={[USER_MESSAGE, AGENT_MESSAGE]}
        turnRunning={false}
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
      />,
    );
    expect(element.scrollTop).toBe(1_000);

    // Scroll up: distance 600 > 48 unpins.
    element.scrollTop = 0;
    fireEvent.scroll(element);
    rerender(
      <MessageList
        items={[USER_MESSAGE, AGENT_MESSAGE, AGENT_CHUNK]}
        turnRunning={false}
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
      />,
    );
    expect(element.scrollTop).toBe(0);
  });

  it('shows the working indicator while a turn runs', () => {
    renderList([USER_MESSAGE], true);
    expect(screen.getByLabelText('The agent is working')).toBeInTheDocument();
    expect(screen.getByText('The agent is working…')).toBeInTheDocument();
  });

  it('renders the empty state and keeps the live region mounted', () => {
    renderList([]);
    expect(screen.getByText('No messages yet')).toBeInTheDocument();
    expect(screen.getByText('Type a message to start the conversation.')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Agent messages' })).toBeInTheDocument();
  });

  it('renders a pending network rule at the end and approves it through the existing route', async () => {
    const request = makeNetworkRequest({ blockedByPolicy: false, blockedHosts: [] });
    const mock = stubApi({
      [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([request]) },
      [`POST ${APPROVE_PATH}`]: {
        status: 200,
        body: {
          ...EMPTY_REQUESTS,
          decision: 'approved',
          policyVersion: '3',
          policyHash: 'h',
          decided: {
            chunkId: request.chunkId,
            ruleName: request.ruleName,
            blockedByPolicy: false,
            blockedHosts: [],
            origin: 'denial',
          },
        },
      },
    });
    render(
      <MessageList
        items={[USER_MESSAGE]}
        turnRunning={false}
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
      />,
    );

    const heading = await screen.findByText('Network access request: github.com:443');
    expect(heading).toBeInTheDocument();
    expect(screen.getByText(/binary: \/usr\/bin\/gh/)).toBeInTheDocument();
    expect(screen.getByText('Denied')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() =>
      expect(mock.mock.calls.some(([input]) => String(input) === APPROVE_PATH)).toBe(true),
    );
    // The adopted decision response removes the row without a refetch.
    await waitFor(() =>
      expect(screen.queryByText('Network access request: github.com:443')).not.toBeInTheDocument(),
    );
  });

  it('keeps the empty state off when a fresh session holds only a pending network rule', async () => {
    const request = makeNetworkRequest();
    stubApi({ [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([request]) } });
    render(
      <MessageList items={[]} turnRunning={false} agentId={AGENT_ID} sessionId={SESSION_ID} />,
    );

    // Network rules are per-agent, not per-session: the prompt is content, so
    // "No messages yet" must not sit above it.
    expect(await screen.findByText('Network access request: github.com:443')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('No messages yet')).not.toBeInTheDocument());
  });

  it('shows the Configuration tab ceiling advisory after an admin approves a blocked rule', async () => {
    const request = makeNetworkRequest();
    stubApi({
      [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([request]) },
      [`POST ${APPROVE_PATH}`]: {
        status: 200,
        body: {
          ...EMPTY_REQUESTS,
          decision: 'approved',
          policyVersion: '3',
          policyHash: 'h',
          decided: {
            chunkId: request.chunkId,
            ruleName: request.ruleName,
            blockedByPolicy: true,
            blockedHosts: ['github.com'],
            origin: 'denial',
          },
        },
      },
    });
    render(
      <AuthContext.Provider value={makeAuthValue({ isAdmin: true })}>
        <MessageList items={[]} turnRunning={false} agentId={AGENT_ID} sessionId={SESSION_ID} />
      </AuthContext.Provider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    // The same advisory the Configuration tab and Administration screen show:
    // the rule is live now, but the ceiling will close it on the next apply.
    expect(
      await screen.findByText(
        'The request was approved and the rule is live now; the administrator\u2019s policy does not admit github.com, so the next configuration change or recreate will close them again until the ceiling admits them.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText('Network access request: github.com:443')).not.toBeInTheDocument();
    // The notice itself is content: no empty state next to it.
    await waitFor(() => expect(screen.queryByText('No messages yet')).not.toBeInTheDocument());
  });

  it('approving a ceiling-blocked advisor proposal says recorded, never that the rule is live', async () => {
    // The acceptance reproduction: the advisor-origin row is ceiling-blocked
    // too, so a blocked-only branch would falsely say the rule went live.
    const request = makeNetworkRequest({ origin: 'advisor' });
    stubApi({
      [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([request]) },
      [`POST ${APPROVE_PATH}`]: {
        status: 200,
        body: {
          ...EMPTY_REQUESTS,
          decision: 'approved',
          policyVersion: '3',
          policyHash: 'h',
          decided: {
            chunkId: request.chunkId,
            ruleName: request.ruleName,
            blockedByPolicy: true,
            blockedHosts: ['github.com'],
            origin: 'advisor',
          },
        },
      },
    });
    render(
      <AuthContext.Provider value={makeAuthValue({ isAdmin: true })}>
        <MessageList items={[]} turnRunning={false} agentId={AGENT_ID} sessionId={SESSION_ID} />
      </AuthContext.Provider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(ADVISOR_APPROVED_NOTE)).toBeInTheDocument();
    expect(screen.queryByText(/the rule is live now/)).not.toBeInTheDocument();
  });

  it('a non-blocked advisor approval still says recorded, never live', async () => {
    const request = makeNetworkRequest({
      origin: 'advisor',
      blockedByPolicy: false,
      blockedHosts: [],
    });
    stubApi({
      [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([request]) },
      [`POST ${APPROVE_PATH}`]: {
        status: 200,
        body: {
          ...EMPTY_REQUESTS,
          decision: 'approved',
          policyVersion: '3',
          policyHash: 'h',
          decided: {
            chunkId: request.chunkId,
            ruleName: request.ruleName,
            blockedByPolicy: false,
            blockedHosts: [],
            origin: 'advisor',
          },
        },
      },
    });
    render(
      <MessageList items={[]} turnRunning={false} agentId={AGENT_ID} sessionId={SESSION_ID} />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(ADVISOR_APPROVED_NOTE)).toBeInTheDocument();
  });

  it('Reject posts to the reject route and removes the row', async () => {
    const request = makeNetworkRequest();
    const mock = stubApi({
      [`GET ${LIST_PATH}`]: { status: 200, body: pendingResponse([request]) },
      [`POST ${REJECT_PATH}`]: {
        status: 200,
        body: {
          ...EMPTY_REQUESTS,
          decision: 'rejected',
          policyVersion: null,
          policyHash: null,
          decided: {
            chunkId: request.chunkId,
            ruleName: request.ruleName,
            blockedByPolicy: true,
            blockedHosts: ['github.com'],
            origin: 'denial',
          },
        },
      },
    });
    render(
      <MessageList
        items={[USER_MESSAGE]}
        turnRunning={false}
        agentId={AGENT_ID}
        sessionId={SESSION_ID}
      />,
    );

    await screen.findByText('Network access request: github.com:443');
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    await waitFor(() =>
      expect(mock.mock.calls.some(([input]) => String(input) === REJECT_PATH)).toBe(true),
    );
    const rejectCalls = mock.mock.calls.filter(([input]) => String(input) === REJECT_PATH);
    expect(rejectCalls).toHaveLength(1);
    // The chat's inline Reject is reason-less (the Configuration tab owns the
    // reason modal).
    expect(JSON.parse(String(rejectCalls[0]?.[1]?.body))).toEqual({});
    // The adopted decision response removes the row without a refetch.
    await waitFor(() =>
      expect(screen.queryByText('Network access request: github.com:443')).not.toBeInTheDocument(),
    );
  });

  it('renders the restart boundary between messages and keeps the whole history (#376)', () => {
    const items: ChatItem[] = [
      USER_MESSAGE,
      { kind: 'boundary', key: 'boundary:2' },
      AGENT_MESSAGE,
    ];
    renderList(items);
    expect(screen.getByText(RESTART_NOTICE)).toBeInTheDocument();
    // The conversation above the boundary is still displayed, in order.
    const list = screen.getByRole('list', { name: 'Conversation' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('Hello');
    expect(rows[1]).toHaveTextContent(RESTART_NOTICE);
    expect(rows[2]).toHaveTextContent('First answer');
  });

  it('a boundary-only history is content, not the empty state (#376)', () => {
    renderList([{ kind: 'boundary', key: 'boundary:1' }]);
    const note = screen.getByRole('note');
    expect(note).toHaveTextContent(RESTART_NOTICE);
    expect(screen.queryByText('No messages yet')).not.toBeInTheDocument();
  });
});
