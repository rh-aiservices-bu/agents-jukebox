// Shared text and Approve-gating logic for pending network requests
// (#111, extracted for #360; moved here from apps/frontend/components/
// networkRequestView.tsx for console-next #659). Nothing here decides
// authorization — `admin` is the session flag and the backend refuses on
// every call (invariant 8).
import type { NetworkRequest } from '@agents-jukebox/shared';

// An endpoint with no host name is proto-legal (an IP-scoped rule) and
// arrives as '' — name it rather than rendering an empty string.
export const UNNAMED_ENDPOINT = 'an unnamed (IP-scoped) endpoint';

// One source for the refused-host list: the row's fallback endpoint text,
// the danger label and its accessible name all read it.
export function unsupportedText(req: NetworkRequest): string {
  return req.unsupportedHosts.map((host) => (host === '' ? UNNAMED_ENDPOINT : host)).join(', ');
}

export function endpointText(req: NetworkRequest): string {
  // `endpoints` on the wire carries the representable subset only: a chunk
  // refused wholesale would otherwise render an empty label and the
  // reviewer could not see what was actually requested.
  if (req.endpoints.length === 0 && req.unsupportedHosts.length > 0) {
    return unsupportedText(req);
  }
  return req.endpoints.map((e) => `${e.host}:${e.port}`).join(', ');
}

// The Administration screen's advisory sentence (#393): a proposal sent
// through the in-sandbox API is recorded but does not take effect yet.
export const ADVISOR_ADVISORY =
  'A proposal sent through the in-sandbox API is recorded but does not take effect yet (upstream ai-openshell/openshell#6212). Approving a denial draft is what opens a host.';

// The post-decision note for an advisor approval: the rule merges but the
// proposed host stays denied (an API proposal carries no requesting binary —
// docs/architecture/deployment.md § Policy advisor).
export const ADVISOR_APPROVED_NOTE =
  'The request was approved and recorded, but it came from the in-sandbox policy advisor and does not take effect: the proposed host stays denied, so the agent still cannot reach it (upstream ai-openshell/openshell#6212). Approving a denial draft is what opens a host.';

export function refusalReason(req: NetworkRequest): string | null {
  if (req.unsupportedHosts.length > 0) {
    return `The console cannot put this host in a network policy: ${unsupportedText(req)}.`;
  }
  if (req.unapprovableFields.length > 0) {
    return `The proposal carries ${req.unapprovableFields.join(', ')} — the console cannot represent them in a network policy.`;
  }
  if (req.blockedByPolicy) {
    return "This host is blocked by the administrator's network policy.";
  }
  return null;
}

// The one live-rule note for the Configuration tab and the chat. A denial
// approval merges live (S11 Q4): the rule can be live while the
// administrator's policy still blocks the host — the two cases must not share
// copy (`origin` comes from the gateway chunk; the ceiling verdict is
// independent of it).
export function approvedLiveNote(blockedHosts: readonly string[]): string {
  return `The request was approved and the rule is live now; the administrator’s policy does not admit ${blockedHosts.join(
    ', ',
  )}, so the next configuration change or recreate will close them again until the ceiling admits them.`;
}

// Approve gating (invariant 8 — presentation only). A non-admin approving an
// administrator-blocked host is refused by the backend; an unsupported host
// (an IP literal the console cannot compose into a policy) is refused for
// every caller — the route answers `network_request_unsupported_host` before
// any RPC — and a proposal carrying composer-unrepresentable review fields
// (#178) is refused for every caller too (`network_request_unapproved_field`).
export interface ApproveGate {
  disabled: boolean;
  reason: string | undefined;
}

export function approveGate(
  req: { blockedByPolicy: boolean; unsupported: boolean; unapprovableFields: readonly string[] },
  admin: boolean,
): ApproveGate {
  if (req.unsupported) {
    return {
      disabled: true,
      reason:
        'The console cannot put this host in a network policy (for example an IP address), so the request cannot be approved.',
    };
  }
  if (req.unapprovableFields.length > 0) {
    return {
      disabled: true,
      reason: `The proposal carries ${req.unapprovableFields.join(', ')} — the console cannot represent them in a network policy, so the request cannot be approved.`,
    };
  }
  if (req.blockedByPolicy && !admin) {
    return {
      disabled: true,
      reason: 'Only an administrator can approve a host blocked by the network policy.',
    };
  }
  return { disabled: false, reason: undefined };
}
