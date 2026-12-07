// #374 (fix r8) — the message-accept / idle-stop serialization against real
// PostgreSQL (the CI postgres:16 job provides TEST_DATABASE_URL; locally the
// suite skips when it is unset). The accept's transaction takes the agent's
// intent-row lock BEFORE its projection read, so each interleaving has one
// safe outcome: a stop committed first is what the accept reads (it wakes the
// agent and never flushes into the claimed old channel, fix r9), and an
// accept committed first is what the stop's post-lock re-read sees (it
// aborts).
import { randomUUID } from 'node:crypto';
import type { Agent, SessionFrame } from '@agents-jukebox/shared';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';

import { projectAgentStatus, RECONCILE_MAX_ATTEMPTS } from '../agents/lifecycle-projection.js';
import { bindAgentRuntimeStore, createAgent, upsertUser } from '../db/index.js';
import { MIGRATIONS_DIR, runMigrations } from '../db/migrate.js';
import type { DesiredStateResult, IdleStopGuard } from '../db/stores/agent-runtime-store.js';
import { createSessionBus } from '../sessions/bus.js';
import { bindSessionApiStores, bindSessionDrainGuard } from '../sessions/index.js';
import type { ChannelRegistry } from '../sessions/registry.js';
import {
  createSessionService,
  type SessionMessageResult,
  type SessionService,
} from '../sessions/service.js';
import {
  createTestSchema,
  describeWithDatabase,
  type TestSchema,
} from './helpers/test-database.js';

const ACTOR = { type: 'user', sub: 'alice' } as const;
const SYSTEM = { type: 'system', reason: 'idle' } as const;
const WAKE_TIMEOUT_MS = 60_000;
const IDLE_SINCE = new Date(Date.now() - 60_000);
const WARN_UNTIL = new Date(Date.now() - 30_000);
// The sweep's arrived warning and a prompt grace an hour back: no prompt ack
// can sit inside it, and no terminal is attached in these cases.
const GUARD: IdleStopGuard = {
  idleSince: IDLE_SINCE,
  promptGraceSince: new Date(Date.now() - 3_600_000),
  warnUntil: WARN_UNTIL,
  attached: () => false,
  lastDetachedAt: () => undefined,
};

interface Fixture {
  s: TestSchema;
  pool: Pool;
  agent: Agent;
  sessionId: string;
}

async function setup(): Promise<Fixture> {
  const s = await createTestSchema();
  const pool = s.createPool(8);
  await runMigrations(pool, { dir: MIGRATIONS_DIR, log: () => {} });
  await upsertUser(pool, { sub: 'alice', username: 'alice', groups: [] });
  const agentId = randomUUID();
  const agent = await createAgent(pool, {
    id: agentId,
    name: `agent-${agentId.slice(0, 8)}`,
    description: '',
    ownerSub: 'alice',
    harness: 'ccbox',
    storageMode: 'private',
    volumeName: `agent-${agentId}`,
    sharedVolumeName: null,
  });
  const sessionId = randomUUID();
  await pool.query('INSERT INTO sessions (id, agent_id, created_by) VALUES ($1, $2, $3)', [
    sessionId,
    agentId,
    'alice',
  ]);
  return { s, pool, agent, sessionId };
}

/** The projected `running` row the idle sweep would evaluate: desired
 *  running, observed running, a current generation, a quiet activity stamp
 *  and the arrived warning deadline. */
async function runningQuiet(pool: Pool, agentId: string): Promise<void> {
  const store = bindAgentRuntimeStore(pool);
  await store.setDesiredState(agentId, 'running', ACTOR);
  await pool.query(
    `UPDATE agent_runtime SET observed_state = 'running', applied_generation = 1,
            attempts = 2, next_attempt_at = now(), idle_stop_at = $2
      WHERE agent_id = $1`,
    [agentId, WARN_UNTIL],
  );
  await pool.query(
    `INSERT INTO agent_status (agent_id, session_state, seen_at, last_activity_at)
     VALUES ($1, 'idle', now(), $2)
     ON CONFLICT (agent_id) DO UPDATE
       SET session_state = EXCLUDED.session_state,
           seen_at = EXCLUDED.seen_at,
           last_activity_at = EXCLUDED.last_activity_at`,
    [agentId, IDLE_SINCE],
  );
}

/** #374 fix r9 — the transport the accept decides on: a live channel that
 *  records every frame, so a test can prove what was (not) flushed. */
type ChannelSlice = Pick<ChannelRegistry, 'has' | 'send' | 'canExecute' | 'requestDrain'>;

function recordingChannels(): ChannelSlice & {
  sent: Array<{ agentId: string; frame: SessionFrame }>;
  drained: string[];
} {
  const sent: Array<{ agentId: string; frame: SessionFrame }> = [];
  const drained: string[] = [];
  return {
    sent,
    drained,
    canExecute: () => true,
    has: () => true,
    send: (agentId, frame) => {
      sent.push({ agentId, frame });
      return true;
    },
    requestDrain: (agentId) => {
      drained.push(agentId);
      return true;
    },
  };
}

/** The production slice: the real append (lock + projection + outbox) and the
 *  real runtime store for the wake; no cap and no PVC heal (both optional in
 *  DB-free apps) — the accept's decision is what is under test. */
function createService(
  pool: Pool,
  channels: ChannelSlice = {
    has: () => false,
    send: () => false,
    canExecute: () => false,
    requestDrain: () => false,
  },
): SessionService {
  const runtime = bindAgentRuntimeStore(pool);
  return createSessionService({
    stores: bindSessionApiStores(pool),
    bus: createSessionBus(),
    channels,
    projectionOf: async (id) => {
      const state = await runtime.get(id);
      return state === undefined ? undefined : projectAgentStatus(state);
    },
    wakeAgent: async (agent, actor) => {
      const intent = await runtime.ensureRunning(agent.id, actor, {
        attemptBound: RECONCILE_MAX_ATTEMPTS,
      });
      return intent === undefined
        ? undefined
        : {
            status: projectAgentStatus(intent.state),
            wrote: intent.wrote,
            stopClaimed: intent.stopClaimed,
          };
    },
    wakeTimeoutMs: WAKE_TIMEOUT_MS,
    log: { warn() {} },
  });
}

function send(
  service: SessionService,
  agent: Agent,
  sessionId: string,
  text: string,
): Promise<SessionMessageResult> {
  return service.message({
    agent,
    sessionId,
    text,
    author: { sub: 'alice', name: 'alice' },
    caller: { sub: 'alice', groups: [], admin: false },
  });
}

async function desiredState(pool: Pool, agentId: string): Promise<string | undefined> {
  const result = await pool.query<{ desired_state: string }>(
    'SELECT desired_state FROM agents WHERE id = $1',
    [agentId],
  );
  return result.rows[0]?.desired_state;
}

async function undeliveredPrompts(pool: Pool, agentId: string): Promise<number> {
  const result = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM session_outbox
      WHERE agent_id = $1 AND kind = 'prompt' AND delivered_at IS NULL`,
    [agentId],
  );
  return result.rows[0]?.n ?? 0;
}

async function stopReason(pool: Pool, agentId: string): Promise<string | null | undefined> {
  const result = await pool.query<{ stop_reason: string | null }>(
    'SELECT stop_reason FROM agent_runtime WHERE agent_id = $1',
    [agentId],
  );
  return result.rows[0]?.stop_reason;
}

/** `pg_backend_pids` proof that some backend is waiting on the given one. */
async function blockedBy(probe: Pool, pid: number | undefined): Promise<number> {
  const result = await probe.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE $1::int = ANY (pg_blocking_pids(pid))`,
    [pid],
  );
  return result.rows[0]?.n ?? 0;
}

describeWithDatabase('session message accept — stop-first serialization (#374 fix r8)', () => {
  it('reads a stop committed during the lock wait and wakes instead of stranding', async () => {
    const { s, pool, agent, sessionId } = await setup();
    const stopper = await pool.connect();
    const probe = s.createPool(1);
    let committed = false;
    let accepted: Promise<SessionMessageResult> | undefined;
    try {
      await runningQuiet(pool, agent.id);
      // A live channel exists (the old socket is registered), yet the stop
      // committed during the lock wait claims it: the prompt must ride the
      // wake's new host replay, never a flush into the sandbox being torn
      // down.
      const channels = recordingChannels();
      const service = createService(pool, channels);
      const pid = (await stopper.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]
        ?.pid;
      expect(pid).toBeDefined();
      // The idle stop's own transaction, uncommitted: it holds the agents
      // row `FOR UPDATE` and has written the stopped intent. The accept must
      // wait there, so its projection read takes its snapshot AFTER this
      // commit instead of seeing the pre-stop `running`.
      await stopper.query('BEGIN');
      await stopper.query('SELECT 1 FROM agents WHERE id = $1 FOR UPDATE', [agent.id]);
      await stopper.query(
        "UPDATE agents SET desired_state = 'stopped', updated_at = now() WHERE id = $1",
        [agent.id],
      );
      await stopper.query(
        "UPDATE agent_runtime SET stop_reason = 'idle', idle_stop_at = NULL WHERE agent_id = $1",
        [agent.id],
      );
      accepted = send(service, agent, sessionId, 'stop-first message');
      // Deterministic: commit only once the accept is parked on that lock.
      // On the old read-before-append path the projection read had already
      // answered `running` by now; the prompt would commit after the stop
      // and the 202 would carry no wake.
      await vi.waitFor(
        async () => {
          expect(await blockedBy(probe, pid)).toBeGreaterThan(0);
        },
        { timeout: 5_000 },
      );
      await stopper.query('COMMIT');
      committed = true;
      const result = await accepted;
      if (!result.ok) {
        throw new Error(`expected the wake branch, got ${String(result.status)}`);
      }
      expect(result.value.agentStatus).toBe('starting');
      expect(result.value.woke).toBe(true);
      expect(result.value.wakeTimeoutMs).toBe(WAKE_TIMEOUT_MS);
      // The accept saw the committed stop and wrote the running intent, with
      // no reconciler lease on it: the stop was never claimed, so the
      // still-running sandbox keeps its socket and the accept asks for the
      // ordered outbox walk — never a direct frame into the old socket, and
      // the row itself stays undelivered until the host ACKs it (#374 fix
      // r10).
      expect(channels.sent).toHaveLength(0);
      expect(channels.drained).toEqual([agent.id]);
      expect(await desiredState(pool, agent.id)).toBe('running');
      expect(await undeliveredPrompts(pool, agent.id)).toBe(1);
      expect(await stopReason(pool, agent.id)).toBeNull();
    } finally {
      if (!committed) {
        await stopper.query('ROLLBACK').catch(() => {});
        await accepted?.catch(() => {});
      }
      stopper.release();
      await s.drop();
    }
  });

  it('flushes to a live channel only while the locked projection stays running', async () => {
    const { s, pool, agent, sessionId } = await setup();
    try {
      await runningQuiet(pool, agent.id);
      const channels = recordingChannels();
      const service = createService(pool, channels);
      const result = await send(service, agent, sessionId, 'healthy message');
      if (!result.ok) {
        throw new Error(`expected an accepted message, got ${String(result.status)}`);
      }
      // The healthy path is unchanged: a running projection accepts and
      // flushes the committed prompt once to the live channel (no drain).
      expect(result.value.agentStatus).toBe('running');
      expect(result.value.woke).toBeUndefined();
      expect(channels.sent).toHaveLength(1);
      expect(channels.sent[0]?.agentId).toBe(agent.id);
      expect(channels.sent[0]?.frame).toMatchObject({
        type: 'command',
        command: { kind: 'prompt', sessionId, text: 'healthy message' },
      });
      expect(channels.drained).toEqual([]);
      // Only the host's ACK retires the outbox row; the flush does not.
      expect(await undeliveredPrompts(pool, agent.id)).toBe(1);
    } finally {
      await s.drop();
    }
  });

  it('keeps the prompt and asks for no drain while a reconciler lease owns the stop (#374 fix r10)', async () => {
    const { s, pool, agent, sessionId } = await setup();
    try {
      await runningQuiet(pool, agent.id);
      // The idle stop committed and its claim is DISPATCHING: the durable
      // token is set (a lease alone is any other claim — #462 r19). The
      // accept wakes but must leave the prompt to the claim's aborted-stop
      // drain or the replacement's hello — never a frame into a closing
      // socket.
      const runtimeStore = bindAgentRuntimeStore(pool);
      await runtimeStore.setDesiredState(agent.id, 'stopped', SYSTEM);
      await pool.query(
        `UPDATE agent_runtime SET lease_holder = 'reconciler-test',
                lease_expires_at = now() + interval '60 seconds',
                next_attempt_at = now() + interval '60 seconds',
                stop_intent = 'stop-token'
          WHERE agent_id = $1`,
        [agent.id],
      );
      const channels = recordingChannels();
      const service = createService(pool, channels);
      const result = await send(service, agent, sessionId, 'claimed stop message');
      if (!result.ok) {
        throw new Error(`expected the wake branch, got ${String(result.status)}`);
      }
      expect(result.value.agentStatus).toBe('starting');
      expect(result.value.woke).toBe(true);
      expect(channels.sent).toHaveLength(0);
      expect(channels.drained).toEqual([]);
      expect(await desiredState(pool, agent.id)).toBe('running');
      expect(await undeliveredPrompts(pool, agent.id)).toBe(1);
    } finally {
      await s.drop();
    }
  });

  it('reads a dispatched stop token as stopping even after a wake flipped desired running (#462)', async () => {
    const { s, pool, agent, sessionId } = await setup();
    try {
      await runningQuiet(pool, agent.id);
      // The stop passed its pre-dispatch guard and wrote its token; a wake
      // then committed `desired=running` while `stopSandbox` was still in
      // flight. The projection is stalling on the stale observed word
      // (`running`), so without the token this accept would flush into the
      // socket the stop is about to cut.
      await pool.query(
        `UPDATE agent_runtime
            SET lease_holder = 'reconciler-test',
                lease_expires_at = now() + interval '60 seconds',
                next_attempt_at = now() + interval '60 seconds',
                stop_intent = 'stop-token'
          WHERE agent_id = $1`,
        [agent.id],
      );
      const channels = recordingChannels();
      const service = createService(pool, channels);
      const result = await send(service, agent, sessionId, 'post-wake message');
      if (!result.ok) {
        throw new Error(`expected the wake branch, got ${String(result.status)}`);
      }
      expect(result.value.agentStatus).toBe('starting');
      // The burst guard wrote nothing (an earlier wake already flipped the
      // intent), but the marker keeps the drain off too: the prompt waits for
      // the replacement host's hello.
      expect(result.value.woke).toBeUndefined();
      expect(channels.sent).toHaveLength(0);
      expect(channels.drained).toEqual([]);
      expect(await undeliveredPrompts(pool, agent.id)).toBe(1);
    } finally {
      await s.drop();
    }
  });

  it('an observed stopping sandbox queues the prompt with no token left (#462)', async () => {
    const { s, pool, agent, sessionId } = await setup();
    try {
      await runningQuiet(pool, agent.id);
      // The stop RPC succeeded and the claim's finish cleared the token: the
      // observed word is the only sign that the old socket may still be open.
      await pool.query(
        `UPDATE agent_runtime
            SET observed_state = 'stopping', applied_generation = 1,
                lease_holder = NULL, lease_expires_at = NULL,
                next_attempt_at = now() + interval '5 seconds', stop_intent = NULL
          WHERE agent_id = $1`,
        [agent.id],
      );
      const channels = recordingChannels();
      const service = createService(pool, channels);
      const result = await send(service, agent, sessionId, 'post-stop message');
      if (!result.ok) {
        throw new Error(`expected the wake branch, got ${String(result.status)}`);
      }
      expect(result.value.agentStatus).toBe('starting');
      expect(channels.sent).toHaveLength(0);
      expect(channels.drained).toEqual([]);
      expect(await undeliveredPrompts(pool, agent.id)).toBe(1);
    } finally {
      await s.drop();
    }
  });

  it('a stale token with an expired lease still queues, never flushes (#462)', async () => {
    const { s, pool, agent, sessionId } = await setup();
    try {
      await runningQuiet(pool, agent.id);
      // The holder died between the token write and its finish: the lease is
      // gone but the marker is still there until the next claim decides the
      // row. Re-opening the socket to a direct send would race a stop that
      // may have reached the gateway.
      await pool.query(
        `UPDATE agent_runtime
            SET lease_holder = NULL,
                lease_expires_at = NULL,
                next_attempt_at = now(),
                stop_intent = 'stale-token'
          WHERE agent_id = $1`,
        [agent.id],
      );
      const channels = recordingChannels();
      const service = createService(pool, channels);
      const result = await send(service, agent, sessionId, 'crashed stop message');
      if (!result.ok) {
        throw new Error(`expected the wake branch, got ${String(result.status)}`);
      }
      expect(result.value.agentStatus).toBe('starting');
      expect(channels.sent).toHaveLength(0);
      expect(channels.drained).toEqual([]);
      expect(await undeliveredPrompts(pool, agent.id)).toBe(1);
    } finally {
      await s.drop();
    }
  });

  it('the drain guard serializes with the stop marker and refuses a stopping row (#462)', async () => {
    const { s, pool, agent } = await setup();
    const holder = await pool.connect();
    const probe = s.createPool(1);
    let released = false;
    try {
      await runningQuiet(pool, agent.id);
      const guard = bindSessionDrainGuard(pool);
      let runs = 0;
      const run = async (): Promise<void> => {
        runs += 1;
      };
      await expect(guard(agent.id, run)).resolves.toBe('ran');
      expect(runs).toBe(1);
      // A marker set means a stop is in flight: the walk does not run.
      await pool.query("UPDATE agent_runtime SET stop_intent = 'tok' WHERE agent_id = $1", [
        agent.id,
      ]);
      await expect(guard(agent.id, run)).resolves.toBe('stopped');
      expect(runs).toBe(1);
      // The post-finish window: no token, but the sandbox is observed stopping.
      await pool.query(
        "UPDATE agent_runtime SET stop_intent = NULL, observed_state = 'stopping' WHERE agent_id = $1",
        [agent.id],
      );
      await expect(guard(agent.id, run)).resolves.toBe('stopped');
      await pool.query("UPDATE agent_runtime SET observed_state = 'running' WHERE agent_id = $1", [
        agent.id,
      ]);

      // Serialization: the marker write holds `agents FOR UPDATE`; the walk's
      // `FOR NO KEY UPDATE` must wait, so it can never read a stale "no
      // token" and send across the write. The token becomes visible inside
      // the writer's transaction, before it commits.
      const pid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]
        ?.pid;
      expect(pid).toBeDefined();
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM agents WHERE id = $1 FOR UPDATE', [agent.id]);
      const waiting = guard(agent.id, run);
      await vi.waitFor(
        async () => {
          expect(await blockedBy(probe, pid)).toBeGreaterThan(0);
        },
        { timeout: 5_000 },
      );
      await holder.query("UPDATE agent_runtime SET stop_intent = 'tok2' WHERE agent_id = $1", [
        agent.id,
      ]);
      released = true;
      await holder.query('COMMIT');
      await expect(waiting).resolves.toBe('stopped');
      expect(runs).toBe(1);
    } finally {
      if (!released) {
        await holder.query('ROLLBACK').catch(() => {});
      }
      holder.release();
      await s.drop();
    }
  });

  it('holds the lock through its append, so the stop waits and aborts on the prompt', async () => {
    const { s, pool, agent, sessionId } = await setup();
    const holder = await pool.connect();
    const probe = s.createPool(1);
    let released = false;
    let accepted: Promise<SessionMessageResult> | undefined;
    let stopping: Promise<DesiredStateResult | undefined> | undefined;
    try {
      await runningQuiet(pool, agent.id);
      const service = createService(pool);
      const runtimeStore = bindAgentRuntimeStore(pool);
      const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0]?.pid;
      expect(holderPid).toBeDefined();
      // Park the accept inside its transaction, AFTER its agents lock and
      // projection read, on the session row the append bumps.
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM sessions WHERE id = $1 FOR UPDATE', [sessionId]);
      accepted = send(service, agent, sessionId, 'prompt-first message');
      let acceptPid: number | undefined;
      await vi.waitFor(
        async () => {
          const blocked = await probe.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity
              WHERE $1::int = ANY (pg_blocking_pids(pid))
                AND query ILIKE '%UPDATE sessions%'`,
            [holderPid],
          );
          acceptPid = blocked.rows[0]?.pid;
          expect(acceptPid).toBeDefined();
        },
        { timeout: 5_000 },
      );
      stopping = runtimeStore.setDesiredState(agent.id, 'stopped', SYSTEM, GUARD);
      // The stop must wait on the accept's agents row lock: proof the accept
      // holds it through the append, so the stop's post-lock re-read sees
      // the committed prompt and writes nothing.
      await vi.waitFor(
        async () => {
          expect(await blockedBy(probe, acceptPid)).toBeGreaterThan(0);
        },
        { timeout: 5_000 },
      );
      await holder.query('COMMIT');
      released = true;
      const result = await accepted;
      if (!result.ok) {
        throw new Error(`expected an accepted message, got ${String(result.status)}`);
      }
      expect(result.value.agentStatus).toBe('running');
      expect(result.value.woke).toBeUndefined();
      const stopResult = await stopping;
      expect(stopResult?.committed).toBe(false);
      expect(await desiredState(pool, agent.id)).toBe('running');
      expect(await undeliveredPrompts(pool, agent.id)).toBe(1);
      expect(await stopReason(pool, agent.id)).toBeNull();
    } finally {
      if (!released) {
        await holder.query('ROLLBACK').catch(() => {});
        await accepted?.catch(() => {});
      }
      await stopping?.catch(() => {});
      holder.release();
      await s.drop();
    }
  });

  it('an explicit Start with a tokenless live lease does not suppress the accept drain (#462)', async () => {
    const { s, pool, agent, sessionId } = await setup();
    try {
      const runtime = bindAgentRuntimeStore(pool);
      await runtime.setDesiredState(agent.id, 'stopped', SYSTEM);
      await pool.query(
        `UPDATE agent_runtime SET observed_state = 'running', applied_generation = 1,
                attempts = 0, next_attempt_at = now(),
                lease_holder = 'reconciler-test',
                lease_expires_at = now() + interval '5 minutes'
          WHERE agent_id = $1`,
        [agent.id],
      );
      const channels = recordingChannels();
      // The accept commits under the idle-stopped projection, then an
      // EXPLICIT Start (not a message wake) flips the intent before the
      // accept's own wake runs. Start has no drain callback.
      const service = createSessionService({
        stores: bindSessionApiStores(pool),
        bus: createSessionBus(),
        channels,
        projectionOf: async (id) => {
          const state = await runtime.get(id);
          return state === undefined ? undefined : projectAgentStatus(state);
        },
        wakeAgent: async (target, actor) => {
          await runtime.setDesiredState(target.id, 'running', ACTOR);
          const intent = await runtime.ensureRunning(target.id, actor, {
            attemptBound: RECONCILE_MAX_ATTEMPTS,
          });
          return intent === undefined
            ? undefined
            : {
                status: projectAgentStatus(intent.state),
                wrote: intent.wrote,
                stopClaimed: intent.stopClaimed,
              };
        },
        wakeTimeoutMs: WAKE_TIMEOUT_MS,
        log: { warn() {} },
      });
      const result = await send(service, agent, sessionId, 'hello after start');
      expect(result.ok).toBe(true);
      // The stop was never claimed (no token), so the live host keeps its
      // socket and the accept must drain the prompt it queued.
      expect(channels.drained).toEqual([agent.id]);
      expect(await desiredState(pool, agent.id)).toBe('running');
    } finally {
      await s.drop();
    }
  });
});
