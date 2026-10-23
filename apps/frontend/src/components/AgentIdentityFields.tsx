/**
 * Name/description fields shared by the create and edit agent modals (#82).
 * Exemplar: sardeenz `components/LoadModelDialog.tsx`.
 */
import {
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  TextInput,
} from '@patternfly/react-core';

export interface AgentIdentityFieldsProps {
  idPrefix: string; // 'create-agent' | 'edit-agent'
  name: string;
  description: string;
  nameError?: string;
  descriptionError?: string;
  onNameChange: (v: string) => void;
  onDescriptionChange: (v: string) => void;
}

export function AgentIdentityFields({
  idPrefix,
  name,
  description,
  nameError,
  descriptionError,
  onNameChange,
  onDescriptionChange,
}: AgentIdentityFieldsProps) {
  return (
    <>
      <FormGroup label="Name" isRequired fieldId={`${idPrefix}-name`}>
        <TextInput
          id={`${idPrefix}-name`}
          isRequired
          value={name}
          onChange={(_e, v) => onNameChange(v)}
          validated={nameError ? 'error' : 'default'}
          aria-describedby={`${idPrefix}-name-helper`}
        />
        <FormHelperText>
          <HelperText>
            <HelperTextItem
              id={`${idPrefix}-name-helper`}
              variant={nameError ? 'error' : undefined}
            >
              {nameError ?? 'Lowercase letters, digits, ".", "_" and "-"; up to 63 characters.'}
            </HelperTextItem>
          </HelperText>
        </FormHelperText>
      </FormGroup>
      <FormGroup label="Description" fieldId={`${idPrefix}-description`}>
        <TextInput
          id={`${idPrefix}-description`}
          value={description}
          onChange={(_e, v) => onDescriptionChange(v)}
          validated={descriptionError ? 'error' : 'default'}
          aria-describedby={`${idPrefix}-description-helper`}
        />
        <FormHelperText>
          <HelperText>
            <HelperTextItem
              id={`${idPrefix}-description-helper`}
              variant={descriptionError ? 'error' : undefined}
            >
              {descriptionError ?? 'Optional. One line, up to 500 characters.'}
            </HelperTextItem>
          </HelperText>
        </FormHelperText>
      </FormGroup>
    </>
  );
}
