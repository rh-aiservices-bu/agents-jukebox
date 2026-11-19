import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { NotificationProvider, useNotifications } from '../contexts/NotificationContext';
import { AlertToastGroup } from './AlertToastGroup';
import { NotificationBadgeButton, NotificationDrawer } from './NotificationDrawer';

function AddButton({ title = 'Hello' }: { title?: string }) {
  const { addNotification } = useNotifications();
  return (
    <button type="button" onClick={() => addNotification({ title })}>
      add
    </button>
  );
}

function Harness() {
  const { toastNotifications, removeToastNotification } = useNotifications();
  return (
    <>
      <AddButton />
      <NotificationDrawer onClose={() => {}} />
      <AlertToastGroup notifications={toastNotifications} onRemove={removeToastNotification} />
    </>
  );
}

describe('NotificationDrawer', () => {
  it('shows an empty state with no notifications', () => {
    render(<Harness />, { wrapper: NotificationProvider });
    expect(screen.getByText('No notifications')).toBeInTheDocument();
    expect(screen.getByText('0 unread')).toBeInTheDocument();
  });

  it('lists an added notification, shows the unread count, and marks it read on click', () => {
    render(<Harness />, { wrapper: NotificationProvider });
    fireEvent.click(screen.getByRole('button', { name: 'add' }));
    expect(screen.getByText('1 unread')).toBeInTheDocument();
    const item = screen.getAllByText('Hello')[0]?.closest('li');
    expect(item).not.toBeNull();
    if (item) {
      fireEvent.click(item);
    }
    expect(screen.getByText('0 unread')).toBeInTheDocument();
  });

  it('removes a notification via its remove button', () => {
    render(<Harness />, { wrapper: NotificationProvider });
    fireEvent.click(screen.getByRole('button', { name: 'add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove notification: Hello' }));
    expect(screen.getByText('No notifications')).toBeInTheDocument();
  });

  it('actions menu marks all as read without removing notifications', () => {
    render(<Harness />, { wrapper: NotificationProvider });
    fireEvent.click(screen.getByRole('button', { name: 'add' }));
    expect(screen.getByText('1 unread')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Notification actions' }));
    fireEvent.click(screen.getByText('Mark all as read'));
    expect(screen.getByText('0 unread')).toBeInTheDocument();
    expect(screen.getAllByText('Hello').length).toBeGreaterThan(0);
  });

  it('actions menu clears all notifications', () => {
    render(<Harness />, { wrapper: NotificationProvider });
    fireEvent.click(screen.getByRole('button', { name: 'add' }));
    fireEvent.click(screen.getByRole('button', { name: 'Notification actions' }));
    fireEvent.click(screen.getByText('Clear all'));
    expect(screen.getByText('No notifications')).toBeInTheDocument();
  });

  it('NotificationBadgeButton is named Notifications and fires onClick', () => {
    const onClick = vi.fn();
    render(<NotificationBadgeButton onClick={onClick} unreadCount={2} isExpanded={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(onClick).toHaveBeenCalled();
  });

  it('AlertToastGroup renders a toast and its close button removes it', () => {
    render(<Harness />, { wrapper: NotificationProvider });
    fireEvent.click(screen.getByRole('button', { name: 'add' }));
    const closeButtons = screen.getAllByTitle(/Close Hello/i);
    expect(closeButtons.length).toBeGreaterThan(0);
    fireEvent.click(closeButtons.at(0) as HTMLElement);
    expect(screen.queryByTitle(/Close Hello/i)).not.toBeInTheDocument();
  });
});
