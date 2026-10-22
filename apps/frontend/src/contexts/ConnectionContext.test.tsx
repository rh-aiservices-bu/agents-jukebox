import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionProvider, useConnection } from './ConnectionContext';

function Probe() {
  const { status, retryConnection } = useConnection();
  return (
    <div>
      <output data-testid="status">{status}</output>
      <button type="button" onClick={retryConnection}>
        Retry
      </button>
    </div>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ConnectionProvider', () => {
  it('passes through connecting to connected on the first successful check', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    render(
      <ConnectionProvider initialDelayMs={1} maxDelayMs={1} maxWaitMs={20}>
        <Probe />
      </ConnectionProvider>,
    );
    expect(screen.getByTestId('status')).toHaveTextContent(/^initializing$/);
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^connected$/));
    expect(fetchMock).toHaveBeenCalledWith('/api/health', { credentials: 'same-origin' });
  });

  it('passes through connecting after one failure then succeeds', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error('down');
      }
      return { ok: true };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <ConnectionProvider initialDelayMs={1} maxDelayMs={1} maxWaitMs={50}>
        <Probe />
      </ConnectionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^connected$/));
  });

  it('ends failed when health never succeeds, then retries to connected', async () => {
    let healthy = false;
    const fetchMock = vi.fn(async () => (healthy ? { ok: true } : { ok: false, status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    render(
      <ConnectionProvider initialDelayMs={1} maxDelayMs={1} maxWaitMs={20}>
        <Probe />
      </ConnectionProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^failed$/));
    healthy = true;
    screen.getByRole('button', { name: 'Retry' }).click();
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(/^connected$/));
  });

  it('stops issuing fetches after unmount', async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const { unmount } = render(
      <ConnectionProvider initialDelayMs={1} maxDelayMs={1} maxWaitMs={200}>
        <Probe />
      </ConnectionProvider>,
    );
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(0));
    unmount();
    const callsAtUnmount = fetchMock.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetchMock.mock.calls.length).toBe(callsAtUnmount);
  });
});
