/** The signed-out screen (#522): the popup flow explained, one primary
 *  action, the manual link, and the fixed unavailable copy. No credential
 *  fields — the backend owns the code flow. */
import type { AuthInfoResponse } from '@agents-jukebox/shared';
import type { ReactElement } from 'react';
import type { AuthNotice } from './useAuth';

export interface SignInProps {
  authInfo: AuthInfoResponse | null;
  notice: AuthNotice | null;
  popupBlocked: boolean;
  waiting: boolean;
  onSignIn: () => void;
  onSignOut: () => void;
}

export function SignIn(props: SignInProps): ReactElement {
  const { authInfo, notice, popupBlocked, waiting, onSignIn, onSignOut } = props;
  const unavailable = notice === 'auth_unavailable' || authInfo === null;
  return (
    <main className="signin">
      <div className="signin-card">
        <h1>Jukebox Next</h1>
        {unavailable ? (
          <p role="alert">
            Sign-in is unavailable right now — the console could not read its authentication
            configuration. Try again after the console is ready.
          </p>
        ) : (
          <>
            {notice === 'group_required' ? (
              <>
                <p role="alert">
                  Your account is not in a group allowed to use Jukebox Next. Ask an administrator
                  of this console to add you, or sign in with another account.
                </p>
                <div className="signin-actions">
                  <button type="button" className="btn btn-quiet" onClick={onSignOut}>
                    Sign in with another account
                  </button>
                </div>
              </>
            ) : null}
            <p>
              Sign in with your console account. The sign-in page opens in a separate tab; this tab
              continues on its own once the session cookie is set. Already signed in to the classic
              console? This tab picks that session up.
            </p>
            <div className="signin-actions">
              <button type="button" className="btn btn-primary" onClick={onSignIn}>
                Sign in
              </button>
              <a
                className="signin-link"
                href={authInfo.oauthLoginUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                or open the sign-in page
              </a>
            </div>
            {waiting ? (
              <p className="signin-wait" role="status">
                Waiting for sign-in to finish…
              </p>
            ) : null}
            {popupBlocked ? (
              <p className="signin-wait" role="status">
                Your browser blocked the sign-in tab. Use the link above; this page continues when
                the session is ready.
              </p>
            ) : null}
          </>
        )}
      </div>
    </main>
  );
}
