/**
 * Delete-agent confirmation modal (#82). Exemplar: sardeenz
 * `ModelTable.tsx`.
 */

import {
  deleteAgent,
  mapAgentFormError,
  UNEXPECTED_ERROR_MESSAGE,
} from '@agents-jukebox/client-logic/agentApi';
import { ApiError } from '@agents-jukebox/client-logic/api';
import type { AgentSummary } from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  Content,
  ContentVariants,
  HelperText,
  HelperTextItem,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Switch,
} from '@patternfly/react-core';
import { useState } from 'react';

export interface DeleteAgentModalProps {
  agent: Pick<AgentSummary, 'id' | 'name'>;
  onClose: () => void;
  onDeleted: (alreadyGone: boolean) => void;
}

export function DeleteAgentModal({ agent, onClose, onDeleted }: DeleteAgentModalProps) {
  const [deleteData, setDeleteData] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const confirm = async (): Promise<void> => {
    setIsDeleting(true);
    try {
      await deleteAgent(agent.id, deleteData);
      onDeleted(false);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'agent_not_found') {
        onDeleted(true);
        return;
      }
      setError(mapAgentFormError(err).form ?? UNEXPECTED_ERROR_MESSAGE);
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <Modal
      variant="small"
      isOpen
      onClose={onClose}
      aria-labelledby="delete-agent-title"
      elementToFocus="#delete-agent-cancel"
    >
      <ModalHeader title="Delete agent?" labelId="delete-agent-title" titleIconVariant="warning" />
      <ModalBody>
        <Content component={ContentVariants.p}>
          This deletes {agent.name} and removes everyone it is shared with. It cannot be undone.
        </Content>
        <Switch
          id="delete-agent-data"
          label="Also delete the agent's data"
          isChecked={deleteData}
          onChange={(_e, c) => setDeleteData(c)}
        />
        <HelperText>
          <HelperTextItem>
            {deleteData
              ? "The agent's volume and all of its data are deleted with the agent. This cannot be undone."
              : "Keeping the data leaves the agent's volume behind as an orphaned PVC: it is detached from every agent, appears under Kept volumes on the Agents page, and counts against the per-user kept-volume limit until it is purged there."}
          </HelperTextItem>
        </HelperText>
        {error && <Alert variant="danger" isInline isLiveRegion title={error} />}
      </ModalBody>
      <ModalFooter>
        <Button
          variant="danger"
          isLoading={isDeleting}
          isDisabled={isDeleting}
          onClick={() => void confirm()}
        >
          Delete
        </Button>
        <Button id="delete-agent-cancel" variant="link" onClick={onClose}>
          Cancel
        </Button>
      </ModalFooter>
    </Modal>
  );
}
