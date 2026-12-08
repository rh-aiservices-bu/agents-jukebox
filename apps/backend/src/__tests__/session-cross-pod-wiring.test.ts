// #271 — the production wiring regression: the bootstrap passes `crossPod`
// and NO `bus`, and app.ts must therefore build the Postgres (cross-pod)
// bus and the cluster registry, reporting both through `wire` to the
// reconciler and the sweeper. A green CI missed the opposite precedence
// once (the in-process bus from index.ts shadowed the Postgres one), so
// this asserts the shape directly against a fake pool — no database.
import type { Pool } from 'pg';
import { expect, it } from 'vitest';

import { createApp } from '../app.js';
import type { PostgresSessionBus } from '../sessions/bus.js';
import type { CrossPodWire } from '../sessions/index.js';
import {
  createFakeAgentRuntime,
  createFakeAgentVolumes,
  createMemoryAgentStore,
  NO_AGENT_LIMIT,
} from './helpers/agents.js';
import { testAuthDeps } from './helpers/auth.js';
import { channelStubs, createMemorySessions, permissionsStub } from './helpers/sessions.js';

/** A pool-shaped fake: the listeners subscribe (LISTEN queries succeed) and
 *  the relay's store is never reached in this test. */
function fakePool(): Pool {
  const client = {
    query: async () => ({ rows: [], rowCount: 0 }),
    release: () => {},
    on: () => {},
    once: () => {},
  };
  return {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => client,
    end: async () => {},
  } as unknown as Pool;
}

it('builds the Postgres bus and the cluster registry from crossPod alone (#271)', async () => {
  const memory = createMemorySessions();
  const wire: CrossPodWire = {};
  const app = await createApp({
    auth: await testAuthDeps(),
    agents: {
      store: createMemoryAgentStore(),
      volumes: createFakeAgentVolumes(),
      limits: NO_AGENT_LIMIT,
      runtime: createFakeAgentRuntime(),
    },
    sessions: {
      ...channelStubs(),
      api: memory.api,
      permissions: permissionsStub(),
      frameRate: 100,
      permissionTimeoutS: 300,
      upsertSession: async () => undefined,
      clearSession: async () => undefined,
      sessionResumeSupported: async () => false,
      drainGuard: async (_agentId, run) => {
        await run();
        return 'ran' as const;
      },
      // No `bus`, no `registry`: the crossPod seam must supply both.
      crossPod: { pool: fakePool(), wire },
    },
  });
  try {
    expect(wire.bus).toBeDefined();
    // The in-process bus has neither `deliver` nor `ready`; the Postgres one
    // has both — this is the wiring the bootstrap must select.
    expect(typeof (wire.bus as PostgresSessionBus).deliver).toBe('function');
    expect((wire.bus as PostgresSessionBus).ready).toBeInstanceOf(Promise);
    expect(wire.registry).toBeDefined();
    expect(typeof wire.registry?.requestDrain).toBe('function');
  } finally {
    await app.close();
  }
});
