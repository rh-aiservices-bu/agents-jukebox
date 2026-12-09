import type { AgentSummary } from '@agents-jukebox/shared';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useWakeForAction, WakeTimeoutError } from './useWakeForAction';

function agentWith(
  status: AgentSummary['status'],
  channelState?: AgentSummary['channelState'],
): AgentSummary {
  return {
    id: 'a1',
    name: 'Data analysis',
    description: '',
    ownerSub: 'owner',
    harness: 'ocbox',
    storageMode: 'private',
    volumeName: 'agent-a1',
    sharedVolumeName: null,
    generation: 1,
    sandboxName: 'sb-a1',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    status,
    role: 'owner',
    ...(channelState === undefined ? {} : { channelState }),
  };
}

interface HarnessProps {
  agent: AgentSummary;
  sessionId?: string;
  refresh?: () => Promise<void>;
  start?: (id: string) => Promise<unknown>;
  create?: (id: string) => Promise<{ id: string }>;
  onRun: (sessionId: string) => void;
  onError?: (err: unknown) => void;
  timeoutMs?: number;
  pollMs?: number;
}

function Harness(props: HarnessProps): ReactElement {
  const wake = useWakeForAction({
    agentId: 'a1',
    agent: props.agent,
    sessionId: props.sessionId,
    refreshAgents: props.refresh ?? vi.fn(async () => undefined),
    startAgentFn: props.start ?? vi.fn(async () => undefined),
    createSessionFn: props.create ?? vi.fn(async () => ({ id: 'created' })),
    wakeTimeoutMs: props.timeoutMs ?? 5000,
    pollMs: props.pollMs ?? 1000,
  });
  return (
    <button
      type="button"
      onClick={() => {
        void wake(async (sessionId) => {
          props.onRun(sessionId);
        }).catch((err: unknown) => {
          props.onError?.(err);
        });
      }}
    >
      go
    </button>
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe('useWakeForAction', () => {
  it('runs directly when the agent is already running', async () => {
    const start = vi.fn(async () => undefined);
    const onRun = vi.fn();
    const refresh = vi.fn(async () => undefined);
    render(
      <Harness
        agent={agentWith('running', 'connected')}
        sessionId="s1"
        start={start}
        refresh={refresh}
        onRun={onRun}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'go' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(onRun).toHaveBeenCalledWith('s1');
    expect(start).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('starts a stopped agent once, waits for running, then runs the action', async () => {
    vi.useFakeTimers();
    const start = vi.fn(async () => undefined);
    const create = vi.fn(async () => ({ id: 'created' }));
    const refresh = vi.fn(async () => undefined);
    const onRun = vi.fn();
    const { rerender } = render(
      <Harness
        agent={agentWith('stopped')}
        sessionId="s1"
        start={start}
        create={create}
        refresh={refresh}
        onRun={onRun}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'go' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(onRun).not.toHaveBeenCalled();

    rerender(
      <Harness
        agent={agentWith('running', 'connected')}
        sessionId="s1"
        start={start}
        create={create}
        refresh={refresh}
        onRun={onRun}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(onRun).toHaveBeenCalledWith('s1');
    expect(create).not.toHaveBeenCalled();
  });

  it('creates a session when none is open', async () => {
    const create = vi.fn(async () => ({ id: 'created' }));
    const onRun = vi.fn();
    render(<Harness agent={agentWith('running', 'connected')} create={create} onRun={onRun} />);
    fireEvent.click(screen.getByRole('button', { name: 'go' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(create).toHaveBeenCalledWith('a1');
    expect(onRun).toHaveBeenCalledWith('created');
  });

  it('fails with WakeTimeoutError when the agent never reaches running', async () => {
    vi.useFakeTimers();
    const start = vi.fn(async () => undefined);
    const refresh = vi.fn(async () => undefined);
    const onRun = vi.fn();
    const onError = vi.fn();
    render(
      <Harness
        agent={agentWith('stopped')}
        sessionId="s1"
        start={start}
        refresh={refresh}
        onRun={onRun}
        onError={onError}
        timeoutMs={2000}
        pollMs={1000}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'go' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(WakeTimeoutError);
    expect(onRun).not.toHaveBeenCalled();
  });
});
