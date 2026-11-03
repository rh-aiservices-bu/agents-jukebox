/**
 * Allowed-websites section (#89): the harness baseline chips (read-only,
 * from #86's effective-policy route), the agent's own hosts (removable)
 * and the add form. A host the administrator policy blocks renders
 * disabled with a tooltip and a blocked accessible name; adding a blocked
 * host is allowed (the user may not know yet — the backend is the gate).
 */
import type { EffectiveNetworkHost, Harness } from '@agents-jukebox/shared';
import {
  Button,
  Form,
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  Label,
  LabelGroup,
  TextInput,
  Tooltip,
} from '@patternfly/react-core';
import PlusCircleIcon from '@patternfly/react-icons/dist/esm/icons/plus-circle-icon';
import { useRef, useState } from 'react';
import { validateConfigHost } from '../lib/agentValidation';

export interface AgentAllowedHostsSectionProps {
  harness: Harness;
  draftHosts: string[];
  onDraftHostsChange: (hosts: string[]) => void;
  /** `policy?.network.hosts` — undefined on a policy failure (the section
   *  renders the agent's own hosts regardless). */
  effectiveHosts: readonly EffectiveNetworkHost[] | undefined;
  policyError: boolean;
  canManage: boolean;
}

function isBlocked(
  host: string,
  effectiveHosts: readonly EffectiveNetworkHost[] | undefined,
): boolean {
  return effectiveHosts?.some((h) => h.host === host && h.blockedByAdmin) ?? false;
}

function BlockedHostLabel({ host, onRemove }: { host: string; onRemove?: () => void }) {
  // The trigger is a focusable wrapper, not the label: the blocked label is
  // `isDisabled` + clickable, so PF renders a disabled inner <button> — no
  // pointer events reach the span and there is no focus path, which left the
  // tooltip unreachable. `tabIndex={0}` gives keyboard users the same reason
  // the hover path shows; the blocked `aria-label` on the Label stays the
  // primary (screen-reader) affordance.
  const triggerRef = useRef<HTMLSpanElement>(null);
  return (
    <>
      <span
        ref={triggerRef}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the focusable wrapper is the only way keyboard users can reach the reason — PF renders a disabled inner button for a blocked label, which has no focus path.
        tabIndex={0}
      >
        <Label
          isCompact
          // A `Label` renders the `pf-m-disabled` modifier only on a
          // clickable label — the no-op onClick is required for the disabled
          // styling (Label.js `isClickableDisabled`).
          isDisabled
          onClick={() => {}}
          onClose={onRemove}
          closeBtnAriaLabel={onRemove ? `Remove ${host}` : undefined}
          // PF disables the close Button whenever the label is
          // clickable-disabled (`isClickableDisabled`, Label.js). `closeBtnProps`
          // is spread after that flag, so re-enabling it here keeps a blocked
          // host the user added removable (baseline chips pass no onClose).
          closeBtnProps={onRemove ? { isDisabled: false } : undefined}
          aria-label={`${host} — blocked by administrator policy`}
        >
          {host}
        </Label>
      </span>
      {/* Sibling-ref Tooltip, never child-cloning (a child-cloning Tooltip
          remounts its trigger and breaks focus). */}
      <Tooltip triggerRef={triggerRef} content={`${host} is blocked by administrator policy`} />
    </>
  );
}

export function AgentAllowedHostsSection({
  harness,
  draftHosts,
  onDraftHostsChange,
  effectiveHosts,
  policyError,
  canManage,
}: AgentAllowedHostsSectionProps) {
  const [value, setValue] = useState('');
  const [hostError, setHostError] = useState<string | undefined>(undefined);

  const add = (): void => {
    const err = validateConfigHost(value.trim(), draftHosts);
    if (err) {
      setHostError(err);
      return;
    }
    const normalized = value.trim().toLowerCase();
    onDraftHostsChange([...draftHosts, normalized]);
    setValue('');
  };

  const remove = (host: string): void => {
    onDraftHostsChange(draftHosts.filter((h) => h !== host));
  };

  const baselineHosts = effectiveHosts?.filter((h) => h.sources.includes('baseline')) ?? [];

  return (
    <>
      {!policyError && effectiveHosts !== undefined && (
        <LabelGroup
          categoryName={`Included by the ${harness} harness`}
          numLabels={baselineHosts.length}
          isCompact
        >
          {baselineHosts.map((h) =>
            h.blockedByAdmin ? (
              <BlockedHostLabel key={h.host} host={h.host} />
            ) : (
              <Label key={h.host} isCompact>
                {h.host}
              </Label>
            ),
          )}
        </LabelGroup>
      )}
      <LabelGroup categoryName="Added by you" numLabels={draftHosts.length} isCompact>
        {draftHosts.map((host) => (
          <span key={host}>
            {/* Removal is a management action: a shared user's draft is local
                and Save is hidden, so the close button would be a dead control
                (shared users read-only). */}
            {isBlocked(host, effectiveHosts) ? (
              <BlockedHostLabel
                host={host}
                onRemove={canManage ? () => remove(host) : undefined}
              />
            ) : (
              <Label
                isCompact
                onClose={canManage ? () => remove(host) : undefined}
                closeBtnAriaLabel={canManage ? `Remove ${host}` : undefined}
              >
                {host}
              </Label>
            )}
          </span>
        ))}
      </LabelGroup>
      {canManage && (
        <Form
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <FormGroup label="Add a website" fieldId="config-host-input">
            <TextInput
              id="config-host-input"
              value={value}
              aria-label="Add a website"
              aria-describedby="config-host-helper"
              validated={hostError ? 'error' : 'default'}
              onChange={(_e, v) => {
                setValue(v);
                setHostError(undefined);
              }}
            />
            <Button type="submit" variant="secondary" icon={<PlusCircleIcon />}>
              Add
            </Button>
            <FormHelperText>
              <HelperText>
                <HelperTextItem id="config-host-helper" variant={hostError ? 'error' : undefined}>
                  {hostError ??
                    'Exact hostnames only — the sandbox policy cannot represent wildcards.'}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
        </Form>
      )}
    </>
  );
}
