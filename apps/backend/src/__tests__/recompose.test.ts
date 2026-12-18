// #193 (G1) — unit tests for `agents/recompose.ts`, the extracted
// composition + live-apply service the config PUT and the approved-rule
// revoke share. Direct `createRecompose` over the memory store/fakes (no
// route, no gateway): the recording mechanisms are named per test.
import type { Agent } from '@agents-jukebox/shared';
import type { FastifyBaseLogger } from 'fastify';
import { expect, it, vi } from 'vitest';
import { withAgentLock } from '../agents/agent-lock.js';
import { createRecompose, statusOfOrDegraded } from '../agents/recompose.js';
import type { AgentStore } from '../agents/store.js';
import type { CeilingState } from '../policy/network-ceiling.js';
import {
  createFakeAgentRuntime,
  createMemoryAgentStore,
  seedAgentFixture,
} from './helpers/agents.js';
import { createMemorySharedRegistryStore } from './helpers/shared-registry.js';

interface TestLog extends FastifyBaseLogger {
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  info: ReturnType<typeof vi.fn>;
}

function testLog(): TestLog {
  return {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
  } as unknown as TestLog;
}

function ceilingOf(globalAllow: readonly string[], globalBlock: readonly string[] = []) {
  const state: CeilingState = { globalAllow, globalBlock, source: 'database' };
  return { get: async () => state, invalidate: () => {} };
}

interface Fixture {
  store: AgentStore;
  agentA: Agent;
}

async function fixture(): Promise<Fixture> {
  const store = createMemoryAgentStore();
  const { agentA } = await seedAgentFixture(store);
  return { store, agentA };
}

async function seedApproved(
  store: AgentStore,
  agentId: string,
  host: string,
  port: number,
): Promise<void> {
  await store.recordApprovedNetworkRule({
    agentId,
    chunkId: `chunk_${host.replaceAll('.', '_')}_${port}`,
    ruleName: `allow_${host.replaceAll('.', '_')}_${port}`,
    endpoints: [{ host, port }],
    binaries: ['/usr/bin/curl'],
    approvedBy: 'owner-sub',
    origin: 'denial',
  });
}

it('compose collects the harness, stored-or-overridden hosts, approved rows, shared hosts and the fresh ceiling', async () => {
  const { store, agentA } = await fixture();
  await store.replaceConfig(agentA.id, { allowedHosts: ['own.example.com'], env: {} });
  await seedApproved(store, agentA.id, 'approved.example.com', 8443);

  // The shared registry: insert + attach through its own methods, so the
  // composer reads the SAME attached set the routes would.
  const registry = createMemorySharedRegistryStore();
  await registry.insertSharedProvider({
    providerName: 'shared-one',
    displayName: 'Shared one',
    harness: null,
    hosts: ['shared.example.com'],
    envVar: 'SHARED_TOKEN',
    createdBy: 'admin-sub',
  });
  await registry.replaceAgentSharedProviders(agentA.id, ['shared-one']);

  // The ceiling provider (fresh on every get): admits the three real hosts,
  // so the ccbox baseline host api.anthropic.com is the meaningful exclusion.
  const recompose = createRecompose({
    store,
    runtime: createFakeAgentRuntime(),
    networkGlobalAllow: [],
    networkCeiling: ceilingOf(['own.example.com', 'approved.example.com', 'shared.example.com']),
    sharedRegistry: registry,
    lockWaitMs: 5_000,
  });

  const composed = await recompose.compose(testLog(), 'test compose', agentA);
  expect(composed.harness).toBe('ccbox');
  // Provenance: the approved row contributes sources ['approved']; the
  // stored config contributes ['agent']; the attached provider ['shared-provider'].
  expect(composed.network.hosts.find((h) => h.host === 'approved.example.com')?.sources).toEqual([
    'approved',
  ]);
  expect(composed.network.hosts.find((h) => h.host === 'own.example.com')?.sources).toEqual([
    'agent',
  ]);
  expect(composed.network.hosts.find((h) => h.host === 'shared.example.com')?.sources).toEqual([
    'shared-provider',
  ]);
  // The approved rule keeps its own port; the agent host composes 443.
  expect(composed.network.rules.find((r) => r.host === 'approved.example.com')).toMatchObject({
    port: 8443,
    binaries: ['/usr/bin/curl'],
  });
  expect(composed.network.rules.find((r) => r.host === 'own.example.com')).toMatchObject({
    port: 443,
  });
  // The ceiling excludes the ccbox baseline host (provenance present, no rule).
  const blocked = composed.network.hosts.find((h) => h.host === 'api.anthropic.com');
  expect(blocked?.allowed).toBe(false);
  expect(composed.network.rules.some((r) => r.host === 'api.anthropic.com')).toBe(false);

  // The caller override replaces the stored hosts (the PUT's pre-persist compose).
  const overridden = await recompose.compose(testLog(), 'test compose', agentA, {
    allowedHosts: ['override.example.com'],
  });
  expect(overridden.network.hosts.some((h) => h.host === 'own.example.com')).toBe(false);
  expect(overridden.network.hosts.some((h) => h.host === 'override.example.com')).toBe(true);
});

it('a *. shared host makes compose throw (the composer fail-loud collect)', async () => {
  const { store, agentA } = await fixture();
  const registry = createMemorySharedRegistryStore();
  // Fabricate the attached view (no insert needed): the composer normalizes
  // every shared host and throws on a wildcard.
  registry.listAttachedSharedProviders = async () => [
    {
      providerName: 'bad-one',
      displayName: 'Bad one',
      harness: null,
      hosts: ['*.bad'],
      envVar: 'BAD_TOKEN',
      platformEnvConflicts: [],
      bindingRefs: [],
      accessRule: { kind: 'everyone' },
    },
  ];
  const recompose = createRecompose({
    store,
    runtime: createFakeAgentRuntime(),
    networkGlobalAllow: ['*'],
    sharedRegistry: registry,
    lockWaitMs: 5_000,
  });
  await expect(recompose.compose(testLog(), 'test compose', agentA)).rejects.toThrow(
    /network host entry/,
  );
});

it('apply on a non-running sandbox answers not-running with zero apply calls', async () => {
  const { store, agentA } = await fixture();
  const runtime = createFakeAgentRuntime({ statusOf: 'off' });
  const recompose = createRecompose({
    store,
    runtime,
    networkGlobalAllow: ['*'],
    lockWaitMs: 5_000,
  });
  const log = testLog();
  const composed = await recompose.compose(log, 'test apply', agentA);
  const outcome = await recompose.apply(log, 'test apply', agentA, composed);
  expect(outcome.kind).toBe('not-running');
  if (outcome.kind !== 'not-running') throw new Error('unreachable');
  expect(outcome.status).toBe('off');
  // runtime.calls is the fake's recording array (helpers/agents.ts).
  expect(runtime.calls.filter((c) => c.op === 'applyNetworkPolicy')).toEqual([]);
});

it('apply on a running sandbox applies once; a row landing mid-apply drives one drift re-apply', async () => {
  const { store, agentA } = await fixture();
  const runtime = createFakeAgentRuntime({ statusOf: 'running' });
  // Recording mechanism: `runtime.calls` (the fake's array) receives every
  // apply; the wrapper calls the bound original FIRST, then seeds the row
  // on the first call only, so the drift loop's recompose sees it.
  let seeded = false;
  const realApply = runtime.applyNetworkPolicy.bind(runtime);
  runtime.applyNetworkPolicy = async (agent, rules) => {
    await realApply(agent, rules);
    if (!seeded) {
      seeded = true;
      await seedApproved(store, agentA.id, 'drifted.example.com', 9443);
    }
  };
  const recompose = createRecompose({
    store,
    runtime,
    networkGlobalAllow: ['*'],
    lockWaitMs: 5_000,
  });
  const log = testLog();
  const composed = await recompose.compose(log, 'test apply', agentA);
  const outcome = await recompose.apply(log, 'test apply', agentA, composed);
  expect(outcome.kind).toBe('applied');
  const applies = runtime.calls.filter((c) => c.op === 'applyNetworkPolicy');
  expect(applies).toHaveLength(2);
  expect(applies[0]?.rules?.some((r) => r.host === 'drifted.example.com')).toBe(false);
  expect(applies[1]?.rules?.some((r) => r.host === 'drifted.example.com')).toBe(true);
});

it('apply-failed is returned, never thrown, and logged once', async () => {
  const { store, agentA } = await fixture();
  const runtime = createFakeAgentRuntime({
    statusOf: 'running',
    failApplyNetworkPolicy: 'agent_runtime_failed',
    failCause: new Error('setPolicy denied'),
  });
  const recompose = createRecompose({
    store,
    runtime,
    networkGlobalAllow: ['*'],
    lockWaitMs: 5_000,
  });
  const log = testLog();
  const composed = await recompose.compose(log, 'test apply', agentA);
  const outcome = await recompose.apply(log, 'test apply', agentA, composed);
  expect(outcome.kind).toBe('apply-failed');
  const errors = log.error.mock.calls.map((call) => String(call[1]));
  expect(errors).toEqual(['test apply: live network policy apply failed']);
});

it('locked completes inside an already-held lock (no self-deadlock) and reports not-found for a vanished agent', async () => {
  const { store, agentA } = await fixture();
  const runtime = createFakeAgentRuntime({ statusOf: 'off' });
  const recompose = createRecompose({
    store,
    runtime,
    networkGlobalAllow: ['*'],
    lockWaitMs: 5_000,
  });
  const log = testLog();
  // The holder-callee must NOT acquire the lock: if it did, this would
  // reject with AgentLockWaitTimeoutError after the 5s bound (a test
  // failure), not resolve. The correct path resolves immediately.
  const outcome = await withAgentLock(agentA.id, 5_000, () =>
    recompose.locked(log, 'test locked', agentA.id),
  );
  expect(outcome.kind).toBe('not-running');

  await expect(
    recompose.locked(log, 'test locked', 'a0000000-0000-4000-8000-999999999999'),
  ).resolves.toEqual({ kind: 'not-found' });
});

it('andApply acquires the lock from outside and returns the outcome', async () => {
  const { store, agentA } = await fixture();
  const runtime = createFakeAgentRuntime({ statusOf: 'running' });
  const recompose = createRecompose({
    store,
    runtime,
    networkGlobalAllow: ['*'],
    lockWaitMs: 5_000,
  });
  const outcome = await recompose.andApply(testLog(), 'test andApply', agentA.id);
  expect(outcome.kind).toBe('applied');
  expect(runtime.calls.filter((c) => c.op === 'applyNetworkPolicy')).toHaveLength(1);
});

it('statusOfOrDegraded degrades a failed projection to error and logs a warn', async () => {
  const log = testLog();
  const status = await statusOfOrDegraded(log, createFakeAgentRuntime({ statusOfThrows: true }), {
    id: 'a0000000-0000-4000-8000-000000000001',
  } as Agent);
  expect(status).toBe('error');
  expect(log.warn).toHaveBeenCalledTimes(1);
});
