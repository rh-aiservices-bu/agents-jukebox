/**
 * Login (#75) — OAuth-only (port of sardeenz `pages/Login.tsx`'s OAuth
 * branch). No brand image, no footer list, no raw PF class string button.
 */
import { Alert, Button, LoginPage } from '@patternfly/react-core';
import type { AuthNotice } from '../contexts/AuthContext';
import { useAuth } from '../contexts/AuthContext';

export const AUTH_NOTICE_MESSAGES: Record<
  AuthNotice,
  { variant: 'danger' | 'info'; title: string }
> = {
  idp_unavailable: {
    variant: 'danger',
    title: 'The identity provider is unavailable. Try again later.',
  },
  provider_error: { variant: 'danger', title: 'The identity provider refused the sign-in.' },
  invalid_callback: {
    variant: 'danger',
    title: 'The sign-in response was incomplete. Try again.',
  },
  state_mismatch: {
    variant: 'danger',
    title: 'The sign-in request could not be verified. Try again.',
  },
  state_expired: { variant: 'danger', title: 'The sign-in request expired. Try again.' },
  login_failed: { variant: 'danger', title: 'Sign-in failed. Try again.' },
  session_too_large: {
    variant: 'danger',
    title: 'Your account belongs to too many groups to start a session. Contact an administrator.',
  },
  group_required: {
    variant: 'danger',
    title:
      'Your account is not in a group allowed to use agents-jukebox. Ask an administrator of this console to add you, or log in with another account.',
  },
  session_expired: { variant: 'info', title: 'Your session expired. Log in again.' },
  auth_unavailable: {
    variant: 'danger',
    title: 'The sign-in service is unavailable. Try again later.',
  },
};

export function Login() {
  const { notice, canLogin, login, logout } = useAuth();
  const message = notice ? AUTH_NOTICE_MESSAGES[notice] : null;

  return (
    <LoginPage
      loginTitle="Log in to agents-jukebox"
      loginSubtitle="Use your organization account to create, share and work with AI agents."
    >
      {message && <Alert isInline isLiveRegion variant={message.variant} title={message.title} />}
      <Button variant="primary" isBlock onClick={login} isDisabled={!canLogin}>
        Log in with SSO
      </Button>
      {notice === 'group_required' && (
        <Button variant="secondary" isBlock onClick={() => void logout()}>
          Log in with another account
        </Button>
      )}
    </LoginPage>
  );
}
