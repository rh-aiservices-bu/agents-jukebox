// #637 — the per-agent path: the run-time projection poll, the repository-
// scoped mint, per-agent renewal with the ADR-020 discipline, and the
// grants edge cases (PAT rows skipped, unknown installations skipped, JSON
// grant removals deleting the slot). A fake grant source, a fake GitHub
// client, a fake gateway and an injected clock; no network, no DB, no cluster.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resetSecretsForTests } from '../credentials/scrub.js';
import type { ProviderInit, ProviderUpdate } from '../gateway/client.js';
import {
  type GitHubAppClient,
  GitHubAppError,
  type GitHubAppToken,
  type GitHubAppTokenRequest,
} from '../token-service/github-app.js';
import type { GithubGrantsProjection, GithubGrantsSource } from '../token-service/grants-source.js';
import {
  createPerAgentRenewer,
  type PerAgentRenewerDeps,
  perAgentProviderName,
} from '../token-service/per-agent.js';

const T = 1_700_000_000_000;
const HOUR = 3_600_000;
const PEM = 'pem-sentinel-content-2f7c';
const AGENT_A = 'a0000000-0000-4000-8000-0000000000aa';
const AGENT_B = 'b0000000-0000-4000-8000-0000000000bb';

beforeEach(() => {
  resetSecretsForTests();
});

function registry(): ReadonlyMap<
  string,
  { appId: string; keyName: string; credentialKeys: readonly string[] }
> {
  return new Map([['456', { appId: '123', keyName: 'pilot', credentialKeys: ['GIT_TOKEN'] }]]);
}

function keyMap(): ReadonlyMap<string, string> {
  return new Map([['pilot', PEM]]);
}

interface FakeSource extends GithubGrantsSource {
  projection: GithubGrantsProjection;
  fetches: number;
  set(next: GithubGrantsProjection): void;
}

function fakeSource(): FakeSource {
  const calls: number[] = [];
  let current: GithubGrantsProjection = { grants: [], pending: [] };
  const source: FakeSource = {
    get projection() {
      return current;
    },
    fetches: 0,
    set(next) {
      current = next;
    },
    async fetch() {
      source.fetches += 1;
      calls.push(source.fetches);
      return current;
    },
    async deliveryDone() {
      // no-op spy in this suite
    },
  };
  return source;
}

function fakeGithub(
  handler: (
    request: GitHubAppTokenRequest,
    index: number,
  ) => Partial<GitHubAppToken> | GitHubAppToken,
): {
  client: GitHubAppClient;
  calls: GitHubAppTokenRequest[];
} {
  const calls: GitHubAppTokenRequest[] = [];
  const client: GitHubAppClient = {
    async createInstallationToken(request) {
      calls.push(request);
      const minted = await handler(request, calls.length);
      return { token: `tok-${calls.length}`, expiresAt: T + HOUR, ...minted };
    },
  };
  return { client, calls };
}

interface FakeGateway {
  gateway: PerAgentRenewerDeps['gateway'];
  createCalls: ProviderInit[];
  updateCalls: ProviderUpdate[];
  deleteCalls: string[];
  state: { exists: boolean; type: string };
}

function fakeGateway(initial: { exists?: boolean; type?: string } = {}): FakeGateway {
  const state: FakeGateway['state'] = {
    exists: initial.exists ?? false,
    type: initial.type ?? 'github-https',
  };
  const createCalls: ProviderInit[] = [];
  const updateCalls: ProviderUpdate[] = [];
  const deleteCalls: string[] = [];
  const gateway: PerAgentRenewerDeps['gateway'] = {
    async getProvider(name) {
      if (!state.exists) {
        const { SdkError } = await import('@ai-openshell/sdk');
        throw new SdkError('not_found', 'provider not found');
      }
      return { name, type: state.type };
    },
    async createProvider(init) {
      createCalls.push(init);
      state.exists = true;
    },
    async updateProvider(update) {
      updateCalls.push(update);
      return { mutationId: 'mutation-1', targets: 1 };
    },
    async deleteProvider(name) {
      deleteCalls.push(name);
      state.exists = false;
    },
  };
  return { gateway, createCalls, updateCalls, deleteCalls, state };
}

function setup(options: {
  source?: FakeSource;
  github?: { client: GitHubAppClient; calls: GitHubAppTokenRequest[] };
  gateway?: FakeGateway;
  handler?: (
    request: GitHubAppTokenRequest,
    index: number,
  ) => Partial<GitHubAppToken> | GitHubAppToken;
}): {
  deps: PerAgentRenewerDeps;
  source: FakeSource;
  github: { client: GitHubAppClient; calls: GitHubAppTokenRequest[] };
  gateway: FakeGateway;
} {
  const source = options.source ?? fakeSource();
  const github = options.github ?? fakeGithub(options.handler ?? ((_req, _index) => ({})));
  const gateway = options.gateway ?? fakeGateway();
  const deps: PerAgentRenewerDeps = {
    registry: registry(),
    privateKeys: keyMap(),
    profile: 'github-https',
    dualHostProfile: '',
    source,
    github: github.client,
    gateway: gateway.gateway,
    log: { info: () => {}, warn: () => {} },
    renewBeforeMs: 1_200_000,
    pollMs: 60_000,
    now: () => T,
  };
  return { deps, source, github, gateway };
}

function grants(
  ...rows: Array<{
    agentId: string;
    installationId?: string;
    repositoryId: string;
    repositoryFullName: string;
    authMode?: 'app' | 'pat';
    desiredState?: 'running' | 'stopped';
  }>
): GithubGrantsProjection['grants'] {
  return rows.map((row) => ({
    agentId: row.agentId,
    installationId: row.installationId ?? '456',
    repositoryId: row.repositoryId,
    repositoryFullName: row.repositoryFullName,
    authMode: row.authMode ?? 'app',
    desiredState: row.desiredState ?? 'running',
  }));
}

describe('createPerAgentRenewer', () => {
  it('mints one token per agent scoped to its granted repository ids', async () => {
    const { deps, github, gateway } = setup({});
    const projection: GithubGrantsProjection = {
      grants: grants(
        { agentId: AGENT_A, repositoryId: '42', repositoryFullName: 'acme/infra' },
        { agentId: AGENT_A, repositoryId: '43', repositoryFullName: 'acme/docs' },
        { agentId: AGENT_B, repositoryId: '77', repositoryFullName: 'acme/other' },
      ),
      pending: [],
    };
    (deps.source as FakeSource).set(projection);
    const renewer = createPerAgentRenewer(deps);

    await renewer.tick();

    expect(github.calls).toHaveLength(2);
    expect(github.calls[0]).toMatchObject({
      appId: '123',
      installationId: '456',
      repositoryIds: [42, 43],
    });
    expect(github.calls[1]).toMatchObject({
      appId: '123',
      installationId: '456',
      repositoryIds: [77],
    });
    expect(gateway.createCalls.map((c) => c.name)).toEqual([
      perAgentProviderName(AGENT_A),
      perAgentProviderName(AGENT_B),
    ]);
  });

  it('does not mint for a stopped agent and keeps the provider slot', async () => {
    const { deps, github, gateway, source } = setup({});
    source.set({
      grants: grants({
        agentId: AGENT_A,
        repositoryId: '42',
        repositoryFullName: 'acme/infra',
        desiredState: 'stopped',
      }),
      pending: [],
    });
    const renewer = createPerAgentRenewer(deps);

    const report = await renewer.tick();

    expect(report.slots).toBe(0);
    expect(report.deleted).toBe(0);
    expect(github.calls).toHaveLength(0);
    expect(gateway.deleteCalls).toEqual([]);
  });

  it('skips PAT-mode grants — the relay owns that slot', async () => {
    const { deps, github } = setup({});
    (deps.source as FakeSource).set({
      grants: grants({
        agentId: AGENT_A,
        repositoryId: '42',
        repositoryFullName: 'acme/infra',
        authMode: 'pat',
      }),
      pending: [],
    });
    const renewer = createPerAgentRenewer(deps);

    const report = await renewer.tick();

    expect(report.slots).toBe(0);
    expect(github.calls).toHaveLength(0);
  });

  it('skips an installation with no registered App key', async () => {
    const { deps, github } = setup({});
    (deps.source as FakeSource).set({
      grants: grants({
        agentId: AGENT_A,
        installationId: '999',
        repositoryId: '42',
        repositoryFullName: 'acme/infra',
      }),
      pending: [],
    });
    const renewer = createPerAgentRenewer(deps);

    const report = await renewer.tick();

    expect(report.slots).toBe(0);
    expect(github.calls).toHaveLength(0);
  });

  it('a grant outside the installation is refused by GitHub with a mint error (never delivered)', async () => {
    const { deps, gateway } = setup({
      handler: () => {
        throw new GitHubAppError('github_status', 422);
      },
    });
    (deps.source as FakeSource).set({
      grants: grants({ agentId: AGENT_A, repositoryId: '42', repositoryFullName: 'acme/infra' }),
      pending: [],
    });
    const renewer = createPerAgentRenewer(deps);

    const report = await renewer.tick();

    expect(report.delivered).toBe(0);
    expect(report.failed).toBe(1);
    expect(gateway.createCalls).toHaveLength(0);
  });

  it('removing the last grant for a (agent, installation) deletes the slot and stops renewals', async () => {
    const { deps, gateway, source } = setup({});
    source.set({
      grants: grants({ agentId: AGENT_A, repositoryId: '42', repositoryFullName: 'acme/infra' }),
      pending: [],
    });
    const renewer = createPerAgentRenewer(deps);

    await renewer.tick();
    expect(gateway.createCalls).toHaveLength(1);

    // The owner removes the only grant: the projection carries none for the pair.
    source.set({ grants: [], pending: [] });
    const report = await renewer.tick();

    expect(report.deleted).toBe(1);
    expect(gateway.deleteCalls).toEqual([perAgentProviderName(AGENT_A)]);
  });

  it('delivery-done posts the delivered repository full names to the console resolve endpoint', async () => {
    const { deps } = setup({});
    const deliveryDone = vi.fn(async () => undefined);
    (deps.source as FakeSource).set({
      grants: grants(
        { agentId: AGENT_A, repositoryId: '42', repositoryFullName: 'acme/docs' },
        { agentId: AGENT_A, repositoryId: '43', repositoryFullName: 'acme/infra' },
      ),
      pending: [],
    });
    const renewer = createPerAgentRenewer({ ...deps, deliveryDone });

    await renewer.tick();

    expect(deliveryDone).toHaveBeenCalledTimes(1);
    expect(deliveryDone).toHaveBeenCalledWith(AGENT_A, ['acme/docs', 'acme/infra']);
  });
});
