// The admin network ceiling's runtime source (#91, 10.2; ADR-012 amendment
// 2026-11-04). The ceiling used to be a boot-time env value captured in
// closures; an admin edit could not reach the four consumption sites — the
// effective-policy report, the PUT-config live apply, create/recreate and the
// pending-review projection — without a redeploy, and a new source that
// changes at runtime would leave the projection disagreeing with them (plan
// review finding M1). This module is the ONE source all four read.
//
// Resolution: a TTL cache. A boot-time closure is the defect above; a
// per-request database read adds a round trip to every effective-policy GET,
// PUT config, create/recreate and review projection. The TTL cache matches
// the shipped pattern for this exact shape (`agents/network-request-counts.ts`
// — 15 s window, injectable, warn sink) and bounds staleness to the same
// order as S11's ~10 s supervisor settings poll: a ceiling change cannot
// reach a running sandbox faster than that anyway. `invalidate()` makes the
// writing instance immediate; other replicas converge within the TTL.
//
// Fail-closed: a failed refresh serves the last-known ceiling plus ONE warn
// and never falls open to `['*']`; a cold failure (no cache) rejects so the
// callers' existing error mapping answers (sanitized 502 / 500), never a
// silently widened ceiling. Pure of database imports: the read is injected
// (the `createPendingNetworkRequestCounts` pattern), so route and store tests
// need no Postgres.
import type { GlobalNetworkMode, GlobalNetworkPolicySource } from '@agents-jukebox/shared';

/** The counts precedent: the supervisor's settings poll is ~10 s, so a 15 s
 *  ceiling window keeps every surface within the same order as the change
 *  can reach a sandbox. */
export const NETWORK_CEILING_TTL_MS = 15_000;

/** The ceiling as composition consumes it. `globalAllow` is `['*']` when the
 *  effective mode is open; `globalBlock` is the deny list (deny precedence —
 *  a host here is never a rule, in either mode). */
export interface CeilingState {
  globalAllow: readonly string[];
  globalBlock: readonly string[];
  source: GlobalNetworkPolicySource;
}

export interface NetworkCeilingProvider {
  /** TTL-cached; a cold failure rejects. */
  get(): Promise<CeilingState>;
  /** The admin write calls this: the next `get()` reloads. */
  invalidate(): void;
}

interface CacheEntry {
  value: CeilingState;
  expiresAt: number;
}

export function createNetworkCeilingProvider(deps: {
  load: () => Promise<CeilingState>;
  ttlMs?: number;
  // Injectable warn sink: exactly one `warn` per failed refresh, carrying the
  // error's code/message only (never a payload). Optional so unit tests pass
  // a spy and route-less apps stay silent.
  log?: { warn(obj: unknown, msg: string): void };
}): NetworkCeilingProvider {
  const ttlMs = deps.ttlMs ?? NETWORK_CEILING_TTL_MS;
  let entry: CacheEntry | undefined;
  // Bumped by `invalidate()`: a `load()` that started before the admin write
  // may resolve after it with the OLD ceiling (the read raced the write). Its
  // result is discarded rather than re-cached, so the writing replica cannot
  // serve a stale ceiling for a further TTL after an admin edit (security
  // review r1 L1).
  let generation = 0;

  return {
    async get() {
      const now = Date.now();
      if (entry !== undefined && entry.expiresAt > now) {
        return entry.value;
      }
      const startedAt = generation;
      try {
        const value = await deps.load();
        if (startedAt === generation) {
          entry = { value, expiresAt: Date.now() + ttlMs };
          return value;
        }
        // An invalidate landed while this read was in flight: the answer is
        // already superseded, so re-read on the next call and answer with
        // whatever is current (the just-invalidated last-known entry, or a
        // fresh read) rather than caching the race's stale value.
        if (entry !== undefined) {
          return entry.value;
        }
        const fresh = await deps.load();
        entry = { value: fresh, expiresAt: Date.now() + ttlMs };
        return fresh;
      } catch (err) {
        if (entry === undefined) {
          // Cold failure: nothing honest to serve — fail closed through the
          // caller's own error mapping.
          throw err;
        }
        // Stale refresh: serve the last-known ceiling (never `['*']`) and
        // retry on the next call (`expiresAt` already passed).
        deps.log?.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'network ceiling refresh failed — serving the last-known ceiling',
        );
        return entry.value;
      }
    },

    invalidate() {
      generation += 1;
      // Keep the value, expire it: the admin write forces a reload, and a
      // transient read failure right after the write still serves the
      // last-known ceiling instead of a cold failure.
      if (entry !== undefined) {
        entry = { value: entry.value, expiresAt: 0 };
      }
    },
  };
}

/** The stored singleton, structurally — `GlobalNetworkPolicyRow` from
 *  `db/stores/global-network-policy-store.ts` satisfies it. Declared here so
 *  this module imports nothing from `db/` (the row read is injected), only
 *  shared types. */
export interface StoredCeilingRow {
  mode: GlobalNetworkMode;
  allowedHosts: readonly string[];
  blockedHosts: readonly string[];
}

/** Pure mapping from the stored singleton to the composed ceiling. An absent
 *  row means the deployment default is still in effect (`source: 'env'`).
 *  `open` → `['*']` (the loader's representation); `allowlist` passes the
 *  stored entries through — an empty allowlist row (only a manual INSERT can
 *  produce one; the API refuses it) falls to the composer's empty-ceiling
 *  throw, a sanitized 5xx, which is the fail-closed direction. */
export function ceilingStateFromRow(
  row: StoredCeilingRow | undefined,
  envFallback: readonly string[],
): CeilingState {
  if (row === undefined) {
    return { globalAllow: envFallback, globalBlock: [], source: 'env' };
  }
  return {
    globalAllow: row.mode === 'open' ? ['*'] : row.allowedHosts,
    globalBlock: row.blockedHosts,
    source: 'database',
  };
}

/** The one call every composition site makes: the provider's fresh state, or
 *  the explicit env fallback when no provider is wired (tests, DB-free apps).
 *  Never a silent widening — the fallback IS the boot env value. */
export async function resolveCeiling(
  provider: NetworkCeilingProvider | undefined,
  envFallback: readonly string[],
): Promise<CeilingState> {
  if (provider === undefined) {
    return { globalAllow: envFallback, globalBlock: [], source: 'env' };
  }
  return provider.get();
}

/** #92 (r2 low) — the attached shared providers' declared hosts for one
 *  agent, read through the same store the attachment routes write. ONE
 *  derivation for the three wiring sites (the #171 budget guard's
 *  `listSharedProviderHosts`, the effective-policy report's producer and
 *  `index.ts`'s admin.policy closure) so they cannot drift apart. The
 *  summary rows already carry exactly the `providerName + hosts` shape the
 *  dep type wants. The store seam is structural — every consumer already
 *  holds a `listAttachedSharedProviders`. */
export function deriveSharedProviderHosts(store: {
  listAttachedSharedProviders(agentId: string): Promise<Array<{ hosts: readonly string[] }>>;
}): (agentId: string) => Promise<readonly string[]> {
  return (agentId: string) =>
    store
      .listAttachedSharedProviders(agentId)
      .then((rows) => rows.flatMap((provider) => provider.hosts));
}

/** #342 — the attached shared providers' env-var NAMES for one agent,
 *  through the same store the attachment routes write (the
 *  `deriveSharedProviderHosts` shape): the credential create guard's new
 *  `attached shared providers` source. The summary rows already carry
 *  exactly the `providerName + envVar` shape the dep type wants — names
 *  only, never a value (invariant 3). */
export function deriveSharedProviderEnvVars(store: {
  listAttachedSharedProviders(
    agentId: string,
  ): Promise<Array<{ providerName: string; envVar: string }>>;
}): (agentId: string) => Promise<readonly { providerName: string; envVar: string }[]> {
  return (agentId: string) => store.listAttachedSharedProviders(agentId);
}
