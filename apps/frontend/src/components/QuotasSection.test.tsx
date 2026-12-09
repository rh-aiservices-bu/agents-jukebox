// #374 — the idle periods and the keep-running cap in the admin Quotas form:
// server values render, an invalid value blocks Save, and a save sends only
// the changed key (the partial-patch contract), re-seeding from the reply.

import { stubApi } from '@agents-jukebox/client-logic/testing';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotificationProvider, useNotifications } from '../contexts/NotificationContext';
import { authenticatedApi, makeQuotasUsage } from '../test/fixtures';
import { QuotasSection } from './QuotasSection';

afterEach(() => {
  vi.unstubAllGlobals();
});

function ToastProbe() {
  const { toastNotifications } = useNotifications();
  return <div data-testid="toasts">{toastNotifications.map((t) => t.title).join('|')}</div>;
}

function renderSection() {
  render(
    <NotificationProvider>
      <QuotasSection />
      <ToastProbe />
    </NotificationProvider>,
  );
}

describe('QuotasSection — idle settings (#374)', () => {
  it('renders the server values for the three new inputs', async () => {
    stubApi(
      authenticatedApi(undefined, {
        'GET /api/quotas': {
          status: 200,
          body: makeQuotasUsage({
            idleStopMinutes: 25,
            idleStopTerminalMinutes: 90,
            maxKeepRunningMinutes: 300,
          }),
        },
      }),
    );
    renderSection();
    expect(await screen.findByLabelText('Idle stop for chat agents (minutes)')).toHaveValue(25);
    expect(screen.getByLabelText('Idle stop for terminal agents (minutes)')).toHaveValue(90);
    expect(screen.getByLabelText('Keep-running cap (minutes)')).toHaveValue(300);
    expect(screen.getByText(/0 disables the idle stop for chat agents/)).toBeInTheDocument();
    expect(screen.getByText(/0 forbids the switch/)).toBeInTheDocument();
  });

  it('an invalid value blocks Save', async () => {
    stubApi(authenticatedApi());
    renderSection();
    const input = await screen.findByLabelText('Idle stop for chat agents (minutes)');
    fireEvent.change(input, { target: { value: '-1' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('a changed value sends only that key and the reply re-seeds the form', async () => {
    const mock = stubApi(
      authenticatedApi(undefined, {
        'PUT /api/admin/quotas': {
          status: 200,
          body: {
            maxAgentsPerUser: 5,
            maxRunningAgentsPerUser: 2,
            maxKeptVolumesPerUser: 5,
            idleStopMinutes: 30,
            idleStopTerminalMinutes: 45,
            maxKeepRunningMinutes: 480,
          },
        },
      }),
    );
    renderSection();
    const input = await screen.findByLabelText('Idle stop for terminal agents (minutes)');
    fireEvent.change(input, { target: { value: '45' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await vi.waitFor(() =>
      expect(mock).toHaveBeenCalledWith(
        '/api/admin/quotas',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ idleStopTerminalMinutes: 45 }),
        }),
      ),
    );
    expect(await screen.findByText('Quotas saved')).toBeInTheDocument();
    expect(input).toHaveValue(45);
  });
});
