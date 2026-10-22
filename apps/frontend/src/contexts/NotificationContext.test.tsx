import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEDUPE_WINDOW_MS,
  NotificationProvider,
  SUCCESS_AUTO_REMOVE_MS,
  useNotifications,
} from './NotificationContext';

afterEach(() => {
  vi.useRealTimers();
});

describe('useNotifications', () => {
  it('throws outside a provider', () => {
    expect(() => renderHook(() => useNotifications())).toThrow(
      'useNotifications must be used within a NotificationProvider',
    );
  });

  it('adds a notification, unread, and a matching toast', () => {
    const { result } = renderHook(() => useNotifications(), { wrapper: NotificationProvider });
    act(() => result.current.addNotification({ title: 'First' }));
    expect(result.current.notifications).toHaveLength(1);
    expect(result.current.notifications.at(0)?.isRead).toBe(false);
    expect(result.current.unreadCount).toBe(1);
    expect(result.current.toastNotifications).toHaveLength(1);

    act(() => result.current.addNotification({ title: 'Second' }));
    expect(result.current.notifications.at(0)?.title).toBe('Second');
  });

  it('markAsRead and markAllAsRead update unreadCount', () => {
    const { result } = renderHook(() => useNotifications(), { wrapper: NotificationProvider });
    act(() => result.current.addNotification({ title: 'A' }));
    act(() => result.current.addNotification({ title: 'B' }));
    const [first] = result.current.notifications;
    if (!first) {
      throw new Error('expected a notification');
    }
    const id = first.id;
    act(() => result.current.markAsRead(id));
    expect(result.current.notifications.find((n) => n.id === id)?.isRead).toBe(true);
    expect(result.current.unreadCount).toBe(1);
    act(() => result.current.markAllAsRead());
    expect(result.current.unreadCount).toBe(0);
  });

  it('removeNotification and removeToastNotification act independently', () => {
    const { result } = renderHook(() => useNotifications(), { wrapper: NotificationProvider });
    act(() => result.current.addNotification({ title: 'A' }));
    const [first] = result.current.notifications;
    if (!first) {
      throw new Error('expected a notification');
    }
    const id = first.id;
    act(() => result.current.removeNotification(id));
    expect(result.current.notifications).toHaveLength(0);
    expect(result.current.toastNotifications).toHaveLength(1);
    act(() => result.current.removeToastNotification(id));
    expect(result.current.toastNotifications).toHaveLength(0);
  });

  it('clearAll empties both lists', () => {
    const { result } = renderHook(() => useNotifications(), { wrapper: NotificationProvider });
    act(() => result.current.addNotification({ title: 'A' }));
    act(() => result.current.clearAll());
    expect(result.current.notifications).toHaveLength(0);
    expect(result.current.toastNotifications).toHaveLength(0);
  });

  describe('dedupe', () => {
    beforeEach(() => {
      vi.spyOn(Date, 'now').mockReturnValue(1000);
    });

    it('drops an identical add inside the dedupe window', () => {
      const { result } = renderHook(() => useNotifications(), { wrapper: NotificationProvider });
      act(() => result.current.addNotification({ title: 'A', description: 'd' }));
      vi.spyOn(Date, 'now').mockReturnValue(1000 + DEDUPE_WINDOW_MS - 1);
      act(() => result.current.addNotification({ title: 'A', description: 'd' }));
      expect(result.current.notifications).toHaveLength(1);
    });

    it('adds after the dedupe window elapses', () => {
      const { result } = renderHook(() => useNotifications(), { wrapper: NotificationProvider });
      act(() => result.current.addNotification({ title: 'A', description: 'd' }));
      vi.spyOn(Date, 'now').mockReturnValue(1000 + DEDUPE_WINDOW_MS + 1);
      act(() => result.current.addNotification({ title: 'A', description: 'd' }));
      expect(result.current.notifications).toHaveLength(2);
    });

    it('adds a different description inside the window', () => {
      const { result } = renderHook(() => useNotifications(), { wrapper: NotificationProvider });
      act(() => result.current.addNotification({ title: 'A', description: 'd1' }));
      act(() => result.current.addNotification({ title: 'A', description: 'd2' }));
      expect(result.current.notifications).toHaveLength(2);
    });
  });

  it('removes a success notification from the list after the auto-remove timeout', () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useNotifications(), { wrapper: NotificationProvider });
    act(() => result.current.addNotification({ title: 'Done', variant: 'success' }));
    expect(result.current.notifications).toHaveLength(1);
    act(() => vi.advanceTimersByTime(SUCCESS_AUTO_REMOVE_MS));
    expect(result.current.notifications).toHaveLength(0);
    expect(result.current.toastNotifications).toHaveLength(1);
  });
});
