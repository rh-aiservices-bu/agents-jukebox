import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_BUSY_MESSAGE,
  AGENT_GONE_MESSAGE,
  createAgent,
  deleteAgent,
  getAgentTermTicket,
  mapAgentFormError,
  mapLifecycleError,
  NAME_TAKEN_MESSAGE,
  OWNER_REQUIRED_MESSAGE,
  recreateAgent,
  replaceShares,
  startAgent,
  stopAgent,
  UNEXPECTED_ERROR_MESSAGE,
} from './agentApi';
import { ApiError } from './api';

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

describe('agentApi', () => {
  it('deleteAgent(id, true) sends ?deleteData=true with no body and no Content-Type', async () => {
    const mock = vi.fn(async (_url: string, _init?: RequestInit) => json(204, undefined));
    vi.stubGlobal('fetch', mock);
    await deleteAgent('agent-1', true);
    const [url, init] = mock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/agents/agent-1?deleteData=true');
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string> | undefined)?.['Content-Type']).toBeUndefined();
  });

  it('deleteAgent(id, false) sends ?deleteData=false', async () => {
    const mock = vi.fn(async (_url: string, _init?: RequestInit) => json(204, undefined));
    vi.stubGlobal('fetch', mock);
    await deleteAgent('agent-1', false);
    const [url] = mock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/agents/agent-1?deleteData=false');
  });

  it('replaceShares PUTs the shares and returns .shares', async () => {
    const shares = [{ principalType: 'user', principal: 'u1', grantedBy: 'u0', createdAt: 'now' }];
    const mock = vi.fn(async (_url: string, _init?: RequestInit) => json(200, { shares }));
    vi.stubGlobal('fetch', mock);
    const result = await replaceShares('agent-1', [{ principalType: 'user', principal: 'u1' }]);
    const [url, init] = mock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/agents/agent-1/shares');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toEqual({
      shares: [{ principalType: 'user', principal: 'u1' }],
    });
    expect(result).toEqual(shares);
  });

  it('createAgent POSTs and returns the 201 body', async () => {
    const agent = { id: 'a1', name: 'demo' };
    const mock = vi.fn(async (_url: string, _init?: RequestInit) => json(201, agent));
    vi.stubGlobal('fetch', mock);
    const result = await createAgent({ name: 'demo', harness: 'ompbox' });
    const [url, init] = mock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/agents');
    expect(init.method).toBe('POST');
    expect(result).toEqual(agent);
  });

  // #80 — start/stop/recreate share the same shape: POST, empty JSON body,
  // the projected `AgentDetail` on success.
  it.each([
    ['startAgent', startAgent, 'start'],
    ['stopAgent', stopAgent, 'stop'],
    ['recreateAgent', recreateAgent, 'recreate'],
  ] as const)('%s POSTs /api/agents/<id>/%s with an empty body', async (_label, fn, segment) => {
    const detail = { id: 'a1', status: 'starting' };
    const mock = vi.fn(async (_url: string, _init?: RequestInit) => json(202, detail));
    vi.stubGlobal('fetch', mock);
    const result = await fn('agent-1');
    const [url, init] = mock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/agents/agent-1/${segment}`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({});
    expect(result).toEqual(detail);
  });

  // #81 — unlike the legacy name-based ticket, the per-agent ticket goes
  // through `apiJson` like every other agent route.
  it('getAgentTermTicket POSTs /api/agents/<id>/term/ticket with an empty body', async () => {
    const ticket = { ticket: 'tk-1', expiresAt: Date.now() + 30_000 };
    const mock = vi.fn(async (_url: string, _init?: RequestInit) => json(200, ticket));
    vi.stubGlobal('fetch', mock);
    const result = await getAgentTermTicket('agent-1');
    const [url, init] = mock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/agents/agent-1/term/ticket');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({});
    expect(result).toEqual(ticket);
  });
});

describe('mapLifecycleError', () => {
  it('maps a 404 to AGENT_GONE_MESSAGE', () => {
    expect(mapLifecycleError(new ApiError(404, 'agent_not_found', 'gone'))).toBe(
      AGENT_GONE_MESSAGE,
    );
  });
  it('maps a 409 agent_busy to AGENT_BUSY_MESSAGE', () => {
    expect(mapLifecycleError(new ApiError(409, 'agent_busy', 'busy'))).toBe(AGENT_BUSY_MESSAGE);
  });
  it('maps any other ApiError to the generic message', () => {
    expect(mapLifecycleError(new ApiError(500, 'internal', 'boom'))).toBe(UNEXPECTED_ERROR_MESSAGE);
  });
  it('maps a non-ApiError to the generic message', () => {
    expect(mapLifecycleError(new Error('boom'))).toBe(UNEXPECTED_ERROR_MESSAGE);
  });
});

describe('mapAgentFormError', () => {
  it('maps agent_name_taken to the name field', () => {
    expect(mapAgentFormError(new ApiError(409, 'agent_name_taken', 'taken'))).toEqual({
      name: NAME_TAKEN_MESSAGE,
    });
  });
  it('maps invalid_name to the name field with the server message', () => {
    expect(mapAgentFormError(new ApiError(400, 'invalid_name', 'bad name'))).toEqual({
      name: 'bad name',
    });
  });
  it('maps invalid_description to the description field', () => {
    expect(mapAgentFormError(new ApiError(400, 'invalid_description', 'too long'))).toEqual({
      description: 'too long',
    });
  });
  it('maps invalid_harness to the harness field', () => {
    expect(mapAgentFormError(new ApiError(400, 'invalid_harness', 'bad harness'))).toEqual({
      harness: 'bad harness',
    });
  });
  it('maps agent_owner_required to a form alert', () => {
    expect(mapAgentFormError(new ApiError(403, 'agent_owner_required', 'nope'))).toEqual({
      form: OWNER_REQUIRED_MESSAGE,
    });
  });
  it('maps agent_not_found to a form alert', () => {
    expect(mapAgentFormError(new ApiError(404, 'agent_not_found', 'gone'))).toEqual({
      form: AGENT_GONE_MESSAGE,
    });
  });
  it('maps any other ApiError to a form alert with the server message', () => {
    expect(mapAgentFormError(new ApiError(500, 'internal', 'server exploded'))).toEqual({
      form: 'server exploded',
    });
  });
  it('maps a non-ApiError to the generic text', () => {
    expect(mapAgentFormError(new Error('boom'))).toEqual({ form: 'Unexpected error. Try again.' });
  });
});
