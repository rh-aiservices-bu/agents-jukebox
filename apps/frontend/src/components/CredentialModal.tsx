/**
 * Add/replace credential modal (#89). The parent mounts it conditionally
 * (`{modal && <CredentialModal …/>}`), so state resets on every open.
 * Rotation = delete + create (no in-place update exists). The value lives
 * only in the `value` state and the POST body (invariant 3): never
 * rendered, never pre-filled, cleared on success and on close.
 */

import {
  type CredentialErrors,
  createAgentCredential,
  deleteAgentCredential,
  mapCredentialError,
} from '@agents-jukebox/client-logic/agentApi';
import {
  validateConfigHost,
  validateConnectionCredentialName,
  validateCredentialEnvVar,
  validateCredentialHosts,
  validateCredentialName,
  validateCredentialValue,
} from '@agents-jukebox/client-logic/agentValidation';
import { ApiError } from '@agents-jukebox/client-logic/api';
import type { AgentCredential, CreateCredentialRequest } from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  Form,
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  Label,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  TextInput,
} from '@patternfly/react-core';
import PlusCircleIcon from '@patternfly/react-icons/dist/esm/icons/plus-circle-icon';
import { useState } from 'react';

export type CredentialModalMode =
  | {
      kind: 'add';
      /** #369 — the setup page's connection id: the credential name is
       *  prefilled with it and read-only (the documented convention). */
      fixedName?: string;
      /** #455 — the declared user connection this credential satisfies; the
       *  setup computation then matches it by id, not by name. */
      connectionId?: string;
    }
  | { kind: 'replace'; credential: AgentCredential };

// Replace-mode 409 recovery: the name is read-only there, so the user needs a
// way forward rather than a field error they cannot edit.
export const REPLACE_CONFLICT_MESSAGE =
  'This credential already exists again — close and reload the list to see its current state.';

export interface CredentialModalProps {
  agentId: string;
  mode: CredentialModalMode;
  onClose: () => void;
  /** The section closes the modal + refreshes the list. */
  onSaved: () => void;
}

export function CredentialModal({ agentId, mode, onClose, onSaved }: CredentialModalProps) {
  const isReplace = mode.kind === 'replace';
  const existing = isReplace ? mode.credential : undefined;
  const fixedName = mode.kind === 'add' ? mode.fixedName : undefined;
  // #455 — rotation must keep the link: replace mode re-creates the row from
  // the existing credential's fields, and a dropped connectionId would reopen
  // the setup entry it satisfied.
  const linkedConnectionId = mode.kind === 'add' ? mode.connectionId : existing?.connectionId;
  const nameLocked = isReplace || fixedName !== undefined;
  const [name, setName] = useState(existing?.name ?? fixedName ?? '');
  const [envVar, setEnvVar] = useState(existing?.envVar ?? '');
  const [hosts, setHosts] = useState<string[]>(existing?.hosts ?? []);
  const [hostValue, setHostValue] = useState('');
  // Never pre-filled — empty in both modes (invariant 3).
  const [value, setValue] = useState('');
  const [errors, setErrors] = useState<CredentialErrors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  // The POST failure after a successful DELETE — the modal stays open with
  // the fields intact so the user can retry.
  const [recreateFailed, setRecreateFailed] = useState(false);
  // Named separately from `errors.form`: the conflict outlives a field edit
  // (`clearError` wipes `form`), and only a new submit or a close ends it.
  const [recreateConflict, setRecreateConflict] = useState(false);

  const close = (): void => {
    // Cleared on close (invariant 3) — the state dies with the unmount,
    // but the guard keeps the contract explicit.
    setValue('');
    setRecreateConflict(false);
    onClose();
  };

  const addHost = (): void => {
    const err = validateConfigHost(hostValue.trim(), hosts);
    if (err) {
      setErrors((prev) => ({ ...prev, hosts: err }));
      return;
    }
    setHosts((prev) => [...prev, hostValue.trim().toLowerCase()]);
    setHostValue('');
  };

  const removeHost = (host: string): void => {
    setHosts((prev) => prev.filter((h) => h !== host));
  };

  const submit = async (): Promise<void> => {
    const next: CredentialErrors = {
      // #369 r4 — a fixed (setup-page) name is a declared connection id and
      // follows the offering schema's id pattern; user-chosen names keep the
      // regular rules.
      name:
        fixedName !== undefined
          ? validateConnectionCredentialName(name)
          : validateCredentialName(name),
      envVar: validateCredentialEnvVar(envVar),
      hosts: validateCredentialHosts(hosts),
      value: validateCredentialValue(value),
    };
    if (next.name || next.envVar || next.hosts || next.value) {
      setErrors(next);
      return;
    }
    const body: CreateCredentialRequest = {
      name,
      envVar,
      hosts,
      value,
      ...(linkedConnectionId !== undefined ? { connectionId: linkedConnectionId } : {}),
    };
    setIsSubmitting(true);
    setRecreateFailed(false);
    setRecreateConflict(false);
    try {
      if (isReplace && existing) {
        // Rotation = delete + create. The DELETE's 404 is not an error
        // (another admin removed it; re-creating is the intent).
        try {
          await deleteAgentCredential(agentId, existing.id);
        } catch (err) {
          if (!(err instanceof ApiError && err.code === 'credential_not_found')) {
            setErrors(mapCredentialError(err));
            return;
          }
        }
        try {
          await createAgentCredential(agentId, body);
        } catch (err) {
          // The credential was removed but could not be re-created — keep
          // the modal open, fields intact, so a retry re-runs DELETE→POST
          // (the now-404 DELETE is skipped by the same rule).
          setRecreateFailed(true);
          setValue('');
          // A 409 means the name exists again (the earlier POST landed but its
          // reply was lost, or another admin re-created it). The name field is
          // read-only in replace mode, so a field error would be a dead end.
          if (err instanceof ApiError && err.code === 'credential_name_taken') {
            setRecreateConflict(true);
            setErrors({ form: REPLACE_CONFLICT_MESSAGE });
          } else {
            setErrors(mapCredentialError(err));
          }
          return;
        }
      } else {
        await createAgentCredential(agentId, body);
      }
      // Cleared on success (invariant 3) before the parent unmounts the
      // modal — the sentinel disappears from the DOM with it.
      setValue('');
      onSaved();
    } catch (err) {
      setErrors(mapCredentialError(err));
    } finally {
      setIsSubmitting(false);
    }
  };

  const clearError = (key: keyof CredentialErrors) => {
    setErrors((prev) => ({ ...prev, [key]: undefined, form: undefined }));
  };

  return (
    <Modal
      variant="medium"
      isOpen
      onClose={close}
      aria-labelledby="credential-modal-title"
      elementToFocus="#credential-name"
      onEscapePress={close}
    >
      <ModalHeader
        title={isReplace ? `Replace credential ${existing?.name ?? ''}` : 'Add credential'}
        labelId="credential-modal-title"
      />
      <ModalBody>
        {errors.form && !recreateConflict && (
          <Alert variant="danger" isInline isLiveRegion title={errors.form} />
        )}
        {recreateFailed && (
          <Alert
            variant="danger"
            isInline
            isLiveRegion
            title={
              recreateConflict
                ? 'The credential already exists again.'
                : 'The credential was removed but could not be re-created — add it again.'
            }
            actionLinks={
              <Button variant="link" onClick={close}>
                Close and reload
              </Button>
            }
          >
            {recreateConflict ? REPLACE_CONFLICT_MESSAGE : undefined}
          </Alert>
        )}
        <Form
          id="credential-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <FormGroup label="Name" isRequired fieldId="credential-name">
            <TextInput
              id="credential-name"
              isRequired
              value={name}
              readOnlyVariant={nameLocked ? 'default' : undefined}
              aria-describedby="credential-name-helper"
              validated={errors.name ? 'error' : 'default'}
              onChange={(_e, v) => {
                setName(v);
                clearError('name');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="credential-name-helper"
                  variant={errors.name ? 'error' : undefined}
                >
                  {errors.name ??
                    'Lowercase letters, digits, ".", "_" and "-"; up to 63 characters.'}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Environment variable" isRequired fieldId="credential-env-var">
            <TextInput
              id="credential-env-var"
              isRequired
              value={envVar}
              aria-describedby="credential-env-var-helper"
              placeholder="MY_MAAS_KEY"
              validated={errors.envVar ? 'error' : 'default'}
              onChange={(_e, v) => {
                setEnvVar(v);
                clearError('envVar');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="credential-env-var-helper"
                  variant={errors.envVar ? 'error' : undefined}
                >
                  {errors.envVar ?? 'The name the harness reads the value from.'}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Authorized hosts" isRequired fieldId="credential-host-input">
            <div>
              {hosts.map((host) => (
                <Label
                  key={host}
                  isCompact
                  onClose={() => removeHost(host)}
                  closeBtnAriaLabel={`Remove ${host}`}
                >
                  {host}
                </Label>
              ))}
            </div>
            <TextInput
              id="credential-host-input"
              value={hostValue}
              aria-label="Add an authorized host"
              aria-describedby="credential-hosts-helper"
              placeholder="api.example.com"
              validated={errors.hosts ? 'error' : 'default'}
              onChange={(_e, v) => {
                setHostValue(v);
                setErrors((prev) => ({ ...prev, hosts: undefined, form: undefined }));
              }}
            />
            <Button type="button" variant="secondary" icon={<PlusCircleIcon />} onClick={addHost}>
              Add host
            </Button>
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="credential-hosts-helper"
                  variant={errors.hosts ? 'error' : undefined}
                >
                  {errors.hosts ?? 'Exact hostnames the credential may be used against.'}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Value" isRequired fieldId="credential-value">
            <TextInput
              id="credential-value"
              isRequired
              type="password"
              autoComplete="new-password"
              value={value}
              aria-describedby="credential-value-helper"
              validated={errors.value ? 'error' : 'default'}
              onChange={(_e, v) => {
                setValue(v);
                clearError('value');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="credential-value-helper"
                  variant={errors.value ? 'error' : undefined}
                >
                  {errors.value ??
                    'Relayed once to the sandbox, referenced by name afterwards — never stored or shown again.'}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
        </Form>
      </ModalBody>
      <ModalFooter>
        <Button
          type="submit"
          form="credential-form"
          variant="primary"
          isLoading={isSubmitting}
          isDisabled={isSubmitting}
        >
          {isReplace ? 'Replace' : 'Add'}
        </Button>
        <Button variant="link" onClick={close}>
          Cancel
        </Button>
      </ModalFooter>
    </Modal>
  );
}
