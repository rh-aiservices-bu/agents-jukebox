/**
 * Administration (#75; #90 fills it with the harness catalog) — admin-only
 * page. The shell (masthead, nav, route guard) lives in `App.tsx`; later M10
 * items append their own sections below the catalog.
 */
import { PageSection, Title } from '@patternfly/react-core';
import { HarnessCatalogSection } from '../components/HarnessCatalogSection';

export function Administration() {
  return (
    <>
      <PageSection>
        <Title headingLevel="h2">Administration</Title>
      </PageSection>
      <PageSection isFilled>
        <HarnessCatalogSection />
      </PageSection>
    </>
  );
}
