// #192 — a scripted `PolicyPushDeps` for route tests. The real
// `runPolicyPush` runs over it, so the route exercises the production
// candidate filter, bounded pool, per-agent mapping and report build; only
// the store/runtime seams are fake.
//
// Recording mechanism: `calls` receives the agent ids handed to
// `recomposeAndApply` (asserted empty on every rejected request, exactly
// one per running candidate on an admin save). `events` (when shared with
// the store and provider fakes) receives `'push'` on the LISTING call, so
// the PUT ordering test can pin `['upsert', 'invalidate', 'push']`.
import type { Agent } from '@agents-jukebox/shared';
import { agentSandboxName } from '@agents-jukebox/shared';
import type { PolicyPushDeps, PolicyPushReport } from '../../admin/policy-push.js';
import type { RecomposeOutcome } from '../../agents/recompose.js';
import { AGENT_LABEL_KEY } from '../../agents/runtime.js';
import type { SandboxSummary } from '../../gateway/client.js';

/** The default fake's only agent: running, one applied outcome. */
export const PUSH_AGENT: Agent = {
  id: 'e0000000-0000-4000-8000-000000000005',
  name: 'push-agent',
  description: '',
  ownerSub: 'owner-sub',
  harness: 'ccbox',
  storageMode: 'private',
  volumeName: 'agent-e0000000-0000-4000-8000-000000000005',
  sharedVolumeName: null,
  generation: 1,
  sandboxName: agentSandboxName('e0000000-0000-4000-8000-000000000005'),
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

/** The report the default fake produces: one running agent, applied. */
export const FAKE_PUSH_REPORT: PolicyPushReport = {
  status: 'complete',
  candidates: 1,
  applied: 1,
  notApplied: 0,
  truncated: false,
  agents: [{ id: PUSH_AGENT.id, name: PUSH_AGENT.name, outcome: 'applied' }],
};

const APPLIED_OUTCOME: RecomposeOutcome = {
  kind: 'applied',
  status: 'running',
  composed: {
    harness: 'ccbox',
    network: {
      mode: 'open',
      globalAllow: ['*'],
      globalBlock: [],
      binaries: [],
      rules: [],
      hosts: [],
    },
  },
};

function readySandbox(agent: Agent): SandboxSummary {
  return {
    id: `sandbox-${agent.id}`,
    name: agent.sandboxName,
    workspace: 'default',
    phase: 'ready',
    labels: { [AGENT_LABEL_KEY]: agent.id, 'agents-jukebox.io/kind': 'agent' },
    resourceVersion: '1',
    serviceUrls: {},
    restartCount: 0,
  };
}

export interface FakePolicyPush extends PolicyPushDeps {
  /** The agent ids `recomposeAndApply` was called with, in call order. */
  calls: string[];
}

export interface FakePolicyPushOptions extends Partial<PolicyPushDeps> {
  /** A shared ordering log; the default `listAllAgents` records `'push'`. */
  events?: string[];
}

export function createFakePolicyPush(options?: FakePolicyPushOptions): FakePolicyPush {
  const { events, ...overrides } = options ?? {};
  const calls: string[] = [];
  const defaults: PolicyPushDeps = {
    async listAllAgents() {
      events?.push('push');
      return [{ ...PUSH_AGENT }];
    },
    async bumpConfigVersion() {
      return undefined;
    },
    async statusMap() {
      return new Map([[PUSH_AGENT.sandboxName, readySandbox(PUSH_AGENT)]]);
    },
    async recomposeAndApply(_log, agentId) {
      calls.push(agentId);
      return APPLIED_OUTCOME;
    },
    maxAgents: 100,
    budgetMs: 45_000,
  };
  return { ...defaults, ...overrides, calls };
}
