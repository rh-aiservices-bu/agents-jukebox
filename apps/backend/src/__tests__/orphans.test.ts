// #353 — the orphan sweep must treat a leftover channel provider/profile
// (`aj-channel-<uuid>`) like a relayed credential's (`aj-<uuid>`), while
// never touching a name outside either pattern.

import { describe, expect, it } from 'vitest';

import { relayExclusionSet, selectOrphanedRelayNames } from '../ops/orphans.js';

const AGENT = 'a0000000-0000-4000-8000-000000000001';
const CHANNEL = `aj-channel-${AGENT}`;
const RELAY = 'aj-11111111-1111-4111-8111-111111111111';

describe('orphan selection (#353)', () => {
  it('selects a channel provider/profile absent from the row set', () => {
    expect(
      selectOrphanedRelayNames(
        { providerNames: [CHANNEL, RELAY], profileIds: [CHANNEL] },
        new Set(),
      ),
    ).toEqual([CHANNEL, RELAY].sort());
  });

  it('keeps a live channel provider when its key row is in the exclusion set', () => {
    expect(
      selectOrphanedRelayNames(
        { providerNames: [CHANNEL], profileIds: [CHANNEL] },
        relayExclusionSet([], [CHANNEL]),
      ),
    ).toEqual([]);
  });

  it('ignores names outside both patterns', () => {
    expect(
      selectOrphanedRelayNames(
        { providerNames: ['github', 'm8-ocbox-opencode-maas', 'aj-channel-short'], profileIds: [] },
        new Set(),
      ),
    ).toEqual([]);
  });
});
