/**
 * Folded tool activity (#359, M24; redesigned). One compact row per `callId`,
 * collapsed by default: icon, tool name, state and a one-line summary. The
 * expanded body is mounted only while expanded, so a collapsed row keeps the
 * full summary out of the DOM (PF's `ExpandableSection` hides its body with
 * `hidden`, which tests and assistive-tech order both read as present).
 *
 * The summary is untrusted text: plain text only, never Markdown, never HTML.
 */

import type { ChatToolItem } from '@agents-jukebox/client-logic/viewModel';
import { ExpandableSection, Label } from '@patternfly/react-core';
import { type ReactElement, useState } from 'react';

const STATE_TEXT: Record<ChatToolItem['state'], string> = {
  started: 'Starting',
  updated: 'Running',
  finished: 'Finished',
};

type LabelColor = 'blue' | 'green' | 'red' | 'grey' | 'orange';

function statePresentation(
  state: ChatToolItem['state'],
  outcome: ChatToolItem['outcome'],
): { text: string; color: LabelColor } {
  if (outcome === 'failed') {
    return { text: 'Failed', color: 'red' };
  }
  if (outcome === 'ok') {
    return { text: 'Done', color: 'green' };
  }
  return { text: STATE_TEXT[state], color: state === 'finished' ? 'grey' : 'blue' };
}

export interface ToolActivityProps {
  name: string;
  state: ChatToolItem['state'];
  summary?: string;
  outcome?: ChatToolItem['outcome'];
}

export function ToolActivity({ name, state, summary, outcome }: ToolActivityProps): ReactElement {
  const [isExpanded, setIsExpanded] = useState(false);
  const presentation = statePresentation(state, outcome);
  return (
    <ExpandableSection
      className="aj-chat-tool"
      toggleContent={(expanded) => (
        <span className="aj-chat-tool-toggle">
          <span className="aj-chat-tool-icon" aria-hidden="true">
            &gt;_
          </span>
          <span className="aj-chat-tool-name">{name}</span>
          <Label isCompact color={presentation.color}>
            {presentation.text}
          </Label>
          {!expanded && summary !== undefined ? (
            <span className="aj-chat-tool-summary">{summary}</span>
          ) : null}
        </span>
      )}
      toggleAriaLabel={`Tool call: ${name}`}
      isExpanded={isExpanded}
      onToggle={(_event, expanded) => setIsExpanded(expanded)}
      hasToggleIcon
    >
      {isExpanded ? (
        <div className="aj-chat-tool-body">
          {summary === undefined ? (
            <span className="aj-chat-tool-empty">No output captured.</span>
          ) : (
            <pre className="aj-chat-tool-output">{summary}</pre>
          )}
        </div>
      ) : null}
    </ExpandableSection>
  );
}
