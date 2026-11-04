// Admin module barrel (#90, 10.1; #91, 10.2): the harness catalog routes and
// their route-facing store seam, the global network policy routes and theirs,
// and the body parsers for `app.ts`, `index.ts` and tests. Later M10 items
// (shared providers/volumes, quotas) add their own modules beside these.
export {
  type NetworkPolicyRouteDeps,
  registerNetworkPolicyRoutes,
} from './network-policy-routes.js';
export { bindNetworkPolicyStore, type NetworkPolicyStore } from './network-policy-store.js';
export type { AdminRouteDeps } from './routes.js';
export { adminRouteErrorHandler, registerAdminRoutes } from './routes.js';
export type { HarnessStore } from './store.js';
export { bindHarnessStore } from './store.js';
export {
  parseCreateHarnessBody,
  parseUpdateGlobalNetworkPolicyBody,
  parseUpdateHarnessBody,
} from './validation.js';
