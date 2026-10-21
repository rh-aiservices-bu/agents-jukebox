import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxSummary } from '../lib/sandboxStore';
import { SandboxPanel } from './SandboxPanel';

const mocks = vi.hoisted(() => ({
  start: vi.fn(async (_name: string) => {}),
  stop: vi.fn(async (_name: string) => {}),
  remove: vi.fn(async (_name: string) => {}),
}));

// The store is mocked per case: `useSandboxes` reads this mutable state, the
// Stop/Delete confirmations hit the spies below. `phaseBadge` mirrors the real
// mapping (presentation only); `TERMINAL_UI_PHASES` mirrors the backend set.
let storeState: {
  sandboxes: SandboxSummary[];
  loading: boolean;
  stopUnavailable: boolean;
  error?: string;
};

vi.mock('../lib/sandboxStore', () => {
  function phaseBadge(phase: string): { color: 'green' | 'blue' | 'red' | 'grey' } {
    if (phase === 'ready') {
      return { color: 'green' };
    }
    if (
      phase === 'provisioning' ||
      phase === 'starting' ||
      phase === 'stopping' ||
      phase === 'deleting'
    ) {
      return { color: 'blue' };
    }
    if (phase === 'completed' || phase === 'stopped' || phase === 'error') {
      return { color: 'red' };
    }
    return { color: 'grey' };
  }
  return {
    useSandboxes: () => storeState,
    phaseBadge,
    TERMINAL_UI_PHASES: { completed: true, error: true, stopped: true },
    start: mocks.start,
    stop: mocks.stop,
    remove: mocks.remove,
  };
});

// Keep the (uninstalled in-container) @xterm import out of the module graph.
vi.mock('../term/Terminal', () => {
  function Terminal(props: { sandboxName: string; wsUrl: string }): string {
    return `terminal:${props.sandboxName}`;
  }
  return { Terminal };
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

describe('SandboxPanel', () => {
  beforeEach(() => {
    storeState = { sandboxes: [], loading: false, stopUnavailable: false };
    mocks.stop.mockClear();
    mocks.remove.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders a status badge per phase (D7a colors)', () => {
    storeState.sandboxes = [
      makeSummary('sb-ready'),
      makeSummary('sb-prov', { phase: 'provisioning' }),
      makeSummary('sb-err', { phase: 'error' }),
      makeSummary('sb-unk', { phase: 'unknown' }),
    ];
    render(<SandboxPanel />);
    const rows = screen.getAllByTestId('sandbox-row');
    // The PF6 `Label` carries its color modifier on the OUTER span (the phase
    // text is nested in a `.pf-v6-c-label__text` span), so assert on the
    // row-scoped label element, not the text node.
    const green = rows[0]?.querySelector('.pf-m-green');
    expect(green?.textContent).toBe('ready');
    expect(rows[1]?.querySelector('.pf-m-blue')?.textContent).toBe('provisioning');
    expect(rows[2]?.querySelector('.pf-m-red')?.textContent).toBe('error');
    expect(rows[3]?.querySelectorAll('.pf-m-blue, .pf-m-green, .pf-m-red')).toHaveLength(0);
    expect(within(rows[3] as HTMLElement).getByText('unknown')).toBeInTheDocument();
  });

  it('offers the Start control on a stopped row (resume, supersedes D7a no-resume)', () => {
    storeState.sandboxes = [makeSummary('sb-stopped', { phase: 'stopped' })];
    render(<SandboxPanel />);
    expect(screen.getByTestId('start-sb-stopped')).toBeEnabled();
  });

  it('start: opens the modal on click, calls start only on confirm', () => {
    storeState.sandboxes = [makeSummary('sb-stopped', { phase: 'stopped' })];
    render(<SandboxPanel />);
    fireEvent.click(screen.getByTestId('start-sb-stopped'));
    expect(screen.getByText('Start sandbox?')).toBeInTheDocument();
    expect(mocks.start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('start-confirm'));
    expect(mocks.start).toHaveBeenCalledWith('sb-stopped');
  });

  it('delete modal on a stopped row still offers "delete to clear" (the recovery path)', () => {
    storeState.sandboxes = [makeSummary('sb-stopped', { phase: 'stopped' })];
    render(<SandboxPanel />);
    fireEvent.click(screen.getByTestId('delete-sb-stopped'));
    expect(screen.getByText('no resume — delete to clear')).toBeInTheDocument();
  });

  it('stop: opens the modal on click, calls stop only on confirm', () => {
    storeState.sandboxes = [makeSummary('sb-ready')];
    render(<SandboxPanel />);
    fireEvent.click(screen.getByTestId('stop-sb-ready'));
    expect(screen.getByText('Stop sandbox?')).toBeInTheDocument();
    expect(mocks.stop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('stop-confirm'));
    expect(mocks.stop).toHaveBeenCalledWith('sb-ready');
  });

  it('delete: opens the modal on click, calls remove only on confirm', () => {
    storeState.sandboxes = [makeSummary('sb-ready')];
    render(<SandboxPanel />);
    fireEvent.click(screen.getByTestId('delete-sb-ready'));
    expect(screen.getByText('Delete sandbox?')).toBeInTheDocument();
    expect(mocks.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('delete-confirm'));
    expect(mocks.remove).toHaveBeenCalledWith('sb-ready');
  });

  it('disables Stop for terminal/deleting phases and Delete only for deleting (D7a)', () => {
    storeState.sandboxes = [
      makeSummary('sb-ready'),
      makeSummary('sb-deleting', { phase: 'deleting' }),
      makeSummary('sb-stopped', { phase: 'stopped' }),
      makeSummary('sb-completed', { phase: 'completed' }),
      makeSummary('sb-error', { phase: 'error' }),
    ];
    render(<SandboxPanel />);
    expect(screen.getByTestId('stop-sb-ready')).toBeEnabled();
    for (const name of ['sb-deleting', 'sb-stopped', 'sb-completed', 'sb-error']) {
      expect(screen.getByTestId(`stop-${name}`)).toBeDisabled();
    }
    expect(screen.getByTestId('delete-sb-ready')).toBeEnabled();
    expect(screen.getByTestId('delete-sb-deleting')).toBeDisabled();
    for (const name of ['sb-stopped', 'sb-completed', 'sb-error']) {
      expect(screen.getByTestId(`delete-${name}`)).toBeEnabled();
    }
    // #64: Start renders only on stopped rows.
    expect(screen.getByTestId('start-sb-stopped')).toBeEnabled();
    for (const name of ['sb-ready', 'sb-deleting', 'sb-completed', 'sb-error']) {
      expect(screen.queryByTestId(`start-${name}`)).toBeNull();
    }
  });

  it('shows the exit code on an error row', () => {
    storeState.sandboxes = [makeSummary('sb-err', { phase: 'error', exitCode: 137 })];
    render(<SandboxPanel />);
    expect(within(screen.getByTestId('sandbox-row')).getByText('exit 137')).toBeInTheDocument();
  });

  it('renders clone-label chips without filtering (D6)', () => {
    storeState.sandboxes = [
      makeSummary('ccbox-repo-a', {
        phase: 'stopped',
        labels: { 'agents-jukebox.io/clone': 'repo-a' },
      }),
    ];
    render(<SandboxPanel />);
    expect(screen.getByText('agents-jukebox.io/clone=repo-a')).toBeInTheDocument();
  });
});
