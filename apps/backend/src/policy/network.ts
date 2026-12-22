// Effective network policy composition (#86, 9.3, ADR-012): the admin
// ceiling (`BackendConfig.networkGlobalAllow`) filters the union of the
// harness baseline (#71), the agent's allowed hosts (#85), the attached
// shared providers' declared hosts (#92, source 'shared-provider'), the
// relayed credentials' declared hosts (#177, source 'credential',
// hosts-only) and the approved pending-rule chunks (#111) into the
// composed rule set. Field
// semantics are pinned by the S11 spike verdict (branch ff9e6073,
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
// deliberate 400, at the validation boundary). #171 softens exactly one
// source: an `approved` row that cannot be represented (a non-normalizing
// or wildcard host, a port outside 1–65535) is dropped and reported
// through the caller-supplied `onDroppedRule` callback instead of thrown
// — fail-loud stays for the baseline and agent sources (user input,
// validated at the API boundary).
//
// #354 — endpoint exclusivity (S18): when `sessionChannel` is given, ANY
// non-platform source naming the console's own host (`baseline`, `agent`,
// `shared-provider`, `credential`, `approved`/`advisor`) is dropped with
// reason `'console-host'` (never thrown: a stored row must not 502 the
// report/recreate), and a chat-declared harness gets ONE extra `platform`
// rule that the admin ceiling and blocklist never filter.

import {
  type ApprovedNetworkRule,
  consoleChannelHostname,
  consoleChannelPort,
  type EffectiveNetworkHost,
  type EffectivePolicy,
  HARNESS_BINARIES,
  type Harness,
  harnessNetworkBaseline,
  isConsoleChannelHost,
  GITHUB_ACCESS_BINARIES,
  GITHUB_ACCESS_HOSTS,
  MEMORY_PUSH_BINARIES,
  type NetworkHostSource,
  type NetworkPolicyRule,
  normalizeAgentHost,
  SESSION_CHANNEL_BINARIES,
} from '@agents-jukebox/shared';

export const MAX_RULES = 512;

/** #354 — the console's own channel endpoint and whether this harness
 *  declares chat. Present = endpoint exclusivity applies; `chatDeclared`
 *  also emits the platform rule. */
export interface SessionChannelPolicyInput {
  publicOrigin: string;
  chatDeclared: boolean;
}

// Set once from S11's Q2/Q3 verdict: host additions AND removals apply
// live (the supervisor settings poll reloads within ~10 s) and a running
// harness's next connection picks the change up immediately. Not config,
// not computed per request; #89 renders it as copy.
export const NETWORK_POLICY_APPLY = {
  mode: 'live',
  runningHarnessPicksUp: 'immediately',
} as const;

/** One ceiling entry vs one host — the matcher BOTH lists use (never a
 *  second matcher, #91): exact equality admits, and a `*.d` entry admits
 *  `entry` iff `entry` ends with `.d` and has strictly more labels than `d`.
 *  The apex `d` is NOT covered by `*.d` (stricter = the safe failure mode;
 *  ops list the apex explicitly). A bare `*` is not an entry in either list
 *  (`mode: 'open'` is its representation) and never matches here. */
function ceilingEntryMatches(ceiling: string, entry: string): boolean {
  if (ceiling === entry) {
    return true;
  }
  if (ceiling.startsWith('*.')) {
    const labels = ceiling.slice(2).split('.');
    const entryLabels = entry.split('.');
    return entry.endsWith(`.${ceiling.slice(2)}`) && entryLabels.length > labels.length;
  }
  return false;
}

/** The admin ceiling check (fail-closed): a host is admitted only when it
 *  is provably inside the ceiling.
 *  - #91 deny precedence — a host matching the BLOCKLIST is refused first,
 *    whatever the mode or an allowlist match says (a host in both lists is
 *    blocked). A rogue bare `*` in the blocklist blocks everything (the
 *    write path and the store both refuse it; fail-closed if one slips).
 *  - `['*']` (the loader guarantees `*` is alone) admits everything else;
 *  - then `ceilingEntryMatches` over the allowlist entries;
 *  - anything unproven is refused. */
export function adminCeilingAllows(
  globalAllow: readonly string[],
  entry: string,
  globalBlock: readonly string[] = [],
): boolean {
  if (
    globalBlock.includes('*') ||
    globalBlock.some((blocked) => ceilingEntryMatches(blocked, entry))
  ) {
    return false;
  }
  if (globalAllow[0] === '*') {
    return true;
  }
  return globalAllow.some((ceiling) => ceilingEntryMatches(ceiling, entry));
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
 *  - more than `MAX_RULES` composed rules.
 *
 *  #171: an `approved` rule that cannot be represented — a port that is
 *  not an integer in 1–65535, a host failing `normalizeAgentHost`, or a
 *  host normalizing to a `*.` wildcard — is NOT thrown: it is skipped
 *  and reported through `onDroppedRule` (a bad stored row must not take
 *  the effective-policy report, the PUT live apply and every recreate
 *  down with a 502). The baseline and agent sources keep the throws
 *  above.
 */
export function composeEffectiveNetworkPolicy(input: {
  harness: Harness;
  agentHosts: readonly string[]; // AgentConfig.allowedHosts (#85)
  approvedRules: readonly ApprovedNetworkRule[]; // agent_approved_rules rows (#111), read at the three composition sites
  globalAllow: readonly string[]; // BackendConfig.networkGlobalAllow / the admin policy's allowlist
  // #91 — the admin policy's blocklist (deny precedence). Omitted = `[]`
  // (the env fallback path composes byte-identically to pre-#91).
  globalBlock?: readonly string[];
  // #92 — the attached shared providers' declared hosts, treated EXACTLY
  // like 'agent' entries (D4): normalized fail-loud (a wildcard throws, as
  // everywhere — the registration parser already refuses storing one),
  // port 443, HARNESS_BINARIES[harness]. Omitted = [] (byte-identical to
  // pre-#92).
  sharedHosts?: readonly string[];
  // #177 — the relayed credentials' declared hosts, normalized fail-loud
  // EXACTLY like agent/shared entries (a wildcard throws — the relay
  // parser already refuses storing one), but HOSTS-ONLY provenance: even
  // when the ceiling admits one, no rule is composed (the rule-emission
  // condition below excludes 'credential'). The enforcement point is the
  // provider profile the relay already creates — path-scoped `/v1/**` on
  // 443 — and a composed rule would widen that grant to all paths on
  // 443 at the policy layer. Omitted = `[]` (byte-identical to
  // pre-#177).
  credentialHosts?: readonly string[];
  // #514 — the save-point remote's push endpoints (host + port), read from
  // the owner's stored remote. Admitted like every other source (admin
  // ceiling, deny precedence, console-host drop) and composed as ONE rule per
  // endpoint with MEMORY_PUSH_BINARIES (git's HTTPS helper), never the
  // harness binaries: the push is a git action, not an inference call. The
  // rule names only the host/port the owner's remote names — no baseline is
  // widened. Omitted = byte-identical to pre-#514.
  pushHosts?: readonly { host: string; port: number }[];
  binaries?: readonly string[]; // default HARNESS_BINARIES[harness]
  // #171 — receives every dropped `approved` row: the RAW host (the only
  // representation that exists for an unnormalizable one), its port as
  // stored, and the reason. Hosts and port numbers only — never a
  // credential value, never a token (invariant 3). #354 adds
  // `'console-host'`: any non-platform source naming the console's own
  // host is dropped (endpoint exclusivity, S18), never thrown.
  onDroppedRule?: (drop: {
    host: string;
    port: number;
    reason: 'invalid-host' | 'wildcard' | 'invalid-port' | 'console-host';
  }) => void;
  // #354 — the console's channel endpoint and this harness's chat
  // declaration. Omitted = byte-identical to pre-#354 (no platform rule,
  // no console-host drop).
  sessionChannel?: SessionChannelPolicyInput;
  // #638 (M43) — the GitHub egress hosts this agent gets when the deployment
  // configures a GitHub App. `true` composes ONE rule per host in
  // GITHUB_ACCESS_HOSTS (443, the git/gh executables), admission still
  // subject to the admin ceiling and the console-host drop. Omitted/false =
  // byte-identical to pre-#638.
  githubAccess?: boolean;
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
  // #354 — the console's own host (undefined = unparsable: no platform rule,
  // no drop — fail-closed; AUTH_PUBLIC_URL is validated at boot).
  const consoleHost =
    input.sessionChannel === undefined
      ? undefined
      : consoleChannelHostname(input.sessionChannel.publicOrigin);

  // 1. Collect baseline → agent → shared-provider → credential →
  //    memory-remote → approved, normalizing each. A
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
    // #354 — endpoint exclusivity (S18): a non-platform source naming the
    // console host is dropped and reported, never thrown (a bad stored row
    // must not 502 the report/recreate). The predicate handles the
    // trailing-dot/port/case spellings.
    if (
      input.sessionChannel !== undefined &&
      isConsoleChannelHost(raw, input.sessionChannel.publicOrigin)
    ) {
      input.onDroppedRule?.({ host: normalized, port: rule?.port ?? 443, reason: 'console-host' });
      return;
    }
    collected.push({ host: normalized, source, rule });
  };
  for (const host of harnessNetworkBaseline(input.harness)) {
    collect(host, 'baseline');
  }
  for (const host of input.agentHosts) {
    collect(host, 'agent');
  }
  for (const host of input.sharedHosts ?? []) {
    collect(host, 'shared-provider');
  }
  for (const host of input.credentialHosts ?? []) {
    collect(host, 'credential');
  }
  // #638 (M43) — the GitHub hosts. Provenance is its own source (the
  // report explains why git/gh is allowed there); the rule binary list is
  // the git/gh set below, never the harness table.
  const githubHosts: Array<{ host: string; port: number }> = [];
  if (input.githubAccess) {
    for (const raw of GITHUB_ACCESS_HOSTS) {
      // Endpoint exclusivity wins over the github source: a host that is
      // the console's own host composes no rule (a mis-configured App base is
      // dropped, never smuggled past the console-host drop).
      if (
        input.sessionChannel !== undefined &&
        isConsoleChannelHost(raw, input.sessionChannel.publicOrigin)
      ) {
        input.onDroppedRule?.({ host: raw, port: 443, reason: 'console-host' });
        continue;
      }
      const normalized = normalizeAgentHost(raw);
      if (normalized === undefined || normalized.startsWith('*.')) {
        input.onDroppedRule?.({
          host: raw,
          port: 443,
          reason: normalized === undefined ? 'invalid-host' : 'wildcard',
        });
        continue;
      }
      collect(normalized, 'github-access');
      githubHosts.push({ host: normalized, port: 443 });
    }
  }

  // #514 — the push endpoints. Provenance is its own source so the report
  // explains why git's helper is allowed to this host; the rule binary list
  // comes from the push set below, not the harness table.
  //
  // Security review (2026-12-08): this loop must enforce the #354 console-host
  // exclusivity ITSELF. `collect()` drops the console host from `collected`,
  // but a later §4c gate would still see the chat-declared `platform` entry
  // (`allowed: true`, never ceiling-filtered) and compose the push binaries
  // for it — admitting an arbitrary HTTP client to the channel endpoint.
  // Skip (and report) the console host before `collect`. A stored remote is
  // user data: an unrepresentable host is dropped and reported exactly like a
  // bad approved row (#171), never thrown — a stored row must not brick every
  // later create/recompose.
  const pushEndpoints: Array<{ host: string; port: number }> = [];
  for (const endpoint of input.pushHosts ?? []) {
    if (
      input.sessionChannel !== undefined &&
      isConsoleChannelHost(endpoint.host, input.sessionChannel.publicOrigin)
    ) {
      const normalized = normalizeAgentHost(endpoint.host);
      input.onDroppedRule?.({
        host: normalized ?? endpoint.host,
        port: endpoint.port,
        reason: 'console-host',
      });
      continue;
    }
    const normalized = normalizeAgentHost(endpoint.host);
    if (normalized === undefined || normalized.startsWith('*.')) {
      input.onDroppedRule?.({
        host: endpoint.host,
        port: endpoint.port,
        reason: normalized === undefined ? 'invalid-host' : 'wildcard',
      });
      continue;
    }
    collect(normalized, 'memory-remote');
    pushEndpoints.push({ host: normalized, port: endpoint.port });
  }
  for (const rule of input.approvedRules) {
    // #171: a stored approved row that cannot be represented is dropped
    // and reported, never thrown — even with #193's revoke path, a bad row
    // (a future import, a manual insert, a schema change) would 502 the
    // effective-policy report, the PUT live apply and every recreate until
    // someone noticed and revoked it. The drop keeps those surfaces alive
    // in the meantime. The drop report carries the RAW host (for an
    // unnormalizable entry that is the only representation that exists)
    // and the port as stored.
    if (!Number.isInteger(rule.port) || rule.port < 1 || rule.port > 65535) {
      input.onDroppedRule?.({ host: rule.host, port: rule.port, reason: 'invalid-port' });
      continue;
    }
    const normalized = normalizeAgentHost(rule.host);
    if (normalized === undefined) {
      input.onDroppedRule?.({ host: rule.host, port: rule.port, reason: 'invalid-host' });
      continue;
    }
    if (normalized.startsWith('*.')) {
      input.onDroppedRule?.({ host: rule.host, port: rule.port, reason: 'wildcard' });
      continue;
    }
    // #354 — endpoint exclusivity: an approved/advisor row naming the
    // console host is dropped (never thrown) so the report keeps rendering.
    if (
      input.sessionChannel !== undefined &&
      isConsoleChannelHost(rule.host, input.sessionChannel.publicOrigin)
    ) {
      input.onDroppedRule?.({ host: rule.host, port: rule.port, reason: 'console-host' });
      continue;
    }
    // #93/#112 (c): the rule's own origin is the source label — an
    // advisor-proposed chunk contributes `'advisor'`, a denial-origin
    // chunk `'approved'` (the pre-#93 behavior, unchanged).
    collected.push({
      host: normalized,
      source: rule.origin === 'advisor' ? 'advisor' : 'approved',
      rule,
    });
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
  //    emitted as a rule (the acceptance invariant). #91: the blocklist is
  //    part of the ceiling (deny precedence), so a blocked host gets
  //    `blockedByAdmin: true` exactly like an allowlist miss. A baseline/
  //    agent or shared-provider host gets the default (port 443, harness
  //    binaries) entry; an approved-only host does not (its rule comes
  //    from the chunk).
  const globalBlock = input.globalBlock ?? [];
  const binaries = input.binaries ?? HARNESS_BINARIES[input.harness];
  const allowedEntries: Array<{ host: string; rule?: ApprovedNetworkRule }> = [];
  for (const entry of hosts) {
    if (adminCeilingAllows(input.globalAllow, entry.host, globalBlock)) {
      entry.allowed = true;
      if (
        entry.sources.includes('baseline') ||
        entry.sources.includes('agent') ||
        entry.sources.includes('shared-provider')
      ) {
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

  // 3b. #354 — the platform rule: the console's own channel endpoint is
  // reachable from the sandbox whenever this harness declares chat, in
  // ADDITION to the ceiling (the chat cannot work without it; owner
  // decision 2026-12-03). Never filtered by `adminCeilingAllows` or
  // `globalBlock`, never removable through an admin route.
  let platformRule: { host: string; port: number } | undefined;
  if (input.sessionChannel?.chatDeclared === true && consoleHost !== undefined) {
    const port = consoleChannelPort(input.sessionChannel.publicOrigin) ?? 443;
    const entry: EffectiveNetworkHost = {
      host: consoleHost,
      sources: ['platform'],
      allowed: true,
      blockedByAdmin: false,
    };
    hosts.push(entry);
    byHost.set(consoleHost, entry);
    platformRule = { host: consoleHost, port };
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
  // 4b. #354 — append the platform rule (dedupe by (host, port), merging
  // binaries if a rule already exists). After the loop so a pre-existing
  // rule on the same endpoint keeps one entry; before the budget check so
  // the platform rule is counted exactly once.
  if (platformRule !== undefined) {
    const key = `${platformRule.host}\u0000${platformRule.port}`;
    const existing = byKey.get(key);
    if (existing !== undefined) {
      (existing.binaries as string[]) = Array.from(
        new Set([...existing.binaries, ...SESSION_CHANNEL_BINARIES]),
      ).sort();
    } else {
      const composed: NetworkPolicyRule = {
        host: platformRule.host,
        port: platformRule.port,
        binaries: [...SESSION_CHANNEL_BINARIES],
      };
      byKey.set(key, composed);
      rules.push(composed);
    }
  }
  // 4b bis. #638 (M43) — the GitHub rule(s): one per admitted host, merged
  // by (host, port) with any rule already present (a baseline host keeps the
  // harness binaries and gains git's transport helpers). A ceiling-blocked
  // host stays a `blockedByAdmin` report entry and composes nothing.
  for (const endpoint of githubHosts) {
    if (byHost.get(endpoint.host)?.allowed !== true) {
      continue;
    }
    const key = `${endpoint.host}\u0000${endpoint.port}`;
    const existing = byKey.get(key);
    if (existing !== undefined) {
      (existing.binaries as string[]) = Array.from(
        new Set([...existing.binaries, ...GITHUB_ACCESS_BINARIES]),
      ).sort();
      continue;
    }
    const composed: NetworkPolicyRule = {
      host: endpoint.host,
      port: endpoint.port,
      binaries: [...GITHUB_ACCESS_BINARIES].sort(),
    };
    byKey.set(key, composed);
    rules.push(composed);
  }

  // 4c. #514 — the save-point push rule(s): one per admitted remote endpoint,
  // merged by (host, port) with any rule already present (a baseline host
  // such as github.com keeps the harness binaries and gains git's HTTPS
  // helper). A ceiling-blocked host stays a `blockedByAdmin` report entry and
  // composes nothing.
  for (const endpoint of pushEndpoints) {
    if (byHost.get(endpoint.host)?.allowed !== true) {
      continue;
    }
    const key = `${endpoint.host}\u0000${endpoint.port}`;
    const existing = byKey.get(key);
    if (existing !== undefined) {
      (existing.binaries as string[]) = Array.from(
        new Set([...existing.binaries, ...MEMORY_PUSH_BINARIES]),
      ).sort();
      continue;
    }
    const composed: NetworkPolicyRule = {
      host: endpoint.host,
      port: endpoint.port,
      binaries: [...MEMORY_PUSH_BINARIES].sort(),
    };
    byKey.set(key, composed);
    rules.push(composed);
  }
  if (rules.length > MAX_RULES) {
    throw new Error(`composed network policy exceeds ${MAX_RULES} rules (${rules.length})`);
  }

  // 5. Mode: `'*'` in the ceiling = open. #91 echoes the blocklist so every
  //    report can explain a `blockedByAdmin` host without a second read.
  return {
    harness: input.harness,
    network: {
      mode: hasStar ? 'open' : 'allowlist',
      globalAllow: input.globalAllow,
      globalBlock,
      binaries,
      rules,
      hosts,
    },
  };
}

/** #171 — the approval budget guard (pure): would composing with the
 *  candidate added stay within `MAX_RULES`? It runs the composer itself
 *  (never a second matcher — the seam rule) with `globalAllow: ['*']`,
 *  so the count is the CEILING-BLIND projection: an admin's approval of a
 *  ceiling-blocked host IS recorded today and becomes a composed rule the
 *  moment the admin policy admits the host, so blocked rows must be
 *  budgeted now or a later ceiling widening re-opens the brick. One rule
 *  per distinct (host, port) across baseline ∪ typed ∪ stored ∪
 *  candidate — a duplicate approval dedupes, it does not add.
 *
 *  Conservative by design: the guard may refuse an approval whose true
 *  composed count would fit today (accepted trade-off). The `catch`
 *  covers the composer's fail-loud leftovers reaching this path — a bad
 *  baseline/agent entry (their callers compose first anyway) and the
 *  MAX_RULES throw itself: over budget ⇒ false.
 *
 *  Approve-path-only by contract: the create/PUT paths keep the
 *  composer's own MAX_RULES throw as the last-resort 502 invariant.
 */
export function withinRuleBudget(input: {
  harness: Harness;
  agentHosts: readonly string[];
  approvedRules: readonly ApprovedNetworkRule[];
  // #92 — the attached shared providers' hosts: the projection must count
  // what recreate will compose (the seam rule).
  sharedHosts?: readonly string[];
  // #354 — a chat-declared harness's platform rule is counted too (passed
  // straight through to the composer by the spread below).
  sessionChannel?: SessionChannelPolicyInput;
  // #514 — the push rule is counted too (the create composer emits it).
  pushHosts?: readonly { host: string; port: number }[];
}): boolean {
  try {
    const composed = composeEffectiveNetworkPolicy({ ...input, globalAllow: ['*'] });
    return composed.network.rules.length <= MAX_RULES;
  } catch {
    return false;
  }
}
