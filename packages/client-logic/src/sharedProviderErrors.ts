// Shared-provider attach/detach error mapping (#92). Moved here from the
// classic console's AgentSharedProvidersSection for console-next #654; both
// consoles render this verbatim — never a submitted value (invariant 3).
import { UNEXPECTED_ERROR_MESSAGE } from './agentApi';
import { ApiError } from './api';

// Server copy only, never a submitted value (invariant 3).
export const SHARED_PROVIDER_MISMATCH_MESSAGE =
  'This shared provider is not available for this agent’s harness.';
export const SHARED_PROVIDER_GONE_MESSAGE =
  'This shared provider is no longer registered. Pick another.';

// #212 — a credentialed host in an L4-only rule is refused at the create leg
// (an absent sandbox's start, or a recreate), never at attach: the attach
// answers 200 regardless. The UI explains the timing instead of pretending
// the attach failed — the composed rule was already stored, and the gateway
// answered. Fixed gateway copy names the deploy-config remedy.
export const CREDENTIAL_RULE_L4_ONLY_CODE = 'credential_rule_l4_only';
export const CREDENTIAL_ENV_VAR_CONFLICT_CODE = 'credential_env_var_conflict';

export function mapSharedProviderError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'shared_provider_harness_mismatch') {
      return SHARED_PROVIDER_MISMATCH_MESSAGE;
    }
    if (err.code === 'shared_provider_not_registered') {
      return SHARED_PROVIDER_GONE_MESSAGE;
    }
    // The credentialed-L4-only and env-var-conflict refusals carry fixed
    // backend copy naming the remedy (non-secret names only).
    return err.message;
  }
  return UNEXPECTED_ERROR_MESSAGE;
}
