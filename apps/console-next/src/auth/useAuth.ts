/**
 * Auth for console-next (#522). The session is the console's host-only
 * `aj_session` cookie; nothing is stored client-side (invariant 9). The SPA
 * bootstraps from `GET /api/auth/me` and `GET /api/auth/info` with plain
 * `fetch` — a 401 here is the normal signed-out path, never the
 * `auth:unauthorized` event that ends an established session.
 *
 * Login has no callback route in this SPA: the backend finishes the code
 * flow and lands on the console's `/`. The accepted workaround is a named
 * popup on `authInfo.oauthLoginUrl`, a 1 s poll of `/api/auth/me` (plus a
 * window-focus read), and closing the popup when the cookie is set. A
 * blocked popup surfaces the manual link instead; a top-window navigation is
 * never used.
 */

import {
  AUTH_GROUP_REQUIRED_EVENT,
  AUTH_UNAUTHORIZED_EVENT,
} from '@agents-jukebox/client-logic/api';
import {
  AUTH_ERROR_CHANNEL,
  type AuthInfoResponse,
  type CurrentUserResponse,
  type LogoutResponse,
} from '@agents-jukebox/shared';
import { useCallback, useEffect, useRef, useState } from 'react';

export const AUTH_INFO_PATH = '/api/auth/info';
export const AUTH_ME_PATH = '/api/auth/me';
export const AUTH_LOGOUT_PATH = '/api/auth/logout';
export const SIGN_IN_POLL_MS = 1_000;
export const SIGN_IN_MAX_MS = 5 * 60 * 1_000;
const POPUP_NAME = 'aj-next-signin';

export type AuthStatus = 'loading' | 'signed-out' | 'signed-in';
export type AuthNotice = 'auth_unavailable' | 'group_required';

export interface AuthState {
  status: AuthStatus;
  user: CurrentUserResponse | null;
  authInfo: AuthInfoResponse | null;
  notice: AuthNotice | null;
  /** The popup was blocked; the sign-in screen shows the manual link. */
  popupBlocked: boolean;
  /** The popup is open and the poll is running. */
  waiting: boolean;
  signIn: () => void;
  signOut: () => Promise<void>;
}

async function readMe(): Promise<CurrentUserResponse | null | 'group_required'> {
  const response = await fetch(AUTH_ME_PATH, {
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (response.status === 401) {
    return null;
  }
  // #627 — a 403 on /me is only ever the allowed-groups refusal.
  if (response.status === 403) {
    return 'group_required';
  }
  if (!response.ok) {
    throw new Error(`me: HTTP ${response.status}`);
  }
  return (await response.json()) as CurrentUserResponse;
}

export function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

export function useAuth(): AuthState {
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [user, setUser] = useState<CurrentUserResponse | null>(null);
  const [authInfo, setAuthInfo] = useState<AuthInfoResponse | null>(null);
  const [notice, setNotice] = useState<AuthNotice | null>(null);
  const [popupBlocked, setPopupBlocked] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const statusRef = useRef<AuthStatus>('loading');
  statusRef.current = status;

  // Bootstrap: one me read and one info read; either failure leaves the
  // sign-in screen with the fixed unavailable copy (never a raw error).
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const me = await readMe();
        if (cancelled) return;
        if (me === 'group_required') {
          setStatus('signed-out');
          setNotice('group_required');
        } else if (me !== null) {
          setUser(me);
          setStatus('signed-in');
        } else {
          setStatus('signed-out');
        }
      } catch {
        if (!cancelled) {
          setStatus('signed-out');
          setNotice('auth_unavailable');
        }
      }
      try {
        const response = await fetch(AUTH_INFO_PATH, {
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (!response.ok) {
          throw new Error(`info: HTTP ${response.status}`);
        }
        const info = (await response.json()) as AuthInfoResponse;
        if (!cancelled) setAuthInfo(info);
      } catch {
        if (!cancelled) setNotice('auth_unavailable');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Any 401 from an established session ends it here, exactly like the
  // classic console: the user lands back on the sign-in screen.
  useEffect(() => {
    const onUnauthorized = (): void => {
      if (statusRef.current !== 'signed-in') return;
      setUser(null);
      setStatus('signed-out');
      setWaiting(false);
    };
    window.addEventListener(AUTH_UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(AUTH_UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  // #627 — the allowed-groups setting now refuses this person mid-session.
  useEffect(() => {
    const onGroupRequired = (): void => {
      if (statusRef.current !== 'signed-in') return;
      setUser(null);
      setStatus('signed-out');
      setNotice('group_required');
      setWaiting(false);
    };
    window.addEventListener(AUTH_GROUP_REQUIRED_EVENT, onGroupRequired);
    return () => window.removeEventListener(AUTH_GROUP_REQUIRED_EVENT, onGroupRequired);
  }, []);

  // The popup poll: one read per second plus a read on focus, closing the
  // popup on success. It stops on unmount, on a successful read, and after
  // the five-minute bound.
  const pollCleanup = useRef<(() => void) | null>(null);
  const stopPolling = useCallback(() => {
    pollCleanup.current?.();
    pollCleanup.current = null;
    setWaiting(false);
  }, []);

  useEffect(() => () => pollCleanup.current?.(), []);

  // #627 — a refused callback lands the popup on the classic console, which
  // posts the code here. Pages under /apps share the origin, so a message is
  // untrusted: only the exact `group_required` value is acted on, and it only
  // ever selects the fixed notice.
  useEffect(() => {
    if (status !== 'signed-out' || typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(AUTH_ERROR_CHANNEL);
    channel.onmessage = (event: MessageEvent): void => {
      if (event.data !== 'group_required') return;
      stopPolling(); // closes the popup
      setPopupBlocked(false);
      setNotice('group_required');
    };
    return () => channel.close();
  }, [status, stopPolling]);

  const signIn = useCallback(() => {
    if (authInfo === null) {
      setNotice('auth_unavailable');
      return;
    }
    setNotice(null);
    setPopupBlocked(false);
    const popup = window.open(authInfo.oauthLoginUrl, POPUP_NAME, 'popup,width=520,height=640');
    if (popup === null) {
      setPopupBlocked(true);
      return;
    }
    stopPolling();
    setWaiting(true);
    const startedAt = Date.now();
    let lastRead: 'refused' | 'other' = 'other';
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | undefined;

    const cleanup = (): void => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      popup.close();
    };
    pollCleanup.current = cleanup;

    const check = async (): Promise<void> => {
      if (stopped) return;
      if (Date.now() - startedAt > SIGN_IN_MAX_MS) {
        cleanup();
        setWaiting(false);
        if (lastRead === 'refused') {
          setNotice('group_required');
        } else {
          setPopupBlocked(true);
        }
        return;
      }
      try {
        const me = await readMe();
        if (stopped) return;
        // A 403 from /me is NOT a reason to stop: a stale refused cookie
        // answers 403 until the new sign-in replaces it, so stopping here
        // would close the popup on someone just added to the group. The
        // refusal itself arrives on the auth-error channel above.
        lastRead = me === 'group_required' ? 'refused' : 'other';
        if (me === null || me === 'group_required') return;
        cleanup();
        setUser(me);
        setStatus('signed-in');
        setWaiting(false);
      } catch {
        // A transient read failure keeps the poll running; the bound ends it.
      }
    };
    const onFocus = (): void => {
      void check();
    };
    timer = setInterval(() => {
      void check();
    }, SIGN_IN_POLL_MS);
    window.addEventListener('focus', onFocus);
  }, [authInfo, stopPolling]);

  const signOut = useCallback(async (): Promise<void> => {
    stopPolling();
    let response: Response;
    try {
      response = await fetch(AUTH_LOGOUT_PATH, { method: 'POST', credentials: 'same-origin' });
    } catch {
      return;
    }
    if (!response.ok) {
      return;
    }
    let body: LogoutResponse | undefined;
    try {
      body = (await response.json()) as LogoutResponse;
    } catch {
      body = undefined;
    }
    setUser(null);
    setStatus('signed-out');
    setNotice(null);
    if (body?.endSessionUrl !== undefined && isHttpUrl(body.endSessionUrl)) {
      window.location.assign(body.endSessionUrl);
    }
  }, [stopPolling]);

  return { status, user, authInfo, notice, popupBlocked, waiting, signIn, signOut };
}
