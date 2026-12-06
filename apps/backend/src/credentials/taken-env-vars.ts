// #343 (M30 30.2) — every env-var name already taken on one agent, with
// its source. One composition so a later item (a shared provider, a
// token-service connection) adds a source by adding one block here instead
// of writing a second check. Pure: no I/O, no gateway read — the caller
// supplies the live profile list and the credential rows it already holds.
import {
  HARNESS_CONSUMED_ENV,
  type Harness,
  SESSION_CHANNEL_TOKEN_ENV,
} from '@agents-jukebox/shared';

import type { ProfileLive } from '../gateway/client.js';
import { effectivePlatformEnv } from './platform-env.js';

/** Where a taken env-var name comes from. Names are non-secret. */
export type TakenEnvVarSource =
  | { readonly kind: 'harness'; readonly harness: Harness }
  | { readonly kind: 'platform-provider'; readonly providerName: string }
  | { readonly kind: 'channel' }
  | { readonly kind: 'credential'; readonly credentialName: string };

export interface TakenEnvVarsInput {
  harness: Harness;
  /** config.providers[harness]; '' = no platform provider attached. */
  platformProviderName: string;
  /** gateway.listPlatformProfiles(); [] when no platform provider is attached. */
  liveProfiles: readonly ProfileLive[];
  /** store.list(agentId) rows (name + envVar only). */
  existingCredentials: readonly { readonly name: string; readonly envVar: string }[];
  /** The agent's harness catalog row declares `chat` (isChatCatalogDeclared). */
  channelReserved: boolean;
}

/**
 * Every env-var name already taken on one agent, with its source.
 * Precedence when several sources name the same variable:
 * harness > platform-provider > channel > credential. Later items add a
 * source by adding one block here.
 */
export function takenEnvVars(input: TakenEnvVarsInput): ReadonlyMap<string, TakenEnvVarSource> {
  const taken = new Map<string, TakenEnvVarSource>();
  // Lowest precedence: rows this agent already relays (live rows only, so
  // deleting a credential frees its variable).
  for (const credential of input.existingCredentials) {
    taken.set(credential.envVar, { kind: 'credential', credentialName: credential.name });
  }
  // The session channel's provider-injected placeholder key, only on a
  // harness whose catalog row declares chat.
  if (input.channelReserved) {
    taken.set(SESSION_CHANNEL_TOKEN_ENV, { kind: 'channel' });
  }
  // Highest precedence: the platform provider's set, computed by the one
  // authority (`effectivePlatformEnv`; empty when no provider is attached).
  // A harness-consumed name keeps its harness sentence when a live profile
  // also declares it.
  const platformEnv = effectivePlatformEnv({
    harness: input.harness,
    providerName: input.platformProviderName,
    liveProfiles: input.liveProfiles,
  });
  for (const envVar of platformEnv) {
    taken.set(
      envVar,
      HARNESS_CONSUMED_ENV[input.harness].includes(envVar)
        ? { kind: 'harness', harness: input.harness }
        : { kind: 'platform-provider', providerName: input.platformProviderName },
    );
  }
  return taken;
}
