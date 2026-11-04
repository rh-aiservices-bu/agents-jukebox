// #90 — admin harness-catalog route tests over the in-memory harness store
// and the real auth plugins (no database, no gateway). The authorization
// matrix follows `agent-routes.test.ts` / `auth-gate.test.ts`: an admin
// session succeeds, an authenticated non-admin gets 403 (`requireAdmin`), an
// anonymous caller gets the global gate's 401. Every refusal pins the
// unified `{ error: { code, message } }` shape.
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { DEFAULT_HARNESS_CATALOG } from '../config.js';
import {
  sessionHeaders,
  TEST_ADMIN,
  TEST_USER,
  testAuthDeps,
  withSession,
} from './helpers/auth.js';
import { createMemoryHarnessStore } from './helpers/harnesses.js';

/** Pins the unified error shape and the expected code in one call. */
function expectErrorBody(body: unknown, code: string): void {
  expect(body).toEqual({ error: { code, message: expect.any(String) } });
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
  app: FastifyInstance;
}

async function setup(): Promise<Ctx> {
  const store = createMemoryHarnessStore();
  const app = await createApp({
    auth: await testAuthDeps(),
    admin: { harnessStore: store },
  });
  return { store, app };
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
    expect(keys).toEqual(['ccbox', 'cxbox', 'ocbox', 'ompbox']);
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
    expect(keys).toEqual(['ccbox', 'cxbox', 'ocbox', 'ompbox', 'qcbox']);
  });
});

describe('POST /api/admin/harnesses', () => {
  it('unknown key -> 400 invalid_harness (the key set is the fixed five)', async () => {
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
      payload: { ...VALID_CREATE, image: 'quay.io/guimou/ccbox:latest' },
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
    expect(body.tag).toBe('2.1.303-1');
    expect(body.digest).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('PUT /api/admin/harnesses/:key', () => {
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
    const newImage = `quay.io/guimou/qcbox:9.9.9@sha256:${'b'.repeat(64)}`;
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
