// #86 — unit tests for `policy/network.ts`: the ceiling matcher, the
// composition pipeline (collect → dedupe → ceiling filter → rules →
// mode) and the proto mapper's grouping contract. Exemplar:
// `policy-filesystem.test.ts` (flat describe, happy/edge/failure).
import {
  GLOBAL_NETWORK_HOSTS_MAX,
  HARNESS_BINARIES,
  HARNESS_NETWORK_BASELINE,
  type Harness,
  MEMORY_PUSH_BINARIES,
  memoryRemotePushEndpoint,
} from '@agents-jukebox/shared';
import { describe, expect, it } from 'vitest';

import { composeNetworkPolicies } from '../gateway/client.js';
import {
  adminCeilingAllows,
  composeEffectiveNetworkPolicy,
  MAX_RULES,
  withinRuleBudget,
} from '../policy/network.js';

const OPEN = ['*'];
const APPROVED_RULE = {
  host: 'internal.example.com',
  port: 8443,
  binaries: ['/usr/bin/node-24'],
  origin: 'denial' as const,
};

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
        approvedRules: [
          APPROVED_RULE,
          { host: 'evil.io', port: 80, binaries: ['/usr/bin/curl'], origin: 'denial' as const },
        ],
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
      approvedRules: [
        { host: 'pypi.org', port: 443, binaries: ['/usr/bin/node-24'], origin: 'denial' as const },
      ],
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

  it('failures — empty ceiling, mixed *, invalid host, wildcard entry, MAX_RULES; bad approved port drops (#171)', () => {
    expect(() => base({ globalAllow: [] })).toThrow(/networkGlobalAllow/);
    expect(() => base({ globalAllow: ['*', 'github.com'] })).toThrow(/mixes \*/);
    expect(() => base({ agentHosts: ['not a host!'] })).toThrow(/not a valid hostname/);
    // #171: a bad-port APPROVED row is a drop, not a throw (the spec's
    // drop cases below pin the callback); baseline/agent keep throwing.
    const drops: Array<{ host: string; port: number; reason: string }> = [];
    const dropped = base({
      approvedRules: [
        { host: 'x.example.com', port: 0, binaries: ['/usr/bin/curl'], origin: 'denial' as const },
      ],
      onDroppedRule: (drop) => drops.push(drop),
    });
    expect(drops).toEqual([{ host: 'x.example.com', port: 0, reason: 'invalid-port' }]);
    expect(dropped.network.rules.find((r) => r.host === 'x.example.com')).toBeUndefined();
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

  // #171 — an `approved` row that cannot be represented is dropped and
  // reported, never thrown: a bad stored row must not take the
  // effective-policy report, the PUT live apply and every recreate down.
  it('approved drops — IP literal, *.-wildcard and out-of-range ports compose with a per-drop report', () => {
    const drops: Array<{ host: string; port: number; reason: string }> = [];
    const result = base({
      approvedRules: [
        { host: '8.8.8.8', port: 53, binaries: ['/usr/bin/curl'], origin: 'denial' as const }, // IP literal
        {
          host: '*.example.com',
          port: 443,
          binaries: ['/usr/bin/curl'],
          origin: 'denial' as const,
        }, // wildcard
        {
          host: 'port-zero.example.com',
          port: 0,
          binaries: ['/usr/bin/curl'],
          origin: 'denial' as const,
        }, // below range
        {
          host: 'port-huge.example.com',
          port: 70000,
          binaries: ['/usr/bin/curl'],
          origin: 'denial' as const,
        }, // above range
        // A valid sibling row still composes — the drop is per-row.
        APPROVED_RULE,
      ],
      onDroppedRule: (drop) => drops.push(drop),
    });
    expect(drops).toEqual([
      { host: '8.8.8.8', port: 53, reason: 'invalid-host' },
      { host: '*.example.com', port: 443, reason: 'wildcard' },
      { host: 'port-zero.example.com', port: 0, reason: 'invalid-port' },
      { host: 'port-huge.example.com', port: 70000, reason: 'invalid-port' },
    ]);
    for (const dropped of drops) {
      expect(result.network.hosts.find((h) => h.host === dropped.host)).toBeUndefined();
      expect(result.network.rules.find((r) => r.host === dropped.host)).toBeUndefined();
    }
    const internal = result.network.rules.find((r) => r.host === 'internal.example.com');
    expect(internal).toMatchObject({ host: 'internal.example.com', port: 8443 });
  });

  it('approved drop reports the RAW host (an unnormalizable entry has no normalized form)', () => {
    const drops: Array<{ host: string; port: number; reason: string }> = [];
    base({
      approvedRules: [
        { host: 'Not A Host!', port: 443, binaries: ['/usr/bin/curl'], origin: 'denial' as const },
      ],
      onDroppedRule: (drop) => drops.push(drop),
    });
    expect(drops).toEqual([{ host: 'Not A Host!', port: 443, reason: 'invalid-host' }]);
  });

  // #91 — the admin blocklist is part of the ceiling (deny precedence).
  it('blocklist — a blocked baseline host is excluded from rules under ["*"], echo carried', () => {
    const result = base({ globalBlock: ['pypi.org'] });
    expect(result.network.mode).toBe('open');
    expect(result.network.globalBlock).toEqual(['pypi.org']);
    const pypi = result.network.hosts.find((h) => h.host === 'pypi.org');
    expect(pypi).toMatchObject({ allowed: false, blockedByAdmin: true });
    expect(result.network.rules.find((r) => r.host === 'pypi.org')).toBeUndefined();
    // Everything else still composes.
    expect(result.network.rules.find((r) => r.host === 'github.com')).toBeDefined();
  });

  it('deny precedence — a host in BOTH lists is blocked', () => {
    const result = base({
      agentHosts: ['github.com'],
      globalAllow: ['github.com', 'pypi.org'],
      globalBlock: ['github.com'],
    });
    const github = result.network.hosts.find((h) => h.host === 'github.com');
    expect(github).toMatchObject({ allowed: false, blockedByAdmin: true });
    expect(result.network.rules.find((r) => r.host === 'github.com')).toBeUndefined();
    expect(result.network.rules.find((r) => r.host === 'pypi.org')).toBeDefined();
  });

  it('blocked wildcard *.example.com blocks subdomains (nested too), never the apex', () => {
    // The matcher itself, then through the composer.
    expect(adminCeilingAllows(OPEN, 'api.example.com', ['*.example.com'])).toBe(false);
    expect(adminCeilingAllows(OPEN, 'deep.api.example.com', ['*.example.com'])).toBe(false);
    expect(adminCeilingAllows(OPEN, 'example.com', ['*.example.com'])).toBe(true);
    const result = base({
      agentHosts: ['api.example.com', 'deep.api.example.com', 'example.com'],
      globalBlock: ['*.example.com'],
    });
    for (const blocked of ['api.example.com', 'deep.api.example.com']) {
      expect(result.network.hosts.find((h) => h.host === blocked)?.blockedByAdmin).toBe(true);
      expect(result.network.rules.find((r) => r.host === blocked)).toBeUndefined();
    }
    const apex = result.network.hosts.find((h) => h.host === 'example.com');
    expect(apex).toMatchObject({ allowed: true, blockedByAdmin: false });
  });

  it('a rogue bare * in the blocklist blocks everything (fail-closed)', () => {
    // The write path and the store both refuse a bare `*` entry; if one
    // slips through, the matcher must deny, never admit.
    const result = base({ globalBlock: ['*'] });
    expect(result.network.rules).toEqual([]);
    for (const host of result.network.hosts) {
      expect(host.allowed).toBe(false);
      expect(host.blockedByAdmin).toBe(true);
    }
  });

  it('globalBlock omitted or [] composes byte-identically to pre-#91', () => {
    const withoutBlock = base({ agentHosts: ['pypi.org'] });
    const emptyBlock = base({ agentHosts: ['pypi.org'], globalBlock: [] });
    expect(emptyBlock).toEqual(withoutBlock);
    expect(withoutBlock.network.globalBlock).toEqual([]);
  });

  it('the shared ceiling host bound tracks the composer rule budget', () => {
    // `GLOBAL_NETWORK_HOSTS_MAX` (shared, used by the admin write path)
    // mirrors the composer's `MAX_RULES`; shared cannot import a backend
    // constant, so this assertion is the coupling (boundary review r1 L5).
    expect(GLOBAL_NETWORK_HOSTS_MAX).toBe(MAX_RULES);
  });

  it('acceptance invariant — no rule is ever emitted for a blocklist-blocked host', () => {
    for (const fixture of [
      { globalAllow: OPEN, agentHosts: ['a.example.com'], globalBlock: ['a.example.com'] },
      {
        globalAllow: ['github.com', '*.example.com'],
        agentHosts: ['api.example.com'],
        globalBlock: ['*.example.com', 'github.com'],
      },
      {
        // Allowlist OPEN, so the blocklist is the only reason this approved
        // host can be refused (security review r1 L4: the allowlist must not
        // do the work in a blocklist fixture).
        globalAllow: OPEN,
        agentHosts: [],
        approvedRules: [APPROVED_RULE],
        globalBlock: ['internal.example.com', 'pypi.org'],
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
});

describe('withinRuleBudget (#171)', () => {
  it('true for a small set; the dedup boundary — a duplicate (host, port) does not grow the projection', () => {
    expect(
      withinRuleBudget({ harness: 'ccbox', agentHosts: ['pypi.org'], approvedRules: [] }),
    ).toBe(true);
    // The boundary pair: 498 typed hosts + the 14-host ccbox baseline =
    // exactly MAX_RULES (inclusive) → true.
    const fits = Array.from({ length: 498 }, (_, i) => `f${i}.example.com`);
    expect(withinRuleBudget({ harness: 'ccbox', agentHosts: fits, approvedRules: [] })).toBe(true);
    // A candidate duplicating an already-counted (host, port) dedupes: one
    // rule per distinct pair, so the projection stays at 512 → true. An
    // ADDITIVE count would be 513 → false — that is what makes this
    // assertion able to fail.
    expect(
      withinRuleBudget({
        harness: 'ccbox',
        agentHosts: fits,
        approvedRules: [
          {
            host: 'f0.example.com',
            port: 443,
            binaries: ['/usr/bin/curl'],
            origin: 'denial' as const,
          },
        ],
      }),
    ).toBe(true);
    // A NEW (host, port) does grow it: 513 > 512 → false.
    expect(
      withinRuleBudget({
        harness: 'ccbox',
        agentHosts: fits,
        approvedRules: [
          {
            host: 'extra.example.com',
            port: 443,
            binaries: ['/usr/bin/curl'],
            origin: 'denial' as const,
          },
        ],
      }),
    ).toBe(false);
  });

  it('true for every harness baseline', () => {
    const harnesses: Harness[] = ['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox', 'hmbox'];
    for (const harness of harnesses) {
      expect(withinRuleBudget({ harness, agentHosts: [], approvedRules: [] })).toBe(true);
    }
  });

  it('false when the candidate crosses MAX_RULES (the 505-host fixture)', () => {
    // 505 distinct agent hosts on a baseline of 8 common + 6
    // harness-specific = 519 > 512 (the MAX_RULES fixture).
    const many = Array.from({ length: 505 }, (_, i) => `h${i}.example.com`);
    expect(withinRuleBudget({ harness: 'ccbox', agentHosts: many, approvedRules: [] })).toBe(false);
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
    const harnesses: Harness[] = ['ccbox', 'ocbox', 'qcbox', 'cxbox', 'ompbox', 'hmbox'];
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

// #92 — the composer's fourth source: the attached shared providers'
// declared hosts, treated exactly like 'agent' entries (D4).
describe('shared-provider hosts (#92)', () => {
  it('happy: a shared host composes a port-443 harness-binaries rule with sources [shared-provider]', () => {
    const result = base({ sharedHosts: ['api.example.com'] });
    const host = result.network.hosts.find((entry) => entry.host === 'api.example.com');
    expect(host).toMatchObject({ sources: ['shared-provider'], allowed: true });
    const rule = result.network.rules.find((entry) => entry.host === 'api.example.com');
    expect(rule).toMatchObject({ host: 'api.example.com', port: 443 });
    expect(rule?.binaries).toEqual([...HARNESS_BINARIES.ccbox].sort());
  });

  it('dedupe: the same host as an agent host merges sources in collection order', () => {
    const result = base({ agentHosts: ['api.example.com'], sharedHosts: ['api.example.com'] });
    const host = result.network.hosts.find((entry) => entry.host === 'api.example.com');
    expect(host).toMatchObject({ sources: ['agent', 'shared-provider'] });
    expect(result.network.rules.filter((entry) => entry.host === 'api.example.com')).toHaveLength(
      1,
    );
  });

  it('ceiling: a shared host outside the allowlist is blockedByAdmin with no rule; the blocklist denies; a blocked *.domain blocks the shared host', () => {
    const blocked = base({ sharedHosts: ['evil.io'], globalAllow: ['github.com'] });
    const evil = blocked.network.hosts.find((entry) => entry.host === 'evil.io');
    expect(evil).toMatchObject({ allowed: false, blockedByAdmin: true });
    expect(blocked.network.rules.find((entry) => entry.host === 'evil.io')).toBeUndefined();

    const blocklisted = base({
      sharedHosts: ['api.example.com'],
      globalBlock: ['api.example.com'],
    });
    const entry = blocklisted.network.hosts.find((host) => host.host === 'api.example.com');
    expect(entry).toMatchObject({ allowed: false, blockedByAdmin: true });
    expect(
      blocklisted.network.rules.find((host) => host.host === 'api.example.com'),
    ).toBeUndefined();

    const domain = base({ sharedHosts: ['api.example.com'], globalBlock: ['*.example.com'] });
    const under = domain.network.hosts.find((host) => host.host === 'api.example.com');
    expect(under).toMatchObject({ blockedByAdmin: true });
    expect(domain.network.rules.find((host) => host.host === 'api.example.com')).toBeUndefined();
  });

  it('failure: a wildcard in sharedHosts throws (the collect path, fail-loud)', () => {
    expect(() => base({ sharedHosts: ['*.example.com'] })).toThrow();
  });

  it('withinRuleBudget counts sharedHosts (the seam rule)', () => {
    // 498 typed hosts + the 6-host ccbox baseline = exactly MAX_RULES (the
    // #171 fixture's boundary, recalculated for ccbox's baseline size); one
    // NEW host via a shared provider crosses it (the composer's MAX_RULES
    // throw is the guard's catch -> false).
    const fits = Array.from({ length: 498 }, (_, i) => `f${i}.example.com`);
    expect(
      withinRuleBudget({ harness: 'ccbox', agentHosts: fits, approvedRules: [], sharedHosts: [] }),
    ).toBe(true);
    expect(
      withinRuleBudget({
        harness: 'ccbox',
        agentHosts: fits,
        approvedRules: [],
        sharedHosts: ['extra.example.com'],
      }),
    ).toBe(false);
    // A shared host duplicating a counted (host, port) dedupes.
    expect(
      withinRuleBudget({
        harness: 'ccbox',
        agentHosts: fits,
        approvedRules: [],
        sharedHosts: ['f0.example.com'],
      }),
    ).toBe(true);
  });
});

// #177 — the composer's fifth source: the relayed credentials' declared
// hosts, normalized fail-loud like agent/shared entries, but HOSTS-ONLY
// provenance — even an admitted credential host never composes a rule
// (its enforcement is the provider profile, path-scoped `/v1/**` on 443).
describe('credential hosts (#177)', () => {
  it('happy: an admitted credential host is provenance-only — sources [credential], allowed, and NO rule', () => {
    const result = base({ credentialHosts: ['inside.example.com'] });
    const host = result.network.hosts.find((entry) => entry.host === 'inside.example.com');
    expect(host).toMatchObject({ sources: ['credential'], allowed: true });
    expect(
      result.network.rules.find((entry) => entry.host === 'inside.example.com'),
    ).toBeUndefined();
    // Baseline rules still present (the composer is otherwise untouched).
    expect(result.network.rules.length).toBeGreaterThan(0);
  });

  it('ceiling: a credential host outside the allowlist is blockedByAdmin with no rule', () => {
    const result = base({
      credentialHosts: ['inside.example.com'],
      globalAllow: ['github.com'],
    });
    const host = result.network.hosts.find((entry) => entry.host === 'inside.example.com');
    expect(host).toMatchObject({ sources: ['credential'], allowed: false, blockedByAdmin: true });
    expect(
      result.network.rules.find((entry) => entry.host === 'inside.example.com'),
    ).toBeUndefined();
  });

  it('dedupe: the same host via agentHosts AND credentialHosts unions sources; the agent rule is still emitted', () => {
    const result = base({
      agentHosts: ['shared.example.com'],
      credentialHosts: ['shared.example.com'],
    });
    const host = result.network.hosts.find((entry) => entry.host === 'shared.example.com');
    expect(host).toMatchObject({ sources: ['agent', 'credential'], allowed: true });
    expect(
      result.network.rules.filter((entry) => entry.host === 'shared.example.com'),
    ).toHaveLength(1);
  });

  it('failure: a wildcard in credentialHosts throws (the collect path, fail-loud)', () => {
    expect(() => base({ credentialHosts: ['*.example.com'] })).toThrow();
  });

  // r1 (spec low) — report identity: with NO credentialHosts input the
  // report carries no 'credential' source anywhere, and the host set is
  // byte-equal to the same composition with the input explicitly empty —
  // a stray credential-sourced host cannot pass a `find`-only assertion.
  it('no credentialHosts input -> no host carries the credential source; hosts equal the empty-input compose', () => {
    const without = base({ agentHosts: ['pypi.org'] });
    const withEmpty = base({ agentHosts: ['pypi.org'], credentialHosts: [] });
    expect(without.network.hosts.every((h) => !h.sources.includes('credential'))).toBe(true);
    expect(withEmpty.network.hosts.every((h) => !h.sources.includes('credential'))).toBe(true);
    expect(without.network.hosts).toEqual(withEmpty.network.hosts);
  });
});

// #514 — the save-point push endpoint: one rule with git's HTTPS helper for
// the exact host/port the owner's remote names, admitted by the ceiling.
describe('memory-remote push host (#514)', () => {
  it('a push host on a baseline host merges the git helper into the one rule and keeps provenance', () => {
    const result = base({ pushHosts: [{ host: 'github.com', port: 443 }] });
    const host = result.network.hosts.find((entry) => entry.host === 'github.com');
    expect(host).toMatchObject({ sources: ['baseline', 'memory-remote'], allowed: true });
    const rule = result.network.rules.find((entry) => entry.host === 'github.com');
    expect(rule).toMatchObject({ host: 'github.com', port: 443 });
    expect(rule?.binaries).toEqual(
      [...new Set([...HARNESS_BINARIES.ccbox, ...MEMORY_PUSH_BINARIES])].sort(),
    );
  });

  it('a push-only host composes exactly one rule with the push binaries on its own port', () => {
    const result = base({ pushHosts: [{ host: 'git.example.com', port: 8443 }] });
    const host = result.network.hosts.find((entry) => entry.host === 'git.example.com');
    expect(host).toMatchObject({ sources: ['memory-remote'], allowed: true });
    const rules = result.network.rules.filter((entry) => entry.host === 'git.example.com');
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ port: 8443 });
    expect(rules[0]?.binaries).toEqual([...MEMORY_PUSH_BINARIES].sort());
    // Nothing else was widened: no other host gained a push binary.
    const widened = result.network.rules.filter(
      (entry) =>
        entry.host !== 'git.example.com' &&
        entry.binaries.some((binary) =>
          (MEMORY_PUSH_BINARIES as readonly string[]).includes(binary),
        ),
    );
    expect(widened).toEqual([]);
  });

  it('ceiling: a push host outside the allowlist is blockedByAdmin and composes no rule', () => {
    const result = base({
      pushHosts: [{ host: 'git.example.com', port: 443 }],
      globalAllow: ['github.com'],
    });
    const host = result.network.hosts.find((entry) => entry.host === 'git.example.com');
    expect(host).toMatchObject({
      sources: ['memory-remote'],
      allowed: false,
      blockedByAdmin: true,
    });
    expect(result.network.rules.find((entry) => entry.host === 'git.example.com')).toBeUndefined();
  });

  // Security review 2026-12-08 — the #354 console-host exclusivity must hold
  // for this source too: the platform entry is allowed:true and never
  // ceiling-filtered, so a naive §4c gate would admit git's helper to the
  // channel endpoint.
  it('failure: a push endpoint naming the console host is dropped and the platform rule keeps only the session-host binary', () => {
    const drops: Array<{ host: string; port: number; reason: string }> = [];
    const result = base({
      pushHosts: [{ host: 'console.test', port: 443 }],
      sessionChannel: { publicOrigin: 'https://console.test', chatDeclared: true },
      onDroppedRule: (drop) => drops.push(drop),
    });
    const platform = result.network.rules.find((entry) => entry.host === 'console.test');
    expect(platform?.binaries).toEqual(['/usr/local/bin/jukebox-session-host']);
    expect(drops.some((drop) => drop.reason === 'console-host')).toBe(true);
    // The push source never appears on the platform host.
    const host = result.network.hosts.find((entry) => entry.host === 'console.test');
    expect(host?.sources).toEqual(['platform']);
  });

  it('failure: an unrepresentable push host is dropped (reported), never thrown — a stored row cannot brick a create', () => {
    const drops: Array<{ host: string; port: number; reason: string }> = [];
    for (const host of ['10.0.0.5', '*.example.com']) {
      const result = base({
        pushHosts: [{ host, port: 443 }],
        onDroppedRule: (drop) => drops.push(drop),
      });
      expect(result.network.rules.find((entry) => entry.host === host)).toBeUndefined();
    }
    expect(drops.map((drop) => drop.reason)).toEqual(['invalid-host', 'wildcard']);
  });

  it('parser: http(s) only, default and explicit ports, ssh/scp compose no endpoint', () => {
    expect(memoryRemotePushEndpoint('https://github.com/o/r.git')).toEqual({
      host: 'github.com',
      port: 443,
    });
    expect(memoryRemotePushEndpoint('http://git.internal:8080/o/r.git')).toEqual({
      host: 'git.internal',
      port: 8080,
    });
    expect(memoryRemotePushEndpoint('ssh://git@github.com/o/r.git')).toBeUndefined();
    expect(memoryRemotePushEndpoint('git@github.com:o/r.git')).toBeUndefined();
    expect(memoryRemotePushEndpoint(null)).toBeUndefined();
  });
});

// #354 — the platform console-channel rule and endpoint exclusivity (S18).
const CONSOLE_ORIGIN = 'https://console.test';
const SESSION_HOST_BINARY = '/usr/local/bin/jukebox-session-host';
const SESSION_CHANNEL = { publicOrigin: CONSOLE_ORIGIN, chatDeclared: true } as const;

describe('session channel (#354)', () => {
  it('happy: a chat row adds one platform host and one session-host-only rule on 443', () => {
    const result = base({ sessionChannel: SESSION_CHANNEL });
    const host = result.network.hosts.find((entry) => entry.host === 'console.test');
    expect(host).toEqual({
      host: 'console.test',
      sources: ['platform'],
      allowed: true,
      blockedByAdmin: false,
    });
    expect(result.network.rules.filter((rule) => rule.host === 'console.test')).toEqual([
      { host: 'console.test', port: 443, binaries: [SESSION_HOST_BINARY] },
    ]);
  });

  it('edge: an explicit origin port rides the rule; chatDeclared false or no input adds nothing', () => {
    const ported = base({
      sessionChannel: { publicOrigin: 'https://console.test:8443', chatDeclared: true },
    });
    expect(ported.network.rules.find((rule) => rule.host === 'console.test')).toMatchObject({
      port: 8443,
    });
    const off = base({ sessionChannel: { publicOrigin: CONSOLE_ORIGIN, chatDeclared: false } });
    const absent = base({});
    for (const result of [off, absent]) {
      expect(result.network.hosts.find((entry) => entry.host === 'console.test')).toBeUndefined();
      expect(result.network.rules.find((rule) => rule.host === 'console.test')).toBeUndefined();
    }
  });

  it('ceiling: the platform rule survives an excluding allowlist and a naming blocklist', () => {
    const excluded = base({
      globalAllow: ['github.com'],
      sessionChannel: SESSION_CHANNEL,
    });
    expect(excluded.network.hosts.find((entry) => entry.host === 'console.test')).toMatchObject({
      allowed: true,
      blockedByAdmin: false,
    });
    expect(excluded.network.rules.find((rule) => rule.host === 'console.test')).toBeDefined();
    // The ceiling still blocks an ordinary host in the same compose.
    const ordinary = excluded.network.hosts.find((entry) => entry.host === 'pypi.org');
    expect(ordinary).toMatchObject({ blockedByAdmin: true });

    const blocked = base({ globalBlock: ['console.test'], sessionChannel: SESSION_CHANNEL });
    expect(blocked.network.hosts.find((entry) => entry.host === 'console.test')).toMatchObject({
      allowed: true,
      blockedByAdmin: false,
    });
    expect(blocked.network.rules.find((rule) => rule.host === 'console.test')).toBeDefined();
  });

  it('drops: every non-platform source naming the console host is reported and never composed', () => {
    const drops: Array<{ host: string; port: number; reason: string }> = [];
    const result = base({
      agentHosts: ['CONSOLE.test'],
      sharedHosts: ['console.test'],
      credentialHosts: ['console.test'],
      approvedRules: [
        { host: 'console.test', port: 8443, binaries: ['/usr/bin/curl'], origin: 'denial' },
        { host: 'console.test', port: 443, binaries: ['/usr/bin/curl'], origin: 'advisor' },
      ],
      sessionChannel: SESSION_CHANNEL,
      onDroppedRule: (drop) => drops.push(drop),
    });
    expect(drops).toEqual([
      { host: 'console.test', port: 443, reason: 'console-host' },
      { host: 'console.test', port: 443, reason: 'console-host' },
      { host: 'console.test', port: 443, reason: 'console-host' },
      { host: 'console.test', port: 8443, reason: 'console-host' },
      { host: 'console.test', port: 443, reason: 'console-host' },
    ]);
    // The host appears once, as the platform source; no other source survives.
    expect(result.network.hosts.filter((entry) => entry.host === 'console.test')).toEqual([
      { host: 'console.test', sources: ['platform'], allowed: true, blockedByAdmin: false },
    ]);
    // Emitted once.
    expect(result.network.rules.filter((rule) => rule.host === 'console.test')).toHaveLength(1);
  });

  it('off: without sessionChannel a stored console-host source is not dropped (pre-#354 behavior)', () => {
    const result = base({ agentHosts: ['console.test'] });
    expect(result.network.hosts.find((entry) => entry.host === 'console.test')).toMatchObject({
      sources: ['agent'],
      allowed: true,
    });
    expect(result.network.rules.find((rule) => rule.host === 'console.test')).toBeDefined();
  });

  it('MAX_RULES counts the platform rule exactly once', () => {
    // ccbox's baseline is 14 hosts: 497 + 14 + 1 = 512 (inclusive), one more
    // crosses it. Without the platform rule 498 + 14 = 512 still fits.
    const fits = Array.from({ length: 497 }, (_, i) => `f${i}.example.com`);
    expect(base({ agentHosts: fits, sessionChannel: SESSION_CHANNEL }).network.rules).toHaveLength(
      512,
    );
    const over = Array.from({ length: 498 }, (_, i) => `f${i}.example.com`);
    expect(() => base({ agentHosts: over, sessionChannel: SESSION_CHANNEL })).toThrow(
      /exceeds 512 rules/,
    );
    expect(base({ agentHosts: over }).network.rules).toHaveLength(512);
  });

  it('withinRuleBudget counts the platform rule', () => {
    const fits = Array.from({ length: 497 }, (_, i) => `f${i}.example.com`);
    expect(
      withinRuleBudget({
        harness: 'ccbox',
        agentHosts: fits,
        approvedRules: [],
        sessionChannel: SESSION_CHANNEL,
      }),
    ).toBe(true);
    const over = Array.from({ length: 498 }, (_, i) => `f${i}.example.com`);
    expect(
      withinRuleBudget({
        harness: 'ccbox',
        agentHosts: over,
        approvedRules: [],
        sessionChannel: SESSION_CHANNEL,
      }),
    ).toBe(false);
    // Absent sessionChannel reproduces the existing count.
    expect(withinRuleBudget({ harness: 'ccbox', agentHosts: over, approvedRules: [] })).toBe(true);
  });
});
