// #86 — unit tests for `policy/network.ts`: the ceiling matcher, the
// composition pipeline (collect → dedupe → ceiling filter → rules →
// mode) and the proto mapper's grouping contract. Exemplar:
// `policy-filesystem.test.ts` (flat describe, happy/edge/failure).
import { HARNESS_BINARIES, HARNESS_NETWORK_BASELINE, type Harness } from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import { composeNetworkPolicies } from '../gateway/client.js';
import { adminCeilingAllows, composeEffectiveNetworkPolicy, MAX_RULES } from '../policy/network.js';

const OPEN = ['*'];
const APPROVED_RULE = { host: 'internal.example.com', port: 8443, binaries: ['/usr/bin/node-24'] };

function base(input: Partial<Parameters<typeof composeEffectiveNetworkPolicy>[0]> = {}) {
  return composeEffectiveNetworkPolicy({
    harness: 'ccbox',
    agentHosts: [],
    approvedRules: [],
    globalAllow: OPEN,
    ...input,
  });
}

describe('composeEffectiveNetworkPolicy', () => {
  it('happy — baseline ∪ agent dedupes a shared host into one rule with the source union', () => {
    const result = base({ agentHosts: ['pypi.org'] });
    const pypi = result.network.hosts.find((h) => h.host === 'pypi.org');
    expect(pypi).toMatchObject({ sources: ['baseline', 'agent'], allowed: true });
    const rule = result.network.rules.find((r) => r.host === 'pypi.org');
    expect(rule).toMatchObject({ host: 'pypi.org', port: 443 });
    expect(rule?.binaries).toEqual([...HARNESS_BINARIES.ccbox].sort());
  });

  it('ceiling `*.example.com` admits subdomains but not the apex (fail-closed)', () => {
    expect(adminCeilingAllows(['*.example.com'], 'api.example.com')).toBe(true);
    expect(adminCeilingAllows(['*.example.com'], '*.api.example.com')).toBe(true);
    expect(adminCeilingAllows(['*.example.com'], 'example.com')).toBe(false);
    // Exact match and the open ceiling admit.
    expect(adminCeilingAllows(['github.com'], 'github.com')).toBe(true);
    expect(adminCeilingAllows(['*'], 'anything.example.com')).toBe(true);
  });

  it('ceiling allowlist exclusion — an outside host is absent from rules, blockedByAdmin', () => {
    const result = base({ agentHosts: ['evil.example.com'], globalAllow: ['github.com'] });
    const evil = result.network.hosts.find((h) => h.host === 'evil.example.com');
    expect(evil).toMatchObject({ allowed: false, blockedByAdmin: true, sources: ['agent'] });
    expect(result.network.rules.find((r) => r.host === 'evil.example.com')).toBeUndefined();
    // Baseline hosts inside the ceiling are kept.
    expect(result.network.rules.find((r) => r.host === 'github.com')).toBeDefined();
  });

  it('acceptance invariant — no rule is ever emitted for a blockedByAdmin host', () => {
    for (const fixture of [
      { globalAllow: OPEN, agentHosts: ['a.example.com', 'b.example.com'] },
      { globalAllow: ['github.com', '*.example.com'], agentHosts: ['api.example.com', 'evil.io'] },
      {
        globalAllow: ['github.com'],
        agentHosts: [],
        approvedRules: [APPROVED_RULE, { host: 'evil.io', port: 80, binaries: ['/usr/bin/curl'] }],
      },
    ] as const) {
      const result = base({ ...fixture });
      const blocked = result.network.hosts.filter((h) => h.blockedByAdmin).map((h) => h.host);
      const ruleHosts = result.network.rules.map((r) => r.host);
      for (const host of blocked) {
        expect(ruleHosts).not.toContain(host);
      }
    }
  });

  it('approved `[]` — no approved source; an approved entry composes its port/binaries and merges on the same host', () => {
    const empty = base({});
    for (const host of empty.network.hosts) {
      expect(host.sources).not.toContain('approved');
    }
    const withApproved = base({ approvedRules: [APPROVED_RULE] });
    const internal = withApproved.network.hosts.find((h) => h.host === 'internal.example.com');
    expect(internal?.sources).toContain('approved');
    const rule = withApproved.network.rules.find((r) => r.host === 'internal.example.com');
    expect(rule).toMatchObject({ host: 'internal.example.com', port: 8443 });
    expect(rule?.binaries).toEqual(['/usr/bin/node-24']);
    // Merge: an approved entry on a baseline host becomes ONE rule with
    // the sorted binaries union and both sources kept.
    const merged = base({
      approvedRules: [{ host: 'pypi.org', port: 443, binaries: ['/usr/bin/node-24'] }],
    });
    const pypiRules = merged.network.rules.filter((r) => r.host === 'pypi.org');
    expect(pypiRules).toHaveLength(1);
    expect(pypiRules[0]?.binaries).toEqual([...HARNESS_BINARIES.ccbox, '/usr/bin/node-24'].sort());
    const pypi = merged.network.hosts.find((h) => h.host === 'pypi.org');
    expect(pypi?.sources).toEqual(['baseline', 'approved']);
  });

  it('open mode — `*` blocks nothing and echoes the ceiling', () => {
    const result = base({ agentHosts: ['anything.example.com'] });
    expect(result.network.mode).toBe('open');
    expect(result.network.globalAllow).toEqual(['*']);
    for (const host of result.network.hosts) {
      expect(host.blockedByAdmin).toBe(false);
      expect(host.allowed).toBe(true);
    }
  });

  it('failures — empty ceiling, mixed *, invalid host, bad port, wildcard entry, MAX_RULES', () => {
    expect(() => base({ globalAllow: [] })).toThrow(/networkGlobalAllow/);
    expect(() => base({ globalAllow: ['*', 'github.com'] })).toThrow(/mixes \*/);
    expect(() => base({ agentHosts: ['not a host!'] })).toThrow(/not a valid hostname/);
    expect(() =>
      base({ approvedRules: [{ host: 'x.example.com', port: 0, binaries: ['/usr/bin/curl'] }] }),
    ).toThrow(/port/);
    // A `*.` agent entry throws naming the entry and S11 probes 4/5 — even
    // when the ceiling would have blocked it (the check runs first).
    expect(() => base({ agentHosts: ['*.example.com'], globalAllow: ['github.com'] })).toThrow(
      /\*\.example\.com/,
    );
    expect(() => base({ agentHosts: ['*.example.com'], globalAllow: ['*.example.com'] })).toThrow(
      /S11/,
    );
    // MAX_RULES: 505 distinct agent hosts on a baseline of 8 common + 6
    // harness-specific = 519 > 512.
    const many = Array.from({ length: 505 }, (_, i) => `h${i}.example.com`);
    let tripped = false;
    let message = '';
    try {
      base({ agentHosts: many });
    } catch (err) {
      tripped = true;
      message = err instanceof Error ? err.message : String(err);
    }
    expect(tripped).toBe(true);
    expect(message).toMatch(/MAX_RULES|512/);
    expect(MAX_RULES).toBe(512);
  });
});

describe('composeNetworkPolicies (gateway mapper)', () => {
  it('carries the L4 envelope and `agent-allow` naming', () => {
    const map = composeNetworkPolicies([
      { host: 'pypi.org', port: 443, binaries: ['/usr/bin/curl'] },
    ]);
    const entry = map['agent-allow'];
    expect(entry).toBeDefined();
    expect(entry?.endpoints).toEqual([
      { host: 'pypi.org', port: 443, protocol: '', enforcement: 1 },
    ]);
    expect(entry?.binaries).toEqual([{ path: '/usr/bin/curl' }]);
  });

  it('two binaries groups produce two entries; empty rules → {}', () => {
    const map = composeNetworkPolicies([
      { host: 'a.example.com', port: 443, binaries: ['/usr/bin/curl'] },
      { host: 'b.example.com', port: 443, binaries: ['/usr/bin/node-24'] },
      { host: 'c.example.com', port: 443, binaries: ['/usr/bin/curl'] },
    ]);
    expect(Object.keys(map)).toEqual(['agent-allow', 'agent-allow-2']);
    expect(map['agent-allow']?.endpoints).toHaveLength(2);
    expect(map['agent-allow-2']?.endpoints).toHaveLength(1);
    expect(composeNetworkPolicies([])).toEqual({});
  });

  it('every harness baseline composes within MAX_RULES unblocked', () => {
    const harnesses: Harness[] = ['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox'];
    for (const harness of harnesses) {
      const result = composeEffectiveNetworkPolicy({
        harness,
        agentHosts: [],
        approvedRules: [],
        globalAllow: OPEN,
      });
      expect(result.harness).toBe(harness);
      expect(result.network.rules.length).toBeGreaterThan(0);
      expect(result.network.rules.length).toBeLessThanOrEqual(MAX_RULES);
      // Every baseline host is a plain hostname (never a wildcard).
      for (const host of HARNESS_NETWORK_BASELINE[harness]) {
        expect(host.startsWith('*.')).toBe(false);
      }
    }
  });
});
