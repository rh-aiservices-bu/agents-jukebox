// #362 — the session sidebar is presentational: every case renders the given
// props and asserts the markup, the handlers and the accessibility contract.
// No fetch, no auth, no storage.
import type { SessionSummary } from '@agents-jukebox/shared';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SessionList, type SessionListProps } from './SessionList';

const BASE: SessionSummary = {
  id: 's1',
  agentId: 'a',
  title: 'First session',
  state: 'active',
  createdBy: 'user-1',
  createdAt: '2026-12-01T00:00:00.000Z',
  lastEventAt: null,
  lastSeq: 0,
};

function summary(over: Partial<SessionSummary>): SessionSummary {
  return { ...BASE, ...over };
}

function quiet(over: Partial<SessionListProps> = {}): SessionListProps {
  return {
    sessions: [],
    loading: false,
    creating: false,
    canDelete: true,
    onSelect: () => undefined,
    onCreate: () => undefined,
    onRetry: () => undefined,
    onDelete: () => undefined,
    ...over,
  };
}

function renderList(over: Partial<SessionListProps> = {}) {
  return render(<SessionList {...quiet(over)} />);
}

describe('SessionList', () => {
  it('renders sessions in the given order with the selected one marked', () => {
    const sessions = [
      summary({ id: 's3', title: 'Newest' }),
      summary({ id: 's2', title: 'Middle' }),
      summary({ id: 's1', title: 'Oldest' }),
    ];
    const { container } = renderList({ sessions, selectedId: 's2' });

    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(within(rows[0] as HTMLElement).getByText('Newest')).toBeInTheDocument();
    expect(within(rows[1] as HTMLElement).getByText('Middle')).toBeInTheDocument();
    expect(within(rows[2] as HTMLElement).getByText('Oldest')).toBeInTheDocument();
    // Each row has the title button first and the Delete action second.
    const buttons = rows.map(
      (row) => within(row as HTMLElement).getAllByRole('button')[0] as HTMLElement,
    );
    expect(buttons[1]).toHaveAttribute('aria-current', 'page');
    expect(buttons[0]).not.toHaveAttribute('aria-current');
    expect(buttons[2]).not.toHaveAttribute('aria-current');
    // The list keeps the caller's order (the API is newest-first).
    expect(container.querySelectorAll('.aj-session-list > li')).toHaveLength(3);
  });

  it('falls back to Untitled session, marks Ended and shows last activity', () => {
    const session = summary({
      title: '',
      state: 'ended',
      lastEventAt: '2026-12-04T10:00:00.000Z',
    });
    const { container } = renderList({ sessions: [session] });

    expect(screen.getByText('Untitled session')).toBeInTheDocument();
    expect(screen.getByText('Ended')).toBeInTheDocument();
    const time = container.querySelector('time');
    expect(time).toHaveAttribute('datetime', '2026-12-04T10:00:00.000Z');
    expect(time?.textContent).not.toBe('');
  });

  it('falls back to createdAt for the activity time', () => {
    const { container } = renderList({ sessions: [summary({ lastEventAt: null })] });
    expect(container.querySelector('time')).toHaveAttribute('datetime', '2026-12-01T00:00:00.000Z');
  });

  it('select, create and retry call their handlers; New is disabled while creating', () => {
    const onSelect = vi.fn();
    const onCreate = vi.fn();
    const onRetry = vi.fn();
    const props = quiet({ sessions: [summary({})], onSelect, onCreate, onRetry });

    const { rerender } = render(<SessionList {...props} creating />);
    expect(screen.getByRole('button', { name: 'New session' })).toBeDisabled();
    fireEvent.click(screen.getAllByRole('button', { name: /First session/ })[0] as HTMLElement);
    expect(onSelect).toHaveBeenCalledWith('s1');

    rerender(<SessionList {...props} creating={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    expect(onCreate).toHaveBeenCalledTimes(1);

    rerender(<SessionList {...props} sessions={[]} error="Could not load sessions." />);
    expect(screen.getByText('Could not load sessions.')).toBeInTheDocument();
    expect(screen.queryByText('No sessions yet')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('loading shows a status, empty shows the empty state', () => {
    const { rerender } = renderList({ loading: true });
    expect(screen.getByRole('progressbar', { name: 'Loading sessions' })).toBeInTheDocument();

    rerender(<SessionList {...quiet({ loading: false })} />);
    expect(screen.getByText('No sessions yet')).toBeInTheDocument();
    expect(screen.getByText('Start a session to talk to this agent.')).toBeInTheDocument();
  });

  it('keeps the stale list visible when a refresh fails', () => {
    const sessions = [summary({ id: 's2', title: 'Newest' }), summary({ id: 's1' })];
    renderList({ sessions, error: 'Could not load sessions.' });

    // The failure notice rides above the list instead of replacing it.
    expect(screen.getByText('Could not load sessions.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: /Newest/ })[0]).toBeInTheDocument();
    expect(screen.queryByText('No sessions yet')).not.toBeInTheDocument();
  });

  it('renders no session actions without canDelete (shared users and non-owner admins) (#362)', () => {
    renderList({ sessions: [summary({})], canDelete: false });
    expect(screen.queryByRole('button', { name: 'Session actions for First session' })).toBeNull();
  });

  it('Delete opens a confirmation naming the session; Cancel closes with no callback', () => {
    const onDelete = vi.fn();
    renderList({ sessions: [summary({})], onDelete });
    fireEvent.click(screen.getByRole('button', { name: 'Session actions for First session' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(screen.getByText('Delete session?')).toBeInTheDocument();
    expect(screen.getByText(/First session and its conversation history/)).toBeInTheDocument();

    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Delete session?')).not.toBeInTheDocument();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('the delete confirmation falls back to Untitled session', () => {
    renderList({ sessions: [summary({ title: '' })] });
    fireEvent.click(screen.getByRole('button', { name: 'Session actions for Untitled session' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(screen.getByText(/Untitled session and its conversation history/)).toBeInTheDocument();
  });

  it('confirm calls onDelete and closes; both controls are disabled while deletingId matches', () => {
    const onDelete = vi.fn();
    const props = quiet({ sessions: [summary({})], onDelete });
    const { rerender } = render(<SessionList {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Session actions for First session' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));

    // An in-flight DELETE disables both the row action and the confirm.
    rerender(<SessionList {...props} deletingId="s1" />);
    expect(
      within(screen.getByRole('dialog')).getByRole('button', { name: /Delete/ }),
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Session actions for First session', hidden: true }),
    ).toBeDisabled();

    rerender(<SessionList {...props} deletingId={undefined} />);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Delete/ }));
    expect(onDelete).toHaveBeenCalledWith('s1');
    expect(screen.queryByText('Delete session?')).not.toBeInTheDocument();
  });

  it('renders the delete failure above the list', () => {
    renderList({
      sessions: [summary({})],
      actionError: 'Only the agent owner can do this.',
    });
    expect(screen.getByText('Only the agent owner can do this.')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it('keeps the full stored title on the row button', () => {
    const longTitle = 'x'.repeat(300);
    renderList({ sessions: [summary({ title: longTitle })] });
    const button = screen
      .getAllByRole('button')
      .find((candidate) => candidate.getAttribute('title') === longTitle);
    expect(button).toBeDefined();
    // The visible title is CSS-truncated; the text node keeps the whole value.
    expect(button?.textContent).toContain(longTitle);
  });
});
