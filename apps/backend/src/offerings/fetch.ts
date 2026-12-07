// Bounded offering fetch (#365, M25 25.2).
//
// One outbound HTTPS GET per (repository, commit, path), to the fixed raw
// host derived from the approved source — never to a caller-supplied URL. No
// redirect is followed, an inactivity timeout AND a wall-clock deadline bound
// the request (a slow-drip response cannot hold a socket), the response is
// capped, concurrent fetches are capped, and a private source's token is read
// from its mounted-Secret PATH, registered with the credential scrubber for
// the request's lifetime and never logged. Upstream status text and response
// bodies never enter an error or a log line.
//
// The transport and file reader are injectable seams (the `kube/request.ts`
// pattern): the tests replace node:https and the mount without sockets.

import { request } from 'node:https';

import type { OfferingReference } from '@agents-jukebox/shared';

import { registerSecret } from '../credentials/scrub.js';
import { readSecretFileAt } from '../db/connection.js';
import {
  assertOfferingReference,
  rawContentUrl,
  resolveSource,
  sourceTokenPath,
} from './sources.js';
import {
  OfferingError,
  type OfferingFetcher,
  type OfferingsConfig,
  offeringInvalid,
} from './types.js';

/** The compiled ceiling on in-flight source fetches for the one process. */
export const MAX_CONCURRENT_OFFERING_FETCHES = 4;

export interface OfferingFetchResponse {
  statusCode?: number;
  headers?: Record<string, string | string[] | undefined>;
  on(event: 'data', listener: (chunk: Buffer) => void): void;
  on(event: 'end', listener: () => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  destroy(error?: Error): void;
}

export interface OfferingClientRequest {
  on(event: 'error', listener: (err: Error) => void): void;
  setTimeout(ms: number, callback: () => void): void;
  end(): void;
  destroy(error?: Error): void;
}

export type OfferingTransport = (
  url: string,
  options: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal },
  onResponse: (response: OfferingFetchResponse) => void,
) => OfferingClientRequest;

export interface OfferingFetchDeps {
  transport?: OfferingTransport;
  /** Test seam; production reads the mounted Secret with `readSecretFileAt`. */
  readFile?: (path: string) => string;
  /** Test seam; production uses `MAX_CONCURRENT_OFFERING_FETCHES`. */
  maxConcurrentFetches?: number;
}

function contentLength(headers: OfferingFetchResponse['headers']): number | undefined {
  const raw = headers?.['content-length'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) {
    return undefined;
  }
  return Number(value);
}

function unavailable(detail?: string): OfferingError {
  return new OfferingError(
    'offering_source_unavailable',
    detail === undefined
      ? 'offering source is unavailable; retry later'
      : `offering source is unavailable (${detail}); retry later`,
    { retryable: true },
  );
}

function tooLarge(): OfferingError {
  return offeringInvalid(['document_too_large'], 'offering document exceeds the size limit');
}

/** One bounded GET returning raw bytes (#368 skill blobs reuse the same
 *  transport, timeout, redirect refusal and cap as the document fetch). */
export function requestBytes(
  transport: OfferingTransport,
  url: string,
  token: string | undefined,
  timeoutMs: number,
  maxBytes: number,
): Promise<Buffer> {
  // Executor form, not `Promise.withResolvers`: the project's ES2022 lib has
  // no es2024.promise typings (the documented `kube/request.ts` precedent).
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const controller = new AbortController();
    let totalTimer: NodeJS.Timeout | undefined;
    const clearDeadline = (): void => {
      if (totalTimer !== undefined) {
        clearTimeout(totalTimer);
        totalTimer = undefined;
      }
    };
    const succeed = (bytes: Buffer): void => {
      if (settled) return;
      settled = true;
      clearDeadline();
      resolve(bytes);
    };
    const fail = (error: OfferingError): void => {
      if (settled) return;
      settled = true;
      clearDeadline();
      reject(error);
    };

    const headers: Record<string, string> = { 'user-agent': 'agents-jukebox-console' };
    if (token !== undefined) {
      headers.authorization = `Bearer ${token}`;
    }

    let clientRequest: OfferingClientRequest;
    try {
      clientRequest = transport(
        url,
        { method: 'GET', headers, signal: controller.signal },
        (response) => {
          const status = response.statusCode ?? 0;
          if (status === 404) {
            response.destroy();
            fail(
              new OfferingError(
                'offering_not_found',
                'offering document was not found at the pinned revision',
              ),
            );
            return;
          }
          if (status >= 300 && status < 400) {
            // A redirect could point at another host; it is never followed.
            response.destroy();
            fail(unavailable('redirect not followed'));
            return;
          }
          if (status !== 200) {
            response.destroy();
            fail(unavailable());
            return;
          }
          const declared = contentLength(response.headers);
          if (declared !== undefined && declared > maxBytes) {
            response.destroy();
            fail(tooLarge());
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          response.on('data', (chunk) => {
            if (settled) return;
            total += chunk.length;
            if (total > maxBytes) {
              response.destroy();
              fail(tooLarge());
              return;
            }
            chunks.push(chunk);
          });
          response.on('end', () => {
            succeed(Buffer.concat(chunks, total));
          });
          response.on('error', () => fail(unavailable()));
        },
      );
    } catch {
      fail(unavailable());
      return;
    }

    clientRequest.on('error', () => fail(unavailable()));
    clientRequest.setTimeout(timeoutMs, () => {
      clientRequest.destroy();
      fail(unavailable('timed out'));
    });
    // A true wall-clock deadline: the inactivity timer above resets on every
    // chunk, so a slow-drip response could otherwise hold the socket.
    totalTimer = setTimeout(() => {
      controller.abort();
      clientRequest.destroy();
      fail(unavailable('deadline exceeded'));
    }, timeoutMs);
    clientRequest.end();
    if (settled) {
      clearDeadline();
    }
  });
}

/**
 * One fetcher per process (or per test). The cache is keyed by repository,
 * commit and path: a pinned commit is immutable, so entries never expire;
 * the map is bounded by `cacheEntries` and evicts the least recently used.
 */
export function createOfferingFetcher(
  config: OfferingsConfig,
  deps: OfferingFetchDeps = {},
): OfferingFetcher {
  const transport: OfferingTransport = deps.transport ?? request;
  const readFile =
    deps.readFile ?? ((path: string) => readSecretFileAt(path, 'OFFERING_SOURCE_TOKEN'));
  const maxConcurrent = deps.maxConcurrentFetches ?? MAX_CONCURRENT_OFFERING_FETCHES;
  const cache = new Map<string, { text: string; bytes: number }>();
  let cacheBytes = 0;
  let inFlight = 0;

  const readToken = (path: string): string => {
    let token: string;
    try {
      token = readFile(path).trim();
    } catch {
      throw unavailable('credential file is not readable');
    }
    if (token.length === 0) {
      throw unavailable('credential file is empty');
    }
    return token;
  };

  const evictColdest = (): void => {
    while (cache.size > config.cacheEntries || cacheBytes > config.cacheMaxBytes) {
      const oldest = cache.keys().next();
      if (oldest.done === true) {
        break;
      }
      const evicted = cache.get(oldest.value);
      cache.delete(oldest.value);
      if (evicted !== undefined) {
        cacheBytes -= evicted.bytes;
      }
    }
  };

  return {
    async fetchDefinition(reference: OfferingReference) {
      assertOfferingReference(reference);
      const source = resolveSource(config, reference.repository);
      const key = `${source.repository}\n${reference.revision}\n${reference.path}`;
      const cached = cache.get(key);
      if (cached !== undefined) {
        // Refresh insertion order so the bound evicts the coldest entry.
        cache.delete(key);
        cache.set(key, cached);
        return { text: cached.text, repository: source.repository };
      }

      if (inFlight >= maxConcurrent) {
        throw new OfferingError(
          'offering_source_unavailable',
          'too many concurrent offering fetches; retry later',
          { retryable: true },
        );
      }
      inFlight += 1;
      let text: string;
      try {
        const tokenPath = sourceTokenPath(config, source);
        const token = tokenPath === undefined ? undefined : readToken(tokenPath);
        const release = token === undefined ? undefined : registerSecret(token);
        try {
          text = await requestBytes(
            transport,
            rawContentUrl(source, reference.revision, reference.path),
            token,
            config.fetchTimeoutMs,
            config.maxDocumentBytes,
          ).then((bytes) => bytes.toString('utf8'));
        } finally {
          release?.();
        }
      } finally {
        inFlight -= 1;
      }

      const bytes = Buffer.byteLength(text, 'utf8');
      if (bytes <= config.cacheMaxBytes) {
        const previous = cache.get(key);
        if (previous !== undefined) {
          cacheBytes -= previous.bytes;
        }
        cache.set(key, { text, bytes });
        cacheBytes += bytes;
        evictColdest();
      }
      return { text, repository: source.repository };
    },

    clearCache(): void {
      cache.clear();
      cacheBytes = 0;
    },
  };
}
