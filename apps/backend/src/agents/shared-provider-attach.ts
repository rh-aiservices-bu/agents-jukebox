// Shared-provider attachment guard (#342, M30 30.3) — the ONE check every
// attach path runs: the PUT `/api/agents/:id/shared-providers` replace-set
// and #367's provisioning attach. It validates registration, harness
// compatibility, env-var collisions (names only, invariant 3), the
// console-host reservation and the rule budget BEFORE the write.
//
// Extracted from agents/routes.ts when #367 needed the same guard: a second
// copy is exactly the drift the blueprint's non-goal forbids. A refusal is a
// typed throw; the route maps it to the shipped status + unified body.
import type { SharedProviderAccessRule } from '@agents-jukebox/shared';
import {
  type Agent,
  type Harness,
  isChatCatalogDeclared,
  isConsoleChannelHost,
} from '@agents-jukebox/shared';

import type { HarnessStore, SharedRegistryStore } from '../admin/index.js';
import { type TakenEnvVarSource, takenEnvVars } from '../credentials/taken-env-vars.js';
import { withinRuleBudget } from '../policy/network.js';
import {
  type AgentErrorBody,
  agentError,
  CONSOLE_HOST_RESERVED,
  SHARED_PROVIDER_HARNESS_MISMATCH,
  SHARED_PROVIDER_NOT_REGISTERED,
  SHARED_PROVIDER_RULE_BUDGET_EXCEEDED,
} from './access.js';
import type { AgentStore } from './store.js';

// #342 — the live instance/profile read failed: nothing is written; the
// caller retries. Fixed copy, never the gateway text (invariant 3).
const SHARED_PROVIDER_ENV_CHECK_UNAVAILABLE: AgentErrorBody = agentError(
  'shared_provider_env_check_unavailable',
  "the platform provider's environment variables could not be read; retry",
);

const SHARED_PROVIDER_ENV_VAR_CONFLICT_CODE = 'shared_provider_env_var_conflict';

type SharedProviderEnvConflict =
  | TakenEnvVarSource
  | { readonly kind: 'candidate'; readonly otherProviderName: string };

function sharedProviderEnvVarConflict(
  providerName: string,
  envVar: string,
  source: SharedProviderEnvConflict,
): AgentErrorBody {
  let taken = 'it is reserved or in use';
  switch (source.kind) {
    case 'harness':
      taken = `the ${source.harness} harness consumes for its own auth`;
      break;
    case 'platform-provider':
      taken = `the platform provider ${source.providerName} already supplies`;
      break;
    case 'shared-provider':
      taken = `the shared provider ${source.providerName} already supplies`;
      break;
    case 'channel':
      taken = "the console reserves for the agent's session channel";
      break;
    case 'credential':
      taken = `the agent credential ${source.credentialName} already uses`;
      break;
    case 'candidate':
      taken = `the shared provider ${source.otherProviderName} in the same set already supplies`;
      break;
    case 'github':
      taken = 'the console reserves for the GitHub access provider';
      break;
  }
  return agentError(
    SHARED_PROVIDER_ENV_VAR_CONFLICT_CODE,
    `the shared provider ${providerName} sets ${envVar}, which ${taken}; choose a different environment variable name`,
  );
}

/** Status code + unified body, so a caller renders the refusal verbatim. */
export class SharedProviderAttachRefusal extends Error {
  constructor(
    readonly status: number,
    readonly body: AgentErrorBody,
  ) {
    super(body.error.message);
    this.name = 'SharedProviderAttachRefusal';
  }
}

export const SHARED_PROVIDER_ACCESS_DENIED: AgentErrorBody = agentError(
  'provider_access_denied',
  'you do not have access to this shared provider',
);

export interface AttachCaller {
  sub: string;
  groups: readonly string[];
  admin: boolean;
}

export interface SharedProviderAttachDeps {
  sharedRegistry: Pick<SharedRegistryStore, 'getSharedProvidersByNames'>;
  harnessStore?: Pick<HarnessStore, 'getHarness'>;
  platformProviders?: Record<Harness, string>;
  providerEnvVars?: (
    providerNames: readonly string[],
  ) => Promise<readonly { providerName: string; envVars: readonly string[] }[]>;
  listCredentialEnvVars?: (agentId: string) => Promise<readonly { name: string; envVar: string }[]>;
  store: Pick<AgentStore, 'getConfig' | 'listApprovedNetworkRules'>;
  sessionChannel?: { publicOrigin: string };
  /** #638 — the deployment configured a GitHub App: the agent carries the
   *  `aj-github-<agentId>` provider slot which injects GITHUB_TOKEN. */
  githubReserved?: boolean;
  /** #608 — who is attaching; when present the ACL is enforced. */
  caller?: AttachCaller;
  /** Best-effort diagnostic sink (the caller's request logger); never a
   *  body or a value. */
  logError?: (obj: Record<string, unknown>, message: string) => void;
}

/** Throw `SharedProviderAttachRefusal` when `providerNames` cannot replace
 *  the agent's attachments; returns the registered rows otherwise. */
export async function checkSharedProviderAttach(
  deps: SharedProviderAttachDeps,
  agent: Pick<Agent, 'id' | 'harness'>,
  providerNames: readonly string[],
): Promise<void> {
  const registered = await deps.sharedRegistry.getSharedProvidersByNames(providerNames);
  const registeredNames = new Set(registered.map((row) => row.providerName));
  if (providerNames.some((name) => !registeredNames.has(name))) {
    throw new SharedProviderAttachRefusal(400, SHARED_PROVIDER_NOT_REGISTERED);
  }
  const mismatched = registered.some(
    (row) => row.harness !== null && row.harness !== agent.harness,
  );
  if (mismatched) {
    throw new SharedProviderAttachRefusal(400, SHARED_PROVIDER_HARNESS_MISMATCH);
  }
  // #608 — ACL: every provider in the replace-set must allow this caller.
  // Admins bypass (invariant 8's admin leg); everyone else must be in the
  // restricted list. Groups are exact full-path compare, same as agent shares.
  if (deps.caller !== undefined) {
    for (const row of registered) {
      const rule = (row as { accessRule: SharedProviderAccessRule }).accessRule ?? {
        kind: 'everyone' as const,
      };
      if (rule.kind === 'everyone') continue;
      if (deps.caller.admin) continue;
      if (rule.users.includes(deps.caller.sub)) continue;
      if (rule.groups.some((group: string) => deps.caller?.groups.includes(group))) continue;
      throw new SharedProviderAttachRefusal(403, SHARED_PROVIDER_ACCESS_DENIED);
    }
  }
  const harnessRow =
    deps.harnessStore === undefined ? undefined : await deps.harnessStore.getHarness(agent.harness);
  const platformProviderName = deps.platformProviders?.[agent.harness] ?? '';
  const liveEnvByProvider = new Map<string, readonly string[]>();
  if (deps.providerEnvVars !== undefined && registered.length > 0) {
    const liveRequested = [
      ...(platformProviderName === '' ? [] : [platformProviderName]),
      ...registered.map((row) => row.providerName),
    ];
    try {
      for (const live of await deps.providerEnvVars(liveRequested)) {
        liveEnvByProvider.set(live.providerName, live.envVars);
      }
    } catch (err) {
      deps.logError?.(
        { agentId: agent.id, err },
        'shared provider attach: live env-var read failed',
      );
      throw new SharedProviderAttachRefusal(502, SHARED_PROVIDER_ENV_CHECK_UNAVAILABLE);
    }
  }
  const existingCredentials = (await deps.listCredentialEnvVars?.(agent.id)) ?? [];
  const taken = new Map(
    takenEnvVars({
      harness: agent.harness,
      platformProviderName,
      // The live profile list is folded in below from the instance read;
      // an empty list here keeps one source of truth per name.
      liveProfiles: [],
      existingCredentials,
      channelReserved: harnessRow !== undefined && isChatCatalogDeclared(harnessRow),
      githubReserved: deps.githubReserved === true,
      sharedProviders: [],
    }),
  );
  for (const envVar of liveEnvByProvider.get(platformProviderName) ?? []) {
    if (!taken.has(envVar)) {
      taken.set(envVar, { kind: 'platform-provider', providerName: platformProviderName });
    }
  }
  const candidateProviderByEnvVar = new Map<string, string>();
  for (const row of registered) {
    const live = liveEnvByProvider.get(row.providerName) ?? [];
    // The UNION, never a substitution: a drifted profile must not drop the
    // recorded key, and a multi-key profile must not slip a second one.
    const candidateEnvVars = new Set<string>([row.envVar, ...live]);
    for (const envVar of candidateEnvVars) {
      const conflict = taken.get(envVar);
      if (conflict !== undefined) {
        throw new SharedProviderAttachRefusal(
          400,
          sharedProviderEnvVarConflict(row.providerName, envVar, conflict),
        );
      }
      const otherProviderName = candidateProviderByEnvVar.get(envVar);
      if (otherProviderName !== undefined) {
        throw new SharedProviderAttachRefusal(
          400,
          sharedProviderEnvVarConflict(row.providerName, envVar, {
            kind: 'candidate',
            otherProviderName,
          }),
        );
      }
      candidateProviderByEnvVar.set(envVar, row.providerName);
    }
  }
  const agentConfig = await deps.store.getConfig(agent.id);
  const candidateHosts = registered.flatMap((row) => row.hosts);
  if (
    deps.sessionChannel !== undefined &&
    candidateHosts.some((h) => isConsoleChannelHost(h, deps.sessionChannel?.publicOrigin ?? ''))
  ) {
    throw new SharedProviderAttachRefusal(400, CONSOLE_HOST_RESERVED);
  }
  if (
    !withinRuleBudget({
      harness: agent.harness,
      agentHosts: agentConfig.allowedHosts,
      approvedRules: await deps.store.listApprovedNetworkRules(agent.id),
      sharedHosts: candidateHosts,
      sessionChannel:
        deps.sessionChannel === undefined
          ? undefined
          : {
              publicOrigin: deps.sessionChannel.publicOrigin,
              chatDeclared: harnessRow !== undefined && isChatCatalogDeclared(harnessRow),
            },
    })
  ) {
    throw new SharedProviderAttachRefusal(409, SHARED_PROVIDER_RULE_BUDGET_EXCEEDED);
  }
}
