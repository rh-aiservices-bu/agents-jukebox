import { describe, expect, it } from 'vitest';

import { createApp } from '../app.js';

describe('GET /api/health', () => {
  it('returns 200 and { status: "ok" }', async () => {
    const app = await createApp();
    const res = await app.inject({ method: 'GET', url: '/api/health' });

    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('GET /health is no longer a route', async () => {
    const app = await createApp();
    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(404);
    expect((await res.json()).error.code).toBe('route_not_found');
  });

  it('returns the unified JSON 404 for unknown routes', async () => {
    const app = await createApp();
    const res = await app.inject({ method: 'GET', url: '/unknown' });

    expect(res.statusCode).toBe(404);
    expect(await res.json()).toEqual({
      error: { code: 'route_not_found', message: 'route GET /unknown not found' },
    });
  });
});
