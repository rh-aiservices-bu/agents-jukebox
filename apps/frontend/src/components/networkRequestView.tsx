/**
 * Shared presentation for pending network requests (#111, extracted for
 * #360). The Configuration tab's review list and the chat's inline approvals
 * must name endpoints, explain refusals and gate Approve identically, so both
 * read this module: the endpoint/refused-host text and the Approve button
 * with its sibling-ref tooltip. Nothing here decides authorization —
 * `admin` is the session flag (`useAuth().isAdmin`) and the backend refuses
 * on every call (invariant 8).
 */
import type { NetworkRequest, NetworkRequestDecided } from '@agents-jukebox/shared';
import { Alert, Button, Tooltip } from '@patternfly/react-core';
import { type ReactElement, useRef } from 'react';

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

// The ceiling advisory after an approval (S11 Q4): an admin may approve a
// host the administrator's policy blocks and the rule merges live, but the
// next configuration change or recreate closes it again until the ceiling
// admits it. One sentence for the Configuration tab and the chat, which both
// surface the decision.
export function PolicyCeilingNote({ note }: { note: NetworkRequestDecided }): ReactElement {
  return (
    <Alert variant="info" isInline isLiveRegion title="Network policy note">
      {`The request was approved and the rule is live now; the administrator\u2019s policy does not admit ${note.blockedHosts.join(
        ', ',
      )}, so the next configuration change or recreate will close them again until the ceiling admits them.`}
    </Alert>
  );
}

// The Approve button plus its gating: a non-admin approving an
// administrator-blocked host is refused by the backend (invariant 8), an
// unsupported host (an IP literal the console cannot compose into a policy)
// is refused for every caller — the route answers
// `network_request_unsupported_host` before any RPC — and a proposal
// carrying composer-unrepresentable review fields (#178) is refused for
// every caller too (`network_request_unapproved_field`). Every disabled
// state explains itself through a sibling-ref Tooltip (never
// child-cloning — the `AgentAllowedHostsSection` pattern).
export function ApproveAction({
  chunkId,
  blocked,
  unsupported,
  unapprovableFields,
  admin,
  busy,
  locked,
  onApprove,
}: {
  chunkId: string;
  blocked: boolean;
  unsupported: boolean;
  unapprovableFields: string[];
  admin: boolean;
  busy: boolean;
  locked: boolean;
  onApprove: (chunkId: string) => Promise<void>;
}): ReactElement {
  const triggerRef = useRef<HTMLSpanElement>(null);
  const disabled = unsupported || unapprovableFields.length > 0 || (blocked && !admin);
  const reason = unsupported
    ? 'The console cannot put this host in a network policy (for example an IP address), so the request cannot be approved.'
    : unapprovableFields.length > 0
      ? `The proposal carries ${unapprovableFields.join(', ')} — the console cannot represent them in a network policy, so the request cannot be approved.`
      : 'Only an administrator can approve a host blocked by the network policy.';
  const button = (
    <Button
      variant="primary"
      isDisabled={disabled || busy || locked}
      isLoading={busy}
      onClick={() => void onApprove(chunkId)}
    >
      Approve
    </Button>
  );
  if (!disabled) {
    return button;
  }
  return (
    <>
      {/* The trigger is a focusable wrapper (tabIndex={0}), not the disabled
          button: PF renders a disabled inner button with no focus path, which
          left the tooltip unreachable (the AgentAllowedHostsSection rule).
          The sibling-ref Tooltip is never child-cloning. */}
      <span
        ref={triggerRef}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the focusable wrapper is the only way keyboard users can reach the reason — PF renders a disabled inner button for a blocked or unsupported host, which has no focus path (the AgentAllowedHostsSection pattern).
        tabIndex={0}
      >
        {button}
      </span>
      <Tooltip triggerRef={triggerRef} content={reason} />
    </>
  );
}
