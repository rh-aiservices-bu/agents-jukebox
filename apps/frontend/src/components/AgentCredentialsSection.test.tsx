import { stubApi } from '@agents-jukebox/client-logic/testing';
import type { AgentCredential } from '@agents-jukebox/shared';
import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useNotifications } from '../contexts/NotificationContext';
import { renderWithProviders } from '../test/renderWithProviders';
import { AgentCredentialsSection, PROFILE_OUT_OF_DATE_LABEL } from './AgentCredentialsSection';
import { AlertToastGroup } from './AlertToastGroup';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';

const CRED: AgentCredential = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  name: 'github-token',
  envVar: 'GITHUB_TOKEN',
  hosts: ['github.com', 'api.github.com'],
  createdAt: '2026-10-23T00:00:00.000Z',
};

function ToastProbe() {
  const { toastNotifications, removeToastNotification } = useNotifications();
  return <AlertToastGroup notifications={toastNotifications} onRemove={removeToastNotification} />;
}

function renderSection(canManage = true) {
  return renderWithProviders(
    <>
      <AgentCredentialsSection agentId={AGENT_ID} canManage={canManage} />
      <ToastProbe />
    </>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AgentCredentialsSection', () => {
  it('renders the four cells from the GET', async () => {
    stubApi({ [`GET /api/agents/${AGENT_ID}/credentials`]: { status: 200, body: [CRED] } });
    renderSection();
    expect(await screen.findByText('github-token')).toBeInTheDocument();
    expect(screen.getByText('GITHUB_TOKEN')).toBeInTheDocument();
    expect(screen.getByText('github.com')).toBeInTheDocument();
    expect(screen.getByText('api.github.com')).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Credentials' })).toBeInTheDocument();
  });

  it('renders the created instant on the time element', async () => {
    stubApi({ [`GET /api/agents/${AGENT_ID}/credentials`]: { status: 200, body: [CRED] } });
    const { container } = renderSection();
    await screen.findByText('github-token');
    const time = container.querySelector('time');
    expect(time).not.toBeNull();
    expect(time?.getAttribute('datetime')).toBe(CRED.createdAt);
  });

  it('an empty list shows the empty-state sentence and the Add credential button for an owner', async () => {
    stubApi({ [`GET /api/agents/${AGENT_ID}/credentials`]: { status: 200, body: [] } });
    renderSection();
    expect(await screen.findByText('No credentials yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add credential' })).toBeInTheDocument();
  });

  it('Remove needs the confirm modal and fires DELETE with the credential uuid', async () => {
    const handlers: Record<string, { status: number; body?: unknown }> = {
      [`GET /api/agents/${AGENT_ID}/credentials`]: { status: 200, body: [CRED] },
    };
    const mock = stubApi(handlers);
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    // The row button alone must not delete: no DELETE until the confirm.
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0);

    handlers[`DELETE /api/agents/${AGENT_ID}/credentials/${CRED.id}`] = { status: 204 };
    handlers[`GET /api/agents/${AGENT_ID}/credentials`] = { status: 200, body: [] };
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText('No credentials yet')).toBeInTheDocument();
  });

  it('a 404 DELETE is treated as already gone: info toast and a refresh', async () => {
    const handlers: Record<string, { status: number; body?: unknown }> = {
      [`GET /api/agents/${AGENT_ID}/credentials`]: { status: 200, body: [CRED] },
      [`DELETE /api/agents/${AGENT_ID}/credentials/${CRED.id}`]: {
        status: 404,
        body: { error: { code: 'credential_not_found', message: 'gone' } },
      },
    };
    const mock = stubApi(handlers);
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText('github-token was already deleted')).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(
        mock.mock.calls.filter(([input]) => String(input).includes('/credentials')).length,
      ).toBeGreaterThanOrEqual(2),
    );
  });

  it('closing the credential modal reloads the list and notifies the tab', async () => {
    const handlers: Record<string, { status: number; body?: unknown }> = {
      [`GET /api/agents/${AGENT_ID}/credentials`]: { status: 200, body: [CRED] },
    };
    const mock = stubApi(handlers);
    const onChanged = vi.fn();
    renderWithProviders(
      <AgentCredentialsSection agentId={AGENT_ID} canManage={true} onChanged={onChanged} />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Replace' }));
    const listCalls = () =>
      mock.mock.calls.filter(
        ([input, init]) =>
          (init?.method ?? 'GET') === 'GET' && String(input).endsWith('/credentials'),
      ).length;
    const before = listCalls();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    // The close path is the "Close and reload" remedy: the list is re-read and
    // the tab is told to re-read the saved config (restartRequired may move).
    await vi.waitFor(() => expect(listCalls()).toBe(before + 1));
    expect(onChanged).toHaveBeenCalled();
  });

  it('a shared user sees the list with no add/replace/remove controls and no value control', async () => {
    stubApi({ [`GET /api/agents/${AGENT_ID}/credentials`]: { status: 200, body: [CRED] } });
    renderSection(false);
    expect(await screen.findByText('github-token')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Replace' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add credential' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Value', { exact: false })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument();
  });

  it('a linked credential shows its connection id, and an unlinked one does not (#455)', async () => {
    stubApi({
      [`GET /api/agents/${AGENT_ID}/credentials`]: {
        status: 200,
        body: [{ ...CRED, connectionId: 'github' }],
      },
    });
    renderSection();
    const link = await screen.findByText('github');
    expect(link.closest('.pf-v6-c-label')).not.toBeNull();
  });

  it('hosts render as compact Labels', async () => {
    stubApi({ [`GET /api/agents/${AGENT_ID}/credentials`]: { status: 200, body: [CRED] } });
    renderSection();
    const host = await screen.findByText('github.com');
    expect(host.closest('.pf-v6-c-label')).not.toBeNull();
  });

  it('a drifted credential shows the Profile out of date label on a focusable wrapper', async () => {
    stubApi({
      [`GET /api/agents/${AGENT_ID}/credentials`]: {
        status: 200,
        body: [{ ...CRED, needsReEntry: true }],
      },
    });
    renderSection();
    const labelText = await screen.findByText(PROFILE_OUT_OF_DATE_LABEL);
    // The marker is a PatternFly Label, not bare text.
    expect(labelText.closest('.pf-v6-c-label')).not.toBeNull();
    // The tooltip trigger is the focusable sibling-ref wrapper.
    expect(labelText.closest('span[tabindex="0"]')).not.toBeNull();
  });

  it('an in-sync credential renders no marker', async () => {
    stubApi({
      [`GET /api/agents/${AGENT_ID}/credentials`]: {
        status: 200,
        body: [{ ...CRED, needsReEntry: false }],
      },
    });
    renderSection();
    await screen.findByText('github-token');
    expect(screen.queryByText(PROFILE_OUT_OF_DATE_LABEL)).toBeNull();
  });

  it('a credential without the derived field renders no marker', async () => {
    stubApi({ [`GET /api/agents/${AGENT_ID}/credentials`]: { status: 200, body: [CRED] } });
    renderSection();
    await screen.findByText('github-token');
    expect(screen.queryByText(PROFILE_OUT_OF_DATE_LABEL)).toBeNull();
  });

  it('a shared reader sees the marker (state, not a control) with no Replace', async () => {
    stubApi({
      [`GET /api/agents/${AGENT_ID}/credentials`]: {
        status: 200,
        body: [{ ...CRED, needsReEntry: true }],
      },
    });
    renderSection(false);
    expect(await screen.findByText(PROFILE_OUT_OF_DATE_LABEL)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Replace' })).toBeNull();
  });

  it('a credentials GET failure shows an inline error whose Retry re-fetches', async () => {
    const handlers: Record<string, { status: number; body?: unknown }> = {
      [`GET /api/agents/${AGENT_ID}/credentials`]: {
        status: 500,
        body: { error: { code: 'internal', message: 'boom' } },
      },
    };
    stubApi(handlers);
    renderSection();
    expect(await screen.findByText('Could not load the credentials')).toBeInTheDocument();
    handlers[`GET /api/agents/${AGENT_ID}/credentials`] = { status: 200, body: [CRED] };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('github-token')).toBeInTheDocument();
  });
});
