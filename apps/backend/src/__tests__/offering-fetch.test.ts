// #365 (M25 25.2) — bounded offering fetch.
//
// A fake `OfferingTransport` stands in for node:https (the kube-request
// pattern): no sockets, no filesystem except the fixture read; `readFile`
// stands in for the mounted source token. The examples are fictional and are
// only ever read from disk.

import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';

import type { OfferingErrorCode, OfferingReference } from '@agents-jukebox/shared';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetSecretsForTests } from '../credentials/scrub.js';
import { buildLoggerOptions } from '../logging.js';
import type {
  OfferingClientRequest,
  OfferingFetchResponse,
  OfferingTransport,
} from '../offerings/fetch.js';
import { createOfferingFetcher } from '../offerings/fetch.js';
import {
  DEFAULT_OFFERINGS_CONFIG,
  OfferingError,
  type OfferingsConfig,
} from '../offerings/types.js';

const SOURCE = 'https://github.com/example-org/record-store';
const REVISION = 'b60085d2d3c5455499b1a3462e0bac480f6479b6';
const PATH = 'examples/offerings/coding-assistant/agent.yaml';
const TOKEN_PATH = '/var/run/secrets/offering-source/token';
const TOKEN = 'ghp-offering-source-sentinel-424242';
const UPSTREAM_SENTINEL = 'upstream-body-sentinel-must-not-escape';

const FIXTURE = readFileSync(
  new URL('./fixtures/offerings/coding-assistant/agent.yaml', import.meta.url),
  'utf8',
);

afterEach(() => {
  resetSecretsForTests();
});

class FakeResponse implements OfferingFetchResponse {
  statusCode: number | undefined;
  headers: Record<string, string | string[] | undefined> | undefined;
  destroyed = false;
  readonly dataListeners: Array<(chunk: Buffer) => void> = [];
  readonly endListeners: Array<() => void> = [];
  readonly errorListeners: Array<(err: Error) => void> = [];

  constructor(statusCode: number | undefined, headers?: Record<string, string>) {
    this.statusCode = statusCode;
    this.headers = headers;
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

  destroy(): void {
    this.destroyed = true;
  }

  emitData(chunk: Buffer): void {
    for (const listener of this.dataListeners) listener(chunk);
  }

  emitEnd(): void {
    for (const listener of this.endListeners) listener();
  }
}

class FakeClientRequest implements OfferingClientRequest {
  timeoutMs: number | undefined;
  timeoutCallback: (() => void) | undefined;
  ended = false;
  destroyed = false;
  onEnd: () => void = () => {};
  readonly errorListeners: Array<(err: Error) => void> = [];

  on(_event: 'error', listener: (err: Error) => void): void {
    this.errorListeners.push(listener);
  }

  setTimeout(ms: number, callback: () => void): void {
    this.timeoutMs = ms;
    this.timeoutCallback = callback;
  }

  end(): void {
    this.ended = true;
    this.onEnd();
  }

  destroy(): void {
    this.destroyed = true;
  }

  emitError(error: Error): void {
    for (const listener of this.errorListeners) listener(error);
  }

  emitTimeout(): void {
    this.timeoutCallback?.();
  }
}

interface PlannedResponse {
  status?: number;
  headers?: Record<string, string>;
  chunks?: Buffer[];
  requestError?: Error;
  timeout?: boolean;
  /** Keep the request open until `completeHeld()` (deadline/concurrency tests). */
  hold?: boolean;
}

interface FakeCall {
  url: string;
  options: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal };
}

class FakeTransport {
  readonly calls: FakeCall[] = [];
  plan: (call: FakeCall) => PlannedResponse = () => ({
    status: 200,
    chunks: [Buffer.from(FIXTURE)],
  });
  private held: Array<{ response: FakeResponse; chunks: Buffer[] }> = [];

  readonly transport: OfferingTransport = (url, options, onResponse) => {
    const call: FakeCall = { url, options };
    this.calls.push(call);
    const planned = this.plan(call);
    const response = new FakeResponse(planned.status, planned.headers);
    const request = new FakeClientRequest();
    onResponse(response);
    request.onEnd = () => {
      if (planned.requestError !== undefined) {
        request.emitError(planned.requestError);
        return;
      }
      if (planned.timeout === true) {
        request.emitTimeout();
        return;
      }
      if (planned.hold === true) {
        this.held.push({ response, chunks: planned.chunks ?? [] });
        return;
      }
      for (const chunk of planned.chunks ?? []) {
        response.emitData(chunk);
      }
      response.emitEnd();
    };
    return request;
  };

  completeHeld(): void {
    const held = this.held;
    this.held = [];
    for (const { response, chunks } of held) {
      for (const chunk of chunks) {
        response.emitData(chunk);
      }
      response.emitEnd();
    }
  }
}

function config(overrides: Partial<OfferingsConfig> = {}): OfferingsConfig {
  return {
    ...DEFAULT_OFFERINGS_CONFIG,
    sources: [{ repository: SOURCE }],
    ...overrides,
  };
}

function reference(overrides: Partial<OfferingReference> = {}): OfferingReference {
  return { repository: SOURCE, revision: REVISION, path: PATH, ...overrides };
}

async function rejectsWith(
  promise: Promise<unknown>,
  code: OfferingErrorCode,
): Promise<OfferingError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(OfferingError);
    const offeringError = error as OfferingError;
    expect(offeringError.code).toBe(code);
    return offeringError;
  }
  throw new Error('expected the fetch to be refused');
}

describe('reference guards happen before any network call', () => {
  it('refuses an unapproved repository', async () => {
    const fake = new FakeTransport();
    const fetcher = createOfferingFetcher(config(), { transport: fake.transport });
    await rejectsWith(
      fetcher.fetchDefinition(reference({ repository: 'https://github.com/someone/else' })),
      'source_not_approved',
    );
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses a branch, a tag and a short hash without fetching', async () => {
    const fake = new FakeTransport();
    const fetcher = createOfferingFetcher(config(), { transport: fake.transport });
    for (const revision of ['main', 'v1.3.1', 'b60085d']) {
      const error = await rejectsWith(
        fetcher.fetchDefinition(reference({ revision })),
        'offering_invalid',
      );
      expect(error.rules).toContain('revision_pin');
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses an escaping or absolute path without fetching', async () => {
    const fake = new FakeTransport();
    const fetcher = createOfferingFetcher(config(), { transport: fake.transport });
    for (const path of ['../agent.yaml', '/etc/passwd', 'a/../../b.yaml']) {
      const error = await rejectsWith(
        fetcher.fetchDefinition(reference({ path })),
        'offering_invalid',
      );
      expect(error.rules).toContain('source_path');
    }
    expect(fake.calls).toHaveLength(0);
  });
});

describe('bounded fetch', () => {
  it('fetches the raw URL built from the configured source and caches by repo+commit+path', async () => {
    const fake = new FakeTransport();
    const fetcher = createOfferingFetcher(config(), { transport: fake.transport });

    const first = await fetcher.fetchDefinition(reference());
    expect(first.text).toBe(FIXTURE);
    expect(first.repository).toBe(SOURCE);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.url).toBe(
      `https://raw.githubusercontent.com/example-org/record-store/${REVISION}/${PATH}`,
    );
    expect(fake.calls[0]?.options.method).toBe('GET');
    expect(fake.calls[0]?.options.headers.authorization).toBeUndefined();

    const second = await fetcher.fetchDefinition(reference());
    expect(second.text).toBe(FIXTURE);
    expect(fake.calls).toHaveLength(1);

    fetcher.clearCache();
    await fetcher.fetchDefinition(reference());
    expect(fake.calls).toHaveLength(2);
  });

  it('maps a 404 to offering_not_found', async () => {
    const fake = new FakeTransport();
    fake.plan = () => ({ status: 404 });
    const fetcher = createOfferingFetcher(config(), { transport: fake.transport });
    await rejectsWith(fetcher.fetchDefinition(reference()), 'offering_not_found');
  });

  it('never follows a redirect', async () => {
    const fake = new FakeTransport();
    fake.plan = () => ({ status: 302, headers: { location: 'https://evil.example/x' } });
    const fetcher = createOfferingFetcher(config(), { transport: fake.transport });
    const error = await rejectsWith(
      fetcher.fetchDefinition(reference()),
      'offering_source_unavailable',
    );
    expect(error.retryable).toBe(true);
    expect(fake.calls).toHaveLength(1);
  });

  it('cuts an oversized streamed response', async () => {
    const fake = new FakeTransport();
    fake.plan = () => ({ status: 200, chunks: [Buffer.alloc(2048, 0x61)] });
    const fetcher = createOfferingFetcher(config({ maxDocumentBytes: 1024 }), {
      transport: fake.transport,
    });
    const error = await rejectsWith(fetcher.fetchDefinition(reference()), 'offering_invalid');
    expect(error.rules).toContain('document_too_large');
  });

  it('refuses a declared content-length over the cap without reading the body', async () => {
    const fake = new FakeTransport();
    fake.plan = () => ({ status: 200, headers: { 'content-length': '4096' } });
    const fetcher = createOfferingFetcher(config({ maxDocumentBytes: 1024 }), {
      transport: fake.transport,
    });
    const error = await rejectsWith(fetcher.fetchDefinition(reference()), 'offering_invalid');
    expect(error.rules).toContain('document_too_large');
  });

  it('reports a timeout as retryable', async () => {
    const fake = new FakeTransport();
    fake.plan = () => ({ status: 200, timeout: true });
    const fetcher = createOfferingFetcher(config({ fetchTimeoutMs: 25 }), {
      transport: fake.transport,
    });
    const error = await rejectsWith(
      fetcher.fetchDefinition(reference()),
      'offering_source_unavailable',
    );
    expect(error.retryable).toBe(true);
    expect(error.message).toContain('timed out');
  });

  it('enforces a wall-clock deadline even when the socket stays open', async () => {
    vi.useFakeTimers();
    try {
      const fake = new FakeTransport();
      fake.plan = () => ({ status: 200, hold: true });
      const fetcher = createOfferingFetcher(config({ fetchTimeoutMs: 10_000 }), {
        transport: fake.transport,
      });
      const pending = rejectsWith(
        fetcher.fetchDefinition(reference()),
        'offering_source_unavailable',
      );
      await vi.advanceTimersByTimeAsync(10_000);
      const error = await pending;
      expect(error.retryable).toBe(true);
      expect(error.message).toContain('deadline exceeded');
      expect(fake.calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps concurrent fetches', async () => {
    const fake = new FakeTransport();
    fake.plan = () => ({ status: 200, hold: true });
    const fetcher = createOfferingFetcher(config(), {
      transport: fake.transport,
      maxConcurrentFetches: 1,
    });
    const first = fetcher.fetchDefinition(reference());
    const second = fetcher.fetchDefinition(reference({ path: 'examples/other.yaml' }));
    try {
      const error = await rejectsWith(second, 'offering_source_unavailable');
      expect(error.message).toContain('concurrent');
    } finally {
      fake.completeHeld();
    }
    await expect(first).resolves.toMatchObject({ repository: SOURCE });
  });

  it('bounds the cache by total bytes as well as entries', async () => {
    const fake = new FakeTransport();
    fake.plan = () => ({ status: 200, chunks: [Buffer.from('a'.repeat(600))] });
    const fetcher = createOfferingFetcher(
      config({ maxDocumentBytes: 1024, cacheEntries: 10, cacheMaxBytes: 1000 }),
      { transport: fake.transport },
    );
    await fetcher.fetchDefinition(reference({ path: 'examples/a.yaml' }));
    await fetcher.fetchDefinition(reference({ path: 'examples/b.yaml' }));
    // 600 + 600 > 1000: the first entry was evicted, so it is fetched again.
    await fetcher.fetchDefinition(reference({ path: 'examples/a.yaml' }));
    expect(fake.calls).toHaveLength(3);
  });

  it('does not cache a document larger than the byte budget', async () => {
    const fake = new FakeTransport();
    fake.plan = () => ({ status: 200, chunks: [Buffer.from('b'.repeat(1200))] });
    const fetcher = createOfferingFetcher(
      config({ maxDocumentBytes: 2048, cacheEntries: 10, cacheMaxBytes: 1000 }),
      { transport: fake.transport },
    );
    await fetcher.fetchDefinition(reference());
    await fetcher.fetchDefinition(reference());
    expect(fake.calls).toHaveLength(2);
  });

  it('reports a transport error as retryable and never includes upstream text', async () => {
    const fake = new FakeTransport();
    fake.plan = () => ({ requestError: new Error(UPSTREAM_SENTINEL) });
    const fetcher = createOfferingFetcher(config(), { transport: fake.transport });
    const error = await rejectsWith(
      fetcher.fetchDefinition(reference()),
      'offering_source_unavailable',
    );
    expect(error.retryable).toBe(true);
    expect(error.message).not.toContain(UPSTREAM_SENTINEL);
  });

  it('reports an error status without reading the upstream body', async () => {
    const fake = new FakeTransport();
    fake.plan = () => ({ status: 500, chunks: [Buffer.from(UPSTREAM_SENTINEL)] });
    const fetcher = createOfferingFetcher(config(), { transport: fake.transport });
    const error = await rejectsWith(
      fetcher.fetchDefinition(reference()),
      'offering_source_unavailable',
    );
    expect(error.message).not.toContain(UPSTREAM_SENTINEL);
  });

  it('refuses an unreadable credential file without fetching', async () => {
    const fake = new FakeTransport();
    const fetcher = createOfferingFetcher(
      config({ sources: [{ repository: SOURCE, tokenPath: TOKEN_PATH }] }),
      {
        transport: fake.transport,
        readFile: () => {
          throw new Error(`no such file: ${TOKEN_PATH}`);
        },
      },
    );
    const error = await rejectsWith(
      fetcher.fetchDefinition(reference()),
      'offering_source_unavailable',
    );
    expect(error.retryable).toBe(true);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('private source token', () => {
  it('sends the token and scrubs it from a log line written while the request is in flight', async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString('utf8'));
        callback();
      },
    });
    const app = Fastify({ logger: buildLoggerOptions('info', stream) });
    await app.ready();

    const fake = new FakeTransport();
    fake.plan = (call) => {
      // Simulates an accidental log call that carries the Authorization value
      // outside pino's built-in header redaction, so only the credential
      // scrubber can censor it.
      app.log.info({ tokenHeader: call.options.headers.authorization }, 'fake transport header');
      app.log.info(`saw ${call.options.headers.authorization}`);
      return { status: 200, chunks: [Buffer.from(FIXTURE)] };
    };
    const fetcher = createOfferingFetcher(
      config({ sources: [{ repository: SOURCE, tokenPath: TOKEN_PATH }] }),
      { transport: fake.transport, readFile: () => `${TOKEN}\n` },
    );

    const result = await fetcher.fetchDefinition(reference());
    expect(fake.calls[0]?.options.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(result.text).toBe(FIXTURE);

    // While the fetch was in flight the scrubber owned the value.
    const inFlight = chunks.join('');
    expect(inFlight).toContain('[redacted-credential]');
    expect(inFlight).not.toContain(TOKEN);
    expect(inFlight).not.toContain(TOKEN.slice(0, 12));

    // The registry release happens when the fetch settles: the same value
    // logs unchanged afterwards (the scrubber, not pino redaction, was the
    // censor above — pino's own header paths would have written `[redacted]`).
    app.log.info(`after release ${TOKEN}`);
    await app.close();
    expect(chunks.join('')).toContain(`after release ${TOKEN}`);
  });
});
