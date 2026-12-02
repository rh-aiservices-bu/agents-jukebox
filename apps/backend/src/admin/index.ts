// Admin module barrel (#90, 10.1; #91, 10.2; #94, 10.5; #93, 10.4; #92,
// 10.3): the harness catalog routes and the quotas read/write, their
// route-facing store seam, the global network policy routes and theirs, the
// per-agent policy panel routes and theirs, the shared provider/volume
// registry routes and theirs, and the body parsers for `app.ts`, `index.ts`
// and tests.

export {
  type NetworkPolicyRouteDeps,
  registerNetworkPolicyRoutes,
} from './network-policy-routes.js';
export { bindNetworkPolicyStore, type NetworkPolicyStore } from './network-policy-store.js';
export type { PolicyReportGateway, PolicyRouteDeps } from './policy.js';
export { registerPolicyRoutes } from './policy.js';
export {
  POLICY_PUSH_CONCURRENCY,
  POLICY_PUSH_LOCK_WAIT_MS,
  type PolicyPushAgentOutcome,
  type PolicyPushDeps,
  type PolicyPushOutcome,
  type PolicyPushReport,
  runPolicyPush,
} from './policy-push.js';
export type { QuotaRouteDeps } from './quotas.js';
export { registerQuotaRoutes } from './quotas.js';
export type { AdminRouteDeps, HarnessProfileRefresh } from './routes.js';
export { adminRouteErrorHandler, registerAdminRoutes } from './routes.js';
export type { SharedRegistryRouteDeps } from './shared-registry-routes.js';
export { registerSharedRegistryRoutes } from './shared-registry-routes.js';
export type { HarnessStore, QuotasStore, SharedRegistryStore } from './store.js';
export { bindHarnessStore, bindQuotasStore, bindSharedRegistryStore } from './store.js';
export {
  parseCreateHarnessBody,
  parseCreateSharedProviderBody,
  parseCreateSharedVolumeBody,
  parseUpdateGlobalNetworkPolicyBody,
  parseUpdateHarnessBody,
  parseUpdateQuotasBody,
} from './validation.js';
