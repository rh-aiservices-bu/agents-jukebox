/**
 * Shared providers section (#92) — one agent's attached shared providers in
 * the Configuration tab. Verbatim `AgentCredentialsSection` structure:
 * own-data effect, `canManage`-gated actions (presentation-only gating —
 * the backend enforces), the attach picker writes the replace-set and the
 * PUT bumps `configVersion`, so `onChanged` re-reads the saved config and
 * the tab's restart banner re-renders (D7). A chip's remove and an attach
 * both PUT the full new set.
 */

import {
  getAgentSharedProviders,
  putAgentSharedProviders,
  SHARED_PROVIDER_GONE_MESSAGE,
  SHARED_PROVIDER_MISMATCH_MESSAGE,
  UNEXPECTED_ERROR_MESSAGE,
} from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import type { SharedProviderSummary } from '@agents-jukebox/shared';
import {
  Alert,
  Bullseye,
  Button,
  Card,
  CardBody,
  CardFooter,
  CardHeader,
  CardTitle,
  Content,
  ContentVariants,
  Flex,
  Label,
  MenuToggle,
  Select,
  SelectList,
  SelectOption,
  Spinner,
} from '@patternfly/react-core';
import { useEffect, useState } from 'react';

export interface AgentSharedProvidersSectionProps {
  agentId: string;
  canManage: boolean;
  /** Fired after a successful attach/detach: the PUT bumps `configVersion`
   *  server-side, so the tab's restart banner can go stale. */
  onChanged?: () => void;
}

function mapSharedProviderError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'shared_provider_harness_mismatch') {
      return SHARED_PROVIDER_MISMATCH_MESSAGE;
    }
    if (err.code === 'shared_provider_not_registered') {
      return SHARED_PROVIDER_GONE_MESSAGE;
    }
    return err.message;
  }
  return UNEXPECTED_ERROR_MESSAGE;
}

export function AgentSharedProvidersSection({
  agentId,
  canManage,
  onChanged,
}: AgentSharedProvidersSectionProps) {
  const [attached, setAttached] = useState<SharedProviderSummary[] | undefined>(undefined);
  const [available, setAvailable] = useState<SharedProviderSummary[]>([]);
  const [listError, setListError] = useState<string | undefined>(undefined);
  const [actionError, setActionError] = useState<string | undefined>(undefined);
  const [isPickerOpen, setIsPickerOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    setListError(undefined);
    const load = async (): Promise<void> => {
      try {
        const response = await getAgentSharedProviders(agentId);
        if (!cancelled) {
          setAttached(response.attached);
          setAvailable(response.available);
        }
      } catch (err) {
        if (!cancelled) {
          setListError(
            err instanceof ApiError ? err.message : 'Failed to load the shared providers.',
          );
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [agentId, reloadKey]);

  const refresh = (): void => {
    setReloadKey((k) => k + 1);
  };

  const replaceSet = async (providerNames: string[]): Promise<void> => {
    setIsSubmitting(true);
    setActionError(undefined);
    try {
      const response = await putAgentSharedProviders(agentId, providerNames);
      setAttached(response.attached);
      setAvailable(response.available);
      onChanged?.();
    } catch (err) {
      setActionError(mapSharedProviderError(err));
      refresh();
    } finally {
      setIsSubmitting(false);
    }
  };

  if (listError !== undefined) {
    return (
      <Card aria-label="Shared providers">
        <CardHeader>
          <CardTitle>Shared providers</CardTitle>
        </CardHeader>
        <CardBody>
          <Alert
            variant="danger"
            isInline
            isLiveRegion
            title="Could not load the shared providers"
            actionLinks={
              <Button variant="link" onClick={refresh}>
                Retry
              </Button>
            }
          >
            {listError}
          </Alert>
        </CardBody>
      </Card>
    );
  }

  if (attached === undefined) {
    return (
      <Bullseye>
        <Spinner aria-label="Loading shared providers" />
      </Bullseye>
    );
  }

  const attachedNames = attached.map((provider) => provider.providerName);

  return (
    <Card aria-label="Shared providers">
      <CardHeader>
        <CardTitle>Shared providers</CardTitle>
      </CardHeader>
      <CardBody>
        <Content component={ContentVariants.small}>
          Providers an administrator registered for this agent's harness. The credential value never
          passes through the console — the sandbox references the provider by name.
        </Content>
        {actionError && <Alert variant="danger" isInline isLiveRegion title={actionError} />}
        {attached.length === 0 ? (
          <Content component={ContentVariants.small}>
            No shared providers are attached to this agent.
          </Content>
        ) : (
          <Flex gap={{ default: 'gapXs' }} flexWrap={{ default: 'wrap' }}>
            {attached.map((provider) => (
              <Label
                key={provider.providerName}
                color="blue"
                onClose={
                  canManage && !isSubmitting
                    ? () =>
                        void replaceSet(
                          attachedNames.filter((name) => name !== provider.providerName),
                        )
                    : undefined
                }
              >
                {provider.displayName}
              </Label>
            ))}
          </Flex>
        )}
      </CardBody>
      {canManage && (
        <CardFooter>
          <Select
            isOpen={isPickerOpen}
            selected={undefined}
            onSelect={(_e, v) => {
              setIsPickerOpen(false);
              void replaceSet([...attachedNames, v as string]);
            }}
            onOpenChange={setIsPickerOpen}
            shouldFocusToggleOnSelect
            popperProps={{ appendTo: 'inline' }}
            toggle={(ref) => (
              <MenuToggle
                ref={ref}
                id="agent-shared-provider-attach"
                isExpanded={isPickerOpen}
                isDisabled={isSubmitting}
                onClick={() => setIsPickerOpen((o) => !o)}
              >
                Attach a shared provider
              </MenuToggle>
            )}
          >
            <SelectList aria-label="Available shared providers">
              {available.length === 0 ? (
                <SelectOption isDisabled value="none">
                  No more shared providers are available for this harness
                </SelectOption>
              ) : (
                available.map((provider) => (
                  <SelectOption key={provider.providerName} value={provider.providerName}>
                    {provider.displayName}
                  </SelectOption>
                ))
              )}
            </SelectList>
          </Select>
        </CardFooter>
      )}
    </Card>
  );
}
