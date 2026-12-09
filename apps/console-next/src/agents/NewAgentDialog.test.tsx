import type { CurrentUserResponse } from '@agents-jukebox/shared';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionContext, type SessionUser } from '../auth/AuthGate';
import { AgentsContext } from '../data/agents';
import { renderWithUi } from '../test/renderApp';
import { NewAgentDialog } from './NewAgentDialog';

const USER: CurrentUserResponse = {
  sub: 'user-sub',
  username: 'console-user',
  groups: ['admins'],
  roles: ['admin'],
  authMode: 'oauth',
  expiresAt: '2030-01-01T00:00:00.000Z',
};

const JSON_OFFERING = JSON.stringify({
  metadata: { id: 'demo', name: 'Demo' },
  runtime: { harness: 'ocbox', image: 'quay.io/example/demo:1' },
  configuration: { connections: [] },
});

const INDEX = {
  examples: [
    {
      id: 'demo',
      name: 'Demo example',
      summary: 'A demo offering',
      file: 'examples/demo/offering.json',
    },
  ],
};

type Reply = { status: number; body?: unknown };

function stubApi(handlers: Record<string, Reply>) {
  const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const key = `${init?.method ?? 'GET'} ${url.pathname}`;
    const reply = handlers[key] ?? {
      status: 404,
      body: { error: { code: 'route_not_found', message: 'not stubbed' } },
    };
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      headers: new Headers(),
      json: async () => reply.body,
      text: async () =>
        typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? ''),
    };
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

function session(recordStoreUrl?: string): SessionUser {
  return {
    user: USER,
    authInfo: {
      mode: 'oauth',
      oauthLoginUrl: '/api/auth/login',
      ...(recordStoreUrl === undefined ? {} : { recordStoreUrl }),
    },
    signOut: vi.fn(async () => undefined),
  };
}

function renderDialog(
  options: { recordStoreUrl?: string; onCreated?: (agent: unknown) => void } = {},
) {
  return renderWithUi(
    <SessionContext.Provider value={session(options.recordStoreUrl)}>
      <AgentsContext.Provider
        value={{
          agents: [],
          loading: false,
          truncated: false,
          interfaces: undefined,
          refresh: vi.fn(async () => undefined),
        }}
      >
        <NewAgentDialog onClose={vi.fn()} onCreated={options.onCreated} />
      </AgentsContext.Provider>
    </SessionContext.Provider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('NewAgentDialog', () => {
  it('creates from a bundled example and shows the success view', async () => {
    const mock = stubApi({
      'GET /next/examples/index.json': { status: 200, body: INDEX },
      'GET /next/examples/demo/offering.json': { status: 200, body: JSON_OFFERING },
      'POST /api/agents/from-offering': {
        status: 200,
        body: {
          agent: { id: 'a9', name: 'demo', offering: { id: 'demo', name: 'Demo' } },
          setup: { ready: false, missing: [{ kind: 'connection', name: 'model' }] },
        },
      },
    });
    const onCreated = vi.fn();
    renderDialog({ recordStoreUrl: 'https://record.example', onCreated });

    fireEvent.click(await screen.findByRole('button', { name: /Demo example/ }));
    expect(await screen.findByText('Harness')).toBeInTheDocument();
    expect(screen.getByText('A demo offering')).toBeInTheDocument();
    expect(screen.getByDisplayValue('demo')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open the Record Store' })).toHaveAttribute(
      'href',
      'https://record.example',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Create agent' }));
    expect(await screen.findByText(/was created/)).toBeInTheDocument();
    expect(screen.getByText(/connection still needs to be configured/)).toBeInTheDocument();
    expect(onCreated).toHaveBeenCalledTimes(1);
    const post = mock.mock.calls.find(([url]) => String(url) === '/api/agents/from-offering');
    expect(post).toBeDefined();
    const body = JSON.parse(String(post?.[1]?.body)) as {
      name: string;
      offering: { document: string };
      idempotencyKey: string;
    };
    expect(body.name).toBe('demo');
    expect(body.offering.document).toBe(JSON_OFFERING);
    expect(body.idempotencyKey.length).toBeGreaterThan(0);
  });

  it('shows a 422 refusal and its rule names', async () => {
    stubApi({
      'GET /next/examples/index.json': { status: 200, body: INDEX },
      'GET /next/examples/demo/offering.json': { status: 200, body: JSON_OFFERING },
      'POST /api/agents/from-offering': {
        status: 422,
        body: {
          error: { code: 'offering_unsupported', message: 'The offering is not supported.' },
          requirements: ['harness_not_in_catalog'],
        },
      },
    });
    renderDialog();
    fireEvent.click(await screen.findByRole('button', { name: /Demo example/ }));
    await screen.findByText('Harness');
    fireEvent.click(screen.getByRole('button', { name: 'Create agent' }));
    expect(await screen.findByText('The offering is not supported.')).toBeInTheDocument();
    expect(screen.getByText('harness_not_in_catalog')).toBeInTheDocument();
  });

  it('hides the Record Store link when the console does not configure it', async () => {
    stubApi({ 'GET /next/examples/index.json': { status: 200, body: INDEX } });
    renderDialog();
    await screen.findByRole('button', { name: /Demo example/ });
    expect(screen.queryByRole('link', { name: 'Open the Record Store' })).toBeNull();
  });

  it('creates from a picked file after reading it', async () => {
    const mock = stubApi({
      'GET /next/examples/index.json': { status: 200, body: { examples: [] } },
      'POST /api/agents/from-offering': {
        status: 200,
        body: {
          agent: { id: 'a9', name: 'file-agent', offering: { id: 'file', name: 'File' } },
          setup: { ready: true, missing: [] },
        },
      },
    });
    renderDialog();
    fireEvent.click(await screen.findByRole('button', { name: 'From a file' }));
    const input = screen.getByLabelText(/Offering file/);
    fireEvent.change(input, {
      target: { files: [new File([JSON_OFFERING], 'offering.json', { type: 'application/json' })] },
    });
    const nameInput = await screen.findByLabelText('Agent name');
    fireEvent.change(nameInput, { target: { value: 'file-agent' } });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Create agent' })).toBeEnabled();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create agent' }));
    expect(await screen.findByText(/was created/)).toBeInTheDocument();
    expect(screen.getByText(/Every required connection is satisfied/)).toBeInTheDocument();
    expect(mock.mock.calls.some(([url]) => String(url) === '/api/agents/from-offering')).toBe(true);
  });
});
