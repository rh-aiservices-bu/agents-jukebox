/**
 * The conversation pane (#359, M24; redesigned): an ordered list of message,
 * thinking, tool and permission items with a single polite live region for new
 * agent messages and a pinned autoscroll (scrolling up unpins; returning to
 * the bottom pins again). Decided and expired approvals stay in the history at
 * their position; a still-pending permission request and every pending network
 * rule render as interactive `ApprovalPrompt`s at the end of the list (#360) —
 * the network prompts come from the same polled review API as the
 * Configuration tab. The working indicator lives here because it closes the
 * list.
 *
 * The scroll container is full width so the scrollbar stays at the pane edge;
 * the transcript inside is capped at a readable measure.
 */

import type { ChatItem, ChatPermissionItem } from '@agents-jukebox/client-logic/viewModel';
import {
  Content,
  ContentVariants,
  Divider,
  EmptyState,
  EmptyStateBody,
  Flex,
  Spinner,
} from '@patternfly/react-core';
import { type ReactElement, useContext, useEffect, useRef, useState } from 'react';
import { AuthContext } from '../contexts/AuthContext';
import { ApprovalPrompt, NetworkApprovals } from './ApprovalPrompt';
import { Message } from './Message';
import { Thinking } from './Thinking';
import { ToolActivity } from './ToolActivity';

/** #376 — fixed copy for the restart boundary; exported for the tests and
 *  never composed from a submitted value (invariant 9). */
export const RESTART_NOTICE =
  'The agent was restarted here and may not remember the conversation above.';

function ChatItemView({
  item,
  agentId,
  sessionId,
  viewerSub,
}: {
  item: ChatItem;
  agentId: string;
  sessionId: string;
  viewerSub?: string;
}): ReactElement {
  switch (item.kind) {
    case 'message':
      if (item.variant === 'thinking') {
        return <Thinking text={item.text} final={item.final} />;
      }
      // The viewer's own message reads "You" (Message's fallback); another
      // user's keeps the recorded name.
      return (
        <Message
          role={item.role}
          authorName={
            item.authorSub !== undefined && item.authorSub === viewerSub
              ? undefined
              : item.authorName
          }
          text={item.text}
          at={item.at}
        />
      );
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
      return (
        <ApprovalPrompt kind="permission" item={item} agentId={agentId} sessionId={sessionId} />
      );
    case 'boundary':
      return (
        <div className="aj-chat-boundary" role="note">
          <Divider />
          <Content component={ContentVariants.small}>{RESTART_NOTICE}</Content>
        </div>
      );
  }
}

export interface MessageListProps {
  items: readonly ChatItem[];
  turnRunning: boolean;
  agentId: string;
  sessionId: string;
  /** Recovers the winner's `decided` event after a 409 already-answered
   *  (the stream replays its backlog from the last seq). */
  onPermissionConflict?: () => void;
}

export function MessageList({
  items,
  turnRunning,
  agentId,
  sessionId,
  onPermissionConflict,
}: MessageListProps): ReactElement {
  const containerRef = useRef<HTMLElement | null>(null);
  const pinnedRef = useRef(true);
  // Does the trailing approvals section render anything? A pending network
  // rule (or its load/decision notice) is conversation content even when the
  // session has no messages, so the empty state must stay off while it shows.
  const [networkContent, setNetworkContent] = useState(false);

  // Optional read (no provider required in a test): the auth value names the
  // viewer so their own messages show "You" instead of the recorded name.
  const auth = useContext(AuthContext);
  const viewerSub = auth?.user?.sub;

  const pendingPermissions: ChatPermissionItem[] = [];
  const historyItems: ChatItem[] = [];
  for (const item of items) {
    if (item.kind === 'permission' && item.state === 'requested') {
      pendingPermissions.push(item);
    } else {
      historyItems.push(item);
    }
  }

  // The hidden announcement leads with the reply's position and author. A
  // live region only announces a text change, so a new final reply that
  // repeats the previous reply's text would otherwise be silent; the ordinal
  // makes every final agent message change the region (visible UI unchanged).
  // Thinking is not a reply: it never enters the live region.
  let liveText = '';
  let liveOrdinal = 0;
  let liveAuthor: string | undefined;
  for (const item of items) {
    if (
      item.kind === 'message' &&
      item.role === 'agent' &&
      item.variant !== 'thinking' &&
      item.final
    ) {
      liveOrdinal += 1;
      liveText = item.text;
      liveAuthor = item.authorName;
    }
  }
  const announcement =
    liveOrdinal === 0 ? '' : `${liveAuthor ?? 'Agent'}, message ${liveOrdinal}: ${liveText}`;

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
      <div className="aj-chat-transcript">
        <div
          role="status"
          aria-live="polite"
          aria-label="Agent messages"
          className="pf-v6-u-screen-reader"
        >
          {announcement}
        </div>
        {historyItems.length === 0 && pendingPermissions.length === 0 && !networkContent ? (
          <EmptyState titleText="No messages yet" headingLevel="h3">
            <EmptyStateBody>Type a message to start the conversation.</EmptyStateBody>
          </EmptyState>
        ) : (
          <ul aria-label="Conversation" className="aj-chat-list">
            {historyItems.map((item) => (
              <li key={item.key} className="aj-chat-item">
                <ChatItemView
                  item={item}
                  agentId={agentId}
                  sessionId={sessionId}
                  viewerSub={viewerSub}
                />
              </li>
            ))}
          </ul>
        )}
        <Flex
          direction={{ default: 'column' }}
          spaceItems={{ default: 'spaceItemsMd' }}
          className="aj-chat-approvals"
        >
          {pendingPermissions.map((item) => (
            <ApprovalPrompt
              key={item.key}
              kind="permission"
              item={item}
              agentId={agentId}
              sessionId={sessionId}
              onPermissionConflict={onPermissionConflict}
            />
          ))}
          <NetworkApprovals agentId={agentId} onContentChange={setNetworkContent} />
        </Flex>
        {turnRunning ? (
          <div className="aj-chat-working" role="status" aria-label="The agent is working">
            <Spinner size="sm" aria-hidden="true" />
            <Content component={ContentVariants.small}>The agent is working…</Content>
          </div>
        ) : null}
      </div>
    </section>
  );
}
