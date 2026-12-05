/**
 * The chat composer (#359, M24): a multi-line textarea, Enter sends,
 * Shift+Enter inserts a newline, an IME-composing Enter never sends. Send is
 * disabled while the stream is not live, while a send is in flight, or when
 * the trimmed draft is empty; Cancel appears only while a turn runs. The
 * parent owns the draft and clears it only after a 202. Focus returns to the
 * textarea after every send attempt, success or failure.
 */
import { Button, Flex, FlexItem, TextArea } from '@patternfly/react-core';
import { type KeyboardEvent, type ReactElement, useEffect, useRef } from 'react';

export interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => Promise<void>;
  onCancel: () => void;
  /** Stream not live / session ended. */
  disabled: boolean;
  sending: boolean;
  turnRunning: boolean;
  cancelling: boolean;
}

export function Composer(props: ComposerProps): ReactElement {
  const { value, onChange, onSend, onCancel, disabled, sending, turnRunning, cancelling } = props;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const wasSendingRef = useRef(false);

  // `sending` disables the textarea, and a disabled control cannot hold
  // focus: the promise callback below fires while the parent's re-enable may
  // still be pending, so the render that re-enables the field brings focus
  // back. The `.then` path still covers a parent that never flips `sending`.
  useEffect(() => {
    if (wasSendingRef.current && !sending) {
      textareaRef.current?.focus();
    }
    wasSendingRef.current = sending;
  }, [sending]);

  const focusTextarea = (): void => {
    textareaRef.current?.focus();
  };

  const submit = (): void => {
    // The parent's `send` never rejects, but the component must not leak an
    // unhandled rejection either way; focus comes back in both cases.
    void onSend().then(focusTextarea, focusTextarea);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <Flex spaceItems={{ default: 'spaceItemsMd' }} alignItems={{ default: 'alignItemsFlexEnd' }}>
      <FlexItem grow={{ default: 'grow' }}>
        <TextArea
          ref={textareaRef}
          aria-label="Message the agent"
          rows={3}
          value={value}
          onChange={(_event, next) => onChange(next)}
          onKeyDown={handleKeyDown}
          isDisabled={disabled || sending}
        />
      </FlexItem>
      <FlexItem>
        <Flex spaceItems={{ default: 'spaceItemsSm' }}>
          <FlexItem>
            <Button
              variant="primary"
              isDisabled={disabled || sending || value.trim() === ''}
              onClick={submit}
            >
              Send
            </Button>
          </FlexItem>
          {turnRunning ? (
            <FlexItem>
              <Button
                variant="secondary"
                aria-label="Cancel the running turn"
                isDisabled={cancelling}
                onClick={onCancel}
              >
                Cancel
              </Button>
            </FlexItem>
          ) : null}
        </Flex>
      </FlexItem>
    </Flex>
  );
}
