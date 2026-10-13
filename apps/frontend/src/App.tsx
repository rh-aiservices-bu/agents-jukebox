import { Page, PageSection, Title } from '@patternfly/react-core';

import { Terminal } from './term/Terminal';

const TERMINAL_ROUTE_PATTERN = /^\/terminal\/([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)$/;
const TERMINAL_NAME_MAX_LENGTH = 63;

export function App() {
  const name = window.location.pathname.match(TERMINAL_ROUTE_PATTERN)?.[1];
  if (name !== undefined && name.length <= TERMINAL_NAME_MAX_LENGTH) {
    const wsProtocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const wsUrl = `${wsProtocol}://${window.location.host}/term/${name}`;
    return <Terminal sandboxName={name} wsUrl={wsUrl} />;
  }
  return (
    <Page>
      <PageSection>
        <Title headingLevel="h1">agents-jukebox</Title>
      </PageSection>
    </Page>
  );
}
