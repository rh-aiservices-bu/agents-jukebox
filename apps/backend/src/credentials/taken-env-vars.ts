// #343 (M30 30.2) — every env-var name already taken on one agent, with
// its source. One composition so a later item (a shared provider, a
// token-service connection) adds a source by adding one block here instead
// of writing a second check. Pure: no I/O, no gateway read — the caller
// supplies the live profile list, the attached shared providers and the
// credential rows it already holds.
import {
  GITHUB_TOKEN_ENV,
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
  | { readonly kind: 'shared-provider'; readonly providerName: string }
  | { readonly kind: 'channel' }
  | { readonly kind: 'github' }
  | { readonly kind: 'credential'; readonly credentialName: string };

/** One shared provider attached to the agent (#342): it supplies exactly
 *  its `envVar`. */
export interface AttachedSharedProvider {
  readonly providerName: string;
  readonly envVar: string;
}

export interface TakenEnvVarsInput {
  harness: Harness;
  /** config.providers[harness]; '' = no platform provider attached. */
  platformProviderName: string;
  /** gateway.listPlatformProfiles(); [] when no platform provider is attached. */
  liveProfiles: readonly ProfileLive[];
  /** Shared providers attached to the agent (#342): each supplies exactly
   *  its `envVar`. The credential create reads them from the registry
   *  store; the shared-provider attachment guard passes `[]` (its
   *  candidate set replaces every attachment) and compares the candidates
   *  pairwise. */
  sharedProviders: readonly AttachedSharedProvider[];
  /** store.list(agentId) rows (name + envVar only). */
  existingCredentials: readonly { readonly name: string; readonly envVar: string }[];
  /** The agent's harness catalog row declares `chat` (isChatCatalogDeclared). */
  channelReserved: boolean;
  /** #638 — the deployment configured a GitHub App: the agent carries the
   *  `aj-github-<agentId>` provider slot which injects GITHUB_TOKEN. */
  githubReserved?: boolean;
}

/**
 * Every env-var name already taken on one agent, with its source.
 * Precedence when several sources name the same variable (highest first):
 * credential > shared-provider > harness > platform-provider > channel.
 * The sources are written lowest first so a later write wins: a row that
 * already exists is never masked by a committed key, and the refusal names
 * the existing credential; inside the platform block a harness name keeps
 * its harness sentence. Later items add a source by adding one block here.
 */
export function takenEnvVars(input: TakenEnvVarsInput): ReadonlyMap<string, TakenEnvVarSource> {
  const taken = new Map<string, TakenEnvVarSource>();
  // Lowest precedence: the session channel's provider-injected placeholder
  // key, only on a harness whose catalog row declares chat.
  if (input.channelReserved) {
    taken.set(SESSION_CHANNEL_TOKEN_ENV, { kind: 'channel' });
  }
  // #638 — the agent's GitHub provider slot (only when the deployment
  // configured an App): the name is taken so a credential create cannot
  // shadow it.
  if (input.githubReserved === true) {
    taken.set(GITHUB_TOKEN_ENV, { kind: 'github' });
  }
  // Next: the platform provider's set, computed by the one authority
  // (`effectivePlatformEnv`; empty when no provider is attached). A
  // harness-consumed name keeps its harness sentence when a live profile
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
  // Shared providers attached to the agent (#342): each supplies its own
  // variable.
  for (const provider of input.sharedProviders) {
    taken.set(provider.envVar, {
      kind: 'shared-provider',
      providerName: provider.providerName,
    });
  }
  // Highest precedence: rows this agent already relays (live rows only, so
  // deleting a credential frees its variable). A row that predates the
  // guard is never masked by a committed platform/harness key: the refusal
  // names the existing credential.
  for (const credential of input.existingCredentials) {
    taken.set(credential.envVar, { kind: 'credential', credentialName: credential.name });
  }
  return taken;
}
