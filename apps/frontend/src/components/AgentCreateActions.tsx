/**
 * Agent creation actions (#380) — one component for the page header and the
 * empty state. With the Record Store address configured (and validated) the
 * primary action links to it in a new tab and manual creation becomes the
 * secondary "Create manually"; unset, the primary is today's "Create agent".
 * "Create from file" is always available. The #189 cap disables the manual
 * paths (and only those) with the sibling-ref tooltip pattern.
 */
import { Button, Flex, Tooltip } from '@patternfly/react-core';
import ExternalLinkAltIcon from '@patternfly/react-icons/dist/esm/icons/external-link-alt-icon';
import FileImportIcon from '@patternfly/react-icons/dist/esm/icons/file-import-icon';
import PlusCircleIcon from '@patternfly/react-icons/dist/esm/icons/plus-circle-icon';
import type { RefObject } from 'react';
import { isAbsoluteHttpUrl } from '../lib/externalUrl';

export interface AgentCreateActionsProps {
  recordStoreUrl?: string;
  atAgentCap: boolean;
  /** The positive agent cap; `undefined` = no cap to hint about (admins
   *  pass nothing, and `0` means no cap). */
  capLimit?: number;
  manualButtonRef: RefObject<HTMLButtonElement | null>;
  onManualCreate: () => void;
  onFromFile: () => void;
  /** Empty-state spacing only. */
  inline?: boolean;
}

export function AgentCreateActions({
  recordStoreUrl,
  atAgentCap,
  capLimit,
  manualButtonRef,
  onManualCreate,
  onFromFile,
  inline = false,
}: AgentCreateActionsProps) {
  const linkUrl =
    recordStoreUrl !== undefined && isAbsoluteHttpUrl(recordStoreUrl) ? recordStoreUrl : undefined;
  return (
    <Flex
      gap={{ default: 'gapSm' }}
      alignItems={{ default: 'alignItemsCenter' }}
      flexWrap={{ default: inline ? 'wrap' : 'nowrap' }}
    >
      {linkUrl !== undefined && (
        <Button
          component="a"
          href={linkUrl}
          target="_blank"
          rel="noopener noreferrer"
          variant="primary"
          icon={<ExternalLinkAltIcon />}
        >
          New agent
        </Button>
      )}
      <Button
        ref={manualButtonRef}
        variant={linkUrl !== undefined ? 'secondary' : 'primary'}
        icon={linkUrl === undefined ? <PlusCircleIcon /> : undefined}
        isAriaDisabled={atAgentCap}
        onClick={onManualCreate}
      >
        {linkUrl !== undefined ? 'Create manually' : 'Create agent'}
      </Button>
      <Button
        variant="secondary"
        icon={<FileImportIcon />}
        isAriaDisabled={atAgentCap}
        onClick={onFromFile}
      >
        Create from file
      </Button>
      {/* #189 — the cap hint stays a sibling targeting the manual button, so
          the Record Store link (not capped) is never described by it. Mounted
          from the first commit with an inert trigger until the cap is
          reached: a later mount could not hook an already-mounted ref. */}
      {capLimit !== undefined && (
        <Tooltip
          triggerRef={manualButtonRef}
          trigger={atAgentCap ? 'mouseenter focus' : 'manual'}
          content={`At your ${capLimit}-agent limit. Delete an agent to create another.`}
        />
      )}
    </Flex>
  );
}
