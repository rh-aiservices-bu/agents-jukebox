import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
});
