/**
 * Sharing tab (#82) — owner/admin only. ADR-011: the UI says so when
 * sharing. Exemplar for the row list: sardeenz `ModelTable.tsx`
 * (`DataList`); `src/App.tsx` (`ToggleGroup`).
 */

import {
  lookupUser,
  mapAgentFormError,
  mapUserLookupError,
  replaceShares,
  type UserLookupFailure,
} from '@agents-jukebox/client-logic/agentApi';
import { validatePrincipal } from '@agents-jukebox/client-logic/agentValidation';
import {
  AGENT_SHARES_MAX,
  type AgentDetail,
  type AgentShare,
  type PrincipalType,
  type ShareGrantRequest,
  USER_SUB_PATTERN,
} from '@agents-jukebox/shared';
import {
  Alert,
  Button,
  Content,
  ContentVariants,
  DataList,
  DataListAction,
  DataListCell,
  DataListItem,
  DataListItemCells,
  DataListItemRow,
  Form,
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  Label,
  Stack,
  TextInput,
  ToggleGroup,
  ToggleGroupItem,
} from '@patternfly/react-core';
import PlusCircleIcon from '@patternfly/react-icons/dist/esm/icons/plus-circle-icon';
import TimesIcon from '@patternfly/react-icons/dist/esm/icons/times-icon';
import { useEffect, useRef, useState } from 'react';
import { useNotifications } from '../contexts/NotificationContext';

export interface AgentSharingTabProps {
  agent: AgentDetail;
  currentSub: string | undefined;
  onSaved: (shares: AgentShare[]) => void;
}

function toGrants(shares: readonly AgentShare[]): ShareGrantRequest[] {
  return shares.map((s) => ({ principalType: s.principalType, principal: s.principal }));
}

function key(g: { principalType: PrincipalType; principal: string }): string {
  return `${g.principalType}:${g.principal}`;
}

function isDirty(
  draft: readonly ShareGrantRequest[],
  saved: readonly ShareGrantRequest[],
): boolean {
  if (draft.length !== saved.length) {
    return true;
  }
  const savedKeys = new Set(saved.map(key));
  return draft.some((g) => !savedKeys.has(key(g)));
}

export function AgentSharingTab({ agent, currentSub, onSaved }: AgentSharingTabProps) {
  const { addNotification } = useNotifications();
  const [draft, setDraft] = useState<ShareGrantRequest[]>(() => toGrants(agent.shares));
  const [principalType, setPrincipalType] = useState<PrincipalType>('user');
  const [value, setValue] = useState('');
  const [inputError, setInputError] = useState<string | undefined>(undefined);
  const [saveError, setSaveError] = useState<string | undefined>(undefined);
  const [isSaving, setIsSaving] = useState(false);
  // #135 — the username→sub resolution for the current draft: a lookup
  // failure keeps the typed identifier in the input and offers the sub.
  const [isLookingUp, setIsLookingUp] = useState(false);
  const [lookupFailure, setLookupFailure] = useState<UserLookupFailure | undefined>(undefined);
  // #135 — resolved names carry the agent they were resolved for, so a
  // name map never leaks to another agent's draft.
  const [lookedUp, setLookedUp] = useState<{
    agentId: string;
    names: ReadonlyMap<string, string>;
  }>(() => ({ agentId: agent.id, names: new Map() }));
  // Tracked locally (not derived from `agent.shares` on every render) so Save
  // becomes disabled right after a successful save, without waiting for the
  // parent to re-render with a fresh `agent` prop.
  const [savedGrants, setSavedGrants] = useState<ShareGrantRequest[]>(() => toGrants(agent.shares));
  const dirty = isDirty(draft, savedGrants);

  // Re-seed whenever `agent.shares` actually changes content (e.g. the owner
  // renamed the agent via the Edit modal, which hands this component a new
  // `agent` object with a fresh `updatedAt` but usually the same shares, or
  // another writer changed the shares) without remounting the component — a
  // `key`-driven remount would also wipe out an unsaved `draft` (review r2
  // N2). Compared by content, not by the `agent` object's identity, so a
  // save's own `onSaved` round-trip (which already matches `savedGrants`) is a
  // no-op. Both halves follow the server: `savedGrants` always, and a *clean*
  // `draft` too — otherwise Save would offer to overwrite the other writer's
  // change. An unsaved draft is preserved as-is; two concurrent writers are
  // not reconciled here (no conflict dialog).
  const sharesSignature = agent.shares.map(key).sort().join('|');
  const lastSharesSignature = useRef(sharesSignature);
  useEffect(() => {
    if (sharesSignature === lastSharesSignature.current) {
      return;
    }
    lastSharesSignature.current = sharesSignature;
    const next = toGrants(agent.shares);
    // `savedGrants` here is the pre-change baseline — the functional form
    // keeps a stale `draft` closure out of the decision.
    setDraft((prev) => (isDirty(prev, savedGrants) ? prev : next));
    setSavedGrants(next);
    setInputError(undefined);
    setSaveError(undefined);
    setLookupFailure(undefined);
  }, [sharesSignature, agent.shares, savedGrants]);

  // #135 — the row's display form: a group keeps its full path (never
  // expanded), the caller reads "you", a user shows the username resolved
  // this session or carried by the saved share, and falls back to the sub
  // (never signed in, or a name read failed).
  const displayFor = (g: ShareGrantRequest): string => {
    if (g.principalType === 'group') return g.principal;
    if (g.principal === currentSub) return 'you';
    return (
      (lookedUp.agentId === agent.id ? lookedUp.names.get(g.principal) : undefined) ??
      agent.shares.find((s) => s.principalType === 'user' && s.principal === g.principal)
        ?.principalName ??
      g.principal
    );
  };

  const addDirect = (principal: string): void => {
    setDraft((prev) => [...prev, { principalType, principal }]);
    setValue('');
    setInputError(undefined);
    setLookupFailure(undefined);
  };

  const add = async (): Promise<void> => {
    const p = value.trim();
    const pre = validatePrincipal(principalType, p, draft);
    if (pre !== undefined) {
      setInputError(pre);
      return;
    }
    // Groups and a pasted sub never call the lookup.
    if (principalType === 'group' || USER_SUB_PATTERN.test(p)) {
      addDirect(principalType === 'user' ? p.toLowerCase() : p);
      return;
    }
    setIsLookingUp(true);
    setLookupFailure(undefined);
    try {
      const match = await lookupUser(agent.id, p);
      const post = validatePrincipal('user', match.sub, draft);
      if (post !== undefined) {
        setInputError(post);
        return;
      }
      setLookedUp((prev) => ({
        agentId: agent.id,
        names: new Map(prev.agentId === agent.id ? prev.names : []).set(match.sub, match.username),
      }));
      addDirect(match.sub);
    } catch (err) {
      // The identifier stays in the input; the sub fallback stays offered.
      setLookupFailure(mapUserLookupError(err));
    } finally {
      setIsLookingUp(false);
    }
  };

  const addTypedAsSub = (): void => {
    const p = value.trim();
    const err = validatePrincipal('user', p, draft);
    if (err !== undefined) {
      setInputError(err);
      return;
    }
    addDirect(p);
  };

  const remove = (g: ShareGrantRequest): void => {
    setDraft((prev) => prev.filter((d) => key(d) !== key(g)));
  };

  const reset = (): void => {
    setDraft(savedGrants);
    setInputError(undefined);
    setSaveError(undefined);
  };

  const save = async (): Promise<void> => {
    setIsSaving(true);
    try {
      const shares = await replaceShares(agent.id, draft);
      setDraft(toGrants(shares));
      setSavedGrants(toGrants(shares));
      onSaved(shares);
      addNotification({ variant: 'success', title: `Sharing updated for ${agent.name}` });
    } catch (err) {
      setSaveError(mapAgentFormError(err).form);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Stack hasGutter>
      <Alert variant="info" isInline isPlain title="Sharing shares everything">
        People you share this agent with use its storage, its credentials and its live terminal
        session. They can use the agent but cannot rename, delete or re-share it.
      </Alert>
      <Form
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <FormGroup label="Share with" fieldId="share-principal">
          <ToggleGroup aria-label="Principal type">
            <ToggleGroupItem
              text="User"
              buttonId="share-type-user"
              isSelected={principalType === 'user'}
              onChange={() => setPrincipalType('user')}
            />
            <ToggleGroupItem
              text="Group"
              buttonId="share-type-group"
              isSelected={principalType === 'group'}
              onChange={() => setPrincipalType('group')}
            />
          </ToggleGroup>
          <TextInput
            id="share-principal"
            value={value}
            aria-label={principalType === 'user' ? 'Share with: user' : 'Share with: group path'}
            aria-describedby="share-principal-helper"
            placeholder={
              principalType === 'user'
                ? 'Keycloak username (e.g. alice) or sub'
                : 'Keycloak group path (e.g. /devs)'
            }
            validated={inputError ? 'error' : 'default'}
            onChange={(_e, v) => {
              setValue(v);
              setInputError(undefined);
              setLookupFailure(undefined);
            }}
          />
          <Button
            type="submit"
            variant="secondary"
            icon={<PlusCircleIcon />}
            isLoading={isLookingUp}
            isDisabled={isLookingUp}
          >
            Add
          </Button>
          <FormHelperText>
            <HelperText>
              <HelperTextItem
                id="share-principal-helper"
                variant={inputError ? 'error' : undefined}
              >
                {inputError ??
                  (principalType === 'user'
                    ? "Enter the person's Keycloak username (exact, case-sensitive) or their sub. They must have signed in once to be found by username."
                    : "Enter the group's full path (e.g. /devs).")}
              </HelperTextItem>
            </HelperText>
          </FormHelperText>
          {lookupFailure !== undefined && (
            <Alert variant="warning" isInline isLiveRegion title={lookupFailure.message}>
              {lookupFailure.offerSub && (
                <Button variant="link" onClick={addTypedAsSub}>
                  Add as Keycloak sub
                </Button>
              )}
            </Alert>
          )}
        </FormGroup>
      </Form>
      {draft.length === 0 ? (
        <Content component={ContentVariants.p}>Not shared with anyone.</Content>
      ) : (
        <DataList aria-label="Shares" isCompact>
          {draft.map((g, index) => {
            const display = displayFor(g);
            // Index-based, not derived from `principal` (free text up to 255
            // chars, may contain spaces): a principal-derived id can produce
            // an invalid HTML id token (conformance review L1, security
            // review L2).
            const principalCellId = `share-${index}-principal`;
            const actionsId = `share-${index}-actions`;
            return (
              <DataListItem key={key(g)} aria-labelledby={principalCellId}>
                <DataListItemRow>
                  <DataListItemCells
                    dataListCells={[
                      <DataListCell key="principal" id={principalCellId}>
                        <Label isCompact>{g.principalType === 'user' ? 'User' : 'Group'}</Label>{' '}
                        <span title={g.principal}>{display}</span>
                      </DataListCell>,
                    ]}
                  />
                  <DataListAction
                    id={actionsId}
                    aria-labelledby={principalCellId}
                    aria-label={`${g.principalType} ${display} actions`}
                  >
                    <Button
                      variant="plain"
                      icon={<TimesIcon />}
                      aria-label={`Remove ${g.principalType} ${display} (${g.principal})`}
                      onClick={() => remove(g)}
                    />
                  </DataListAction>
                </DataListItemRow>
              </DataListItem>
            );
          })}
        </DataList>
      )}
      <Content component={ContentVariants.small}>
        {draft.length} of {AGENT_SHARES_MAX}
      </Content>
      {saveError && <Alert variant="danger" isInline isLiveRegion title={saveError} />}
      <div>
        <Button
          variant="primary"
          onClick={() => void save()}
          isLoading={isSaving}
          isDisabled={!dirty || isSaving}
        >
          Save sharing
        </Button>
        <Button variant="link" onClick={reset} isDisabled={!dirty || isSaving}>
          Reset
        </Button>
      </div>
    </Stack>
  );
}
