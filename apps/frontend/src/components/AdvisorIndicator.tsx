/**
 * The policy advisor indicator (#112 slice b, riding #93) — the
 * Administration page's static copy about the gateway-wide advisor
 * configuration. The advisor is enabled gateway-wide with manual approval
 * (ADR-012 § Amendment 2026-10-22, decision b); the in-sandbox HTTP surface
 * is a 0.1.6+ expectation and is absent on 0.1.5 (ADR-012 § Amendment
 * 2026-11-02), so this renders the documented operator configuration —
 * there is no live advisor read on 0.1.5.
 */
import {
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Content,
  ContentVariants,
} from '@patternfly/react-core';

export function AdvisorIndicator() {
  return (
    <Card aria-label="Policy advisor status">
      <CardHeader>
        <CardTitle>Policy advisor</CardTitle>
      </CardHeader>
      <CardBody>
        <Content component={ContentVariants.p}>
          The policy advisor is on: agents may ask for network access; every proposal needs manual
          approval.
        </Content>
        <Content component={ContentVariants.small}>
          Proposals appear in each agent&apos;s pending network requests for review. On the current
          gateway release the in-sandbox advisor endpoint is not yet available; the configuration
          above reflects the gateway-wide setting.
        </Content>
      </CardBody>
    </Card>
  );
}
