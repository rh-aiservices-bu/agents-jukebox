// The ONE setup inspection (#369 r2): the provisioning/credential surfaces,
// `GET /api/agents/:id/setup`, the manual start gate and the first-task
// delivery all read this shape. A second copy is where the surfaces drift.
import type { Agent, AgentSetupMissingItem, AgentSetupResponse } from '@agents-jukebox/shared';

import { type CredentialLink, computeOfferingSetup } from './offering-setup.js';

export interface SetupInspectionDeps {
  /** Logical bindingRef -> registered provider name, or undefined. */
  resolveBinding(bindingRef: string): Promise<string | undefined>;
  attachedProviderNames(agentId: string): Promise<readonly string[]>;
  credentials(agentId: string): Promise<readonly CredentialLink[]>;
  /** #368 r4 — the offering-skill confirmations for a generation. Absent = a
   *  skills agent is never ready (fail closed). */
  skillInstalls?: {
    listConfirmed(agentId: string, generation: number): Promise<Map<string, string>>;
  };
}

/** Skills without a confirmation for the agent's current generation. */
export async function pendingSkillCount(
  agent: Pick<Agent, 'id' | 'generation'> & {
    offering?: { skillRevisions?: readonly { id: string; revision: string }[] };
  },
  skillInstalls?: SetupInspectionDeps['skillInstalls'],
): Promise<number> {
  const revisions = agent.offering?.skillRevisions ?? [];
  if (revisions.length === 0) return 0;
  if (skillInstalls === undefined) return revisions.length;
  const confirmed = await skillInstalls.listConfirmed(agent.id, agent.generation);
  return revisions.filter((revision) => confirmed.get(revision.id) !== revision.revision).length;
}

/** Names, ids and refs only — never a credential value. `ready` is false for
 *  every entry except a recorded `network-opening` (never composed, so it
 *  does not block a start). */
export async function computeAgentSetup(
  agent: Agent,
  deps: SetupInspectionDeps,
): Promise<AgentSetupResponse> {
  const setup = await computeOfferingSetup({
    connections: agent.offering?.connections ?? [],
    resolveBinding: deps.resolveBinding,
    attachedProviderNames: await deps.attachedProviderNames(agent.id),
    credentials: await deps.credentials(agent.id),
  });
  for (const host of agent.offeringPendingOpenings ?? []) {
    setup.missing.push({ kind: 'network-opening', name: host, host });
  }
  if (agent.offeringHostsError !== undefined) {
    setup.missing.push({ kind: 'hosts', name: 'hosts', code: agent.offeringHostsError });
  }
  if (agent.offeringAttachFailure !== undefined) {
    setup.missing.push({
      kind: 'provider',
      name: agent.offeringAttachFailure.providers[0] ?? 'offering',
      providers: agent.offeringAttachFailure.providers,
      code: agent.offeringAttachFailure.code,
    });
  }
  if (agent.offeringStartError !== undefined) {
    setup.missing.push({ kind: 'start', name: 'start', code: agent.offeringStartError });
  }
  if ((await pendingSkillCount(agent, deps.skillInstalls)) > 0) {
    setup.missing.push({ kind: 'start', name: 'skills', code: 'skill_install_pending' });
  }
  setup.ready = !setup.missing.some((entry) => entry.kind !== 'network-opening');
  return setup;
}

/** The entries a manual start must refuse for: everything except a recoverable
 *  typed start failure (a start is how it is retried) and a recorded network
 *  opening (never composed, so it does not block). */
export function blockingSetupEntries(setup: AgentSetupResponse): AgentSetupMissingItem[] {
  return setup.missing.filter(
    (entry) => entry.kind !== 'start' && entry.kind !== 'network-opening',
  );
}
