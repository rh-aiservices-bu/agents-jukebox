/**
 * Shared presentation for pending network requests (#111, extracted for
 * #360). The endpoint text and the advisor copy live in
 * `@agents-jukebox/client-logic/networkRequestView`; this module keeps the
 * PatternFly parts — the post-decision `Alert` and the Approve button with
 * its sibling-ref tooltip — so the Configuration tab and the chat render
 * the same "live now" / "recorded but advisory" distinction and the same
 * disabled states. Nothing here decides authorization: `admin` is the
 * session flag and the backend refuses on every call (invariant 8).
 */
import {
  ADVISOR_APPROVED_NOTE,
  approvedLiveNote,
  approveGate,
} from '@agents-jukebox/client-logic/networkRequestView';
import type { NetworkRequestDecided } from '@agents-jukebox/shared';
import { Alert, Button, Tooltip } from '@patternfly/react-core';
import { type ReactElement, useRef } from 'react';

export function NetworkDecisionNote({ note }: { note: NetworkRequestDecided }): ReactElement {
  return (
    <Alert
      variant="info"
      isInline
      isLiveRegion
      title={note.origin === 'advisor' ? 'Advisory proposal note' : 'Network policy note'}
    >
      {note.origin === 'advisor' ? ADVISOR_APPROVED_NOTE : approvedLiveNote(note.blockedHosts)}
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
  const gate = approveGate(
    { blockedByPolicy: blocked, unsupported, unapprovableFields },
    admin,
  );
  const disabled = gate.disabled;
  const reason = gate.reason ?? '';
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
