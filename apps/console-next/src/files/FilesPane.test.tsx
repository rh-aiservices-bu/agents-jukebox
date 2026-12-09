import {
  FILE_TOO_LARGE_MESSAGE,
  FILES_UNSUPPORTED_MESSAGE,
} from '@agents-jukebox/client-logic/sessionApi';
import type { AgentSummary } from '@agents-jukebox/shared';
import { act, fireEvent, type RenderResult, screen, waitFor } from '@testing-library/react';
import { type ReactElement, useEffect, useReducer } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentsContext } from '../data/agents';
import { dismissNotice, getNotice } from '../data/notices';
import { WAKE_UPLOAD_TARGET_CHANGED_MESSAGE } from '../lib/useWakeUpload';
import { renderWithUi } from '../test/renderApp';
import { FilesPane } from './FilesPane';

function agentWith(
  status: AgentSummary['status'],
  channelState?: AgentSummary['channelState'],
  id = 'a1',
): AgentSummary {
  return {
    id,
    name: 'Data analysis',
    description: '',
    ownerSub: 'owner',
    harness: 'ocbox',
    storageMode: 'private',
    volumeName: `agent-${id}`,
    sharedVolumeName: null,
    generation: 1,
    sandboxName: `sb-${id}`,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    status,
    role: 'owner',
    ...(channelState === undefined ? {} : { channelState }),
  };
}

const LIMITS = { maxFileBytes: 1000, maxPerRequest: 2 };

const UPLOAD_LIST = {
  dir: 'uploads',
  entries: [{ name: 'sample-sales.csv', bytes: 2048, modifiedAt: '2026-12-08T14:20:00.000Z' }],
  truncated: false,
  limits: LIMITS,
};

const OUTPUT_LIST = {
  dir: 'outputs',
  entries: [{ name: 'report.html', bytes: 49000, modifiedAt: '2026-12-08T14:30:00.000Z' }],
  truncated: false,
  limits: LIMITS,
};

type Reply = { status: number; body?: unknown };

function stubApi(handlers: Record<string, Reply>) {
  const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    const route = url.pathname.endsWith('/files/list')
      ? `${url.pathname}?dir=${url.searchParams.get('dir') ?? ''}`
      : url.pathname;
    const reply = handlers[`${init?.method ?? 'GET'} ${route}`] ?? {
      status: 404,
      body: { error: { code: 'route_not_found', message: 'not stubbed' } },
    };
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      headers: new Headers(),
      json: async () => reply.body,
    };
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

function defaultHandlers(): Record<string, Reply> {
  return {
    'GET /api/agents/a1/files/list?dir=uploads': { status: 200, body: UPLOAD_LIST },
    'GET /api/agents/a1/files/list?dir=outputs': { status: 200, body: OUTPUT_LIST },
    'POST /api/agents/a1/start': { status: 200, body: { id: 'a1', status: 'starting' } },
    'POST /api/agents/a1/sessions': { status: 200, body: { id: 's9' } },
  };
}

class FakeXhr {
  static instances: FakeXhr[] = [];
  upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
  status = 201;
  responseText = JSON.stringify({ path: 'uploads/x', bytes: 3, sha256: 'a', notified: false });
  withCredentials = false;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  openUrl = '';
  open = vi.fn((_method: string, url: string) => {
    this.openUrl = url;
    FakeXhr.instances.push(this);
  });
  setRequestHeader = vi.fn();
  send = vi.fn(() => {
    this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 } as ProgressEvent);
    this.onload?.();
  });
}

interface PaneOptions {
  agent: AgentSummary;
  sessionId?: string;
  onOpenFile?: (dir: 'uploads' | 'outputs', name: string) => void;
  onFilesUnsupported?: () => void;
  onUploaded?: () => void;
  onLimits?: (limits: { maxFileBytes: number; maxPerRequest: number }) => void;
}

interface PaneHandle extends RenderResult {
  setAgent: (agent: AgentSummary) => void;
  setSession: (sessionId: string | undefined) => void;
}

function renderPane(options: PaneOptions): PaneHandle {
  let current = options.agent;
  let session: string | undefined = options.sessionId ?? 's1';
  const listeners = new Set<() => void>();
  const setAgent = (agent: AgentSummary): void => {
    current = agent;
    for (const listener of listeners) listener();
  };
  const setSession = (sessionId: string | undefined): void => {
    session = sessionId;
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
      <AgentsContext.Provider
        value={{
          agents: [current],
          loading: false,
          truncated: false,
          interfaces: { ocbox: ['chat', 'terminal'] },
          refresh: vi.fn(async () => undefined),
        }}
      >
        <FilesPane
          agent={current}
          sessionId={session}
          refreshKey={0}
          onOpenFile={options.onOpenFile ?? vi.fn()}
          onFilesUnsupported={options.onFilesUnsupported}
          onUploaded={options.onUploaded}
          onLimits={options.onLimits}
        />
      </AgentsContext.Provider>
    );
  }
  return { ...renderWithUi(<Host />), setAgent, setSession };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeXhr.instances = [];
  dismissNotice();
});

describe('FilesPane', () => {
  it('lists uploads and outputs, and downloads outputs through the shared URL', async () => {
    stubApi(defaultHandlers());
    const onOpenFile = vi.fn();
    renderPane({ agent: agentWith('running', 'connected'), onOpenFile });

    expect(await screen.findByRole('button', { name: /sample-sales.csv/ })).toBeInTheDocument();
    const download = await screen.findByRole('link', { name: 'report.html' });
    expect(download).toHaveAttribute('href', '/api/agents/a1/files?path=outputs%2Freport.html');
    expect(download).toHaveAttribute('download', 'report.html');

    fireEvent.click(screen.getByRole('button', { name: /sample-sales.csv/ }));
    expect(onOpenFile).toHaveBeenCalledWith('uploads', 'sample-sales.csv');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(onOpenFile).toHaveBeenCalledWith('outputs', 'report.html');
  });

  it('refuses an over-limit selection with the fixed copy', async () => {
    stubApi(defaultHandlers());
    renderPane({ agent: agentWith('running', 'connected') });
    await screen.findByRole('button', { name: /sample-sales.csv/ });

    const input = screen.getByLabelText('Choose files to upload');
    fireEvent.change(input, { target: { files: [new File(['x'.repeat(2000)], 'big.bin')] } });
    expect(await screen.findByText(FILE_TOO_LARGE_MESSAGE)).toBeInTheDocument();
    expect(FakeXhr.instances).toHaveLength(0);
  });

  it('uploads through the XHR path and refreshes', async () => {
    stubApi(defaultHandlers());
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const onUploaded = vi.fn();
    renderPane({ agent: agentWith('running', 'connected'), onUploaded });
    await screen.findByRole('button', { name: /sample-sales.csv/ });

    const input = screen.getByLabelText('Choose files to upload');
    fireEvent.change(input, { target: { files: [new File(['abc'], 'notes.txt')] } });
    await waitFor(() => {
      expect(FakeXhr.instances).toHaveLength(1);
    });
    expect(FakeXhr.instances[0]?.openUrl).toContain('/api/agents/a1/files?');
    expect(FakeXhr.instances[0]?.openUrl).toContain('path=notes.txt');
    expect(FakeXhr.instances[0]?.openUrl).toContain('sessionId=s1');
    expect(await screen.findByText(/1 file uploaded to uploads\//)).toBeInTheDocument();
    expect(onUploaded).toHaveBeenCalledTimes(1);
  });

  it('maps files_unsupported and reports it to the workspace', async () => {
    const handlers = defaultHandlers();
    handlers['GET /api/agents/a1/files/list?dir=uploads'] = {
      status: 409,
      body: { error: { code: 'files_unsupported', message: 'unsupported' } },
    };
    handlers['GET /api/agents/a1/files/list?dir=outputs'] = {
      status: 409,
      body: { error: { code: 'files_unsupported', message: 'unsupported' } },
    };
    stubApi(handlers);
    const onFilesUnsupported = vi.fn();
    renderPane({ agent: agentWith('running', 'connected'), onFilesUnsupported });
    expect(await screen.findByText(FILES_UNSUPPORTED_MESSAGE)).toBeInTheDocument();
    expect(onFilesUnsupported).toHaveBeenCalled();
    expect(screen.queryByText(/Drop a file/)).toBeNull();
  });

  it('never queries a stopped agent on open, and Start is explicit', async () => {
    const mock = stubApi(defaultHandlers());
    renderPane({ agent: agentWith('off') });
    expect(await screen.findByText(/Agent is stopped/)).toBeInTheDocument();
    expect(mock.mock.calls.some(([url]) => String(url).includes('/files/list'))).toBe(false);
    expect(mock.mock.calls.some(([url]) => String(url) === '/api/agents/a1/start')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => {
      expect(mock.mock.calls.some(([url]) => String(url) === '/api/agents/a1/start')).toBe(true);
    });
    expect(mock.mock.calls.some(([url]) => String(url).includes('/files/list'))).toBe(false);
  });

  it('a drop on a stopped agent starts it, waits for the channel, then uploads', async () => {
    const mock = stubApi(defaultHandlers());
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const pane = renderPane({ agent: agentWith('off') });
    const dropzone = (await screen.findByText(/Drop a file/)).closest('.dropzone');
    expect(dropzone).not.toBeNull();
    fireEvent.drop(dropzone as Element, {
      dataTransfer: { files: [new File(['abc'], 'notes.txt')] },
    });
    await waitFor(() => {
      expect(mock.mock.calls.some(([url]) => String(url) === '/api/agents/a1/start')).toBe(true);
    });
    // The gesture started the agent; the upload waits for `running` plus a
    // connected session channel.
    expect(FakeXhr.instances).toHaveLength(0);
    act(() => pane.setAgent(agentWith('starting', 'connecting')));
    expect(FakeXhr.instances).toHaveLength(0);
    act(() => pane.setAgent(agentWith('running', 'connected')));
    await waitFor(() => {
      expect(FakeXhr.instances).toHaveLength(1);
    });
    expect(FakeXhr.instances[0]?.openUrl).toContain('path=notes.txt');
    expect(FakeXhr.instances[0]?.openUrl).toContain('sessionId=s1');
  });

  it('never sends a queued drop to another agent or conversation after navigation', async () => {
    const handlers = defaultHandlers();
    handlers['GET /api/agents/a2/files/list?dir=uploads'] = { status: 200, body: UPLOAD_LIST };
    handlers['GET /api/agents/a2/files/list?dir=outputs'] = { status: 200, body: OUTPUT_LIST };
    const mock = stubApi(handlers);
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const pane = renderPane({ agent: agentWith('off'), sessionId: 's1' });
    const dropzone = (await screen.findByText(/Drop a file/)).closest('.dropzone');
    expect(dropzone).not.toBeNull();
    fireEvent.drop(dropzone as Element, {
      dataTransfer: { files: [new File(['abc'], 'notes.txt')] },
    });
    await waitFor(() => {
      expect(mock.mock.calls.some(([url]) => String(url) === '/api/agents/a1/start')).toBe(true);
    });
    // Navigate to agent B's conversation before the wake resolves.
    act(() => {
      pane.setAgent(agentWith('running', 'connected', 'a2'));
      pane.setSession('s2');
    });
    await waitFor(() => {
      expect(getNotice()).toBe(WAKE_UPLOAD_TARGET_CHANGED_MESSAGE);
    });
    expect(FakeXhr.instances).toHaveLength(0);
    expect(mock.mock.calls.some(([url]) => String(url).includes('/api/agents/a2/files?'))).toBe(
      false,
    );
  });

  it('uploads a drop once the agent is running', async () => {
    stubApi(defaultHandlers());
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const pane = renderPane({ agent: agentWith('off') });
    act(() => {
      pane.setAgent(agentWith('running', 'connected'));
    });
    await screen.findByRole('button', { name: /sample-sales.csv/ });
    const dropzone = screen.getByText(/Drop a file/).closest('.dropzone');
    expect(dropzone).not.toBeNull();
    fireEvent.drop(dropzone as Element, {
      dataTransfer: { files: [new File(['abc'], 'notes.txt')] },
    });
    await waitFor(() => {
      expect(FakeXhr.instances).toHaveLength(1);
    });
  });

  it('reports the list limits so the chat composer can pre-check an attach', async () => {
    stubApi(defaultHandlers());
    const onLimits = vi.fn();
    renderPane({ agent: agentWith('running', 'connected'), onLimits });
    await screen.findByRole('button', { name: /sample-sales.csv/ });
    await waitFor(() => {
      expect(onLimits).toHaveBeenCalledWith(LIMITS);
    });
  });
});
