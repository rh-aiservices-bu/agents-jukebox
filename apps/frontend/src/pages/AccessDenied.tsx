/**
 * Access denied (#75) — two cases: `fullPage` (session-level, me 403;
 * sardeenz `pages/AccessDenied.tsx` shape) and the default section variant
 * (role-level, rendered inside the shell by `ProtectedRoute`).
 */
import {
  Button,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  Page,
  PageSection,
} from '@patternfly/react-core';
import LockIcon from '@patternfly/react-icons/dist/esm/icons/lock-icon';
import { useNavigate } from 'react-router';
import { BrandMasthead } from '../components/AppBrand';
import { useAuth } from '../contexts/AuthContext';
import { DEFAULT_ROUTE } from '../routes';

export function AccessDenied({ fullPage = false }: { fullPage?: boolean }) {
  const { logout } = useAuth();
  const navigate = useNavigate();

  const body = fullPage ? (
    <EmptyState titleText="Access denied" headingLevel="h2" icon={LockIcon} status="danger">
      <EmptyStateBody>
        Your account is not in a group allowed to use agents-jukebox. Ask an administrator of this
        console to add you, then log in again.
      </EmptyStateBody>
      <EmptyStateFooter>
        <EmptyStateActions>
          <Button variant="primary" onClick={() => void logout()}>
            Log out
          </Button>
        </EmptyStateActions>
      </EmptyStateFooter>
    </EmptyState>
  ) : (
    <EmptyState titleText="Access denied" headingLevel="h2" icon={LockIcon} status="danger">
      <EmptyStateBody>This page requires the administrator role.</EmptyStateBody>
      <EmptyStateFooter>
        <EmptyStateActions>
          <Button variant="primary" onClick={() => navigate(DEFAULT_ROUTE)}>
            Go to Agents
          </Button>
        </EmptyStateActions>
      </EmptyStateFooter>
    </EmptyState>
  );

  if (fullPage) {
    return (
      <Page masthead={<BrandMasthead />}>
        <PageSection isFilled>{body}</PageSection>
      </Page>
    );
  }

  return <PageSection isFilled>{body}</PageSection>;
}
