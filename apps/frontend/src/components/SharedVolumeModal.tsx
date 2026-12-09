/**
 * Shared volume registration modal (#92) — the Administration page's
 * "Register volume" flow. `pvcName` becomes the `/sandbox/shared/<name>`
 * mount suffix (D1), so it is validated client-side against the agent-name
 * pattern before the POST; the server re-checks it plus the PVC's
 * admission labels, ReadWriteMany and the agent-label refusal (D3). No
 * credential value is involved (invariant 3).
 */

import { AGENT_DESCRIPTION_MAX_LENGTH } from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  Form,
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  TextArea,
  TextInput,
} from '@patternfly/react-core';
import { useState } from 'react';
import { createSharedVolume } from '../lib/adminApi';
import { validateSharedDisplayName, validateSharedVolumeName } from '../lib/adminValidation';
import { ApiError } from '@agents-jukebox/client-logic/api';

export interface SharedVolumeModalProps {
  onClose: () => void;
  /** The section closes the modal and reloads the list. */
  onSaved: () => void;
}

interface SharedVolumeFormErrors {
  pvcName?: string;
  displayName?: string;
  description?: string;
  form?: string;
}

export function SharedVolumeModal({ onClose, onSaved }: SharedVolumeModalProps) {
  const [pvcName, setPvcName] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [description, setDescription] = useState('');
  const [errors, setErrors] = useState<SharedVolumeFormErrors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  const clearError = (key: keyof SharedVolumeFormErrors): void => {
    setErrors((prev) => ({ ...prev, [key]: undefined, form: undefined }));
  };

  const submit = async (): Promise<void> => {
    const next: SharedVolumeFormErrors = {
      pvcName: validateSharedVolumeName(pvcName),
      displayName: validateSharedDisplayName(displayName),
      description:
        description.length > AGENT_DESCRIPTION_MAX_LENGTH
          ? `Use at most ${AGENT_DESCRIPTION_MAX_LENGTH} characters.`
          : undefined,
    };
    if (Object.values(next).some((value) => value !== undefined)) {
      setErrors(next);
      return;
    }
    setIsSubmitting(true);
    try {
      await createSharedVolume({
        pvcName,
        displayName,
        description: description === '' ? undefined : description,
      });
      onSaved();
    } catch (err) {
      setErrors({
        form: err instanceof ApiError ? err.message : 'The shared volume could not be saved.',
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
      aria-labelledby="shared-volume-title"
      elementToFocus="#shared-volume-pvc-name"
    >
      <ModalHeader title="Register a shared volume" labelId="shared-volume-title" />
      <ModalBody>
        {errors.form && <Alert variant="danger" isInline isLiveRegion title={errors.form} />}
        <Form
          id="shared-volume-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <FormGroup label="PVC name" isRequired fieldId="shared-volume-pvc-name">
            <TextInput
              id="shared-volume-pvc-name"
              isRequired
              value={pvcName}
              validated={errors.pvcName ? 'error' : 'default'}
              onChange={(_e, v) => {
                setPvcName(v);
                clearError('pvcName');
              }}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem variant={errors.pvcName ? 'error' : undefined}>
                  {errors.pvcName ??
                    'An existing PVC in the sandbox namespace carrying the openshell.ai/sandbox-attachable and workspace labels, allowing ReadWriteMany and not agent-owned; this name becomes the /sandbox/shared/<name> mount suffix.'}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Display name" isRequired fieldId="shared-volume-display-name">
            <TextInput
              id="shared-volume-display-name"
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
                  {errors.displayName ?? 'What users see in the create modal.'}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
          <FormGroup label="Description" fieldId="shared-volume-description">
            <TextArea
              id="shared-volume-description"
              value={description}
              validated={errors.description ? 'error' : 'default'}
              onChange={(_e, v) => {
                setDescription(v);
                clearError('description');
              }}
              rows={2}
            />
            <FormHelperText>
              <HelperText>
                <HelperTextItem variant={errors.description ? 'error' : undefined}>
                  {errors.description ?? 'Optional; shown in the create modal.'}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </FormGroup>
        </Form>
      </ModalBody>
      <ModalFooter>
        <Button
          type="submit"
          form="shared-volume-form"
          variant="primary"
          isLoading={isSubmitting}
          isDisabled={isSubmitting}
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
