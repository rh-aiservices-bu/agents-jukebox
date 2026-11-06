/**
 * Administration (#75; #90 fills it with the harness catalog; #91 adds the
 * global network policy; #94 adds the quotas section) — admin-only page.
 * The shell (masthead, nav, route guard) lives in `App.tsx`; later M10
 * items append their own sections below.
 */
import { PageSection, Title } from '@patternfly/react-core';
import { AdvisorIndicator } from '../components/AdvisorIndicator';
import { GlobalNetworkPolicySection } from '../components/GlobalNetworkPolicySection';
import { HarnessCatalogSection } from '../components/HarnessCatalogSection';
import { QuotasSection } from '../components/QuotasSection';

export function Administration() {
  return (
    <>
      <PageSection>
        <Title headingLevel="h2">Administration</Title>
      </PageSection>
      <PageSection isFilled>
        <HarnessCatalogSection />
      </PageSection>
      <PageSection>
        <AdvisorIndicator />
        <GlobalNetworkPolicySection />
        <QuotasSection />
      </PageSection>
    </>
  );
}
