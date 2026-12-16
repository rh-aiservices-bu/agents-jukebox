import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  AUTH_GROUP_REQUIRED_EVENT,
  AUTH_UNAUTHORIZED_EVENT,
  apiFetch,
  jsonRequest,
} from './api';

function json(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('apiFetch', () => {
  it('returns the response and dispatches no event on 200', async () => {
    const spy = vi.fn();
    window.addEventListener(AUTH_UNAUTHORIZED_EVENT, spy);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(200, { ok: true })),
    );
    const res = await apiFetch('/api/agents');
    expect(res.status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    window.removeEventListener(AUTH_UNAUTHORIZED_EVENT, spy);
  });

  it('dispatches auth:unauthorized once and throws ApiError on 401', async () => {
    const spy = vi.fn();
    window.addEventListener(AUTH_UNAUTHORIZED_EVENT, spy);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json(401, { error: { code: 'unauthenticated', message: 'sign in again' } }),
      ),
    );
    await expect(apiFetch('/api/agents')).rejects.toMatchObject({
      status: 401,
      code: 'unauthenticated',
    });
    expect(spy).toHaveBeenCalledTimes(1);
    window.removeEventListener(AUTH_UNAUTHORIZED_EVENT, spy);
  });

  it('dispatches auth:group-required for a 403 group_required and nothing else (#627)', async () => {
    const groupSpy = vi.fn();
    const unauthorizedSpy = vi.fn();
    window.addEventListener(AUTH_GROUP_REQUIRED_EVENT, groupSpy);
    window.addEventListener(AUTH_UNAUTHORIZED_EVENT, unauthorizedSpy);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(403, { error: { code: 'group_required', message: 'no group' } })),
    );
    await expect(apiFetch('/api/agents')).rejects.toMatchObject({
      status: 403,
      code: 'group_required',
    });
    expect(groupSpy).toHaveBeenCalledTimes(1);
    expect(unauthorizedSpy).not.toHaveBeenCalled();
    window.removeEventListener(AUTH_GROUP_REQUIRED_EVENT, groupSpy);
    window.removeEventListener(AUTH_UNAUTHORIZED_EVENT, unauthorizedSpy);
  });

  it('dispatches nothing for any other 403 (#627)', async () => {
    const groupSpy = vi.fn();
    window.addEventListener(AUTH_GROUP_REQUIRED_EVENT, groupSpy);
    for (const body of [
      { error: { code: 'forbidden', message: 'admin role required' } },
      { error: { code: 'admin_metadata_only', message: 'metadata only' } },
      undefined,
    ]) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => json(403, body)),
      );
      await expect(apiFetch('/api/agents')).rejects.toMatchObject({ status: 403 });
    }
    // The code on another status is no refusal either.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(409, { error: { code: 'group_required', message: 'x' } })),
    );
    await expect(apiFetch('/api/agents')).rejects.toMatchObject({ status: 409 });
    expect(groupSpy).not.toHaveBeenCalled();
    window.removeEventListener(AUTH_GROUP_REQUIRED_EVENT, groupSpy);
  });

  it('maps a structured 404 error body', async () => {
    const spy = vi.fn();
    window.addEventListener(AUTH_UNAUTHORIZED_EVENT, spy);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json(404, { error: { code: 'agent_not_found', message: 'agent not found' } }),
      ),
    );
    await expect(apiFetch('/api/agents/x')).rejects.toMatchObject({
      status: 404,
      code: 'agent_not_found',
      message: 'agent not found',
    });
    expect(spy).not.toHaveBeenCalled();
    window.removeEventListener(AUTH_UNAUTHORIZED_EVENT, spy);
  });

  it('falls back to http_<status> on a non-JSON body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        status: 500,
        ok: false,
        json: async () => {
          throw new Error('not json');
        },
      })),
    );
    await expect(apiFetch('/api/agents')).rejects.toMatchObject({
      status: 500,
      code: 'http_500',
      message: 'The server answered HTTP 500.',
    });
  });

  it('wraps a fetch rejection as a network ApiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('boom');
      }),
    );
    await expect(apiFetch('/api/agents')).rejects.toMatchObject({
      status: 0,
      code: 'network_error',
    });
  });

  it('sends credentials: same-origin', async () => {
    const mock = vi.fn(async () => json(200, {}));
    vi.stubGlobal('fetch', mock);
    await apiFetch('/api/agents');
    expect(mock).toHaveBeenCalledWith(
      '/api/agents',
      expect.objectContaining({
        credentials: 'same-origin',
      }),
    );
  });
});

describe('jsonRequest', () => {
  it('sets the Content-Type header and the stringified body', () => {
    const init = jsonRequest('POST', { a: 1 });
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(init.body).toBe(JSON.stringify({ a: 1 }));
  });
});

describe('ApiError', () => {
  it('sets name, status and code', () => {
    const err = new ApiError(403, 'agent_owner_required', 'nope');
    expect(err.name).toBe('ApiError');
    expect(err.status).toBe(403);
    expect(err.code).toBe('agent_owner_required');
    expect(err.message).toBe('nope');
  });

  it('carries the cap refusal’s wake wait only when the body supplies a positive one', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json(409, {
          error: { code: 'running_limit_reached', message: 'capped' },
          wakeTimeoutMs: 60_000,
        }),
      ),
    );
    await expect(apiFetch('/api/agents/a/sessions/s/messages')).rejects.toMatchObject({
      status: 409,
      code: 'running_limit_reached',
      wakeTimeoutMs: 60_000,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(409, { error: { code: 'running_limit_reached', message: 'capped' } })),
    );
    const err = await apiFetch('/api/agents/a/sessions/s/messages').catch(
      (caught: unknown) => caught,
    );
    expect(err).toBeInstanceOf(ApiError);
    if (!(err instanceof ApiError)) {
      throw new Error('expected an ApiError');
    }
    expect(err.wakeTimeoutMs).toBeUndefined();
  });
});
