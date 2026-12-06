/**
 * Folded tool activity (#359, M24) — one collapsible row per `callId`,
 * collapsed by default. The summary is untrusted text: plain text only,
 * never Markdown, never HTML. The expanded body is mounted only while
 * expanded, so a collapsed row keeps the summary out of the DOM entirely
 * (PF's `ExpandableSection` hides its body with `hidden`, which tests and
 * assistive-tech order both read as present).
 */
import { Content, ContentVariants, ExpandableSection, Flex, Label } from '@patternfly/react-core';
import { type ReactElement, useState } from 'react';
import type { ChatToolItem } from './viewModel';

const STATE_TEXT: Record<ChatToolItem['state'], string> = {
  started: 'Starting',
  updated: 'Running',
  finished: 'Finished',
};

export interface ToolActivityProps {
  name: string;
  state: ChatToolItem['state'];
  summary?: string;
  outcome?: ChatToolItem['outcome'];
}

export function ToolActivity({ name, state, summary, outcome }: ToolActivityProps): ReactElement {
  const [isExpanded, setIsExpanded] = useState(false);
  return (
    <ExpandableSection
      toggleText={`Tool call: ${name}`}
      isExpanded={isExpanded}
      onToggle={(_event, expanded) => setIsExpanded(expanded)}
      hasToggleIcon
    >
      {isExpanded ? (
        <Flex
          spaceItems={{ default: 'spaceItemsSm' }}
          alignItems={{ default: 'alignItemsCenter' }}
          direction={{ default: 'column' }}
        >
          <Flex
            spaceItems={{ default: 'spaceItemsSm' }}
            alignItems={{ default: 'alignItemsCenter' }}
          >
            <Content component={ContentVariants.small}>{STATE_TEXT[state]}</Content>
            {outcome === 'ok' ? <Label color="green">Done</Label> : null}
            {outcome === 'failed' ? <Label color="red">Failed</Label> : null}
          </Flex>
          {summary !== undefined ? (
            <Content component={ContentVariants.p}>{summary}</Content>
          ) : null}
        </Flex>
      ) : null}
    </ExpandableSection>
  );
}
