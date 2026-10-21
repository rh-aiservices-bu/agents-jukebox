import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from './App';
import type { SandboxSummary } from './lib/sandboxStore';

vi.mock('./term/Terminal', () => {
  function Terminal(props: { sandboxName: string; wsUrl: string }): string {
    return `${props.sandboxName}@${props.wsUrl}`;
  }
  return { Terminal };
});

// The panel is #28's surface under test on its own; here it only needs to be
// a distinguishable marker of "the console shell mounted the panel".
vi.mock('./components/SandboxPanel', () => {
  function SandboxPanel(): string {
    return 'sandbox-panel-mock';
  }
  return { SandboxPanel };
});

describe('App', () => {
  beforeEach(() => {
    // The happy-dom history is shared across tests in this file; the terminal
    // route test pushes `/terminal/sb-1`, so the launch-form tests reset it.
    window.history.pushState({}, '', '/');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders the console shell with the sandbox panel', () => {
    // The shell fetches `GET /api/repos` on mount; a bare empty array is the
    // success shape (unchanged by #32, which unified only the error body).
    // The panel renders in the Sandboxes view — click the nav item first.
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => [] }));
    render(<App />);
    fireEvent.click(screen.getByRole('link', { name: 'Sandboxes' }));
    expect(screen.getByRole('heading', { name: 'agents-jukebox' })).toBeInTheDocument();
    expect(screen.getByText('sandbox-panel-mock')).toBeInTheDocument();
  });

  it('renders the terminal host route for /terminal/<name>', () => {
    window.history.pushState({}, '', '/terminal/sb-1');
    render(<App />);
    expect(screen.getByText(/^sb-1@ws:\/\/.+\/term\/sb-1$/)).toBeInTheDocument();
    // The terminal host route renders the bare full-page terminal — no shell.
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });

  it('renders the masthead brand and both nav items', () => {
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => [] }));
    render(<App />);
    expect(screen.getByRole('navigation', { name: 'Console' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'agents-jukebox' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Launch' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sandboxes' })).toBeInTheDocument();
  });

  it('switches the content view and highlights the active nav item on click', () => {
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => [] }));
    render(<App />);
    expect(screen.getByRole('link', { name: 'Launch' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(screen.getByRole('link', { name: 'Sandboxes' }));
    expect(screen.getByText('sandbox-panel-mock')).toBeInTheDocument();
    expect(screen.queryByLabelText('repo')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sandboxes' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Launch' })).not.toHaveAttribute('aria-current');
    fireEvent.click(screen.getByRole('link', { name: 'Launch' }));
    expect(screen.getByLabelText('repo')).toBeInTheDocument();
    expect(screen.queryByText('sandbox-panel-mock')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Launch' })).toHaveAttribute('aria-current', 'page');
  });

  it('renders the footer with the build version and the GitHub source link', () => {
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => [] }));
    render(<App />);
    expect(screen.getByText(__APP_VERSION__)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Source on GitHub' });
    expect(link).toHaveAttribute('href', 'https://github.com/rh-aiservices-bu/agents-jukebox');
  });

  it('switches to the Sandboxes view after a 202 launch', async () => {
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return {
          ok: true,
          status: 202,
          json: async () => ({
            name: 'ccbox-myrepo',
            repo: 'myrepo',
            harness: 'ccbox',
            sandboxName: 'ccbox-myrepo',
            requestId: 'r1',
          }),
        };
      }
      return {
        ok: true,
        json: async () => [{ name: 'myrepo', path: '/sandbox/repos/myrepo' }],
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText('repo')).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('repo'), { target: { value: 'myrepo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Launch' }));
    await waitFor(() => expect(screen.getByText('sandbox-panel-mock')).toBeInTheDocument());
    expect(screen.queryByLabelText('repo')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sandboxes' })).toHaveAttribute('aria-current', 'page');
  });

  it('appends the editor tokens into the command when an editor is picked', async () => {
    // Method-dispatching stub: `GET /api/repos` (mount) and the launch `POST`.
    // A non-empty repos list enables the repo `TextInput`.
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return {
          ok: true,
          status: 202,
          json: async () => ({
            name: 'ccbox-myrepo',
            repo: 'myrepo',
            harness: 'ccbox',
            sandboxName: 'ccbox-myrepo',
            requestId: 'r1',
          }),
        };
      }
      return {
        ok: true,
        json: async () => [{ name: 'myrepo', path: '/sandbox/repos/myrepo' }],
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText('repo')).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('repo'), { target: { value: 'myrepo' } });
    fireEvent.change(screen.getByLabelText('command'), { target: { value: 'claude' } });
    fireEvent.click(screen.getByRole('button', { name: 'editor' }));
    fireEvent.click(screen.getByText('vscode'));
    fireEvent.click(screen.getByRole('button', { name: 'Launch' }));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
        ),
      ).toBe(true),
    );
    const post = fetchMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(post).toBeDefined();
    expect(JSON.parse((post as [unknown, RequestInit])[1].body as string)).toEqual({
      repo: 'myrepo',
      harness: 'ccbox',
      command: ['claude', '--editor', 'vscode'],
    });
  });

  it('omits the editor tokens when no editor is picked', async () => {
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return {
          ok: true,
          status: 202,
          json: async () => ({
            name: 'ccbox-myrepo',
            repo: 'myrepo',
            harness: 'ccbox',
            sandboxName: 'ccbox-myrepo',
            requestId: 'r1',
          }),
        };
      }
      return {
        ok: true,
        json: async () => [{ name: 'myrepo', path: '/sandbox/repos/myrepo' }],
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText('repo')).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('repo'), { target: { value: 'myrepo' } });
    fireEvent.change(screen.getByLabelText('command'), { target: { value: 'claude' } });
    // The editor menu is never opened — no silent default may appear.
    fireEvent.click(screen.getByRole('button', { name: 'Launch' }));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
        ),
      ).toBe(true),
    );
    const post = fetchMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(post).toBeDefined();
    expect(JSON.parse((post as [unknown, RequestInit])[1].body as string)).toEqual({
      repo: 'myrepo',
      harness: 'ccbox',
      command: ['claude'],
    });
  });

  it('never sends a lone --editor when the command is cleared after picking', async () => {
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return {
          ok: true,
          status: 202,
          json: async () => ({
            name: 'ccbox-myrepo',
            repo: 'myrepo',
            harness: 'ccbox',
            sandboxName: 'ccbox-myrepo',
            requestId: 'r1',
          }),
        };
      }
      return {
        ok: true,
        json: async () => [{ name: 'myrepo', path: '/sandbox/repos/myrepo' }],
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText('repo')).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('repo'), { target: { value: 'myrepo' } });
    fireEvent.change(screen.getByLabelText('command'), { target: { value: 'claude' } });
    fireEvent.click(screen.getByRole('button', { name: 'editor' }));
    fireEvent.click(screen.getByText('cursor'));
    // The state still holds `cursor`, but the composition guard withholds the
    // tokens once the command field is empty again.
    fireEvent.change(screen.getByLabelText('command'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Launch' }));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
        ),
      ).toBe(true),
    );
    const post = fetchMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
    );
    // No `command` key at all — a command-less launch sends no carrier for the
    // editor flag (backend `launch.ts` rejects a lone first `-` entry).
    expect(post).toBeDefined();
    expect(JSON.parse((post as [unknown, RequestInit])[1].body as string)).toEqual({
      repo: 'myrepo',
      harness: 'ccbox',
    });
    // The 202 auto-switches the nav view to Sandboxes, unmounting the launch
    // form — the composition guard above is pinned by the POST body. The
    // disabled-when-empty behavior is locked by its dedicated test.
    expect(screen.queryByRole('button', { name: 'editor' })).not.toBeInTheDocument();
  });

  it('disables the editor select while the command is empty', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => [{ name: 'myrepo', path: '/sandbox/repos/myrepo' }],
    }));
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText('repo')).not.toBeDisabled());
    expect(screen.getByLabelText('editor')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('command'), { target: { value: 'claude' } });
    expect(screen.getByLabelText('editor')).not.toBeDisabled();
  });

  it('returns to no editor via the None option', async () => {
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return {
          ok: true,
          status: 202,
          json: async () => ({
            name: 'ccbox-myrepo',
            repo: 'myrepo',
            harness: 'ccbox',
            sandboxName: 'ccbox-myrepo',
            requestId: 'r1',
          }),
        };
      }
      return {
        ok: true,
        json: async () => [{ name: 'myrepo', path: '/sandbox/repos/myrepo' }],
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText('repo')).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('repo'), { target: { value: 'myrepo' } });
    fireEvent.change(screen.getByLabelText('command'), { target: { value: 'claude' } });
    fireEvent.click(screen.getByRole('button', { name: 'editor' }));
    fireEvent.click(screen.getByText('vscode'));
    // Re-open and pick the explicit `None` option (the un-pick path).
    fireEvent.click(screen.getByRole('button', { name: 'editor' }));
    fireEvent.click(screen.getByText('None'));
    fireEvent.click(screen.getByRole('button', { name: 'Launch' }));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
        ),
      ).toBe(true),
    );
    const post = fetchMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(post).toBeDefined();
    expect(JSON.parse((post as [unknown, RequestInit])[1].body as string)).toEqual({
      repo: 'myrepo',
      harness: 'ccbox',
      command: ['claude'],
    });
  });

  function makeSummary(name: string, over: Partial<SandboxSummary> = {}): SandboxSummary {
    return {
      id: name,
      name,
      workspace: 'ws',
      phase: 'ready',
      labels: {},
      serviceUrls: {},
      restartCount: 0,
      ...over,
    };
  }

  it('warns on a different harness and still POSTs the unchanged body', async () => {
    const rows: SandboxSummary[] = [
      makeSummary('ccbox-repo-a', { labels: { 'agents-jukebox.io/launch': 'ccbox-repo-a' } }),
    ];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return {
          ok: true,
          status: 202,
          json: async () => ({
            name: 'repo-a',
            repo: 'repo-a',
            harness: 'ompbox',
            sandboxName: 'ompbox-repo-a',
            requestId: 'r1',
          }),
        };
      }
      if (input === '/api/repos') {
        return { ok: true, json: async () => [{ name: 'repo-a', path: '/sandbox/repos/repo-a' }] };
      }
      return { ok: true, status: 200, json: async () => rows };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText('repo')).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'harness' }));
    fireEvent.click(screen.getAllByRole('option')[4] as HTMLElement); // ompbox
    fireEvent.change(screen.getByLabelText('repo'), { target: { value: 'repo-a' } });
    // The warning renders BEFORE any POST (advisory, decision 6).
    await screen.findByText('Workers already running on this repo');
    expect(screen.getByText('ccbox-repo-a')).toBeInTheDocument();
    // #44: the guidance rides the same condition — plain-text line, no link.
    expect(screen.getByText(/use git worktrees to avoid conflicts/i)).toBeInTheDocument();
    expect(screen.getByText(/worktree/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Launch' }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true),
    );
    const postIdx = fetchMock.mock.calls.findIndex(([, init]) => init?.method === 'POST');
    // Decision 1: the store refresh()es immediately before the POST — the
    // subscribe poll + the refresh are both GET /api/sandboxes before it.
    const listsBeforePost = fetchMock.mock.calls
      .slice(0, postIdx)
      .filter(([url, init]) => url === '/api/sandboxes' && init === undefined);
    expect(listsBeforePost.length).toBeGreaterThanOrEqual(2);
    expect(
      JSON.parse((fetchMock.mock.calls[postIdx] as [unknown, RequestInit])[1].body as string),
    ).toEqual({
      repo: 'repo-a',
      harness: 'ompbox',
    });
  });

  it('warns only on the exact <harness>-<repo> label match (H1)', async () => {
    const rows: SandboxSummary[] = [
      makeSummary('ccbox-repo-a', { labels: { 'agents-jukebox.io/launch': 'ccbox-repo-a' } }),
    ];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return {
          ok: true,
          status: 202,
          json: async () => ({
            name: 'repo-a',
            repo: 'repo-a',
            harness: 'ccbox',
            sandboxName: 'ccbox-repo-a',
            requestId: 'r1',
          }),
        };
      }
      if (input === '/api/repos') {
        return { ok: true, json: async () => [{ name: 'repo-a', path: '/sandbox/repos/repo-a' }] };
      }
      return { ok: true, status: 200, json: async () => rows };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText('repo')).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('repo'), { target: { value: 'a' } });
    await waitFor(() => {
      expect(screen.queryByText('Workers already running on this repo')).not.toBeInTheDocument();
      // #44 H1 inheritance: a repo-a worker must not surface guidance for `a`.
      expect(screen.queryByText(/worktree/i)).not.toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText('repo'), { target: { value: 'repo-a-b' } });
    await waitFor(() => {
      expect(screen.queryByText('Workers already running on this repo')).not.toBeInTheDocument();
      expect(screen.queryByText(/worktree/i)).not.toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText('repo'), { target: { value: 'repo-a' } });
    await screen.findByText('Workers already running on this repo');
    expect(screen.getByText('ccbox-repo-a')).toBeInTheDocument();
    expect(screen.getByText(/use git worktrees to avoid conflicts/i)).toBeInTheDocument();
  });

  it('does not warn on clone-only rows', async () => {
    const rows: SandboxSummary[] = [
      makeSummary('clone-repo-a', {
        phase: 'stopped',
        labels: { 'agents-jukebox.io/clone': 'repo-a' },
      }),
    ];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return {
          ok: true,
          status: 202,
          json: async () => ({
            name: 'repo-a',
            repo: 'repo-a',
            harness: 'ccbox',
            sandboxName: 'ccbox-repo-a',
            requestId: 'r1',
          }),
        };
      }
      if (input === '/api/repos') {
        return { ok: true, json: async () => [{ name: 'repo-a', path: '/sandbox/repos/repo-a' }] };
      }
      return { ok: true, status: 200, json: async () => rows };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText('repo')).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('repo'), { target: { value: 'repo-a' } });
    await waitFor(() => {
      expect(screen.queryByText('Workers already running on this repo')).not.toBeInTheDocument();
      // #44: clone rows are excluded by label absence — no guidance either.
      expect(screen.queryByText(/worktree/i)).not.toBeInTheDocument();
    });
  });

  it('warns on the same harness and renders the launch_exists 409 error (L5)', async () => {
    const rows: SandboxSummary[] = [
      makeSummary('ccbox-repo-a', { labels: { 'agents-jukebox.io/launch': 'ccbox-repo-a' } }),
    ];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return {
          ok: false,
          status: 409,
          json: async () => ({
            error: { code: 'launch_exists', message: 'a sandbox for ccbox-repo-a already exists' },
          }),
        };
      }
      if (input === '/api/repos') {
        return { ok: true, json: async () => [{ name: 'repo-a', path: '/sandbox/repos/repo-a' }] };
      }
      return { ok: true, status: 200, json: async () => rows };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText('repo')).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('repo'), { target: { value: 'repo-a' } });
    // The selected harness stays in the list (decision 3) — the row exists.
    await screen.findByText('Workers already running on this repo');
    fireEvent.click(screen.getByRole('button', { name: 'Launch' }));
    // The deterministic same-name collision 409s; the existing error path renders it.
    expect(
      await screen.findByText('a sandbox for ccbox-repo-a already exists'),
    ).toBeInTheDocument();
    expect(screen.getByText('Workers already running on this repo')).toBeInTheDocument();
  });

  it('renders no warning when no worker runs on the repo', async () => {
    const rows: SandboxSummary[] = [
      makeSummary('ccbox-other', { labels: { 'agents-jukebox.io/launch': 'ccbox-other' } }),
      makeSummary('ccbox-repo-a', {
        phase: 'stopped',
        labels: { 'agents-jukebox.io/launch': 'ccbox-repo-a' },
      }),
      makeSummary('clone-repo-a', {
        phase: 'stopped',
        labels: { 'agents-jukebox.io/clone': 'repo-a' },
      }),
    ];
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return {
          ok: true,
          status: 202,
          json: async () => ({
            name: 'repo-a',
            repo: 'repo-a',
            harness: 'ccbox',
            sandboxName: 'ccbox-repo-a',
            requestId: 'r1',
          }),
        };
      }
      if (input === '/api/repos') {
        return { ok: true, json: async () => [{ name: 'repo-a', path: '/sandbox/repos/repo-a' }] };
      }
      return { ok: true, status: 200, json: async () => rows };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText('repo')).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('repo'), { target: { value: 'repo-a' } });
    await waitFor(() => {
      expect(screen.queryByText('Workers already running on this repo')).not.toBeInTheDocument();
      // #44: no matching worker → neither warning nor guidance.
      expect(screen.queryByText(/worktree/i)).not.toBeInTheDocument();
    });
  });

  it('renders no warning and keeps the form working when the sandbox list fails', async () => {
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return {
          ok: true,
          status: 202,
          json: async () => ({
            name: 'repo-a',
            repo: 'repo-a',
            harness: 'ccbox',
            sandboxName: 'ccbox-repo-a',
            requestId: 'r1',
          }),
        };
      }
      if (input === '/api/repos') {
        return { ok: true, json: async () => [{ name: 'repo-a', path: '/sandbox/repos/repo-a' }] };
      }
      return Promise.reject(new Error('network down'));
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText('repo')).not.toBeDisabled());
    fireEvent.change(screen.getByLabelText('repo'), { target: { value: 'repo-a' } });
    await waitFor(() => {
      expect(screen.queryByText('Workers already running on this repo')).not.toBeInTheDocument();
      // #44: list failure → neither warning nor guidance; the form still works.
      expect(screen.queryByText(/worktree/i)).not.toBeInTheDocument();
    });
    expect(screen.getByLabelText('repo')).toBeInTheDocument();
  });
});
