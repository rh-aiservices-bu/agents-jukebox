// #379 — the chat Files panel. The panel is collapsed by default (no request),
// lists uploads/outputs on expand, uploads sequentially through the app's XHR
// with per-file progress, refuses an over-limit selection before any request,
// stops the queue on a failure, and refetches when a new `file` event arrives.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '../test/api';
import { FilesPanel } from './FilesPanel';

class FakeXhr {
  static all: FakeXhr[] = [];
  url = '';
  method = '';
  headers: Record<string, string> = {};
  withCredentials = false;
  body: Blob | undefined;
  status = 0;
  responseText = '';
  upload: {
    onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void;
  } = {};
  onload: (() => void) | undefined;
  onerror: (() => void) | undefined;
  onabort: (() => void) | undefined;

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value;
  }

  send(body: Blob): void {
    this.body = body;
    FakeXhr.all.push(this);
  }

  respond(status: number, body: unknown): void {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.onload?.();
  }
}

const LIMITS = { maxFileBytes: 1024, maxPerRequest: 20 };

function filesResponse(
  dir: 'uploads' | 'outputs',
  entries: Array<{ name: string; bytes: number; modifiedAt: string }> = [],
  truncated = false,
): unknown {
  return { dir, entries, truncated, limits: LIMITS };
}

function listHandler(
  entries: {
    uploads?: ReturnType<typeof filesResponse> extends never
      ? never
      : Array<{ name: string; bytes: number; modifiedAt: string }>;
    outputs?: Array<{ name: string; bytes: number; modifiedAt: string }>;
  } = {},
) {
  return {
    'GET /api/agents/a/files/list?dir=uploads': {
      status: 200,
      body: filesResponse('uploads', entries.uploads ?? []),
    },
    'GET /api/agents/a/files/list?dir=outputs': {
      status: 200,
      body: filesResponse('outputs', entries.outputs ?? []),
    },
  };
}

function selectFiles(files: File[]): void {
  const input = document.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) {
    throw new Error('file input not rendered');
  }
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  fireEvent.change(input);
}

async function expand(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: 'Show files' }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeXhr.all = [];
});

describe('FilesPanel', () => {
  it('is collapsed by default and issues no request until expanded', () => {
    const fetchMock = stubApi(listHandler());
    render(<FilesPanel agentId="a" sessionId="s" />);
    expect(screen.getByRole('button', { name: 'Show files' })).toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });

  it('expanding lists uploads and outputs and renders sizes and download links', async () => {
    stubApi(
      listHandler({
        uploads: [{ name: 'notes.txt', bytes: 2048, modifiedAt: '2026-12-07T00:00:00.000Z' }],
        outputs: [{ name: 'report.csv', bytes: 3, modifiedAt: '2026-12-07T00:00:00.000Z' }],
      }),
    );
    render(<FilesPanel agentId="a" sessionId="s" />);
    await expand();
    const uploadLink = await screen.findByRole('link', { name: 'notes.txt' });
    expect(uploadLink.getAttribute('href')).toBe('/api/agents/a/files?path=uploads%2Fnotes.txt');
    expect(uploadLink.getAttribute('download')).toBe('notes.txt');
    const outputLink = screen.getByRole('link', { name: 'report.csv' });
    expect(outputLink.getAttribute('href')).toBe('/api/agents/a/files?path=outputs%2Freport.csv');
    expect(screen.getByText(/Uploads/)).toBeDefined();
    expect(screen.getByText(/Outputs/)).toBeDefined();
    expect(document.body.textContent).toContain('2.0 KiB');
  });

  it('a drop of three files uploads them sequentially with path=name, count=3 and reports progress', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    stubApi(listHandler());
    render(<FilesPanel agentId="a" sessionId="s" />);
    await expand();
    await waitFor(() => expect(document.querySelector('input[type="file"]')).not.toBeNull());

    const files = [
      new File(['one'], 'one.txt'),
      new File(['two'], 'two.txt'),
      new File(['three'], 'three.txt'),
    ];
    await act(async () => {
      selectFiles(files);
    });

    for (const [index, name] of ['one.txt', 'two.txt', 'three.txt'].entries()) {
      await waitFor(() => expect(FakeXhr.all.length).toBe(index + 1));
      const xhr = FakeXhr.all[index];
      expect(xhr).toBeDefined();
      if (xhr === undefined) return;
      expect(xhr.method).toBe('POST');
      expect(xhr.url).toContain(`path=${name}`);
      expect(xhr.url).toContain('count=3');
      expect(xhr.headers['Content-Type']).toBe('application/octet-stream');
      act(() => {
        xhr.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 });
      });
      act(() => {
        xhr.respond(201, { path: name, bytes: 3, sha256: 'a'.repeat(64), notified: true });
      });
    }
    await waitFor(() => expect(FakeXhr.all).toHaveLength(3));
    // Each row reached 100%.
    await waitFor(() =>
      expect(
        [...document.querySelectorAll('[role="progressbar"]')].every(
          (bar) => bar.getAttribute('aria-valuenow') === '100',
        ),
      ).toBe(true),
    );
  });

  it('a selection over the deployment limits is refused before any request', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    stubApi({
      'GET /api/agents/a/files/list?dir=uploads': {
        status: 200,
        body: { dir: 'uploads', entries: [], limits: { maxFileBytes: 1024, maxPerRequest: 2 } },
      },
      'GET /api/agents/a/files/list?dir=outputs': { status: 200, body: filesResponse('outputs') },
    });
    render(<FilesPanel agentId="a" sessionId="s" />);
    await expand();
    await waitFor(() => expect(document.querySelector('input[type="file"]')).not.toBeNull());
    await act(async () => {
      selectFiles([new File(['a'], 'a.txt'), new File(['b'], 'b.txt'), new File(['c'], 'c.txt')]);
    });
    expect(FakeXhr.all).toHaveLength(0);
  });

  it('an upload failure shows the fixed copy and stops the queue', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    stubApi(listHandler());
    render(<FilesPanel agentId="a" sessionId="s" />);
    await expand();
    await waitFor(() => expect(document.querySelector('input[type="file"]')).not.toBeNull());
    await act(async () => {
      selectFiles([new File(['one'], 'one.txt'), new File(['two'], 'two.txt')]);
    });
    await waitFor(() => expect(FakeXhr.all).toHaveLength(1));
    const xhr = FakeXhr.all[0];
    expect(xhr).toBeDefined();
    if (xhr === undefined) return;
    act(() => {
      xhr.respond(500, {
        error: { code: 'file_transfer_failed', message: 'the file transfer failed' },
      });
    });
    expect(
      (await screen.findAllByText('The file transfer failed. Try again.')).length,
    ).toBeGreaterThan(0);
    expect(FakeXhr.all).toHaveLength(1);
  });

  it('a truncated listing says how many files are shown', async () => {
    stubApi({
      'GET /api/agents/a/files/list?dir=uploads': {
        status: 200,
        body: filesResponse(
          'uploads',
          [{ name: 'only.txt', bytes: 1, modifiedAt: '2026-12-07T00:00:00.000Z' }],
          true,
        ),
      },
      'GET /api/agents/a/files/list?dir=outputs': { status: 200, body: filesResponse('outputs') },
    });
    render(<FilesPanel agentId="a" sessionId="s" />);
    await expand();
    expect(
      await screen.findByText(
        /Showing the first 1 file in uploads\/; the rest do not fit one listing/,
      ),
    ).toBeDefined();
  });

  it('a new refreshKey refetches the list and renders an agent-produced output', async () => {
    const fetchMock = stubApi(listHandler());
    const { rerender } = render(<FilesPanel agentId="a" sessionId="s" refreshKey={0} />);
    await expand();
    await screen.findByText(/No files in outputs\//);
    const before = fetchMock.mock.calls.length;
    fetchMock.mockClear();
    stubApi(
      listHandler({
        outputs: [{ name: 'result.csv', bytes: 4, modifiedAt: '2026-12-07T00:00:00.000Z' }],
      }),
    );
    rerender(<FilesPanel agentId="a" sessionId="s" refreshKey={1} />);
    const link = await screen.findByRole('link', { name: 'result.csv' });
    expect(link.getAttribute('href')).toBe('/api/agents/a/files?path=outputs%2Fresult.csv');
    expect(before).toBeGreaterThan(0);
  });

  it('a disabled session hides the dropzone but still lists the files', async () => {
    stubApi(
      listHandler({
        outputs: [{ name: 'kept.txt', bytes: 1, modifiedAt: '2026-12-07T00:00:00.000Z' }],
      }),
    );
    render(<FilesPanel agentId="a" sessionId="s" disabled />);
    await expand();
    expect(await screen.findByText('Start the agent to upload or download files.')).toBeDefined();
    expect(screen.getByRole('link', { name: 'kept.txt' })).toBeDefined();
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });
});
