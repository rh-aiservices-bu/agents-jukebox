// #176 — unit tests for the one-off orphan sweep's helpers: the pure
// selection (relay-pattern names without an `agent_credentials` or
// `shared_providers` row) and the provider→profile delete loop (names + SDK
// codes only, failures counted and never aborting). The CLI command that
// wires them is exercised by the operator runbook against a live gateway;
// this file is the pure contract.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_PROVIDER_NAME_PATTERN,
  credentialProviderName,
} from '../credentials/profiles.js';
import {
  deleteOrphanCandidates,
  type OrphanGateway,
  relayExclusionSet,
  selectOrphanedRelayNames,
} from './orphans.js';

interface FakeOrphanGateway {
  gateway: OrphanGateway;
  calls: string[];
}

/** Records every delete; throws a coded plain Error for one configured
 *  name/op (`errorCode` parses the `[code]` message prefix). */
function createFakeOrphanGateway(opts?: {
  failProvider?: string;
  failProfile?: string;
}): FakeOrphanGateway {
  const calls: string[] = [];
  return {
    calls,
    gateway: {
      async detachSandboxProvider() {
        throw new Error('the orphan sweep must never detach a provider (#248)');
      },
      async deleteProvider(name) {
        calls.push(`provider:${name}`);
        if (name === opts?.failProvider) {
          throw new Error('[not_found] fake provider delete failure');
        }
      },
      async deleteProviderProfile(id) {
        calls.push(`profile:${id}`);
        if (id === opts?.failProfile) {
          throw new Error('[internal] fake profile delete failure');
        }
      },
    },
  };
}

describe('selectOrphanedRelayNames (#176)', () => {
  it('selects only relay-pattern names absent from the row set, de-duplicated across providers and profiles', () => {
    const a = `aj-${randomUUID()}`;
    const b = `aj-${randomUUID()}`;
    const c = `aj-${randomUUID()}`;
    const selected = selectOrphanedRelayNames(
      {
        providerNames: [a, 'github', 'm8-ccbox-claude-maas'],
        profileIds: [a, b, 'github-https'],
      },
      new Set([c]),
    );
    expect(selected).toEqual([a, b].sort());
  });

  it('never selects a registered shared provider', () => {
    // A relay-shaped name (a pre-#176 leak surfaced through the admin
    // registry) is live operator state: shared_providers must join the
    // exclusion set beside the agent_credentials rows.
    const shared = `aj-${randomUUID()}`;
    const orphan = `aj-${randomUUID()}`;
    const selected = selectOrphanedRelayNames(
      { providerNames: [shared, orphan], profileIds: [shared, orphan] },
      relayExclusionSet([], [shared]),
    );
    expect(selected).toEqual([orphan]);
  });

  it('never selects seeded providers/profiles or names with a row', () => {
    const uuid = randomUUID();
    const withRow = `aj-${uuid}`;
    expect(
      selectOrphanedRelayNames(
        {
          providerNames: [
            'github',
            'm8-ccbox-claude-maas',
            `AJ-${uuid.toUpperCase()}`,
            'aj-not-a-uuid',
            `aj-${uuid.slice(1)}`,
          ],
          profileIds: ['github-https', withRow],
        },
        new Set([withRow]),
      ),
    ).toEqual([]);
  });
});

describe('deleteOrphanCandidates (#176)', () => {
  it('deletes provider then profile per candidate, counts failures and continues', async () => {
    const first = `aj-${randomUUID()}`;
    const second = `aj-${randomUUID()}`;
    const names = [first, second].sort();
    // `passing` sorts first (the loop follows the input order), `failing`
    // second; the generator is random, so which literal is which varies.
    const failing = names[0] === first ? second : first;
    const passing = failing === first ? second : first;
    const { gateway, calls } = createFakeOrphanGateway({ failProvider: failing });
    const lines: string[] = [];
    const result = await deleteOrphanCandidates(gateway, names, (line) => lines.push(line));
    // The failed provider step does not skip its profile half or the next
    // candidate — one retry of the failure converges.
    expect(calls).toEqual([
      `provider:${passing}`,
      `profile:${passing}`,
      `provider:${failing}`,
      `profile:${failing}`,
    ]);
    expect(result).toEqual({ deleted: [passing], failed: [failing] });
    expect(lines).toEqual([
      `deleted provider: ${passing}`,
      `deleted profile: ${passing}`,
      `failed provider: ${failing} (not_found)`,
      `deleted profile: ${failing}`,
    ]);
  });

  it('a profile failure alone marks the candidate failed', async () => {
    const name = `aj-${randomUUID()}`;
    const { gateway, calls } = createFakeOrphanGateway({ failProfile: name });
    const lines: string[] = [];
    const result = await deleteOrphanCandidates(gateway, [name], (line) => lines.push(line));
    expect(calls).toEqual([`provider:${name}`, `profile:${name}`]);
    expect(result).toEqual({ deleted: [], failed: [name] });
    expect(lines).toEqual([`deleted provider: ${name}`, `failed profile: ${name} (internal)`]);
  });
});

describe('CREDENTIAL_PROVIDER_NAME_PATTERN (#176)', () => {
  it('the generator and the pattern cannot drift', () => {
    expect(CREDENTIAL_PROVIDER_NAME_PATTERN.test(credentialProviderName(randomUUID()))).toBe(true);
    for (const name of [
      'github',
      'github-https',
      'm8-ccbox-claude-maas',
      `aj-${randomUUID().replaceAll('-', '')}`,
    ]) {
      expect(CREDENTIAL_PROVIDER_NAME_PATTERN.test(name)).toBe(false);
    }
  });
});
