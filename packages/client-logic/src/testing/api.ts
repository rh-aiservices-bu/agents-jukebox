import { vi } from 'vitest';

export type StubReply = { status: number; body?: unknown } | Error;

export function stubApi(handlers: Record<string, StubReply>) {
  const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = String(input);
    const reply = handlers[`${method} ${path}`];
    if (reply === undefined) {
      return {
        ok: false,
        status: 404,
        json: async () => ({ error: { code: 'route_not_found', message: 'not stubbed' } }),
      };
    }
    if (reply instanceof Error) {
      throw reply;
    }
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: async () => reply.body,
    };
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}
