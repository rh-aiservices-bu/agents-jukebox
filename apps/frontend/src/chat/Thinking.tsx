/**
 * The harness's reasoning stream, folded into a collapsible row (#chat
 * redesign). It is shaped like `ToolActivity`: one compact line that expands
 * in place, so a long thought never pushes the conversation around. The text
 * is untrusted and renders as plain text only — never Markdown, HTML or
 * `dangerouslySetInnerHTML`.
 */
import { ExpandableSection, Label } from '@patternfly/react-core';
import BrainIcon from '@patternfly/react-icons/dist/esm/icons/brain-icon';
import { type ReactElement, useState } from 'react';

export interface ThinkingProps {
  text: string;
  final: boolean;
}

function previewOf(text: string): string {
  const firstLine = text.trim().split('\n')[0] ?? '';
  return firstLine.length > 110 ? `${firstLine.slice(0, 110)}…` : firstLine;
}

export function Thinking({ text, final }: ThinkingProps): ReactElement {
  const [isExpanded, setIsExpanded] = useState(false);
  const preview = previewOf(text);
  return (
    <ExpandableSection
      className="aj-chat-thinking"
      toggleContent={
        <span className="aj-chat-thinking-toggle">
          <BrainIcon className="aj-chat-thinking-icon" aria-hidden="true" />
          <span className="aj-chat-thinking-title">Thinking</span>
          <Label isCompact color={final ? 'grey' : 'blue'}>
            {final ? 'Done' : 'Thinking…'}
          </Label>
          {preview === '' ? null : <span className="aj-chat-thinking-preview">{preview}</span>}
        </span>
      }
      isExpanded={isExpanded}
      onToggle={(_event, expanded) => setIsExpanded(expanded)}
      hasToggleIcon
    >
      {isExpanded ? <div className="aj-chat-thinking-text">{text}</div> : null}
    </ExpandableSection>
  );
}
