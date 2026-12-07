import { describe, expect, it, vi } from 'vitest';
import type { KubeClientRequest, KubeResponse, KubeTransport } from '../kube/request.js';
import {
  createKubernetesRequest,
  KUBERNETES_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
  SA_CA_PATH,
  SA_TOKEN_PATH,
} from '../kube/request.js';

// The client's only tests (#185): an injected `transport` + `readFile` stand
// in for node:https and the SA mount — no filesystem, no sockets, no
// vi.mock. The fakes implement the narrow seam types directly.

class FakeResponse implements KubeResponse {
  statusCode: number | undefined;
  destroyedWith: Error | undefined;
  readonly dataListeners: Array<(chunk: Buffer) => void> = [];
  readonly endListeners: Array<() => void> = [];
  readonly errorListeners: Array<(err: Error) => void> = [];

  constructor(statusCode?: number) {
    this.statusCode = statusCode;
  }

  on(event: 'data', listener: (chunk: Buffer) => void): void;
  on(event: 'end', listener: () => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  on(
    event: 'data' | 'end' | 'error',
    listener: ((chunk: Buffer) => void) | (() => void) | ((err: Error) => void),
  ): void {
    if (event === 'data') {
      this.dataListeners.push(listener as (chunk: Buffer) => void);
    } else if (event === 'end') {
      this.endListeners.push(listener as () => void);
    } else {
      this.errorListeners.push(listener as (err: Error) => void);
    }
  }

  destroy(error?: Error): void {
    this.destroyedWith = error;
  }

  emitData(chunk: Buffer): void {
    for (const listener of this.dataListeners) listener(chunk);
  }

  emitEnd(): void {
    for (const listener of this.endListeners) listener();
  }

  emitError(err: Error): void {
    for (const listener of this.errorListeners) listener(err);
  }
}

class FakeClientRequest implements KubeClientRequest {
  timeoutMs: number | undefined;
  timeoutCb: (() => void) | undefined;
  readonly written: string[] = [];
  ended = false;
  destroyedWith: Error | undefined;
  readonly errorListeners: Array<(err: Error) => void> = [];

  on(_event: 'error', listener: (err: Error) => void): void {
    this.errorListeners.push(listener);
  }

  setTimeout(ms: number, callback: () => void): void {
    this.timeoutMs = ms;
    this.timeoutCb = callback;
  }

  write(chunk: string): void {
    this.written.push(chunk);
  }

  end(): void {
    this.ended = true;
  }

  destroy(error?: Error): void {
    this.destroyedWith = error;
  }

  emitError(err: Error): void {
    for (const listener of this.errorListeners) listener(err);
  }
}

interface TransportCall {
  url: string;
  options: {
    method: string;
    ca: string;
    rejectUnauthorized: boolean;
    headers: Record<string, string>;
  };
}

/** One fake transport per test: the test opens the response itself, so it
 *  controls chunk timing (cap, late settle) exactly. */
function makeHarness(): {
  transport: KubeTransport;
  calls: TransportCall[];
  clients: FakeClientRequest[];
  responses: FakeResponse[];
  respond: (index: number) => void;
} {
  const calls: TransportCall[] = [];
  const clients: FakeClientRequest[] = [];
  const responses: FakeResponse[] = [];
  const openers: Array<() => void> = [];
  const transport: KubeTransport = (url, options, onResponse) => {
    calls.push({ url, options });
    const client = new FakeClientRequest();
    const response = new FakeResponse(200);
    clients.push(client);
    responses.push(response);
    openers.push(() => onResponse(response));
    return client;
  };
  return {
    transport,
    calls,
    clients,
    responses,
    respond: (index: number) => openers[index]?.(),
  };
}

function makeReadFile(files: Record<string, string>): {
  readFile: (path: string) => string;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    readFile: (path: string) => {
      calls.push(path);
      const value = files[path];
      if (value === undefined) throw new Error(`unexpected read: ${path}`);
      return value;
    },
    calls,
  };
}

const URL = 'https://kubernetes.default.svc/api/v1/x';
const SA_FILES = { [SA_CA_PATH]: 'PEM', [SA_TOKEN_PATH]: 't1' };

describe('createKubernetesRequest', () => {
  it('resolves {status, body} and sends the bearer token + Accept, no Content-Type on a GET', async () => {
    const files = makeReadFile(SA_FILES);
    const harness = makeHarness();
    const client = createKubernetesRequest({
      timeoutMessage: () => 'timed out',
      transport: harness.transport,
      readFile: files.readFile,
    });

    const pending = client({ method: 'GET', url: URL });
    harness.respond(0);
    harness.responses[0]?.emitData(Buffer.from('{"ok":'));
    harness.responses[0]?.emitData(Buffer.from('true}'));
    harness.responses[0]?.emitEnd();

    await expect(pending).resolves.toEqual({ status: 200, body: '{"ok":true}' });
    expect(harness.calls[0]?.url).toBe(URL);
    expect(harness.calls[0]?.options).toEqual({
      method: 'GET',
      ca: 'PEM',
      rejectUnauthorized: true,
      headers: { Authorization: 'Bearer t1', Accept: 'application/json' },
    });
  });

  it('serialises a body and sets the default JSON Content-Type', async () => {
    const files = makeReadFile(SA_FILES);
    const harness = makeHarness();
    const client = createKubernetesRequest({
      timeoutMessage: () => 'timed out',
      transport: harness.transport,
      readFile: files.readFile,
    });

    const pending = client({ method: 'POST', url: URL, body: { a: 1 } });
    harness.respond(0);
    harness.responses[0]?.emitEnd();

    await expect(pending).resolves.toEqual({ status: 200, body: '' });
    expect(harness.clients[0]?.written).toEqual(['{"a":1}']);
    expect(harness.calls[0]?.options.headers['Content-Type']).toBe('application/json');
    expect(harness.clients[0]?.ended).toBe(true);
  });

  it('honours an explicit content type (the volumes PATCH)', async () => {
    const files = makeReadFile(SA_FILES);
    const harness = makeHarness();
    const client = createKubernetesRequest({
      timeoutMessage: () => 'timed out',
      transport: harness.transport,
      readFile: files.readFile,
    });

    const pending = client({
      method: 'PATCH',
      url: URL,
      body: { label: 'x' },
      contentType: 'application/merge-patch+json',
    });
    harness.respond(0);
    harness.responses[0]?.emitEnd();

    await expect(pending).resolves.toBeDefined();
    expect(harness.calls[0]?.options.headers['Content-Type']).toBe('application/merge-patch+json');
  });

  it('rejects and destroys the response once the body cap is exceeded', async () => {
    const files = makeReadFile(SA_FILES);
    const harness = makeHarness();
    const client = createKubernetesRequest({
      timeoutMessage: () => 'timed out',
      maxResponseBytes: 8,
      transport: harness.transport,
      readFile: files.readFile,
    });

    const pending = client({ method: 'GET', url: URL });
    harness.respond(0);
    harness.responses[0]?.emitData(Buffer.alloc(5, 'a'));
    harness.responses[0]?.emitData(Buffer.alloc(5, 'b'));

    await expect(pending).rejects.toThrow('Kubernetes API GET /api/v1/x response exceeded 8 bytes');
    expect(harness.responses[0]?.destroyedWith?.message).toBe(
      'Kubernetes API GET /api/v1/x response exceeded 8 bytes',
    );
  });

  it('ignores a late end/error after the cap rejection (settles once, no unhandled rejection)', async () => {
    const files = makeReadFile(SA_FILES);
    const harness = makeHarness();
    const client = createKubernetesRequest({
      timeoutMessage: () => 'timed out',
      maxResponseBytes: 8,
      transport: harness.transport,
      readFile: files.readFile,
    });

    const pending = client({ method: 'GET', url: URL });
    harness.respond(0);
    harness.responses[0]?.emitData(Buffer.alloc(9, 'a'));
    await expect(pending).rejects.toThrow('response exceeded 8 bytes');

    harness.responses[0]?.emitEnd();
    harness.responses[0]?.emitError(new Error('late response error'));
    harness.clients[0]?.emitError(new Error('late request error'));
    await new Promise((resolve) => setImmediate(resolve));

    await expect(pending).rejects.toThrow('Kubernetes API GET /api/v1/x response exceeded 8 bytes');
  });

  it('resolves a body exactly at the cap', async () => {
    const files = makeReadFile(SA_FILES);
    const harness = makeHarness();
    const client = createKubernetesRequest({
      timeoutMessage: () => 'timed out',
      maxResponseBytes: 8,
      transport: harness.transport,
      readFile: files.readFile,
    });

    const pending = client({ method: 'GET', url: URL });
    harness.respond(0);
    harness.responses[0]?.emitData(Buffer.from('abcd'));
    harness.responses[0]?.emitData(Buffer.from('efgh'));
    harness.responses[0]?.emitEnd();

    await expect(pending).resolves.toEqual({ status: 200, body: 'abcdefgh' });
    expect(harness.responses[0]?.destroyedWith).toBeUndefined();
  });

  it('reads the CA once per instance and the token on every request', async () => {
    const tokens = ['t1', 't2'];
    const reads: string[] = [];
    const readFile = (path: string) => {
      reads.push(path);
      if (path === SA_CA_PATH) return 'PEM';
      return tokens.shift() ?? 'missing';
    };
    const harness = makeHarness();
    const client = createKubernetesRequest({
      timeoutMessage: () => 'timed out',
      transport: harness.transport,
      readFile,
    });

    const first = client({ method: 'GET', url: URL });
    harness.respond(0);
    harness.responses[0]?.emitEnd();
    await expect(first).resolves.toBeDefined();

    const second = client({ method: 'GET', url: URL });
    harness.respond(1);
    harness.responses[1]?.emitEnd();
    await expect(second).resolves.toBeDefined();

    expect(reads).toEqual([SA_CA_PATH, SA_TOKEN_PATH, SA_TOKEN_PATH]);
  });

  it('sends the re-read (rotated) token on the next request', async () => {
    const tokens = ['t1', 't2'];
    const readFile = (path: string) => {
      if (path === SA_CA_PATH) return 'PEM';
      return tokens.shift() ?? 'missing';
    };
    const harness = makeHarness();
    const client = createKubernetesRequest({
      timeoutMessage: () => 'timed out',
      transport: harness.transport,
      readFile,
    });

    const first = client({ method: 'GET', url: URL });
    harness.respond(0);
    harness.responses[0]?.emitEnd();
    await first;

    const second = client({ method: 'GET', url: URL });
    harness.respond(1);
    harness.responses[1]?.emitEnd();
    await second;

    expect(harness.calls[0]?.options.headers.Authorization).toBe('Bearer t1');
    expect(harness.calls[1]?.options.headers.Authorization).toBe('Bearer t2');
  });

  it('honours and caches a per-call caPath/tokenPath override (the shared-env seam)', async () => {
    const files = makeReadFile({
      '/ca/default': 'PEM-A',
      '/token/default': 'TA',
      '/ca/override': 'PEM-B',
      '/token/override': 'TB',
    });
    const harness = makeHarness();
    const client = createKubernetesRequest({
      timeoutMessage: () => 'timed out',
      caPath: '/ca/default',
      tokenPath: '/token/default',
      transport: harness.transport,
      readFile: files.readFile,
    });

    const first = client({ method: 'GET', url: URL });
    harness.respond(0);
    harness.responses[0]?.emitEnd();
    await first;

    const override = { caPath: '/ca/override', tokenPath: '/token/override' };
    const second = client({ method: 'GET', url: URL, ...override });
    harness.respond(1);
    harness.responses[1]?.emitEnd();
    await second;

    const third = client({ method: 'GET', url: URL, ...override });
    harness.respond(2);
    harness.responses[2]?.emitEnd();
    await third;

    expect(files.calls).toEqual([
      '/ca/default',
      '/token/default',
      '/ca/override',
      '/token/override',
      '/token/override',
    ]);
    expect(harness.calls[1]?.options.ca).toBe('PEM-B');
    expect(harness.calls[1]?.options.headers.Authorization).toBe('Bearer TB');
    expect(harness.calls[2]?.options.ca).toBe('PEM-B');
  });

  it('times out through the injected message and destroys the request', async () => {
    const files = makeReadFile(SA_FILES);
    const harness = makeHarness();
    const client = createKubernetesRequest({
      timeoutMessage: ({ method, pathname }) => `agent volume ${method} ${pathname} timed out`,
      transport: harness.transport,
      readFile: files.readFile,
    });

    const pending = client({ method: 'PATCH', url: URL });
    expect(harness.clients[0]?.timeoutMs).toBe(KUBERNETES_TIMEOUT_MS);
    harness.clients[0]?.timeoutCb?.();

    await expect(pending).rejects.toThrow('agent volume PATCH /api/v1/x timed out');
    expect(harness.clients[0]?.destroyedWith?.message).toBe(
      'agent volume PATCH /api/v1/x timed out',
    );
  });

  it('enforces a wall-clock deadline on a response that keeps trickling', async () => {
    vi.useFakeTimers();
    try {
      const files = makeReadFile(SA_FILES);
      const harness = makeHarness();
      const client = createKubernetesRequest({
        timeoutMessage: ({ method, pathname }) => `agent volume ${method} ${pathname} timed out`,
        transport: harness.transport,
        readFile: files.readFile,
      });

      const pending = client({ method: 'GET', url: URL });
      const rejection = expect(pending).rejects.toThrow('agent volume GET /api/v1/x timed out');
      harness.respond(0);
      harness.responses[0]?.emitData(Buffer.from('{"slow":'));
      // The socket-inactivity callback is never fired — the fake transport
      // does not schedule it — so only the wall-clock timer can settle this
      // below-cap trickle. Without it the promise would hang indefinitely.
      await vi.advanceTimersByTimeAsync(KUBERNETES_TIMEOUT_MS);
      await rejection;
      harness.responses[0]?.emitEnd(); // a late end must not resolve the settled promise
      expect(harness.clients[0]?.destroyedWith?.message).toBe(
        'agent volume GET /api/v1/x timed out',
      );
      expect(harness.responses[0]?.destroyedWith?.message).toBe(
        'agent volume GET /api/v1/x timed out',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects on a request-level error before any response', async () => {
    const files = makeReadFile(SA_FILES);
    const harness = makeHarness();
    const client = createKubernetesRequest({
      timeoutMessage: () => 'timed out',
      transport: harness.transport,
      readFile: files.readFile,
    });

    const pending = client({ method: 'GET', url: URL });
    harness.clients[0]?.emitError(new Error('socket hang up'));

    await expect(pending).rejects.toThrow('socket hang up');
  });

  it('exports the documented cap and timeout constants', () => {
    expect(MAX_RESPONSE_BYTES).toBe(4 * 1024 * 1024);
    expect(KUBERNETES_TIMEOUT_MS).toBe(10_000);
  });
});
