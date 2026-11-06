// Admin module barrel (#90, 10.1; #91, 10.2; #94, 10.5; #93, 10.4): the
// harness catalog routes and the quotas read/write, their route-facing
// store seam, the global network policy routes and theirs, the per-agent
// policy panel routes and theirs, and the body parsers for `app.ts`,
// `index.ts` and tests. Later M10 items (shared providers/volumes) add
// their own modules beside these.

export {
  type NetworkPolicyRouteDeps,
  registerNetworkPolicyRoutes,
} from './network-policy-routes.js';
export { bindNetworkPolicyStore, type NetworkPolicyStore } from './network-policy-store.js';
export type { PolicyReportGateway, PolicyRouteDeps } from './policy.js';
export { registerPolicyRoutes } from './policy.js';
export type { QuotaRouteDeps } from './quotas.js';
export { registerQuotaRoutes } from './quotas.js';
export type { AdminRouteDeps } from './routes.js';
export { adminRouteErrorHandler, registerAdminRoutes } from './routes.js';
export type { HarnessStore, QuotasStore } from './store.js';
export { bindHarnessStore, bindQuotasStore } from './store.js';
export {
  parseCreateHarnessBody,
  parseUpdateGlobalNetworkPolicyBody,
  parseUpdateHarnessBody,
  parseUpdateQuotasBody,
} from './validation.js';
