/**
 * Agents (#75) — empty state; agent creation arrives in 8.6.
 */
import {
  Button,
  EmptyState,
  EmptyStateActions,
  EmptyStateBody,
  EmptyStateFooter,
  PageSection,
  Title,
} from '@patternfly/react-core';
import CubesIcon from '@patternfly/react-icons/dist/esm/icons/cubes-icon';

export function Agents() {
  return (
    <>
      <PageSection>
        <Title headingLevel="h2">Agents</Title>
      </PageSection>
      <PageSection isFilled>
        <EmptyState titleText="No agents yet" headingLevel="h3" icon={CubesIcon}>
          <EmptyStateBody>
            Agents you create or that are shared with you will appear here.
          </EmptyStateBody>
          <EmptyStateFooter>
            <EmptyStateActions>
              <Button variant="primary" isDisabled>
                Create agent
              </Button>
            </EmptyStateActions>
          </EmptyStateFooter>
        </EmptyState>
      </PageSection>
    </>
  );
}
