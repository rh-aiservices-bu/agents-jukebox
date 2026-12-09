export type Harness = 'ccbox' | 'ocbox' | 'qcbox' | 'cxbox' | 'ompbox' | 'hmbox';

export const HARNESS_NAMES: readonly Harness[] = [
  'ccbox',
  'ocbox',
  'qcbox',
  'cxbox',
  'ompbox',
  'hmbox',
];

// Unbounded on purpose: length is a separate NAME_MAX_LENGTH check at the
// call sites (agent create, shared-volume names), not part of the regex.
export const NAME_PATTERN = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/;
export const NAME_MAX_LENGTH = 63;

// The CLI each harness image puts on PATH (/usr/local/bin, #68 L2). The term
// bridge starts it inside the tmux session (#69).
export const HARNESS_CLI: Record<Harness, string> = {
  ccbox: 'claude',
  ocbox: 'opencode',
  qcbox: 'qwen',
  cxbox: 'codex',
  ompbox: 'omp',
  hmbox: 'hermes',
};

// Per-harness state dirs each harness needs in `read_write` (#68). Each dir
// is pre-created 0777 in the image and listed in
// `/etc/codebox/sandbox-state-dirs`. Landlock skips any path that does not
// exist at start, so the two lists must match exactly.
//
// #378 — hmbox's leaf is under the agent volume (`/sandbox/home`), not the
// ephemeral `/sandbox` root: the image copy exists for the contract check
// (which runs without the volume), the `hmbox-init` wrapper recreates the
// real directory inside the volume before the harness starts, and the
// filesystem policy already grants `/sandbox` hierarchically, so the path
// is neither a new grant nor a narrowing.
export const HARNESS_STATE_DIRS: Record<Harness, readonly string[]> = {
  ccbox: ['/sandbox/.claude'],
  ocbox: [
    '/sandbox/.config/opencode',
    '/sandbox/.local/share/opencode',
    '/sandbox/.local/state/opencode',
    '/sandbox/.cache/opencode',
  ],
  qcbox: ['/sandbox/.qwen'],
  cxbox: ['/sandbox/.codex'],
  ompbox: ['/sandbox/.omp'],
  hmbox: ['/sandbox/home/.hermes'],
};

// Agent configuration wire types, validators and reserved lists (#85).
export * from './agent-config.js';
// Agent entity and shares (ADR-010, ADR-011, #77).
export * from './agents.js';
// Approved network-rule show/revoke wire types and path builders (#193).
// See approved-rules.ts for the no-provenance revoke rule.
export * from './approved-rules.js';
export * from './auth.js';
// Admin global network policy wire types, the list bound and the path
// builder (#91, 10.2). See global-network-policy.ts for the no-bare-`*`
// rule and why the ceiling is non-secret.
export * from './global-network-policy.js';
// Per-harness network egress baselines (#71), derived from ccbox's
// firewall-domains*.txt. See network-baselines.ts for provenance and the
// refresh procedure.
// Per-harness egress binaries for the credential relay (#87, ADR-012
// § Amendment 2026-10-23). See harness-binaries.ts for provenance.
export * from './harness-binaries.js';
// Admin-curated harness catalog wire types, bounds, the invariant-5
// image-pin rule and the profile-template guard (#90, 10.1). See
// harness-catalog.ts for the template allow-list and why no credential
// value can pass through it.
export * from './harness-catalog.js';
// Per-harness platform-provider and harness-consumed credential env keys
// (#334, #394, M21). See harness-credentials.ts for the committed-profile
// provenance and the consistency guard.
export * from './harness-credentials.js';
// Save points and the memory remote (#381, M27): the tag/commit patterns, the
// URL and directory validators, the wire types and the API path builders.
// See memory.ts for the no-secret-in-the-URL rule.
export * from './memory.js';
export * from './network-baselines.js';
// Composed network-policy shapes (#86, 9.3): the console-side semantic
// rule/host/policy types the composer and the effective-policy route emit.
// See network-policy.ts for the S11-pinned field set.
export * from './network-policy.js';
// Pending network-request review wire types and path builders (#111).
// See network-requests.ts for the backend-only review-token rule.
export * from './network-requests.js';
// Record Store contract v0.2 offering shapes, provisioning wire types and
// the offering error codes (#365, M25). See offerings.ts.
export * from './offerings.js';
// Admin advanced policy panel wire types and path builders (#93, 10.4).
// See policy-admin.ts for the no-token rule and the audit-join shape.
export * from './policy-admin.js';
// DB-backed quotas singleton wire shapes and bounds (#94, 10.5). See
// quotas.ts for the seed/sentinel and live-usage rules.
export * from './quotas.js';
// Session-layer contract (#351, M23): event union, channel frames and
// commands, channel constants, the endpoint-exclusivity predicate and the
// session API shapes. See sessions.ts for D-A/D-B and invariant 9.
export * from './sessions.js';
// Shared provider/volume registries wire types and path builders (#92,
// 10.3). See shared-registry.ts for the registry-key rule (D1) and the
// metadata-only rule (invariant 3 — never a credential value).
export * from './shared-registry.js';
// Telegram notifications channel wire types, bounds and path builders (#390,
// M28 28.5). See telegram.ts for the code-only-in-a-DM rule and the
// content-free feed shape.
export * from './telegram.js';
// Terminal bridge protocol constants (#81).
export * from './term.js';
// Usage metering wire types, bounds and path builders (#388, M28 28.3). See
// usage.ts for the counts-only rule (invariant 9) and the own/admin row shapes.
export * from './usage.js';
