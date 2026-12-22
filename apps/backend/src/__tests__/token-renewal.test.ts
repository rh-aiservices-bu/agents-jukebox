// #389 — the mint/deliver/renew loop: create-once/update-in-place, the
// due rule, failure retention, per-connection isolation, independent
// per-connection scheduling (a slow delivery never ages another), the
// boot-fixed revoke boundary, the scrubber registration, one in-flight
// renewal per connection and the start/stop lifecycle. A fake GitHub API, a
// fake gateway and an injected clock; no network, no DB, no cluster.

import { SdkError } from '@ai-openshell/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resetSecretsForTests, scrubSecrets } from '../credentials/scrub.js';
import type { ProviderInit, ProviderUpdate } from '../gateway/client.js';
import type { GitHubAppConnection } from '../token-service/config.js';
import {
  type GitHubAppClient,
  GitHubAppError,
  type GitHubAppToken,
  type GitHubAppTokenRequest,
} from '../token-service/github-app.js';
import {
  createTokenRenewer,
  type RenewalReport,
  type TokenRenewerDeps,
  type TokenServiceGateway,
  type TokenServiceLog,
} from '../token-service/renewal.js';

const T = 1_700_000_000_000;
const HOUR = 3_600_000;
const PEM = 'pem-sentinel-content-2f7c';

beforeEach(() => {
  resetSecretsForTests();
});

function connection(overrides: Partial<GitHubAppConnection> = {}): GitHubAppConnection {
  return {
    name: 'pilot',
    appId: '123',
    installationId: '456',
    provider: 'github-app-pilot',
    keyFile: 'pilot.pem',
    credentialKeys: ['GIT_TOKEN'],
    renew: true,
    ...overrides,
  };
}

type Handler = (
  request: GitHubAppTokenRequest,
  index: number,
) => GitHubAppToken | Promise<GitHubAppToken>;

interface FakeGithub {
  client: GitHubAppClient;
  calls: GitHubAppTokenRequest[];
  minted: GitHubAppToken[];
  setHandler(next: Handler): void;
}

function fakeGithub(handler: Handler): FakeGithub {
  const calls: GitHubAppTokenRequest[] = [];
  const minted: GitHubAppToken[] = [];
  let current = handler;
  const client: GitHubAppClient = {
    async createInstallationToken(request) {
      calls.push(request);
      const token = await current(request, calls.length);
      minted.push(token);
      return token;
    },
  };
  return {
    client,
    calls,
    minted,
    setHandler(next) {
      current = next;
    },
  };
}

interface FakeGateway {
  gateway: TokenServiceGateway;
  getCalls: string[];
  createCalls: ProviderInit[];
  updateCalls: ProviderUpdate[];
  state: {
    exists: boolean;
    type: string;
    getError?: unknown;
    createError?: unknown;
    updateError?: unknown;
  };
}

function fakeGateway(options: { exists?: boolean; type?: string } = {}): FakeGateway {
  const state: FakeGateway['state'] = {
    exists: options.exists ?? false,
    type: options.type ?? 'github-https',
  };
  const getCalls: string[] = [];
  const createCalls: ProviderInit[] = [];
  const updateCalls: ProviderUpdate[] = [];
  const gateway: TokenServiceGateway = {
    async getProvider(name) {
      getCalls.push(name);
      if (state.getError !== undefined) {
        throw state.getError;
      }
      if (!state.exists) {
        throw new SdkError('not_found', 'provider not found');
      }
      return { name, type: state.type };
    },
    async createProvider(init) {
      createCalls.push(init);
      if (state.createError !== undefined) {
        throw state.createError;
      }
      state.exists = true;
    },
    async updateProvider(update) {
      updateCalls.push(update);
      if (state.updateError !== undefined) {
        throw state.updateError;
      }
      return { mutationId: `mutation-${updateCalls.length}`, targets: 0 };
    },
  };
  return { gateway, getCalls, createCalls, updateCalls, state };
}

interface CapturedLog {
  log: TokenServiceLog;
  info: Array<{ obj: Record<string, unknown>; msg: string }>;
  warn: Array<{ obj: Record<string, unknown>; msg: string }>;
}

function captureLog(): CapturedLog {
  const info: CapturedLog['info'] = [];
  const warn: CapturedLog['warn'] = [];
  return {
    info,
    warn,
    log: {
      info(obj, msg) {
        info.push({ obj, msg });
      },
      warn(obj, msg) {
        warn.push({ obj, msg });
      },
    },
  };
}

interface SetupOptions {
  connections?: GitHubAppConnection[];
  handler?: Handler;
  gateway?: TokenServiceGateway;
  gatewayOptions?: { exists?: boolean; type?: string };
  renewBeforeMs?: number;
  pollMs?: number;
  stopWaitMs?: number;
  now?: () => number;
}

interface Context {
  deps: TokenRenewerDeps;
  github: FakeGithub;
  gateway: FakeGateway;
  log: CapturedLog;
  setNow(ms: number): void;
}

function setup(options: SetupOptions = {}): Context {
  let current = T;
  const clock = options.now ?? (() => current);
  const github = fakeGithub(
    options.handler ??
      ((_request, index) => ({
        token: `ghs-token-${index}`,
        expiresAt: clock() + HOUR,
      })),
  );
  const gateway = fakeGateway(options.gatewayOptions);
  const log = captureLog();
  const deps: TokenRenewerDeps = {
    connections: options.connections ?? [connection()],
    profile: 'github-https',
    privateKeys: new Map([
      ['pilot', PEM],
      ['implementers', PEM],
    ]),
    github: github.client,
    gateway: options.gateway ?? gateway.gateway,
    log: log.log,
    renewBeforeMs: options.renewBeforeMs ?? 1_200_000,
    pollMs: options.pollMs ?? 60_000,
    now: clock,
    ...(options.stopWaitMs === undefined ? {} : { stopWaitMs: options.stopWaitMs }),
  };
  return {
    deps,
    github,
    gateway,
    log,
    setNow(ms) {
      current = ms;
    },
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function successLog(log: CapturedLog): { obj: Record<string, unknown>; msg: string } {
  const entry = log.info.find(
    (candidate) => candidate.msg === 'token-service: installation token delivered',
  );
  if (entry === undefined) {
    throw new Error('expected a delivery log line');
  }
  return entry;
}

function failureLog(log: CapturedLog): { obj: Record<string, unknown>; msg: string } {
  const entry = log.warn.find(
    (candidate) => candidate.msg === 'token-service: installation token not delivered',
  );
  if (entry === undefined) {
    throw new Error('expected a delivery-failure log line');
  }
  return entry;
}

describe('createTokenRenewer', () => {
  it('creates the provider on the first delivery (not_found → createProvider)', async () => {
    const ctx = setup();
    const renewer = createTokenRenewer(ctx.deps);

    const report = await renewer.tick();

    expect(report).toStrictEqual<RenewalReport>({ delivered: 1, failed: 0, skipped: 0 });
    expect(ctx.gateway.createCalls).toStrictEqual([
      {
        name: 'github-app-pilot',
        type: 'github-https',
        credentials: { GIT_TOKEN: 'ghs-token-1' },
        credentialExpirationTimes: { GIT_TOKEN: T + HOUR },
        profileWorkspace: '',
      },
    ]);
    expect(ctx.gateway.updateCalls).toHaveLength(0);
    expect(ctx.github.calls).toStrictEqual([
      { appId: '123', installationId: '456', privateKeyPem: PEM },
    ]);
    expect(successLog(ctx.log).obj).toStrictEqual({
      connection: 'pilot',
      provider: 'github-app-pilot',
      expiresAt: new Date(T + HOUR).toISOString(),
      targets: 0,
    });
  });

  it('updates an existing provider in place with the type read from the gateway', async () => {
    const ctx = setup({ gatewayOptions: { exists: true, type: 'github-https' } });
    const renewer = createTokenRenewer(ctx.deps);

    await renewer.tick();

    expect(ctx.gateway.createCalls).toHaveLength(0);
    expect(ctx.gateway.updateCalls).toStrictEqual([
      {
        name: 'github-app-pilot',
        type: 'github-https',
        credentials: { GIT_TOKEN: 'ghs-token-1' },
        credentialExpirationTimes: { GIT_TOKEN: T + HOUR },
        profileWorkspace: '',
      },
    ]);
  });

  it('skips a connection that is not due', async () => {
    const ctx = setup();
    const renewer = createTokenRenewer(ctx.deps);
    await renewer.tick();

    ctx.setNow(T + HOUR - 1_200_000 - 1);
    const report = await renewer.tick();

    expect(report).toStrictEqual<RenewalReport>({ delivered: 0, failed: 0, skipped: 1 });
    expect(ctx.github.calls).toHaveLength(1);
    expect(ctx.gateway.getCalls).toHaveLength(1);
    expect(ctx.gateway.createCalls).toHaveLength(1);
    expect(ctx.gateway.updateCalls).toHaveLength(0);
  });

  it('renews exactly at the renew-before boundary with the new token and expiry', async () => {
    const ctx = setup();
    const renewer = createTokenRenewer(ctx.deps);
    await renewer.tick();

    const renewAt = T + HOUR - 1_200_000;
    ctx.setNow(renewAt);
    const report = await renewer.tick();

    expect(report).toStrictEqual<RenewalReport>({ delivered: 1, failed: 0, skipped: 0 });
    expect(ctx.github.calls).toHaveLength(2);
    expect(ctx.gateway.updateCalls).toStrictEqual([
      {
        name: 'github-app-pilot',
        type: 'github-https',
        credentials: { GIT_TOKEN: 'ghs-token-2' },
        credentialExpirationTimes: { GIT_TOKEN: renewAt + HOUR },
        profileWorkspace: '',
      },
    ]);
  });

  it('keeps the last token when a mint fails and retries on the next tick', async () => {
    const ctx = setup();
    const renewer = createTokenRenewer(ctx.deps);
    await renewer.tick();

    ctx.github.setHandler(() => {
      throw new GitHubAppError('github_status', 500);
    });
    ctx.setNow(T + HOUR - 1_200_000);
    const failed = await renewer.tick();
    expect(failed).toStrictEqual<RenewalReport>({ delivered: 0, failed: 1, skipped: 0 });
    expect(ctx.gateway.updateCalls).toHaveLength(0);
    expect(failureLog(ctx.log).obj).toStrictEqual({
      connection: 'pilot',
      provider: 'github-app-pilot',
      code: 'github_status',
      status: 500,
    });

    // The expiry is unchanged, so the same instant is still due and the
    // next tick retries.
    ctx.github.setHandler((_request, index) => ({
      token: `ghs-token-${index}`,
      expiresAt: T + 2 * HOUR,
    }));
    const retried = await renewer.tick();
    expect(retried).toStrictEqual<RenewalReport>({ delivered: 1, failed: 0, skipped: 0 });
    expect(ctx.gateway.updateCalls).toHaveLength(1);
    expect(ctx.gateway.updateCalls[0]?.credentials).toStrictEqual({ GIT_TOKEN: 'ghs-token-3' });
  });

  it('retries a failed provider create on the next tick', async () => {
    const ctx = setup();
    ctx.gateway.state.createError = new Error('gateway boom');
    const renewer = createTokenRenewer(ctx.deps);

    const first = await renewer.tick();
    expect(first).toStrictEqual<RenewalReport>({ delivered: 0, failed: 1, skipped: 0 });
    expect(ctx.gateway.createCalls).toHaveLength(1);

    ctx.gateway.state.createError = undefined;
    const second = await renewer.tick();
    expect(second).toStrictEqual<RenewalReport>({ delivered: 1, failed: 0, skipped: 0 });
    expect(ctx.gateway.createCalls).toHaveLength(2);
    expect(ctx.gateway.createCalls[1]?.credentials).toStrictEqual({ GIT_TOKEN: 'ghs-token-2' });
  });

  it('never writes when the provider read fails with a non-not_found code', async () => {
    const ctx = setup();
    ctx.gateway.state.getError = new SdkError('rpc', 'gateway unavailable');
    const renewer = createTokenRenewer(ctx.deps);

    const report = await renewer.tick();

    expect(report).toStrictEqual<RenewalReport>({ delivered: 0, failed: 1, skipped: 0 });
    expect(ctx.gateway.createCalls).toHaveLength(0);
    expect(ctx.gateway.updateCalls).toHaveLength(0);
    expect(failureLog(ctx.log).obj).toStrictEqual({
      connection: 'pilot',
      provider: 'github-app-pilot',
      code: 'rpc',
    });
  });

  it('isolates one connection’s mint failure from the next connection', async () => {
    const ctx = setup({
      connections: [
        connection(),
        connection({ name: 'implementers', appId: '9', provider: 'github-app-implementers' }),
      ],
      handler: (request, index) => {
        if (request.appId === '123') {
          throw new GitHubAppError('github_timeout');
        }
        return { token: `ghs-token-${index}`, expiresAt: T + HOUR };
      },
    });
    const renewer = createTokenRenewer(ctx.deps);

    const report = await renewer.tick();

    expect(report).toStrictEqual<RenewalReport>({ delivered: 1, failed: 1, skipped: 0 });
    expect(ctx.gateway.createCalls.map((call) => call.name)).toStrictEqual([
      'github-app-implementers',
    ]);
    expect(ctx.log.warn).toHaveLength(1);
    expect(ctx.log.warn[0]?.obj).toStrictEqual({
      connection: 'pilot',
      provider: 'github-app-pilot',
      code: 'github_timeout',
    });
  });

  it('stops renewing a connection removed from the boot-fixed config; GitHub’s expiry is the bound', async () => {
    const ctx = setup();
    const first = createTokenRenewer(ctx.deps);
    await first.tick();
    const mintedAt = T;
    const mintedExpiry = ctx.github.minted[0]?.expiresAt as number;
    expect(mintedExpiry - mintedAt).toBeLessThanOrEqual(HOUR);
    const githubCalls = ctx.github.calls.length;
    const gatewayCalls =
      ctx.gateway.getCalls.length + ctx.gateway.createCalls.length + ctx.gateway.updateCalls.length;

    // A rollout with the connection dropped builds no renewer state for it:
    // the provider keeps its last value until GitHub's own expires_at.
    const second = createTokenRenewer({ ...ctx.deps, connections: [] });
    const report = await second.tick();

    expect(report).toStrictEqual<RenewalReport>({ delivered: 0, failed: 0, skipped: 0 });
    expect(ctx.github.calls).toHaveLength(githubCalls);
    expect(
      ctx.gateway.getCalls.length + ctx.gateway.createCalls.length + ctx.gateway.updateCalls.length,
    ).toBe(gatewayCalls);
  });

  it('delivers one token under every configured credential key with the same expiry', async () => {
    const ctx = setup({
      connections: [connection({ credentialKeys: ['GIT_TOKEN', 'GH_TOKEN'] })],
    });
    const renewer = createTokenRenewer(ctx.deps);

    await renewer.tick();

    expect(ctx.gateway.createCalls[0]?.credentials).toStrictEqual({
      GIT_TOKEN: 'ghs-token-1',
      GH_TOKEN: 'ghs-token-1',
    });
    expect(ctx.gateway.createCalls[0]?.credentialExpirationTimes).toStrictEqual({
      GIT_TOKEN: T + HOUR,
      GH_TOKEN: T + HOUR,
    });
    expect(ctx.github.calls).toHaveLength(1);
  });

  it('never puts the token, the JWT or the PEM into a log argument', async () => {
    const ctx = setup();
    const renewer = createTokenRenewer(ctx.deps);
    await renewer.tick();

    ctx.github.setHandler(() => {
      throw new GitHubAppError('github_unreachable');
    });
    ctx.setNow(T + HOUR - 1_200_000);
    await renewer.tick();

    const everything = JSON.stringify([...ctx.log.info, ...ctx.log.warn]);
    expect(everything).not.toContain('ghs-token-1');
    expect(everything).not.toContain(PEM);
    expect(everything).not.toContain('Bearer ');
  });

  it('registers each minted token with the scrubber and releases the previous one', async () => {
    const ctx = setup();
    const renewer = createTokenRenewer(ctx.deps);
    await renewer.tick();

    const token1 = ctx.github.minted[0]?.token as string;
    expect(scrubSecrets(`x ${token1}`)).toBe('[redacted-credential]');

    ctx.setNow(T + HOUR - 1_200_000);
    await renewer.tick();
    const token2 = ctx.github.minted[1]?.token as string;
    expect(scrubSecrets(`x ${token1}`)).toBe(`x ${token1}`);
    expect(scrubSecrets(`x ${token2}`)).toBe('[redacted-credential]');
  });

  it('keeps one renewal in flight per connection: an overlapping tick skips the busy one and logs it', async () => {
    const gate = deferred<void>();
    const ctx = setup({
      gateway: {
        getProvider: async (name) => ({ name, type: 'github-https' }),
        createProvider: async () => {},
        updateProvider: async () => {
          await gate.promise;
          return { mutationId: 'mutation-1', targets: 0 };
        },
      },
    });
    const renewer = createTokenRenewer(ctx.deps);

    const first = renewer.tick();
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }
    const second = await renewer.tick();
    expect(second).toStrictEqual<RenewalReport>({ delivered: 0, failed: 0, skipped: 1 });
    expect(ctx.github.calls).toHaveLength(1);
    const skipped = ctx.log.info.filter(
      (entry) => entry.msg === 'token-service: renewal skipped (previous renewal still running)',
    );
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.obj).toStrictEqual({
      connection: 'pilot',
      provider: 'github-app-pilot',
    });

    gate.resolve(undefined);
    const firstReport = await first;
    expect(firstReport).toStrictEqual<RenewalReport>({ delivered: 1, failed: 0, skipped: 0 });
  });

  it('starts every due connection before awaiting any, so a slow delivery cannot serialize the pass', async () => {
    const pilotGate = deferred<void>();
    const implementersDelivered = deferred<void>();
    const ctx = setup({
      connections: [
        connection(),
        connection({ name: 'implementers', appId: '9', provider: 'github-app-implementers' }),
      ],
      gateway: {
        getProvider: async (name) => ({ name, type: 'github-https' }),
        createProvider: async () => {},
        updateProvider: async (update) => {
          if (update.name === 'github-app-pilot') {
            await pilotGate.promise;
          }
          return { mutationId: `mutation-${update.name}`, targets: 0 };
        },
      },
    });
    const baseLog = ctx.deps.log;
    ctx.deps.log = {
      info(obj, msg) {
        baseLog.info(obj, msg);
        if (
          msg === 'token-service: installation token delivered' &&
          obj.connection === 'implementers'
        ) {
          implementersDelivered.resolve(undefined);
        }
      },
      warn(obj, msg) {
        baseLog.warn(obj, msg);
      },
    };
    const renewer = createTokenRenewer(ctx.deps);

    const pass = renewer.tick();
    await implementersDelivered.promise;
    // The pilot delivery is still parked in `updateProvider`, yet the
    // implementers renewal already completed: the pass did not await one
    // connection before starting the next.
    expect(ctx.github.calls).toHaveLength(2);
    expect(
      ctx.log.info.some(
        (entry) =>
          entry.msg === 'token-service: installation token delivered' &&
          entry.obj.connection === 'pilot',
      ),
    ).toBe(false);

    pilotGate.resolve(undefined);
    const report = await pass;
    expect(report).toStrictEqual<RenewalReport>({ delivered: 2, failed: 0, skipped: 0 });
  });

  it('start ticks immediately and on the poll interval; stop ends the loop', async () => {
    vi.useFakeTimers();
    try {
      const ctx = setup({ renewBeforeMs: 3_540_000, now: () => Date.now() });
      const renewer = createTokenRenewer(ctx.deps);

      renewer.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.github.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ctx.github.calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ctx.github.calls).toHaveLength(3);

      await renewer.stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(ctx.github.calls).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes on the renewal point so a 60-min token keeps the full lead', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T);
      // A valid configuration (25-min lead, 10-min max wait) whose renewal
      // point (T+35 min) does NOT fall on the poll grid: a plain interval
      // would next check at T+40 min, 5 min after the point and with only
      // 20 min left.
      const ctx = setup({ renewBeforeMs: 1_500_000, pollMs: 600_000, now: () => Date.now() });
      const renewer = createTokenRenewer(ctx.deps);

      renewer.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.github.calls).toHaveLength(1);
      const firstExpiry = ctx.github.minted[0]?.expiresAt as number;
      expect(firstExpiry).toBe(T + HOUR);

      // One minute before the renewal point: not due yet.
      await vi.advanceTimersByTimeAsync(HOUR - 1_500_000 - 60_000);
      expect(ctx.github.calls).toHaveLength(1);
      expect(Date.now()).toBe(T + HOUR - 1_500_000 - 60_000);

      // The wake-up lands ON the renewal point, not on the next grid tick:
      // the token is replaced while the full lead remains, never later.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ctx.github.calls).toHaveLength(2);
      expect(Date.now()).toBe(firstExpiry - 1_500_000);
      expect(firstExpiry - Date.now()).toBeGreaterThanOrEqual(1_500_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renews two providers due 10 s apart independently so a slow delivery cannot age one past expiry', async () => {
    vi.useFakeTimers();
    try {
      // Boot 10 s before the first renewal point. The two mints carry
      // expiries 10 s apart, so with the allowed 30 s poll / 60 s lead the
      // renewal points are T and T+10 s.
      vi.setSystemTime(T - 10_000);
      const oldExpiry: Record<string, number> = {
        '123': T + 60_000,
        '9': T + 70_000,
      };
      const deliveryMs: Record<string, number> = { '123': 48_000, '9': 26_000 };
      const calls: Record<string, number> = {};
      const finishedAt: Record<string, number> = {};
      const handler: Handler = async (request) => {
        const appId = request.appId;
        const attempt = (calls[appId] ?? 0) + 1;
        calls[appId] = attempt;
        if (attempt === 1) {
          return { token: `ghs-${appId}-1`, expiresAt: oldExpiry[appId] as number };
        }
        await new Promise<void>((resolve) => setTimeout(resolve, deliveryMs[appId] as number));
        finishedAt[appId] = Date.now();
        return { token: `ghs-${appId}-${attempt}`, expiresAt: Date.now() + HOUR };
      };
      const ctx = setup({
        connections: [
          connection(),
          connection({ name: 'implementers', appId: '9', provider: 'github-app-implementers' }),
        ],
        handler,
        renewBeforeMs: 60_000,
        pollMs: 30_000,
        now: () => Date.now(),
      });
      const renewer = createTokenRenewer(ctx.deps);

      renewer.start();
      await vi.advanceTimersByTimeAsync(0);
      // Boot delivered both without either waiting for the other.
      expect(ctx.github.calls).toHaveLength(2);

      // Pilot starts at T with a 48 s delivery; implementers starts 10 s
      // later with a 26 s delivery. Serialized, implementers would start
      // only at T+48 s and finish at T+74 s — 4 s past its old expiry.
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.advanceTimersByTimeAsync(26_000);
      expect(finishedAt['9']).toBe(T + 36_000);
      expect(finishedAt['9'] as number).toBeLessThan(oldExpiry['9'] as number);

      await vi.advanceTimersByTimeAsync(12_000);
      expect(finishedAt['123']).toBe(T + 48_000);
      expect(finishedAt['123'] as number).toBeLessThan(oldExpiry['123'] as number);

      // Both providers got a fresh token with the new expiry: neither old
      // token was allowed to lapse.
      expect(ctx.github.calls).toHaveLength(4);
      expect(
        ctx.gateway.updateCalls.map((call) => [
          call.name,
          call.credentialExpirationTimes?.GIT_TOKEN,
        ]),
      ).toStrictEqual([
        ['github-app-implementers', T + 36_000 + HOUR],
        ['github-app-pilot', T + 48_000 + HOUR],
      ]);
      await renewer.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop drains the real renewal after a skipped overlapping poll', async () => {
    vi.useFakeTimers();
    try {
      const entered = deferred<void>();
      const gate = deferred<void>();
      let completedUpdates = 0;
      const ctx = setup({
        now: () => Date.now(),
        gateway: {
          getProvider: async (name) => ({ name, type: 'github-https' }),
          createProvider: async () => {},
          updateProvider: async () => {
            entered.resolve(undefined);
            await gate.promise;
            completedUpdates += 1;
            return { mutationId: 'mutation-1', targets: 0 };
          },
        },
      });
      const renewer = createTokenRenewer(ctx.deps);

      renewer.start();
      await entered.promise;

      // The overlapping poll is all-skipped; it must not replace or clear
      // the tracked in-flight renewal.
      const skipped = await renewer.tick();
      expect(skipped).toStrictEqual<RenewalReport>({ delivered: 0, failed: 0, skipped: 1 });

      const stopped = renewer.stop();
      gate.resolve(undefined);
      await stopped;

      // The drain waited for the real pass: it completed its delivery.
      expect(completedUpdates).toBe(1);
      expect(
        ctx.log.info.filter((entry) => entry.msg === 'token-service: installation token delivered'),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop drains every in-flight renewal, not only the last one', async () => {
    const names = ['github-app-pilot', 'github-app-implementers'];
    const entered = new Map(names.map((name) => [name, deferred<void>()]));
    const gates = new Map(names.map((name) => [name, deferred<void>()]));
    let completed = 0;
    const ctx = setup({
      connections: [
        connection(),
        connection({ name: 'implementers', appId: '9', provider: 'github-app-implementers' }),
      ],
      gateway: {
        getProvider: async (name) => ({ name, type: 'github-https' }),
        createProvider: async () => {},
        updateProvider: async (update) => {
          entered.get(update.name)?.resolve(undefined);
          await gates.get(update.name)?.promise;
          completed += 1;
          return { mutationId: `mutation-${update.name}`, targets: 0 };
        },
      },
    });
    const renewer = createTokenRenewer(ctx.deps);

    const pass = renewer.tick();
    await Promise.all([...entered.values()].map((gate) => gate.promise));
    const stopped = renewer.stop();
    for (const gate of gates.values()) {
      gate.resolve(undefined);
    }
    await stopped;
    await pass;
    expect(completed).toBe(2);
  });

  it('stop resolves after stopWaitMs even when a tick hangs', async () => {
    const gate = deferred<void>();
    const ctx = setup({
      stopWaitMs: 5,
      gateway: {
        getProvider: async (name) => ({ name, type: 'github-https' }),
        createProvider: async () => {},
        updateProvider: async () => {
          await gate.promise;
          return { mutationId: 'mutation-1', targets: 0 };
        },
      },
    });
    const renewer = createTokenRenewer(ctx.deps);

    renewer.start();
    for (let i = 0; i < 10; i += 1) {
      await Promise.resolve();
    }
    await expect(renewer.stop()).resolves.toBeUndefined();
  });

  it('stop with no in-flight tick leaves no timer behind', async () => {
    vi.useFakeTimers();
    try {
      const renewer = createTokenRenewer(setup().deps);
      await renewer.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop cancels its bounded wait when the in-flight tick finishes first', async () => {
    vi.useFakeTimers();
    try {
      const entered = deferred<void>();
      const gate = deferred<void>();
      const ctx = setup({
        gateway: {
          getProvider: async (name) => ({ name, type: 'github-https' }),
          createProvider: async () => {},
          updateProvider: async () => {
            entered.resolve(undefined);
            await gate.promise;
            return { mutationId: 'mutation-1', targets: 0 };
          },
        },
      });
      const renewer = createTokenRenewer(ctx.deps);

      const inflight = renewer.tick();
      // The tick is parked inside updateProvider: `stop()` now races the
      // bounded wait against it.
      await entered.promise;
      const stopped = renewer.stop();
      gate.resolve(undefined);
      await stopped;
      await inflight;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
