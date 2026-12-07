import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_BUSY_MESSAGE,
  AGENT_GONE_MESSAGE,
  APPROVED_RULE_FORBIDDEN_MESSAGE,
  APPROVED_RULE_ORIGIN_MISMATCH_MESSAGE,
  CREDENTIAL_NAME_TAKEN_MESSAGE,
  createAgent,
  deleteAgent,
  getAgentTermTicket,
  listAgents,
  mapAgentFormError,
  mapApprovedRuleError,
  mapConfigError,
  mapCredentialError,
  mapLifecycleError,
  NAME_TAKEN_MESSAGE,
  OWNER_REQUIRED_MESSAGE,
  recreateAgent,
  replaceShares,
  SESSION_CHANNEL_UNAVAILABLE_MESSAGE,
  startAgent,
  stopAgent,
  UNEXPECTED_ERROR_MESSAGE,
} from './agentApi';
import { ApiError } from './api';

const L4_ONLY_COPY =
  'the gateway refuses credentialed rules for hosts it has not been configured to inspect; an administrator must enable L7 inspection or set allow_uninspected_credentials for the host';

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

  // #183 — listAgents returns the { agents, total, truncated } envelope.
  it('listAgents GETs /api/agents and returns the envelope', async () => {
    const envelope = { agents: [{ id: 'a1', name: 'demo' }], total: 5, truncated: true };
    const mock = vi.fn(async (_url: string, _init?: RequestInit) => json(200, envelope));
    vi.stubGlobal('fetch', mock);
    const result = await listAgents();
    const [url] = mock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/agents');
    expect(result).toEqual(envelope);
  });

  // #80 — start/stop/recreate share the same shape: POST, empty JSON body,
  // the projected `AgentDetail` on success.
  it.each([
    ['startAgent', startAgent, 'start'],
    ['stopAgent', stopAgent, 'stop'],
    ['recreateAgent', recreateAgent, 'recreate'],
  ] as const)('%s POSTs /api/agents/<id>/%s with an empty body', async (_label, fn, segment) => {
    const detail = { id: 'a1', status: 'starting' };
    const mock = vi.fn(async (_url: string, _init?: RequestInit) => json(200, detail));
    vi.stubGlobal('fetch', mock);
    const result = await fn('agent-1');
    const [url, init] = mock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`/api/agents/agent-1/${segment}`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({});
    expect(result).toEqual(detail);
  });

  // #81 — the per-agent ticket goes through `apiJson` like every other
  // agent route.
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
  it('a 502 credential_rule_l4_only returns the backend copy', () => {
    expect(mapLifecycleError(new ApiError(502, 'credential_rule_l4_only', L4_ONLY_COPY))).toBe(
      L4_ONLY_COPY,
    );
  });
  it('a 502 credential_env_var_conflict returns the backend copy', () => {
    const copy =
      'a credential uses an environment variable that the platform provider also provides; delete and recreate the credential with a different variable name';
    expect(mapLifecycleError(new ApiError(502, 'credential_env_var_conflict', copy))).toBe(copy);
  });
  it('a 502 agent_runtime_failed still returns the generic message', () => {
    expect(mapLifecycleError(new ApiError(502, 'agent_runtime_failed', 'refused'))).toBe(
      UNEXPECTED_ERROR_MESSAGE,
    );
  });
  it('a 502 session_channel_unavailable returns the actionable supervision copy', () => {
    expect(mapLifecycleError(new ApiError(502, 'session_channel_unavailable', 'server copy'))).toBe(
      SESSION_CHANNEL_UNAVAILABLE_MESSAGE,
    );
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

describe('#89 error mapping', () => {
  it('mapConfigError routes host errors to the host field', () => {
    expect(mapConfigError(new ApiError(400, 'invalid_host', 'exact hostnames only'))).toEqual({
      host: 'exact hostnames only',
    });
  });

  it.each(['invalid_env_name', 'reserved_env_name', 'invalid_env_value', 'secret_value_rejected'])(
    'mapConfigError routes %s to the env field',
    (code) => {
      expect(mapConfigError(new ApiError(400, code, 'key names only'))).toEqual({
        env: 'key names only',
      });
    },
  );

  it('mapConfigError keeps invalid_body, ownership and 404 on the form slot', () => {
    expect(mapConfigError(new ApiError(400, 'invalid_body', 'bad body'))).toEqual({
      form: 'bad body',
    });
    expect(mapConfigError(new ApiError(403, 'agent_owner_required', 'no'))).toEqual({
      form: OWNER_REQUIRED_MESSAGE,
    });
    expect(mapConfigError(new ApiError(404, 'agent_not_found', 'gone'))).toEqual({
      form: AGENT_GONE_MESSAGE,
    });
  });

  it('mapConfigError falls back to the server message and then to the generic text', () => {
    expect(mapConfigError(new ApiError(502, 'agent_runtime_failed', 'runtime failed'))).toEqual({
      form: 'runtime failed',
    });
    expect(mapConfigError(new Error('boom'))).toEqual({ form: 'Unexpected error. Try again.' });
  });

  it('mapCredentialError buckets each credential code', () => {
    expect(mapCredentialError(new ApiError(400, 'invalid_credential_name', 'm'))).toEqual({
      name: 'm',
    });
    expect(mapCredentialError(new ApiError(409, 'credential_name_taken', 'x'))).toEqual({
      name: CREDENTIAL_NAME_TAKEN_MESSAGE,
    });
    expect(
      mapCredentialError(new ApiError(400, 'reserved_env_var', 'envVar is reserved: HOME')),
    ).toEqual({ envVar: 'envVar is reserved: HOME' });
    expect(mapCredentialError(new ApiError(400, 'invalid_hosts', 'hosts'))).toEqual({
      hosts: 'hosts',
    });
    expect(mapCredentialError(new ApiError(400, 'invalid_value', 'bounds only'))).toEqual({
      value: 'bounds only',
    });
    expect(mapCredentialError(new ApiError(502, 'credential_provider_failed', 'provider'))).toEqual(
      { form: 'provider' },
    );
    expect(
      mapCredentialError(
        new ApiError(
          400,
          'credential_env_var_conflict',
          'ENV_KEY is already provided by the platform provider p',
        ),
      ),
    ).toEqual({ envVar: 'ENV_KEY is already provided by the platform provider p' });
    expect(
      mapCredentialError(new ApiError(502, 'credential_env_check_unavailable', 'retry')),
    ).toEqual({ form: 'retry' });
    expect(mapCredentialError(new ApiError(404, 'credential_not_found', 'gone'))).toEqual({
      form: 'This credential no longer exists.',
    });
  });

  it('mapCredentialError never echoes anything but the server message', () => {
    const sentinel = 'sentinel-value';
    expect(
      JSON.stringify(mapCredentialError(new ApiError(400, 'invalid_value', 'bounds only'))),
    ).not.toContain(sentinel);
  });
});

describe('mapApprovedRuleError (#193)', () => {
  it('keys the 403 copy on the code: origin_mismatch is the browser failure', () => {
    expect(mapApprovedRuleError(new ApiError(403, 'origin_mismatch', 'origin check failed'))).toBe(
      APPROVED_RULE_ORIGIN_MISMATCH_MESSAGE,
    );
  });

  it('keeps the owner-or-admin copy for agent_owner_required and an unkeyed 403', () => {
    expect(mapApprovedRuleError(new ApiError(403, 'agent_owner_required', 'no'))).toBe(
      APPROVED_RULE_FORBIDDEN_MESSAGE,
    );
    expect(mapApprovedRuleError(new ApiError(403, 'http_403', 'forbidden'))).toBe(
      APPROVED_RULE_FORBIDDEN_MESSAGE,
    );
  });
});
