// #112 — the `settings` ops command body, split from `cli.ts` so the
// convergence rule and the exit code are testable without a database pool
// or a live gateway (the `credential-profiles.ts` precedent). No DB, no
// stdin, no SDK package import — facade types only (the single runtime-SDK
// import point). Key names, counts and the settings revision only: a
// setting VALUE is never printed (invariant 3).
import type {
  GatewayClient,
  GatewaySettingKey,
  GatewaySettingValue,
  GatewaySettingView,
} from '../gateway/client.js';
import { printIds } from './credential-profiles.js';

/** #112 — the only desired gateway-global settings. `manual` is a
 *  deliberate pin (defence in depth: a gateway drifted out of manual is
 *  corrected, not accepted). There is no other approval-mode constant. */
export const DESIRED_GATEWAY_SETTINGS = {
  agent_policy_proposals_enabled: { kind: 'bool', value: true },
  proposal_approval_mode: { kind: 'string', value: 'manual' },
} as const satisfies Record<GatewaySettingKey, GatewaySettingValue>;

type DesiredKey = keyof typeof DESIRED_GATEWAY_SETTINGS;

export interface SettingsCommandDeps {
  gateway: Pick<GatewayClient, 'getGatewaySettings' | 'setGatewaySetting'>;
  /** stdout sink; defaults to console.log. */
  print?: (line: string) => void;
  /** Read-only: never write, exit 1 on drift (the documented 403 fallback). */
  check?: boolean;
}

function inSync(key: DesiredKey, settings: Record<string, GatewaySettingView>): boolean {
  const view = settings[key];
  const desired = DESIRED_GATEWAY_SETTINGS[key];
  return view !== undefined && view.kind === desired.kind && view.value === desired.value;
}

/**
 * #112 — converge the two gateway-global advisor settings.
 *
 * Read → write only a missing/drifted key (converge mode) → read back.
 * `--check` never writes and uses the first read. Exit 1 when anything is
 * still drifted (the `status` drift convention), 0 when both are in sync.
 * A gateway error propagates to the CLI's message-only catch (exit 2).
 */
export async function runSettingsCommand(deps: SettingsCommandDeps): Promise<number> {
  const print = deps.print ?? ((line: string) => console.log(line));
  const keys = Object.keys(DESIRED_GATEWAY_SETTINGS) as DesiredKey[];
  const total = keys.length;

  const before = await deps.gateway.getGatewaySettings(keys);
  const updated: string[] = [];
  if (deps.check !== true) {
    for (const key of keys) {
      if (inSync(key, before.settings)) {
        continue;
      }
      await deps.gateway.setGatewaySetting(key, DESIRED_GATEWAY_SETTINGS[key]);
      updated.push(key);
    }
  }
  // Only re-read when a mutation happened; `--check` and an in-sync run
  // report the revision they read (equal before/after by construction).
  const after = updated.length > 0 ? await deps.gateway.getGatewaySettings(keys) : before;
  const drifted = keys.filter((key) => !inSync(key, after.settings));
  const synced = total - drifted.length;

  if (deps.check === true) {
    print(
      drifted.length === 0
        ? `settings: in sync (${synced}/${total}) revision ${after.settingsRevision}`
        : `settings: drifted (${synced}/${total} in sync) revision ${after.settingsRevision}`,
    );
  } else if (drifted.length > 0) {
    print(`settings: drifted (${synced}/${total} in sync) revision ${after.settingsRevision}`);
  } else if (updated.length === 0) {
    print(`settings: unchanged (${synced}/${total} in sync) revision ${after.settingsRevision}`);
  } else {
    print(
      `settings: updated ${updated.length} (${synced}/${total} in sync) revision ${before.settingsRevision}->${after.settingsRevision}`,
    );
  }
  printIds('updated', updated, print);
  printIds('drifted', drifted, print);

  return drifted.length === 0 ? 0 : 1;
}
