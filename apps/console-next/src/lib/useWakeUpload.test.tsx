import { AGENT_BUSY_MESSAGE } from '@agents-jukebox/client-logic/agentApi';
import type { AgentChannelState } from '@agents-jukebox/shared';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';
import { ShellNotice } from '../components/Shell';
import { dismissNotice, getNotice, subscribeNotices } from '../data/notices';
import {
  useWakeUpload,
  WAKE_UPLOAD_CANCELLED_MESSAGE,
  WAKE_UPLOAD_COPY,
  WAKE_UPLOAD_TARGET_CHANGED_MESSAGE,
  WAKE_UPLOAD_TIMEOUT_MESSAGE,
  WAKE_UPLOAD_TIMEOUT_MS,
  type WakeUploadTarget,
} from './useWakeUpload';

interface HookProps {
  running: boolean;
  channelState?: AgentChannelState;
  target: WakeUploadTarget;
}

function stubFetch(status = 200, body: unknown = { id: 'a1', status: 'starting' }): Mock {
  const mock = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }));
  vi.stubGlobal('fetch', mock);
  return mock;
}

/** A start whose answer the test releases later, so a navigation can happen
 *  while the obsolete request is still in flight. */
function deferredFetch(): { mock: Mock; settle: (reply: unknown) => void } {
  let resolveStart: (reply: unknown) => void = () => undefined;
  const mock = vi.fn(
    () =>
      new Promise((resolve) => {
        resolveStart = resolve;
      }),
  );
  vi.stubGlobal('fetch', mock);
  return { mock, settle: (reply) => resolveStart(reply) };
}

function attachment(name = 'notes.txt'): File {
  return new File(['abc'], name);
}

/** Captures the hook's two-minute wait timer without scheduling it, so a test
 *  can fire it while React still owns the effect cleanup — the race the hook
 *  must survive. Every other timer, React's scheduler included, passes
 *  through. */
function captureWakeTimers(): Array<() => void> {
  const callbacks: Array<() => void> = [];
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    callback: TimerHandler,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (typeof callback === 'function' && delay === WAKE_UPLOAD_TIMEOUT_MS) {
      callbacks.push(() => (callback as (...rest: unknown[]) => void)(...args));
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(callback, delay, ...args);
  }) as typeof setTimeout);
  return callbacks;
}

function apiReply(status: number, body: unknown): unknown {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function hookProps(over: Partial<HookProps> = {}): HookProps {
  return {
    running: false,
    target: { agentId: 'a1', sessionId: 's1', dir: 'uploads' },
    ...over,
  };
}

const VIEW_B: WakeUploadTarget = { agentId: 'a2', sessionId: 's2', dir: 'uploads' };

const onUpload = vi.fn(async (_files: File[], _target: WakeUploadTarget) => undefined);

afterEach(() => {
  onUpload.mockClear();
  dismissNotice();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useWakeUpload', () => {
  it('starts nothing while the caller only renders, however often it re-renders', () => {
    const fetchMock = stubFetch();
    const { rerender } = renderHook(
      (props: HookProps) =>
        useWakeUpload({
          target: props.target,
          running: props.running,
          channelState: props.channelState,
          onUpload,
        }),
      { initialProps: hookProps() },
    );
    rerender(hookProps({ running: false, channelState: 'connecting' }));
    rerender(hookProps({ running: true, channelState: 'connected' }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onUpload).not.toHaveBeenCalled();
  });

  it('bounds the wait for the session channel', async () => {
    vi.useFakeTimers();
    stubFetch();
    const { result } = renderHook(() =>
      useWakeUpload({ target: hookProps().target, running: false, onUpload }),
    );
    await act(async () => {
      result.current.request([attachment()]);
    });
    expect(result.current.waking).toBe(true);
    act(() => {
      vi.advanceTimersByTime(WAKE_UPLOAD_TIMEOUT_MS);
    });
    expect(result.current.waking).toBe(false);
    expect(result.current.error).toBe(WAKE_UPLOAD_TIMEOUT_MESSAGE);
    expect(getNotice()).toBe(WAKE_UPLOAD_TIMEOUT_MESSAGE);
    expect(onUpload).not.toHaveBeenCalled();
  });

  it('surfaces a start refusal and drops the pending files', async () => {
    stubFetch(409, { error: { code: 'agent_busy', message: 'an earlier operation is pending' } });
    const { result } = renderHook(() =>
      useWakeUpload({ target: hookProps().target, running: false, onUpload }),
    );
    act(() => {
      result.current.request([attachment()]);
    });
    await waitFor(() => {
      expect(result.current.error).toBe(AGENT_BUSY_MESSAGE);
    });
    expect(result.current.waking).toBe(false);
    expect(getNotice()).toBe(AGENT_BUSY_MESSAGE);
    expect(onUpload).not.toHaveBeenCalled();
  });

  it('reports a refusal through the shell when it drops the queue just before the view detaches', async () => {
    vi.useFakeTimers();
    const { settle } = deferredFetch();
    const seen: (string | null)[] = [];
    const unsubscribe = subscribeNotices(() => seen.push(getNotice()));
    try {
      const { result, unmount } = renderHook(() =>
        useWakeUpload({ target: hookProps().target, running: false, onUpload }),
      );
      act(() => {
        result.current.request([attachment()]);
      });
      await act(async () => {
        settle(
          apiReply(409, {
            error: { code: 'agent_busy', message: 'an earlier operation is pending' },
          }),
        );
      });
      expect(result.current.error).toBe(AGENT_BUSY_MESSAGE);
      // The refusal is the drop site, so the notice is there even though the
      // view is about to unmount and its cleanup finds no queue to drop.
      expect(getNotice()).toBe(AGENT_BUSY_MESSAGE);
      unmount();
      expect(seen).toEqual([AGENT_BUSY_MESSAGE]);
      expect(getNotice()).toBe(AGENT_BUSY_MESSAGE);
      expect(onUpload).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('reports the wait timeout at its drop site when it lands just before the view detaches', () => {
    vi.useFakeTimers();
    const seen: (string | null)[] = [];
    const unsubscribe = subscribeNotices(() => seen.push(getNotice()));
    try {
      const { result, unmount } = renderHook(() =>
        useWakeUpload({
          target: hookProps().target,
          running: true,
          channelState: 'connecting',
          onUpload,
        }),
      );
      act(() => {
        result.current.request([attachment()]);
      });
      expect(result.current.waking).toBe(true);
      act(() => {
        vi.advanceTimersByTime(WAKE_UPLOAD_TIMEOUT_MS);
      });
      expect(result.current.waking).toBe(false);
      expect(result.current.error).toBe(WAKE_UPLOAD_TIMEOUT_MESSAGE);
      expect(getNotice()).toBe(WAKE_UPLOAD_TIMEOUT_MESSAGE);
      unmount();
      expect(seen).toEqual([WAKE_UPLOAD_TIMEOUT_MESSAGE]);
      expect(onUpload).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('hands the gesture target, not the current props, to the upload', async () => {
    stubFetch();
    const { result, rerender } = renderHook(
      (props: HookProps) =>
        useWakeUpload({
          target: props.target,
          running: props.running,
          channelState: props.channelState,
          onUpload,
        }),
      { initialProps: hookProps() },
    );
    await act(async () => {
      result.current.request([attachment()]);
    });
    rerender(hookProps({ running: true, channelState: 'connected' }));
    await waitFor(() => {
      expect(onUpload).toHaveBeenCalledTimes(1);
    });
    expect(onUpload.mock.calls[0]?.[1]).toEqual({ agentId: 'a1', sessionId: 's1', dir: 'uploads' });
    expect(getNotice()).toBeNull();
  });

  it.each([
    ['another agent and conversation', VIEW_B],
    ['another conversation of the same agent', { agentId: 'a1', sessionId: 's2', dir: 'uploads' }],
    ['another destination directory', { agentId: 'a1', sessionId: 's1', dir: 'outputs' }],
  ] satisfies [string, WakeUploadTarget][])(
    'discards a queued gesture when the view moves to %s',
    async (_label, next) => {
      stubFetch();
      const { result, rerender } = renderHook(
        (props: HookProps) =>
          useWakeUpload({
            target: props.target,
            running: props.running,
            channelState: props.channelState,
            onUpload,
          }),
        { initialProps: hookProps() },
      );
      await act(async () => {
        result.current.request([attachment()]);
      });
      expect(result.current.waking).toBe(true);
      rerender(hookProps({ target: next, running: true, channelState: 'connected' }));
      expect(result.current.waking).toBe(false);
      expect(result.current.error).toBeNull();
      expect(getNotice()).toBe(WAKE_UPLOAD_TARGET_CHANGED_MESSAGE);
      expect(onUpload).not.toHaveBeenCalled();
    },
  );

  it('leaves the new view’s queue and notice intact when an obsolete start is refused', async () => {
    const { settle } = deferredFetch();
    const { result, rerender } = renderHook(
      (props: HookProps) =>
        useWakeUpload({
          target: props.target,
          running: props.running,
          channelState: props.channelState,
          onUpload,
        }),
      { initialProps: hookProps() },
    );
    act(() => {
      result.current.request([attachment('a.txt')]);
    });
    expect(result.current.waking).toBe(true);
    // Navigate to a running-but-connecting B: the stale A queue is dropped
    // and its notice is the app-level one.
    rerender(hookProps({ target: VIEW_B, running: true, channelState: 'connecting' }));
    expect(result.current.waking).toBe(false);
    expect(getNotice()).toBe(WAKE_UPLOAD_TARGET_CHANGED_MESSAGE);
    // Follow the notice: drop on B while its channel comes up.
    act(() => {
      result.current.request([attachment('b.txt')]);
    });
    expect(result.current.waking).toBe(true);
    // A's obsolete start is refused now: it must write nothing at all.
    await act(async () => {
      settle(
        apiReply(409, {
          error: { code: 'agent_busy', message: 'an earlier operation is pending' },
        }),
      );
    });
    expect(result.current.waking).toBe(true);
    expect(result.current.error).toBeNull();
    expect(getNotice()).toBe(WAKE_UPLOAD_TARGET_CHANGED_MESSAGE);
    expect(onUpload).not.toHaveBeenCalled();
    // B's own queue still sends once its channel connects.
    rerender(hookProps({ target: VIEW_B, running: true, channelState: 'connected' }));
    await waitFor(() => {
      expect(onUpload).toHaveBeenCalledTimes(1);
    });
    expect(onUpload.mock.calls[0]?.[0]?.map((file) => file.name)).toEqual(['b.txt']);
    expect(onUpload.mock.calls[0]?.[1]).toEqual(VIEW_B);
  });

  it('emits one notice and uploads nothing when an obsolete start resolves after navigation', async () => {
    const { settle } = deferredFetch();
    const seen: (string | null)[] = [];
    const unsubscribe = subscribeNotices(() => seen.push(getNotice()));
    try {
      const { result, rerender } = renderHook(
        (props: HookProps) =>
          useWakeUpload({
            target: props.target,
            running: props.running,
            channelState: props.channelState,
            onUpload,
          }),
        { initialProps: hookProps() },
      );
      act(() => {
        result.current.request([attachment('a.txt')]);
      });
      expect(result.current.waking).toBe(true);
      rerender(hookProps({ target: VIEW_B, running: true, channelState: 'connected' }));
      expect(result.current.waking).toBe(false);
      // A's obsolete start succeeds after the move: no second notice, no
      // upload to B.
      await act(async () => {
        settle(apiReply(200, { id: 'a1', status: 'starting' }));
      });
      expect(seen).toEqual([WAKE_UPLOAD_TARGET_CHANGED_MESSAGE]);
      expect(result.current.error).toBeNull();
      expect(onUpload).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('drops a queued upload and reports the cancellation once when the view unmounts', async () => {
    stubFetch();
    const seen: (string | null)[] = [];
    const unsubscribe = subscribeNotices(() => seen.push(getNotice()));
    try {
      const { result, unmount } = renderHook(() =>
        useWakeUpload({ target: hookProps().target, running: false, onUpload }),
      );
      act(() => {
        result.current.request([attachment()]);
      });
      expect(result.current.waking).toBe(true);
      unmount();
      await act(async () => undefined);
      expect(onUpload).not.toHaveBeenCalled();
      expect(seen).toEqual([WAKE_UPLOAD_CANCELLED_MESSAGE]);
      expect(getNotice()).toBe(WAKE_UPLOAD_CANCELLED_MESSAGE);
    } finally {
      unsubscribe();
    }
  });

  it('leaves a dropped queue’s wait timer inert, even when it fires before cleanup', () => {
    vi.useFakeTimers();
    const callbacks = captureWakeTimers();
    const seen: (string | null)[] = [];
    const unsubscribe = subscribeNotices(() => seen.push(getNotice()));
    try {
      const { result, rerender, unmount } = renderHook(
        (props: HookProps) =>
          useWakeUpload({
            target: props.target,
            running: props.running,
            channelState: props.channelState,
            onUpload,
          }),
        { initialProps: hookProps({ running: true, channelState: 'connecting' }) },
      );
      act(() => {
        result.current.request([attachment('a.txt')]);
      });
      expect(result.current.waking).toBe(true);
      // The target change drops the queue and advances its generation.
      rerender(hookProps({ target: VIEW_B, running: true, channelState: 'connecting' }));
      expect(result.current.waking).toBe(false);
      expect(getNotice()).toBe(WAKE_UPLOAD_TARGET_CHANGED_MESSAGE);
      // Fire whatever the dropped queue armed, as if the timer beat the effect
      // cleanup: it must not upload, repaint an error or announce a second time.
      act(() => {
        for (const fire of callbacks) fire();
      });
      expect(result.current.error).toBeNull();
      expect(getNotice()).toBe(WAKE_UPLOAD_TARGET_CHANGED_MESSAGE);
      unmount();
      expect(seen).toEqual([WAKE_UPLOAD_TARGET_CHANGED_MESSAGE]);
      expect(onUpload).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('announces a dropped queue exactly once when later paths try to drop it again', async () => {
    vi.useFakeTimers();
    const { settle } = deferredFetch();
    const seen: (string | null)[] = [];
    const unsubscribe = subscribeNotices(() => seen.push(getNotice()));
    try {
      const { result, rerender, unmount } = renderHook(
        (props: HookProps) =>
          useWakeUpload({
            target: props.target,
            running: props.running,
            channelState: props.channelState,
            onUpload,
          }),
        { initialProps: hookProps() },
      );
      act(() => {
        result.current.request([attachment('a.txt')]);
      });
      rerender(hookProps({ target: VIEW_B, running: true, channelState: 'connected' }));
      expect(getNotice()).toBe(WAKE_UPLOAD_TARGET_CHANGED_MESSAGE);
      // The obsolete start's refusal arrives after the drop: a no-op.
      await act(async () => {
        settle(
          apiReply(409, {
            error: { code: 'agent_busy', message: 'an earlier operation is pending' },
          }),
        );
      });
      expect(result.current.error).toBeNull();
      unmount();
      expect(seen).toEqual([WAKE_UPLOAD_TARGET_CHANGED_MESSAGE]);
      expect(onUpload).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('shows the cancellation in the shell after the view unmounts, with no queue left', async () => {
    stubFetch();
    function QueuedView(): ReactElement {
      const wake = useWakeUpload({ target: hookProps().target, running: false, onUpload });
      return (
        <button type="button" onClick={() => wake.request([attachment()])}>
          queue a file
        </button>
      );
    }
    function ShellHarness({ show }: { show: boolean }): ReactElement {
      return (
        <div>
          {show ? <QueuedView /> : null}
          <ShellNotice />
        </div>
      );
    }
    const { rerender } = render(<ShellHarness show />);
    fireEvent.click(screen.getByRole('button', { name: 'queue a file' }));
    await act(async () => undefined);
    expect(getNotice()).toBeNull();
    rerender(<ShellHarness show={false} />);
    expect(screen.getByText(WAKE_UPLOAD_CANCELLED_MESSAGE)).toBeInTheDocument();
    expect(getNotice()).toBe(WAKE_UPLOAD_CANCELLED_MESSAGE);
    await act(async () => undefined);
    expect(onUpload).not.toHaveBeenCalled();
    // The next mount starts with no queue: the pending file did not survive.
    rerender(<ShellHarness show />);
    expect(screen.queryByText(WAKE_UPLOAD_COPY)).toBeNull();
  });
});
