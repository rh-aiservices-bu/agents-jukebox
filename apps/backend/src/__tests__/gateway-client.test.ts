// #80 round-1 fix (cq-r1 M3, sb-r1 D5 unit case): facade-level coverage for
// `createGatewayClient`'s agent methods, which `agent-runtime.test.ts`
// never exercises (it fakes the whole `AgentRuntimeGateway` interface).
// `OpenShellClient.connect` is spied rather than the whole SDK module
// mocked, so `SdkError`/`fromConnect`/`errorCode` stay real: a thrown
// `SdkError` is returned unchanged by `fromConnect` (errors.js `fromConnect`,
// "Preserve those SDK errors instead of remapping them"), which is enough
// to drive the facade's own classification without a live gateway.
import { randomUUID } from 'node:crypto';
import { OpenShellClient, SdkError } from '@nvidia/openshell-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BackendConfig, HarnessRuntimeConfig } from '../config.js';
import { DEFAULT_PROVIDERS } from '../config.js';
import {
  type AgentCreateRequest,
  createGatewayClient,
  isReplayBumpTrigger,
  isRequestOutcomeUncertain,
} from '../gateway/client.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function harnessCatalogFixture(): Record<string, HarnessRuntimeConfig> {
  const entry: HarnessRuntimeConfig = {
    image: `quay.io/guimou/ccbox:2.1.303-1@sha256:${'a'.repeat(64)}`,
    cpu: '2',
    memory: '4Gi',
  };
  return { ccbox: entry, qcbox: entry, ocbox: entry, dcbox: entry, gcbox: entry };
}

function configFixture(): BackendConfig {
  return {
    gateway: 'http://127.0.0.1:1',
    clientCert: Buffer.alloc(0),
    clientKey: Buffer.alloc(0),
    workspace: 'default',
    cloneTemplate: 'repos-clone',
    sharedEnvConfigMap: 'agents-jukebox-shared-env',
    gitProviderName: 'git-provider',
    reposRoot: '/tmp/repos',
    harnessCatalog: harnessCatalogFixture() as BackendConfig['harnessCatalog'],
    providers: { ...DEFAULT_PROVIDERS },
    reposPvcClaim: 'repos-pvc',
    port: 3000,
    termMaxFrameBytes: 65536,
    termStdinWatermarkBytes: 4194304,
    termIdleCloseMs: 55000,
    cloneSweepIntervalMs: 60_000,
    cloneOrphanAgeMs: 600_000,
  };
}

function agentCreateRequestFixture(): AgentCreateRequest {
  const ccbox = harnessCatalogFixture().ccbox as HarnessRuntimeConfig;
  return {
    name: 'agent-0123456789abc',
    labels: { 'agents-jukebox.io/agent': randomUUID(), 'agents-jukebox.io/kind': 'agent' },
    spec: {
      template: {
        image: ccbox.image,
        resources: { limits: { cpu: '2', memory: '4Gi' } },
        driverConfig: {} as never,
      },
      environment: {},
      policy: {} as never,
      providers: [],
      command: [],
      tty: true,
      restartPolicy: 0 as never,
    },
    workspaceScope: { selection: { case: 'workspace', value: 'default' } },
    requestId: randomUUID(),
  };
}

const UNCERTAIN_MESSAGE =
  'REQUEST_OUTCOME_UNCERTAIN: admitted but has no confirmed replayable success';
const REPLAY_MESSAGE = 'request is no longer replayable';
const PAYLOAD_MESSAGE = 'requestId already used with a different payload';

describe('isReplayBumpTrigger / isRequestOutcomeUncertain', () => {
  it('matches the uncertain-outcome message', () => {
    const err = new SdkError('rpc', UNCERTAIN_MESSAGE);
    expect(isRequestOutcomeUncertain(err)).toBe(true);
    expect(isReplayBumpTrigger(err)).toBe(true);
  });

  it('matches both poisoned-identity strings', () => {
    expect(isReplayBumpTrigger(new SdkError('rpc', REPLAY_MESSAGE))).toBe(true);
    expect(isReplayBumpTrigger(new SdkError('rpc', PAYLOAD_MESSAGE))).toBe(true);
  });

  it('does not match an unrelated rpc error or a non-rpc code', () => {
    expect(isReplayBumpTrigger(new SdkError('rpc', 'totally unrelated failure'))).toBe(false);
    expect(isReplayBumpTrigger(new SdkError('not_found', UNCERTAIN_MESSAGE))).toBe(false);
    expect(isReplayBumpTrigger(new Error('plain error, no [code] prefix'))).toBe(false);
  });
});

describe('createAgentSandbox bump-once (D5 as amended)', () => {
  it('bumps once on REQUEST_OUTCOME_UNCERTAIN and succeeds with a fresh requestId', async () => {
    const createSandbox = vi
      .fn()
      .mockRejectedValueOnce(new SdkError('rpc', UNCERTAIN_MESSAGE))
      .mockResolvedValueOnce({ sandbox: { metadata: { id: 'sandbox-id-1' } } });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { createSandbox } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const req = agentCreateRequestFixture();
    const result = await gateway.createAgentSandbox(req);

    expect(result).toEqual({ sandboxId: 'sandbox-id-1' });
    expect(createSandbox).toHaveBeenCalledTimes(2);
    const firstCallId = createSandbox.mock.calls[0]?.[0]?.requestId;
    const secondCallId = createSandbox.mock.calls[1]?.[0]?.requestId;
    expect(firstCallId).toBe(req.requestId);
    expect(secondCallId).not.toBe(req.requestId);
  });

  it('never bumps twice: a second uncertain outcome rethrows (classifiable as agent_busy)', async () => {
    const createSandbox = vi.fn().mockRejectedValue(new SdkError('rpc', UNCERTAIN_MESSAGE));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { createSandbox } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await expect(gateway.createAgentSandbox(agentCreateRequestFixture())).rejects.toSatisfy(
      (err: unknown) => isRequestOutcomeUncertain(err),
    );
    expect(createSandbox).toHaveBeenCalledTimes(2);
  });

  it('does not bump on an unrelated rpc failure', async () => {
    const createSandbox = vi.fn().mockRejectedValue(new SdkError('rpc', 'spec rejected'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { createSandbox } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await expect(gateway.createAgentSandbox(agentCreateRequestFixture())).rejects.toThrow(
      'spec rejected',
    );
    expect(createSandbox).toHaveBeenCalledTimes(1);
  });
});

describe('stopSandbox / startSandbox bump-once (D5 as amended)', () => {
  it('stopSandbox bumps once on REQUEST_OUTCOME_UNCERTAIN', async () => {
    const stopSandbox = vi
      .fn()
      .mockRejectedValueOnce(new SdkError('rpc', UNCERTAIN_MESSAGE))
      .mockResolvedValueOnce(undefined);
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { stopSandbox } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await gateway.stopSandbox('agent-0123456789abc', randomUUID());
    expect(stopSandbox).toHaveBeenCalledTimes(2);
    const [first, second] = stopSandbox.mock.calls as [
      [{ requestId: string }],
      [{ requestId: string }],
    ];
    expect(first[0].requestId).not.toBe(second[0].requestId);
  });

  it('startSandbox bumps once on REQUEST_OUTCOME_UNCERTAIN', async () => {
    const startSandbox = vi
      .fn()
      .mockRejectedValueOnce(new SdkError('rpc', UNCERTAIN_MESSAGE))
      .mockResolvedValueOnce(undefined);
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { startSandbox } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await gateway.startSandbox('agent-0123456789abc', randomUUID());
    expect(startSandbox).toHaveBeenCalledTimes(2);
  });

  // review-80-r2 M2 / review-80-r3 M2: the bumped retry runs outside any
  // `fromConnect` wrapper on the raw RPC call, so a failure of the retry
  // itself must still come back out as a classifiable (string-coded)
  // `SdkError` rather than an unmapped connect-es error. The retry rejects
  // with a plain `Error`, not an `SdkError`, so this discriminates the fix:
  // pre-fix, the un-wrapped plain `Error` propagates with `errorCode()
  // === null` and `isRequestOutcomeUncertain` false; post-fix, `fromConnect`
  // maps it through `ConnectError.from()` (Code.Unknown, rawMessage = the
  // message) to `SdkError('rpc', UNCERTAIN_MESSAGE)`, so
  // `isRequestOutcomeUncertain` is true. (Reverting the `fromConnect(retryErr)`
  // wrap in `client.ts` makes both tests fail — verified for this fix.)
  it('stopSandbox never bumps twice: a second uncertain outcome is still classifiable', async () => {
    const stopSandbox = vi.fn().mockRejectedValue(new Error(UNCERTAIN_MESSAGE));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { stopSandbox } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await expect(gateway.stopSandbox('agent-0123456789abc', randomUUID())).rejects.toSatisfy(
      (err: unknown) => isRequestOutcomeUncertain(err),
    );
    expect(stopSandbox).toHaveBeenCalledTimes(2);
  });

  it('startSandbox never bumps twice: a second uncertain outcome is still classifiable', async () => {
    const startSandbox = vi.fn().mockRejectedValue(new Error(UNCERTAIN_MESSAGE));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { startSandbox } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await expect(gateway.startSandbox('agent-0123456789abc', randomUUID())).rejects.toSatisfy(
      (err: unknown) => isRequestOutcomeUncertain(err),
    );
    expect(startSandbox).toHaveBeenCalledTimes(2);
  });

  it('stopSandbox does not bump on an unrelated rpc failure', async () => {
    const stopSandbox = vi.fn().mockRejectedValue(new SdkError('rpc', 'spec rejected'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { stopSandbox } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await expect(gateway.stopSandbox('agent-0123456789abc', randomUUID())).rejects.toThrow(
      'spec rejected',
    );
    expect(stopSandbox).toHaveBeenCalledTimes(1);
  });

  it('startSandbox does not bump on an unrelated rpc failure', async () => {
    const startSandbox = vi.fn().mockRejectedValue(new SdkError('rpc', 'spec rejected'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { startSandbox } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await expect(gateway.startSandbox('agent-0123456789abc', randomUUID())).rejects.toThrow(
      'spec rejected',
    );
    expect(startSandbox).toHaveBeenCalledTimes(1);
  });

  // review-80-r3 M2: this one does not discriminate the `fromConnect(retryErr)`
  // wrap (an `SdkError` retry rejection is already left unchanged by
  // `fromConnect`, both pre- and post-fix) — a real `ConnectError(Code.NotFound)`
  // would be needed for that, and `@connectrpc/connect` is only a transitive
  // backend dependency (not in `apps/backend/package.json`), so it stays a
  // bump-count + result-shape check: at most two RPCs, and the second
  // attempt's result (not_found) is what callers see.
  it('stopSandbox classifies a not_found on the bumped retry (sandbox deleted meanwhile)', async () => {
    const stopSandbox = vi
      .fn()
      .mockRejectedValueOnce(new SdkError('rpc', UNCERTAIN_MESSAGE))
      .mockRejectedValueOnce(new SdkError('not_found', 'sandbox gone'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { stopSandbox } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await expect(gateway.stopSandbox('agent-0123456789abc', randomUUID())).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(stopSandbox).toHaveBeenCalledTimes(2);
  });
});

describe('listSandboxes', () => {
  it('forwards labelSelector and workspace to the curated listAll call', async () => {
    const listAll = vi.fn().mockResolvedValue([]);
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { listAll },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await gateway.listSandboxes({ labelSelector: 'agents-jukebox.io/kind=agent' });
    expect(listAll).toHaveBeenCalledWith({
      workspace: 'default',
      labelSelector: 'agents-jukebox.io/kind=agent',
    });
  });
});
