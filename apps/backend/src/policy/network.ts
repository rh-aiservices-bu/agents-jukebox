// Effective network policy composition (#86, 9.3, ADR-012): the admin
// ceiling (`BackendConfig.networkGlobalAllow`) filters the union of the
// harness baseline (#71), the agent's allowed hosts (#85) and the approved
// pending-rule chunks (#111) into the composed rule set. Field semantics
// are pinned by the S11 spike verdict (branch ff9e6073,
// docs/project/spikes/S11-network-policy.md): a wildcard host never
// matches through the supervisor DNS-mapping path on 0.1.5 (Q1 probes
// 4/5), so a `*.` entry is unrepresentable and throws; enforcement unset
// means "log and allow" (Q1 probe 10), so the gateway mapper always sets
// ENFORCE; in-cluster `*.svc` names are DNS-ineligible (Q7), so only
// public hosts compose.
//
// Pure: no I/O, no clocks, no env reads. Fails loud: throws on any
// invariant violation — a server-side composition bug or a stored row
// that predates #86, mapped to a sanitized 500/502 by the callers, never
// a client error body (the PUT route's pre-persist compose is the one
// deliberate 400, at the validation boundary).

import {
  type ApprovedNetworkRule,
  type EffectiveNetworkHost,
  type EffectivePolicy,
  HARNESS_BINARIES,
  type Harness,
  harnessNetworkBaseline,
  type NetworkHostSource,
  type NetworkPolicyRule,
  normalizeAgentHost,
} from '@agents-jukebox/shared';

export const MAX_RULES = 512;

// Set once from S11's Q2/Q3 verdict: host additions AND removals apply
// live (the supervisor settings poll reloads within ~10 s) and a running
// harness's next connection picks the change up immediately. Not config,
// not computed per request; #89 renders it as copy.
export const NETWORK_POLICY_APPLY = {
  mode: 'live',
  runningHarnessPicksUp: 'immediately',
} as const;

/** The admin ceiling check (fail-closed): a host is admitted only when it
 *  is provably inside the ceiling.
 *  - `['*']` (the loader guarantees `*` is alone) admits everything;
 *  - exact equality with a ceiling entry admits;
 *  - a ceiling entry `*.d` admits `entry` iff `entry` ends with `.d` and
 *    has strictly more labels than `d` — `api.example.com` and
 *    `*.api.example.com` are admitted by `*.example.com`; the apex
 *    `example.com` is NOT (stricter = the safe failure mode; ops list
 *    the apex explicitly);
 *  - anything unproven is refused. */
export function adminCeilingAllows(globalAllow: readonly string[], entry: string): boolean {
  if (globalAllow[0] === '*') {
    return true;
  }
  for (const ceiling of globalAllow) {
    if (ceiling === entry) {
      return true;
    }
    if (ceiling.startsWith('*.')) {
      const labels = ceiling.slice(2).split('.');
      const entryLabels = entry.split('.');
      if (entry.endsWith(`.${ceiling.slice(2)}`) && entryLabels.length > labels.length) {
        return true;
      }
    }
  }
  return false;
}

/** Compose the effective per-agent network policy: baseline ∪ agent ∪
 *  approved, filtered by the admin ceiling, with per-host provenance.
 *
 *  Throws (fail-loud, message carries the offending value):
 *  - an empty `globalAllow` (an empty ceiling would silently deny every
 *    host — a deploy error, not a policy);
 *  - `*` mixed with other entries (the loader never produces this);
 *  - a non-`*` entry failing `isValidAgentHost`;
 *  - any entry that normalizes to a `*.` wildcard (S11 Q1 probes 4/5 —
 *    composed wildcard rules would be dead lies on 0.1.5; the check runs
 *    before ceiling filtering, so an unrepresentable entry throws even
 *    when the ceiling would have blocked it);
 *  - a non-integer or out-of-range (1–65535) port on an approved rule;
 *  - more than `MAX_RULES` composed rules.
 */
export function composeEffectiveNetworkPolicy(input: {
  harness: Harness;
  agentHosts: readonly string[]; // AgentConfig.allowedHosts (#85)
  approvedRules: readonly ApprovedNetworkRule[]; // [] until #111
  globalAllow: readonly string[]; // BackendConfig.networkGlobalAllow
  binaries?: readonly string[]; // default HARNESS_BINARIES[harness]
}): Omit<EffectivePolicy, 'harness' | 'apply'> & { harness: Harness } {
  if (input.globalAllow.length === 0) {
    throw new Error('networkGlobalAllow is empty — an empty ceiling denies every host');
  }
  const hasStar = input.globalAllow.includes('*');
  if (hasStar && input.globalAllow.length > 1) {
    throw new Error(
      `networkGlobalAllow mixes * with other entries: ${JSON.stringify(input.globalAllow)}`,
    );
  }

  // 1. Collect baseline → agent → approved, normalizing each. A
  //    `undefined` normalization or a `*.` result throws (fail-loud; a
  //    sanitized 5xx class, never silent).
  const collected: Array<{ host: string; source: NetworkHostSource; rule?: ApprovedNetworkRule }> =
    [];
  const collect = (raw: string, source: NetworkHostSource, rule?: ApprovedNetworkRule): void => {
    const normalized = normalizeAgentHost(raw);
    if (normalized === undefined) {
      throw new Error(`network host entry is not a valid hostname: ${JSON.stringify(raw)}`);
    }
    if (normalized.startsWith('*.')) {
      throw new Error(
        `network host entry is a wildcard, which never matches through the ` +
          `supervisor DNS-mapping path on OpenShell 0.1.5 (spike S11 Q1 probes 4/5): ` +
          `${JSON.stringify(raw)}`,
      );
    }
    collected.push({ host: normalized, source, rule });
  };
  for (const host of harnessNetworkBaseline(input.harness)) {
    collect(host, 'baseline');
  }
  for (const host of input.agentHosts) {
    collect(host, 'agent');
  }
  for (const rule of input.approvedRules) {
    if (!Number.isInteger(rule.port) || rule.port < 1 || rule.port > 65535) {
      throw new Error(
        `approved rule port is not an integer in 1-65535: ${JSON.stringify(rule.port)}`,
      );
    }
    collect(rule.host, 'approved', rule);
  }

  // 2. Dedupe case-insensitively (normalize lowercases), keeping
  //    first-seen order and the union of sources.
  const hosts: EffectiveNetworkHost[] = [];
  const byHost = new Map<string, EffectiveNetworkHost>();
  for (const { host, source } of collected) {
    const existing = byHost.get(host);
    if (existing !== undefined) {
      if (!existing.sources.includes(source)) {
        (existing.sources as NetworkHostSource[]).push(source);
      }
      continue;
    }
    const entry: EffectiveNetworkHost = {
      host,
      sources: [source],
      allowed: false,
      blockedByAdmin: false,
    };
    byHost.set(host, entry);
    hosts.push(entry);
  }

  // 3. Ceiling filter — a host not provably inside the ceiling is never
  //    emitted as a rule (the acceptance invariant). A baseline/agent
  //    host gets the default (port 443, harness binaries) entry; an
  //    approved-only host does not (its rule comes from the chunk).
  const binaries = input.binaries ?? HARNESS_BINARIES[input.harness];
  const allowedEntries: Array<{ host: string; rule?: ApprovedNetworkRule }> = [];
  for (const entry of hosts) {
    if (adminCeilingAllows(input.globalAllow, entry.host)) {
      entry.allowed = true;
      if (entry.sources.includes('baseline') || entry.sources.includes('agent')) {
        allowedEntries.push({ host: entry.host });
      }
    } else {
      entry.blockedByAdmin = true;
    }
  }
  for (const { host, rule } of collected) {
    if (rule !== undefined && byHost.get(host)?.allowed === true) {
      allowedEntries.push({ host, rule });
    }
  }

  // 4. Rules from allowed entries: the harness table (or `input.binaries`)
  //    for baseline/agent entries, the approved rule's own list for
  //    approved; port 443 for baseline/agent, the chunk's for approved;
  //    dedupe by (host, port) merging binaries by sorted union.
  const rules: NetworkPolicyRule[] = [];
  const byKey = new Map<string, NetworkPolicyRule>();
  for (const { host, rule } of allowedEntries) {
    const port = rule !== undefined ? rule.port : 443;
    const entryBinaries = rule !== undefined ? rule.binaries : binaries;
    const key = `${host}\u0000${port}`;
    const existing = byKey.get(key);
    if (existing !== undefined) {
      (existing.binaries as string[]) = Array.from(
        new Set([...existing.binaries, ...entryBinaries]),
      ).sort();
      continue;
    }
    const composed: NetworkPolicyRule = { host, port, binaries: [...entryBinaries].sort() };
    byKey.set(key, composed);
    rules.push(composed);
  }
  if (rules.length > MAX_RULES) {
    throw new Error(`composed network policy exceeds ${MAX_RULES} rules (${rules.length})`);
  }

  // 5. Mode: `'*'` in the ceiling = open.
  return {
    harness: input.harness,
    network: {
      mode: hasStar ? 'open' : 'allowlist',
      globalAllow: input.globalAllow,
      binaries,
      rules,
      hosts,
    },
  };
}
