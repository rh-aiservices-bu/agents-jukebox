/**
 * Administration (#75) — admin-only empty page; the harness catalog and
 * platform settings arrive in later milestones.
 */
import { EmptyState, EmptyStateBody, PageSection, Title } from '@patternfly/react-core';
import CogIcon from '@patternfly/react-icons/dist/esm/icons/cog-icon';

export function Administration() {
  return (
    <>
      <PageSection>
        <Title headingLevel="h2">Administration</Title>
      </PageSection>
      <PageSection isFilled>
        <EmptyState titleText="Nothing to administer yet" headingLevel="h3" icon={CogIcon}>
          <EmptyStateBody>
            The harness catalog and platform settings will appear here.
          </EmptyStateBody>
        </EmptyState>
      </PageSection>
    </>
  );
}
