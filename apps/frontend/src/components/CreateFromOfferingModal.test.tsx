import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@agents-jukebox/client-logic/api';
import { stubApi } from '@agents-jukebox/client-logic/testing';
import { CreateFromOfferingModal } from './CreateFromOfferingModal';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const OFFERING = {
  apiVersion: 'record-store/v1alpha2',
  kind: 'AgentOffering',
  metadata: {
    id: 'paul',
    name: 'Paul',
    role: 'Coding Assistant',
    maintainerTeam: 'developer-productivity',
  },
  release: { version: '1.3.1' },
  runtime: {
    harness: 'ocbox',
    image:
      'quay.io/rh-aiservices-bu/agents-jukebox-images/ocbox:paul-1.2.0@sha256:829a1b32378aa16d10808e562f49316964db5ddf8ab00efca7e4ae76f084d88f',
    interface: { primary: 'chat', supported: ['chat', 'terminal'] },
  },
  configuration: {
    connections: [
      { id: 'model', kind: 'model', source: 'organization', required: true },
      { id: 'github', kind: 'tool', source: 'user', required: false },
    ],
    defaults: { allowedHosts: ['api.github.com'] },
  },
};

const AGENT = {
  agent: { id: 'a1', name: 'paul-copy', offering: { id: 'paul', version: '1.3.1' } },
  setup: { ready: false, missing: [] },
};

function chooseFile(text: string, name: string, size?: number): void {
  const file = new File([text], name, {
    type: name.endsWith('.json') ? 'application/json' : 'text/yaml',
  });
  if (size !== undefined) {
    Object.defineProperty(file, 'size', { value: size });
  }
  const input = document.getElementById('create-from-offering-file');
  if (input === null) {
    throw new Error('expected the offering file input');
  }
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  fireEvent.change(input);
}

function fillName(value: string): void {
  const input = document.getElementById('create-from-offering-name');
  if (input === null) {
    throw new Error('expected the name input');
  }
  fireEvent.change(input, { target: { value } });
}

describe('CreateFromOfferingModal', () => {
  it('summarises a JSON offering and shows only the name and size for YAML', async () => {
    render(<CreateFromOfferingModal onClose={vi.fn()} onCreated={vi.fn()} />);
    chooseFile(JSON.stringify(OFFERING), 'paul.json');
    expect(await screen.findByText('paul')).toBeInTheDocument();
    expect(screen.getByText('Paul')).toBeInTheDocument();
    expect(screen.getByText('1.3.1')).toBeInTheDocument();
    expect(screen.getByText('ocbox')).toBeInTheDocument();
    expect(screen.getByText('quay.io')).toBeInTheDocument();
    expect(screen.getByText('chat (chat, terminal)')).toBeInTheDocument();
    expect(screen.getByText('model (model, organization)')).toBeInTheDocument();
    expect(screen.queryByText(/github \(tool/)).not.toBeInTheDocument();
    expect(screen.getByText('api.github.com')).toBeInTheDocument();

    chooseFile('apiVersion: record-store/v1alpha2\nkind: AgentOffering\n', 'paul.yaml');
    // YAML is not parsed locally (Q3): the file name and size stay, the
    // summary disappears.
    expect(await screen.findByText(/paul\.yaml/)).toBeInTheDocument();
    expect(screen.queryByText('Required connections')).not.toBeInTheDocument();
  });

  it('refuses an oversized file before any request', async () => {
    const mock = stubApi({ 'POST /api/agents/from-offering': { status: 201, body: AGENT } });
    render(<CreateFromOfferingModal onClose={vi.fn()} onCreated={vi.fn()} />);
    chooseFile('{}', 'huge.json', 300 * 1024);
    expect(await screen.findByText(/the limit is/)).toBeInTheDocument();
    fillName('paul-copy');
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('creates with the document form and calls onCreated', async () => {
    const mock = stubApi({ 'POST /api/agents/from-offering': { status: 201, body: AGENT } });
    const onCreated = vi.fn();
    render(<CreateFromOfferingModal onClose={vi.fn()} onCreated={onCreated} />);
    chooseFile(JSON.stringify(OFFERING), 'paul.json');
    await screen.findByText('Paul');
    fillName('paul-copy');
    fireEvent.change(screen.getByLabelText('First task'), {
      target: { value: 'Review the repository.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalledWith(AGENT.agent));
    const post = mock.mock.calls.find(([, init]) => init?.method === 'POST');
    const body = JSON.parse(String(post?.[1]?.body)) as {
      offering: { document: string };
      name: string;
      firstTask?: string;
      idempotencyKey: string;
    };
    expect(body.name).toBe('paul-copy');
    expect(body.offering.document).toBe(JSON.stringify(OFFERING));
    expect(body.firstTask).toBe('Review the repository.');
    expect(body.idempotencyKey).toMatch(/^[A-Za-z0-9._~-]{8,128}$/);
  });

  it('renders every 422 rule name', async () => {
    stubApi({
      'POST /api/agents/from-offering': {
        status: 422,
        body: {
          error: { code: 'offering_unsupported', message: 'the offering cannot be served' },
          requirements: ['runtime.harness', 'runtime.image'],
        },
      },
    });
    render(<CreateFromOfferingModal onClose={vi.fn()} onCreated={vi.fn()} />);
    chooseFile(JSON.stringify(OFFERING), 'paul.json');
    await screen.findByText('Paul');
    fillName('paul-copy');
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('the offering cannot be served')).toBeInTheDocument();
    expect(screen.getByText('runtime.harness')).toBeInTheDocument();
    expect(screen.getByText('runtime.image')).toBeInTheDocument();
  });

  it('reuses the same idempotency key on a retry after a network error', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init?: RequestInit) => {
        bodies.push(String(init?.body));
        if (bodies.length === 1) {
          throw new TypeError('connection reset');
        }
        return {
          ok: true,
          status: 201,
          json: async () => AGENT,
        };
      }),
    );
    const onCreated = vi.fn();
    render(<CreateFromOfferingModal onClose={vi.fn()} onCreated={onCreated} />);
    chooseFile(JSON.stringify(OFFERING), 'paul.json');
    await screen.findByText('Paul');
    fillName('paul-copy');
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('The server could not be reached.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(bodies).toHaveLength(2);
    const keys = bodies.map((body) => {
      const parsed = JSON.parse(body) as { idempotencyKey?: unknown };
      return typeof parsed.idempotencyKey === 'string' ? parsed.idempotencyKey : undefined;
    });
    expect(keys[0]).toBeDefined();
    expect(keys[0]).toBe(keys[1]);
  });

  it('discards a stale read and posts only the newest file (#370 round 2)', async () => {
    const pending: Array<(text: string) => void> = [];
    // `Promise.withResolvers` is ES2024; the app's lib target is older.
    vi.spyOn(Blob.prototype, 'text').mockImplementation(
      () => new Promise<string>((resolve) => pending.push(resolve)),
    );
    const mock = stubApi({ 'POST /api/agents/from-offering': { status: 201, body: AGENT } });
    const onCreated = vi.fn();
    const documentText = (id: string, name: string): string =>
      JSON.stringify({
        ...OFFERING,
        metadata: { ...OFFERING.metadata, id, name },
      });
    const alpha = documentText('alpha', 'Alpha');
    const beta = documentText('beta', 'Beta');
    const charlie = documentText('charlie', 'Charlie');
    render(<CreateFromOfferingModal onClose={vi.fn()} onCreated={onCreated} />);

    // A completes, so the modal has a summary to clear later.
    chooseFile(alpha, 'alpha.json');
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]?.(alpha);
    expect(await screen.findByText('Alpha')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled();

    // B starts reading: A's summary and bytes are gone immediately, and
    // submit is disabled until the replacement read resolves.
    chooseFile(beta, 'beta.json');
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument();
    expect(screen.queryByText('alpha')).not.toBeInTheDocument();
    expect(screen.getByText('Reading the file…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();

    // C supersedes B while both are in flight; C resolves first, B never
    // applies.
    chooseFile(charlie, 'charlie.json');
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    pending[2]?.(charlie);
    expect(await screen.findByText('Charlie')).toBeInTheDocument();
    pending[1]?.(beta);
    await Promise.resolve();
    expect(screen.queryByText('Beta')).not.toBeInTheDocument();
    expect(screen.getByText('Charlie')).toBeInTheDocument();

    fillName('charlie-agent');
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalled());
    const post = mock.mock.calls.find(([, init]) => init?.method === 'POST');
    const body = JSON.parse(String(post?.[1]?.body)) as { offering: { document: string } };
    expect(body.offering.document).toBe(charlie);
  });

  it('resets the idempotency key when the file content changes (#370 round 2)', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init?: RequestInit) => {
        bodies.push(String(init?.body));
        if (bodies.length === 1) {
          return {
            ok: false,
            status: 502,
            json: async () => ({
              error: { code: 'offering_source_unavailable', message: 'retry the same key' },
            }),
          };
        }
        return { ok: true, status: 201, json: async () => AGENT };
      }),
    );
    const onCreated = vi.fn();
    render(<CreateFromOfferingModal onClose={vi.fn()} onCreated={onCreated} />);
    chooseFile(
      JSON.stringify({
        ...OFFERING,
        metadata: { ...OFFERING.metadata, id: 'alpha', name: 'Alpha' },
      }),
      'alpha.json',
    );
    await screen.findByText('Alpha');
    fillName('agent-one');
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await vi.waitFor(() => expect(bodies).toHaveLength(1));

    // A different file is a new creation: its key must differ from the key
    // the previous file's attempt used (a reused key + new bytes would be a
    // 409 or, worse, a replay of the old request).
    chooseFile(
      JSON.stringify({ ...OFFERING, metadata: { ...OFFERING.metadata, id: 'beta', name: 'Beta' } }),
      'beta.json',
    );
    await screen.findByText('Beta');
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalled());

    const keys = bodies.map((body) => {
      const parsed = JSON.parse(body) as { idempotencyKey?: unknown };
      return typeof parsed.idempotencyKey === 'string' ? parsed.idempotencyKey : undefined;
    });
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^[A-Za-z0-9._~-]{8,128}$/);
    expect(keys[1]).toMatch(/^[A-Za-z0-9._~-]{8,128}$/);
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('rotates the key on a name or first-task edit and reuses it for an identical retry (#370 round 3)', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: unknown, init?: RequestInit) => {
        bodies.push(String(init?.body));
        throw new TypeError('connection reset');
      }),
    );
    render(<CreateFromOfferingModal onClose={vi.fn()} onCreated={vi.fn()} />);
    chooseFile(JSON.stringify(OFFERING), 'paul.json');
    await screen.findByText('Paul');
    fillName('agent-one');

    // Each submit fails at the network layer, so the modal stays open and the
    // next click is a retry of the same creation.
    const submit = async (expected: number): Promise<string | undefined> => {
      const button = screen.getByRole('button', { name: 'Create' });
      fireEvent.click(button);
      await vi.waitFor(() => expect(bodies).toHaveLength(expected));
      await vi.waitFor(() => expect(button).toBeEnabled());
      expect(await screen.findByText('The server could not be reached.')).toBeInTheDocument();
      const parsed = JSON.parse(bodies[expected - 1] ?? '') as { idempotencyKey?: unknown };
      return typeof parsed.idempotencyKey === 'string' ? parsed.idempotencyKey : undefined;
    };

    const first = await submit(1);
    expect(first).toBeDefined();
    // An identical resubmission is the retry of that creation: same key.
    expect(await submit(2)).toBe(first);
    // The enemy of the recorded agent: the name is part of the server's
    // idempotency hash, so an edited name must carry a new key.
    fillName('agent-two');
    const renamed = await submit(3);
    expect(renamed).toBeDefined();
    expect(renamed).not.toBe(first);
    // The first task is hashed too.
    fireEvent.change(screen.getByLabelText('First task'), {
      target: { value: 'Review the repository.' },
    });
    const withTask = await submit(4);
    expect(withTask).toBeDefined();
    expect(withTask).not.toBe(renamed);
    // And an identical resubmission of the edited form keeps ITS key.
    expect(await submit(5)).toBe(withTask);
  });

  it('does not send a create without a name or a file', () => {
    const mock = stubApi({ 'POST /api/agents/from-offering': { status: 201, body: AGENT } });
    render(<CreateFromOfferingModal onClose={vi.fn()} onCreated={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(screen.getByText('Choose an offering file.')).toBeInTheDocument();
    expect(screen.getByText('Enter a name.')).toBeInTheDocument();
    expect(mock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('keeps ApiError.requirements empty for a plain error', () => {
    const error = new ApiError(400, 'invalid_name', 'bad name');
    expect(error.requirements).toEqual([]);
  });
});
