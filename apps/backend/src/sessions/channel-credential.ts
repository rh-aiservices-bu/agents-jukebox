// Per-agent session-channel credential (#353, M23; ADR-016 § 3). The console
// mints one secret per agent generation, imports a platform profile that
// authorizes exactly the console host + `/agent-channel/**` for the session
// host binary, creates the OpenShell provider once, and stores only
// `sha256(secret)`. A start with the same generation makes no gateway call; a
// recreate rotates the provider and the key row.
//
// Invariants 3/6: the value is registered with the log scrubber before any
// gateway call that could log, sent once to `createProvider`, and released in
// `finally`. It never enters the create spec, a chart value, an env value the
// console composes or the database. Logs carry the agent id, provider name and
// a fixed code only.

import { createHash, randomBytes } from 'node:crypto';

import {
  consoleChannelHostname,
  consoleChannelPort,
  SESSION_CHANNEL_BINARIES,
  SESSION_CHANNEL_TOKEN_ENV,
} from '@agents-jukebox/shared';

import { registerSecret } from '../credentials/scrub.js';
import type { ChannelKeyRow } from '../db/stores/channel-key-store.js';
import {
  errorCode,
  type GatewayClient,
  NetworkAccessPreset,
  NetworkEnforcementMode,
  NetworkTlsMode,
  type ProfileInit,
  ProviderProfileCategory,
} from '../gateway/client.js';

/** `aj-channel-` + the agent uuid. `PROVIDER_PATTERN`-clean and distinct
 *  from `credentialProviderName` (`aj-<uuid>`) by construction. */
export const CHANNEL_PROVIDER_NAME_PATTERN = /^aj-channel-[0-9a-f-]{36}$/;

export function channelProviderName(agentId: string): string {
  return `aj-channel-${agentId}`;
}

export function channelSecretHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** The key row's bound store (the `bindSessionStores` shape). */
export interface ChannelKeyStore {
  get(agentId: string): Promise<ChannelKeyRow | undefined>;
  upsert(input: { agentId: string; keySha256: string; generation: number }): Promise<ChannelKeyRow>;
}

/** The gateway slice the credential owns (the app.ts Pick pattern). */
export type ChannelCredentialGateway = Pick<
  GatewayClient,
  | 'listPlatformProfiles'
  | 'importPlatformProfiles'
  | 'updatePlatformProfile'
  | 'createProvider'
  | 'deleteProvider'
  | 'deleteProviderProfile'
>;

export interface ChannelCredentialLog {
  warn(obj: { agentId: string; providerName: string; code: string }, msg: string): void;
}

export interface EnsureChannelCredentialDeps {
  gateway: ChannelCredentialGateway;
  keyStore: ChannelKeyStore;
  publicOrigin: string;
  log?: ChannelCredentialLog;
}

export interface ChannelAgent {
  id: string;
  name: string;
  generation: number;
}

/** Exact S18 shape (ADR-016 § 3): bearer over `authorization`, one websocket
 *  endpoint on the console host/port, the session-host binary only. */
export function channelProviderProfile(
  agent: Pick<ChannelAgent, 'id' | 'name'>,
  publicOrigin: string,
): ProfileInit {
  const host = consoleChannelHostname(publicOrigin);
  const port = consoleChannelPort(publicOrigin);
  if (host === undefined || port === undefined) {
    throw new Error('session channel: AUTH_PUBLIC_URL is not a valid origin');
  }
  const providerName = channelProviderName(agent.id);
  return {
    id: providerName,
    displayName: `agent channel ${agent.name}`,
    description: 'session channel credential (ADR-016)',
    category: ProviderProfileCategory.AGENT,
    credentials: [
      {
        name: 'api_key',
        description: '',
        envVars: [SESSION_CHANNEL_TOKEN_ENV],
        required: true,
        authStyle: 'bearer',
        headerName: 'authorization',
        queryParam: '',
        pathTemplate: '',
      },
    ],
    endpoints: [
      {
        host,
        port,
        protocol: 'websocket',
        path: '/agent-channel/**',
        access: NetworkAccessPreset.READ_WRITE,
        enforcement: NetworkEnforcementMode.ENFORCE,
        tls: NetworkTlsMode.UNSPECIFIED,
        allowUninspectedCredentials: false,
      },
    ],
    binaries: SESSION_CHANNEL_BINARIES.map((path) => ({ path })),
    inferenceCapable: false,
    discovery: { credentials: ['api_key'] },
  };
}

function errorDiagnostic(result: { diagnostics: { severity: string }[] }): boolean {
  return result.diagnostics.some((diagnostic) => diagnostic.severity === 'error');
}

/**
 * Ensures the agent's channel provider exists for `agent.generation`.
 * - same generation: return the provider name, no gateway call;
 * - first create: import (or update a leftover) profile, create the provider;
 * - recreate/new generation: update the profile in place, delete the old
 *   provider, create the new one, then upsert the hash.
 * Any failure leaves the old key row untouched and aborts the create; the
 * caller maps it to the runtime's typed 502. The secret is released in
 * `finally`.
 *
 * Gateway request ids (#145, 1000 per caller per 24 h): a first create makes
 * one import and one create (2 mutations); a recreate makes one profile
 * update, one provider delete and one create (3 mutations); a start with the
 * same generation makes none. A first create that collides with a leftover
 * provider adds one delete. Reads (`listPlatformProfiles`) are not mutations.
 */
export async function ensureChannelCredential(
  deps: EnsureChannelCredentialDeps,
  agent: ChannelAgent,
): Promise<string> {
  const providerName = channelProviderName(agent.id);
  const existing = await deps.keyStore.get(agent.id);
  if (existing !== undefined && existing.generation === agent.generation) {
    return providerName;
  }
  const rotating = existing !== undefined;
  const profile = channelProviderProfile(agent, deps.publicOrigin);
  const secret = randomBytes(32).toString('base64url');
  const release = registerSecret(secret);
  try {
    const live = await deps.gateway.listPlatformProfiles();
    const current = live.find((candidate) => candidate.id === providerName);
    if (current !== undefined) {
      const updated = await deps.gateway.updatePlatformProfile(
        providerName,
        profile,
        current.resourceVersion,
      );
      if (errorDiagnostic(updated) || updated.updated !== true) {
        throw new Error('session channel: the gateway did not apply the profile update');
      }
    } else {
      const imported = await deps.gateway.importPlatformProfiles([{ profile, source: 'console' }]);
      if (errorDiagnostic(imported) || imported.imported !== true) {
        throw new Error('session channel: the gateway did not import the profile');
      }
    }

    // A recreate's provider already exists and `createProvider` is
    // create-only; delete it first. A first create has no provider (an
    // `already_exists` answer means a leftover, so the retry deletes it).
    if (rotating) {
      await deps.gateway.deleteProvider(providerName);
    }
    const create = (): Promise<void> =>
      deps.gateway.createProvider({
        name: providerName,
        type: providerName,
        credentials: { [SESSION_CHANNEL_TOKEN_ENV]: secret },
        profileWorkspace: '',
      });
    try {
      await create();
    } catch (err) {
      if (errorCode(err) !== 'already_exists') {
        throw err;
      }
      await deps.gateway.deleteProvider(providerName);
      await create();
    }

    try {
      await deps.keyStore.upsert({
        agentId: agent.id,
        keySha256: channelSecretHash(secret),
        generation: agent.generation,
      });
    } catch (err) {
      // A provider without a row would hold a secret the console cannot
      // release; remove both best-effort before aborting.
      try {
        await deps.gateway.deleteProvider(providerName);
      } catch {
        // best effort
      }
      try {
        await deps.gateway.deleteProviderProfile(providerName);
      } catch {
        // best effort
      }
      throw err;
    }
    return providerName;
  } catch (err) {
    deps.log?.warn(
      {
        agentId: agent.id,
        providerName,
        code: rotating ? 'channel_credential_rotate_failed' : 'channel_credential_failed',
      },
      'session channel: credential provisioning failed; the create is aborted',
    );
    throw err;
  } finally {
    release();
  }
}
