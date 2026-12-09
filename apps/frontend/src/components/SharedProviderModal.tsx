/**
 * Shared provider registration modal (#92) — the Administration page's
 * "Register provider" flow. The parent mounts it conditionally; the
 * instance list is fetched ONCE by the section's mount (via the modal's own
 * effect — one gateway read per open) and the modal picks from `available`
 * only (never a free-text provider name, D7). Each option is a gateway
 * provider INSTANCE — the submitted registry key — with its resolved
 * profile's facts; an instance whose type has no live profile stays listed
 * but unregistrable. Fields mirror the backend parser: the resolved
 * profile's endpoint hosts as checkboxes (start unchecked — the declared
 * hosts must be a subset, D3), an env-var picker over the profile's own
 * credential env vars, a display name, and a harness scope. No credential
 * value exists anywhere in this flow (invariant 3).
 */

import { ApiError } from '@agents-jukebox/client-logic/api';
import type { AvailableProviderProfile, Harness } from '@agents-jukebox/shared';
import { HARNESS_NAMES, platformEnvConflicts } from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  Checkbox,
  Form,
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  MenuToggle,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Select,
  SelectList,
  SelectOption,
  TextInput,
} from '@patternfly/react-core';
import { useEffect, useState } from 'react';
import { createSharedProvider, listAvailableProviderProfiles } from '../lib/adminApi';
import { validateSharedDisplayName } from '../lib/adminValidation';

export interface SharedProviderModalProps {
  onClose: () => void;
  /** The section closes the modal and reloads the list. */
  onSaved: () => void;
}

interface SharedProviderFormErrors {
  profile?: string;
  displayName?: string;
  hosts?: string;
  envVar?: string;
  form?: string;
}

export function SharedProviderModal({ onClose, onSaved }: SharedProviderModalProps) {
  const [available, setAvailable] = useState<AvailableProviderProfile[] | undefined>(undefined);
  const [availableError, setAvailableError] = useState<string | undefined>(undefined);
  const [providerName, setProviderName] = useState<string | undefined>(undefined);
  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [harness, setHarness] = useState<Harness | null>(null);
  const [isHarnessOpen, setIsHarnessOpen] = useState(false);
  const [selectedHosts, setSelectedHosts] = useState<readonly string[]>([]);
  const [envVar, setEnvVar] = useState<string | undefined>(undefined);
  const [isEnvOpen, setIsEnvOpen] = useState(false);
  const [errors, setErrors] = useState<SharedProviderFormErrors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const clearError = (key: keyof SharedProviderFormErrors): void => {
    setErrors((prev) => ({ ...prev, [key]: undefined, form: undefined }));
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger, not read in the body.
  useEffect(() => {
    let cancelled = false;
    const load = async (): Promise<void> => {
      try {
        const rows = await listAvailableProviderProfiles();
        if (!cancelled) {
          // Already-registered instances are not offered again; a listed
          // instance with no resolvable profile STAYS (unregistrable) so
          // the picker never silently hides a gateway provider.
          setAvailable(rows.filter((row) => !row.registered));
          setAvailableError(undefined);
        }
      } catch (err) {
        if (!cancelled) {
          setAvailableError(
            err instanceof ApiError ? err.message : 'Failed to load the gateway providers.',
          );
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const picked = available?.find((row) => row.providerName === providerName);
  // #342 — the picked env var's harness conflicts (warn only: registration
  // stays allowed, the attachment is what is refused).
  const conflictingHarnesses = envVar === undefined ? [] : platformEnvConflicts(envVar);

  const submit = async (): Promise<void> => {
    const next: SharedProviderFormErrors = {
      profile: providerName === undefined ? 'Pick a gateway provider.' : undefined,
      displayName: validateSharedDisplayName(displayName),
      hosts:
        picked !== undefined && selectedHosts.length === 0
          ? 'Select at least one of the profile\u2019s endpoint hosts.'
          : undefined,
      envVar:
        picked !== undefined && envVar === undefined
          ? 'Pick one of the profile\u2019s credential env vars.'
          : undefined,
    };
    if (Object.values(next).some((value) => value !== undefined) || picked === undefined) {
      setErrors(next);
      return;
    }
    setIsSubmitting(true);
    try {
      await createSharedProvider({
        // The instance name is the registry key (D1) — never the profile id.
        providerName: picked.providerName,
        displayName,
        harness,
        hosts: [...selectedHosts],
        envVar: envVar as string,
      });
      onSaved();
    } catch (err) {
      setErrors({
        form: err instanceof ApiError ? err.message : 'The shared provider could not be saved.',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Modal
      variant="medium"
      isOpen
      onClose={onClose}
      aria-labelledby="shared-provider-title"
      onEscapePress={() => {
        if (!isProfileOpen && !isEnvOpen && !isHarnessOpen) {
          onClose();
        }
      }}
    >
      <ModalHeader title="Register a shared provider" labelId="shared-provider-title" />
      <ModalBody>
        {errors.form && <Alert variant="danger" isInline isLiveRegion title={errors.form} />}
        {availableError !== undefined ? (
          <Alert
            variant="danger"
            isInline
            isLiveRegion
            title="Could not load the gateway providers"
            actionLinks={
              <Button variant="link" onClick={() => setReloadKey((k) => k + 1)}>
                Retry
              </Button>
            }
          >
            {availableError}
          </Alert>
        ) : (
          <Form
            id="shared-provider-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <FormGroup label="Provider" isRequired fieldId="shared-provider-profile">
              <Select
                isOpen={isProfileOpen}
                selected={providerName}
                onSelect={(_e, v) => {
                  setProviderName(v as string);
                  setIsProfileOpen(false);
                  // Reset the per-instance fields.
                  setSelectedHosts([]);
                  setEnvVar(undefined);
                  clearError('profile');
                  clearError('hosts');
                  clearError('envVar');
                }}
                onOpenChange={setIsProfileOpen}
                shouldFocusToggleOnSelect
                // The modal's FocusTrap only traps its own subtree; keep the
                // listbox inside it and Escape on the list (the
                // CreateAgentModal guards, verify-82-r1/r2).
                popperProps={{ appendTo: 'inline' }}
                toggle={(ref) => (
                  <MenuToggle
                    ref={ref}
                    id="shared-provider-profile"
                    isFullWidth
                    isExpanded={isProfileOpen}
                    status={errors.profile ? 'danger' : undefined}
                    aria-invalid={errors.profile !== undefined}
                    aria-describedby="shared-provider-profile-helper"
                    onClick={() => setIsProfileOpen((o) => !o)}
                  >
                    {picked
                      ? picked.profileFound
                        ? picked.displayName
                        : picked.providerName
                      : 'Select a provider'}
                  </MenuToggle>
                )}
              >
                <SelectList aria-label="Gateway providers">
                  {(available ?? []).map((row) => (
                    <SelectOption
                      key={row.providerName}
                      value={row.providerName}
                      // The registry key is the instance name — show it, not
                      // just the profile's display name (a renamed instance
                      // like `github` vs the `github-https` type).
                      description={
                        row.profileFound
                          ? row.providerName
                          : 'No live profile of this provider\u2019s type — registration is refused.'
                      }
                      isDisabled={!row.profileFound}
                    >
                      {row.profileFound ? row.displayName : row.providerName}
                    </SelectOption>
                  ))}
                </SelectList>
              </Select>
              <FormHelperText>
                <HelperText>
                  <HelperTextItem
                    id="shared-provider-profile-helper"
                    variant={errors.profile ? 'error' : undefined}
                  >
                    {errors.profile ??
                      (available === undefined
                        ? 'Loading the gateway providers…'
                        : available.length === 0
                          ? 'Every gateway provider is already registered.'
                          : 'Only unregistered providers are offered.')}
                  </HelperTextItem>
                </HelperText>
              </FormHelperText>
            </FormGroup>
            {picked !== undefined && (
              <>
                <FormGroup label="Endpoint hosts" isRequired fieldId="shared-provider-hosts">
                  {picked.hosts.map((host) => (
                    <Checkbox
                      key={host}
                      id={`shared-provider-host-${host}`}
                      label={host}
                      isChecked={selectedHosts.includes(host)}
                      onChange={(_e, checked) => {
                        setSelectedHosts((prev) =>
                          checked ? [...prev, host] : prev.filter((h) => h !== host),
                        );
                        clearError('hosts');
                      }}
                    />
                  ))}
                  <FormHelperText>
                    <HelperText>
                      <HelperTextItem variant={errors.hosts ? 'error' : undefined}>
                        {errors.hosts ??
                          'The exposed hosts — a subset of the profile\u2019s own endpoint hosts.'}
                      </HelperTextItem>
                    </HelperText>
                  </FormHelperText>
                </FormGroup>
                <FormGroup label="Credential env var" isRequired fieldId="shared-provider-envvar">
                  <Select
                    isOpen={isEnvOpen}
                    selected={envVar}
                    onSelect={(_e, v) => {
                      setEnvVar(v as string);
                      setIsEnvOpen(false);
                      clearError('envVar');
                    }}
                    onOpenChange={setIsEnvOpen}
                    shouldFocusToggleOnSelect
                    popperProps={{ appendTo: 'inline' }}
                    toggle={(ref) => (
                      // PF 6.6.1's MenuToggle has no aria-invalid handling
                      // (unlike TextInput's `validated`): set it manually,
                      // the profile-toggle precedent.
                      <MenuToggle
                        ref={ref}
                        id="shared-provider-envvar"
                        isFullWidth
                        isExpanded={isEnvOpen}
                        status={errors.envVar ? 'danger' : undefined}
                        aria-invalid={errors.envVar !== undefined}
                        aria-describedby="shared-provider-envvar-helper"
                        onClick={() => setIsEnvOpen((o) => !o)}
                      >
                        {envVar ?? 'Select an env var'}
                      </MenuToggle>
                    )}
                  >
                    <SelectList aria-label="Credential env vars">
                      {picked.envVars.map((name) => (
                        <SelectOption key={name} value={name}>
                          {name}
                        </SelectOption>
                      ))}
                    </SelectList>
                  </Select>
                  <FormHelperText>
                    <HelperText>
                      <HelperTextItem
                        id="shared-provider-envvar-helper"
                        variant={errors.envVar ? 'error' : undefined}
                      >
                        {errors.envVar ??
                          'The env-var NAME only — the value stays on the gateway (invariant 3).'}
                      </HelperTextItem>
                    </HelperText>
                  </FormHelperText>
                </FormGroup>
              </>
            )}
            <FormGroup label="Display name" isRequired fieldId="shared-provider-display-name">
              <TextInput
                id="shared-provider-display-name"
                isRequired
                value={displayName}
                validated={errors.displayName ? 'error' : 'default'}
                onChange={(_e, v) => {
                  setDisplayName(v);
                  clearError('displayName');
                }}
              />
              <FormHelperText>
                <HelperText>
                  <HelperTextItem variant={errors.displayName ? 'error' : undefined}>
                    {errors.displayName ?? 'What users see in the attach picker.'}
                  </HelperTextItem>
                </HelperText>
              </FormHelperText>
            </FormGroup>
            <FormGroup label="Harness" fieldId="shared-provider-harness">
              <Select
                isOpen={isHarnessOpen}
                selected={harness}
                onSelect={(_e, v) => {
                  setHarness(v === 'any' ? null : (v as Harness));
                  setIsHarnessOpen(false);
                }}
                onOpenChange={setIsHarnessOpen}
                shouldFocusToggleOnSelect
                popperProps={{ appendTo: 'inline' }}
                toggle={(ref) => (
                  <MenuToggle
                    ref={ref}
                    id="shared-provider-harness"
                    isFullWidth
                    isExpanded={isHarnessOpen}
                    onClick={() => setIsHarnessOpen((o) => !o)}
                  >
                    {harness ?? 'Any harness'}
                  </MenuToggle>
                )}
              >
                <SelectList aria-label="Harness scope">
                  <SelectOption value="any">Any harness</SelectOption>
                  {HARNESS_NAMES.map((key) => (
                    <SelectOption key={key} value={key}>
                      {key}
                    </SelectOption>
                  ))}
                </SelectList>
              </Select>
              <FormHelperText>
                <HelperText>
                  <HelperTextItem>
                    Restrict the provider to one harness, or leave it open to all.
                  </HelperTextItem>
                </HelperText>
              </FormHelperText>
            </FormGroup>
            {conflictingHarnesses.length > 0 && (
              <Alert
                variant="warning"
                isInline
                isLiveRegion
                title="This env var collides with a platform provider"
              >
                An agent of {conflictingHarnesses.join(', ')} cannot attach this provider: its
                platform provider already supplies {envVar}. Registration is allowed; attaching it
                to such an agent is refused.
              </Alert>
            )}
          </Form>
        )}
      </ModalBody>
      <ModalFooter>
        <Button
          type="submit"
          form="shared-provider-form"
          variant="primary"
          isLoading={isSubmitting}
          isDisabled={isSubmitting || availableError !== undefined}
        >
          Register
        </Button>
        <Button variant="link" onClick={onClose}>
          Cancel
        </Button>
      </ModalFooter>
    </Modal>
  );
}
