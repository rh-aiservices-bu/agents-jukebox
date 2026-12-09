import {
  FILE_TOO_LARGE_MESSAGE,
  TOO_MANY_FILES_MESSAGE,
} from '@agents-jukebox/client-logic/sessionApi';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { dismissNotice, getNotice } from '../data/notices';
import { WAKE_UPLOAD_TARGET_CHANGED_MESSAGE } from '../lib/useWakeUpload';
import { Composer, type ComposerProps } from './Composer';

class FakeXhr {
  static instances: FakeXhr[] = [];
  static nextStatus = 201;
  static nextBody = JSON.stringify({ path: 'a.txt', bytes: 3, sha256: 'x', notified: true });

  readonly open = vi.fn();
  readonly setRequestHeader = vi.fn();
  readonly send = vi.fn();
  readonly upload: {
    onprogress:
      | ((event: { loaded: number; total: number; lengthComputable: boolean }) => void)
      | null;
  } = {
    onprogress: null,
  };
  status = 0;
  responseText = '';
  withCredentials = false;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;

  constructor() {
    FakeXhr.instances.push(this);
  }

  public sendBody(): void {
    this.status = FakeXhr.nextStatus;
    this.responseText = FakeXhr.nextBody;
    this.upload.onprogress?.({ loaded: 3, total: 3, lengthComputable: true });
    this.onload?.();
  }
}

function props(over: Partial<ComposerProps> = {}): ComposerProps {
  return {
    agentId: 'a1',
    sessionId: 's1',
    value: '',
    onChange: vi.fn(),
    onSend: vi.fn(async () => undefined),
    onCancel: vi.fn(),
    disabled: false,
    sending: false,
    turnRunning: false,
    cancelling: false,
    running: true,
    ...over,
  };
}

function file(name: string, size = 3): File {
  return new File([new Uint8Array(size)], name, { type: 'text/plain' });
}

function stubStart(): Mock {
  const mock = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ id: 'a1', status: 'starting' }),
  }));
  vi.stubGlobal('fetch', mock);
  return mock;
}

/** A file of the given byte size without allocating that many bytes: the
 *  composer only reads `size`. */
function sizedFile(name: string, size: number): File {
  const value = new File([new Uint8Array(1)], name, { type: 'application/octet-stream' });
  Object.defineProperty(value, 'size', { value: size });
  return value;
}

beforeEach(() => {
  FakeXhr.instances = [];
  FakeXhr.nextStatus = 201;
  FakeXhr.nextBody = JSON.stringify({ path: 'a.txt', bytes: 3, sha256: 'x', notified: true });
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
});

afterEach(() => {
  vi.unstubAllGlobals();
  dismissNotice();
});

describe('Composer keys', () => {
  it('sends on Enter and keeps Shift+Enter as a newline', () => {
    const onSend = vi.fn(async () => undefined);
    render(<Composer {...props({ value: 'hello', onSend })} />);
    const input = screen.getByLabelText('Message the agent');
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('never sends on an IME-composing Enter', () => {
    const onSend = vi.fn(async () => undefined);
    render(<Composer {...props({ value: 'hello', onSend })} />);
    fireEvent.keyDown(screen.getByLabelText('Message the agent'), {
      key: 'Enter',
      isComposing: true,
    });
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe('Composer buttons', () => {
  it('disables Send while empty, not live or sending', () => {
    const { rerender } = render(<Composer {...props()} />);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    rerender(<Composer {...props({ value: 'x', disabled: true })} />);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    rerender(<Composer {...props({ value: 'x', sending: true })} />);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    rerender(<Composer {...props({ value: 'x' })} />);
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('shows Cancel only while a turn runs', () => {
    const onCancel = vi.fn();
    const { rerender } = render(<Composer {...props({ onCancel })} />);
    expect(screen.queryByRole('button', { name: 'Cancel the running turn' })).toBeNull();
    rerender(<Composer {...props({ onCancel, turnRunning: true })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the running turn' }));
    expect(onCancel).toHaveBeenCalled();
  });
});

describe('Composer uploads', () => {
  it('starts a stopped agent on an explicit attach, waits for the channel, then uploads', async () => {
    const start = stubStart();
    const { rerender } = render(<Composer {...props({ running: false })} />);
    expect(start).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Attach files'), {
      target: { files: [file('a.txt')] },
    });
    await waitFor(() => {
      expect(start).toHaveBeenCalledTimes(1);
    });
    expect(String(start.mock.calls[0]?.[0])).toBe('/api/agents/a1/start');
    // The gesture started the agent; the upload waits for `running` plus a
    // connected session channel.
    expect(FakeXhr.instances).toHaveLength(0);
    rerender(<Composer {...props({ running: true, channelState: 'connecting' })} />);
    expect(FakeXhr.instances).toHaveLength(0);
    rerender(<Composer {...props({ running: true, channelState: 'connected' })} />);
    await waitFor(() => {
      expect(FakeXhr.instances).toHaveLength(1);
    });
    expect(FakeXhr.instances[0]?.open).toHaveBeenCalledWith(
      'POST',
      '/api/agents/a1/files?path=a.txt&sessionId=s1&count=1',
    );
  });

  it('starts a stopped agent on an explicit drop and never on render', async () => {
    const start = stubStart();
    const { rerender } = render(<Composer {...props({ running: false })} />);
    expect(start).not.toHaveBeenCalled();
    expect(FakeXhr.instances).toHaveLength(0);
    const form = screen.getByLabelText('Message the agent').closest('form');
    expect(form).not.toBeNull();
    if (form === null) return;
    fireEvent.drop(form, {
      dataTransfer: { files: [file('a.txt')] },
    });
    await waitFor(() => {
      expect(start).toHaveBeenCalledTimes(1);
    });
    rerender(<Composer {...props({ running: true, channelState: 'connected' })} />);
    await waitFor(() => {
      expect(FakeXhr.instances).toHaveLength(1);
    });
  });

  it('never sends a queued attach to another agent or conversation after navigation', async () => {
    const start = stubStart();
    const { rerender } = render(
      <Composer {...props({ agentId: 'a1', sessionId: 's1', running: false })} />,
    );
    fireEvent.change(screen.getByLabelText('Attach files'), {
      target: { files: [file('a.txt')] },
    });
    await waitFor(() => {
      expect(start).toHaveBeenCalledTimes(1);
    });
    expect(FakeXhr.instances).toHaveLength(0);
    // Navigate to agent B's conversation before the wake resolves.
    rerender(
      <Composer
        {...props({ agentId: 'a2', sessionId: 's2', running: true, channelState: 'connected' })}
      />,
    );
    await waitFor(() => {
      expect(getNotice()).toBe(WAKE_UPLOAD_TARGET_CHANGED_MESSAGE);
    });
    expect(FakeXhr.instances).toHaveLength(0);
  });

  it('posts an attach through the upload route with the session and count', async () => {
    const onUploaded = vi.fn();
    render(<Composer {...props({ onUploaded })} />);
    fireEvent.change(screen.getByLabelText('Attach files'), {
      target: { files: [file('a.txt'), file('b.txt')] },
    });
    await waitFor(() => {
      expect(FakeXhr.instances).toHaveLength(1);
    });
    const first = FakeXhr.instances[0];
    expect(first).toBeDefined();
    expect(first?.open).toHaveBeenCalledWith(
      'POST',
      '/api/agents/a1/files?path=a.txt&sessionId=s1&count=2',
    );
    first?.sendBody();
    await waitFor(() => {
      expect(FakeXhr.instances).toHaveLength(2);
    });
    FakeXhr.instances[1]?.sendBody();
    await waitFor(() => {
      expect(onUploaded).toHaveBeenCalled();
    });
    expect(await screen.findByText('2 files uploaded to uploads/')).toBeInTheDocument();
  });

  it('pre-checks the per-request and per-file limits before any request', async () => {
    const { unmount } = render(<Composer {...props({ maxPerRequest: 1 })} />);
    fireEvent.change(screen.getByLabelText('Attach files'), {
      target: { files: [file('a.txt'), file('b.txt')] },
    });
    expect(await screen.findByText(TOO_MANY_FILES_MESSAGE)).toBeInTheDocument();
    expect(FakeXhr.instances).toHaveLength(0);
    unmount();
    // A 100 MiB attach against a 10 MiB deployment limit (the values the
    // Files route reports): refused before an XHR is even constructed, so
    // nothing streams over the wire to wait for the backend's 413.
    render(<Composer {...props({ maxFileBytes: 10 * 1024 * 1024 })} />);
    fireEvent.change(screen.getByLabelText('Attach files'), {
      target: { files: [sizedFile('big.bin', 100 * 1024 * 1024)] },
    });
    expect(await screen.findByText(FILE_TOO_LARGE_MESSAGE)).toBeInTheDocument();
    expect(FakeXhr.instances).toHaveLength(0);
  });

  it('maps a 413 from the upload route to the fixed copy', async () => {
    FakeXhr.nextStatus = 413;
    FakeXhr.nextBody = JSON.stringify({
      error: { code: 'file_too_large', message: 'too large' },
    });
    render(<Composer {...props()} />);
    fireEvent.change(screen.getByLabelText('Attach files'), {
      target: { files: [file('a.txt')] },
    });
    await waitFor(() => {
      expect(FakeXhr.instances).toHaveLength(1);
    });
    FakeXhr.instances[0]?.sendBody();
    expect(await screen.findByText(FILE_TOO_LARGE_MESSAGE)).toBeInTheDocument();
  });
});
