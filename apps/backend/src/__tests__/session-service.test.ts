// #375 — the message flow's unit contract (the route bundle covers the wire):
// the durable projection decides, a wakeable message commits the user event
// and its prompt outbox row before the one idempotent wake, and the cap
// refusal keeps the message undelivered. Invariant 9: no case asserts text
// content beyond the store rows that hold it.
import type {
  Agent,
  AgentStatus,
  SessionCommand,
  SessionEvent,
  SessionFrame,
} from '@agents-jukebox/shared';
import type { FastifyBaseLogger } from 'fastify';
import { describe, expect, it, type Mock, vi } from 'vitest';

import {
  AGENT_NOT_RUNNING,
  type AgentErrorBody,
  agentError,
  RUNNING_LIMIT_REACHED,
} from '../agents/access.js';
import type { PvcHealOutcome } from '../agents/pvc-heal.js';
import type { WakeIntent } from '../agents/runtime.js';
import type { LifecycleActor } from '../db/stores/agent-runtime-store.js';
import type { OutboxRow } from '../db/stores/session-outbox-store.js';
import { createSessionBus } from '../sessions/bus.js';
import {
  createSessionService,
  type SessionMessageResult,
  type SessionService,
} from '../sessions/service.js';
import { createMemoryAgentStore, OWNER, seedAgentFixture } from './helpers/agents.js';
import { createMemorySessions, type MemorySessions } from './helpers/sessions.js';

type PromptRow = OutboxRow & { payload: Extract<SessionCommand, { kind: 'prompt' }> };

/** The service's log seam is `Pick<FastifyBaseLogger, 'warn'>`; the test
 *  double records the calls (the `admin-policy-push.test.ts` TestLog shape). */
interface TestLog extends FastifyBaseLogger {
  warn: Mock;
}

interface Harness {
  service: SessionService;
  memory: MemorySessions;
  agent: Agent;
  sessionId: string;
  publishes: SessionEvent[];
  sends: Array<{ agentId: string; frame: SessionFrame }>;
  /** #374 (fix r10) — channel drain requests. */
  drains: string[];
  projectionOf: Mock;
  wakeAgent: Mock;
  healAgentPvc: Mock;
  checkWakeCap: Mock;
  warn: Mock;
  setProjection(status: AgentStatus | undefined): void;
}

async function makeHarness(opts?: {
  projection?: AgentStatus;
  wakeTimeoutMs?: number;
  live?: boolean;
}): Promise<Harness> {
  const store = createMemoryAgentStore();
  const { agentA } = await seedAgentFixture(store);
  let projection: AgentStatus | undefined = opts?.projection ?? 'running';
  // #374 (fix r8) — the accept's decision comes from the append's locked
  // projection: the double reads the same live value the service's cancel
  // pre-check does.
  const memory = createMemorySessions({ agentStatusOf: () => projection });
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const session = await memory.api.create(
    { id: sessionId, agentId: agentA.id, createdBy: OWNER.sub },
    {
      agentId: agentA.id,
      sessionId,
      kind: 'session_new',
      payload: { kind: 'session_new', sessionId },
      createdBy: OWNER.sub,
    },
  );
  const publishes: SessionEvent[] = [];
  const bus = createSessionBus();
  bus.subscribe(session.id, (event) => publishes.push(event));
  const sends: Array<{ agentId: string; frame: SessionFrame }> = [];
  const drains: string[] = [];
  const projectionOf = vi.fn(
    async (_agentId: string): Promise<AgentStatus | undefined> => projection,
  );
  const wakeAgent = vi.fn(
    async (_agent: Agent, _actor: LifecycleActor): Promise<WakeIntent | undefined> => ({
      status: 'starting',
      wrote: true,
      stopClaimed: false,
    }),
  );
  const checkWakeCap = vi.fn(
    async (_agent: Agent, _caller: unknown): Promise<AgentErrorBody | undefined> => undefined,
  );
  const healAgentPvc = vi.fn(async (_agent: Agent): Promise<PvcHealOutcome> => ({ ok: true }));
  const warn = vi.fn();
  const service = createSessionService({
    stores: memory.api,
    bus,
    channels: {
      canExecute: () => true,
      has: () => opts?.live ?? false,
      send: (agentId, frame) => {
        sends.push({ agentId, frame });
        return true;
      },
      requestDrain: (agentId) => {
        drains.push(agentId);
        return opts?.live ?? false;
      },
    },
    projectionOf,
    wakeAgent,
    healAgentPvc,
    checkWakeCap,
    wakeTimeoutMs: opts?.wakeTimeoutMs ?? 300_000,
    log: { warn } as unknown as TestLog,
  });
  return {
    service,
    memory,
    agent: agentA,
    sessionId: session.id,
    publishes,
    sends,
    drains,
    projectionOf,
    wakeAgent,
    healAgentPvc,
    checkWakeCap,
    warn,
    setProjection(status) {
      projection = status;
    },
  };
}

const AUTHOR = { sub: OWNER.sub, name: OWNER.username };
const CALLER = { sub: OWNER.sub, groups: [], admin: false };

function message(h: Harness, text: string, caller = CALLER): Promise<SessionMessageResult> {
  return h.service.message({
    agent: h.agent,
    sessionId: h.sessionId,
    text,
    author: AUTHOR,
    caller,
  });
}

function prompts(h: Harness): PromptRow[] {
  return h.memory.outbox.filter((row): row is PromptRow => row.payload.kind === 'prompt');
}

describe('#375 session message wake', () => {
  it('a running agent accepts without a cap read or a wake', async () => {
    const h = await makeHarness({ projection: 'running' });
    const result = await message(h, 'hello');
    expect(result).toEqual({
      ok: true,
      value: { seq: 1, textBytes: 5, agentStatus: 'running' },
    });
    expect(h.checkWakeCap).not.toHaveBeenCalled();
    expect(h.healAgentPvc).not.toHaveBeenCalled();
    expect(h.wakeAgent).not.toHaveBeenCalled();
    expect(h.memory.eventsBySession.get(h.sessionId)).toHaveLength(1);
    const rows = prompts(h);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.deliveredAt).toBeNull();
    expect(h.publishes).toHaveLength(1);
    expect(h.sends).toHaveLength(0); // no live channel
  });

  it('an off agent wakes once after the event and prompt commit', async () => {
    const h = await makeHarness({ projection: 'off', wakeTimeoutMs: 60_000 });
    h.healAgentPvc.mockImplementation(async () => {
      // The #180 heal precedes the intent (security review): no wake call
      // has started when the volume is reconciled.
      expect(h.wakeAgent).not.toHaveBeenCalled();
      return { ok: true };
    });
    h.wakeAgent.mockImplementation(async () => {
      // The durable write precedes the wake: the spine the UI relies on.
      expect(h.memory.eventsBySession.get(h.sessionId)).toHaveLength(1);
      expect(prompts(h)).toHaveLength(1);
      return { status: 'starting', wrote: true };
    });
    const result = await message(h, 'wake me');
    expect(result).toEqual({
      ok: true,
      value: {
        seq: 1,
        textBytes: 7,
        agentStatus: 'starting',
        wakeTimeoutMs: 60_000,
        woke: true,
      },
    });
    expect(h.checkWakeCap).toHaveBeenCalledTimes(1);
    expect(h.healAgentPvc).toHaveBeenCalledTimes(1);
    expect(h.wakeAgent).toHaveBeenCalledTimes(1);
    expect(h.wakeAgent).toHaveBeenCalledWith(h.agent, { type: 'user', sub: AUTHOR.sub });
  });

  it('a failed PVC heal writes no intent, answers starting and carries no marker', async () => {
    const h = await makeHarness({ projection: 'off', wakeTimeoutMs: 60_000 });
    h.healAgentPvc.mockResolvedValue({ ok: false, status: 502, code: 'provision_failed' });
    const result = await message(h, 'heal me');
    expect(result).toEqual({
      ok: true,
      value: { seq: 1, textBytes: 7, agentStatus: 'starting', wakeTimeoutMs: 60_000 },
    });
    expect(h.healAgentPvc).toHaveBeenCalledTimes(1);
    expect(h.wakeAgent).not.toHaveBeenCalled();
    expect(h.memory.eventsBySession.get(h.sessionId)).toHaveLength(1);
    expect(prompts(h)).toHaveLength(1);
  });

  it('a throwing PVC heal writes no intent; the warning carries the code only', async () => {
    const h = await makeHarness({ projection: 'off' });
    h.healAgentPvc.mockRejectedValue(Object.assign(new Error('kube down'), { code: 'ENOTFOUND' }));
    const result = await message(h, 'heal boom');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.woke).toBeUndefined();
    }
    expect(h.wakeAgent).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledWith(
      { agentId: h.agent.id, code: 'ENOTFOUND' },
      'session message: PVC heal failed',
    );
  });

  it('a starting agent accepts without a cap read or a second wake', async () => {
    const h = await makeHarness({ projection: 'starting', wakeTimeoutMs: 60_000 });
    const result = await message(h, 'still starting');
    expect(result).toEqual({
      ok: true,
      value: { seq: 1, textBytes: 14, agentStatus: 'starting', wakeTimeoutMs: 60_000 },
    });
    expect(h.checkWakeCap).not.toHaveBeenCalled();
    expect(h.healAgentPvc).not.toHaveBeenCalled();
    expect(h.wakeAgent).not.toHaveBeenCalled();
  });

  it('three messages across one transition write one wake and keep their order', async () => {
    const h = await makeHarness({ projection: 'off' });
    const firstResult = await message(h, 'one');
    // The wake's intent landed: the durable projection now reports starting,
    // as it does for the rest of the burst.
    h.setProjection('starting');
    const secondResult = await message(h, 'two');
    const thirdResult = await message(h, 'three');
    expect(firstResult.ok && firstResult.value.seq).toBe(1);
    expect(firstResult.ok && firstResult.value.woke).toBe(true);
    expect(secondResult.ok && secondResult.value.seq).toBe(2);
    expect(secondResult.ok && secondResult.value.woke).toBeUndefined();
    expect(thirdResult.ok && thirdResult.value.seq).toBe(3);
    expect(thirdResult.ok && thirdResult.value.woke).toBeUndefined();
    expect(h.wakeAgent).toHaveBeenCalledTimes(1);
    expect(h.healAgentPvc).toHaveBeenCalledTimes(1);
    const rows = prompts(h);
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.payload.text)).toEqual(['one', 'two', 'three']);
    expect(rows.every((row) => row.deliveredAt === null)).toBe(true);
    for (const row of rows) {
      expect(h.memory.markDelivered(h.agent.id, row.id)).toBe(true);
      expect(h.memory.markDelivered(h.agent.id, row.id)).toBe(false);
    }
  });

  it('a no-op wake (the intent was already current) carries no marker', async () => {
    const h = await makeHarness({ projection: 'off', wakeTimeoutMs: 60_000 });
    h.wakeAgent.mockResolvedValue({ status: 'starting', wrote: false });
    const result = await message(h, 'lost the race');
    expect(result).toEqual({
      ok: true,
      value: { seq: 1, textBytes: 13, agentStatus: 'starting', wakeTimeoutMs: 60_000 },
    });
    expect(h.wakeAgent).toHaveBeenCalledTimes(1);
    expect(prompts(h)).toHaveLength(1);
  });

  it('a live, ready channel receives the prompt immediately', async () => {
    const h = await makeHarness({ projection: 'running', live: true });
    const result = await message(h, 'live');
    expect(result.ok).toBe(true);
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0]?.frame).toMatchObject({
      type: 'command',
      command: { kind: 'prompt', sessionId: h.sessionId, text: 'live' },
    });
    expect(prompts(h)[0]?.deliveredAt).toBeNull();
    // The healthy path is unchanged: a direct flush, never a drain walk.
    expect(h.drains).toEqual([]);
  });

  it('a wakeable projection never flushes to a live channel, whatever the status', async () => {
    for (const projection of ['off', 'error', 'stopping'] as const) {
      const h = await makeHarness({ projection, live: true, wakeTimeoutMs: 60_000 });
      const result = await message(h, 'wake instead');
      expect(result.ok, projection).toBe(true);
      if (result.ok) {
        // The locked projection chose the wake branch: the prompt waits for
        // the new host's hello replay instead of the old socket.
        expect(result.value.agentStatus, projection).toBe('starting');
        expect(result.value.woke, projection).toBe(true);
      }
      expect(h.sends, projection).toHaveLength(0);
      // `starting` is a sandbox being created/replaced: the new host's hello
      // replays the row; no live drain is asked for.
      expect(h.drains, projection).toEqual([]);
      expect(h.wakeAgent, projection).toHaveBeenCalledTimes(1);
      const rows = prompts(h);
      expect(rows, projection).toHaveLength(1);
      expect(rows[0]?.deliveredAt, projection).toBeNull();
    }
  });

  it('a wake that superseded an unclaimed stop drains the live channel (#374 fix r10)', async () => {
    // The reported interleaving: the idle stop committed `desired=stopped`
    // while the sandbox still runs, the accept reads `stopping` (r9: no
    // direct flush), and the wake restores `running` without restarting the
    // host. No hello follows, so the accept must run the channel's ordered
    // walk itself.
    const h = await makeHarness({ projection: 'stopping', live: true, wakeTimeoutMs: 60_000 });
    h.wakeAgent.mockResolvedValue({ status: 'running', wrote: true, stopClaimed: false });
    const result = await message(h, 'stranded no more');
    expect(result.ok).toBe(true);
    if (result.ok) {
      // The route contract is unchanged: the wake branch answers starting.
      expect(result.value.agentStatus).toBe('starting');
      expect(result.value.woke).toBe(true);
    }
    expect(h.drains).toEqual([h.agent.id]);
    // Never a direct command frame: the drain walks the durable outbox.
    expect(h.sends).toHaveLength(0);
    expect(prompts(h)[0]?.deliveredAt).toBeNull();
  });

  it('a claimed stop keeps the prompt for the reconciler or the replacement (#374 fix r10)', async () => {
    // A live lease means a reconciler claimed the stopped intent; the stop
    // may already be dispatching, so the old host can be retiring. The row
    // stays undelivered for the aborted-stop drain or the new hello.
    for (const status of ['running', 'starting', 'stopping'] as const) {
      const h = await makeHarness({ projection: 'stopping', live: true, wakeTimeoutMs: 60_000 });
      h.wakeAgent.mockResolvedValue({ status, wrote: true, stopClaimed: true });
      const result = await message(h, 'wait for the claim');
      expect(result.ok, status).toBe(true);
      expect(h.drains, status).toEqual([]);
      expect(h.sends, status).toHaveLength(0);
      expect(prompts(h)[0]?.deliveredAt, status).toBeNull();
    }
  });

  it('a wake below the running projection (starting) does not drain (#374 fix r10)', async () => {
    const h = await makeHarness({ projection: 'off', live: true, wakeTimeoutMs: 60_000 });
    h.wakeAgent.mockResolvedValue({ status: 'starting', wrote: true, stopClaimed: false });
    const result = await message(h, 'fresh sandbox');
    expect(result.ok).toBe(true);
    expect(h.drains).toEqual([]);
    expect(h.sends).toHaveLength(0);
  });

  it('a failed wake write never drains (#374 fix r10)', async () => {
    const h = await makeHarness({ projection: 'stopping', live: true });
    h.wakeAgent.mockRejectedValue(Object.assign(new Error('down'), { code: 'ECONNRESET' }));
    const result = await message(h, 'queued anyway');
    expect(result.ok).toBe(true);
    expect(h.drains).toEqual([]);
    expect(h.sends).toHaveLength(0);
  });

  it('the cap refusal commits the message undelivered, writes no wake and never flushes', async () => {
    const h = await makeHarness({ projection: 'off', live: true });
    h.checkWakeCap.mockResolvedValue(RUNNING_LIMIT_REACHED(1));
    const result = await message(h, 'capped');
    expect(result).toEqual({
      ok: false,
      status: 409,
      body: RUNNING_LIMIT_REACHED(1),
      committed: { seq: 1, textBytes: 6 },
    });
    expect(h.memory.eventsBySession.get(h.sessionId)).toHaveLength(1);
    const rows = prompts(h);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.deliveredAt).toBeNull();
    expect(h.healAgentPvc).not.toHaveBeenCalled();
    expect(h.wakeAgent).not.toHaveBeenCalled();
    // A live channel exists, yet the refused prompt is not delivered: the
    // next hello replays it (D4).
    expect(h.sends).toHaveLength(0);
    expect(h.publishes).toHaveLength(1);
  });

  it('a failed wake write still answers starting; the warning carries the code only', async () => {
    const h = await makeHarness({ projection: 'off' });
    h.wakeAgent.mockRejectedValue(Object.assign(new Error('pool exhausted'), { code: 'ENOENT' }));
    const result = await message(h, 'durable anyway');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.agentStatus).toBe('starting');
      expect(result.value.seq).toBe(1);
      expect(result.value.woke).toBeUndefined();
    }
    expect(h.healAgentPvc).toHaveBeenCalledTimes(1);
    expect(h.memory.eventsBySession.get(h.sessionId)).toHaveLength(1);
    expect(prompts(h)).toHaveLength(1);
    expect(h.warn).toHaveBeenCalledTimes(1);
    const [fields, line] = h.warn.mock.calls[0] ?? [];
    expect(fields).toEqual({ agentId: h.agent.id, code: 'ENOENT' });
    expect(line).toBe('session message: wake intent write failed');
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain('durable anyway');
  });

  it('a vanished agent row is 404 agent_not_found with no committed reference', async () => {
    const h = await makeHarness({ projection: 'off' });
    h.wakeAgent.mockResolvedValue(undefined);
    const result = await message(h, 'gone');
    expect(result).toEqual({
      ok: false,
      status: 404,
      body: agentError('agent_not_found', 'agent not found'),
    });
  });

  it('cancel keeps agent_not_running for a non-running projection and writes nothing', async () => {
    const h = await makeHarness({ projection: 'off' });
    const stopped = await h.service.cancel({
      agent: h.agent,
      sessionId: h.sessionId,
      createdBy: OWNER.sub,
    });
    expect(stopped).toEqual({ ok: false, status: 409, body: AGENT_NOT_RUNNING });
    expect(h.memory.outbox.filter((row) => row.kind === 'cancel')).toHaveLength(0);

    h.setProjection('running');
    const running = await h.service.cancel({
      agent: h.agent,
      sessionId: h.sessionId,
      createdBy: OWNER.sub,
    });
    expect(running).toEqual({ ok: true, value: { sessionId: h.sessionId } });
    expect(h.memory.outbox.filter((row) => row.kind === 'cancel')).toHaveLength(1);
  });
});
