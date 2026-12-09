import { HARNESS_NAMES } from '@agents-jukebox/shared';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type StubReply, stubApi } from '@agents-jukebox/client-logic/testing';
import { makeHarnessEntry } from '../test/fixtures';
import { HarnessCatalogSection } from './HarnessCatalogSection';

afterEach(() => {
  vi.unstubAllGlobals();
});

const NON_OMPBOX_KEYS = HARNESS_NAMES.filter((key) => key !== 'ompbox');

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

  it('#354 shows the chat badge and the session declaration lines', async () => {
    stubApi({
      'GET /api/admin/harnesses': {
        status: 200,
        body: [
          makeHarnessEntry({
            key: 'ocbox',
            interfaces: ['terminal', 'chat'],
            sessionCommand: ['opencode', 'acp'],
            sessionResume: true,
          }),
          makeHarnessEntry({ key: 'qcbox' }),
        ],
      },
    });
    render(<HarnessCatalogSection />);
    expect(await screen.findByText('Chat')).toBeInTheDocument();
    expect(screen.getAllByText('Chat')).toHaveLength(1);
    expect(screen.getByText('Interfaces: terminal, chat')).toBeInTheDocument();
    expect(screen.getByText('Interfaces: terminal')).toBeInTheDocument();
    expect(screen.getByText('Session command: opencode acp')).toBeInTheDocument();
    expect(screen.getByText('Session command: none')).toBeInTheDocument();
    expect(screen.getByText('Session resume: yes')).toBeInTheDocument();
    expect(screen.getByText('Session resume: no')).toBeInTheDocument();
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

  const CREATED_PIN = `quay.io/example/ompbox:1@sha256:${'b'.repeat(64)}`;

  it('the Add harness action offers only the keys missing from the catalog', async () => {
    stubApi({
      'GET /api/admin/harnesses': {
        status: 200,
        body: NON_OMPBOX_KEYS.map((key) => makeHarnessEntry({ key })),
      },
    });
    render(<HarnessCatalogSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add harness' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Add harness' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Key' }));
    const options = await screen.findAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent('ompbox');
  });

  it('no Add harness action when every row exists', async () => {
    stubApi({
      'GET /api/admin/harnesses': {
        status: 200,
        body: HARNESS_NAMES.map((key) => makeHarnessEntry({ key })),
      },
    });
    render(<HarnessCatalogSection />);
    expect(await screen.findByText('ccbox')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add harness' })).not.toBeInTheDocument();
  });

  it('create POSTs the CreateHarnessRequest and reloads', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/harnesses': {
        status: 200,
        body: NON_OMPBOX_KEYS.map((key) => makeHarnessEntry({ key })),
      },
      'POST /api/admin/harnesses': {
        status: 201,
        body: makeHarnessEntry({
          key: 'ompbox',
          displayName: 'OMP box',
          image: CREATED_PIN,
          cpu: '4',
          memory: '8Gi',
        }),
      },
    };
    const mock = stubApi(handlers);
    render(<HarnessCatalogSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add harness' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Key' })),
    );
    fireEvent.change(screen.getByLabelText('Image', { exact: false }), {
      target: { value: CREATED_PIN },
    });
    fireEvent.change(screen.getByLabelText('CPU limit', { exact: false }), {
      target: { value: '4' },
    });
    fireEvent.change(screen.getByLabelText('Memory limit', { exact: false }), {
      target: { value: '8Gi' },
    });
    handlers['GET /api/admin/harnesses'] = {
      status: 200,
      body: [
        ...NON_OMPBOX_KEYS.map((key) => makeHarnessEntry({ key })),
        makeHarnessEntry({ key: 'ompbox', displayName: 'OMP box' }),
      ],
    };
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('OMP box')).toBeInTheDocument();

    const posts = mock.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.[0]).toBe('/api/admin/harnesses');
    expect(JSON.parse(String(posts[0]?.[1]?.body))).toEqual({
      key: 'ompbox',
      displayName: null,
      image: CREATED_PIN,
      tag: null,
      digest: null,
      defaultCommand: [],
      interfaces: ['terminal'],
      sessionCommand: [],
      sessionResume: false,
      cpu: '4',
      memory: '8Gi',
      volumeSize: null,
      enabled: true,
      profileTemplate: null,
      // #113 — the catalog pair now travels on every create.
      exposedPort: null,
      serviceName: null,
    });
  });

  it('Delete asks for confirmation and sends nothing on Cancel', async () => {
    const mock = stubApi({
      'GET /api/admin/harnesses': { status: 200, body: [makeHarnessEntry()] },
    });
    render(<HarnessCatalogSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete ccbox' }));
    expect(await screen.findByText('Delete harness ccbox?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0);
  });

  it('Delete sends the DELETE and reloads on confirm', async () => {
    const handlers: Record<string, StubReply> = {
      'GET /api/admin/harnesses': { status: 200, body: [makeHarnessEntry()] },
      'DELETE /api/admin/harnesses/ccbox': { status: 204 },
    };
    const mock = stubApi(handlers);
    render(<HarnessCatalogSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete ccbox' }));
    handlers['GET /api/admin/harnesses'] = { status: 200, body: [] };
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.getByText(/never a migration failure/)).toBeInTheDocument());

    const deletes = mock.mock.calls.filter(([, init]) => init?.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.[0]).toBe('/api/admin/harnesses/ccbox');
    const gets = mock.mock.calls.filter(([, init]) => (init?.method ?? 'GET') === 'GET');
    expect(gets).toHaveLength(2);
  });

  it('a harness_in_use 409 keeps the dialog open with the server message', async () => {
    const inUse = '3 agent(s) use this harness; disable it instead of deleting it';
    const mock = stubApi({
      'GET /api/admin/harnesses': { status: 200, body: [makeHarnessEntry()] },
      'DELETE /api/admin/harnesses/ccbox': {
        status: 409,
        body: { error: { code: 'harness_in_use', message: inUse } },
      },
    });
    render(<HarnessCatalogSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete ccbox' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    expect(await within(dialog).findByText(inUse)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    const gets = mock.mock.calls.filter(([, init]) => (init?.method ?? 'GET') === 'GET');
    expect(gets).toHaveLength(1);
  });

  it('the empty state names the real cause and still offers Add harness', async () => {
    stubApi({ 'GET /api/admin/harnesses': { status: 200, body: [] } });
    render(<HarnessCatalogSection />);
    expect(await screen.findByText(/deleted after startup/)).toBeInTheDocument();
    expect(screen.getByText(/never a migration failure/)).toBeInTheDocument();
    expect(
      screen.getByText(/re-creates missing keys from the compiled defaults/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add harness' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Key' }));
    const options = await screen.findAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([...HARNESS_NAMES]);
  });
});
