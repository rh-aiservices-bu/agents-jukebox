// Admin module barrel (#90, 10.1): the harness catalog routes, their
// route-facing store seam and the body parsers for `app.ts`, `index.ts` and
// tests. Later M10 items (global policy, shared providers/volumes, quotas)
// add their own modules beside these.
export type { AdminRouteDeps } from './routes.js';
export { registerAdminRoutes } from './routes.js';
export type { HarnessStore } from './store.js';
export { bindHarnessStore } from './store.js';
export { parseCreateHarnessBody, parseUpdateHarnessBody } from './validation.js';
