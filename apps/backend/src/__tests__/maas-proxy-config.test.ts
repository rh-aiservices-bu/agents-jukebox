// #230 (M19-b) — the proxy's env loader: every fail-loud message names the
// KEY, never the value (invariant 3), and the bounds are the documented
// ones (values.yaml `maasProxy.*`).

import { describe, expect, it } from 'vitest';

import { loadMaasProxyConfig } from '../maas-proxy/config.js';

const UPSTREAM = 'https://maas.example.invalid/v1';

describe('loadMaasProxyConfig', () => {
  it('defaults port, body limit and header timeout', () => {
    expect(loadMaasProxyConfig({ UPSTREAM_BASE_URL: UPSTREAM })).toStrictEqual({
      upstreamBaseUrl: UPSTREAM,
      port: 8080,
      bodyLimitBytes: 16_777_216,
      upstreamHeaderTimeoutMs: 120_000,
    });
  });

  it('reads every override', () => {
    expect(
      loadMaasProxyConfig({
        UPSTREAM_BASE_URL: UPSTREAM,
        PORT: '9090',
        MAAS_PROXY_MAX_BODY_BYTES: '2048',
        MAAS_PROXY_UPSTREAM_TIMEOUT_MS: '5000',
      }),
    ).toStrictEqual({
      upstreamBaseUrl: UPSTREAM,
      port: 9090,
      bodyLimitBytes: 2048,
      upstreamHeaderTimeoutMs: 5000,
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
    try {
      loadMaasProxyConfig({ UPSTREAM_BASE_URL: upstream });
      expect.unreachable('expected a throw');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('UPSTREAM_BASE_URL');
      expect(message).not.toContain(upstream);
    }
  });

  it('accepts an upstream with a path prefix', () => {
    expect(
      loadMaasProxyConfig({ UPSTREAM_BASE_URL: 'https://proxy.example.invalid/maas/v1' })
        .upstreamBaseUrl,
    ).toBe('https://proxy.example.invalid/maas/v1');
  });

  it.each([['0'], ['65536'], ['abc'], ['-1'], ['1.5']])('rejects PORT=%s', (port) => {
    expect(() => loadMaasProxyConfig({ UPSTREAM_BASE_URL: UPSTREAM, PORT: port })).toThrow(
      `PORT value ${port} is not a valid port number`,
    );
  });

  it.each([['0'], ['1023'], ['67108865'], ['1.5'], ['x']])(
    'rejects MAAS_PROXY_MAX_BODY_BYTES=%s naming the key',
    (value) => {
      expect(() =>
        loadMaasProxyConfig({ UPSTREAM_BASE_URL: UPSTREAM, MAAS_PROXY_MAX_BODY_BYTES: value }),
      ).toThrow(
        `MAAS_PROXY_MAX_BODY_BYTES value ${value} is not an integer between 1024 and 67108864`,
      );
    },
  );

  it.each([['999'], ['600001'], ['x']])(
    'rejects MAAS_PROXY_UPSTREAM_TIMEOUT_MS=%s naming the key',
    (value) => {
      expect(() =>
        loadMaasProxyConfig({ UPSTREAM_BASE_URL: UPSTREAM, MAAS_PROXY_UPSTREAM_TIMEOUT_MS: value }),
      ).toThrow(
        `MAAS_PROXY_UPSTREAM_TIMEOUT_MS value ${value} is not an integer between 1000 and 600000`,
      );
    },
  );

  it('treats an empty body-limit/timeout value as the default', () => {
    expect(
      loadMaasProxyConfig({
        UPSTREAM_BASE_URL: UPSTREAM,
        MAAS_PROXY_MAX_BODY_BYTES: '',
        MAAS_PROXY_UPSTREAM_TIMEOUT_MS: '',
      }),
    ).toStrictEqual(loadMaasProxyConfig({ UPSTREAM_BASE_URL: UPSTREAM }));
  });
});
