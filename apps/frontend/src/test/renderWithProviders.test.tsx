import { screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useConnection } from '../contexts/ConnectionContext';
import { stubApi } from '@agents-jukebox/client-logic/testing';
import { renderWithProviders } from './renderWithProviders';

function ConnectionProbe() {
  const { status, isConnected } = useConnection();
  return (
    <div>
      <output data-testid="status">{status}</output>
      <output data-testid="isConnected">{String(isConnected)}</output>
    </div>
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('renderWithProviders', () => {
  it('defaults to a connected /api/health', async () => {
    renderWithProviders(<ConnectionProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^connected$/));
    expect(screen.getByTestId('isConnected')).toHaveTextContent(/^true$/);
  });

  it("health: 'failed' ends the connection in failed", async () => {
    renderWithProviders(<ConnectionProbe />, { health: 'failed' });
    await vi.waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^failed$/));
    expect(screen.getByTestId('isConnected')).toHaveTextContent(/^false$/);
  });

  // The provider stack must stay offline with no stub: happy-dom logs every
  // failed request, so a real attempt is suite noise (and an auth bootstrap
  // on the real network).
  it('a stub-less render never reaches the network', async () => {
    renderWithProviders(<ConnectionProbe />);
    const res = await globalThis.fetch('/api/agents');
    expect(res.ok).toBe(false);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: { code: 'route_not_found', message: 'not stubbed' },
    });
  });

  it('recognises the health path in URL and Request inputs', async () => {
    renderWithProviders(<ConnectionProbe />);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^connected$/));
    const viaUrl = await globalThis.fetch(new URL('http://localhost/api/health'));
    expect(viaUrl.status).toBe(200);
    const viaRequest = await globalThis.fetch(new Request('http://localhost/api/health'));
    expect(viaRequest.status).toBe(200);
  });

  it('unmount restores the fetch installed at render, and delegated paths still reach it', async () => {
    const mock = stubApi({
      'GET /api/agents': { status: 200, body: { agents: [], total: 0, truncated: false } },
    });
    const { unmount } = renderWithProviders(<ConnectionProbe />);
    expect(globalThis.fetch).not.toBe(mock);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^connected$/));
    const res = await globalThis.fetch('/api/agents');
    expect(res.status).toBe(200);
    expect(mock).toHaveBeenCalledWith('/api/agents', undefined);
    unmount();
    expect(globalThis.fetch).toBe(mock);
  });
});
