import { fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../test/renderWithProviders';
import { AgentSavePointsSection } from './AgentSavePointsSection';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';

const EMPTY_LIST = {
  savePoints: [],
  memory: { ready: true, lastErrorCode: null },
};

const NO_REMOTE = { url: null, credentialName: null, lastPushAt: null, lastErrorCode: null };

interface StubOptions {
  list?: unknown;
  importReply?: unknown;
  exportBody?: Blob;
}

function stub(options: StubOptions = {}) {
  const calls: Array<{ url: string; method: string }> = [];
  const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    const json = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });
    if (url.includes('/files/export')) {
      return {
        ok: true,
        status: 200,
        blob: async () => options.exportBody ?? new Blob(['tar']),
        json: async () => ({}),
      };
    }
    if (url.includes('/files/import')) {
      return json(
        options.importReply ?? { dir: 'x', bytes: 1, entries: 1, sha256: 'a'.repeat(64) },
        201,
      );
    }
    if (url.endsWith('/save-points')) {
      return json(options.list ?? EMPTY_LIST);
    }
    if (url.endsWith('/memory-remote')) {
      return json(NO_REMOTE);
    }
    return json({ error: { code: 'route_not_found' } }, 404);
  });
  vi.stubGlobal('fetch', mock);
  return { mock, calls };
}

function installObjectUrlStubs() {
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:memory'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
}

async function render(role: 'owner' | 'shared' = 'owner') {
  return renderWithProviders(<AgentSavePointsSection agentId={AGENT_ID} role={role} />);
}

afterEach(() => {
  vi.unstubAllGlobals();
  // The Object URL stubs are installed on the global URL object.
  Reflect.deleteProperty(URL, 'createObjectURL');
  Reflect.deleteProperty(URL, 'revokeObjectURL');
});

describe('AgentSavePointsSection — archive directories (#381)', () => {
  it('defaults the export directory to .hermes and exports that directory', async () => {
    installObjectUrlStubs();
    const { calls } = stub();
    await render();
    const input = await screen.findByLabelText('Export directory');
    expect(input).toHaveValue('.hermes');
    fireEvent.click(screen.getByRole('button', { name: 'Export memory archive' }));
    await vi.waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'GET' &&
            call.url.includes(`/api/agents/${AGENT_ID}/files/export`) &&
            call.url.includes('dir=.hermes'),
        ),
      ).toBe(true),
    );
  });

  it('lets the owner export a chosen directory such as outputs', async () => {
    installObjectUrlStubs();
    const { calls } = stub();
    await render();
    fireEvent.change(await screen.findByLabelText('Export directory'), {
      target: { value: 'outputs' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Export memory archive' }));
    await vi.waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'GET' &&
            call.url.includes(`/api/agents/${AGENT_ID}/files/export`) &&
            call.url.includes('dir=outputs'),
        ),
      ).toBe(true),
    );
  });

  it('refuses an invalid export directory before any request', async () => {
    installObjectUrlStubs();
    const { calls } = stub();
    await render();
    fireEvent.change(await screen.findByLabelText('Export directory'), {
      target: { value: '../escape' },
    });
    expect(
      screen.getByText('A home-relative path without .., absolute or reserved names.'),
    ).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Export memory archive' });
    expect(button).toBeDisabled();
    expect(calls.filter((call) => call.url.includes('/files/export'))).toHaveLength(0);
  });

  it('imports into the chosen destination directory', async () => {
    const { calls } = stub();
    await render();
    fireEvent.change(await screen.findByLabelText('Import destination'), {
      target: { value: 'restore' },
    });
    const fileInput = screen.getByLabelText('Import memory archive');
    fireEvent.change(fileInput, {
      target: { files: [new File(['tar'], 'memory.tar')] },
    });
    await vi.waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' &&
            call.url.includes(`/api/agents/${AGENT_ID}/files/import`) &&
            call.url.includes('dir=restore'),
        ),
      ).toBe(true),
    );
  });

  it('imports into .hermes when the destination is left at its default', async () => {
    const { calls } = stub();
    await render();
    const destination = await screen.findByLabelText('Import destination');
    expect(destination).toHaveValue('.hermes');
    fireEvent.change(screen.getByLabelText('Import memory archive'), {
      target: { files: [new File(['tar'], 'memory.tar')] },
    });
    await vi.waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'POST' &&
            call.url.includes(`/api/agents/${AGENT_ID}/files/import`) &&
            call.url.includes('dir=.hermes'),
        ),
      ).toBe(true),
    );
  });

  it('shows the host memory ready state and the last error code from list.memory', async () => {
    stub({ list: { savePoints: [], memory: { ready: false, lastErrorCode: 'push_failed' } } });
    await render();
    expect(await screen.findByText('Memory repository not ready: push_failed')).toBeInTheDocument();
  });

  it('shows ready when the host reports a ready memory repository', async () => {
    stub();
    await render();
    expect(await screen.findByText('Memory repository ready')).toBeInTheDocument();
  });
});
