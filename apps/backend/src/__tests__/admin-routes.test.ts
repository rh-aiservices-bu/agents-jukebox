// #90 — admin harness-catalog route tests over the in-memory harness store
// and the real auth plugins (no database, no gateway). The authorization
// matrix follows `agent-routes.test.ts` / `auth-gate.test.ts`: an admin
// session succeeds, an authenticated non-admin gets 403 (`requireAdmin`), an
// anonymous caller gets the global gate's 401. Every refusal pins the
// unified `{ error: { code, message } }` shape.
import { Writable } from 'node:stream';
import { parseImagePin } from '@agents-jukebox/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { createApp } from '../app.js';
import { DEFAULT_HARNESS_CATALOG } from '../config.js';
import { buildLoggerOptions } from '../logging.js';
import { GROUP_MEMBER, SHARED_USER, STRANGER } from './helpers/agents.js';
import {
  sessionHeaders,
  TEST_ADMIN,
  TEST_ADMIN_GROUP,
  TEST_USER,
  testAuthDeps,
  withSession,
} from './helpers/auth.js';
import {
  createFakeHarnessProfileRefresh,
  createMemoryHarnessStore,
  type FakeHarnessProfileRefresh,
} from './helpers/harnesses.js';
import { createMemoryNetworkPolicyStore } from './helpers/network-policy.js';
import {
  createFakePolicyPush,
  FAKE_PUSH_REPORT,
  type FakePolicyPush,
} from './helpers/policy-push.js';

/** Pins the unified error shape and the expected code in one call. */
function expectErrorBody(body: unknown, code: string): void {
  expect(body).toEqual({ error: { code, message: expect.any(String) } });
}

/** Capturing pino stream: one parsed record per JSON line (#194). */
function captureStream(): { stream: Writable; lines: () => Array<Record<string, unknown>> } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return {
    stream,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

const CCBOX = DEFAULT_HARNESS_CATALOG.ccbox;
// The minimal valid create body: the key plus the invariant-5 pin and the
// resources (everything else defaults).
const VALID_CREATE = {
  key: 'ccbox',
  image: CCBOX.image,
  cpu: CCBOX.cpu,
  memory: CCBOX.memory,
};

interface Ctx {
  store: ReturnType<typeof createMemoryHarnessStore>;
  refresh: FakeHarnessProfileRefresh;
  exposureCatalogChanged: Mock;
  app: FastifyInstance;
}

async function setup(opts?: { logStream?: Writable }): Promise<Ctx> {
  const store = createMemoryHarnessStore();
  const refresh = createFakeHarnessProfileRefresh();
  const exposureCatalogChanged = vi.fn();
  const app = await createApp({
    auth: await testAuthDeps(),
    admin: {
      harnessStore: store,
      refreshHarnessProfiles: refresh.refreshHarnessProfiles,
      exposureCatalogChanged,
    },
    logger: opts?.logStream ? buildLoggerOptions('info', opts.logStream) : undefined,
  });
  return { store, refresh, exposureCatalogChanged, app };
}

let ctx: Ctx;

beforeEach(async () => {
  ctx = await setup();
});

afterEach(async () => {
  await ctx.app.close();
});

describe('GET /api/harnesses (enabled-only read)', () => {
  it('any session reads the enabled rows, disabled rows hidden', async () => {
    await ctx.store.updateHarness('qcbox', { enabled: false });
    const res = await withSession(ctx.app, TEST_USER)({ method: 'GET', url: '/api/harnesses' });
    expect(res.statusCode).toBe(200);
    const keys = (res.json() as Array<{ key: string }>).map((entry) => entry.key);
    expect(keys).toEqual(['ccbox', 'cxbox', 'hmbox', 'ocbox', 'ompbox']);
    expect(keys).not.toContain('qcbox');
  });

  it('anonymous -> 401 (invariant 4: the global gate, not the handler)', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/harnesses' });
    expect(res.statusCode).toBe(401);
    expectErrorBody(res.json(), 'unauthenticated');
  });

  it('a row emitted carries the seeded pin and resources', async () => {
    const res = await withSession(ctx.app, TEST_USER)({ method: 'GET', url: '/api/harnesses' });
    const ccbox = (res.json() as Array<{ key: string }>).find((entry) => entry.key === 'ccbox') as
      | Record<string, unknown>
      | undefined;
    expect(ccbox).toMatchObject({
      image: CCBOX.image,
      cpu: CCBOX.cpu,
      memory: CCBOX.memory,
      enabled: true,
      defaultCommand: [],
      displayName: null,
      volumeSize: null,
      exposedPort: null,
      serviceName: null,
    });
  });
});

describe('admin authorization matrix', () => {
  const routes = [
    { method: 'GET' as const, url: '/api/admin/harnesses' },
    { method: 'POST' as const, url: '/api/admin/harnesses', payload: VALID_CREATE },
    { method: 'PUT' as const, url: '/api/admin/harnesses/ccbox', payload: { enabled: false } },
    { method: 'DELETE' as const, url: '/api/admin/harnesses/ccbox' },
  ];

  it.each(routes)('authenticated non-admin -> 403 on $method $url', async (route) => {
    const res = await withSession(
      ctx.app,
      TEST_USER,
    )({
      method: route.method,
      url: route.url,
      payload: 'payload' in route ? route.payload : undefined,
    });
    expect(res.statusCode).toBe(403);
    expectErrorBody(res.json(), 'forbidden');
  });

  it.each(routes)('anonymous -> 401 on $method $url', async (route) => {
    const res = await ctx.app.inject({
      method: route.method,
      url: route.url,
      payload: 'payload' in route ? route.payload : undefined,
    });
    expect(res.statusCode).toBe(401);
    expectErrorBody(res.json(), 'unauthenticated');
  });

  it('a foreign Origin -> 403 origin_mismatch on an unsafe method', async () => {
    const { cookie } = sessionHeaders(ctx.app, TEST_ADMIN);
    const res = await ctx.app.inject({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { enabled: false },
      headers: { cookie, origin: 'https://evil.example' },
    });
    expect(res.statusCode).toBe(403);
    expectErrorBody(res.json(), 'origin_mismatch');
  });
});

describe('GET /api/admin/harnesses', () => {
  it('admin lists every row, disabled included', async () => {
    await ctx.store.updateHarness('qcbox', { enabled: false });
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'GET',
      url: '/api/admin/harnesses',
    });
    expect(res.statusCode).toBe(200);
    const keys = (res.json() as Array<{ key: string }>).map((entry) => entry.key);
    expect(keys).toEqual(['ccbox', 'cxbox', 'hmbox', 'ocbox', 'ompbox', 'qcbox']);
  });
});

describe('POST /api/admin/harnesses', () => {
  it('unknown key -> 400 invalid_harness (the key set is fixed)', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/harnesses',
      payload: { ...VALID_CREATE, key: 'foobox' },
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'invalid_harness');
  });

  it('duplicate key -> 409 harness_exists', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/harnesses',
      payload: VALID_CREATE,
    });
    expect(res.statusCode).toBe(409);
    expectErrorBody(res.json(), 'harness_exists');
  });

  it('an unpinned image -> 400 invalid_image (invariant 5)', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/harnesses',
      payload: { ...VALID_CREATE, image: 'quay.io/example/ccbox:latest' },
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'invalid_image');
  });

  it('re-creates a deleted key: 201 with the derived pin metadata', async () => {
    await ctx.store.deleteHarness('ccbox');
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/harnesses',
      payload: { ...VALID_CREATE, displayName: 'Claude Code box' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      key: 'ccbox',
      displayName: 'Claude Code box',
      image: CCBOX.image,
      cpu: CCBOX.cpu,
      memory: CCBOX.memory,
      enabled: true,
    });
    expect(body.tag).toBe(parseImagePin(CCBOX.image)?.tag);
    expect(body.digest).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('PUT /api/admin/harnesses/:key', () => {
  it('invalidates the proxy exposure catalog cache on a successful edit', async () => {
    // The only way to switch the /apps surface off: the proxy caches the
    // catalog predicate for the TTL, so the write path must invalidate it.
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/qcbox',
      payload: { exposedPort: null, serviceName: null },
    });
    expect(res.statusCode).toBe(200);
    expect(ctx.exposureCatalogChanged).toHaveBeenCalledWith('qcbox');
    expect(ctx.exposureCatalogChanged).toHaveBeenCalledTimes(1);
  });

  it('unknown key -> 404 harness_not_found', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/foobox',
      payload: { enabled: false },
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'harness_not_found');
  });

  it('updates fields and bumps updatedAt', async () => {
    const before = await ctx.store.getHarness('qcbox');
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/qcbox',
      payload: { displayName: 'Qwen Code box', enabled: false, cpu: '1' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      key: 'qcbox',
      displayName: 'Qwen Code box',
      enabled: false,
      cpu: '1',
    });
    expect(new Date(String(body.updatedAt)).getTime()).toBeGreaterThan(
      new Date(String(before?.updatedAt)).getTime(),
    );
    expect((await ctx.store.getHarness('qcbox'))?.enabled).toBe(false);
  });

  it('the edit modal body (image + prefilled tag/digest) is accepted and echoed', async () => {
    const seeded = await ctx.store.getHarness('ccbox');
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: {
        image: seeded?.image,
        tag: seeded?.tag,
        digest: seeded?.digest,
        enabled: false,
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      tag: seeded?.tag,
      digest: seeded?.digest,
      enabled: false,
    });
    expect(String(seeded?.digest)).toHaveLength(64);
  });

  it('a tag/digest that contradicts the pin (or the stored image) -> 400', async () => {
    const withImage = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { tag: 'not-the-pin' },
    });
    expect(withImage.statusCode).toBe(400);
    expectErrorBody(withImage.json(), 'invalid_tag');
    const withDigest = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { digest: 'f'.repeat(64) },
    });
    expect(withDigest.statusCode).toBe(400);
    expectErrorBody(withDigest.json(), 'invalid_digest');
  });

  it('an image write re-derives tag/digest from the new pin', async () => {
    const newImage = `quay.io/example/qcbox:9.9.9@sha256:${'b'.repeat(64)}`;
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/qcbox',
      payload: { image: newImage, tag: null, digest: null },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ image: newImage, tag: '9.9.9', digest: 'b'.repeat(64) });
  });

  it('an empty patch and an immutable key field -> 400 invalid_body', async () => {
    const empty = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: {},
    });
    expect(empty.statusCode).toBe(400);
    expectErrorBody(empty.json(), 'invalid_body');

    const withKey = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { key: 'cxbox', enabled: false },
    });
    expect(withKey.statusCode).toBe(400);
    expectErrorBody(withKey.json(), 'invalid_body');
  });

  it('a profile template carrying a secret-shaped value -> 400, value never echoed (invariant 3)', async () => {
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyz012345';
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: {
        profileTemplate: {
          displayName: 'Claude profile',
          credentials: [{ name: 'api_key', value: secret }],
        },
      },
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'invalid_profile_template');
    expect(res.body).not.toContain(secret);
  });

  it('a profile template with a request-driven field (envVars) -> 400', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { profileTemplate: { credentials: [{ envVars: ['OPENAI_API_KEY'] }] } },
    });
    expect(res.statusCode).toBe(400);
    expectErrorBody(res.json(), 'invalid_profile_template');
  });

  it('an accepted template is on the admin list and omitted from the enabled read', async () => {
    const template = {
      displayName: 'Claude Code profile',
      category: 'inference',
      inferenceCapable: true,
      binaries: [{ path: '/usr/local/bin/claude' }],
    };
    const put = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { profileTemplate: template },
    });
    expect(put.statusCode).toBe(200);
    const adminRead = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'GET',
      url: '/api/admin/harnesses',
    });
    const adminCcbox = (adminRead.json() as Array<{ key: string }>).find(
      (entry) => entry.key === 'ccbox',
    );
    expect(adminCcbox).toMatchObject({ profileTemplate: template });
    const read = await withSession(ctx.app, TEST_USER)({ method: 'GET', url: '/api/harnesses' });
    const ccbox = (read.json() as Array<{ key: string }>).find((entry) => entry.key === 'ccbox');
    expect(ccbox).not.toHaveProperty('profileTemplate');
  });
});

describe('PUT /api/admin/harnesses/:key (#191 profile refresh)', () => {
  const TEMPLATE = {
    displayName: 'Claude Code profile',
    category: 'inference',
    inferenceCapable: true,
    binaries: [{ path: '/usr/local/bin/claude' }],
  };

  it('an effective template change fires the hook once and answers the stored row without a report', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { profileTemplate: TEMPLATE },
    });
    expect(res.statusCode).toBe(200);
    expect(ctx.refresh.calls).toEqual([{ harness: 'ccbox', profileTemplate: TEMPLATE }]);
    const stored = await ctx.store.getHarness('ccbox');
    expect(res.json()).toEqual(stored);
    expect(res.json()).not.toHaveProperty('refresh');
    expect(res.json()).not.toHaveProperty('report');
  });

  it('image/description/enabled/identical-template PUTs make no refresh call', async () => {
    const seeded = await ctx.store.getHarness('ccbox');
    const base = { method: 'PUT' as const, url: '/api/admin/harnesses/ccbox' };
    const image = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({ ...base, payload: { image: seeded?.image, tag: seeded?.tag, digest: seeded?.digest } });
    expect(image.statusCode).toBe(200);
    const description = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({ ...base, payload: { displayName: 'Renamed box' } });
    expect(description.statusCode).toBe(200);
    const enabled = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({ ...base, payload: { enabled: false } });
    expect(enabled.statusCode).toBe(200);

    const set = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({ ...base, payload: { profileTemplate: TEMPLATE } });
    expect(set.statusCode).toBe(200);
    expect(ctx.refresh.calls).toHaveLength(1);

    const identical = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({ ...base, payload: { profileTemplate: TEMPLATE } });
    expect(identical.statusCode).toBe(200);
    expect(ctx.refresh.calls).toHaveLength(1);
  });

  it('clearing a stored template with null fires the hook with null', async () => {
    const base = { method: 'PUT' as const, url: '/api/admin/harnesses/ccbox' };
    const set = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({ ...base, payload: { profileTemplate: TEMPLATE } });
    expect(set.statusCode).toBe(200);
    const cleared = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({ ...base, payload: { profileTemplate: null } });
    expect(cleared.statusCode).toBe(200);
    expect(ctx.refresh.calls).toEqual([
      { harness: 'ccbox', profileTemplate: TEMPLATE },
      { harness: 'ccbox', profileTemplate: null },
    ]);
  });

  it('a throwing refresh still answers 200 with the stored row (never a 500 or partial body)', async () => {
    const store = createMemoryHarnessStore();
    const failing = createFakeHarnessProfileRefresh({ fail: true });
    const app = await createApp({
      auth: await testAuthDeps(),
      admin: {
        harnessStore: store,
        refreshHarnessProfiles: failing.refreshHarnessProfiles,
        exposureCatalogChanged: () => {},
      },
    });
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: '/api/admin/harnesses/ccbox',
        payload: { profileTemplate: TEMPLATE },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(await store.getHarness('ccbox'));
      expect(failing.calls).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});

describe('DELETE /api/admin/harnesses/:key', () => {
  it('a referenced harness -> 409 harness_in_use, zero rows deleted', async () => {
    ctx.store.agentHarnesses.push('qcbox');
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'DELETE',
      url: '/api/admin/harnesses/qcbox',
    });
    expect(res.statusCode).toBe(409);
    expectErrorBody(res.json(), 'harness_in_use');
    expect(await ctx.store.getHarness('qcbox')).toBeDefined();
  });

  it('an unreferenced harness -> 204, then the row is gone and POST re-creates it', async () => {
    const del = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'DELETE',
      url: '/api/admin/harnesses/qcbox',
    });
    expect(del.statusCode).toBe(204);
    expect(await ctx.store.getHarness('qcbox')).toBeUndefined();

    const again = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'DELETE',
      url: '/api/admin/harnesses/qcbox',
    });
    expect(again.statusCode).toBe(404);
    expectErrorBody(again.json(), 'harness_not_found');

    const created = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/harnesses',
      payload: {
        key: 'qcbox',
        image: DEFAULT_HARNESS_CATALOG.qcbox.image,
        cpu: '2',
        memory: '4Gi',
      },
    });
    expect(created.statusCode).toBe(201);
  });

  it('unknown key -> 404 harness_not_found', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'DELETE',
      url: '/api/admin/harnesses/foobox',
    });
    expect(res.statusCode).toBe(404);
    expectErrorBody(res.json(), 'harness_not_found');
  });
});

// #194 — one structured `audit` line per committed catalog mutation and the
// admin-only `updatedBy` provenance (migration 017).
describe('#194 audit lines and provenance', () => {
  it('create/update/delete each emit one audit line with the event and the harness key', async () => {
    const { stream, lines } = captureStream();
    const app = (await setup({ logStream: stream })).app;
    try {
      const admin = withSession(app, TEST_ADMIN);
      const del = await admin({ method: 'DELETE', url: '/api/admin/harnesses/qcbox' });
      expect(del.statusCode).toBe(204);
      const post = await admin({
        method: 'POST',
        url: '/api/admin/harnesses',
        payload: { ...VALID_CREATE, key: 'qcbox' },
      });
      expect(post.statusCode).toBe(201);
      const put = await admin({
        method: 'PUT',
        url: '/api/admin/harnesses/qcbox',
        payload: { displayName: 'Quick box' },
      });
      expect(put.statusCode).toBe(200);

      const audit = lines().filter((line) => line.msg === 'audit');
      expect(audit).toHaveLength(3);
      expect(audit[0]).toMatchObject({ audit: true, event: 'harness.delete', harness: 'qcbox' });
      expect(audit[1]).toMatchObject({ audit: true, event: 'harness.create', harness: 'qcbox' });
      expect(audit[2]).toMatchObject({
        audit: true,
        event: 'harness.update',
        harness: 'qcbox',
        fields: ['displayName'],
      });
    } finally {
      await app.close();
    }
  });

  it('POST and PUT stamp updatedBy from the session; the enabled-only read omits it', async () => {
    const { app } = await setup();
    try {
      const admin = withSession(app, TEST_ADMIN);
      // qcbox is boot-seeded: delete it first so the create path can run.
      expect(
        (await admin({ method: 'DELETE', url: '/api/admin/harnesses/qcbox' })).statusCode,
      ).toBe(204);
      const post = await admin({
        method: 'POST',
        url: '/api/admin/harnesses',
        payload: { ...VALID_CREATE, key: 'qcbox' },
      });
      expect(post.statusCode).toBe(201);

      const secondAdmin = {
        sub: 'admin-two-sub',
        username: 'admin2',
        email: 'admin2@example.com',
        groups: [TEST_ADMIN_GROUP],
      };
      const put = await withSession(
        app,
        secondAdmin,
      )({
        method: 'PUT',
        url: '/api/admin/harnesses/qcbox',
        payload: { displayName: 'Quick box' },
      });
      expect(put.statusCode).toBe(200);

      const adminList = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'GET',
        url: '/api/admin/harnesses',
      });
      const row = (adminList.json() as Array<Record<string, unknown>>).find(
        (entry) => entry.key === 'qcbox',
      );
      expect(row?.updatedBy).toBe('admin-two-sub');

      const publicList = await withSession(
        app,
        TEST_USER,
      )({ method: 'GET', url: '/api/harnesses' });
      const publicRow = (publicList.json() as Array<Record<string, unknown>>).find(
        (entry) => entry.key === 'qcbox',
      );
      expect(publicRow).toBeDefined();
      expect(publicRow).not.toHaveProperty('updatedBy');
    } finally {
      await app.close();
    }
  });
});

// #91 — `/api/admin/network-policy`: the effective-ceiling read (the stored
// row, or the deployment default before the first save), the whole-document
// write, the boundary validation and the provider invalidation. Its own app:
// the env fallback and the invalidation spy are per-test.
describe('/api/admin/network-policy (#91)', () => {
  const PATH = '/api/admin/network-policy';

  async function setup(opts?: {
    envGlobalAllow?: readonly string[];
    withProvider?: boolean;
    push?: FakePolicyPush;
    logStream?: Writable;
  }) {
    // #192 — ONE ordering log shared by the store's upsert ('upsert'), the
    // ceiling provider's invalidate ('invalidate') and the push fake's
    // listAllAgents ('push'); the case below pins the exact order.
    const events: string[] = [];
    const store = createMemoryNetworkPolicyStore();
    const upsert = store.upsert.bind(store);
    store.upsert = async (input) => {
      events.push('upsert');
      return upsert(input);
    };
    const invalidate = vi.fn(() => {
      events.push('invalidate');
    });
    const provider = {
      get: vi.fn(async () => ({
        globalAllow: ['*'] as readonly string[],
        globalBlock: [] as readonly string[],
        source: 'env' as const,
      })),
      invalidate,
    };
    const push = opts?.push ?? createFakePolicyPush({ events });
    const app = await createApp({
      auth: await testAuthDeps(),
      admin: {
        harnessStore: createMemoryHarnessStore(),
        refreshHarnessProfiles: createFakeHarnessProfileRefresh().refreshHarnessProfiles,
        exposureCatalogChanged: () => {},
        networkPolicy: {
          store,
          ...(opts?.withProvider === false ? {} : { networkCeiling: provider }),
          envGlobalAllow: opts?.envGlobalAllow ?? ['*'],
          adminGroup: TEST_ADMIN_GROUP,
          push,
        },
      },
      logger: opts?.logStream ? buildLoggerOptions('info', opts.logStream) : undefined,
    });
    return { app, store, provider, invalidate, events, push };
  }

  it('GET with no row -> the env fallback as an open ceiling, updatedBy null', async () => {
    const { app } = await setup();
    try {
      const res = await withSession(app, TEST_ADMIN)({ method: 'GET', url: PATH });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        mode: 'open',
        allowedHosts: [],
        blockedHosts: [],
        updatedBy: null,
        updatedAt: null,
        source: 'env',
      });
    } finally {
      await app.close();
    }
  });

  it('GET with an allowlist env default -> mode allowlist, the parsed entries', async () => {
    const { app } = await setup({ envGlobalAllow: ['github.com', '*.example.com'] });
    try {
      const res = await withSession(app, TEST_ADMIN)({ method: 'GET', url: PATH });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        mode: 'allowlist',
        allowedHosts: ['github.com', '*.example.com'],
        source: 'env',
      });
    } finally {
      await app.close();
    }
  });

  it('PUT stores the document with updatedBy = the admin sub, invalidates the provider, GET then reports database', async () => {
    const { app, store, invalidate } = await setup();
    try {
      const put = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: PATH,
        payload: {
          mode: 'allowlist',
          allowedHosts: ['GitHub.com', 'github.com', '*.example.com'],
          blockedHosts: ['evil.example.com'],
        },
      });
      expect(put.statusCode).toBe(200);
      expect(put.json()).toMatchObject({
        mode: 'allowlist',
        // normalized + deduped (the trim/lowercase the composer compares on)
        allowedHosts: ['github.com', '*.example.com'],
        blockedHosts: ['evil.example.com'],
        updatedBy: 'admin-sub',
        source: 'database',
      });
      expect(store.current()).toMatchObject({ updatedBy: 'admin-sub' });
      expect(invalidate).toHaveBeenCalledTimes(1);

      const get = await withSession(app, TEST_ADMIN)({ method: 'GET', url: PATH });
      expect(get.statusCode).toBe(200);
      expect(get.json()).toMatchObject({
        mode: 'allowlist',
        allowedHosts: ['github.com', '*.example.com'],
        source: 'database',
        updatedBy: 'admin-sub',
      });
    } finally {
      await app.close();
    }
  });

  it('the PUT emits one global-policy.update audit line (counts, no updatedBy)', async () => {
    const { stream, lines } = captureStream();
    const { app } = await setup({ logStream: stream });
    try {
      const put = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: PATH,
        payload: {
          mode: 'allowlist',
          allowedHosts: ['GitHub.com', 'github.com', '*.example.com'],
          blockedHosts: ['evil.example.com'],
        },
      });
      expect(put.statusCode).toBe(200);
      const audit = lines().filter((line) => line.msg === 'audit');
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        audit: true,
        event: 'global-policy.update',
        mode: 'allowlist',
        allowedHosts: 2,
        blockedHosts: 1,
        pushStatus: FAKE_PUSH_REPORT.status,
        pushCandidates: FAKE_PUSH_REPORT.candidates,
        pushApplied: FAKE_PUSH_REPORT.applied,
        pushNotApplied: FAKE_PUSH_REPORT.notApplied,
      });
      expect(audit[0]).not.toHaveProperty('updatedBy');

      // A refused PUT (empty allowlist in allowlist mode) emits nothing.
      const refused = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: PATH,
        payload: { mode: 'allowlist', allowedHosts: [] },
      });
      expect(refused.statusCode).toBe(400);
      expect(lines().filter((line) => line.msg === 'audit')).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('PUT mode open clears the allowlist semantics and keeps the blocklist', async () => {
    const { app } = await setup();
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: PATH,
        payload: { mode: 'open', allowedHosts: [], blockedHosts: ['telemetry.example.com'] },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        mode: 'open',
        allowedHosts: [],
        blockedHosts: ['telemetry.example.com'],
      });
    } finally {
      await app.close();
    }
  });

  it.each([
    [
      'an empty allowlist in allowlist mode',
      { mode: 'allowlist', allowedHosts: [], blockedHosts: [] },
      'invalid_allowed_hosts',
    ],
    [
      'hosts present in open mode',
      { mode: 'open', allowedHosts: ['github.com'], blockedHosts: [] },
      'invalid_allowed_hosts',
    ],
    [
      'a bare * entry',
      { mode: 'allowlist', allowedHosts: ['*'], blockedHosts: [] },
      'invalid_allowed_hosts',
    ],
    [
      'an invalid hostname',
      { mode: 'allowlist', allowedHosts: ['not a host!'], blockedHosts: [] },
      'invalid_allowed_hosts',
    ],
    [
      'an IP literal in the blocklist',
      { mode: 'open', allowedHosts: [], blockedHosts: ['8.8.8.8'] },
      'invalid_blocked_hosts',
    ],
    ['an unknown mode', { mode: 'denyall', allowedHosts: [], blockedHosts: [] }, 'invalid_mode'],
    [
      'an unknown field',
      { mode: 'open', allowedHosts: [], blockedHosts: [], extra: 1 },
      'invalid_body',
    ],
    ['a non-object body', [], 'invalid_body'],
  ])('%s -> 400', async (_label, payload, code) => {
    const { app, store, push } = await setup();
    try {
      const res = await withSession(app, TEST_ADMIN)({ method: 'PUT', url: PATH, payload });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), code);
      // Nothing written and, #192, nothing pushed: validation runs FIRST.
      expect(store.current()).toBeUndefined();
      expect(push.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('authorization: non-admin 403, anonymous 401 on both methods', async () => {
    const { app } = await setup();
    try {
      for (const method of ['GET', 'PUT'] as const) {
        const user = await withSession(
          app,
          TEST_USER,
        )({
          method,
          url: PATH,
          payload:
            method === 'PUT' ? { mode: 'open', allowedHosts: [], blockedHosts: [] } : undefined,
        });
        expect(user.statusCode, `${method} non-admin`).toBe(403);
        expectErrorBody(user.json(), 'forbidden');
        const anon = await app.inject({
          method,
          url: PATH,
          payload:
            method === 'PUT' ? { mode: 'open', allowedHosts: [], blockedHosts: [] } : undefined,
        });
        expect(anon.statusCode, `${method} anonymous`).toBe(401);
        expectErrorBody(anon.json(), 'unauthenticated');
      }
    } finally {
      await app.close();
    }
  });

  it('foreign Origin on the PUT -> 403 origin_mismatch', async () => {
    const { app } = await setup();
    try {
      const { cookie } = sessionHeaders(app, TEST_ADMIN);
      const res = await app.inject({
        method: 'PUT',
        url: PATH,
        headers: { cookie, origin: 'https://evil.example' },
        payload: { mode: 'open', allowedHosts: [], blockedHosts: [] },
      });
      expect(res.statusCode).toBe(403);
      expectErrorBody(res.json(), 'origin_mismatch');
    } finally {
      await app.close();
    }
  });

  it('no provider wired: the write still lands and is readable (the TTL applies)', async () => {
    const { app, store } = await setup({ withProvider: false });
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: PATH,
        payload: { mode: 'allowlist', allowedHosts: ['github.com'], blockedHosts: [] },
      });
      expect(res.statusCode).toBe(200);
      expect(store.current()).toMatchObject({ allowedHosts: ['github.com'] });
    } finally {
      await app.close();
    }
  });

  // #192 — the save-time live push: the 200 carries the per-agent report,
  // the push runs AFTER the invalidation (it must compose the NEW row),
  // every authorization refusal answers before the push, and a push that
  // throws never costs the save.
  it('PUT answers the live-push report; one push per running agent and the stored row is unchanged', async () => {
    const { app, store, push } = await setup();
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: PATH,
        payload: {
          mode: 'allowlist',
          allowedHosts: ['github.com'],
          blockedHosts: ['evil.example.com'],
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        mode: 'allowlist',
        allowedHosts: ['github.com'],
        blockedHosts: ['evil.example.com'],
        updatedBy: 'admin-sub',
        source: 'database',
        push: FAKE_PUSH_REPORT,
      });
      expect(push.calls).toHaveLength(1);
      expect(store.current()).toMatchObject({
        mode: 'allowlist',
        allowedHosts: ['github.com'],
        blockedHosts: ['evil.example.com'],
        updatedBy: 'admin-sub',
      });
    } finally {
      await app.close();
    }
  });

  it('PUT orders the write, the invalidation and the push (the push must compose the new row)', async () => {
    const { app, events, push } = await setup();
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: PATH,
        payload: { mode: 'open', allowedHosts: [], blockedHosts: ['telemetry.example.com'] },
      });
      expect(res.statusCode).toBe(200);
      expect(events).toEqual(['upsert', 'invalidate', 'push']);
      expect(push.calls).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('authorization: every rejected PUT answers before the push; the admin save pushes once', async () => {
    const { app, push } = await setup();
    const payload = { mode: 'open', allowedHosts: [], blockedHosts: [] };
    try {
      for (const claims of [SHARED_USER, STRANGER, GROUP_MEMBER]) {
        const res = await withSession(app, claims)({ method: 'PUT', url: PATH, payload });
        expect(res.statusCode, claims.username).toBe(403);
        expectErrorBody(res.json(), 'forbidden');
        expect(push.calls, `${claims.username} must not push`).toEqual([]);
      }
      const anon = await app.inject({ method: 'PUT', url: PATH, payload });
      expect(anon.statusCode).toBe(401);
      expectErrorBody(anon.json(), 'unauthenticated');
      expect(push.calls).toEqual([]);

      const admin = await withSession(app, TEST_ADMIN)({ method: 'PUT', url: PATH, payload });
      expect(admin.statusCode).toBe(200);
      expect(push.calls).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('a listing failure answers 200 with an unavailable report and keeps the stored row', async () => {
    const push = createFakePolicyPush({
      listAllAgents: async () => {
        throw new Error('agent store down');
      },
    });
    const { app, store } = await setup({ push });
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: PATH,
        payload: { mode: 'allowlist', allowedHosts: ['github.com'], blockedHosts: [] },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        push: {
          status: 'unavailable',
          candidates: 0,
          applied: 0,
          notApplied: 0,
          truncated: false,
          agents: [],
        },
      });
      expect(store.current()).toMatchObject({
        mode: 'allowlist',
        allowedHosts: ['github.com'],
        updatedBy: 'admin-sub',
      });
    } finally {
      await app.close();
    }
  });

  it('a throw escaping the push module answers 200 with an unavailable report and keeps the stored row', async () => {
    // The handler's own try/catch is the net for a throw `runPolicyPush`
    // does not swallow (a sweep/per-candidate throw is caught inside the
    // module). The injected clock is read outside every module-level try,
    // so this reaches the handler branch.
    const push = createFakePolicyPush({
      now: () => {
        throw new Error('clock exploded');
      },
    });
    const { app, store } = await setup({ push });
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: PATH,
        payload: { mode: 'allowlist', allowedHosts: ['github.com'], blockedHosts: [] },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        push: {
          status: 'unavailable',
          candidates: 0,
          applied: 0,
          notApplied: 0,
          truncated: false,
          agents: [],
        },
      });
      expect(store.current()).toMatchObject({
        mode: 'allowlist',
        allowedHosts: ['github.com'],
        updatedBy: 'admin-sub',
      });
      expect(push.calls).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe('#113 exposed-service pair validation', () => {
  it.each([['My Service!'], ['UPPER'], ['-x'], ['a'.repeat(20)], ['a'.repeat(64)]])(
    'rejects the service name %s with 400 invalid_service_name',
    async (serviceName) => {
      const res = await withSession(
        ctx.app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: '/api/admin/harnesses/ccbox',
        payload: { exposedPort: 3000, serviceName },
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'invalid_service_name');
    },
  );

  // #322 — 19 is the gateway's own cap with sandbox service routing; the
  // console must accept exactly at the boundary.
  it('accepts a 19-character service name', async () => {
    const serviceName = 'a'.repeat(19);
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { exposedPort: 3000, serviceName },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ exposedPort: 3000, serviceName });
  });

  it('a port without a name is a 400 on create and on the merged-row PUT', async () => {
    const created = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/harnesses',
      payload: { ...VALID_CREATE, key: 'cxbox', exposedPort: 3000 },
    });
    // The boot seed owns ccbox..ompbox, so POST is a 409 for a seeded key;
    // delete first so the create branch is reachable.
    expect([400, 409]).toContain(created.statusCode);
    const deleted = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({ method: 'DELETE', url: '/api/admin/harnesses/cxbox' });
    expect(deleted.statusCode).toBe(204);
    const retried = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/harnesses',
      payload: { ...VALID_CREATE, key: 'cxbox', exposedPort: 3000 },
    });
    expect(retried.statusCode).toBe(400);
    expectErrorBody(retried.json(), 'invalid_service_name');

    const put = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { exposedPort: 8080 },
    });
    expect(put.statusCode).toBe(400);
    expectErrorBody(put.json(), 'invalid_service_name');
  });

  it('a name without a port is stored and unused', async () => {
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { serviceName: 'ok-name' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ exposedPort: null, serviceName: 'ok-name' });
  });

  it('the merged-row PUT refuses clearing the name of a row that keeps its port', async () => {
    const seeded = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { exposedPort: 3000, serviceName: 'web' },
    });
    expect(seeded.statusCode).toBe(200);
    const cleared = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { serviceName: null },
    });
    expect(cleared.statusCode).toBe(400);
    expectErrorBody(cleared.json(), 'invalid_service_name');
  });

  it('the merged-row PUT keeps an existing name when only the port is set', async () => {
    const named = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { serviceName: 'ok-name' },
    });
    expect(named.statusCode).toBe(200);
    const ported = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { exposedPort: 8080 },
    });
    expect(ported.statusCode).toBe(200);
    expect(ported.json()).toMatchObject({ exposedPort: 8080, serviceName: 'ok-name' });
  });
});

// #354 — the session declaration over the admin route: deduped interfaces,
// the bounded argv, the chat<->command cross-field rule (body-over-stored on
// PUT), and the values-free audit fields.
describe('#354 harness session declaration', () => {
  const SESSION_FIELDS = {
    interfaces: ['terminal', 'chat', 'chat'],
    sessionCommand: ['opencode', 'acp', '--model', 'x'],
    sessionResume: true,
  };

  it('POST accepts and dedupes the interfaces, the argv and sessionResume', async () => {
    await ctx.store.deleteHarness('qcbox');
    const res = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'POST',
      url: '/api/admin/harnesses',
      payload: { ...VALID_CREATE, key: 'qcbox', ...SESSION_FIELDS },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      interfaces: ['terminal', 'chat'],
      sessionCommand: ['opencode', 'acp', '--model', 'x'],
      sessionResume: true,
    });
  });

  it('POST chat + an absent/empty command -> 400 invalid_session_command', async () => {
    for (const payload of [
      { ...VALID_CREATE, interfaces: ['terminal', 'chat'] },
      { ...VALID_CREATE, interfaces: ['terminal', 'chat'], sessionCommand: [] },
    ]) {
      await ctx.store.deleteHarness('qcbox');
      const res = await withSession(
        ctx.app,
        TEST_ADMIN,
      )({ method: 'POST', url: '/api/admin/harnesses', payload: { ...payload, key: 'qcbox' } });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), 'invalid_session_command');
    }
  });

  it('POST rejects the bounds, the token grammar, bad interfaces and a non-boolean resume', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { sessionCommand: ['opencode', 'acp', 'a', 'b', 'c', 'd', 'e', 'f', 'g'] },
        'invalid_session_command',
      ],
      [{ sessionCommand: ['a;b'] }, 'invalid_session_command'],
      [{ sessionCommand: ['a'.repeat(65)] }, 'invalid_session_command'],
      [
        { sessionCommand: ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64), 'e'] },
        'invalid_session_command',
      ],
      [{ interfaces: ['chat', 'foo'] }, 'invalid_interfaces'],
      [{ sessionResume: 'yes' }, 'invalid_session_resume'],
    ];
    for (const [extra, code] of cases) {
      const res = await withSession(
        ctx.app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: '/api/admin/harnesses/qcbox',
        payload: extra,
      });
      expect(res.statusCode).toBe(400);
      expectErrorBody(res.json(), code);
    }
  });

  it('PUT chat over a stored empty command -> 400; clearing the command under stored chat -> 400; a terminal row may clear', async () => {
    // Start from a terminal row with an empty command (ccbox is chat-declared
    // by default, so reset it first): declaring chat alone fails.
    const reset = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { interfaces: ['terminal'], sessionCommand: [] },
    });
    expect(reset.statusCode).toBe(200);
    const chatOnly = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({ method: 'PUT', url: '/api/admin/harnesses/ccbox', payload: { interfaces: ['chat'] } });
    expect(chatOnly.statusCode).toBe(400);
    expectErrorBody(chatOnly.json(), 'invalid_session_command');

    // Stored chat + command, then a command-clearing PUT fails.
    const declared = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { interfaces: ['terminal', 'chat'], sessionCommand: ['opencode', 'acp'] },
    });
    expect(declared.statusCode).toBe(200);
    const cleared = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({ method: 'PUT', url: '/api/admin/harnesses/ccbox', payload: { sessionCommand: [] } });
    expect(cleared.statusCode).toBe(400);
    expectErrorBody(cleared.json(), 'invalid_session_command');

    // An explicit terminal-only interfaces + empty command in ONE body is
    // consistent and accepted.
    const off = await withSession(
      ctx.app,
      TEST_ADMIN,
    )({
      method: 'PUT',
      url: '/api/admin/harnesses/ccbox',
      payload: { interfaces: ['terminal'], sessionCommand: [] },
    });
    expect(off.statusCode).toBe(200);
    expect(off.json()).toMatchObject({ interfaces: ['terminal'], sessionCommand: [] });
  });

  it('the audit line names the three fields and carries no values', async () => {
    const { stream, lines } = captureStream();
    const app = (await setup({ logStream: stream })).app;
    try {
      const res = await withSession(
        app,
        TEST_ADMIN,
      )({
        method: 'PUT',
        url: '/api/admin/harnesses/qcbox',
        payload: SESSION_FIELDS,
      });
      expect(res.statusCode).toBe(200);
      const audit = lines().filter((line) => line.msg === 'audit');
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        audit: true,
        event: 'harness.update',
        harness: 'qcbox',
        fields: ['interfaces', 'sessionCommand', 'sessionResume'],
      });
      const text = JSON.stringify(audit[0]);
      expect(text).not.toContain('opencode');
      expect(text).not.toContain('--model');
    } finally {
      await app.close();
    }
  });
});
