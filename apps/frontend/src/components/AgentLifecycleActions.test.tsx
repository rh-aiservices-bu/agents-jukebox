import type { AgentStatus } from '@agents-jukebox/shared';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotificationProvider, useNotifications } from '../contexts/NotificationContext';
import { AGENT_BUSY_MESSAGE } from '@agents-jukebox/client-logic/agentApi';
import { stubApi } from '@agents-jukebox/client-logic/testing';
import {
  ACTION_IN_PROGRESS_TOOLTIP,
  AgentLifecycleActions,
  type AgentLifecycleActionsProps,
  ALREADY_RUNNING_TOOLTIP,
  NOT_RUNNING_TOOLTIP,
  STOPPING_TOOLTIP,
} from './AgentLifecycleActions';
import { AlertToastGroup } from './AlertToastGroup';

afterEach(() => {
  vi.unstubAllGlobals();
});

const AGENT_ID = '11111111-1111-4111-8111-111111111111';

const L4_ONLY_COPY =
  'the gateway refuses credentialed rules for hosts it has not been configured to inspect; an administrator must enable L7 inspection or set allow_uninspected_credentials for the host';

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}

// `AgentLifecycleActions` calls `addNotification` on a failed action and
// `useAgentStore`'s `refresh()` on success — both need a real
// `NotificationProvider`; the toast itself needs `AlertToastGroup` mounted
// to assert its text (sardeenz pattern, same as `agentNotifications.test.tsx`
// defers to `Agents.test.tsx`'s full-`<App/>` toast assertion — this one
// stays a unit test by mounting just the toast group alongside it). The Open
// button (#81) navigates with `useNavigate`, so a `MemoryRouter` + a
// location probe are needed too.
function renderActions(status: AgentStatus, props: Partial<AgentLifecycleActionsProps> = {}) {
  return render(
    <MemoryRouter>
      <NotificationProvider>
        <AgentLifecycleActions agent={{ id: AGENT_ID, name: 'demo', status }} {...props} />
        <ToastProbe />
        <LocationProbe />
      </NotificationProvider>
    </MemoryRouter>,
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

  it('Open is enabled for a running agent and navigates to the agent page', async () => {
    stubApi({});
    renderActions('running');
    const open = screen.getByRole('button', { name: 'Open terminal of demo' });
    expect(open).not.toHaveAttribute('aria-disabled');
    fireEvent.click(open);
    await waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(`/agents/${AGENT_ID}`),
    );
  });

  it.each(['off', 'starting', 'stopping', 'error'] as const)(
    'Open is aria-disabled with the not-running tooltip when status is %s',
    async (status) => {
      stubApi({});
      renderActions(status);
      const open = screen.getByRole('button', { name: 'Open terminal of demo' });
      expect(open).toHaveAttribute('aria-disabled', 'true');
      fireEvent.mouseEnter(open);
      const tooltip = await screen.findByRole('tooltip');
      expect(tooltip).toHaveTextContent(NOT_RUNNING_TOOLTIP);
    },
  );

  it('showOpen={false} renders no Open button', () => {
    stubApi({});
    renderActions('running', { showOpen: false });
    expect(screen.queryByRole('button', { name: 'Open terminal of demo' })).not.toBeInTheDocument();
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
      <MemoryRouter>
        <NotificationProvider>
          <AgentLifecycleActions agent={{ id: AGENT_ID, name: 'demo', status: 'off' }} />
          <ToastProbe />
          <LocationProbe />
        </NotificationProvider>
      </MemoryRouter>,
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
        status: 200,
        body: { id: AGENT_ID, status: 'starting' },
      },
      'GET /api/agents': {
        status: 200,
        body: { agents: [], total: 0, truncated: false },
      },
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
              status: 200,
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
    // #148 — the OTHER disabled button's tooltip: hovering Start after the
    // click covers `startTooltip`'s `pending !== null` branch (Stop's hover
    // above already covered `stopTooltip`'s).
    fireEvent.mouseLeave(screen.getByRole('button', { name: 'Stop demo' }));
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Start demo' }));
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
    expect(await screen.findByText(AGENT_BUSY_MESSAGE)).toBeInTheDocument();
  });

  it('a 502 credential_rule_l4_only shows a danger toast with the fixed copy', async () => {
    stubApi({
      [`POST /api/agents/${AGENT_ID}/start`]: {
        status: 502,
        body: { error: { code: 'credential_rule_l4_only', message: L4_ONLY_COPY } },
      },
    });
    renderActions('off');
    fireEvent.click(screen.getByRole('button', { name: 'Start demo' }));
    expect(await screen.findByText(L4_ONLY_COPY)).toBeInTheDocument();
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
