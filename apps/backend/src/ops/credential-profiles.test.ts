// #191 — unit tests for the `credential-profiles` ops command body: the
// stderr sink (a failed `config_version` bump must surface exactly one
// ids-only warning, not vanish) and the exit rule (1 only when a profile
// failed). `cli.ts` keeps the pool/gateway wiring; this covers everything
// after the DB reads.
import type { Harness, HarnessProfileTemplate } from '@agents-jukebox/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeCredentialGateway } from '../__tests__/helpers/credentials.js';
import { regenerateCredentialProfile } from '../credentials/profiles.js';
import type { AgentCredentialRefreshRow } from '../db/index.js';
import type { ProfileLive } from '../gateway/client.js';
import { runCredentialProfilesCommand } from './credential-profiles.js';

const AGENT_A = '00000000-0000-4000-8000-00000000000a';
const CRED_A = '01234567-89ab-cdef-8000-000000000001';

function row(): AgentCredentialRefreshRow {
  return {
    id: CRED_A,
    agentId: AGENT_A,
    name: 'my-key',
    providerName: `aj-${CRED_A}`,
    hosts: ['maas.example.com'],
    envVar: 'OPENAI_API_KEY',
    harness: 'ccbox',
  };
}

/** The live profile with one drifted field, so the refresh attempts an update. */
function driftedLive(source: AgentCredentialRefreshRow, resourceVersion: bigint): ProfileLive {
  return {
    ...regenerateCredentialProfile({
      harness: source.harness,
      providerName: source.providerName,
      credentialName: source.name,
      envVar: source.envVar,
      hosts: source.hosts,
      profileTemplate: null,
    }).profile,
    displayName: 'stale',
    resourceVersion,
  };
}

const originalExitCode = process.exitCode;
afterEach(() => {
  process.exitCode = originalExitCode;
});

describe('runCredentialProfilesCommand (#191)', () => {
  it('warns once through the stderr sink when a config_version bump fails, and exits 0', async () => {
    const gateway = createFakeCredentialGateway();
    const drifted = row();
    gateway.liveProfiles.push(driftedLive(drifted, 5n));
    const lines: string[] = [];
    const warnings: string[] = [];

    const report = await runCredentialProfilesCommand({
      gateway,
      rows: [drifted],
      templates: new Map<Harness, HarnessProfileTemplate | null>(),
      bumpConfigVersion: async () => {
        throw new Error('database unavailable');
      },
      print: (line) => lines.push(line),
      warn: (line) => warnings.push(line),
    });

    // The profile IS refreshed; only the recreate prompt is missing, so the
    // row stays updated and the command must not fail.
    expect(report.updated).toEqual([drifted.providerName]);
    expect(report.failed).toEqual([]);
    expect(process.exitCode).not.toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('config version bump failed');
    expect(warnings[0]).toContain('harness ccbox');
    expect(warnings[0]).toContain(`profileId ${drifted.providerName}`);
    expect(lines).toEqual([
      'credential-profiles: updated 1, imported 0, unchanged 0, failed 0',
      `  updated: ${drifted.providerName}`,
    ]);
  });

  it('exits 1 and prints the failed id when the gateway did not apply an update', async () => {
    const gateway = createFakeCredentialGateway({
      platformProfileNotApplied: { op: 'update' },
    });
    const drifted = row();
    gateway.liveProfiles.push(driftedLive(drifted, 5n));
    const lines: string[] = [];
    const warnings: string[] = [];

    const report = await runCredentialProfilesCommand({
      gateway,
      rows: [drifted],
      templates: new Map<Harness, HarnessProfileTemplate | null>(),
      bumpConfigVersion: async () => {
        throw new Error('a failed row must never bump');
      },
      print: (line) => lines.push(line),
      warn: (line) => warnings.push(line),
    });

    expect(report.failed).toEqual([drifted.providerName]);
    expect(process.exitCode).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('not apply the profile update');
    expect(warnings[0]).toContain('code not_updated');
    expect(lines).toEqual([
      'credential-profiles: updated 0, imported 0, unchanged 0, failed 1',
      `  failed: ${drifted.providerName}`,
    ]);
  });
});
