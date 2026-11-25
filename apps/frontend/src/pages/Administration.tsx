/**
 * Administration (#75; #90 fills it with the harness catalog; #91 adds the
 * global network policy; #94 adds the quotas section; #92 adds the shared
 * provider/volume registries) — admin-only page. The shell (masthead, nav,
 * route guard) lives in `App.tsx`.
 */
import { PageSection, Title } from '@patternfly/react-core';
import { AdvisorIndicator } from '../components/AdvisorIndicator';
import { GlobalNetworkPolicySection } from '../components/GlobalNetworkPolicySection';
import { HarnessCatalogSection } from '../components/HarnessCatalogSection';
import { KeptVolumesSection } from '../components/KeptVolumesSection';
import { QuotasSection } from '../components/QuotasSection';
import { SharedProvidersSection } from '../components/SharedProvidersSection';
import { SharedVolumesSection } from '../components/SharedVolumesSection';

export function Administration() {
  return (
    <>
      <PageSection>
        <Title headingLevel="h2">Administration</Title>
      </PageSection>
      <PageSection isFilled>
        <HarnessCatalogSection />
      </PageSection>
      {/* #92 — the shared provider/volume registries, between the catalog
          and the policy/quotas sections. */}
      <PageSection isFilled>
        <SharedProvidersSection />
      </PageSection>
      <PageSection isFilled>
        <SharedVolumesSection />
      </PageSection>
      <PageSection>
        <AdvisorIndicator />
        <GlobalNetworkPolicySection />
        <QuotasSection />
        {/* #143 — every owner's kept volumes: list + by-name purge. */}
        <KeptVolumesSection mode="admin" />
      </PageSection>
    </>
  );
}
