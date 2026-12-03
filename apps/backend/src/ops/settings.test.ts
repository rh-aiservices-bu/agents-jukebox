// #112 — unit tests for the `settings` ops command body: the convergence
// rule (write only missing/drifted keys, read back), the `--check` read-only
// mode, the exit rule (1 on residual drift) and the ids-only output (a
// setting VALUE never reaches stdout — invariant 3). `cli.ts` keeps the
// gateway wiring; this covers everything after it.
import { describe, expect, it } from 'vitest';

import type { GatewaySettingValue, GatewaySettingView } from '../gateway/client.js';
import { runSettingsCommand, type SettingsCommandDeps } from './settings.js';

const BOOL_KEY = 'agent_policy_proposals_enabled';
const STRING_KEY = 'proposal_approval_mode';

const IN_SYNC: Record<string, GatewaySettingView> = {
  [BOOL_KEY]: { kind: 'bool', value: true },
  [STRING_KEY]: { kind: 'string', value: 'manual' },
};

/** Stateful fake: writes mutate the map and bump the revision, unless
 *  `noopWrite` simulates a gateway that accepts but does not persist. */
function fakeGateway(
  initial: Record<string, GatewaySettingView>,
  opts: { revision?: number; noopWrite?: boolean } = {},
) {
  const state = { ...initial };
  let revision = opts.revision ?? 8;
  const writes: Array<{ key: string; value: GatewaySettingValue }> = [];
  const gateway: SettingsCommandDeps['gateway'] = {
    getGatewaySettings: async (keys) => {
      const settings: Record<string, GatewaySettingView> = {};
      for (const key of keys) {
        const view = state[key];
        if (view !== undefined) settings[key] = view;
      }
      return { settings, settingsRevision: String(revision) };
    },
    setGatewaySetting: async (key, value) => {
      writes.push({ key, value });
      if (opts.noopWrite !== true) {
        state[key] = value;
        revision += 1;
      }
      return { settingsRevision: String(revision) };
    },
  };
  return { gateway, writes };
}

describe('runSettingsCommand (#112)', () => {
  it('both in sync: no write, unchanged summary and the revision read', async () => {
    const { gateway, writes } = fakeGateway(IN_SYNC);
    const lines: string[] = [];
    const code = await runSettingsCommand({ gateway, print: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(writes).toEqual([]);
    expect(lines).toEqual([`settings: unchanged (2/2 in sync) revision 8`]);
  });

  it('both absent: two writes in desired order, updated summary with the revision delta', async () => {
    const { gateway, writes } = fakeGateway({});
    const lines: string[] = [];
    const code = await runSettingsCommand({ gateway, print: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(writes).toEqual([
      { key: BOOL_KEY, value: { kind: 'bool', value: true } },
      { key: STRING_KEY, value: { kind: 'string', value: 'manual' } },
    ]);
    expect(lines).toEqual([
      'settings: updated 2 (2/2 in sync) revision 8->10',
      `  updated: ${BOOL_KEY}`,
      `  updated: ${STRING_KEY}`,
    ]);
  });

  it('one drifted: exactly one write and one updated line', async () => {
    const { gateway, writes } = fakeGateway({
      ...IN_SYNC,
      [BOOL_KEY]: { kind: 'bool', value: false },
    });
    const lines: string[] = [];
    const code = await runSettingsCommand({ gateway, print: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(writes).toEqual([{ key: BOOL_KEY, value: { kind: 'bool', value: true } }]);
    expect(lines).toEqual([
      'settings: updated 1 (2/2 in sync) revision 8->9',
      `  updated: ${BOOL_KEY}`,
    ]);
  });

  it('residual drift after the write: prints drifted and exits 1', async () => {
    const { gateway, writes } = fakeGateway(
      { ...IN_SYNC, [BOOL_KEY]: { kind: 'bool', value: false } },
      { noopWrite: true },
    );
    const lines: string[] = [];
    const code = await runSettingsCommand({ gateway, print: (line) => lines.push(line) });
    expect(code).toBe(1);
    expect(writes).toEqual([{ key: BOOL_KEY, value: { kind: 'bool', value: true } }]);
    expect(lines).toEqual([
      'settings: drifted (1/2 in sync) revision 8',
      `  updated: ${BOOL_KEY}`,
      `  drifted: ${BOOL_KEY}`,
    ]);
  });

  it('--check in sync: no write, in-sync summary and exit 0', async () => {
    const { gateway, writes } = fakeGateway(IN_SYNC);
    const lines: string[] = [];
    const code = await runSettingsCommand({
      gateway,
      print: (line) => lines.push(line),
      check: true,
    });
    expect(code).toBe(0);
    expect(writes).toEqual([]);
    expect(lines).toEqual(['settings: in sync (2/2) revision 8']);
  });

  it('--check drift: no write, drifted summary and exit 1', async () => {
    const { gateway, writes } = fakeGateway({ ...IN_SYNC, [STRING_KEY]: { kind: 'unset' } });
    const lines: string[] = [];
    const code = await runSettingsCommand({
      gateway,
      print: (line) => lines.push(line),
      check: true,
    });
    expect(code).toBe(1);
    expect(writes).toEqual([]);
    expect(lines).toEqual([
      'settings: drifted (1/2 in sync) revision 8',
      `  drifted: ${STRING_KEY}`,
    ]);
  });

  it('never prints a setting value', async () => {
    const scenarios: Array<{ initial: Record<string, GatewaySettingView>; check?: boolean }> = [
      { initial: IN_SYNC },
      { initial: {} },
      { initial: { ...IN_SYNC, [BOOL_KEY]: { kind: 'bool', value: false } } },
      { initial: { ...IN_SYNC, [STRING_KEY]: { kind: 'string', value: '' } } },
      { initial: IN_SYNC, check: true },
      { initial: { ...IN_SYNC, [STRING_KEY]: { kind: 'unset' } }, check: true },
    ];
    for (const scenario of scenarios) {
      const { gateway } = fakeGateway(scenario.initial);
      const lines: string[] = [];
      await runSettingsCommand({
        gateway,
        print: (line) => lines.push(line),
        check: scenario.check,
      });
      expect(lines.join('\n')).not.toMatch(/\btrue\b/);
      expect(lines.join('\n')).not.toMatch(/\bmanual\b/);
    }
  });

  it('a gateway error propagates and prints nothing', async () => {
    const gateway: SettingsCommandDeps['gateway'] = {
      getGatewaySettings: async () => {
        throw new Error('boom');
      },
      setGatewaySetting: async () => {
        throw new Error('unreachable');
      },
    };
    const lines: string[] = [];
    await expect(
      runSettingsCommand({ gateway, print: (line) => lines.push(line) }),
    ).rejects.toThrow('boom');
    expect(lines).toEqual([]);
  });

  it('a second converge run is idempotent: no write and an equal revision', async () => {
    const { gateway, writes } = fakeGateway({});
    const first: string[] = [];
    expect(await runSettingsCommand({ gateway, print: (line) => first.push(line) })).toBe(0);
    expect(first[0]).toBe('settings: updated 2 (2/2 in sync) revision 8->10');
    writes.length = 0;
    const second: string[] = [];
    expect(await runSettingsCommand({ gateway, print: (line) => second.push(line) })).toBe(0);
    expect(writes).toEqual([]);
    expect(second).toEqual(['settings: unchanged (2/2 in sync) revision 10']);
  });
});
