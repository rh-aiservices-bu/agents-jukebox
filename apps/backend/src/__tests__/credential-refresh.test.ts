// #191 — unit tests for `credentials/refresh.ts`: the one I/O path behind the
// admin catalog-PUT hook and `ops/cli.js credential-profiles`. Drives literal
// JOIN rows and the shared fake credential gateway (no DB, no gateway).
import type { HarnessProfileTemplate } from '@agents-jukebox/shared';
import { SdkError } from '@ai-openshell/sdk';
import { describe, expect, it } from 'vitest';
import { regenerateCredentialProfile } from '../credentials/profiles.js';
import type { CredentialRefreshLog } from '../credentials/refresh.js';
import {
  type RefreshCredentialProfilesDeps,
  refreshCredentialProfiles,
} from '../credentials/refresh.js';
import type { AgentCredentialRefreshRow } from '../db/index.js';
import type { ProfileDiagnostic, ProfileLive } from '../gateway/client.js';
import { createFakeCredentialGateway, type FakeCredentialGateway } from './helpers/credentials.js';

const AGENT_A = '00000000-0000-4000-8000-00000000000a';
const AGENT_B = '00000000-0000-4000-8000-00000000000b';
const CRED_A = '01234567-89ab-cdef-8000-000000000001';
const CRED_B = '01234567-89ab-cdef-8000-000000000002';

function row(overrides: Partial<AgentCredentialRefreshRow> = {}): AgentCredentialRefreshRow {
  const id = overrides.id ?? CRED_A;
  return {
    id,
    agentId: AGENT_A,
    name: 'my-key',
    providerName: `aj-${id}`,
    hosts: ['maas.example.com'],
    envVar: 'OPENAI_API_KEY',
    harness: 'ccbox',
    ...overrides,
  };
}

/** The live profile the refresh is expected to consider in sync. */
function desiredLive(source: AgentCredentialRefreshRow, resourceVersion: bigint): ProfileLive {
  return {
    ...regenerateCredentialProfile({
      harness: source.harness,
      providerName: source.providerName,
      credentialName: source.name,
      envVar: source.envVar,
      hosts: source.hosts,
      profileTemplate: null,
    }).profile,
    resourceVersion,
  };
}

interface RecordedWarn {
  obj: { harness: string; profileId: string; code?: string | null };
  msg: string;
}

function makeDeps(
  gateway: FakeCredentialGateway,
  rows: readonly AgentCredentialRefreshRow[],
  overrides: Partial<RefreshCredentialProfilesDeps> = {},
): {
  deps: RefreshCredentialProfilesDeps;
  bumps: string[];
  warns: RecordedWarn[];
} {
  const bumps: string[] = [];
  const warns: RecordedWarn[] = [];
  const log: CredentialRefreshLog = {
    warn: (obj, msg) => {
      warns.push({ obj, msg });
    },
  };
  return {
    bumps,
    warns,
    deps: {
      gateway,
      rows,
      templateFor: () => null,
      bumpConfigVersion: async (agentId) => {
        bumps.push(agentId);
      },
      log,
      ...overrides,
    },
  };
}

function errorDiagnostic(profileId: string): ProfileDiagnostic {
  return {
    source: 'console',
    profileId,
    field: 'profile',
    message: 'rejected',
    severity: 'error',
  };
}

describe('refreshCredentialProfiles', () => {
  it('updates each drifted credential with its own live resourceVersion', async () => {
    const gateway = createFakeCredentialGateway();
    const rowA = row();
    const rowB = row({ id: CRED_B, name: 'second-key', envVar: 'CODEX_API_KEY' });
    gateway.liveProfiles.push(
      { ...desiredLive(rowA, 5n), displayName: 'stale' },
      { ...desiredLive(rowB, 9n), description: 'stale' },
    );
    const { deps, bumps, warns } = makeDeps(gateway, [rowA, rowB]);

    const report = await refreshCredentialProfiles(deps);

    expect(gateway.updates).toEqual([
      { id: rowA.providerName, profile: expect.any(Object), resourceVersion: 5n },
      { id: rowB.providerName, profile: expect.any(Object), resourceVersion: 9n },
    ]);
    expect(gateway.updates[0]?.profile.id).toBe(rowA.providerName);
    expect(gateway.imports).toHaveLength(0);
    expect(report).toEqual({
      updated: [rowA.providerName, rowB.providerName],
      imported: [],
      unchanged: [],
      failed: [],
    });
    // One bump per distinct agent, not per credential.
    expect(bumps).toEqual([AGENT_A]);
    expect(warns).toHaveLength(0);
  });

  // #302 — a proxy-enabled deployment's ccbox credential is drifted from
  // the pre-#302 /v1/** composition and converges to /maas/v1/**.
  it('composes the deployment endpoint path when provided', async () => {
    const gateway = createFakeCredentialGateway();
    const proxied = row();
    gateway.liveProfiles.push({ ...desiredLive(proxied, 2n), displayName: 'pre-302' });
    const { deps } = makeDeps(gateway, [proxied], {
      endpointPathFor: (harness) => (harness === 'ccbox' ? '/maas/v1/**' : '/v1/**'),
    });

    const report = await refreshCredentialProfiles(deps);

    expect(report.updated).toEqual([proxied.providerName]);
    expect(gateway.updates[0]?.profile.endpoints.map((endpoint) => endpoint.path)).toEqual([
      '/maas/v1/**',
    ]);
  });

  it('leaves a content-equal profile untouched and never writes a non-aj profile', async () => {
    const gateway = createFakeCredentialGateway();
    const inSync = row();
    gateway.liveProfiles.push(
      desiredLive(inSync, 7n),
      { ...desiredLive(inSync, 3n), id: 'm8-ccbox-claude-maas' },
      { ...desiredLive(inSync, 4n), id: 'github-https' },
    );
    const { deps, bumps } = makeDeps(gateway, [inSync]);

    const report = await refreshCredentialProfiles(deps);

    expect(gateway.updates).toHaveLength(0);
    expect(gateway.imports).toHaveLength(0);
    expect(report).toEqual({
      updated: [],
      imported: [],
      unchanged: [inSync.providerName],
      failed: [],
    });
    expect(bumps).toHaveLength(0);
    for (const call of gateway.calls) {
      if (call.op === 'updatePlatformProfile' || call.op === 'importPlatformProfiles') {
        throw new Error(`unexpected write call: ${call.op}`);
      }
    }
  });

  it('imports a missing live profile with the create path literal', async () => {
    const gateway = createFakeCredentialGateway();
    const missing = row();
    gateway.liveProfiles.push({
      ...desiredLive(missing, 3n),
      id: 'm8-ccbox-claude-maas',
    });
    const { deps, bumps } = makeDeps(gateway, [missing]);

    const report = await refreshCredentialProfiles(deps);

    expect(gateway.imports).toHaveLength(1);
    expect(gateway.imports[0]).toEqual([
      { profile: expect.objectContaining({ id: missing.providerName }), source: 'console' },
    ]);
    expect(gateway.updates).toHaveLength(0);
    expect(report.imported).toEqual([missing.providerName]);
    expect(report.failed).toEqual([]);
    expect(bumps).toEqual([AGENT_A]);
  });

  it('isolates an error-diagnostic update: failed, no bump, ids-only warn, other rows processed', async () => {
    const gateway = createFakeCredentialGateway();
    const good = row();
    const bad = row({ id: CRED_B, agentId: AGENT_B, name: 'bad-key' });
    gateway.liveProfiles.push(
      { ...desiredLive(good, 5n), displayName: 'stale' },
      { ...desiredLive(bad, 9n), displayName: 'stale' },
    );
    const originalUpdate = gateway.updatePlatformProfile.bind(gateway);
    gateway.updatePlatformProfile = async (id, profile, resourceVersion) =>
      id === bad.providerName
        ? { diagnostics: [errorDiagnostic(id)], updated: false }
        : originalUpdate(id, profile, resourceVersion);
    const { deps, bumps, warns } = makeDeps(gateway, [good, bad]);

    const report = await refreshCredentialProfiles(deps);

    expect(report.updated).toEqual([good.providerName]);
    expect(report.failed).toEqual([bad.providerName]);
    expect(bumps).toEqual([AGENT_A]);
    expect(warns).toHaveLength(1);
    expect(warns[0]?.obj).toEqual({ harness: 'ccbox', profileId: bad.providerName });
  });

  it('fails a row the gateway answered updated:false with a warning diagnostic (no bump)', async () => {
    // A stale-RV style refusal: no throw, no error-severity diagnostic — the
    // boolean alone says the old profile still stands, so it must not bump.
    const gateway = createFakeCredentialGateway({
      platformProfileNotApplied: { op: 'update', warningDiagnostic: true },
    });
    const drifted = row();
    gateway.liveProfiles.push({ ...desiredLive(drifted, 5n), displayName: 'stale' });
    const { deps, bumps, warns } = makeDeps(gateway, [drifted]);

    const report = await refreshCredentialProfiles(deps);

    expect(report.updated).toEqual([]);
    expect(report.failed).toEqual([drifted.providerName]);
    expect(bumps).toHaveLength(0); // no recreate prompt: the marker stays true
    expect(warns).toHaveLength(1);
    expect(warns[0]?.obj).toEqual({
      harness: 'ccbox',
      profileId: drifted.providerName,
      code: 'not_updated',
    });
  });

  it('fails a row the gateway answered updated:false with no diagnostics (no bump)', async () => {
    const gateway = createFakeCredentialGateway({
      platformProfileNotApplied: { op: 'update' },
    });
    const drifted = row();
    gateway.liveProfiles.push({ ...desiredLive(drifted, 5n), displayName: 'stale' });
    const { deps, bumps, warns } = makeDeps(gateway, [drifted]);

    const report = await refreshCredentialProfiles(deps);

    expect(report.updated).toEqual([]);
    expect(report.failed).toEqual([drifted.providerName]);
    expect(bumps).toHaveLength(0);
    expect(warns).toHaveLength(1);
    expect(warns[0]?.obj).toEqual({
      harness: 'ccbox',
      profileId: drifted.providerName,
      code: 'not_updated',
    });
  });

  it('fails a row the gateway answered imported:false (no bump)', async () => {
    const gateway = createFakeCredentialGateway({
      platformProfileNotApplied: { op: 'import', warningDiagnostic: true },
    });
    const missing = row(); // no live profile with this id: an import is due
    const { deps, bumps, warns } = makeDeps(gateway, [missing]);

    const report = await refreshCredentialProfiles(deps);

    expect(report.imported).toEqual([]);
    expect(report.failed).toEqual([missing.providerName]);
    expect(bumps).toHaveLength(0);
    expect(warns).toHaveLength(1);
    expect(warns[0]?.obj).toEqual({
      harness: 'ccbox',
      profileId: missing.providerName,
      code: 'not_imported',
    });
  });

  it('isolates a thrown gateway error and carries the SDK error code', async () => {
    const gateway = createFakeCredentialGateway();
    const good = row();
    const bad = row({ id: CRED_B, agentId: AGENT_B, name: 'bad-key' });
    gateway.liveProfiles.push(
      { ...desiredLive(good, 5n), displayName: 'stale' },
      { ...desiredLive(bad, 9n), displayName: 'stale' },
    );
    const originalUpdate = gateway.updatePlatformProfile.bind(gateway);
    gateway.updatePlatformProfile = async (id, profile, resourceVersion) => {
      if (id === bad.providerName) {
        throw new SdkError('rpc', 'gateway refused the update');
      }
      return originalUpdate(id, profile, resourceVersion);
    };
    const { deps, bumps, warns } = makeDeps(gateway, [good, bad]);

    const report = await refreshCredentialProfiles(deps);

    expect(report.updated).toEqual([good.providerName]);
    expect(report.failed).toEqual([bad.providerName]);
    expect(bumps).toEqual([AGENT_A]);
    expect(warns).toHaveLength(1);
    expect(warns[0]?.obj).toEqual({
      harness: 'ccbox',
      profileId: bad.providerName,
      code: 'rpc',
    });
  });

  it('bumps once per agent and keeps a bumped row on success when the bump throws', async () => {
    const gateway = createFakeCredentialGateway();
    const rowA = row();
    const rowB = row({ id: CRED_B, name: 'second-key' });
    gateway.liveProfiles.push(
      { ...desiredLive(rowA, 5n), displayName: 'stale' },
      { ...desiredLive(rowB, 9n), displayName: 'stale' },
    );
    const warns: RecordedWarn[] = [];
    const bumps: string[] = [];
    const { deps } = makeDeps(gateway, [rowA, rowB], {
      bumpConfigVersion: async (agentId) => {
        bumps.push(agentId);
        throw new Error('config_version bump failed');
      },
      log: {
        warn: (obj, msg) => {
          warns.push({ obj, msg });
        },
      },
    });

    const report = await refreshCredentialProfiles(deps);

    expect(bumps).toEqual([AGENT_A]);
    expect(report.updated).toEqual([rowA.providerName, rowB.providerName]);
    expect(report.failed).toEqual([]);
    expect(warns).toHaveLength(1);
    expect(warns[0]?.msg).toContain('config version bump failed');
  });

  it('warns once per harness when the stored catalog template is invalid', async () => {
    const gateway = createFakeCredentialGateway();
    const rowA = row();
    const rowB = row({ id: CRED_B, name: 'second-key' });
    // Defence in depth: a stored template that fails re-validation is ignored
    // with one warn per harness; the rows' live profiles were generated
    // WITHOUT a template, so the base-profile regeneration stays content-equal.
    const invalidTemplate = {
      credentials: [{ envVars: ['X'] }],
    } as unknown as HarnessProfileTemplate;
    gateway.liveProfiles.push(desiredLive(rowA, 5n), desiredLive(rowB, 9n));
    const { deps, warns } = makeDeps(gateway, [rowA, rowB], {
      templateFor: () => invalidTemplate,
    });

    const report = await refreshCredentialProfiles(deps);

    expect(report.unchanged).toEqual([rowA.providerName, rowB.providerName]);
    expect(
      warns.filter((warn) => warn.msg.includes('stored profile template ignored')),
    ).toHaveLength(1);
  });

  it('zero rows: an empty report and no gateway call', async () => {
    const gateway = createFakeCredentialGateway();
    const { deps, bumps } = makeDeps(gateway, []);

    const report = await refreshCredentialProfiles(deps);

    expect(report).toEqual({ updated: [], imported: [], unchanged: [], failed: [] });
    expect(gateway.calls).toHaveLength(0);
    expect(bumps).toHaveLength(0);
  });
});
