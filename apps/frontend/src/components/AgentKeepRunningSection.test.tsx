// #374 — the Configuration tab's keep-running switch: the admin cap gate, the
// on/off writes (immediate, no Save button), the shared-user read-only line
// and the 403 mapping. Every request is stubbed (`stubApi`), no network.

import { stubApi } from '@agents-jukebox/client-logic/testing';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotificationProvider, useNotifications } from '../contexts/NotificationContext';
import { AGENT_OWNED, authenticatedApi, makeAgent, makeQuotasUsage } from '../test/fixtures';
import { AgentKeepRunningSection } from './AgentKeepRunningSection';

afterEach(() => {
  vi.unstubAllGlobals();
});

function ToastProbe() {
  const { toastNotifications } = useNotifications();
  return <div data-testid="toasts">{toastNotifications.map((t) => t.title).join('|')}</div>;
}

function renderSection(opts?: {
  canManage?: boolean;
  agent?: typeof AGENT_OWNED;
  onChanged?: (until: string | null) => void;
}) {
  const onChanged = opts?.onChanged ?? vi.fn();
  render(
    <NotificationProvider>
      <AgentKeepRunningSection
        agent={opts?.agent ?? AGENT_OWNED}
        canManage={opts?.canManage ?? true}
        onChanged={onChanged}
      />
      <ToastProbe />
    </NotificationProvider>,
  );
  return { onChanged };
}

describe('AgentKeepRunningSection (#374)', () => {
  it('a 0 cap renders a disabled switch and the administrator copy', async () => {
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/quotas': {
          status: 200,
          body: makeQuotasUsage({ maxKeepRunningMinutes: 0 }),
        },
      }),
    );
    renderSection();
    expect(await screen.findByText('Disabled by your administrator.')).toBeInTheDocument();
    expect(screen.getByLabelText('Keep running')).toBeDisabled();
  });

  it('turning it on PUTs the selected minutes and renders the returned expiry', async () => {
    const until = new Date(Date.now() + 60 * 60_000).toISOString();
    const mock = stubApi(
      authenticatedApi(undefined, {
        'GET /api/quotas': {
          status: 200,
          body: makeQuotasUsage({ maxKeepRunningMinutes: 120 }),
        },
        [`PUT /api/agents/${AGENT_OWNED.id}/keep-running`]: {
          status: 200,
          body: { keepRunningUntil: until, maxKeepRunningMinutes: 120 },
        },
      }),
    );
    const { onChanged } = renderSection();
    const toggle = await screen.findByLabelText('Keep running');
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledWith(until));
    expect(mock).toHaveBeenCalledWith(
      `/api/agents/${AGENT_OWNED.id}/keep-running`,
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ minutes: 60 }),
      }),
    );
    expect(await screen.findByText(/Kept running until/)).toBeInTheDocument();
  });

  it('turning it off PUTs 0 and reports the null expiry', async () => {
    const until = new Date(Date.now() + 60 * 60_000).toISOString();
    const agent = makeAgent({ keepRunningUntil: until });
    const mock = stubApi(
      authenticatedApi(undefined, {
        'GET /api/quotas': {
          status: 200,
          body: makeQuotasUsage({ maxKeepRunningMinutes: 120 }),
        },
        [`PUT /api/agents/${agent.id}/keep-running`]: {
          status: 200,
          body: { keepRunningUntil: null, maxKeepRunningMinutes: 120 },
        },
      }),
    );
    const { onChanged } = renderSection({ agent });
    const toggle = await screen.findByLabelText('Keep running');
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledWith(null));
    expect(mock).toHaveBeenCalledWith(
      `/api/agents/${agent.id}/keep-running`,
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ minutes: 0 }) }),
    );
  });

  it('a shared user sees the read-only line and no switch', async () => {
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/quotas': {
          status: 200,
          body: makeQuotasUsage({ maxKeepRunningMinutes: 120 }),
        },
      }),
    );
    renderSection({ canManage: false });
    expect(await screen.findByText('The agent sleeps when it is idle.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Keep running')).not.toBeInTheDocument();
  });

  it('a 403 keep_running_forbidden maps to the administrator copy', async () => {
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/quotas': {
          status: 200,
          body: makeQuotasUsage({ maxKeepRunningMinutes: 120 }),
        },
        [`PUT /api/agents/${AGENT_OWNED.id}/keep-running`]: {
          status: 403,
          body: {
            error: { code: 'keep_running_forbidden', message: 'an administrator has forbidden it' },
          },
        },
      }),
    );
    renderSection();
    fireEvent.click(await screen.findByLabelText('Keep running'));
    expect(
      await screen.findByText('An administrator has forbidden the keep-running switch.'),
    ).toBeInTheDocument();
  });
});
