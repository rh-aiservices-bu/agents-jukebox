import type { AgentStatus } from '@agents-jukebox/shared';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotificationProvider, useNotifications } from '../contexts/NotificationContext';
import { stubApi } from '../test/api';
import {
  ACTION_IN_PROGRESS_TOOLTIP,
  AgentLifecycleActions,
  ALREADY_RUNNING_TOOLTIP,
  NOT_RUNNING_TOOLTIP,
  STOPPING_TOOLTIP,
  TERMINAL_PENDING_TOOLTIP,
} from './AgentLifecycleActions';
import { AlertToastGroup } from './AlertToastGroup';

afterEach(() => {
  vi.unstubAllGlobals();
});

const AGENT_ID = '11111111-1111-4111-8111-111111111111';

// `AgentLifecycleActions` calls `addNotification` on a failed action and
// `useAgentStore`'s `refresh()` on success — both need a real
// `NotificationProvider`; the toast itself needs `AlertToastGroup` mounted
// to assert its text (sardeenz pattern, same as `agentNotifications.test.tsx`
// defers to `Agents.test.tsx`'s full-`<App/>` toast assertion — this one
// stays a unit test by mounting just the toast group alongside it).
function renderActions(status: AgentStatus) {
  return render(
    <NotificationProvider>
      <AgentLifecycleActions agent={{ id: AGENT_ID, name: 'demo', status }} />
      <ToastProbe />
    </NotificationProvider>,
  );
}

function ToastProbe() {
  const { toastNotifications, removeToastNotification } = useNotifications();
  return <AlertToastGroup notifications={toastNotifications} onRemove={removeToastNotification} />;
}

describe('AgentLifecycleActions', () => {
  const matrix: Array<{ status: AgentStatus; start: boolean; stop: boolean }> = [
    { status: 'off', start: true, stop: false },
    { status: 'starting', start: false, stop: true },
    { status: 'running', start: false, stop: true },
    { status: 'stopping', start: false, stop: false },
    { status: 'error', start: true, stop: true },
  ];

  // PatternFly's `isAriaDisabled` only renders the `aria-disabled` attribute
  // when true; an enabled button carries no attribute at all.
  function expectAriaDisabled(name: string, disabled: boolean): void {
    const button = screen.getByRole('button', { name });
    if (disabled) {
      expect(button).toHaveAttribute('aria-disabled', 'true');
    } else {
      expect(button).not.toHaveAttribute('aria-disabled');
    }
  }

  it.each(matrix)(
    'status $status: start enabled=$start, stop enabled=$stop',
    ({ status, start, stop }) => {
      stubApi({});
      renderActions(status);
      expectAriaDisabled('Start demo', !start);
      expectAriaDisabled('Stop demo', !stop);
    },
  );

  it('Open is always aria-disabled with the terminal-pending tooltip', async () => {
    stubApi({});
    renderActions('running');
    const open = screen.getByRole('button', { name: 'Open terminal of demo' });
    expect(open).toHaveAttribute('aria-disabled', 'true');
    fireEvent.mouseEnter(open);
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent(TERMINAL_PENDING_TOOLTIP);
  });

  it('the tooltip on a disabled Start (running) says "Already running."', async () => {
    stubApi({});
    renderActions('running');
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Start demo' }));
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent(ALREADY_RUNNING_TOOLTIP);
  });

  it('the tooltip on a disabled Stop (off) says "Not running."', async () => {
    stubApi({});
    renderActions('off');
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Stop demo' }));
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent(NOT_RUNNING_TOOLTIP);
  });

  it('an enabled Start shows no tooltip on hover or focus (review-80-r2 M1)', async () => {
    stubApi({});
    renderActions('off');
    const start = screen.getByRole('button', { name: 'Start demo' });
    fireEvent.mouseEnter(start);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(start).not.toHaveAttribute('aria-describedby');
    fireEvent.mouseLeave(start);
    start.focus();
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('an enabled Stop shows no tooltip on hover (review-80-r2 M1)', async () => {
    stubApi({});
    renderActions('running');
    const stop = screen.getByRole('button', { name: 'Stop demo' });
    fireEvent.mouseEnter(stop);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(stop).not.toHaveAttribute('aria-describedby');
  });

  // review-80-r3 M1: a tooltip open at the moment Start flips disabled ->
  // enabled (poll-driven, e.g. `stopping` -> `off`) must not stick open
  // empty. This fails on the round-2 code: the child-cloning Tooltip's
  // `isVisible={false}`/`trigger='manual'` toggle never runs its
  // `[isVisible]` effect (both branches already resolve to `false`), so
  // `visible` stays `true` from the hover before the transition and the
  // popper keeps rendering with empty content and `aria-describedby` set.
  it('a tooltip open when Start flips disabled -> enabled does not stick (review-80-r3 M1)', async () => {
    stubApi({});
    const { rerender } = renderActions('stopping');
    const start = screen.getByRole('button', { name: 'Start demo' });
    fireEvent.mouseEnter(start);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(STOPPING_TOOLTIP);
    rerender(
      <NotificationProvider>
        <AgentLifecycleActions agent={{ id: AGENT_ID, name: 'demo', status: 'off' }} />
        <ToastProbe />
      </NotificationProvider>,
    );
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Start demo' })).not.toHaveAttribute(
      'aria-describedby',
    );
  });

  it('both buttons say "Stopping…" while stopping', async () => {
    stubApi({});
    renderActions('stopping');
    const startButton = screen.getByRole('button', { name: 'Start demo' });
    fireEvent.mouseEnter(startButton);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(STOPPING_TOOLTIP);
    fireEvent.mouseLeave(startButton);
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Stop demo' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(STOPPING_TOOLTIP);
  });

  it('clicking Start calls POST /api/agents/<id>/start with body {}, then refreshes the list', async () => {
    const mock = stubApi({
      [`POST /api/agents/${AGENT_ID}/start`]: {
        status: 202,
        body: { id: AGENT_ID, status: 'starting' },
      },
      'GET /api/agents': { status: 200, body: [] },
    });
    renderActions('off');
    fireEvent.click(screen.getByRole('button', { name: 'Start demo' }));
    await waitFor(() => {
      expect(mock).toHaveBeenCalledWith(
        `/api/agents/${AGENT_ID}/start`,
        expect.objectContaining({ method: 'POST', body: JSON.stringify({}) }),
      );
    });
    await waitFor(() => {
      expect(mock).toHaveBeenCalledWith('/api/agents', expect.objectContaining({}));
    });
  });

  it('a pending action disables both buttons', async () => {
    let resolveStart: (() => void) | undefined;
    const mock = stubApi({});
    mock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStart = () =>
            resolve({
              ok: true,
              status: 202,
              json: async () => ({ id: AGENT_ID, status: 'starting' }),
            });
        }),
    );
    renderActions('off');
    fireEvent.click(screen.getByRole('button', { name: 'Start demo' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Start demo' })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
    });
    expect(screen.getByRole('button', { name: 'Stop demo' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Stop demo' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(ACTION_IN_PROGRESS_TOOLTIP);
    resolveStart?.();
  });

  it('409 agent_busy shows a danger toast with AGENT_BUSY_MESSAGE', async () => {
    stubApi({
      [`POST /api/agents/${AGENT_ID}/start`]: {
        status: 409,
        body: { error: { code: 'agent_busy', message: 'try again' } },
      },
    });
    renderActions('off');
    fireEvent.click(screen.getByRole('button', { name: 'Start demo' }));
    expect(
      await screen.findByText('The agent is busy. Try again in a moment.'),
    ).toBeInTheDocument();
  });

  it('404 shows a danger toast with AGENT_GONE_MESSAGE', async () => {
    stubApi({
      [`POST /api/agents/${AGENT_ID}/start`]: {
        status: 404,
        body: { error: { code: 'agent_not_found', message: 'gone' } },
      },
    });
    renderActions('off');
    fireEvent.click(screen.getByRole('button', { name: 'Start demo' }));
    expect(await screen.findByText('This agent no longer exists.')).toBeInTheDocument();
  });
});
