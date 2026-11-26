import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type StubReply, stubApi } from '../test/api';
import { makeHarnessEntry } from '../test/fixtures';
import { HarnessCatalogSection } from './HarnessCatalogSection';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('HarnessCatalogSection', () => {
  it('renders the fetched rows: display name, key, state, pin, resources, volume', async () => {
    stubApi({
      'GET /api/admin/harnesses': {
        status: 200,
        body: [
          makeHarnessEntry({ displayName: 'Claude Code box' }),
          makeHarnessEntry({ key: 'qcbox', enabled: false }),
        ],
      },
    });
    render(<HarnessCatalogSection />);
    expect(await screen.findByText('Claude Code box')).toBeInTheDocument();
    expect(screen.getByText('qcbox')).toBeInTheDocument();
    expect(screen.getAllByText('Enabled')).toHaveLength(1);
    expect(screen.getByText('Disabled')).toBeInTheDocument();
    expect(screen.getAllByText(/@sha256:/)).toHaveLength(2);
    expect(screen.getAllByText('2 CPU · 4Gi')).toHaveLength(2);
    expect(screen.getAllByText('Volume size: platform default')).toHaveLength(2);
  });

  it('the card shows the last-editor provenance', async () => {
    stubApi({
      'GET /api/admin/harnesses': {
        status: 200,
        body: [makeHarnessEntry({ updatedBy: 'admin-sub', updatedAt: '2026-11-20T10:00:00.000Z' })],
      },
    });
    render(<HarnessCatalogSection />);
    expect(await screen.findByText(/Last edited by admin-sub at/)).toBeInTheDocument();
  });

  it('a never-edited row says Platform default', async () => {
    stubApi({
      'GET /api/admin/harnesses': { status: 200, body: [makeHarnessEntry()] },
    });
    render(<HarnessCatalogSection />);
    expect(
      await screen.findByText(/Platform default — no administrator has edited this row/),
    ).toBeInTheDocument();
  });

  it('Edit opens the modal for that row', async () => {
    stubApi({
      'GET /api/admin/harnesses': { status: 200, body: [makeHarnessEntry()] },
    });
    render(<HarnessCatalogSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit ccbox' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText('Edit harness ccbox')).toBeInTheDocument();
  });

  it('a disable round-trip PUTs enabled:false and reloads the list', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/harnesses': { status: 200, body: [makeHarnessEntry()] },
      'PUT /api/admin/harnesses/ccbox': {
        status: 200,
        body: makeHarnessEntry({ enabled: false }),
      },
    };
    const mock = stubApi(handlers);
    render(<HarnessCatalogSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit ccbox' }));
    // Let the Modal's deferred focus-trap activation run before the save
    // unmounts it (a synchronous mount→save→unmount trips focus-trap).
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Display name')));
    fireEvent.click(screen.getByLabelText('Listed in the agent create form'));
    // The reload after saving sees the updated row.
    handlers['GET /api/admin/harnesses'] = {
      status: 200,
      body: [makeHarnessEntry({ enabled: false })],
    };
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByText('Disabled')).toBeInTheDocument());

    const puts = mock.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(puts).toHaveLength(1);
    expect(JSON.parse(String(puts[0]?.[1]?.body))).toMatchObject({ enabled: false });
    const gets = mock.mock.calls.filter(([, init]) => (init?.method ?? 'GET') === 'GET');
    expect(gets).toHaveLength(2);
  });

  it('a fetch failure shows the message and Retry reloads the list', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/harnesses': {
        status: 500,
        body: { error: { code: 'internal', message: 'boom' } },
      },
    };
    stubApi(handlers);
    render(<HarnessCatalogSection />);
    expect(await screen.findByText('Could not load the harness catalog')).toBeInTheDocument();
    expect(screen.getByText('boom')).toBeInTheDocument();
    handlers['GET /api/admin/harnesses'] = { status: 200, body: [makeHarnessEntry()] };
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('ccbox')).toBeInTheDocument();
  });
});
