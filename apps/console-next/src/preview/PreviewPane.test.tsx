import type { AgentSummary } from '@agents-jukebox/shared';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { type ReactElement, useEffect, useReducer } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithUi } from '../test/renderApp';
import { type PreviewFile, PreviewPane } from './PreviewPane';

function agentWith(status: AgentSummary['status']): AgentSummary {
  return {
    id: 'a1',
    name: 'Data analysis',
    description: '',
    ownerSub: 'owner',
    harness: 'ocbox',
    storageMode: 'private',
    volumeName: 'agent-a1',
    sharedVolumeName: null,
    generation: 1,
    sandboxName: 'sb-a1',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    status,
    role: 'owner',
  };
}

interface Reply {
  status?: number;
  body: string | Uint8Array;
  size?: number;
  type?: string;
}

function installFetch(replies: Record<string, Reply>): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async (input: unknown) => {
    const url = String(input);
    const key = Object.keys(replies).find((candidate) => url.includes(candidate));
    const reply = key === undefined ? undefined : replies[key];
    if (reply === undefined) {
      return {
        ok: false,
        status: 404,
        headers: new Headers(),
        json: async () => ({ error: { code: 'file_not_found', message: 'missing' } }),
      };
    }
    const bytes =
      typeof reply.body === 'string' ? new TextEncoder().encode(reply.body) : reply.body;
    const headers = new Headers();
    if (reply.size !== undefined) headers.set('content-length', String(reply.size));
    if (reply.type !== undefined) headers.set('content-type', reply.type);
    return {
      ok: (reply.status ?? 200) < 300,
      status: reply.status ?? 200,
      headers,
      arrayBuffer: async () => bytes.buffer,
    };
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

interface PaneOptions {
  agent: AgentSummary;
  file: PreviewFile | null;
  onStart?: () => Promise<void>;
}

interface PaneHandle {
  setFile: (file: PreviewFile | null) => void;
  unmount: () => void;
}

function renderPane(options: PaneOptions): PaneHandle {
  let currentFile = options.file;
  const listeners = new Set<() => void>();
  const setFile = (file: PreviewFile | null): void => {
    currentFile = file;
    for (const listener of listeners) listener();
  };
  function Host(): ReactElement {
    const [, force] = useReducer((count: number) => count + 1, 0);
    useEffect(() => {
      listeners.add(force);
      return () => {
        listeners.delete(force);
      };
    }, []);
    return (
      <PreviewPane
        agent={options.agent}
        file={currentFile}
        refreshKey={0}
        onStart={options.onStart}
      />
    );
  }
  const result = renderWithUi(<Host />);
  return { setFile, unmount: result.unmount };
}

const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
});

describe('PreviewPane renderers', () => {
  it('renders text files', async () => {
    installFetch({ 'notes.txt': { body: 'hello preview', type: 'text/plain' } });
    renderPane({ agent: agentWith('running'), file: { dir: 'outputs', name: 'notes.txt' } });
    expect(await screen.findByText('hello preview')).toBeInTheDocument();
  });

  it('renders Markdown through the sanitized pipeline', async () => {
    installFetch({
      'summary.md': { body: '**Bold** result\n\n<script>alert(1)</script>' },
    });
    renderPane({ agent: agentWith('running'), file: { dir: 'outputs', name: 'summary.md' } });
    expect(await screen.findByText('Bold')).toBeInTheDocument();
    expect(document.querySelector('script')).toBeNull();
    expect(screen.queryByText(/alert\(1\)/)).toBeNull();
  });

  it('renders CSV as a table', async () => {
    installFetch({ 'table.csv': { body: 'region,q4\nEMEA,1.48\nAPAC,0.98\n' } });
    renderPane({ agent: agentWith('running'), file: { dir: 'outputs', name: 'table.csv' } });
    expect(await screen.findByRole('columnheader', { name: 'region' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'EMEA' })).toBeInTheDocument();
  });

  it('offers a download for a file type it cannot preview', async () => {
    const mock = installFetch({});
    renderPane({ agent: agentWith('running'), file: { dir: 'outputs', name: 'archive.zip' } });
    expect(await screen.findByText(/has no preview/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Download archive.zip/ })).toBeInTheDocument();
    expect(mock).not.toHaveBeenCalled();
  });

  it('refuses a file above the 5 MiB cap before reading it', async () => {
    installFetch({ 'huge.log': { body: '', size: 6 * 1024 * 1024 } });
    renderPane({ agent: agentWith('running'), file: { dir: 'outputs', name: 'huge.log' } });
    expect(await screen.findByText(/too large to preview/)).toBeInTheDocument();
  });

  it('revokes an image blob URL when the file changes', async () => {
    const create = vi.fn(() => `blob:${create.mock.calls.length}`);
    URL.createObjectURL = create;
    URL.revokeObjectURL = vi.fn();
    installFetch({
      'one.png': { body: new Uint8Array([1, 2, 3]), type: 'image/png' },
      'two.png': { body: new Uint8Array([4, 5, 6]), type: 'image/png' },
    });
    const pane = renderPane({
      agent: agentWith('running'),
      file: { dir: 'outputs', name: 'one.png' },
    });
    const first = await screen.findByRole('img');
    expect(first).toHaveAttribute('src', 'blob:1');
    act(() => {
      pane.setFile({ dir: 'outputs', name: 'two.png' });
    });
    await waitFor(() => {
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1');
    });
  });

  it('renders a stopped agent without fetching or starting', async () => {
    const mock = installFetch({ 'report.html': { body: '<p>x</p>' } });
    const onStart = vi.fn(async () => undefined);
    renderPane({
      agent: agentWith('off'),
      file: { dir: 'outputs', name: 'report.html' },
      onStart,
    });
    expect(await screen.findByText(/Agent is stopped/)).toBeInTheDocument();
    expect(mock).not.toHaveBeenCalled();
    expect(onStart).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => {
      expect(onStart).toHaveBeenCalledTimes(1);
    });
  });
});

describe('PreviewPane HTML sandbox', () => {
  function frameWindow(): { postMessage: ReturnType<typeof vi.fn> } {
    return { postMessage: vi.fn() };
  }

  it('posts the document to its own frame only after load, with an opaque-origin target', async () => {
    installFetch({ 'report.html': { body: '<p>report</p>' } });
    renderPane({ agent: agentWith('running'), file: { dir: 'outputs', name: 'report.html' } });
    const iframe = (await screen.findByTitle('Sandboxed preview')) as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    const frame = frameWindow();
    Object.defineProperty(iframe, 'contentWindow', { value: frame, configurable: true });
    expect(frame.postMessage).not.toHaveBeenCalled();
    fireEvent.load(iframe);
    await waitFor(() => {
      expect(frame.postMessage).toHaveBeenCalledWith(
        { type: 'render', html: '<p>report</p>' },
        '*',
      );
    });
  });

  it('warns when the document source references external content', async () => {
    installFetch({
      'report.html': {
        body: '<p>report</p><script src="https://cdn.example.com/chart.js"></script>',
      },
    });
    renderPane({ agent: agentWith('running'), file: { dir: 'outputs', name: 'report.html' } });
    expect(await screen.findByText(/uses external content/)).toBeInTheDocument();
  });

  it('shows no external-content warning for a self-contained document', async () => {
    installFetch({ 'report.html': { body: '<p>report</p>' } });
    renderPane({ agent: agentWith('running'), file: { dir: 'outputs', name: 'report.html' } });
    await screen.findByTitle('Sandboxed preview');
    expect(screen.queryByText(/uses external content/)).toBeNull();
  });

  it('shows the probe diagnostics only for its own frame', async () => {
    installFetch({ 'report.html': { body: '<p>report</p>' } });
    renderPane({ agent: agentWith('running'), file: { dir: 'outputs', name: 'report.html' } });
    const iframe = (await screen.findByTitle('Sandboxed preview')) as HTMLIFrameElement;
    const frame = frameWindow();
    Object.defineProperty(iframe, 'contentWindow', { value: frame, configurable: true });

    fireEvent(
      window,
      new MessageEvent('message', {
        data: { type: 'preview-probe', out: { origin: null } },
        source: null,
      }),
    );
    expect(screen.queryByText('Sandbox diagnostics')).toBeNull();

    fireEvent(
      window,
      new MessageEvent('message', {
        data: { type: 'preview-probe', out: { origin: null, parentRead: 'blocked' } },
        source: frame as unknown as MessageEventSource,
      }),
    );
    expect(await screen.findByText('Sandbox diagnostics')).toBeInTheDocument();
    expect(screen.getByText(/parentRead/)).toBeInTheDocument();
  });
});
