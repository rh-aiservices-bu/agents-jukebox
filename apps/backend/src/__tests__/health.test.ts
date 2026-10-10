import { describe, expect, it } from 'vitest';

import { createApp } from '../app.js';

describe('GET /health', () => {
  it('returns 200 and { status: "ok" }', async () => {
    const app = createApp();
    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('returns 404 for unknown routes', async () => {
    const app = createApp();
    const res = await app.inject({ method: 'GET', url: '/unknown' });

    expect(res.statusCode).toBe(404);
  });
});
