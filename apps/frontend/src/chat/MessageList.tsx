/**
 * The conversation pane (#359, M24): an ordered list of message, tool and
 * permission items with a single polite live region for new agent messages
 * and a pinned autoscroll (scrolling up unpins; returning to the bottom
 * pins again). The permission item is the #360 placeholder — read-only, no
 * decision controls. The working indicator lives here because it closes the
 * list.
 */

import type { PermissionOption } from '@agents-jukebox/shared';
import {
  Alert,
  Content,
  ContentVariants,
  EmptyState,
  EmptyStateBody,
  Flex,
  Label,
  Spinner,
} from '@patternfly/react-core';
import { type ReactElement, useEffect, useRef } from 'react';
import { Message } from './Message';
import { ToolActivity } from './ToolActivity';
import type { ChatItem, ChatPermissionItem } from './viewModel';

const DECISION_TEXT: Record<PermissionOption, string> = {
  allow_once: 'Allowed once',
  allow_session: 'Allowed for this session',
  deny: 'Denied',
};

// #360 replaces this placeholder with the decision controls. Until then the
// item is read-only: an unanswered request says it cannot be answered here.
function PermissionPlaceholder({ item }: { item: ChatPermissionItem }): ReactElement {
  if (item.state === 'requested') {
    return (
      <Alert variant="info" isInline title="The agent is waiting for approval">
        {item.description !== undefined ? (
          <Content component={ContentVariants.p}>{item.description}</Content>
        ) : null}
        <Content component={ContentVariants.p}>This request cannot be answered here yet.</Content>
      </Alert>
    );
  }
  if (item.state === 'decided') {
    const decision = item.decision;
    return (
      <Label color={decision === 'deny' ? 'red' : decision === undefined ? 'grey' : 'green'}>
        {decision === undefined ? 'Decided' : DECISION_TEXT[decision]}
      </Label>
    );
  }
  return <Label color="grey">Expired</Label>;
}

function ChatItemView({ item }: { item: ChatItem }): ReactElement {
  switch (item.kind) {
    case 'message':
      return <Message role={item.role} authorName={item.authorName} text={item.text} />;
    case 'tool':
      return (
        <ToolActivity
          name={item.name}
          state={item.state}
          summary={item.summary}
          outcome={item.outcome}
        />
      );
    case 'permission':
      return <PermissionPlaceholder item={item} />;
  }
}

export interface MessageListProps {
  items: readonly ChatItem[];
  turnRunning: boolean;
}

export function MessageList({ items, turnRunning }: MessageListProps): ReactElement {
  const containerRef = useRef<HTMLElement | null>(null);
  const pinnedRef = useRef(true);

  let liveText = '';
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind === 'message' && item.role === 'agent' && item.final) {
      liveText = item.text;
      break;
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: autoscroll runs on every items change; the body reads refs, not the value.
  useEffect(() => {
    const element = containerRef.current;
    if (element !== null && pinnedRef.current) {
      // A property write, not `scrollTo`: happy-dom does not implement it.
      element.scrollTop = element.scrollHeight;
    }
  }, [items]);

  const handleScroll = (): void => {
    const element = containerRef.current;
    if (element === null) {
      return;
    }
    pinnedRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
  };

  return (
    <section
      ref={containerRef}
      className="aj-chat-messages"
      onScroll={handleScroll}
      aria-label="Conversation history"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: an overflow pane needs programmatic focus so a keyboard user can scroll through history (WCAG 2.1.1); page-level scrolling cannot move an inner scroller.
      tabIndex={0}
    >
      <div
        role="status"
        aria-live="polite"
        aria-label="Agent messages"
        className="pf-v6-u-screen-reader"
      >
        {liveText}
      </div>
      {items.length === 0 ? (
        <EmptyState titleText="No messages yet" headingLevel="h3">
          <EmptyStateBody>Type a message to start the conversation.</EmptyStateBody>
        </EmptyState>
      ) : (
        <ul aria-label="Conversation" className="aj-chat-list">
          {items.map((item) => (
            <li key={item.key} className="pf-v6-u-mb-md">
              <ChatItemView item={item} />
            </li>
          ))}
        </ul>
      )}
      {turnRunning ? (
        <Flex spaceItems={{ default: 'spaceItemsSm' }} alignItems={{ default: 'alignItemsCenter' }}>
          <Spinner size="sm" aria-label="The agent is working" />
          <Content component={ContentVariants.small}>The agent is working…</Content>
        </Flex>
      ) : null}
    </section>
  );
}
