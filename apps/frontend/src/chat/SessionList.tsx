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
  Content,
  ContentVariants,
  EmptyState,
  EmptyStateBody,
  EmptyStateVariant,
  Flex,
  FlexItem,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
  Title,
} from '@patternfly/react-core';
import { type ReactElement, useState } from 'react';

export interface SessionListProps {
  sessions: readonly SessionSummary[];
  selectedId?: string;
  loading: boolean;
  /** Already mapped to fixed copy by the caller. */
  error?: string;
  /** A failed delete's mapped copy, rendered above the list. */
  actionError?: string;
  creating: boolean;
  /** The session whose DELETE is in flight: its row and confirm are disabled. */
  deletingId?: string;
  /** Owner only (#362): shared users and non-owner admins get no Delete
   *  control. The backend remains the gate. */
  canDelete: boolean;
  onSelect(sessionId: string): void;
  onCreate(): void;
  onRetry(): void;
  onDelete(sessionId: string): void;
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
  actionError,
  creating,
  deletingId,
  canDelete,
  onSelect,
  onCreate,
  onRetry,
  onDelete,
}: SessionListProps): ReactElement {
  const [confirming, setConfirming] = useState<SessionSummary | undefined>(undefined);
  const confirmingLabel = confirming === undefined ? '' : confirming.title || 'Untitled session';
  const confirmingDeleting = confirming !== undefined && deletingId === confirming.id;
  return (
    <>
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
        {actionError !== undefined ? (
          <Alert variant="danger" isInline isLiveRegion title={actionError} />
        ) : null}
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
                  <li key={session.id} className="aj-session-row">
                    <Button
                      variant="link"
                      isInline
                      className="aj-session-link"
                      title={session.title === '' ? undefined : session.title}
                      aria-current={session.id === selectedId ? 'page' : undefined}
                      onClick={() => onSelect(session.id)}
                    >
                      <span className="aj-session-title">
                        {session.title || 'Untitled session'}
                      </span>
                      {session.state === 'ended' ? <Label isCompact>Ended</Label> : null}
                      <time
                        dateTime={session.lastEventAt ?? session.createdAt}
                        className="aj-session-activity"
                      >
                        {formatSessionActivity(session)}
                      </time>
                    </Button>
                    {canDelete ? (
                      <Button
                        variant="link"
                        isDanger
                        className="aj-session-delete"
                        aria-label={`Delete session ${session.title || 'Untitled session'}`}
                        isDisabled={deletingId === session.id}
                        onClick={() => setConfirming(session)}
                      >
                        Delete
                      </Button>
                    ) : null}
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
      <Modal
        variant="small"
        isOpen={confirming !== undefined}
        onClose={() => setConfirming(undefined)}
        aria-labelledby="delete-session-title"
        elementToFocus="#delete-session-cancel"
      >
        <ModalHeader
          title="Delete session?"
          labelId="delete-session-title"
          titleIconVariant="warning"
        />
        <ModalBody>
          <Content component={ContentVariants.p}>
            This deletes {confirmingLabel} and its conversation history. It cannot be undone.
          </Content>
        </ModalBody>
        <ModalFooter>
          <Button
            variant="danger"
            isLoading={confirmingDeleting}
            isDisabled={confirmingDeleting}
            onClick={() => {
              const target = confirming;
              if (target !== undefined) onDelete(target.id);
              setConfirming(undefined);
            }}
          >
            Delete
          </Button>
          <Button
            id="delete-session-cancel"
            variant="link"
            onClick={() => setConfirming(undefined)}
          >
            Cancel
          </Button>
        </ModalFooter>
      </Modal>
    </>
  );
}
