/**
 * Auth context (#75) — port of sardeenz `contexts/AuthContext.tsx` minus
 * every token/sessionStorage branch, the username/password mode and
 * `authMode === 'none'`. The session lives in the HttpOnly `aj_session`
 * cookie (`apps/backend/src/auth/session.ts`); the SPA never reads or
 * writes it — every auth fetch relies on `credentials: 'same-origin'`.
 */
import {
  AUTH_ERROR_CODES,
  AUTH_ERROR_QUERY_PARAM,
  type AuthErrorCode,
  type AuthInfoResponse,
  type AuthRole,
  type CurrentUserResponse,
  type LogoutResponse,
} from '@agents-jukebox/shared';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useConnection } from './ConnectionContext';
import { useNotifications } from './NotificationContext';

export const AUTH_INFO_PATH = '/api/auth/info';
export const AUTH_ME_PATH = '/api/auth/me';
export const AUTH_LOGOUT_PATH = '/api/auth/logout';
// `setTimeout`'s delay overflows a signed 32-bit int above this and fires
// immediately — guard the expiry timer against a session far in the future.
export const MAX_TIMER_MS = 2_147_483_647;

export type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated' | 'denied';
export type AuthNotice = AuthErrorCode | 'session_expired' | 'auth_unavailable';

export interface AuthContextValue {
  status: AuthStatus;
  isLoading: boolean;
  isAuthenticated: boolean;
  user: CurrentUserResponse | null;
  isAdmin: boolean;
  hasRole: (role: AuthRole) => boolean;
  canLogin: boolean;
  notice: AuthNotice | null;
  login: () => void;
  logout: () => Promise<void>;
  clearNotice: () => void;
}

export const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function parseAuthError(search: string): AuthErrorCode | null {
  const params = new URLSearchParams(search);
  const value = params.get(AUTH_ERROR_QUERY_PARAM);
  if (value === null) {
    return null;
  }
  return (AUTH_ERROR_CODES as readonly string[]).includes(value)
    ? (value as AuthErrorCode)
    : 'login_failed';
}

export interface AuthProviderProps {
  children: ReactNode;
  redirect?: (url: string) => void;
}

export function AuthProvider({
  children,
  redirect = (url) => window.location.assign(url),
}: AuthProviderProps) {
  const { isConnected } = useConnection();
  const { addNotification } = useNotifications();
  const location = useLocation();
  const navigate = useNavigate();

  const [status, setStatus] = useState<AuthStatus>('loading');
  const [user, setUser] = useState<CurrentUserResponse | null>(null);
  const [authInfo, setAuthInfo] = useState<AuthInfoResponse | null>(null);
  const [notice, setNotice] = useState<AuthNotice | null>(() => parseAuthError(location.search));

  // Strip `?auth_error=` from the URL once read (replace, no history entry).
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (!params.has(AUTH_ERROR_QUERY_PARAM)) {
      return;
    }
    params.delete(AUTH_ERROR_QUERY_PARAM);
    const rest = params.toString();
    navigate(
      { pathname: location.pathname, search: rest ? `?${rest}` : '', hash: location.hash },
      { replace: true },
    );
  }, [location.pathname, location.search, location.hash, navigate]);

  // Fetch auth info + current user once the backend is reachable.
  useEffect(() => {
    if (!isConnected) {
      return;
    }
    let cancelled = false;

    const init = async (): Promise<void> => {
      const [infoResult, meResult] = await Promise.allSettled([
        fetch(AUTH_INFO_PATH, { credentials: 'same-origin' }),
        fetch(AUTH_ME_PATH, { credentials: 'same-origin' }),
      ]);

      let infoFailed = true;
      if (infoResult.status === 'fulfilled' && infoResult.value.ok) {
        try {
          const body = (await infoResult.value.json()) as AuthInfoResponse;
          if (!cancelled) {
            setAuthInfo(body);
          }
          infoFailed = false;
        } catch {
          if (!cancelled) {
            setAuthInfo(null);
          }
        }
      } else if (!cancelled) {
        setAuthInfo(null);
      }

      if (cancelled) {
        return;
      }

      if (meResult.status === 'rejected') {
        setStatus('unauthenticated');
        setNotice((prev) => prev ?? 'auth_unavailable');
        return;
      }

      const res = meResult.value;
      if (res.status === 200) {
        try {
          const body = (await res.json()) as CurrentUserResponse;
          if (!cancelled) {
            setUser(body);
            setStatus('authenticated');
            setNotice(null);
          }
        } catch {
          if (!cancelled) {
            setStatus('unauthenticated');
            setNotice((prev) => prev ?? 'auth_unavailable');
          }
        }
        return;
      }
      if (res.status === 401) {
        setStatus('unauthenticated');
        if (infoFailed) {
          setNotice((prev) => prev ?? 'auth_unavailable');
        }
        return;
      }
      if (res.status === 403) {
        setStatus('denied');
        return;
      }
      setStatus('unauthenticated');
      setNotice((prev) => prev ?? 'auth_unavailable');
    };

    void init();
    return () => {
      cancelled = true;
    };
  }, [isConnected]);

  // Auto-logout timer when the session's `expiresAt` is reached.
  useEffect(() => {
    if (!user) {
      return;
    }
    const ms = Date.parse(user.expiresAt) - Date.now();
    if (!Number.isFinite(ms) || ms > MAX_TIMER_MS) {
      return;
    }
    const timer = setTimeout(
      () => {
        setUser(null);
        setStatus('unauthenticated');
        setNotice('session_expired');
      },
      Math.max(ms, 0),
    );
    return () => clearTimeout(timer);
  }, [user]);

  const login = useCallback(() => {
    if (authInfo) {
      redirect(authInfo.oauthLoginUrl);
    }
  }, [authInfo, redirect]);

  const logout = useCallback(async () => {
    let res: Response;
    try {
      res = await fetch(AUTH_LOGOUT_PATH, { method: 'POST', credentials: 'same-origin' });
    } catch {
      addNotification({
        variant: 'danger',
        title: 'Log out failed',
        description: 'The server could not be reached. Try again.',
      });
      return;
    }
    if (!res.ok) {
      addNotification({
        variant: 'danger',
        title: 'Log out failed',
        description: `The server answered HTTP ${res.status}. Try again.`,
      });
      return;
    }
    let body: LogoutResponse | undefined;
    try {
      body = (await res.json()) as LogoutResponse;
    } catch {
      body = undefined;
    }
    setUser(null);
    setStatus('unauthenticated');
    setNotice(null);
    if (body?.endSessionUrl) {
      redirect(body.endSessionUrl);
    }
  }, [addNotification, redirect]);

  const clearNotice = useCallback(() => setNotice(null), []);

  const hasRole = useCallback((role: AuthRole) => user?.roles.includes(role) ?? false, [user]);

  const value: AuthContextValue = {
    status,
    isLoading: status === 'loading',
    isAuthenticated: status === 'authenticated',
    user,
    isAdmin: user?.roles.includes('admin') ?? false,
    hasRole,
    canLogin: authInfo !== null,
    notice,
    login,
    logout,
    clearNotice,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
