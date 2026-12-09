/**
 * Edit (rename) agent modal (#82) — owner/admin only. Reuses
 * `AgentIdentityFields`; harness and storage stay immutable in the API.
 */

import {
  type AgentFormErrors,
  mapAgentFormError,
  updateAgent,
} from '@agents-jukebox/client-logic/agentApi';
import {
  validateAgentDescription,
  validateAgentName,
} from '@agents-jukebox/client-logic/agentValidation';
import type { AgentDetail, UpdateAgentRequest } from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  Form,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
} from '@patternfly/react-core';
import { useState } from 'react';
import { AgentIdentityFields } from './AgentIdentityFields';

export interface EditAgentModalProps {
  agent: AgentDetail;
  onClose: () => void;
  onSaved: (agent: AgentDetail) => void;
}

export function EditAgentModal({ agent, onClose, onSaved }: EditAgentModalProps) {
  const [name, setName] = useState(agent.name);
  const [description, setDescription] = useState(agent.description);
  const [errors, setErrors] = useState<AgentFormErrors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  const patch: UpdateAgentRequest = {};
  if (name !== agent.name) {
    patch.name = name;
  }
  if (description !== agent.description) {
    patch.description = description;
  }
  const isUnchanged = Object.keys(patch).length === 0;

  const submit = async (): Promise<void> => {
    if (isUnchanged) {
      return;
    }
    const next: AgentFormErrors = {};
    if (patch.name !== undefined) {
      next.name = validateAgentName(patch.name);
    }
    if (patch.description !== undefined) {
      next.description = validateAgentDescription(patch.description);
    }
    if (next.name || next.description) {
      setErrors(next);
      return;
    }
    setIsSubmitting(true);
    try {
      const updated = await updateAgent(agent.id, patch);
      onSaved(updated);
    } catch (err) {
      setErrors(mapAgentFormError(err));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Modal
      variant="medium"
      isOpen
      onClose={onClose}
      aria-labelledby="edit-agent-title"
      elementToFocus="#edit-agent-name"
    >
      <ModalHeader title="Edit agent" labelId="edit-agent-title" />
      <ModalBody>
        {errors.form && <Alert variant="danger" isInline isLiveRegion title={errors.form} />}
        <Form
          id="edit-agent-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <AgentIdentityFields
            idPrefix="edit-agent"
            name={name}
            description={description}
            nameError={errors.name}
            descriptionError={errors.description}
            onNameChange={(v) => {
              setName(v);
              setErrors((prev) => ({ ...prev, name: undefined, form: undefined }));
            }}
            onDescriptionChange={(v) => {
              setDescription(v);
              setErrors((prev) => ({ ...prev, description: undefined, form: undefined }));
            }}
          />
        </Form>
      </ModalBody>
      <ModalFooter>
        <Button
          type="submit"
          form="edit-agent-form"
          variant="primary"
          isLoading={isSubmitting}
          isDisabled={isUnchanged || isSubmitting}
        >
          Save
        </Button>
        <Button variant="link" onClick={onClose}>
          Cancel
        </Button>
      </ModalFooter>
    </Modal>
  );
}
