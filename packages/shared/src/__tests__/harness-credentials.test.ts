// #342 (M30 30.3) — the one pure derivation behind the shared-provider
// registration warning: `platformEnvConflicts` reads both committed tables
// (`HARNESS_PLATFORM_ENV`, `HARNESS_CONSUMED_ENV`) and returns the
// harnesses an env-var NAME collides with.
import { describe, expect, it } from 'vitest';

import {
  HARNESS_CONSUMED_ENV,
  HARNESS_PLATFORM_ENV,
  platformEnvConflicts,
} from '../harness-credentials.js';
import { HARNESS_NAMES } from '../index.js';

describe('platformEnvConflicts (#342)', () => {
  it('maps a platform-provider key to its harness', () => {
    expect(platformEnvConflicts('ANTHROPIC_AUTH_TOKEN')).toEqual(['ccbox']);
    expect(platformEnvConflicts('OPENCODE_API_KEY')).toEqual(['ocbox']);
    expect(platformEnvConflicts('AIAND_API_KEY')).toEqual(['ompbox']);
    // #378 — qcbox and hmbox both present the same MaaS key as OpenAI's.
    expect(platformEnvConflicts('OPENAI_API_KEY')).toEqual(['qcbox', 'hmbox']);
  });

  it('includes a harness-consumed name, not just the platform table', () => {
    // ccbox consumes ANTHROPIC_API_KEY for its own auth path (#394); no
    // platform profile declares it, so only the consumed table catches it.
    expect(platformEnvConflicts('ANTHROPIC_API_KEY')).toEqual(['ccbox']);
  });

  it('returns an empty list for a name neither table carries', () => {
    expect(platformEnvConflicts('MY_MAAS_KEY')).toEqual([]);
    expect(platformEnvConflicts('JUKEBOX_CHANNEL_TOKEN')).toEqual([]);
  });

  it('sees every entry of both committed tables', () => {
    // A guard for a future table row: the helper must be derived from both
    // tables, not a hand-written subset.
    for (const harness of HARNESS_NAMES) {
      for (const envVar of [...HARNESS_PLATFORM_ENV[harness], ...HARNESS_CONSUMED_ENV[harness]]) {
        expect(platformEnvConflicts(envVar)).toContain(harness);
      }
    }
  });
});
