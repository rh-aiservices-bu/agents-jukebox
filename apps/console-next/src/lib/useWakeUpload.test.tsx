import { AGENT_BUSY_MESSAGE } from '@agents-jukebox/client-logic/agentApi';
import type { AgentChannelState } from '@agents-jukebox/shared';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, type Mock, vi } from 'vitest';
import {
  useWakeUpload,
  WAKE_UPLOAD_TIMEOUT_MESSAGE,
  WAKE_UPLOAD_TIMEOUT_MS,
} from './useWakeUpload';

interface HookProps {
  running: boolean;
  channelState?: AgentChannelState;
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

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useWakeUpload', () => {
  it('starts nothing while the caller only renders, however often it re-renders', () => {
    const fetchMock = stubFetch();
    const onUpload = vi.fn(async () => undefined);
    const { rerender } = renderHook(
      (props: HookProps) =>
        useWakeUpload({
          agentId: 'a1',
          running: props.running,
          channelState: props.channelState,
          onUpload,
        }),
      { initialProps: { running: false } as HookProps },
    );
    rerender({ running: false, channelState: 'connecting' });
    rerender({ running: true, channelState: 'connected' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onUpload).not.toHaveBeenCalled();
  });

  it('bounds the wait for the session channel', async () => {
    vi.useFakeTimers();
    stubFetch();
    const onUpload = vi.fn(async () => undefined);
    const { result } = renderHook(() => useWakeUpload({ agentId: 'a1', running: false, onUpload }));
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
    const onUpload = vi.fn(async () => undefined);
    const { result } = renderHook(() => useWakeUpload({ agentId: 'a1', running: false, onUpload }));
    act(() => {
      result.current.request([attachment()]);
    });
    await waitFor(() => {
      expect(result.current.error).toBe(AGENT_BUSY_MESSAGE);
    });
    expect(result.current.waking).toBe(false);
    expect(onUpload).not.toHaveBeenCalled();
  });
});
