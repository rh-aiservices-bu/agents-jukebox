/**
 * NotFound (#75) — rendered for any unmatched path inside the shell.
 */
import {
  Button,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  PageSection,
} from '@patternfly/react-core';
import ExclamationTriangleIcon from '@patternfly/react-icons/dist/esm/icons/exclamation-triangle-icon';
import { useNavigate } from 'react-router';
import { DEFAULT_ROUTE } from '../routes';

export function NotFound() {
  const navigate = useNavigate();
  return (
    <PageSection isFilled>
      <EmptyState titleText="Page not found" headingLevel="h2" icon={ExclamationTriangleIcon}>
        <EmptyStateBody>The page you requested does not exist.</EmptyStateBody>
        <EmptyStateFooter>
          <EmptyStateActions>
            <Button variant="primary" onClick={() => navigate(DEFAULT_ROUTE)}>
              Go to Agents
            </Button>
          </EmptyStateActions>
        </EmptyStateFooter>
      </EmptyState>
    </PageSection>
  );
}
