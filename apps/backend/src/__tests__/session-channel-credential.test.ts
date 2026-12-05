// #353 — channel credential provisioning: create, reuse by generation,
// rotation and the fail-closed path. A fake gateway records the call order;
// the key store is in memory. No secret may appear in a log line.

import { createHash } from 'node:crypto';
import { SESSION_CHANNEL_BINARIES, SESSION_CHANNEL_TOKEN_ENV } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';
import type { ChannelKeyRow } from '../db/stores/channel-key-store.js';
import {
  type ChannelKeyStore,
  channelProviderName,
  channelProviderProfile,
  ensureChannelCredential,
} from '../sessions/channel-credential.js';
import { TEST_PUBLIC_URL } from './helpers/auth.js';
import { createFakeCredentialGateway, type FakeCredentialGateway } from './helpers/credentials.js';

const AGENT_ID = 'a0000000-0000-4000-8000-000000000001';
const AGENT = { id: AGENT_ID, name: 'test-agent', generation: 1 };
const PROVIDER = channelProviderName(AGENT_ID);

function createKeyStore(initial?: ChannelKeyRow): ChannelKeyStore & { row?: ChannelKeyRow } {
  const store = {
    row: initial,
    async get(agentId: string): Promise<ChannelKeyRow | undefined> {
      return store.row?.agentId === agentId ? store.row : undefined;
    },
    async upsert(input: {
      agentId: string;
      keySha256: string;
      generation: number;
    }): Promise<ChannelKeyRow> {
      store.row = {
        ...input,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      return store.row;
    },
  };
  return store;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function calls(gateway: FakeCredentialGateway): string[] {
  return gateway.calls.map((call) => call.op);
}

describe('session channel credential', () => {
  it('builds the ADR-016 profile shape from AUTH_PUBLIC_URL', () => {
    const profile = channelProviderProfile(AGENT, TEST_PUBLIC_URL);
    expect(profile.id).toBe(PROVIDER);
    expect(profile.inferenceCapable).toBe(false);
    expect(profile.credentials[0]?.envVars).toEqual([SESSION_CHANNEL_TOKEN_ENV]);
    expect(profile.credentials[0]?.authStyle).toBe('bearer');
    expect(profile.credentials[0]?.headerName).toBe('authorization');
    expect(profile.endpoints[0]).toMatchObject({
      host: 'console.test',
      port: 443,
      protocol: 'websocket',
      path: '/agent-channel/**',
    });
    expect(profile.binaries.map((binary) => binary.path)).toEqual([...SESSION_CHANNEL_BINARIES]);
    expect(profile.binaries.map((binary) => binary.path)).not.toContain('/usr/local/bin/opencode');
  });

  it('first create imports the profile, creates the provider and stores only the hash', async () => {
    const gateway = createFakeCredentialGateway();
    const keyStore = createKeyStore();
    await expect(
      ensureChannelCredential(
        { gateway, keyStore, publicOrigin: TEST_PUBLIC_URL },
        { ...AGENT, generation: 1 },
      ),
    ).resolves.toBe(PROVIDER);
    expect(calls(gateway)).toEqual([
      'listPlatformProfiles',
      'importPlatformProfiles',
      'createProvider',
    ]);
    const provider = gateway.creates[0];
    expect(provider?.name).toBe(PROVIDER);
    expect(provider?.type).toBe(PROVIDER);
    expect(provider?.profileWorkspace).toBe('');
    const secret = provider?.credentials[SESSION_CHANNEL_TOKEN_ENV];
    expect(typeof secret).toBe('string');
    expect(secret).not.toBe('');
    expect(keyStore.row).toMatchObject({ agentId: AGENT_ID, generation: 1 });
    expect(keyStore.row?.keySha256).toBe(sha256(secret as string));
    expect(keyStore.row?.keySha256).not.toContain(secret as string);
  });

  it('a start with the same generation makes no gateway call', async () => {
    const gateway = createFakeCredentialGateway();
    const keyStore = createKeyStore({
      agentId: AGENT_ID,
      keySha256: sha256('existing'),
      generation: 1,
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z',
    });
    await expect(
      ensureChannelCredential(
        { gateway, keyStore, publicOrigin: TEST_PUBLIC_URL },
        { ...AGENT, generation: 1 },
      ),
    ).resolves.toBe(PROVIDER);
    expect(gateway.calls).toEqual([]);
  });

  it('a recreate updates the profile, rotates the provider and bumps the generation', async () => {
    const gateway = createFakeCredentialGateway();
    gateway.liveProfiles.push({
      ...channelProviderProfile(AGENT, TEST_PUBLIC_URL),
      resourceVersion: 7n,
    });
    const keyStore = createKeyStore({
      agentId: AGENT_ID,
      keySha256: sha256('old-secret'),
      generation: 1,
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z',
    });
    await expect(
      ensureChannelCredential(
        { gateway, keyStore, publicOrigin: TEST_PUBLIC_URL },
        { ...AGENT, generation: 2 },
      ),
    ).resolves.toBe(PROVIDER);
    expect(calls(gateway)).toEqual([
      'listPlatformProfiles',
      'updatePlatformProfile',
      'deleteProvider',
      'createProvider',
    ]);
    expect(gateway.updates[0]?.resourceVersion).toBe(7n);
    expect(keyStore.row?.generation).toBe(2);
    expect(keyStore.row?.keySha256).not.toBe(sha256('old-secret'));
  });

  it('a failed rotation keeps the old row, logs a fixed code and never leaks the value', async () => {
    const logs: string[] = [];
    const gateway = createFakeCredentialGateway({ failCreateProvider: true });
    gateway.liveProfiles.push({
      ...channelProviderProfile(AGENT, TEST_PUBLIC_URL),
      resourceVersion: 3n,
    });
    const keyStore = createKeyStore({
      agentId: AGENT_ID,
      keySha256: sha256('old-secret'),
      generation: 1,
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z',
    });
    await expect(
      ensureChannelCredential(
        {
          gateway,
          keyStore,
          publicOrigin: TEST_PUBLIC_URL,
          log: { warn: (obj, msg) => logs.push(`${msg} ${obj.code}`) },
        },
        { ...AGENT, generation: 2 },
      ),
    ).rejects.toThrow();
    expect(keyStore.row?.generation).toBe(1);
    expect(keyStore.row?.keySha256).toBe(sha256('old-secret'));
    expect(logs.join('\n')).toContain('channel_credential_rotate_failed');
    expect(logs.join('\n')).not.toContain('old-secret');
    // The provider was deleted for the rotation; the create failed, so no
    // sandbox may launch with a dangling provider (the runtime answers 502).
    expect(gateway.providerDeletes).toEqual([PROVIDER]);
  });
});
