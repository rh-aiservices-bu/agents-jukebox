import type { Harness } from './index.js';

export type NetworkHostSource = 'baseline' | 'agent' | 'approved';

/** One composed OpenShell network rule — the console-side semantic shape.
 *  Field set = S11 Q1's verdict (spike branch ff9e6073); the L4 envelope
 *  (protocol '' / enforcement ENFORCE / tls unset / no access / no rules /
 *  no allowedIps) is pinned once in the gateway mapper, not here. */
export interface NetworkPolicyRule {
  host: string; // lowercase hostname (wildcards rejected by the composer)
  port: number; // 443 for baseline/agent; the chunk's port for approved
  binaries: readonly string[]; // HARNESS_BINARIES[harness] for baseline/agent; the chunk's for approved
}

export interface ApprovedNetworkRule {
  host: string;
  port: number;
  binaries: readonly string[]; // the drafting chunk's binary list, not re-derived
}

export interface EffectiveNetworkHost {
  host: string;
  sources: readonly NetworkHostSource[]; // every contributor, order baseline → agent → approved
  allowed: boolean; // false = excluded from `rules`
  blockedByAdmin: boolean; // true iff the ceiling is the cause
}

export interface EffectivePolicy {
  harness: Harness;
  network: {
    mode: 'open' | 'allowlist';
    globalAllow: readonly string[]; // ['*'] when open
    binaries: readonly string[]; // the S8 list the rules were built with
    rules: readonly NetworkPolicyRule[];
    hosts: readonly EffectiveNetworkHost[];
  };
  apply: {
    mode: 'live' | 'restart-required';
    runningHarnessPicksUp: 'immediately' | 'new-connections' | 'not-until-restart';
  };
}
