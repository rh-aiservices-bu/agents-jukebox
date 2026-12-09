// #143 — the kept-volumes panel: loading, the empty caveat, rows (owner and
// admin mode), the confirm-and-purge flow with its 404-as-already-purged and
// 502-keeps-the-row outcomes, the error + Retry state and the truncation
// notice in both modes (#251). The section owns its data; every test stubs
// the fetch through `stubApi` (no real network, no Keycloak).

import { stubApi } from '@agents-jukebox/client-logic/testing';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotificationProvider, useNotifications } from '../contexts/NotificationContext';
import { makeKeptVolume } from '../test/fixtures';
import { KeptVolumesSection } from './KeptVolumesSection';

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The toast surface lives in the shell (not this component), so the test
 *  renders the titles the section queued. */
function ToastProbe(): React.ReactElement {
  const { toastNotifications } = useNotifications();
  return <div data-testid="toasts">{toastNotifications.map((t) => t.title).join('|')}</div>;
}

function renderSection(mode: 'owner' | 'admin' = 'owner') {
  return render(
    <NotificationProvider>
      <KeptVolumesSection mode={mode} />
      <ToastProbe />
    </NotificationProvider>,
  );
}

describe('KeptVolumesSection', () => {
  it('shows the loading spinner before the list resolves', () => {
    stubApi({ 'GET /api/kept-volumes': { status: 200, body: { volumes: [makeKeptVolume()] } } });
    renderSection('owner');
    // The first render is synchronous: the effect's fetch has not resolved.
    expect(screen.getByLabelText('Loading kept volumes')).toBeInTheDocument();
  });

  it('owner mode: empty copy names the pre-existing-orphan caveat', async () => {
    stubApi({ 'GET /api/kept-volumes': { status: 200, body: { volumes: [] } } });
    renderSection('owner');
    expect(await screen.findByText(/Volumes kept before this version/)).toBeInTheDocument();
    expect(screen.queryByText(/An administrator can purge one/)).not.toBeInTheDocument();
  });

  it('admin mode: empty copy adds the administrator clause', async () => {
    stubApi({
      'GET /api/admin/kept-volumes': { status: 200, body: { volumes: [], truncated: false } },
    });
    renderSection('admin');
    expect(await screen.findByText(/An administrator can purge one/)).toBeInTheDocument();
  });

  it('renders a row with the agent name, PVC name and a Purge action', async () => {
    const kept = makeKeptVolume();
    stubApi({ 'GET /api/kept-volumes': { status: 200, body: { volumes: [kept] } } });
    renderSection('owner');
    expect(await screen.findByText(kept.agentName)).toBeInTheDocument();
    expect(screen.getByText(kept.pvcName)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Purge' })).toBeInTheDocument();
    // Owner mode never renders the owner sub column.
    expect(screen.queryByText(kept.ownerSub)).not.toBeInTheDocument();
  });

  it('admin mode renders the owner sub per row and the truncation notice', async () => {
    const kept = makeKeptVolume({ ownerSub: 'someone-else-sub' });
    stubApi({
      'GET /api/admin/kept-volumes': {
        status: 200,
        body: { volumes: [kept], truncated: true },
      },
    });
    renderSection('admin');
    expect(await screen.findByText('someone-else-sub')).toBeInTheDocument();
    expect(screen.getByText(/more exist than fit in one list/)).toBeInTheDocument();
  });

  it('owner mode honours truncated with the same visible notice (#251)', async () => {
    stubApi({
      'GET /api/kept-volumes': {
        status: 200,
        body: { volumes: [makeKeptVolume()], truncated: true },
      },
    });
    renderSection('owner');
    expect(await screen.findByText(/more exist than fit in one list/)).toBeInTheDocument();
    expect(screen.getByText('Kept-volume list truncated')).toBeInTheDocument();
  });

  it('purge confirms, DELETEs by name, drops the row and toasts', async () => {
    const kept = makeKeptVolume();
    const mock = stubApi({
      'GET /api/kept-volumes': { status: 200, body: { volumes: [kept] } },
      [`DELETE /api/kept-volumes/${kept.pvcName}`]: { status: 204 },
    });
    renderSection('owner');
    fireEvent.click(await screen.findByRole('button', { name: 'Purge' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Purge kept volume?')).toBeInTheDocument();
    expect(within(dialog).getByText(new RegExp(kept.pvcName))).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Purge' }));
    await screen.findByText(/Volumes kept before this version/);
    expect(screen.getByTestId('toasts')).toHaveTextContent('Kept volume purged');
    expect(mock).toHaveBeenCalledWith(
      `/api/kept-volumes/${kept.pvcName}`,
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('a 404 means already purged: the row drops with an info toast', async () => {
    const kept = makeKeptVolume();
    stubApi({
      'GET /api/kept-volumes': { status: 200, body: { volumes: [kept] } },
      [`DELETE /api/kept-volumes/${kept.pvcName}`]: {
        status: 404,
        body: { error: { code: 'kept_volume_not_found', message: 'kept volume not found' } },
      },
    });
    renderSection('owner');
    fireEvent.click(await screen.findByRole('button', { name: 'Purge' }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Purge' }),
    );
    await screen.findByText(/Volumes kept before this version/);
    expect(screen.getByTestId('toasts')).toHaveTextContent('Kept volume already purged');
  });

  it('a 502 keeps the row and shows the message inside the modal', async () => {
    const kept = makeKeptVolume();
    stubApi({
      'GET /api/kept-volumes': { status: 200, body: { volumes: [kept] } },
      [`DELETE /api/kept-volumes/${kept.pvcName}`]: {
        status: 502,
        body: {
          error: {
            code: 'kept_volume_delete_failed',
            message: 'the kept volume could not be deleted; it is still listed',
          },
        },
      },
    });
    renderSection('owner');
    fireEvent.click(await screen.findByRole('button', { name: 'Purge' }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Purge' }),
    );
    expect(await screen.findByText(/it is still listed/)).toBeInTheDocument();
    expect(screen.getByText(kept.pvcName)).toBeInTheDocument();
  });

  it('a failed load shows the alert and Retry refetches', async () => {
    const handlers: Record<string, { status: number; body?: unknown }> = {
      'GET /api/kept-volumes': {
        status: 500,
        body: { error: { code: 'internal', message: 'db read failed' } },
      },
    };
    stubApi(handlers);
    renderSection('owner');
    expect(await screen.findByText('db read failed')).toBeInTheDocument();
    handlers['GET /api/kept-volumes'] = {
      status: 200,
      body: { volumes: [makeKeptVolume()] },
    };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('kept-demo')).toBeInTheDocument();
  });
});
