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
