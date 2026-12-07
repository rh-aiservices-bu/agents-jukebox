// The running-agent cap (#94, #372; shared by the start/recreate routes and
// #375's message wake). One durable-projection read; no gateway call. A DB
// failure propagates (the route handler answers 500, fail-closed).
import type { Agent } from '@agents-jukebox/shared';

import type { QuotasStore } from '../admin/store.js';
import { type AgentCaller, type AgentErrorBody, RUNNING_LIMIT_REACHED } from './access.js';
import {
  type AgentRuntime,
  countActiveAgents,
  DEFAULT_LIFECYCLE_STATE,
  occupiesRunningSlot,
} from './runtime.js';
import type { AgentStore } from './store.js';

// #94/#372 — the max-running cap on start/recreate, checked BEFORE the intent
// write against the AGENT OWNER's durable projection (`agent.ownerSub`), never
// the caller's: a shared user's or another admin's start consumes the owner's
// slots (ADR-010 #139 amendment's ownership rule, the L6 hand-off). The admin
// exemption therefore covers only an admin's OWN agents — the rule is about
// the admin's capabilities, not about bypassing another user's quota.
//
// One `lifecycleStates` read — no gateway call, no 3 s cache: a DB failure
// propagates to `agentRouteErrorHandler` (500), fail-closed, never a silent
// uncapped start. Advisory strength is unchanged (count-then-write without a
// row lock), documented in ADR-018; a slot is occupied while the sandbox is
// projected running/starting or observed running/starting — a display
// `error` (the attempt bound, #373's `session_channel_unavailable`) never
// releases the physical slot.
//
// An agent whose sandbox already occupies a slot is let through: its start
// is the reconciler's converged no-op and occupies no NEW slot (api.md:
// already running → no-op success). The same pass-through applies when the
// observed sandbox is running/starting but the projection reads `error`:
// without it, the display error would count the agent against its own slot
// and a cap-1 owner could not re-start or recreate the very agent that
// needs the remedy.
export async function checkRunningCap(input: {
  agent: Agent;
  caller: AgentCaller;
  quotas: Pick<QuotasStore, 'getQuotas'>;
  store: Pick<AgentStore, 'listOwnedAgents'>;
  runtime: Pick<AgentRuntime, 'lifecycleStates'>;
}): Promise<AgentErrorBody | undefined> {
  const { maxRunningAgentsPerUser } = await input.quotas.getQuotas();
  if (maxRunningAgentsPerUser <= 0) {
    return undefined;
  }
  if (input.caller.admin && input.agent.ownerSub === input.caller.sub) {
    return undefined;
  }
  const owned = await input.store.listOwnedAgents(input.agent.ownerSub);
  const states = await input.runtime.lifecycleStates(owned.map((agent) => agent.id));
  if (occupiesRunningSlot(states.get(input.agent.id) ?? DEFAULT_LIFECYCLE_STATE)) {
    return undefined;
  }
  if (countActiveAgents(owned, states) >= maxRunningAgentsPerUser) {
    return RUNNING_LIMIT_REACHED(maxRunningAgentsPerUser);
  }
  return undefined;
}
