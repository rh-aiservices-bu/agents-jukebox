// Barrel exports only what app.ts/index.ts consume through it
// (createAgentAccess, registerAgentRoutes, bindAgentStore, AgentStore,
// AgentVolumes/createAgentVolumes/loadAgentVolumeConfig,
// AgentLimits/loadAgentLimits, AgentRuntime/createAgentRuntime/
// loadAgentRuntimeConfig, #179's loadAgentLockConfig); everything else
// (access decisions, validation, the withAgentLock primitive) is imported
// by its own module path, including from tests — keep it that way rather
// than re-exporting symbols no one imports from here.

export { createAgentAccess } from './access.js';
export {
  type AgentLockConfig,
  configureAgentLockPool,
  loadAgentLockConfig,
} from './agent-lock.js';
export { type AgentLimits, loadAgentLimits } from './limits.js';
export {
  createPendingNetworkRequestCounts,
  type PendingNetworkRequestCounts,
} from './network-request-counts.js';
export {
  createNetworkCeiling,
  type NetworkCeiling,
  type NetworkRequestRouteDeps,
  registerNetworkRequestRoutes,
} from './network-requests.js';
export { createPresenceCollector } from './presence/collector.js';
export { type ProvisionRouteDeps, registerProvisionRoutes } from './provision-routes.js';
export { type AgentRouteDeps, registerAgentRoutes } from './routes.js';
export {
  type AgentRuntime,
  type AgentRuntimeConfig,
  createAgentRuntime,
  loadAgentRuntimeConfig,
} from './runtime.js';
export { type AgentStore, bindAgentStore } from './store.js';
export { type AgentVolumes, createAgentVolumes, loadAgentVolumeConfig } from './volumes.js';
