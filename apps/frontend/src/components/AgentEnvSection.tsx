/**
 * Environment variables section (#89): key/value rows with per-row inline
 * validation. Env is non-secret (plain-text value inputs — invariant 6);
 * the backend's secret-shape rejection is the authority and surfaces as
 * the tab's save error. Row ids are index-based, never derived from the
 * name (a name may contain HTML-id-invalid characters).
 */

import { validateEnvName, validateEnvValue } from '@agents-jukebox/client-logic/agentValidation';
import {
  Button,
  Content,
  ContentVariants,
  DataList,
  DataListAction,
  DataListCell,
  DataListItem,
  DataListItemCells,
  DataListItemRow,
  HelperText,
  HelperTextItem,
  TextInput,
} from '@patternfly/react-core';
import PlusCircleIcon from '@patternfly/react-icons/dist/esm/icons/plus-circle-icon';
import TimesIcon from '@patternfly/react-icons/dist/esm/icons/times-icon';
export interface AgentEnvRow {
  name: string;
  value: string;
}

export interface AgentEnvSectionProps {
  envRows: AgentEnvRow[];
  onEnvRowsChange: (rows: AgentEnvRow[]) => void;
  canManage: boolean;
}

export function AgentEnvSection({ envRows, onEnvRowsChange, canManage }: AgentEnvSectionProps) {
  const setName = (index: number, name: string): void => {
    onEnvRowsChange(envRows.map((row, i) => (i === index ? { ...row, name } : row)));
  };

  const setValue = (index: number, value: string): void => {
    onEnvRowsChange(envRows.map((row, i) => (i === index ? { ...row, value } : row)));
  };

  const remove = (index: number): void => {
    onEnvRowsChange(envRows.filter((_, i) => i !== index));
  };

  const addRow = (): void => {
    onEnvRowsChange([...envRows, { name: '', value: '' }]);
  };

  if (!canManage && envRows.length === 0) {
    return <Content component={ContentVariants.p}>No environment variables are set.</Content>;
  }

  return (
    <>
      <DataList aria-label="Environment variables" isCompact>
        {envRows.map((row, index) => {
          // Per-row validation at render: controlled inputs recompute each
          // render, so errors clear on edit without extra state.
          const nameError = validateEnvName(row.name, envRows, index);
          const valueError = validateEnvValue(row.value);
          // Index-based, never derived from the name: a name may contain
          // HTML-id-invalid characters (the sharing-tab rule).
          const nameId = `config-env-${index}-name`;
          const valueId = `config-env-${index}-value`;
          const helperId = `config-env-${index}-helper`;
          const rowError = nameError ?? valueError;
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: positional identity — duplicate names are transient by design and a name is not unique while editing.
            <DataListItem key={index} aria-labelledby={nameId}>
              <DataListItemRow>
                <DataListItemCells
                  dataListCells={[
                    <DataListCell key="name">
                      {canManage ? (
                        <TextInput
                          id={nameId}
                          value={row.name}
                          aria-label={`Environment variable ${index + 1} name`}
                          aria-describedby={nameError ? helperId : undefined}
                          placeholder="NAME"
                          validated={nameError ? 'error' : 'default'}
                          onChange={(_e, v) => setName(index, v)}
                        />
                      ) : (
                        <Content component={ContentVariants.p} id={nameId}>
                          {row.name}
                        </Content>
                      )}
                    </DataListCell>,
                    <DataListCell key="value">
                      {canManage ? (
                        <TextInput
                          id={valueId}
                          value={row.value}
                          aria-label={`Environment variable ${index + 1} value`}
                          aria-describedby={valueError ? helperId : undefined}
                          placeholder="value"
                          validated={valueError ? 'error' : 'default'}
                          onChange={(_e, v) => setValue(index, v)}
                        />
                      ) : (
                        <Content component={ContentVariants.p} id={valueId}>
                          {row.value}
                        </Content>
                      )}
                    </DataListCell>,
                  ]}
                />
                {canManage && (
                  <DataListAction
                    id={`config-env-${index}-actions`}
                    aria-labelledby={nameId}
                    aria-label={`Environment variable ${index + 1} actions`}
                  >
                    <Button
                      variant="plain"
                      icon={<TimesIcon />}
                      aria-label={`Remove ${row.name || `variable ${index + 1}`}`}
                      onClick={() => remove(index)}
                    />
                  </DataListAction>
                )}
              </DataListItemRow>
              {canManage && rowError && (
                <HelperText>
                  <HelperTextItem id={helperId} variant="error">
                    {rowError}
                  </HelperTextItem>
                </HelperText>
              )}
            </DataListItem>
          );
        })}
      </DataList>
      {canManage && (
        <div>
          <Button variant="secondary" icon={<PlusCircleIcon />} onClick={addRow}>
            Add environment variable
          </Button>
        </div>
      )}
    </>
  );
}
