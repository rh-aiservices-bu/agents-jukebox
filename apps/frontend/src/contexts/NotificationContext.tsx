/**
 * Notification context (#75) — port of sardeenz
 * `contexts/NotificationContext.tsx` (dedupe, toast queue, drawer list).
 * No `uuid` dependency: ids come from a module counter (`crypto.randomUUID`
 * is unavailable on plain-http dev origins).
 */
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';

export type NotificationVariant = 'success' | 'danger' | 'warning' | 'info' | 'custom';

export interface NotificationAction {
  label: string;
  onClick: () => void;
}

export interface AppNotification {
  id: string;
  title: string;
  description?: string;
  variant?: NotificationVariant;
  timestamp: Date;
  isRead: boolean;
  actions?: NotificationAction[];
}

export interface ToastNotification {
  id: string;
  title: string;
  description?: string;
  variant?: NotificationVariant;
  timeout: number;
}

export type NewNotification = Omit<AppNotification, 'id' | 'timestamp' | 'isRead'>;

export const DEDUPE_WINDOW_MS = 500;
export const TOAST_TIMEOUT_MS = 5000;
export const SUCCESS_AUTO_REMOVE_MS = 5000;

let nextId = 0;
const newId = (): string => `n${Date.now()}-${++nextId}`;

export interface NotificationContextValue {
  notifications: AppNotification[];
  toastNotifications: ToastNotification[];
  unreadCount: number;
  addNotification: (notification: NewNotification) => void;
  markAsRead: (id: string) => void;
  markAllAsRead: () => void;
  removeNotification: (id: string) => void;
  removeToastNotification: (id: string) => void;
  clearAll: () => void;
}

export const NotificationContext = createContext<NotificationContextValue | undefined>(undefined);

export function useNotifications(): NotificationContextValue {
  const context = useContext(NotificationContext);
  if (!context) {
    throw new Error('useNotifications must be used within a NotificationProvider');
  }
  return context;
}

export function NotificationProvider({ children }: { children: ReactNode }) {
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [toastNotifications, setToastNotifications] = useState<ToastNotification[]>([]);
  const timersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const lastRef = useRef<{ title: string; description?: string; timestamp: number }>({
    title: '',
    description: undefined,
    timestamp: 0,
  });

  const addNotification = useCallback((notification: NewNotification) => {
    const now = Date.now();
    if (
      lastRef.current.title === notification.title &&
      lastRef.current.description === notification.description &&
      now - lastRef.current.timestamp < DEDUPE_WINDOW_MS
    ) {
      return;
    }
    lastRef.current = {
      title: notification.title,
      description: notification.description,
      timestamp: now,
    };

    const id = newId();
    const created: AppNotification = { ...notification, id, timestamp: new Date(), isRead: false };
    setNotifications((prev) => [created, ...prev]);
    setToastNotifications((prev) => [
      ...prev,
      {
        id,
        title: created.title,
        description: created.description,
        variant: created.variant,
        timeout: TOAST_TIMEOUT_MS,
      },
    ]);

    if (notification.variant === 'success') {
      const timer = setTimeout(() => {
        timersRef.current.delete(timer);
        setNotifications((prev) => prev.filter((n) => n.id !== id));
      }, SUCCESS_AUTO_REMOVE_MS);
      timersRef.current.add(timer);
    }
  }, []);

  // Cancel outstanding auto-remove timers on unmount: a timer that fires
  // after the provider is gone calls setState on a dead tree (and, in tests,
  // after the DOM has been torn down — `window is not defined`).
  useEffect(
    () => () => {
      for (const timer of timersRef.current) {
        clearTimeout(timer);
      }
      timersRef.current.clear();
    },
    [],
  );

  const markAsRead = useCallback((id: string) => {
    setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, isRead: true } : n)));
  }, []);

  const markAllAsRead = useCallback(() => {
    setNotifications((prev) => prev.map((n) => ({ ...n, isRead: true })));
  }, []);

  const removeNotification = useCallback((id: string) => {
    setNotifications((prev) => prev.filter((n) => n.id !== id));
  }, []);

  const removeToastNotification = useCallback((id: string) => {
    setToastNotifications((prev) => prev.filter((n) => n.id !== id));
  }, []);

  const clearAll = useCallback(() => {
    setNotifications([]);
    setToastNotifications([]);
  }, []);

  const unreadCount = notifications.filter((n) => !n.isRead).length;

  const value: NotificationContextValue = {
    notifications,
    toastNotifications,
    unreadCount,
    addNotification,
    markAsRead,
    markAllAsRead,
    removeNotification,
    removeToastNotification,
    clearAll,
  };

  return <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>;
}
