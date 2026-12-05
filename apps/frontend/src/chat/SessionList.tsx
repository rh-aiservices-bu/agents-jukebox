/**
 * The session sidebar (#362, M24): the agent's sessions newest-first, the
 * selected one marked, and the controls to switch or start one. Presentational
 * only — `Chat` owns the fetch, the selected id and the errors — so nothing
 * here touches the network, auth or storage.
 *
 * The title is content-derived metadata: it renders as text only (never
 * Markdown or HTML), the visible line is CSS-truncated and the full stored
 * title rides the button's `title` attribute.
 */
import type { SessionSummary } from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  EmptyState,
  EmptyStateBody,
  EmptyStateVariant,
  Flex,
  FlexItem,
  Label,
  Spinner,
  Title,
} from '@patternfly/react-core';
import type { ReactElement } from 'react';

export interface SessionListProps {
  sessions: readonly SessionSummary[];
  selectedId?: string;
  loading: boolean;
  /** Already mapped to fixed copy by the caller. */
  error?: string;
  creating: boolean;
  onSelect(sessionId: string): void;
  onCreate(): void;
  onRetry(): void;
}

/** Locale string for `lastEventAt ?? createdAt`; '' for an unparsable value. */
export function formatSessionActivity(session: SessionSummary): string {
  const raw = session.lastEventAt ?? session.createdAt;
  const time = Date.parse(raw);
  if (Number.isNaN(time)) {
    return '';
  }
  return new Date(time).toLocaleString();
}

export function SessionList({
  sessions,
  selectedId,
  loading,
  error,
  creating,
  onSelect,
  onCreate,
  onRetry,
}: SessionListProps): ReactElement {
  return (
    <nav aria-label="Sessions" className="aj-session-nav">
      <Flex
        className="pf-v6-u-mb-sm"
        justifyContent={{ default: 'justifyContentSpaceBetween' }}
        alignItems={{ default: 'alignItemsCenter' }}
        spaceItems={{ default: 'spaceItemsSm' }}
      >
        <FlexItem>
          <Title headingLevel="h2" size="md">
            Sessions
          </Title>
        </FlexItem>
        <FlexItem>
          <Button variant="secondary" isDisabled={creating} onClick={onCreate}>
            New session
          </Button>
        </FlexItem>
      </Flex>
      {loading && sessions.length === 0 ? (
        <Spinner aria-label="Loading sessions" />
      ) : (
        <>
          {error !== undefined ? (
            <>
              <Alert variant="danger" isInline isLiveRegion title={error} />
              <Button variant="link" isInline onClick={onRetry}>
                Retry
              </Button>
            </>
          ) : null}
          {sessions.length > 0 ? (
            <ul className="aj-session-list">
              {sessions.map((session) => (
                <li key={session.id}>
                  <Button
                    variant="link"
                    isInline
                    className="aj-session-link"
                    title={session.title === '' ? undefined : session.title}
                    aria-current={session.id === selectedId ? 'page' : undefined}
                    onClick={() => onSelect(session.id)}
                  >
                    <span className="aj-session-title">{session.title || 'Untitled session'}</span>
                    {session.state === 'ended' ? <Label isCompact>Ended</Label> : null}
                    <time
                      dateTime={session.lastEventAt ?? session.createdAt}
                      className="aj-session-activity"
                    >
                      {formatSessionActivity(session)}
                    </time>
                  </Button>
                </li>
              ))}
            </ul>
          ) : error === undefined ? (
            <EmptyState
              variant={EmptyStateVariant.sm}
              titleText="No sessions yet"
              headingLevel="h3"
            >
              <EmptyStateBody>Start a session to talk to this agent.</EmptyStateBody>
            </EmptyState>
          ) : null}
        </>
      )}
    </nav>
  );
}
