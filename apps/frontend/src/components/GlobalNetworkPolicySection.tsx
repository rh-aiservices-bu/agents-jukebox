/**
 * Admin global network policy section (#91, 10.2) — the Administration page's
 * second card: the ceiling every agent's composed network policy is filtered
 * by (ADR-012 as amended). The backend owns the decision; this section reads
 * the EFFECTIVE state (the stored row, or the deployment default until the
 * first save — `source`) and PUTs the whole document back.
 *
 * Apply hint copy is accurate per #192 (ADR-012 amendment 2026-11-23): a save
 * pushes the recomposed ceiling to every RUNNING agent before the PUT answers
 * — the 200 body carries the backend's bounded per-agent report, rendered
 * here. Agents that are not running pick the change up at their next create,
 * recreate or configuration save (the console composes the rules), and the
 * pending-review projection follows within the provider's ~15 s TTL.
 */
import type {
  GlobalNetworkMode,
  GlobalNetworkPolicy,
  UpdateGlobalNetworkPolicyRequest,
} from '@agents-jukebox/shared';
import {
  ActionGroup,
  Alert,
  Bullseye,
  Button,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Content,
  ContentVariants,
  Flex,
  Form,
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  Label,
  LabelGroup,
  List,
  ListItem,
  Spinner,
  Switch,
  TextInput,
} from '@patternfly/react-core';
import PlusCircleIcon from '@patternfly/react-icons/dist/esm/icons/plus-circle-icon';
import { useEffect, useState } from 'react';
import { useNotifications } from '../contexts/NotificationContext';
import {
  getGlobalNetworkPolicy,
  type PolicyPushAgentOutcome,
  type PolicyPushReport,
  saveGlobalNetworkPolicy,
} from '../lib/adminApi';
import { validateCeilingHost } from '../lib/adminValidation';
import { ApiError } from '../lib/api';

const APPLY_HINT =
  'A save pushes the new ceiling to every running agent within a few seconds. Agents that are not running pick it up at their next create, recreate or configuration save; the pending-review list follows within about 15 seconds.';

/** The per-agent outcome copy of the save report (#192). Ids/names/codes
 *  only — the backend never sends a gateway message. */
function outcomeLabel(entry: PolicyPushAgentOutcome): string {
  switch (entry.outcome) {
    case 'failed':
      return entry.code === 'compose'
        ? 'compose failed (restart required)'
        : 'apply failed (restart required)';
    case 'busy':
      return 'busy — another operation is in progress';
    case 'gone':
      return 'deleted';
    case 'not_running':
      return 'no longer running';
    case 'skipped':
      return entry.code === 'budget'
        ? 'not attempted (time budget)'
        : 'not attempted (limit reached)';
    case 'applied':
      return 'applied';
  }
}

function agentCount(n: number): string {
  return n === 1 ? '1 running agent' : `${n} running agents`;
}

function provenanceLine(policy: GlobalNetworkPolicy): string {
  if (policy.source === 'env' || policy.updatedBy === null || policy.updatedAt === null) {
    return 'Deployment default (environment) — no administrator has saved a policy yet.';
  }
  return `Last updated by ${policy.updatedBy} at ${new Date(policy.updatedAt).toLocaleString()}`;
}

export function GlobalNetworkPolicySection() {
  const { addNotification } = useNotifications();
  const [policy, setPolicy] = useState<GlobalNetworkPolicy | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const [reloadKey, setReloadKey] = useState(0);
  const [mode, setMode] = useState<GlobalNetworkMode>('open');
  const [allowedHosts, setAllowedHosts] = useState<string[]>([]);
  const [blockedHosts, setBlockedHosts] = useState<string[]>([]);
  const [allowedInput, setAllowedInput] = useState('');
  const [blockedInput, setBlockedInput] = useState('');
  const [allowedError, setAllowedError] = useState<string | undefined>(undefined);
  const [blockedError, setBlockedError] = useState<string | undefined>(undefined);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | undefined>(undefined);
  // #192 — the last save's live-push report (absent when the backend does
  // not send one: a pre-#192 console behaves exactly as before).
  const [pushReport, setPushReport] = useState<PolicyPushReport | undefined>(undefined);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a deliberate re-fetch trigger.
  useEffect(() => {
    let cancelled = false;
    setLoadError(undefined);
    const load = async (): Promise<void> => {
      try {
        const loaded = await getGlobalNetworkPolicy();
        if (cancelled) {
          return;
        }
        setPolicy(loaded);
        setMode(loaded.mode);
        setAllowedHosts(loaded.allowedHosts);
        setBlockedHosts(loaded.blockedHosts);
        setAllowedInput('');
        setBlockedInput('');
        setSaveError(undefined);
        // A reload clears the previous save's report (stale push results).
        setPushReport(undefined);
      } catch (err) {
        if (!cancelled) {
          setLoadError(
            err instanceof ApiError ? err.message : 'Failed to load the network policy.',
          );
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const refresh = (): void => {
    setReloadKey((k) => k + 1);
  };

  const addAllowed = (): void => {
    const error = validateCeilingHost(allowedInput.trim(), allowedHosts);
    if (error !== undefined) {
      setAllowedError(error);
      return;
    }
    setAllowedHosts([...allowedHosts, allowedInput.trim().toLowerCase()]);
    setAllowedInput('');
    setAllowedError(undefined);
  };

  const addBlocked = (): void => {
    const error = validateCeilingHost(blockedInput.trim(), blockedHosts);
    if (error !== undefined) {
      setBlockedError(error);
      return;
    }
    setBlockedHosts([...blockedHosts, blockedInput.trim().toLowerCase()]);
    setBlockedInput('');
    setBlockedError(undefined);
  };

  const save = async (): Promise<void> => {
    if (mode === 'allowlist' && allowedHosts.length === 0) {
      setAllowedError('Add at least one allowed host — an empty allowlist denies every host.');
      return;
    }
    const body: UpdateGlobalNetworkPolicyRequest = {
      mode,
      allowedHosts: mode === 'open' ? [] : allowedHosts,
      blockedHosts,
    };
    setIsSaving(true);
    try {
      const saved = await saveGlobalNetworkPolicy(body);
      setPolicy(saved);
      setMode(saved.mode);
      setAllowedHosts(saved.allowedHosts);
      setBlockedHosts(saved.blockedHosts);
      setSaveError(undefined);
      setPushReport(saved.push);
      if (saved.push?.status === 'complete') {
        addNotification({
          variant: 'success',
          title: `Global network policy saved — pushed to ${agentCount(saved.push.applied)}`,
        });
      } else if (saved.push?.status === 'partial') {
        addNotification({
          variant: 'warning',
          title: `Global network policy saved — ${saved.push.notApplied} running agents did not receive the new policy`,
        });
      } else {
        // No report (a pre-#192 backend) or an unavailable sweep: the save
        // itself succeeded; the report Alert explains the push half.
        addNotification({ variant: 'success', title: 'Global network policy saved' });
      }
    } catch (err) {
      setSaveError(
        err instanceof ApiError ? err.message : 'The network policy could not be saved.',
      );
    } finally {
      setIsSaving(false);
    }
  };

  if (loadError !== undefined) {
    return (
      <Alert
        variant="danger"
        isInline
        isLiveRegion
        title="Could not load the network policy"
        actionLinks={
          <Button variant="link" onClick={refresh}>
            Retry
          </Button>
        }
      >
        {loadError}
      </Alert>
    );
  }

  if (policy === undefined) {
    return (
      <Bullseye>
        <Spinner aria-label="Loading the network policy" />
      </Bullseye>
    );
  }

  const isOpen = mode === 'open';

  return (
    <Card>
      <CardHeader>
        <CardTitle>Global network policy</CardTitle>
      </CardHeader>
      <CardBody>
        <Content component={ContentVariants.p}>
          Every agent&apos;s composed network policy is filtered by this ceiling: a host is admitted
          only when it is inside the allowlist and not blocked. Blocked hosts are denied even while
          the ceiling is open.
        </Content>
        <Switch
          id="global-network-open"
          label="Allow every host (open ceiling)"
          isChecked={isOpen}
          onChange={(_event, checked) => {
            setMode(checked ? 'open' : 'allowlist');
            // Spec §7: switching to open clears the allowed draft (the PUT
            // body carries `allowedHosts: []` either way); toggling back
            // starts from an empty list instead of resurrecting chips.
            setAllowedHosts([]);
            setAllowedError(undefined);
          }}
        />

        {/* The whole group is gated, not just its children: PF's FormGroup
            renders a `<label htmlFor={fieldId}>` whenever `label` is set, so
            rendering it in open mode left a stray label pointing at an
            input that does not exist (review M1). */}
        {!isOpen && (
          <FormGroup label="Allowed hosts" fieldId="global-network-allowed-input">
            <LabelGroup categoryName="Allowed hosts" numLabels={allowedHosts.length} isCompact>
              {allowedHosts.map((host) => (
                <Label
                  key={host}
                  isCompact
                  onClose={() => setAllowedHosts(allowedHosts.filter((h) => h !== host))}
                  closeBtnAriaLabel={`Remove ${host}`}
                >
                  {host}
                </Label>
              ))}
            </LabelGroup>
            <Form
              onSubmit={(event) => {
                event.preventDefault();
                addAllowed();
              }}
            >
              <Flex
                direction={{ default: 'row' }}
                alignItems={{ default: 'alignItemsFlexStart' }}
                gap={{ default: 'gapSm' }}
              >
                <TextInput
                  id="global-network-allowed-input"
                  value={allowedInput}
                  aria-label="Add an allowed host"
                  // The error text is the field's description, so it is
                  // announced when the command re-focuses the input and read
                  // by the field's screen-reader user (the
                  // AgentAllowedHostsSection.tsx:163 shape).
                  aria-describedby="global-network-allowed-helper"
                  validated={allowedError !== undefined ? 'error' : 'default'}
                  onChange={(_event, value) => {
                    setAllowedInput(value);
                    setAllowedError(undefined);
                  }}
                />
                <Button type="submit" variant="secondary" icon={<PlusCircleIcon />}>
                  Add allowed host
                </Button>
              </Flex>
              <FormHelperText>
                <HelperText>
                  <HelperTextItem
                    id="global-network-allowed-helper"
                    variant={allowedError !== undefined ? 'error' : undefined}
                  >
                    {allowedError ??
                      'Hostnames or *.domain patterns; a wildcard admits the subdomains, never the apex.'}
                  </HelperTextItem>
                </HelperText>
              </FormHelperText>
            </Form>
          </FormGroup>
        )}

        <FormGroup label="Blocked hosts" fieldId="global-network-blocked-input">
          <LabelGroup categoryName="Blocked hosts" numLabels={blockedHosts.length} isCompact>
            {blockedHosts.map((host) => (
              <Label
                key={host}
                isCompact
                color="red"
                // The chip group names the list; this carries WHY (the
                // exemplar's BlockedHostLabel aria shape) — a red label alone
                // conveys nothing to a screen reader.
                aria-label={`${host} — blocked by the global network policy`}
                onClose={() => setBlockedHosts(blockedHosts.filter((h) => h !== host))}
                closeBtnAriaLabel={`Remove ${host}`}
              >
                {host}
              </Label>
            ))}
          </LabelGroup>
          <Form
            onSubmit={(event) => {
              event.preventDefault();
              addBlocked();
            }}
          >
            <Flex
              direction={{ default: 'row' }}
              alignItems={{ default: 'alignItemsFlexStart' }}
              gap={{ default: 'gapSm' }}
            >
              <TextInput
                id="global-network-blocked-input"
                value={blockedInput}
                aria-label="Add a blocked host"
                aria-describedby="global-network-blocked-helper"
                validated={blockedError !== undefined ? 'error' : 'default'}
                onChange={(_event, value) => {
                  setBlockedInput(value);
                  setBlockedError(undefined);
                }}
              />
              <Button type="submit" variant="secondary" icon={<PlusCircleIcon />}>
                Add blocked host
              </Button>
            </Flex>
            <FormHelperText>
              <HelperText>
                <HelperTextItem
                  id="global-network-blocked-helper"
                  variant={blockedError !== undefined ? 'error' : undefined}
                >
                  {blockedError ?? 'A host in both lists is blocked (the blocklist wins).'}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          </Form>
        </FormGroup>

        <Content component={ContentVariants.small}>{APPLY_HINT}</Content>
        <Content component={ContentVariants.small}>{provenanceLine(policy)}</Content>
        {/* #192 — the save's live-push report. `complete` is only a toast
            (the save + push landed); `partial`/`unavailable` explain the
            agents that did NOT receive the new ceiling. */}
        {pushReport?.status === 'partial' && (
          <Alert
            variant="warning"
            isInline
            isLiveRegion
            title={`Saved, but ${pushReport.notApplied} running agents did not receive the new policy`}
          >
            <List>
              {pushReport.agents
                .filter((entry) => entry.outcome !== 'applied')
                .map((entry) => (
                  <ListItem key={entry.id}>
                    {entry.name} — {outcomeLabel(entry)}
                  </ListItem>
                ))}
            </List>
            <Content component={ContentVariants.small}>
              These agents keep their current policy until their next create, recreate or
              configuration save.
            </Content>
          </Alert>
        )}
        {pushReport?.status === 'unavailable' && (
          <Alert
            variant="warning"
            isInline
            isLiveRegion
            title="Saved, but the running agents could not be listed"
          >
            No agent was pushed — agents pick the ceiling up at their next create, recreate or
            configuration save.
          </Alert>
        )}
        {saveError !== undefined && (
          <Alert variant="danger" isInline isLiveRegion title={saveError} />
        )}
        <ActionGroup>
          <Button
            variant="primary"
            isLoading={isSaving}
            // An empty allowlist is not a policy (the backend also refuses
            // it): the control is disabled rather than sending a request the
            // server would 400. `save()` keeps the guard as belt-and-braces.
            isDisabled={isSaving || (!isOpen && allowedHosts.length === 0)}
            onClick={() => void save()}
          >
            Save
          </Button>
        </ActionGroup>
        {!isOpen && allowedHosts.length === 0 && (
          <Content component={ContentVariants.small}>
            Add at least one allowed host before saving — an empty allowlist would deny every host.
          </Content>
        )}
      </CardBody>
    </Card>
  );
}
