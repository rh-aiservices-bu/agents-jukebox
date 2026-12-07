/**
 * The session switcher (#362, M24; redesigned). One presentational component
 * for two placements: the desktop rail (`variant="rail"`) and the narrow
 * drawer (`variant="drawer"`). `Chat` owns the fetch, the selected id and the
 * errors, so nothing here touches the network, auth or storage.
 *
 * Each row is a full-width selectable button with the title, relative activity
 * and state; the destructive action lives in a kebab menu with a confirmation,
 * never as a second inline control competing with the title. The title is
 * content-derived metadata: it renders as text only (never Markdown or HTML),
 * the visible line is CSS-truncated and the full stored title rides the
 * button's `title` attribute.
 */
import type { SessionSummary } from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  Content,
  ContentVariants,
  Dropdown,
  DropdownItem,
  DropdownList,
  EmptyState,
  EmptyStateBody,
  EmptyStateVariant,
  Flex,
  FlexItem,
  Label,
  MenuToggle,
  type MenuToggleElement,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
  Title,
} from '@patternfly/react-core';
import EllipsisVIcon from '@patternfly/react-icons/dist/esm/icons/ellipsis-v-icon';
import PlusIcon from '@patternfly/react-icons/dist/esm/icons/plus-icon';
import TimesIcon from '@patternfly/react-icons/dist/esm/icons/times-icon';
import { type ReactElement, useState } from 'react';

export interface SessionListProps {
  sessions: SessionSummary[];
  selectedId?: string;
  loading: boolean;
  error?: string;
  actionError?: string;
  creating: boolean;
  deletingId?: string;
  canDelete: boolean;
  /** `rail` is the desktop column; `drawer` fills the narrow session drawer. */
  variant?: 'rail' | 'drawer';
  /** Present in the drawer: closes it from the switcher header. */
  onClose?: () => void;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onRetry: () => void;
  onDelete: (id: string) => void;
}

function activity(session: SessionSummary): { iso: string; date: Date } | undefined {
  const iso = session.lastEventAt ?? session.createdAt;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? undefined : { iso, date };
}

/** Locale-relative activity: '2m ago', 'yesterday', or a short date. */
export function formatSessionActivity(session: SessionSummary): string {
  const value = activity(session);
  if (value === undefined) {
    return '';
  }
  const minutes = Math.floor((Date.now() - value.date.getTime()) / 60_000);
  if (minutes < 1) {
    return 'Just now';
  }
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  if (days === 1) {
    return 'Yesterday';
  }
  if (days < 7) {
    return `${days}d ago`;
  }
  return value.date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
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
  variant = 'rail',
  onClose,
  onSelect,
  onCreate,
  onRetry,
  onDelete,
}: SessionListProps): ReactElement {
  const [confirming, setConfirming] = useState<SessionSummary | undefined>(undefined);
  const [openMenuId, setOpenMenuId] = useState<string | undefined>(undefined);
  const confirmingLabel = confirming === undefined ? '' : confirming.title || 'Untitled session';
  const confirmingDeleting = confirming !== undefined && deletingId === confirming.id;
  return (
    <>
      <nav aria-label="Sessions" className={`aj-session-nav aj-session-nav-${variant}`}>
        <Flex
          className="aj-session-head"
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
            <Flex
              spaceItems={{ default: 'spaceItemsXs' }}
              alignItems={{ default: 'alignItemsCenter' }}
            >
              <FlexItem>
                <Button
                  variant="secondary"
                  size="sm"
                  aria-label="New session"
                  icon={<PlusIcon />}
                  isDisabled={creating}
                  onClick={onCreate}
                >
                  New
                </Button>
              </FlexItem>
              {onClose === undefined ? null : (
                <FlexItem>
                  <Button
                    variant="plain"
                    aria-label="Close sessions"
                    icon={<TimesIcon />}
                    onClick={onClose}
                  />
                </FlexItem>
              )}
            </Flex>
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
                {sessions.map((session) => {
                  const selected = session.id === selectedId;
                  const value = activity(session);
                  const title = session.title || 'Untitled session';
                  const deleting = deletingId === session.id;
                  return (
                    <li
                      key={session.id}
                      className={`aj-session-row${selected ? ' aj-session-row-selected' : ''}`}
                    >
                      <Button
                        variant="plain"
                        isInline
                        className="aj-session-link"
                        title={session.title === '' ? undefined : session.title}
                        aria-current={selected ? 'page' : undefined}
                        onClick={() => onSelect(session.id)}
                      >
                        <span className="aj-session-title">{title}</span>
                        <span className="aj-session-meta">
                          {session.state === 'ended' ? <Label isCompact>Ended</Label> : null}
                          {value === undefined ? null : (
                            <time
                              dateTime={value.iso}
                              title={value.date.toLocaleString()}
                              className="aj-session-activity"
                            >
                              {formatSessionActivity(session)}
                            </time>
                          )}
                        </span>
                      </Button>
                      {canDelete ? (
                        <Dropdown
                          isOpen={openMenuId === session.id}
                          onOpenChange={(open) => setOpenMenuId(open ? session.id : undefined)}
                          toggle={(toggleRef: React.Ref<MenuToggleElement>) => (
                            <MenuToggle
                              ref={toggleRef}
                              variant="plain"
                              aria-label={`Session actions for ${title}`}
                              isExpanded={openMenuId === session.id}
                              isDisabled={deleting}
                              onClick={() =>
                                setOpenMenuId(openMenuId === session.id ? undefined : session.id)
                              }
                              icon={<EllipsisVIcon />}
                            />
                          )}
                        >
                          <DropdownList>
                            <DropdownItem
                              key="delete"
                              isDanger
                              isDisabled={deleting}
                              onClick={() => {
                                setOpenMenuId(undefined);
                                setConfirming(session);
                              }}
                            >
                              Delete
                            </DropdownItem>
                          </DropdownList>
                        </Dropdown>
                      ) : null}
                    </li>
                  );
                })}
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
