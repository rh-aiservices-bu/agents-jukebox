// Barrel exports only what app.ts/index.ts consume through it
// (createAgentAccess, registerAgentRoutes, bindAgentStore, AgentStore);
// everything else (access decisions, validation) is imported by its own
// module path, including from tests — keep it that way rather than
// re-exporting symbols no one imports from here.
export { createAgentAccess } from './access.js';
export { type AgentRouteDeps, registerAgentRoutes } from './routes.js';
export { type AgentStore, bindAgentStore } from './store.js';
