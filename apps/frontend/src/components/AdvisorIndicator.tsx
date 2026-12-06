/**
 * The policy advisor indicator (#112 slice b, riding #93) — the
 * Administration page's static copy about the gateway-wide advisor
 * configuration. The advisor is enabled gateway-wide with manual approval
 * through two gateway-global settings (ADR-012 § Amendment 2026-12-03): on
 * 0.1.11 `policy.local` answers 200 inside a console-created agent sandbox,
 * and denied egress plus advisor proposals arrive as pending chunks that
 * `manual` holds until a user decides. The in-sandbox guide files
 * (`/etc/openshell/**`, `/AGENTS.md`) are not installed on this gateway
 * (issue #335; upstream #3698) — the copy says so and links the issue.
 * There is no live advisor read here.
 *
 * The approval sentence is advisor-scoped on purpose: agent-controlled app
 * code served under `/apps/:agentId/` runs on the console origin and can
 * call `/api/*` with the viewing user's session (ADR-012 § Amendment
 * 2026-11-30, accepted 0.6.0 limitation), so the card must not claim an
 * unqualified "an agent can never approve its own request" — an app served
 * under `/apps/` could reach the approve route with whatever user has it
 * open. What is true, and what the copy states, is the manual-only decision
 * and the absence of any in-sandbox approval path.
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
          approval, and the advisor gives an agent no way to approve its own request.
        </Content>
        <Content component={ContentVariants.small}>
          Proposals appear in each agent&apos;s pending network requests with the agent&apos;s
          justification and stay pending until a user approves or rejects them. Approving a denial
          draft is what opens a host; a proposal sent through the in-sandbox API is recorded but
          does not take effect yet (upstream ai-openshell/openshell#6212). The in-sandbox advisor
          guide is not installed on this gateway (issue{' '}
          <Content
            component={ContentVariants.a}
            href="https://github.com/rh-aiservices-bu/agents-jukebox/issues/335"
            target="_blank"
            rel="noreferrer"
          >
            #335
          </Content>
          ); the advisor endpoint itself works inside a console-created agent sandbox.
        </Content>
      </CardBody>
    </Card>
  );
}
