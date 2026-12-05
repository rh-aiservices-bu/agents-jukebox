import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MessageList } from './MessageList';
import type { ChatItem } from './viewModel';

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

describe('MessageList', () => {
  it('renders a Conversation list with message, tool and permission items in order', () => {
    const items: ChatItem[] = [
      USER_MESSAGE,
      { kind: 'tool', key: 'tool:call-1', callId: 'call-1', name: 'bash', state: 'finished' },
      {
        kind: 'permission',
        key: 'permission:req-1',
        requestId: 'req-1',
        state: 'requested',
        description: 'Run a command?',
      },
    ];
    render(<MessageList items={items} turnRunning={false} />);
    const list = screen.getByRole('list', { name: 'Conversation' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('Hello');
    expect(
      within(rows[1] as HTMLElement).getByRole('button', { name: 'Tool call: bash' }),
    ).toBeInTheDocument();
    expect(rows[2]).toHaveTextContent('The agent is waiting for approval');
    expect(rows[2]).toHaveTextContent('Run a command?');
  });

  it('exposes the scroll pane as a labelled, keyboard-focusable region', () => {
    const { container } = render(<MessageList items={[USER_MESSAGE]} turnRunning={false} />);
    const region = screen.getByRole('region', { name: 'Conversation history' });
    expect(region).toBe(pane(container));
    expect(region).toHaveAttribute('tabindex', '0');
    region.focus();
    expect(region).toHaveFocus();
  });

  it('announces the newest final agent message and ignores non-final chunks', () => {
    const { rerender } = render(
      <MessageList items={[USER_MESSAGE, AGENT_MESSAGE, AGENT_CHUNK]} turnRunning={false} />,
    );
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
      />,
    );
    expect(status).toHaveTextContent(/^Agent, message 1: First answer$/);
  });

  it('re-announces a repeated final agent reply with the same text', () => {
    const answer: ChatItem = { ...AGENT_MESSAGE, authorName: 'Build', text: 'Same answer' };
    const { rerender } = render(<MessageList items={[USER_MESSAGE, answer]} turnRunning={false} />);
    const status = screen.getByRole('status', { name: 'Agent messages' });
    const firstAnnouncement = status.textContent;
    expect(firstAnnouncement).toBe('Build, message 1: Same answer');

    rerender(
      <MessageList
        items={[USER_MESSAGE, answer, { ...answer, key: 'message:5' }]}
        turnRunning={false}
      />,
    );
    expect(status.textContent).toBe('Build, message 2: Same answer');
    expect(status.textContent).not.toBe(firstAnnouncement);
  });

  it('autoscrolls while pinned and stays put after the user scrolled up', () => {
    const { container, rerender } = render(
      <MessageList items={[USER_MESSAGE]} turnRunning={false} />,
    );
    const element = pane(container);
    Object.defineProperty(element, 'scrollHeight', { configurable: true, value: 1_000 });
    Object.defineProperty(element, 'clientHeight', { configurable: true, value: 400 });

    rerender(<MessageList items={[USER_MESSAGE, AGENT_MESSAGE]} turnRunning={false} />);
    expect(element.scrollTop).toBe(1_000);

    // Scroll up: distance 600 > 48 unpins.
    element.scrollTop = 0;
    fireEvent.scroll(element);
    rerender(
      <MessageList items={[USER_MESSAGE, AGENT_MESSAGE, AGENT_CHUNK]} turnRunning={false} />,
    );
    expect(element.scrollTop).toBe(0);
  });

  it('shows the working indicator while a turn runs', () => {
    render(<MessageList items={[USER_MESSAGE]} turnRunning />);
    expect(screen.getByLabelText('The agent is working')).toBeInTheDocument();
    expect(screen.getByText('The agent is working…')).toBeInTheDocument();
  });

  it('renders the empty state and keeps the live region mounted', () => {
    render(<MessageList items={[]} turnRunning={false} />);
    expect(screen.getByText('No messages yet')).toBeInTheDocument();
    expect(screen.getByText('Type a message to start the conversation.')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Agent messages' })).toBeInTheDocument();
  });
});
