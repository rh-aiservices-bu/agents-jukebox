import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from './App';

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
    vi.stubGlobal('fetch', async () => ({ ok: true, json: async () => [] }));
    render(<App />);
    expect(screen.getByRole('heading', { name: 'agents-jukebox' })).toBeInTheDocument();
    expect(screen.getByText('sandbox-panel-mock')).toBeInTheDocument();
  });

  it('renders the terminal host route for /terminal/<name>', () => {
    window.history.pushState({}, '', '/terminal/sb-1');
    render(<App />);
    expect(screen.getByText(/^sb-1@ws:\/\/.+\/term\/sb-1$/)).toBeInTheDocument();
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
    expect(screen.getByRole('button', { name: 'editor' })).toBeDisabled();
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
});
