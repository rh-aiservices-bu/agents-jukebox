/** The auth gate (#522): loading, signed-out and signed-in states. The
 *  signed-in user object is exposed to the shell through a context so the
 *  sidebar and the workspace read one session. */
import type { CurrentUserResponse } from '@agents-jukebox/shared';
import { createContext, type ReactElement, type ReactNode, useContext } from 'react';
import { SignIn } from './SignIn';
import { type AuthNotice, useAuth } from './useAuth';

export interface SessionUser {
  user: CurrentUserResponse;
  authInfo: ReturnType<typeof useAuth>['authInfo'];
  signOut: ReturnType<typeof useAuth>['signOut'];
}

export const SessionContext = createContext<SessionUser | undefined>(undefined);

export function useSession(): SessionUser {
  const value = useContext(SessionContext);
  if (value === undefined) {
    throw new Error('useSession must be used inside AuthGate');
  }
  return value;
}

export interface AuthGateProps {
  children: ReactNode;
}

export function AuthGate({ children }: AuthGateProps): ReactElement {
  const auth = useAuth();
  if (auth.status === 'loading') {
    return (
      <main className="signin">
        <div className="signin-card">
          <p role="status">Loading the console…</p>
        </div>
      </main>
    );
  }
  if (auth.status === 'signed-out' || auth.user === null) {
    const notice: AuthNotice | null =
      auth.notice === 'auth_unavailable' ? 'auth_unavailable' : null;
    return (
      <SignIn
        authInfo={auth.authInfo}
        notice={notice}
        popupBlocked={auth.popupBlocked}
        waiting={auth.waiting}
        onSignIn={auth.signIn}
      />
    );
  }
  return (
    <SessionContext.Provider
      value={{ user: auth.user, authInfo: auth.authInfo, signOut: auth.signOut }}
    >
      {children}
    </SessionContext.Provider>
  );
}
