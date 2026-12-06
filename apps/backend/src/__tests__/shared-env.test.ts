import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type BackendConfig,
  DEFAULT_HARNESS_CATALOG,
  DEFAULT_PROVIDERS,
  DEFAULT_STATIC_DIR,
} from '../config.js';
import { readSharedEnv, type SharedEnvRequest } from '../shared-env.js';

// The two SA credential file PATHS `readSharedEnv` forwards through the
// `SharedEnvRequest` seam (`kube/request.ts`: SA_CA_PATH / SA_TOKEN_PATH) —
// asserted as passthrough so the test still proves credential forwarding
// without touching the filesystem.
const SA_CA_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';
const SA_TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';

afterEach(() => {
  vi.restoreAllMocks();
});

function makeConfig(): BackendConfig {
  return {
    gateway: 'https://127.0.0.1:18080',
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
    workspace: 'default',
    sharedEnvConfigMap: 'shared-env',
    staticDir: DEFAULT_STATIC_DIR,
    sharedEnvNamespace: 'test-ns',
    harnessCatalog: { ...DEFAULT_HARNESS_CATALOG },
    providers: { ...DEFAULT_PROVIDERS },
    networkGlobalAllow: ['*'],
    networkPolicyPushMaxAgents: 100,
    networkPolicyPushBudgetMs: 45_000,
    port: 3000,
    termMaxFrameBytes: 65536,
    termStdinWatermarkBytes: 4194304,
    termIdleCloseMs: 55000,
    presencePollMs: 5000,
    sessionRetentionDays: 90,
    rpcTimeoutMs: 15_000,
    rpcCreateTimeoutMs: 30_000,
    readyDbTimeoutMs: 2000,
    credentialMaxPerAgent: 20, // #184
    termMaxSocketsPerAgent: 3,
    termMaxSocketsPerUser: 8,
  };
}

function makeFakeRequest(res: { status: number; body: string }): {
  request: SharedEnvRequest;
  calls: Array<{ url: string; ca: string; token: string }>;
} {
  const calls: Array<{ url: string; ca: string; token: string }> = [];
  const request: SharedEnvRequest = async (url, ca, token) => {
    calls.push({ url, ca, token });
    return res;
  };
  return { request, calls };
}

describe('readSharedEnv', () => {
  it('resolves the ConfigMap data on 200, hitting the namespaced URL with the SA credential paths', async () => {
    const { request, calls } = makeFakeRequest({
      status: 200,
      body: JSON.stringify({ data: { TZ: 'UTC', FOO: 'bar' } }),
    });

    const env = await readSharedEnv(makeConfig(), request);

    expect(env).toEqual({ TZ: 'UTC', FOO: 'bar' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      'https://kubernetes.default.svc/api/v1/namespaces/test-ns/configmaps/shared-env',
    );
    // Passthrough — the seam receives the SA file PATHS (production reads
    // them in defaultRequest; the test fake touches no filesystem).
    expect(calls[0]?.ca).toBe(SA_CA_PATH);
    expect(calls[0]?.token).toBe(SA_TOKEN_PATH);
  });

  it('resolves an empty env on 404 and warns (absent ConfigMap seeds bare)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { request } = makeFakeRequest({ status: 404, body: 'not found' });

    const env = await readSharedEnv(makeConfig(), request);

    expect(env).toEqual({});
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('shared-env');
    warn.mockRestore();
  });

  // #302 — the credential-path composition cannot tell "no inference
  // wiring" from "the chart's ConfigMap is missing", and guessing wrong
  // composes the wrong provider path; the boot read and the ops repair ask
  // for the strict arm.
  it('rejects on 404 when requireConfigMap is set (naming the ConfigMap, no value)', async () => {
    const { request } = makeFakeRequest({ status: 404, body: 'not found' });

    await expect(readSharedEnv(makeConfig(), request, { requireConfigMap: true })).rejects.toThrow(
      /SHARED_ENV_CONFIGMAP shared-env not found in namespace test-ns/,
    );
  });

  it('resolves an empty env on 200 with empty data (no warn)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { request } = makeFakeRequest({ status: 200, body: JSON.stringify({ data: {} }) });

    const env = await readSharedEnv(makeConfig(), request);

    expect(env).toEqual({});
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('rejects on 403 (a miswired Role must not seed bare templates)', async () => {
    const { request } = makeFakeRequest({ status: 403, body: 'forbidden' });

    await expect(readSharedEnv(makeConfig(), request)).rejects.toThrow(/403/);
  });

  it('includes a credential-looking key but warns for it (not for clean keys)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { request } = makeFakeRequest({
      status: 200,
      body: JSON.stringify({ data: { MY_TOKEN: 'placeholder', TZ: 'UTC' } }),
    });

    const env = await readSharedEnv(makeConfig(), request);

    expect(env).toEqual({ MY_TOKEN: 'placeholder', TZ: 'UTC' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('MY_TOKEN');
    warn.mockRestore();
  });

  it('rejects on 500 (fail-loud for any other non-200)', async () => {
    const { request } = makeFakeRequest({ status: 500, body: 'internal error' });

    await expect(readSharedEnv(makeConfig(), request)).rejects.toThrow(/500/);
  });

  it('rejects with the fail-loud shape on a 200 with a non-JSON body', async () => {
    const { request } = makeFakeRequest({ status: 200, body: '<html>proxy error</html>' });

    await expect(readSharedEnv(makeConfig(), request)).rejects.toThrow(
      /SHARED_ENV_CONFIGMAP shared-env read failed: unparseable body/,
    );
  });

  it('skips reserved Object.prototype keys and non-string values (clean keys survive)', async () => {
    const { request } = makeFakeRequest({
      status: 200,
      body: '{"data":{"__proto__":"evil","TZ":"UTC","PORT":8080}}',
    });

    const env = await readSharedEnv(makeConfig(), request);

    expect(env).toEqual({ TZ: 'UTC' });
  });
});
