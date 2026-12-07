// Per-operation defense-in-depth caps for the facade's raw pagination loops
// (#118/#181/#113): each loop is otherwise bounded only by the gateway's
// `nextPageToken`, and a non-conformant gateway could loop forever. 100
// pages × the gateway-default page size (100) = 10 000 entries, far beyond
// any realistic set. This module has no imports so non-gateway code — the
// reconciler's lease envelope (reconciler/lease.ts) — can price the profile
// list's operation bound without loading the SDK client module.

/** `listPlatformProfiles` and `listProviders`'s per-page loops (#118). */
export const PROFILE_LIST_MAX_PAGES = 100;

/** `listSandboxes`'s per-page loop (#181). */
export const SANDBOX_LIST_MAX_PAGES = 100;

/** `listServices`'s per-page loop (#113). */
export const SERVICE_LIST_MAX_PAGES = 100;

/** #401 — the create leg's retry interval while the gateway's kubernetes
 *  driver reports the previous sandbox's workload Pod still holds the volume
 *  (`agents/runtime.ts` `createSandboxWaitingForPodReap`). The retry window is
 *  the deployment's `AGENT_SANDBOX_DELETE_TIMEOUT_MS` (the delete whose Pod is
 *  being reaped), and the reconciler lease envelope prices the resulting
 *  create calls (`reconciler/lease.ts`), so the interval lives here — this
 *  module has no imports. 10 s keeps a 45 s delete budget at ~5 retries
 *  (`lessons.md`: the Pod was gone within a minute, #224). */
export const POD_REAP_RETRY_MS = 10_000;
