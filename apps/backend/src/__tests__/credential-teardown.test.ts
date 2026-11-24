// #235 — unit cases for the G2 credential teardown helper. Recording
// mechanism (M13 rule): the stub's two methods push `provider:<name>` /
// `profile:<id>` into one local `calls` array as they run, so every ordering
// and fail-fast assertion reads that single array. `SdkError` gives a
// deterministic `errorCode` (the SDK's own `err.code`).
import { SdkError } from '@nvidia/openshell-sdk';
import { describe, expect, it } from 'vitest';
import {
  type CredentialTeardownGateway,
  teardownCredentialProvider,
} from '../credentials/teardown.js';

const NAME = 'aj-3f2c9d1e-0000-4000-8000-000000000235';

function gatewayWith(
  calls: string[],
  failure?: { provider?: Error; profile?: Error },
): CredentialTeardownGateway {
  return {
    async deleteProvider(name) {
      calls.push(`provider:${name}`);
      if (failure?.provider !== undefined) {
        throw failure.provider;
      }
    },
    async deleteProviderProfile(id) {
      calls.push(`profile:${id}`);
      if (failure?.profile !== undefined) {
        throw failure.profile;
      }
    },
  };
}

describe('teardownCredentialProvider (#235)', () => {
  it('deletes provider then profile and returns no failures', async () => {
    const calls: string[] = [];
    const failures = await teardownCredentialProvider(gatewayWith(calls), NAME);
    expect(failures).toEqual([]);
    expect(calls).toEqual([`provider:${NAME}`, `profile:${NAME}`]);
  });

  it('a provider failure reports the SDK code and the profile is not attempted (fail-fast default)', async () => {
    const calls: string[] = [];
    const failures = await teardownCredentialProvider(
      gatewayWith(calls, { provider: new SdkError('rpc', 'provider delete failed') }),
      NAME,
    );
    expect(failures).toEqual([{ step: 'provider', code: 'rpc' }]);
    expect(calls).toEqual([`provider:${NAME}`]);
  });

  it('a profile failure is reported after the provider succeeded', async () => {
    const calls: string[] = [];
    const failures = await teardownCredentialProvider(
      gatewayWith(calls, { profile: new SdkError('io', 'profile delete failed') }),
      NAME,
    );
    expect(failures).toEqual([{ step: 'profile', code: 'io' }]);
    expect(calls).toEqual([`provider:${NAME}`, `profile:${NAME}`]);
  });

  it('continueOnFailure attempts both steps and reports both failures in order', async () => {
    const calls: string[] = [];
    const failures = await teardownCredentialProvider(
      gatewayWith(calls, {
        provider: new SdkError('rpc', 'provider delete failed'),
        profile: new SdkError('not_found', 'profile delete failed'),
      }),
      NAME,
      { continueOnFailure: true },
    );
    expect(failures).toEqual([
      { step: 'provider', code: 'rpc' },
      { step: 'profile', code: 'not_found' },
    ]);
    expect(calls).toEqual([`provider:${NAME}`, `profile:${NAME}`]);
  });
});
