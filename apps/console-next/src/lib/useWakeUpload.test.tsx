import { AGENT_BUSY_MESSAGE } from '@agents-jukebox/client-logic/agentApi';
import type { AgentChannelState } from '@agents-jukebox/shared';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';
import {
  useWakeUpload,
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

function attachment(): File {
  return new File(['abc'], 'notes.txt');
}

function hookProps(over: Partial<HookProps> = {}): HookProps {
  return {
    running: false,
    target: { agentId: 'a1', sessionId: 's1', dir: 'uploads' },
    ...over,
  };
}

const onUpload = vi.fn(async (_files: File[], _target: WakeUploadTarget) => undefined);

afterEach(() => {
  onUpload.mockClear();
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
    expect(onUpload).not.toHaveBeenCalled();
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
  });

  it.each([
    ['another agent and conversation', { agentId: 'a2', sessionId: 's2', dir: 'uploads' }],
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
      expect(result.current.error).toBe(WAKE_UPLOAD_TARGET_CHANGED_MESSAGE);
      expect(onUpload).not.toHaveBeenCalled();
    },
  );

  it('drops a queued upload when the view unmounts', async () => {
    stubFetch();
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
  });
});
