/**
 * Delete-agent confirmation modal (#82). Exemplars: sardeenz
 * `ModelTable.tsx`; local `SandboxPanel.tsx`.
 */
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
import { deleteAgent, mapAgentFormError, UNEXPECTED_ERROR_MESSAGE } from '../lib/agentApi';
import { ApiError } from '../lib/api';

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
    <Modal variant="small" isOpen onClose={onClose} aria-labelledby="delete-agent-title">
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
          <HelperTextItem>No data volume exists yet: private volumes arrive in 8.3.</HelperTextItem>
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
        <Button variant="link" onClick={onClose}>
          Cancel
        </Button>
      </ModalFooter>
    </Modal>
  );
}
