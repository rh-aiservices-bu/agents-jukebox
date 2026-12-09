import { stubApi } from '@agents-jukebox/client-logic/testing';
import { fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useNotifications } from '../contexts/NotificationContext';
import { AGENT_OWNED, AGENT_SHARED, authenticatedApi, toSummary } from '../test/fixtures';
import { renderWithProviders } from '../test/renderWithProviders';
import { AgentCardMenu } from './AgentCardMenu';
import { AlertToastGroup } from './AlertToastGroup';

afterEach(() => {
  vi.unstubAllGlobals();
});

function ToastProbe() {
  const { toastNotifications, removeToastNotification } = useNotifications();
  return <AlertToastGroup notifications={toastNotifications} onRemove={removeToastNotification} />;
}

async function openMenu(name: string) {
  fireEvent.click(await screen.findByRole('button', { name: `Actions for ${name}` }));
}

describe('AgentCardMenu (#380)', () => {
  it('Start/Stop enablement matches the status and a click posts once then refreshes', async () => {
    const agent = { ...toSummary(AGENT_OWNED), status: 'off' as const };
    const handlers = authenticatedApi(undefined, {
      [`POST /api/agents/${agent.id}/start`]: { status: 200, body: agent },
    });
    const mock = stubApi(handlers);
    renderWithProviders(<AgentCardMenu agent={agent} onDelete={vi.fn()} />, { route: '/agents' });

    await openMenu('demo');
    expect(screen.getByRole('menuitem', { name: 'Start' })).not.toHaveAttribute('aria-disabled');
    expect(screen.getByRole('menuitem', { name: 'Stop' })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Start' }));
    await vi.waitFor(() =>
      expect(mock).toHaveBeenCalledWith(`/api/agents/${agent.id}/start`, expect.anything()),
    );
    await vi.waitFor(() => expect(mock).toHaveBeenCalledWith('/api/agents', expect.anything()));
  });

  it('Share/Configure navigate with the tab param; Delete calls onDelete', async () => {
    const agent = toSummary(AGENT_OWNED);
    const onDelete = vi.fn();
    stubApi(authenticatedApi());
    renderWithProviders(<AgentCardMenu agent={agent} onDelete={onDelete} />, { route: '/agents' });

    await openMenu('demo');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Share' }));
    await vi.waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(`/agents/${agent.id}?tab=sharing`),
    );

    await openMenu('demo');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Configure' }));
    await vi.waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent(
        `/agents/${agent.id}?tab=configuration`,
      ),
    );

    await openMenu('demo');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(onDelete).toHaveBeenCalledWith(agent);
  });

  it('shared agents get Configure but no Share or Delete', async () => {
    const agent = toSummary(AGENT_SHARED);
    stubApi(authenticatedApi());
    renderWithProviders(<AgentCardMenu agent={agent} onDelete={vi.fn()} />, { route: '/agents' });

    await openMenu(agent.name);
    expect(screen.getByRole('menuitem', { name: 'Configure' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Share' })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).not.toBeInTheDocument();
  });

  it('a failed start toasts the mapped copy', async () => {
    const agent = { ...toSummary(AGENT_OWNED), status: 'off' as const };
    stubApi(
      authenticatedApi(undefined, {
        [`POST /api/agents/${agent.id}/start`]: {
          status: 404,
          body: { error: { code: 'agent_not_found', message: 'gone' } },
        },
      }),
    );
    renderWithProviders(
      <>
        <AgentCardMenu agent={agent} onDelete={vi.fn()} />
        <ToastProbe />
      </>,
      { route: '/agents' },
    );

    await openMenu('demo');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Start' }));
    expect(await screen.findByText('This agent no longer exists.')).toBeInTheDocument();
  });
});
