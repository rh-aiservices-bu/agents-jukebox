/**
 * The chat composer (#359, M24; redesigned). A rounded surface panel with a
 * textarea that grows from one to six rows, a hint line and the primary Send
 * action. Enter sends, Shift+Enter inserts a newline, an IME-composing Enter
 * never sends. Send is disabled while the stream is not live, while a send is
 * in flight, or when the trimmed draft is empty; Cancel appears only while a
 * turn runs. The parent owns the draft and clears it only after a 202. Focus
 * returns to the textarea after every send attempt, success or failure.
 */
import { Button, Flex, TextArea } from '@patternfly/react-core';
import { type KeyboardEvent, type ReactElement, useEffect, useRef } from 'react';

export interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => Promise<void>;
  onCancel: () => void;
  /** #587 — the composer was touched (focus or first keystroke): the parent
   *  wakes a stopped agent once. Optional so mount-only call sites stay
   *  inert. */
  onIntent?: () => void;
  /** Stream not live / session ended. */
  disabled: boolean;
  sending: boolean;
  turnRunning: boolean;
  cancelling: boolean;
}

const HINT_ID = 'aj-chat-composer-hint';

export function Composer(props: ComposerProps): ReactElement {
  const {
    value,
    onChange,
    onSend,
    onCancel,
    onIntent,
    disabled,
    sending,
    turnRunning,
    cancelling,
  } = props;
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
    <div className="aj-chat-composer">
      <TextArea
        ref={textareaRef}
        aria-label="Message the agent"
        aria-describedby={HINT_ID}
        className="aj-chat-composer-input"
        placeholder="Message the agent…"
        rows={1}
        autoResize
        resizeOrientation="none"
        value={value}
        onChange={(_event, next) => {
          onIntent?.();
          onChange(next);
        }}
        onFocus={onIntent}
        onKeyDown={handleKeyDown}
        isDisabled={disabled || sending}
      />
      <div className="aj-chat-composer-footer">
        <span id={HINT_ID} className="aj-chat-composer-hint">
          Enter to send · Shift+Enter for a new line
        </span>
        <Flex
          className="aj-chat-composer-actions"
          spaceItems={{ default: 'spaceItemsSm' }}
          alignItems={{ default: 'alignItemsCenter' }}
        >
          <Button
            variant="primary"
            isDisabled={disabled || sending || value.trim() === ''}
            onClick={submit}
          >
            Send
          </Button>
          {turnRunning ? (
            <Button
              variant="secondary"
              aria-label="Cancel the running turn"
              isDisabled={cancelling}
              onClick={onCancel}
            >
              Cancel
            </Button>
          ) : null}
        </Flex>
      </div>
    </div>
  );
}
