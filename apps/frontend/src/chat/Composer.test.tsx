import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Composer, type ComposerProps } from './Composer';

function props(over: Partial<ComposerProps> = {}): ComposerProps {
  return {
    value: 'hello',
    onChange: () => undefined,
    onSend: () => Promise.resolve(),
    onCancel: () => undefined,
    disabled: false,
    sending: false,
    turnRunning: false,
    cancelling: false,
    ...over,
  };
}

function textarea(): HTMLTextAreaElement {
  return screen.getByRole('textbox', { name: 'Message the agent' }) as HTMLTextAreaElement;
}

describe('Composer', () => {
  it('Enter sends and prevents the default; Shift+Enter does not', () => {
    const onSend = vi.fn(() => Promise.resolve());
    render(<Composer {...props({ onSend })} />);

    expect(fireEvent.keyDown(textarea(), { key: 'Enter' })).toBe(false);
    expect(onSend).toHaveBeenCalledTimes(1);

    expect(fireEvent.keyDown(textarea(), { key: 'Enter', shiftKey: true })).toBe(true);
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('an IME-composing Enter does not send', () => {
    const onSend = vi.fn(() => Promise.resolve());
    render(<Composer {...props({ onSend })} />);
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    fireEvent(textarea(), event);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('disables Send while disabled, sending, or the trimmed value is empty', () => {
    const { rerender } = render(<Composer {...props({ disabled: true })} />);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

    rerender(<Composer {...props({ sending: true })} />);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

    rerender(<Composer {...props({ value: '   ' })} />);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

    rerender(<Composer {...props({ value: 'hi' })} />);
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('renders Cancel only while a turn runs, disabled while cancelling', () => {
    const onCancel = vi.fn();
    const { rerender } = render(<Composer {...props()} />);
    expect(screen.queryByRole('button', { name: 'Cancel the running turn' })).toBeNull();

    rerender(<Composer {...props({ turnRunning: true, cancelling: true, onCancel })} />);
    const cancel = screen.getByRole('button', { name: 'Cancel the running turn' });
    expect(cancel).toBeDisabled();

    rerender(<Composer {...props({ turnRunning: true, onCancel })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the running turn' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('returns focus to the textarea after the send promise resolves', async () => {
    // `Promise.withResolvers` needs the ES2024 lib; the frontend tsconfig is
    // ES2022, so defer the resolver by hand.
    let resolveSend: (() => void) | undefined;
    const sendPromise = new Promise<void>((resolve) => {
      resolveSend = resolve;
    });
    const onSend = vi.fn(() => sendPromise);
    render(<Composer {...props({ onSend })} />);
    fireEvent.keyDown(textarea(), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSend?.();
    });
    expect(textarea()).toHaveFocus();
  });

  it('keeps Send before Cancel in DOM (tab) order', () => {
    render(<Composer {...props({ value: 'hi', turnRunning: true })} />);
    const send = screen.getByRole('button', { name: 'Send' });
    const cancel = screen.getByRole('button', { name: 'Cancel the running turn' });
    expect(send.compareDocumentPosition(cancel) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  });

  it('exposes accessible names on the textarea and Cancel', () => {
    render(<Composer {...props({ turnRunning: true })} />);
    expect(screen.getByRole('textbox', { name: 'Message the agent' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel the running turn' })).toBeInTheDocument();
  });
});
