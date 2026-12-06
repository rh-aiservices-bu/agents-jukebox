// #334 — the effective platform-provider env keys for one credential
// create: the committed HARNESS_PLATFORM_ENV row (the authority) unioned
// with the live profile whose id equals the configured provider name
// (additive defense). A custom LAUNCH_PROVIDER_<H> need not match a
// committed profile id, and a missing live profile is not an error. The
// #394 harness-consumed row is unioned in the same set (it also applies
// only when a platform provider is attached). The caller skips the
// gateway read when the provider name is empty; an empty name means "no
// platform provider attached" and yields no keys.
import { HARNESS_CONSUMED_ENV, HARNESS_PLATFORM_ENV, type Harness } from '@agents-jukebox/shared';

import type { ProfileLive } from '../gateway/client.js';

export function effectivePlatformEnv(input: {
  harness: Harness;
  /** config.providers[harness]; '' = no platform provider attached. */
  providerName: string;
  /** gateway.listPlatformProfiles(); ignored when providerName is ''. */
  liveProfiles: readonly ProfileLive[];
}): ReadonlySet<string> {
  if (input.providerName === '') {
    return new Set();
  }
  const keys = new Set<string>([
    ...HARNESS_PLATFORM_ENV[input.harness],
    ...HARNESS_CONSUMED_ENV[input.harness],
  ]);
  const live = input.liveProfiles.find((profile) => profile.id === input.providerName);
  for (const credential of live?.credentials ?? []) {
    for (const envVar of credential.envVars) {
      keys.add(envVar);
    }
  }
  return keys;
}
