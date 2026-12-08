// #230 (M19-b) — the proxy's env loader: every fail-loud message names the
// KEY (and its accepted window), never the value (invariant 3 — a value can
// be a credential pasted into the wrong key), and the bounds are the
// documented ones (values.yaml `maasProxy.*`). #388 adds the usage-ingest
// pair: both set or both unset, a URL check and a mounted-secret file read.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { loadMaasProxyConfig } from '../maas-proxy/config.js';

const UPSTREAM = 'https://maas.example.invalid/v1';

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.map((root) => rm(root, { recursive: true, force: true })));
  tempRoots.length = 0;
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'maas-usage-'));
  tempRoots.push(dir);
  return dir;
}

async function secretFile(content: string): Promise<string> {
  const path = join(await makeTempDir(), 'ingest-secret');
  await writeFile(path, content);
  return path;
}

function loudMessage(env: Record<string, string | undefined>): string {
  try {
    loadMaasProxyConfig(env);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('expected loadMaasProxyConfig to throw');
}

describe('loadMaasProxyConfig', () => {
  it('defaults port, body limit, header timeout, max inflight and request timeout', () => {
    expect(loadMaasProxyConfig({ UPSTREAM_BASE_URL: UPSTREAM })).toStrictEqual({
      upstreamBaseUrl: UPSTREAM,
      port: 8080,
      bodyLimitBytes: 16_777_216,
      upstreamHeaderTimeoutMs: 120_000,
      maxInflight: 32,
      requestTimeoutMs: 120_000,
    });
  });

  it('reads every override', () => {
    expect(
      loadMaasProxyConfig({
        UPSTREAM_BASE_URL: UPSTREAM,
        PORT: '9090',
        MAAS_PROXY_MAX_BODY_BYTES: '2048',
        MAAS_PROXY_UPSTREAM_TIMEOUT_MS: '5000',
        MAAS_PROXY_MAX_INFLIGHT: '8',
        MAAS_PROXY_REQUEST_TIMEOUT_MS: '60000',
      }),
    ).toStrictEqual({
      upstreamBaseUrl: UPSTREAM,
      port: 9090,
      bodyLimitBytes: 2048,
      upstreamHeaderTimeoutMs: 5000,
      maxInflight: 8,
      requestTimeoutMs: 60_000,
    });
  });

  it.each([
    ['absent', {}],
    ['empty', { UPSTREAM_BASE_URL: '' }],
  ])('throws when UPSTREAM_BASE_URL is %s', (_label, env) => {
    expect(() => loadMaasProxyConfig(env)).toThrow(/UPSTREAM_BASE_URL is required/);
  });

  it.each([
    ['http scheme', 'http://maas.example.invalid/v1'],
    ['no /v1', 'https://maas.example.invalid'],
    ['trailing slash', 'https://maas.example.invalid/v1/'],
    ['query string', 'https://maas.example.invalid/v1?x=1'],
    ['embedded quote', 'https://maas.example.invalid/v1"'],
  ])('throws on an invalid upstream (%s), naming the key only', (_label, upstream) => {
    const message = loudMessage({ UPSTREAM_BASE_URL: upstream });
    expect(message).toContain('UPSTREAM_BASE_URL');
    expect(message).not.toContain(upstream);
  });

  it('accepts an upstream with a path prefix', () => {
    expect(
      loadMaasProxyConfig({ UPSTREAM_BASE_URL: 'https://proxy.example.invalid/maas/v1' })
        .upstreamBaseUrl,
    ).toBe('https://proxy.example.invalid/maas/v1');
  });

  it.each([['0'], ['65536'], ['abc'], ['-1'], ['1.5']])('rejects PORT=%s', (port) => {
    const message = loudMessage({ UPSTREAM_BASE_URL: UPSTREAM, PORT: port });
    expect(message).toBe('PORT is not a valid port number');
    expect(message).not.toContain(port);
  });

  // The exact string is asserted so a re-added `${raw}` fails here; the
  // sentinel proves a credential-shaped value never reaches the message
  // (`0` is skipped for the substring check: it is a digit of the upper
  // bound 67108864).
  it.each([['0'], ['1023'], ['67108865'], ['1.5'], ['x']])(
    'rejects MAAS_PROXY_MAX_BODY_BYTES=%s naming the key and window only',
    (value) => {
      const message = loudMessage({
        UPSTREAM_BASE_URL: UPSTREAM,
        MAAS_PROXY_MAX_BODY_BYTES: value,
      });
      expect(message).toBe('MAAS_PROXY_MAX_BODY_BYTES is not an integer between 1024 and 67108864');
      if (value !== '0') {
        expect(message).not.toContain(value);
      }
    },
  );

  it.each([['999'], ['600001'], ['x']])(
    'rejects MAAS_PROXY_UPSTREAM_TIMEOUT_MS=%s naming the key and window only',
    (value) => {
      const message = loudMessage({
        UPSTREAM_BASE_URL: UPSTREAM,
        MAAS_PROXY_UPSTREAM_TIMEOUT_MS: value,
      });
      expect(message).toBe(
        'MAAS_PROXY_UPSTREAM_TIMEOUT_MS is not an integer between 1000 and 600000',
      );
      expect(message).not.toContain(value);
    },
  );

  it.each([['0'], ['257'], ['x']])(
    'rejects MAAS_PROXY_MAX_INFLIGHT=%s naming the key and window only',
    (value) => {
      const message = loudMessage({ UPSTREAM_BASE_URL: UPSTREAM, MAAS_PROXY_MAX_INFLIGHT: value });
      expect(message).toBe('MAAS_PROXY_MAX_INFLIGHT is not an integer between 1 and 256');
      expect(message).not.toContain(value);
    },
  );

  // Review round 2 (availability): the whole-request receive deadline.
  it.each([['0'], ['999'], ['600001'], ['x']])(
    'rejects MAAS_PROXY_REQUEST_TIMEOUT_MS=%s naming the key and window only',
    (value) => {
      const message = loudMessage({
        UPSTREAM_BASE_URL: UPSTREAM,
        MAAS_PROXY_REQUEST_TIMEOUT_MS: value,
      });
      expect(message).toBe(
        'MAAS_PROXY_REQUEST_TIMEOUT_MS is not an integer between 1000 and 600000',
      );
      if (value !== '0') {
        expect(message).not.toContain(value);
      }
    },
  );

  it.each([
    ['PORT', 'PORT is not a valid port number'],
    [
      'MAAS_PROXY_MAX_BODY_BYTES',
      'MAAS_PROXY_MAX_BODY_BYTES is not an integer between 1024 and 67108864',
    ],
    [
      'MAAS_PROXY_UPSTREAM_TIMEOUT_MS',
      'MAAS_PROXY_UPSTREAM_TIMEOUT_MS is not an integer between 1000 and 600000',
    ],
    ['MAAS_PROXY_MAX_INFLIGHT', 'MAAS_PROXY_MAX_INFLIGHT is not an integer between 1 and 256'],
    [
      'MAAS_PROXY_REQUEST_TIMEOUT_MS',
      'MAAS_PROXY_REQUEST_TIMEOUT_MS is not an integer between 1000 and 600000',
    ],
  ])('never echoes a credential-shaped %s value', (key, expected) => {
    const secret = 'sk-live-MARKER-VALUE';
    const message = loudMessage({ UPSTREAM_BASE_URL: UPSTREAM, [key]: secret });
    expect(message).toBe(expected);
    expect(message).not.toContain(secret);
  });

  it('accepts the window edges', () => {
    const edge = loadMaasProxyConfig({
      UPSTREAM_BASE_URL: UPSTREAM,
      MAAS_PROXY_MAX_BODY_BYTES: '1024',
      MAAS_PROXY_UPSTREAM_TIMEOUT_MS: '600000',
      MAAS_PROXY_MAX_INFLIGHT: '256',
      MAAS_PROXY_REQUEST_TIMEOUT_MS: '600000',
    });
    expect(edge.bodyLimitBytes).toBe(1024);
    expect(edge.upstreamHeaderTimeoutMs).toBe(600_000);
    expect(edge.maxInflight).toBe(256);
    expect(edge.requestTimeoutMs).toBe(600_000);
    const low = loadMaasProxyConfig({
      UPSTREAM_BASE_URL: UPSTREAM,
      MAAS_PROXY_MAX_BODY_BYTES: '67108864',
      MAAS_PROXY_UPSTREAM_TIMEOUT_MS: '1000',
      MAAS_PROXY_MAX_INFLIGHT: '1',
      MAAS_PROXY_REQUEST_TIMEOUT_MS: '1000',
    });
    expect(low.maxInflight).toBe(1);
    expect(low.requestTimeoutMs).toBe(1000);
  });

  it('treats an empty body-limit/timeout/inflight/request-timeout value as the default', () => {
    expect(
      loadMaasProxyConfig({
        UPSTREAM_BASE_URL: UPSTREAM,
        MAAS_PROXY_MAX_BODY_BYTES: '',
        MAAS_PROXY_UPSTREAM_TIMEOUT_MS: '',
        MAAS_PROXY_MAX_INFLIGHT: '',
        MAAS_PROXY_REQUEST_TIMEOUT_MS: '',
      }),
    ).toStrictEqual(loadMaasProxyConfig({ UPSTREAM_BASE_URL: UPSTREAM }));
  });

  it('#388 reads the usage pair, the secret file content and the compiled interval', async () => {
    const path = await secretFile('  usage-secret-value\n');
    const base = {
      UPSTREAM_BASE_URL: UPSTREAM,
      USAGE_INGEST_URL: 'http://console.test/internal/usage/maas',
      USAGE_INGEST_SECRET_PATH: path,
    };
    expect(loadMaasProxyConfig(base).usageIngest).toEqual({
      url: 'http://console.test/internal/usage/maas',
      secret: 'usage-secret-value',
      flushIntervalMs: 15_000,
    });
    expect(
      loadMaasProxyConfig({ ...base, USAGE_FLUSH_INTERVAL_MS: '1000' }).usageIngest
        ?.flushIntervalMs,
    ).toBe(1000);
  });

  it('#388 fails loud on a lone usage setting, a bad URL or interval, naming keys only', async () => {
    expect(
      loudMessage({ UPSTREAM_BASE_URL: UPSTREAM, USAGE_INGEST_URL: 'http://console.test/x' }),
    ).toContain('USAGE_INGEST_URL');
    expect(
      loudMessage({
        UPSTREAM_BASE_URL: UPSTREAM,
        USAGE_INGEST_SECRET_PATH: await secretFile('usage-secret-value'),
      }),
    ).toContain('USAGE_INGEST_SECRET_PATH');

    const path = await secretFile('usage-secret-value');
    const badUrl = loudMessage({
      UPSTREAM_BASE_URL: UPSTREAM,
      USAGE_INGEST_URL: 'ftp://console.test/x',
      USAGE_INGEST_SECRET_PATH: path,
    });
    expect(badUrl).toContain('USAGE_INGEST_URL');
    expect(badUrl).not.toContain('usage-secret-value');

    const badQuery = loudMessage({
      UPSTREAM_BASE_URL: UPSTREAM,
      USAGE_INGEST_URL: 'http://console.test/x?y=1',
      USAGE_INGEST_SECRET_PATH: path,
    });
    expect(badQuery).toContain('USAGE_INGEST_URL');

    expect(
      loudMessage({
        UPSTREAM_BASE_URL: UPSTREAM,
        USAGE_INGEST_URL: 'http://console.test/x',
        USAGE_INGEST_SECRET_PATH: path,
        USAGE_FLUSH_INTERVAL_MS: '999',
      }),
    ).toBe('USAGE_FLUSH_INTERVAL_MS is not an integer between 1000 and 600000');
  });

  it('#388 fails loud on an unreadable or empty secret file, never echoing its content path value', async () => {
    const dir = await makeTempDir();
    const missing = loudMessage({
      UPSTREAM_BASE_URL: UPSTREAM,
      USAGE_INGEST_URL: 'http://console.test/x',
      USAGE_INGEST_SECRET_PATH: join(dir, 'missing'),
    });
    expect(missing).toContain('USAGE_INGEST_SECRET_PATH');

    const emptyPath = await secretFile('   \n');
    const empty = loudMessage({
      UPSTREAM_BASE_URL: UPSTREAM,
      USAGE_INGEST_URL: 'http://console.test/x',
      USAGE_INGEST_SECRET_PATH: emptyPath,
    });
    expect(empty).toContain('USAGE_INGEST_SECRET_PATH');
  });
});
