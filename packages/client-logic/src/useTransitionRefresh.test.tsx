import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn(async () => undefined) }));

vi.mock('./agentStore', () => ({ refresh }));

import {
  isTransitionPhase,
  TRANSITION_POLL_MS,
  useTransitionRefresh,
} from './useTransitionRefresh';

describe('isTransitionPhase', () => {
  it('is true for starting and a connecting/disconnected channel only', () => {
    expect(isTransitionPhase('starting', null)).toBe(true);
    expect(isTransitionPhase('running', 'connecting')).toBe(true);
    expect(isTransitionPhase('running', 'disconnected')).toBe(true);
    expect(isTransitionPhase('running', 'connected')).toBe(false);
    expect(isTransitionPhase('running', null)).toBe(false);
    expect(isTransitionPhase('off', null)).toBe(false);
    expect(isTransitionPhase('error', 'unavailable')).toBe(false);
    expect(isTransitionPhase('stopping', 'connected')).toBe(false);
  });
});

describe('useTransitionRefresh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    refresh.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does nothing while inactive', () => {
    renderHook(() => useTransitionRefresh(false));
    act(() => {
      vi.advanceTimersByTime(TRANSITION_POLL_MS * 4);
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('refreshes immediately and each 250 ms while active, then stops', () => {
    const { rerender } = renderHook(({ active }) => useTransitionRefresh(active), {
      initialProps: { active: true },
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(TRANSITION_POLL_MS);
    });
    expect(refresh).toHaveBeenCalledTimes(2);
    act(() => {
      vi.advanceTimersByTime(TRANSITION_POLL_MS);
    });
    expect(refresh).toHaveBeenCalledTimes(3);

    rerender({ active: false });
    act(() => {
      vi.advanceTimersByTime(TRANSITION_POLL_MS * 3);
    });
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it('clears the timer on unmount', () => {
    const { unmount } = renderHook(() => useTransitionRefresh(true));
    unmount();
    act(() => {
      vi.advanceTimersByTime(TRANSITION_POLL_MS * 3);
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
