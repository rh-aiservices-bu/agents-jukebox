// #80 round-1 fix (cq-r1 M3, sb-r1 D5 unit case): facade-level coverage for
// `createGatewayClient`'s agent methods, which `agent-runtime.test.ts`
// never exercises (it fakes the whole `AgentRuntimeGateway` interface).
// `OpenShellClient.connect` is spied rather than the whole SDK module
// mocked, so `SdkError`/`fromConnect`/`errorCode` stay real: a thrown
// `SdkError` is returned unchanged by `fromConnect` (errors.js `fromConnect`,
// "Preserve those SDK errors instead of remapping them"), which is enough
// to drive the facade's own classification without a live gateway.
import { randomUUID } from 'node:crypto';
import { OpenShellClient, SdkError } from '@ai-openshell/sdk';
import { DeletionOutcome, SandboxPhase, ServiceAuthorizationMode } from '@ai-openshell/sdk/raw';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BackendConfig, HarnessRuntimeConfig } from '../config.js';
import { DEFAULT_PROVIDERS, DEFAULT_STATIC_DIR } from '../config.js';
import {
  type AgentCreateRequest,
  createGatewayClient,
  deterministicChunkDecisionRequestId,
  errorCode,
  isMutatingOutcomeUncertain,
  isReplayBumpTrigger,
  isRequestOutcomeUncertain,
  isStaleDraftDecision,
  isWorkloadPodUidMismatch,
  MUTATING_ABORT_MESSAGE,
  SERVICE_AUTHORIZATION_STRIP,
} from '../gateway/client.js';
import { composeAgentPolicy } from '../policy/filesystem.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function harnessCatalogFixture(): Record<string, HarnessRuntimeConfig> {
  const entry: HarnessRuntimeConfig = {
    image: `quay.io/example/ccbox:2.1.303-1@sha256:${'a'.repeat(64)}`,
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
    sharedEnvConfigMap: 'agents-jukebox-shared-env',
    staticDir: DEFAULT_STATIC_DIR,
    harnessCatalog: harnessCatalogFixture() as BackendConfig['harnessCatalog'],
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

describe('isMutatingOutcomeUncertain (#181)', () => {
  it('matches the facade deadline marker but NOT a plain server abort', () => {
    const marker = new SdkError('aborted', MUTATING_ABORT_MESSAGE);
    expect(isMutatingOutcomeUncertain(marker)).toBe(true);
    // 'aborted' from a server Code.Aborted (different message) is NOT the
    // deadline marker.
    expect(isMutatingOutcomeUncertain(new SdkError('aborted', 'conflict, retry'))).toBe(false);
    // The existing uncertain outcome still matches (subsumed).
    expect(isMutatingOutcomeUncertain(new SdkError('rpc', UNCERTAIN_MESSAGE))).toBe(true);
    // Unrelated errors do not match.
    expect(isMutatingOutcomeUncertain(new SdkError('rpc', 'totally unrelated'))).toBe(false);
    expect(isMutatingOutcomeUncertain(new Error('plain'))).toBe(false);
  });

  it('the marker never matches the bump trigger (D5 as amended)', () => {
    const marker = new SdkError('aborted', MUTATING_ABORT_MESSAGE);
    expect(isReplayBumpTrigger(marker)).toBe(false);
  });
});

describe('isWorkloadPodUidMismatch (#224)', () => {
  const mismatchText =
    'workload Pod default--agent-x--0 is not controlled by the created Sandbox UID';

  it('matches the driver precondition on an rpc error', () => {
    expect(isWorkloadPodUidMismatch(new SdkError('rpc', mismatchText))).toBe(true);
  });

  it('the same text on a non-rpc code -> false', () => {
    expect(isWorkloadPodUidMismatch(new SdkError('invalid_config', mismatchText))).toBe(false);
  });

  it('an unrelated rpc error or a plain Error -> false', () => {
    expect(isWorkloadPodUidMismatch(new SdkError('rpc', 'totally unrelated'))).toBe(false);
    expect(isWorkloadPodUidMismatch(new Error(mismatchText))).toBe(false);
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

describe('listSandboxes (raw per-page rework, #181)', () => {
  const PHASE_READY = 2;
  const PHASE_STOPPING = 6;

  /** Mirrors the generated `Sandbox` init shape (openshell_pb.d.ts:464-490):
   *  metadata (id/name/workspace/labels/resourceVersion) + status subset. */
  function rawSandbox(
    name: string,
    overrides: {
      phase?: number;
      resourceVersion?: bigint;
      restartCount?: number;
      exitCode?: number;
      createdFrom?: { name: string; resourceVersion: string };
    } = {},
  ): Record<string, unknown> {
    const status: Record<string, unknown> = {
      phase: overrides.phase ?? PHASE_READY,
      restartCount: overrides.restartCount ?? 0,
    };
    if (overrides.exitCode !== undefined) {
      status.exitCode = overrides.exitCode;
    }
    const sandbox: Record<string, unknown> = {
      metadata: {
        id: `sbx-${name}`,
        name,
        workspace: 'default',
        labels: { 'agents-jukebox.io/kind': 'agent' },
        resourceVersion: overrides.resourceVersion ?? 1n,
      },
      status,
    };
    if (overrides.createdFrom !== undefined) {
      sandbox.createdFromWorkloadTemplate = overrides.createdFrom;
    }
    return sandbox;
  }

  it('per-page raw calls with continuation, per-page timeoutMs, field-for-field mapping', async () => {
    const listSandboxes = vi
      .fn()
      .mockResolvedValueOnce({
        sandboxes: [
          rawSandbox('a', {
            phase: PHASE_READY,
            resourceVersion: 5n,
            restartCount: 1,
            exitCode: 0,
            createdFrom: { name: 'wt-1', resourceVersion: '2' },
          }),
        ],
        nextPageToken: 't1',
      })
      .mockResolvedValueOnce({
        sandboxes: [rawSandbox('b', { phase: PHASE_STOPPING })],
        nextPageToken: '',
      });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { listSandboxes } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const result = await gateway.listSandboxes({ labelSelector: 'k=v' });

    expect(listSandboxes).toHaveBeenCalledTimes(2);
    const [firstReq, firstOpts] = listSandboxes.mock.calls[0] as unknown as [
      Record<string, unknown>,
      { timeoutMs: number },
    ];
    const [secondReq, secondOpts] = listSandboxes.mock.calls[1] as unknown as [
      Record<string, unknown>,
      { timeoutMs: number },
    ];
    expect(firstReq).toEqual({
      pageSize: 0,
      pageToken: '',
      labelSelector: 'k=v',
      workspaceScope: { selection: { case: 'workspace', value: 'default' } },
    });
    expect(secondReq).toEqual({
      pageSize: 0,
      pageToken: 't1',
      labelSelector: 'k=v',
      workspaceScope: { selection: { case: 'workspace', value: 'default' } },
    });
    expect(firstOpts).toEqual({ timeoutMs: 15_000 });
    expect(secondOpts).toEqual({ timeoutMs: 15_000 });
    expect(result).toEqual([
      {
        id: 'sbx-a',
        name: 'a',
        workspace: 'default',
        phase: 'ready',
        labels: { 'agents-jukebox.io/kind': 'agent' },
        resourceVersion: '5',
        serviceUrls: {},
        restartCount: 1,
        exitCode: 0,
        createdFromWorkloadTemplate: { name: 'wt-1', resourceVersion: '2' },
      },
      {
        id: 'sbx-b',
        name: 'b',
        workspace: 'default',
        phase: 'stopping',
        labels: { 'agents-jukebox.io/kind': 'agent' },
        resourceVersion: '1',
        serviceUrls: {},
        restartCount: 0,
      },
    ]);
  });

  it('an unknown phase code maps to unspecified', async () => {
    const listSandboxes = vi.fn().mockResolvedValue({
      sandboxes: [rawSandbox('a', { phase: 99 as never })],
      nextPageToken: '',
    });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { listSandboxes } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const result = await gateway.listSandboxes();
    expect(result[0]?.phase).toBe('unspecified');
  });

  it.each([
    [SandboxPhase.SUSPENDING, 'suspending'],
    [SandboxPhase.SUSPENDED, 'suspended'],
  ] as const)('phase %i projects to %s (#265)', async (phase, expected) => {
    const listSandboxes = vi.fn().mockResolvedValue({
      sandboxes: [rawSandbox('a', { phase })],
      nextPageToken: '',
    });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { listSandboxes } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const result = await gateway.listSandboxes();
    expect(result[0]?.phase).toBe(expected);
  });

  it('rejects past the page cap', async () => {
    const listSandboxes = vi.fn();
    let page = 0;
    listSandboxes.mockImplementation(() => {
      page += 1;
      return Promise.resolve({ sandboxes: [], nextPageToken: `t${page}` });
    });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { listSandboxes } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await expect(gateway.listSandboxes()).rejects.toThrow('sandbox list exceeded 100 pages');
  });

  it('rejects a repeated continuation token', async () => {
    const listSandboxes = vi
      .fn()
      .mockResolvedValueOnce({ sandboxes: [], nextPageToken: 't1' })
      .mockResolvedValueOnce({ sandboxes: [], nextPageToken: 't1' });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { listSandboxes } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await expect(gateway.listSandboxes()).rejects.toThrow('repeated continuation token');
  });
});

// #87 — provider-instance facade cases (exemplar: the createAgentSandbox
// cases above; `OpenShellClient.connect` is spied, `SdkError` stays real).
describe('#87 provider instances', () => {
  it('createProvider sends the workspace-scoped body with the relayed credentials map', async () => {
    const createProvider = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { createProvider },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await gateway.createProvider({
      name: 'aj-01234567-1234-4123-8123-456789abcdef',
      type: 'aj-01234567-1234-4123-8123-456789abcdef',
      credentials: { OPENAI_API_KEY: 'sk-sentinel' },
      profileWorkspace: '',
    });
    expect(createProvider).toHaveBeenCalledTimes(1);
    const body = createProvider.mock.calls[0]?.[0] as {
      provider: {
        metadata: { name: string };
        type: string;
        credentials: Record<string, string>;
        profileWorkspace: string;
      };
      workspaceScope: { selection: { case: string; value: string } };
      requestId: string;
    };
    expect(body.provider.metadata.name).toBe('aj-01234567-1234-4123-8123-456789abcdef');
    expect(body.provider.type).toBe('aj-01234567-1234-4123-8123-456789abcdef');
    expect(body.provider.credentials).toEqual({ OPENAI_API_KEY: 'sk-sentinel' });
    expect(body.provider.profileWorkspace).toBe('');
    expect(body.workspaceScope).toEqual({
      selection: { case: 'workspace', value: 'default' },
    });
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  // #342 r4 — ListProviders keeps the STORED credential KEY NAMES with the
  // values redacted (OpenShell 0.1.11 provider.rs). The facade projects
  // those names (sorted); the sentinel value must never reach the result.
  it('listProviders projects the stored credential key names, never a value', async () => {
    const SENTINEL = 'sk-provider-credential-sentinel-7a6b5c';
    const listProviders = vi.fn().mockResolvedValue({
      providers: [
        {
          metadata: { name: 'multi' },
          type: 'multi-profile',
          credentials: { Z_KEY: SENTINEL, A_KEY: SENTINEL },
        },
      ],
      nextPageToken: '',
    });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { listProviders },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const rows = await gateway.listProviders();
    expect(rows).toEqual([
      { name: 'multi', type: 'multi-profile', credentialKeys: ['A_KEY', 'Z_KEY'] },
    ]);
    // Metadata only: the redacted values never reach the facade's result.
    expect(JSON.stringify(rows)).not.toContain(SENTINEL);
    const request = listProviders.mock.calls[0]?.[0] as {
      workspaceScope: { selection: { case: string; value: string } };
      pageSize: number;
    };
    expect(request.workspaceScope).toEqual({
      selection: { case: 'workspace', value: 'default' },
    });
  });

  it('deleteProvider sends allowMissing: true + the same named workspace scope', async () => {
    const deleteProvider = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { deleteProvider },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await gateway.deleteProvider('aj-01234567-1234-4123-8123-456789abcdef');
    expect(deleteProvider).toHaveBeenCalledTimes(1);
    const body = deleteProvider.mock.calls[0]?.[0] as {
      name: string;
      workspaceScope: { selection: { case: string; value: string } };
      allowMissing: boolean;
      requestId: string;
    };
    expect(body.name).toBe('aj-01234567-1234-4123-8123-456789abcdef');
    expect(body.workspaceScope).toEqual({
      selection: { case: 'workspace', value: 'default' },
    });
    expect(body.allowMissing).toBe(true);
  });

  it('deleteProviderProfile sends NO workspaceScope (platform scope) + allowMissing: true', async () => {
    const deleteProviderProfile = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { deleteProviderProfile },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await gateway.deleteProviderProfile('aj-01234567-1234-4123-8123-456789abcdef');
    expect(deleteProviderProfile).toHaveBeenCalledTimes(1);
    const body = deleteProviderProfile.mock.calls[0]?.[0] as {
      id: string;
      workspaceScope?: unknown;
      allowMissing: boolean;
    };
    expect(body.id).toBe('aj-01234567-1234-4123-8123-456789abcdef');
    expect(body.allowMissing).toBe(true);
    // Omitting workspaceScope is what makes the delete platform-scoped
    // (openshell_pb.d.ts:4588-4612).
    expect('workspaceScope' in body).toBe(false);
  });

  it('an SdkError from createProvider propagates unchanged (errorCode discernible)', async () => {
    const createProvider = vi.fn().mockRejectedValue(new SdkError('rpc', 'provider create denied'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { createProvider },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const caught = await gateway
      .createProvider({
        name: 'aj-01234567-1234-4123-8123-456789abcdef',
        type: 'aj-01234567-1234-4123-8123-456789abcdef',
        credentials: { OPENAI_API_KEY: 'sk-sentinel' },
        profileWorkspace: '',
      })
      .catch((err: unknown) => err);
    expect(caught).toBeInstanceOf(SdkError);
    expect(errorCode(caught)).toBe('rpc');
  });

  // #389 — the per-credential expiry rides the provider map as proto
  // Timestamps (seconds bigint); absent = the empty map (today's relay).
  it('createProvider carries the per-credential expiry timestamps', async () => {
    const createProvider = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { createProvider },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await gateway.createProvider({
      name: 'github-app-pilot',
      type: 'github-https',
      credentials: { GIT_TOKEN: 'ghs-sentinel' },
      profileWorkspace: '',
      credentialExpirationTimes: { GIT_TOKEN: 1_700_000_000_123 },
    });
    const body = createProvider.mock.calls[0]?.[0] as {
      provider: { credentialExpirationTimes: Record<string, unknown> };
    };
    expect(body.provider.credentialExpirationTimes).toEqual({
      GIT_TOKEN: { seconds: 1_700_000_000n, nanos: 123_000_000 },
    });

    createProvider.mockClear();
    await gateway.createProvider({
      name: 'plain',
      type: 'github-https',
      credentials: { GIT_TOKEN: 'ghs-sentinel' },
      profileWorkspace: '',
    });
    const plain = createProvider.mock.calls[0]?.[0] as {
      provider: { credentialExpirationTimes: Record<string, unknown> };
    };
    expect(plain.provider.credentialExpirationTimes).toEqual({});
  });

  // #389 — updateProvider sends only what the token service owns (no
  // config, no credential handles) with a fresh UUID requestId, and returns
  // the mutation id + selected target count. `not_found` propagates
  // unchanged — the renewal loop's create-vs-update classification reads it.
  it('updateProvider sends the named scope, the instance type and the mutation result', async () => {
    const updateProvider = vi.fn().mockResolvedValue({
      mutationId: 'mutation-1',
      targetReceipts: [{}, {}],
    });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { updateProvider },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const result = await gateway.updateProvider({
      name: 'github-app-pilot',
      type: 'github-https',
      credentials: { GIT_TOKEN: 'ghs-sentinel' },
      profileWorkspace: '',
      credentialExpirationTimes: { GIT_TOKEN: 1_700_000_000_123 },
    });
    expect(result).toEqual({ mutationId: 'mutation-1', targets: 2 });
    const body = updateProvider.mock.calls[0]?.[0] as {
      provider: {
        metadata: { name: string };
        type: string;
        credentials: Record<string, string>;
        profileWorkspace: string;
        credentialExpirationTimes: Record<string, unknown>;
        config?: unknown;
        credentialHandles?: unknown;
      };
      workspaceScope: { selection: { case: string; value: string } };
      requestId: string;
    };
    expect(body.provider.metadata.name).toBe('github-app-pilot');
    expect(body.provider.type).toBe('github-https');
    expect(body.provider.credentials).toEqual({ GIT_TOKEN: 'ghs-sentinel' });
    expect(body.provider.profileWorkspace).toBe('');
    expect(body.provider.credentialExpirationTimes).toEqual({
      GIT_TOKEN: { seconds: 1_700_000_000n, nanos: 123_000_000 },
    });
    expect('config' in body.provider).toBe(false);
    expect('credentialHandles' in body.provider).toBe(false);
    expect(body.workspaceScope).toEqual({
      selection: { case: 'workspace', value: 'default' },
    });
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('an SdkError from updateProvider propagates unchanged', async () => {
    const updateProvider = vi
      .fn()
      .mockRejectedValue(new SdkError('not_found', 'provider not found'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { updateProvider },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const caught = await gateway
      .updateProvider({
        name: 'github-app-pilot',
        type: 'github-https',
        credentials: { GIT_TOKEN: 'ghs-sentinel' },
        profileWorkspace: '',
      })
      .catch((err: unknown) => err);
    expect(caught).toBeInstanceOf(SdkError);
    expect(errorCode(caught)).toBe('not_found');
  });

  it('a local deadline abort from updateProvider is marked outcome-uncertain', async () => {
    const updateProvider = vi
      .fn()
      .mockRejectedValue(new SdkError('canceled', 'the operation timed out'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { updateProvider },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const caught = await gateway
      .updateProvider({
        name: 'github-app-pilot',
        type: 'github-https',
        credentials: { GIT_TOKEN: 'ghs-sentinel' },
        profileWorkspace: '',
      })
      .catch((err: unknown) => err);
    expect(caught).toMatchObject({ code: 'aborted' });
    expect((caught as Error).message).toContain(MUTATING_ABORT_MESSAGE);
    expect(isMutatingOutcomeUncertain(caught)).toBe(true);
  });
});

// #248 — the workspace-scoped `DetachSandboxProvider` facade: the request
// carries the sandbox, the provider and the named workspace scope, and
// omits `expectedResourceVersion` (proto 0 = server-current) and
// `requestId` (detach is idempotent by observable state); `detached: false`
// is a success; a refusal propagates unmapped and a deadline abort carries
// the mutating outcome-uncertain marker.
describe('#248 detachSandboxProvider', () => {
  const SANDBOX = 'agent-0123456789abc';
  const PROVIDER = 'aj-01234567-1234-4123-8123-456789abcdef';

  it('sends sandbox + provider + the named workspace scope with the read deadline', async () => {
    const detachSandboxProvider = vi.fn().mockResolvedValue({ detached: true });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { detachSandboxProvider } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await gateway.detachSandboxProvider(SANDBOX, PROVIDER);
    expect(detachSandboxProvider).toHaveBeenCalledTimes(1);
    const [req, opts] = detachSandboxProvider.mock.calls[0] as unknown as [
      Record<string, unknown>,
      { timeoutMs: number },
    ];
    // Deep equality proves the absence of `expectedResourceVersion` and
    // `requestId` — the proto defaults must stay unwritten.
    expect(req).toEqual({
      sandbox: SANDBOX,
      provider: PROVIDER,
      workspaceScope: { selection: { case: 'workspace', value: 'default' } },
    });
    expect(opts).toEqual({ timeoutMs: 15_000 });
  });

  it('maps the response: detached:false -> receiptId null; a receipt -> its id', async () => {
    const detachSandboxProvider = vi
      .fn()
      .mockResolvedValueOnce({ detached: false })
      .mockResolvedValueOnce({ detached: true, receipt: { receiptId: 'r-1' } });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { detachSandboxProvider } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    expect(await gateway.detachSandboxProvider(SANDBOX, PROVIDER)).toEqual({
      detached: false,
      receiptId: null,
    });
    expect(await gateway.detachSandboxProvider(SANDBOX, PROVIDER)).toEqual({
      detached: true,
      receiptId: 'r-1',
    });
  });

  it('a gateway refusal propagates unchanged (errorCode discernible, no remap)', async () => {
    const refusal = new SdkError('rpc', `provider '${PROVIDER}' is attached to sandbox(es)`);
    const detachSandboxProvider = vi.fn().mockRejectedValue(refusal);
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { detachSandboxProvider } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const caught = await gateway
      .detachSandboxProvider(SANDBOX, PROVIDER)
      .catch((err: unknown) => err);
    expect(caught).toBe(refusal);
    expect(errorCode(caught)).toBe('rpc');
  });

  it('a local deadline abort is marked outcome-uncertain', async () => {
    const detachSandboxProvider = vi
      .fn()
      .mockRejectedValue(new SdkError('canceled', 'the operation timed out'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { detachSandboxProvider } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const caught = await gateway
      .detachSandboxProvider(SANDBOX, PROVIDER)
      .catch((err: unknown) => err);
    expect(caught).toMatchObject({ code: 'aborted' });
    expect((caught as Error).message).toContain(MUTATING_ABORT_MESSAGE);
  });
});

// #86 — the live network-policy facade: the raw `updateConfig` (#181)
// carries the FULL policy (fs/landlock byte-identical + the composed
// map), and the facade adds the deadline-uncertain marker on a canceled
// abort; other SdkErrors propagate unchanged.
describe('#86 updateNetworkPolicy (raw updateConfig rework, #181)', () => {
  interface RawPolicy {
    filesystem: unknown;
    landlock: unknown;
    networkPolicies: Record<
      string,
      {
        name: string;
        endpoints: Array<{ host: string; port: number; protocol: string; enforcement: number }>;
        binaries: Array<{ path: string }>;
      }
    >;
  }
  interface RawUpdateConfigRequest {
    sandbox: string;
    workspaceScope: { selection: { case: string; value: string } };
    policy: RawPolicy;
    global: boolean;
  }
  it('sends the full policy with the composed networkPolicies to the raw updateConfig', async () => {
    const updateConfig = vi.fn().mockResolvedValue({
      version: 2,
      policyHash: 'h',
      settingsRevision: 7n,
      deleted: false,
    });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { updateConfig } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const result = await gateway.updateNetworkPolicy('agent-0123456789abc', [
      { host: 'pypi.org', port: 443, binaries: ['/usr/bin/curl', '/usr/local/bin/claude'] },
      { host: 'example.com', port: 8080, binaries: ['/usr/bin/curl'] },
    ]);
    expect(result).toEqual({ version: 2, policyHash: 'h', settingsRevision: '7', deleted: false });
    expect(updateConfig).toHaveBeenCalledTimes(1);
    const [req, opts] = updateConfig.mock.calls[0] as unknown as [
      RawUpdateConfigRequest,
      { timeoutMs: number },
    ];
    expect(req.sandbox).toBe('agent-0123456789abc');
    expect(req.workspaceScope).toEqual({ selection: { case: 'workspace', value: 'default' } });
    expect(req.global).toBe(false);
    expect(opts).toEqual({ timeoutMs: 30_000 });
    expect(req.policy.filesystem).toEqual(composeAgentPolicy({}).filesystem);
    expect(req.policy.landlock).toEqual(composeAgentPolicy({}).landlock);
    // Two distinct binaries sets → two entries, named in first-seen order.
    expect(Object.keys(req.policy.networkPolicies)).toEqual(['agent-allow', 'agent-allow-2']);
    const first = req.policy.networkPolicies['agent-allow'];
    expect(first?.endpoints).toEqual([
      { host: 'pypi.org', port: 443, protocol: '', enforcement: 1 },
    ]);
    expect(first?.binaries).toEqual([{ path: '/usr/bin/curl' }, { path: '/usr/local/bin/claude' }]);
    const second = req.policy.networkPolicies['agent-allow-2'];
    expect(second?.endpoints).toEqual([
      { host: 'example.com', port: 8080, protocol: '', enforcement: 1 },
    ]);
  });

  it('empty rules compose an empty networkPolicies map', async () => {
    const updateConfig = vi.fn().mockResolvedValue({
      version: 2,
      policyHash: 'h',
      settingsRevision: 7n,
      deleted: false,
    });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { updateConfig } },
    } as never);
    const gateway = await createGatewayClient(configFixture());
    await gateway.updateNetworkPolicy('agent-0123456789abc', []);
    const req = updateConfig.mock.calls[0]?.[0] as {
      policy: { networkPolicies: Record<string, unknown> };
    };
    expect(req.policy.networkPolicies).toEqual({});
  });

  it('an SdkError from updateConfig propagates unchanged (errorCode discernible)', async () => {
    const updateConfig = vi.fn().mockRejectedValue(new SdkError('rpc', 'setPolicy denied'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { updateConfig } },
    } as never);
    const gateway = await createGatewayClient(configFixture());
    const caught = await gateway
      .updateNetworkPolicy('agent-0123456789abc', [])
      .catch((err: unknown) => err);
    expect(caught).toBeInstanceOf(SdkError);
    expect(errorCode(caught)).toBe('rpc');
  });
});

// #112 — the gateway-global advisor settings: `client.raw.getGatewayConfig`
// (platform family, P1) filtered to the requested keys and mapped
// bool/string/unset/other OUTSIDE the fromConnect try, and
// `client.raw.updateConfig` in the settings-only global shape (nested
// `settingValue.value` oneof, `global: true`, UUID requestId, no workspace
// scope/sandbox/policy).
describe('#112 gateway settings (global GetGatewayConfig/UpdateConfig)', () => {
  interface RawReadResponse {
    settings: Record<string, unknown>;
    settingsRevision: bigint;
  }

  const READ_SETTINGS: Record<string, unknown> = {
    agent_policy_proposals_enabled: { value: { case: 'boolValue', value: true } },
    proposal_approval_mode: { value: { case: 'stringValue', value: 'manual' } },
    ocsf_schema_version: { value: {} },
    some_int: { value: { case: 'intValue', value: 7n } },
    ocsf_json_enabled: { value: { case: 'boolValue', value: false } },
  };
  const REQUESTED = ['agent_policy_proposals_enabled', 'proposal_approval_mode'] as const;

  function readResponse(): RawReadResponse {
    return { settings: { ...READ_SETTINGS }, settingsRevision: 9n };
  }

  it('reads only the requested keys and maps bool/string', async () => {
    const getGatewayConfig = vi.fn().mockResolvedValue(readResponse());
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { getGatewayConfig },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const result = await gateway.getGatewaySettings(REQUESTED);

    expect(result.settings).toEqual({
      agent_policy_proposals_enabled: { kind: 'bool', value: true },
      proposal_approval_mode: { kind: 'string', value: 'manual' },
    });
    expect(result.settings).not.toHaveProperty('ocsf_json_enabled');
    expect(result.settings).not.toHaveProperty('ocsf_schema_version');
    expect(result.settings).not.toHaveProperty('some_int');
    expect(result.settingsRevision).toBe('9');
  });

  it('maps an empty oneof as unset, an integer as other and omits an absent key', async () => {
    const getGatewayConfig = vi.fn().mockResolvedValue({
      settings: {
        agent_policy_proposals_enabled: { value: {} },
        proposal_approval_mode: { value: { case: 'intValue', value: 7n } },
      },
      settingsRevision: 9n,
    });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { getGatewayConfig },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const both = await gateway.getGatewaySettings(REQUESTED);
    expect(both.settings).toEqual({
      agent_policy_proposals_enabled: { kind: 'unset' },
      proposal_approval_mode: { kind: 'other' },
    });

    getGatewayConfig.mockResolvedValue({
      settings: { agent_policy_proposals_enabled: { value: { case: 'boolValue', value: true } } },
      settingsRevision: 9n,
    });
    const oneAbsent = await gateway.getGatewaySettings(REQUESTED);
    expect(oneAbsent.settings).toEqual({
      agent_policy_proposals_enabled: { kind: 'bool', value: true },
    });
    expect(oneAbsent.settings).not.toHaveProperty('proposal_approval_mode');
  });

  it('pins the platform raw family (P1), not client.sandbox.raw', async () => {
    const getGatewayConfig = vi.fn().mockResolvedValue(readResponse());
    const sandboxGet = vi.fn().mockResolvedValue(readResponse());
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { getGatewayConfig },
      sandbox: { raw: { getGatewayConfig: sandboxGet } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await gateway.getGatewaySettings(['proposal_approval_mode']);

    expect(getGatewayConfig).toHaveBeenCalledTimes(1);
    expect(sandboxGet).not.toHaveBeenCalled();
  });

  it('forwards the per-call timeout', async () => {
    const getGatewayConfig = vi.fn().mockResolvedValue(readResponse());
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { getGatewayConfig },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await gateway.getGatewaySettings(['proposal_approval_mode']);

    expect(getGatewayConfig).toHaveBeenCalledWith({}, { timeoutMs: 15_000 });
  });

  it('an SdkError from getGatewayConfig propagates unchanged', async () => {
    const refusal = new SdkError('rpc', 'gateway read denied');
    const getGatewayConfig = vi.fn().mockRejectedValue(refusal);
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { getGatewayConfig },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const caught = await gateway
      .getGatewaySettings(['proposal_approval_mode'])
      .catch((err: unknown) => err);
    expect(caught).toBe(refusal);
    expect(errorCode(caught)).toBe('rpc');
  });

  it('a read deadline abort is NOT marked outcome-uncertain', async () => {
    const getGatewayConfig = vi
      .fn()
      .mockRejectedValue(new SdkError('canceled', 'the operation timed out'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { getGatewayConfig },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const caught = await gateway
      .getGatewaySettings(['proposal_approval_mode'])
      .catch((err: unknown) => err);
    expect(caught).toMatchObject({ code: 'canceled' });
  });

  it('bool write sends exactly the settings-only global shape', async () => {
    const updateConfig = vi.fn().mockResolvedValue({ settingsRevision: 10n });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { updateConfig },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const result = await gateway.setGatewaySetting('agent_policy_proposals_enabled', {
      kind: 'bool',
      value: true,
    });

    expect(updateConfig).toHaveBeenCalledTimes(1);
    const [req, opts] = updateConfig.mock.calls[0] as [
      Record<string, unknown>,
      { timeoutMs: number },
    ];
    expect(req).toEqual({
      settingKey: 'agent_policy_proposals_enabled',
      settingValue: { value: { case: 'boolValue', value: true } },
      global: true,
      requestId: expect.any(String) as unknown,
    });
    expect(req.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(Object.keys(req).sort()).toEqual(['global', 'requestId', 'settingKey', 'settingValue']);
    expect(req).not.toHaveProperty('workspaceScope');
    expect(req).not.toHaveProperty('sandbox');
    expect(req).not.toHaveProperty('policy');
    expect(req).not.toHaveProperty('mergeOperations');
    expect(opts).toEqual({ timeoutMs: 15_000 });
    expect(result).toEqual({ settingsRevision: '10' });
  });

  it('string write uses stringValue with global scope', async () => {
    const updateConfig = vi.fn().mockResolvedValue({ settingsRevision: 11n });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { updateConfig },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const result = await gateway.setGatewaySetting('proposal_approval_mode', {
      kind: 'string',
      value: 'manual',
    });

    const [req] = updateConfig.mock.calls[0] as [Record<string, unknown>];
    expect(req.settingKey).toBe('proposal_approval_mode');
    expect(req.settingValue).toEqual({ value: { case: 'stringValue', value: 'manual' } });
    expect(req.global).toBe(true);
    expect(result).toEqual({ settingsRevision: '11' });
  });

  it('a gateway rejection maps to SdkError with errorCode discernible (the 403 shape)', async () => {
    // A 403 over the wire is Code.PermissionDenied, which `fromConnect`
    // classifies as `auth` (SDK errors.js) — the code the ops CLI's catch
    // would see for the documented STOP.
    const updateConfig = vi.fn().mockRejectedValue(new SdkError('auth', 'permission denied'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      raw: { updateConfig },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const caught = await gateway
      .setGatewaySetting('agent_policy_proposals_enabled', { kind: 'bool', value: true })
      .catch((err: unknown) => err);
    expect(caught).toBeInstanceOf(SdkError);
    expect(errorCode(caught)).toBe('auth');
  });
});

// #181 — per-call deadlines: getSandbox forwards timeoutMs; a mutating
// abort is marked outcome-uncertain WITHOUT the bump-once retry; a read
// abort keeps today's classification; the bumped retry carries the same
// timeoutMs.
describe('#181 deadline bounds', () => {
  it('getSandbox forwards timeoutMs alongside workspace', async () => {
    const get = vi.fn().mockResolvedValue({
      id: 'sbx-1',
      name: 'agent-0123456789abc',
      workspace: 'default',
      phase: 'ready',
      labels: {},
      resourceVersion: '1',
      serviceUrls: {},
      restartCount: 0,
    });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { get },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await gateway.getSandbox('agent-0123456789abc');
    expect(get).toHaveBeenCalledWith('agent-0123456789abc', {
      workspace: 'default',
      timeoutMs: 15_000,
    });
  });

  it('a createSandbox deadline abort rethrows the marker and does NOT bump', async () => {
    const createSandbox = vi
      .fn()
      .mockRejectedValue(new SdkError('canceled', 'the operation timed out'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { createSandbox } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const caught = await gateway
      .createAgentSandbox(agentCreateRequestFixture())
      .catch((err: unknown) => err);
    expect(createSandbox).toHaveBeenCalledTimes(1);
    expect(caught).toMatchObject({ code: 'aborted' });
    expect((caught as Error).message).toContain(MUTATING_ABORT_MESSAGE);
  });

  it('a startSandbox deadline abort rethrows the marker (read-bound mutating path)', async () => {
    const startSandbox = vi
      .fn()
      .mockRejectedValue(new SdkError('canceled', 'the operation timed out'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { startSandbox } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const caught = await gateway
      .startSandbox('agent-0123456789abc', randomUUID())
      .catch((err: unknown) => err);
    expect(startSandbox).toHaveBeenCalledTimes(1);
    expect(caught).toMatchObject({ code: 'aborted' });
    expect((caught as Error).message).toContain(MUTATING_ABORT_MESSAGE);
  });

  it('a getSandbox read abort propagates WITHOUT the marker', async () => {
    const get = vi.fn().mockRejectedValue(new SdkError('canceled', 'the operation timed out'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { get },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const caught = await gateway.getSandbox('agent-0123456789abc').catch((err: unknown) => err);
    expect(caught).toMatchObject({ code: 'canceled' });
    expect((caught as Error).message).not.toContain(MUTATING_ABORT_MESSAGE);
  });

  it('the bumped retry carries the same timeoutMs', async () => {
    const createSandbox = vi
      .fn()
      .mockRejectedValueOnce(new SdkError('rpc', UNCERTAIN_MESSAGE))
      .mockResolvedValueOnce({ sandbox: { metadata: { id: 'sandbox-id-1' } } });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { createSandbox } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const result = await gateway.createAgentSandbox(agentCreateRequestFixture());
    expect(result).toEqual({ sandboxId: 'sandbox-id-1' });
    expect(createSandbox).toHaveBeenCalledTimes(2);
    for (const call of createSandbox.mock.calls as unknown as Array<
      [unknown, { timeoutMs: number }]
    >) {
      expect(call[1]).toEqual({ timeoutMs: 30_000 });
    }
  });
});

// #236 — the delete admission is bounded by the caller's delete wait, not
// the generic read deadline: the live run (2026-11-23) hit the 15 s read
// bound on a merely slow controller admission and answered 409
// lifecycle_outcome_unknown for a delete that would have completed.
describe('#236 delete admission bound', () => {
  it('the admission and the wait use the caller delete bound', async () => {
    const deleteSandbox = vi.fn().mockResolvedValue({ outcome: DeletionOutcome.ACCEPTED });
    const waitDeleted = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { deleteSandbox }, waitDeleted },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await gateway.deleteAndWait('agent-0123456789abc', 45_000, 'sbx-1');

    expect(deleteSandbox).toHaveBeenCalledTimes(1);
    const [, opts] = deleteSandbox.mock.calls[0] as unknown as [unknown, { timeoutMs: number }];
    expect(opts).toEqual({ timeoutMs: 45_000 });
    expect(waitDeleted).toHaveBeenCalledWith('agent-0123456789abc', 45, {
      workspace: 'default',
      expectedSandboxId: 'sbx-1',
    });
  });

  it('a completed delete returns without the wait leg', async () => {
    const deleteSandbox = vi.fn().mockResolvedValue({ outcome: DeletionOutcome.COMPLETED });
    const waitDeleted = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { deleteSandbox }, waitDeleted },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await gateway.deleteAndWait('agent-0123456789abc', 45_000);

    expect(waitDeleted).not.toHaveBeenCalled();
  });
});

// #113 — the exposed-service facade: the numeric-enum trap, the raw
// request shapes (workspace scope, domain:true, caller requestId, per-call
// deadline), the address projection (applicationUrl → url → gatewayUrl,
// #321) and the bounded list loop.
describe('#113 service exposure facade', () => {
  const SANDBOX = 'agent-0123456789abc';
  const WORKSPACE = { selection: { case: 'workspace', value: 'default' } } as const;
  // configFixture()'s gateway: the address a `domain: false` endpoint
  // returns, which the projection must never accept as a service host.
  const GATEWAY_URL = 'http://127.0.0.1:1';

  function rawEndpoint(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      sandbox: SANDBOX,
      sandboxId: 'sbx-1',
      name: 'web',
      targetPort: 3000,
      ...over,
    };
  }

  function rawServiceResponse(
    endpoint: Record<string, unknown> | undefined,
    applicationUrl: string,
    over: { url?: string; gatewayUrl?: string } = {},
  ): Record<string, unknown> {
    return {
      endpoint,
      applicationUrl,
      url: over.url ?? applicationUrl,
      gatewayUrl: over.gatewayUrl ?? GATEWAY_URL,
    };
  }

  it('SERVICE_AUTHORIZATION_STRIP is the numeric proto STRIP (the string-enum trap)', () => {
    expect(SERVICE_AUTHORIZATION_STRIP).toBe(1);
    expect(ServiceAuthorizationMode.STRIP).toBe(1);
  });

  it('exposeService sends the workspace scope, domain:true, numeric strip and the caller requestId', async () => {
    const exposeService = vi
      .fn()
      .mockResolvedValue(
        rawServiceResponse(rawEndpoint(), 'https://default--agent--web.example:8080'),
      );
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { exposeService } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const view = await gateway.exposeService({
      sandbox: SANDBOX,
      name: 'web',
      targetPort: 3000,
      requestId: 'req-1',
    });

    expect(exposeService).toHaveBeenCalledTimes(1);
    const [request, options] = exposeService.mock.calls[0] as unknown as [
      Record<string, unknown>,
      { timeoutMs: number },
    ];
    expect(request).toEqual({
      workspaceScope: WORKSPACE,
      sandbox: SANDBOX,
      name: 'web',
      targetPort: 3000,
      domain: true,
      authorizationMode: 1,
      requestId: 'req-1',
    });
    expect(options).toEqual({ timeoutMs: 15_000 });
    expect(view).toEqual({
      sandbox: SANDBOX,
      sandboxId: 'sbx-1',
      name: 'web',
      targetPort: 3000,
      hostname: 'default--agent--web.example',
      port: 8080,
    });
  });

  // #321 — gateway 0.1.10 with service routing and no public application
  // address returns an EMPTY applicationUrl and puts the routed host in
  // `url`/`gatewayUrl`; the projection must use it, but never when it is
  // the gateway's own address (the `domain: false` shape).
  it('a 0.1.10 gateway-routed response (empty applicationUrl, url set) is usable', async () => {
    const exposeService = vi.fn().mockResolvedValue(
      rawServiceResponse(rawEndpoint(), '', {
        url: 'https://default--agent--web.openshell.localhost:18081/',
        gatewayUrl: 'https://default--agent--web.openshell.localhost:18081/',
      }),
    );
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { exposeService } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const view = await gateway.exposeService({
      sandbox: SANDBOX,
      name: 'web',
      targetPort: 3000,
      requestId: 'req-1',
    });

    expect(view).toEqual({
      sandbox: SANDBOX,
      sandboxId: 'sbx-1',
      name: 'web',
      targetPort: 3000,
      hostname: 'default--agent--web.openshell.localhost',
      port: 18081,
    });
  });

  it('applicationUrl still wins over url when both are usable', async () => {
    const exposeService = vi.fn().mockResolvedValue(
      rawServiceResponse(rawEndpoint(), 'https://public.example:8443', {
        url: 'https://routed.openshell.localhost:18081',
      }),
    );
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { exposeService } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const view = await gateway.exposeService({
      sandbox: SANDBOX,
      name: 'web',
      targetPort: 3000,
      requestId: 'req-1',
    });

    expect(view?.hostname).toBe('public.example');
    expect(view?.port).toBe(8443);
  });

  it("skips a candidate on the gateway's own host and uses the next one", async () => {
    const exposeService = vi.fn().mockResolvedValue(
      rawServiceResponse(rawEndpoint(), GATEWAY_URL, {
        url: 'https://default--agent--web.openshell.localhost:18081',
        gatewayUrl: GATEWAY_URL,
      }),
    );
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { exposeService } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const view = await gateway.exposeService({
      sandbox: SANDBOX,
      name: 'web',
      targetPort: 3000,
      requestId: 'req-1',
    });

    expect(view?.hostname).toBe('default--agent--web.openshell.localhost');
  });

  it('an unparsable url falls through to gatewayUrl', async () => {
    const exposeService = vi.fn().mockResolvedValue(
      rawServiceResponse(rawEndpoint(), '', {
        url: 'not a url',
        gatewayUrl: 'https://default--agent--web.openshell.localhost:18081',
      }),
    );
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { exposeService } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const view = await gateway.exposeService({
      sandbox: SANDBOX,
      name: 'web',
      targetPort: 3000,
      requestId: 'req-1',
    });

    expect(view?.hostname).toBe('default--agent--web.openshell.localhost');
  });

  it('every candidate on the gateway host stays unusable (domain:false shape)', async () => {
    const exposeService = vi
      .fn()
      .mockResolvedValue(rawServiceResponse(rawEndpoint(), '', { url: GATEWAY_URL }));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { exposeService } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const view = await gateway.exposeService({
      sandbox: SANDBOX,
      name: 'web',
      targetPort: 3000,
      requestId: 'req-1',
    });

    expect(view?.hostname).toBe('');
    expect(view?.port).toBeNull();
  });

  it('an absent endpoint projects an unusable view (never cached by the caller)', async () => {
    const exposeService = vi.fn().mockResolvedValue(rawServiceResponse(undefined, 'https://x:1'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { exposeService } },
    } as never);
    const gateway = await createGatewayClient(configFixture());
    const view = await gateway.exposeService({
      sandbox: SANDBOX,
      name: 'web',
      targetPort: 3000,
      requestId: 'req-1',
    });
    expect(view).toEqual({
      sandbox: SANDBOX,
      sandboxId: '',
      name: 'web',
      targetPort: 3000,
      hostname: '',
      port: null,
    });
  });

  it('listServices pages by token, filters by sandbox, skips an absent endpoint and splits applicationUrl', async () => {
    const listServices = vi
      .fn()
      .mockResolvedValueOnce({
        services: [
          rawServiceResponse(rawEndpoint(), 'https://default--agent--web.example:8443'),
          rawServiceResponse(undefined, 'https://ignored.example'),
          rawServiceResponse(rawEndpoint({ sandboxId: 'sbx-2', name: 'bad' }), 'not a url'),
        ],
        nextPageToken: 'p2',
      })
      .mockResolvedValueOnce({
        services: [rawServiceResponse(rawEndpoint({ name: 'other' }), '')],
        nextPageToken: '',
      });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { listServices } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const views = await gateway.listServices(SANDBOX);

    expect(listServices).toHaveBeenCalledTimes(2);
    const [firstRequest, firstOptions] = listServices.mock.calls[0] as unknown as [
      Record<string, unknown>,
      { timeoutMs: number },
    ];
    const [secondRequest] = listServices.mock.calls[1] as unknown as [Record<string, unknown>];
    expect(firstRequest).toEqual({
      pageSize: 0,
      pageToken: '',
      sandbox: SANDBOX,
      workspaceScope: WORKSPACE,
    });
    expect(firstOptions).toEqual({ timeoutMs: 15_000 });
    expect(secondRequest).toMatchObject({ pageToken: 'p2' });
    expect(views).toEqual([
      {
        sandbox: SANDBOX,
        sandboxId: 'sbx-1',
        name: 'web',
        targetPort: 3000,
        hostname: 'default--agent--web.example',
        port: 8443,
      },
      // No usable address, only the gateway's own: unusable hostname
      // (#321; the gateway address is never dialled).
      {
        sandbox: SANDBOX,
        sandboxId: 'sbx-2',
        name: 'bad',
        targetPort: 3000,
        hostname: '',
        port: null,
      },
      {
        sandbox: SANDBOX,
        sandboxId: 'sbx-1',
        name: 'other',
        targetPort: 3000,
        hostname: '',
        port: null,
      },
    ]);
  });

  it('listServices is bounded by the page cap', async () => {
    let pages = 0;
    const listServices = vi.fn(async () => {
      pages += 1;
      return { services: [], nextPageToken: `page-${pages}` };
    });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { listServices } },
    } as never);
    const gateway = await createGatewayClient(configFixture());
    await expect(gateway.listServices(SANDBOX)).rejects.toThrow('exceeded 100 pages');
  });

  it('a gateway not_found propagates unchanged (the caller maps it)', async () => {
    const exposeService = vi.fn().mockRejectedValue(new SdkError('not_found', 'no sandbox'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { exposeService } },
    } as never);
    const gateway = await createGatewayClient(configFixture());
    await expect(
      gateway.exposeService({ sandbox: SANDBOX, name: 'web', targetPort: 1, requestId: 'r' }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

// #111 round-1 H1/H2/H3 — the pending network-rule facade: request shapes
// (workspaceScope, statusFilter, no requestId on the read), the
// deterministic decision ids (token-mixed), the bump-once retry with its
// fromConnect re-map, NOT_FOUND preservation, and the PolicyChunk → view
// mapping. `OpenShellClient.connect` is spied; `SdkError`/`errorCode` stay
// real, exactly like the #80/#86 describes above.
describe('#111 draft policy', () => {
  const WORKSPACE = 'default';
  const SANDBOX = 'agent-0123456789abc';
  const CHUNK = 'allow_github_com_80';
  const TOKEN = 'rt-live-token-1';
  const STALE_DRAFT_MESSAGE =
    'FAILED_PRECONDITION: review token does not match the fetched proposal; refetch and review again';

  function policyChunkFixture(): Record<string, unknown> {
    return {
      id: CHUNK,
      status: 'pending',
      ruleName: 'allow_github_com_80',
      proposedRule: {
        name: 'allow_github_com_80',
        endpoints: [
          {
            host: 'github.com',
            port: 0,
            protocol: 'rest',
            ports: [80, 443],
            advisorProposed: true,
            // #178 review fields (proto-honest): endpoint 1 is clean.
            // Round-1 F1: every field the facade reads is materialized
            // (the raw path decodes a full proto message — implicit
            // scalars arrive at their zero values, never undefined).
            allowedIps: [],
            enforcement: 1,
            tls: 0,
            access: 0,
            rules: [],
            denyRules: [],
            allowEncodedSlash: false,
            persistedQueries: '',
            graphqlPersistedQueries: {},
            graphqlMaxBodyBytes: 0,
            path: '',
            websocketCredentialRewrite: false,
            requestBodyCredentialRewrite: false,
            credentialSigning: '',
            signingService: '',
            signingRegion: '',
            jsonRpcMaxBodyBytes: 0,
            providerCredentialed: false,
            tokenGrantOwner: '',
          },
          {
            host: 'api.example.com',
            port: 8443,
            protocol: '',
            ports: [],
            advisorProposed: false,
            // Endpoint 2 carries non-default fields so the mapping asserts
            // verbatim copies (allowedIps) and enum-name mapping.
            allowedIps: ['10.0.0.0/8', 'fd00::/8'],
            enforcement: 2,
            tls: 1,
            access: 3,
            rules: [{ path: '/usr/bin/curl' }, { path: '/usr/bin/wget' }],
            denyRules: [],
            allowEncodedSlash: false,
            persistedQueries: '',
            graphqlPersistedQueries: {},
            graphqlMaxBodyBytes: 0,
            path: '',
            websocketCredentialRewrite: false,
            requestBodyCredentialRewrite: false,
            credentialSigning: '',
            signingService: '',
            signingRegion: '',
            jsonRpcMaxBodyBytes: 0,
            providerCredentialed: false,
            tokenGrantOwner: '',
          },
        ],
        binaries: [{ path: '/usr/bin/curl' }],
      },
      binary: '/usr/bin/curl',
      stage: 'initial',
      supersedesChunkId: '',
      rationale: 'Allow curl to reach github.com.',
      securityNotes: '',
      validationResult: 'prover: no new findings',
      rejectionReason: '',
      applicationError: '',
      hitCount: 2,
      firstSeenTime: { seconds: 0n, nanos: 500_000_000 },
      lastSeenTime: undefined,
      reviewToken: TOKEN,
      confidence: 0,
      denialSummaryIds: [],
      draftVersion: 7n,
    };
  }

  it('getDraftPolicy sends workspaceScope + statusFilter and NO requestId', async () => {
    const getDraftPolicy = vi.fn().mockResolvedValue({
      chunks: [],
      rollingSummary: 'summary',
      draftVersion: 9n,
    });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { getDraftPolicy } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await gateway.getDraftPolicy(SANDBOX, { statusFilter: 'pending' });
    expect(getDraftPolicy).toHaveBeenCalledTimes(1);
    const body = getDraftPolicy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body.sandbox).toBe(SANDBOX);
    expect(body.statusFilter).toBe('pending');
    expect(body.workspaceScope).toEqual({
      selection: { case: 'workspace', value: WORKSPACE },
    });
    // The proto request has no requestId field (openshell_pb.d.ts:7068-7085).
    expect('requestId' in body).toBe(false);

    // The default statusFilter is 'pending' too.
    await gateway.getDraftPolicy(SANDBOX);
    const defaulted = getDraftPolicy.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(defaulted.statusFilter).toBe('pending');
  });

  it('approveDraftChunk sends the review token and the deterministic approve id', async () => {
    const approveDraftChunk = vi.fn().mockResolvedValue({ policyVersion: 3, policyHash: 'hash-3' });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { approveDraftChunk } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const result = await gateway.approveDraftChunk(SANDBOX, CHUNK, TOKEN);
    expect(result).toEqual({ policyVersion: 3, policyHash: 'hash-3' });
    expect(approveDraftChunk).toHaveBeenCalledTimes(1);
    const body = approveDraftChunk.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body.sandbox).toBe(SANDBOX);
    expect(body.chunkId).toBe(CHUNK);
    expect(body.reviewToken).toBe(TOKEN);
    expect(body.workspaceScope).toEqual({
      selection: { case: 'workspace', value: WORKSPACE },
    });
    expect(body.requestId).toBe(
      deterministicChunkDecisionRequestId(WORKSPACE, SANDBOX, CHUNK, 'approve', TOKEN),
    );
  });

  it('rejectDraftChunk sends the reject id and NO reviewToken field', async () => {
    const rejectDraftChunk = vi.fn().mockResolvedValue({});
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { rejectDraftChunk } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await gateway.rejectDraftChunk(SANDBOX, CHUNK, 'not needed', TOKEN);
    const body = rejectDraftChunk.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body.chunkId).toBe(CHUNK);
    expect(body.reason).toBe('not needed');
    // The reject proto has no token field (openshell_pb.d.ts:7194-7225).
    expect('reviewToken' in body).toBe(false);
    expect(body.requestId).toBe(
      deterministicChunkDecisionRequestId(WORKSPACE, SANDBOX, CHUNK, 'reject', TOKEN),
    );

    // The reason defaults to '' (the proto string field).
    await gateway.rejectDraftChunk(SANDBOX, CHUNK, undefined, TOKEN);
    const defaulted = rejectDraftChunk.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(defaulted.reason).toBe('');
  });

  it('decision ids are stable, differ per decision and differ per review token', () => {
    const approve = deterministicChunkDecisionRequestId(
      WORKSPACE,
      SANDBOX,
      CHUNK,
      'approve',
      TOKEN,
    );
    expect(deterministicChunkDecisionRequestId(WORKSPACE, SANDBOX, CHUNK, 'approve', TOKEN)).toBe(
      approve,
    );
    expect(
      deterministicChunkDecisionRequestId(WORKSPACE, SANDBOX, CHUNK, 'reject', TOKEN),
    ).not.toBe(approve);
    // The token is the live-inputs digest: a fresh token after a recreate is
    // new intent, not a replay of the old success.
    expect(
      deterministicChunkDecisionRequestId(WORKSPACE, SANDBOX, CHUNK, 'approve', 'rt-fresh'),
    ).not.toBe(approve);
    // UUIDv5 shape + dice-variant bits.
    expect(approve).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('bumps once on an uncertain outcome; the retry id is random and the retry failure stays string-coded', async () => {
    const approveDraftChunk = vi
      .fn()
      .mockRejectedValueOnce(new SdkError('rpc', UNCERTAIN_MESSAGE))
      .mockRejectedValueOnce(new Error('retry blew up'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { approveDraftChunk } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const caught = await gateway.approveDraftChunk(SANDBOX, CHUNK, TOKEN).catch((e: unknown) => e);
    expect(approveDraftChunk).toHaveBeenCalledTimes(2);
    const firstBody = approveDraftChunk.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    const secondBody = approveDraftChunk.mock.calls[1]?.[0] as Record<string, unknown> | undefined;
    const firstId = firstBody?.requestId;
    const secondId = secondBody?.requestId;
    expect(firstId).toBe(
      deterministicChunkDecisionRequestId(WORKSPACE, SANDBOX, CHUNK, 'approve', TOKEN),
    );
    expect(secondId).not.toBe(firstId);
    expect(String(secondId)).toMatch(/^[0-9a-f-]{36}$/);
    // A non-SdkError retry rejection is re-mapped through fromConnect, so the
    // route's stale/rpc discrimination keeps a STRING code.
    expect(caught).toBeInstanceOf(SdkError);
    expect(errorCode(caught)).toBe('rpc');
  });

  it('rejectDraftChunk bumps once on an uncertain outcome and retries with a random id (round-2 N1)', async () => {
    const rejectDraftChunk = vi
      .fn()
      .mockRejectedValueOnce(new SdkError('rpc', UNCERTAIN_MESSAGE))
      .mockResolvedValueOnce({});
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { rejectDraftChunk } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    await expect(
      gateway.rejectDraftChunk(SANDBOX, CHUNK, 'denied by the owner', TOKEN),
    ).resolves.toBeUndefined();
    expect(rejectDraftChunk).toHaveBeenCalledTimes(2);
    const firstBody = rejectDraftChunk.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    const secondBody = rejectDraftChunk.mock.calls[1]?.[0] as Record<string, unknown> | undefined;
    expect(firstBody?.requestId).toBe(
      deterministicChunkDecisionRequestId(WORKSPACE, SANDBOX, CHUNK, 'reject', TOKEN),
    );
    expect(secondBody?.requestId).not.toBe(firstBody?.requestId);
    expect(String(secondBody?.requestId)).toMatch(/^[0-9a-f-]{36}$/);
    // The reject request stays token-free even on the retry.
    expect('reviewToken' in (secondBody ?? {})).toBe(false);
    expect(secondBody?.reason).toBe('denied by the owner');
  });

  it('preserves NOT_FOUND as errorCode not_found', async () => {
    const getDraftPolicy = vi.fn().mockRejectedValue(new SdkError('not_found', 'sandbox gone'));
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { getDraftPolicy } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const caught = await gateway.getDraftPolicy(SANDBOX).catch((e: unknown) => e);
    expect(errorCode(caught)).toBe('not_found');
  });

  it('maps a PolicyChunk field-for-field: ports expansion, advisor origin, ISO timestamps, no draftVersion', async () => {
    const getDraftPolicy = vi.fn().mockResolvedValue({
      chunks: [policyChunkFixture()],
      rollingSummary: 'rolling',
      draftVersion: 7n,
      lastAnalyzedTime: { seconds: 0n },
    });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { getDraftPolicy } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const view = await gateway.getDraftPolicy(SANDBOX);
    expect(Object.keys(view).sort()).toEqual(['chunks', 'rollingSummary']);
    expect(view.rollingSummary).toBe('rolling');
    const chunk = view.chunks[0];
    expect(chunk).toBeDefined();
    if (chunk === undefined) return;

    // ports[] non-empty wins over the single port: one entry per port,
    // protocol copied; the ports-empty endpoint falls back to `port`.
    // #178: the five review fields ride EVERY expanded entry, built fresh
    // per entry (enums mapped to proto value NAMES, rules as the count,
    // allowedIps verbatim); round-1 F1 adds `unapprovableExtras` (the
    // populated-outside-the-shape names — empty for these proto-honest
    // fixtures, which populate nothing outside the shape).
    expect(chunk.endpoints).toEqual([
      {
        host: 'github.com',
        port: 80,
        protocol: 'rest',
        allowedIps: [],
        enforcement: 'ENFORCE',
        tls: 'UNSPECIFIED',
        access: 'UNSPECIFIED',
        rules: 0,
        unapprovableExtras: [],
      },
      {
        host: 'github.com',
        port: 443,
        protocol: 'rest',
        allowedIps: [],
        enforcement: 'ENFORCE',
        tls: 'UNSPECIFIED',
        access: 'UNSPECIFIED',
        rules: 0,
        unapprovableExtras: [],
      },
      {
        host: 'api.example.com',
        port: 8443,
        protocol: '',
        allowedIps: ['10.0.0.0/8', 'fd00::/8'],
        enforcement: 'AUDIT',
        tls: 'SKIP',
        access: 'FULL',
        rules: 2,
        unapprovableExtras: [],
      },
    ]);
    expect(chunk.origin).toBe('advisor');
    expect(chunk.firstSeen).toBe(new Date(500).toISOString());
    expect(chunk.lastSeen).toBeNull();
    expect(chunk.reviewToken).toBe(TOKEN);
    expect('draftVersion' in chunk).toBe(false);
    expect('confidence' in chunk).toBe(false);
    expect('denialSummaryIds' in chunk).toBe(false);
  });

  it('isStaleDraftDecision: the recorded message, any connectCode 9, never a plain rpc error', () => {
    expect(isStaleDraftDecision(new SdkError('rpc', STALE_DRAFT_MESSAGE))).toBe(true);
    // Decided-meanwhile: FAILED_PRECONDITION (9) with a DIFFERENT message.
    expect(
      isStaleDraftDecision(new SdkError('rpc', 'chunk already decided', { connectCode: 9 })),
    ).toBe(true);
    // The `[code]`-prefixed plain-Error path keeps the message match.
    expect(isStaleDraftDecision(new Error(`[rpc] ${STALE_DRAFT_MESSAGE}`))).toBe(true);
    // A plain rpc failure, and a non-FailedPrecondition code, are not stale.
    expect(isStaleDraftDecision(new SdkError('rpc', 'gateway down'))).toBe(false);
    expect(isStaleDraftDecision(new SdkError('rpc', 'internal', { connectCode: 13 }))).toBe(false);
  });
  // #178 — per-field enum-name mapping (the `unknown phase code`
  // precedent): a newer gateway code maps to `unknown_<code>` and fails
  // the refusal criteria CLOSED.
  function draftPolicyChunkWithEndpoint(
    endpoint: Record<string, unknown>,
  ): Record<string, unknown> {
    const base = policyChunkFixture() as {
      proposedRule: Record<string, unknown>;
    };
    return {
      ...base,
      proposedRule: { ...base.proposedRule, endpoints: [endpoint] },
    };
  }

  const ENDPOINT_BASE = {
    host: 'github.com',
    port: 443,
    protocol: '',
    ports: [] as number[],
    advisorProposed: false,
    allowedIps: [] as string[],
    enforcement: 1,
    tls: 0,
    access: 0,
    rules: [] as Array<{ path: string }>,
    // Round-1 F1: every field the facade reads is materialized (the raw
    // path decodes a full proto message — implicit scalars arrive at
    // their zero values, never undefined).
    denyRules: [] as Array<{ path: string }>,
    allowEncodedSlash: false,
    persistedQueries: '',
    graphqlPersistedQueries: {},
    graphqlMaxBodyBytes: 0,
    path: '',
    websocketCredentialRewrite: false,
    requestBodyCredentialRewrite: false,
    credentialSigning: '',
    signingService: '',
    signingRegion: '',
    jsonRpcMaxBodyBytes: 0,
    providerCredentialed: false,
    tokenGrantOwner: '',
  };

  async function mapSingleEndpoint(endpoint: Record<string, unknown>) {
    const getDraftPolicy = vi.fn().mockResolvedValue({
      chunks: [draftPolicyChunkWithEndpoint(endpoint)],
      rollingSummary: '',
    });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { getDraftPolicy } },
    } as never);
    const gateway = await createGatewayClient(configFixture());
    const view = await gateway.getDraftPolicy(SANDBOX);
    return view.chunks[0]?.endpoints[0];
  }

  it.each([
    [0, 'UNSPECIFIED'],
    [1, 'ENFORCE'],
    [2, 'AUDIT'],
    [99, 'unknown_99'],
  ] as const)('enforcement %i maps to %s (fail-closed fallback)', async (code, name) => {
    const endpoint = await mapSingleEndpoint({ ...ENDPOINT_BASE, enforcement: code });
    expect(endpoint?.enforcement).toBe(name);
  });

  it.each([
    [0, 'UNSPECIFIED'],
    [1, 'SKIP'],
  ] as const)('tls %i maps to %s', async (code, name) => {
    const endpoint = await mapSingleEndpoint({ ...ENDPOINT_BASE, tls: code });
    expect(endpoint?.tls).toBe(name);
  });

  it.each([
    [0, 'UNSPECIFIED'],
    [3, 'FULL'],
  ] as const)('access %i maps to %s', async (code, name) => {
    const endpoint = await mapSingleEndpoint({ ...ENDPOINT_BASE, access: code });
    expect(endpoint?.access).toBe(name);
  });

  it('rules map to their count and allowedIps copy verbatim', async () => {
    const endpoint = await mapSingleEndpoint({
      ...ENDPOINT_BASE,
      allowedIps: ['10.0.0.0/8'],
      rules: [{ path: '/a' }, { path: '/b' }],
    });
    expect(endpoint?.rules).toBe(2);
    expect(endpoint?.allowedIps).toEqual(['10.0.0.0/8']);
  });

  it('ports-precedence maps one expanded entry with the review fields', async () => {
    const endpoint = await mapSingleEndpoint({
      ...ENDPOINT_BASE,
      port: 0,
      ports: [80, 443],
    });
    expect(endpoint).toEqual({
      host: 'github.com',
      port: 80,
      protocol: '',
      allowedIps: [],
      enforcement: 'ENFORCE',
      tls: 'UNSPECIFIED',
      access: 'UNSPECIFIED',
      rules: 0,
      unapprovableExtras: [],
    });
  });

  // Round-1 F1: populated fields outside the composer's emitted shape are
  // projected as NAMES (proto field order) for the route's allowlist
  // verdict — the fields themselves stay unprojected.
  it('unapprovableExtras names every populated field outside the composer shape, in proto field order', async () => {
    const endpoint = await mapSingleEndpoint({
      ...ENDPOINT_BASE,
      denyRules: [{ path: '/x' }],
      path: '/repos/**',
      credentialSigning: 'sigv4',
      credentialBinding: { provider: 'm8-maas' },
      allowUninspectedCredentials: true,
    });
    expect(endpoint?.unapprovableExtras).toEqual([
      'denyRules',
      'path',
      'credentialSigning',
      'credentialBinding',
      'allowUninspectedCredentials',
    ]);
  });

  it('a composer-clean endpoint projects unapprovableExtras [] (round-1 F1: clean stays approvable)', async () => {
    const endpoint = await mapSingleEndpoint({ ...ENDPOINT_BASE });
    expect(endpoint?.unapprovableExtras).toEqual([]);
  });
});

describe('#93 getDraftHistory', () => {
  const WORKSPACE = 'default';
  const SANDBOX = 'agent-0123456789abc';

  it('maps entries to ISO eventTime + eventType/description/chunkId and sends workspaceScope', async () => {
    const getDraftHistory = vi.fn().mockResolvedValue({
      entries: [
        {
          eventTime: { seconds: 1_790_000_000n, nanos: 500_000_000 },
          eventType: 'approved',
          description: 'Approved by user-1',
          chunkId: 'allow_github_com_80',
        },
        {
          // A gateway-side record with no timestamp maps to null (the
          // route renders '—').
          eventTime: undefined,
          eventType: 'denial_detected',
          description: 'Draft created',
          chunkId: 'allow_github_com_80',
        },
      ],
    });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { getDraftHistory } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    const entries = await gateway.getDraftHistory(SANDBOX);

    expect(getDraftHistory).toHaveBeenCalledTimes(1);
    const body = getDraftHistory.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body.sandbox).toBe(SANDBOX);
    expect(body.workspaceScope).toEqual({ selection: { case: 'workspace', value: WORKSPACE } });
    // History reads carry no requestId (the proto has none; reads are
    // idempotent).
    expect('requestId' in body).toBe(false);

    expect(entries).toEqual([
      {
        eventTime: '2026-09-21T14:13:20.500Z',
        eventType: 'approved',
        description: 'Approved by user-1',
        chunkId: 'allow_github_com_80',
      },
      {
        eventTime: null,
        eventType: 'denial_detected',
        description: 'Draft created',
        chunkId: 'allow_github_com_80',
      },
    ]);
  });

  it('empty history -> []', async () => {
    const getDraftHistory = vi.fn().mockResolvedValue({ entries: [] });
    vi.spyOn(OpenShellClient, 'connect').mockResolvedValue({
      sandbox: { raw: { getDraftHistory } },
    } as never);
    const gateway = await createGatewayClient(configFixture());

    expect(await gateway.getDraftHistory(SANDBOX)).toEqual([]);
  });
});
